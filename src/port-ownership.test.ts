// RAD-02A. The test process holds a Linux PTY through herdsman. Only the
// successful control substitutes a coordinator. Neither case needs hardware.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { AdapterTransport } from "zigbee-herdsman/dist/adapter/transport.js";
import { NETWORK, oldDatabase } from "./records.fixtures.js";
import { formDatabase } from "./records.js";

const network = Buffer.from(JSON.stringify(NETWORK) + "\n");
const database = formDatabase(Buffer.from(oldDatabase()));
const timeout = 15_000;

// Preloaded only in the real CLI. The service listens before controller.start()
// and exits immediately on failure. Let the subscriber attach before the real
// open, then report its outcome separately from any later ZNP handshake error.
// Never change the arguments, result or exception, or try a discovered port.
function observeOpen(): void {
    const open = AdapterTransport.prototype.open;
    AdapterTransport.prototype.open = async function (...args) {
        assert.equal(this.options.path, process.env.NOGA_RADIO_PORT);
        writeSync(3, "opening\n");
        await once(process.stdin, "data");
        try {
            await open.apply(this, args);
        } catch (error) {
            writeSync(3, "rejected\n");
            throw error;
        }
        writeSync(3, "opened\n");
    };
}

function lines(input: NodeJS.ReadableStream) {
    return createInterface({ input })[Symbol.asyncIterator]();
}

async function next(input: AsyncIterator<string>): Promise<string> {
    const line = await input.next();
    assert.ok(!line.done, "unexpected end of input");
    return line.value;
}

type Case = "resumed" | "absent" | "busy";

async function serve(kind: Case, heldPort?: string): Promise<void> {
    using root = mkdtempDisposableSync("/dev/shm/radio-port-");
    const disk = join(root.path, "state");
    const socket = join(root.path, "radio.sock");
    const port = heldPort ?? join(root.path, "absent");
    if (kind === "busy") assert.match(port, /^\/dev\/pts\/\d+$/);
    else assert.ok(!existsSync(port));
    mkdirSync(disk);
    const saved = join(disk, "network.json");
    writeFileSync(saved, network, { mode: 0o600 });
    writeFileSync(join(disk, "database.db"), database, { mode: 0o600 });

    const args = kind === "resumed"
        ? [join(import.meta.dirname, "records-harness.fixtures.js"), join(import.meta.dirname, "service.js"), "1800000000000"]
        : ["--import", import.meta.url + "?observe", join(import.meta.dirname, "cli.js"), "serve"];
    const child = spawn(process.execPath, args, {
        env: {
            PATH: process.env.PATH, HOME: root.path, LC_ALL: "C", NOGA_RADIO_ADAPTER: "zstack",
            NOGA_RADIO_STATE: disk, NOGA_RADIO_DATA: join(root.path, "memory"),
            NOGA_RADIO_PORT: port, NOGA_RADIO_SOCKET: socket,
        },
        stdio: ["pipe", "pipe", "pipe", "pipe"], timeout, killSignal: "SIGKILL",
    });
    const closed = once(child, "close");
    let output = "";
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", (chunk) => { output += chunk; });
    const control = lines(child.stdio[3] as Socket);
    let client: Socket | undefined;
    try {
        const first = await next(control);
        if (kind === "resumed") assert.deepEqual(JSON.parse(first), { ready: true });
        else assert.equal(first, "opening");

        client = connect(socket);
        await once(client, "connect");
        const stream = lines(client);
        client.write('{"op":"status"}\n');
        const status = JSON.parse(await next(stream));
        assert.equal(status.type, "status");
        assert.equal(status.ok, true);
        assert.equal(status.network_start, kind === "resumed" ? "resumed" : null);
        client.write('{"op":"subscribe"}\n');
        const start = JSON.parse(await next(stream));
        assert.equal(start.type, "service_start");
        assert.equal(start.port, port);

        if (kind === "resumed") {
            const ready = JSON.parse(await next(stream));
            assert.equal(ready.type, "network_start");
            assert.equal(ready.result, "resumed");
            child.kill("SIGTERM");
        } else {
            child.stdin.end("go");
            assert.equal(await next(control), "rejected", kind + ": contender acquired the serial port");
            const failure = JSON.parse(await next(stream));
            assert.equal(failure.type, "error");
            assert.equal(failure.where, "network_start");
            assert.match(failure.message, kind === "busy" ? /Cannot lock port/ : /No such file or directory/);
            assert.equal((await stream.next()).done, true, "no subsequent readiness or formation");
            assert.equal((await control.next()).done, true, "one open attempt");
        }

        const exit = kind === "resumed" ? 0 : 1;
        assert.deepEqual(await closed, [exit, null]);
        assert.equal(output.length, 0, "service must stay silent");
        const events = readFileSync(join(disk, "events.jsonl"), "utf8").trim().split("\n")
            .map((line) => JSON.parse(line)).filter((event) => event.type !== "library");
        assert.deepEqual(events.map((e) => e.type), ["service_start", exit ? "error" : "link", "service_stop"]);
        assert.equal(events[0].adapter, "zstack");
        assert.equal(events[0].transport, "serial");
        assert.equal(events[2].exit_code, exit);
        if (kind === "resumed") {
            assert.equal(events[1].state, "up");
        } else {
            assert.equal(events[1].where, "network_start");
            assert.equal(events[1].code, "start_failed");
            assert.deepEqual(readdirSync(disk).sort(), ["database.db", "events.jsonl", "network.json"]);
            assert.ok(readFileSync(join(disk, "database.db")).equals(database), "saved database changed");
        }
        assert.ok(readFileSync(saved).equals(network), "saved network changed");
    } finally {
        client?.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
    }
}

// Keep only the master. Wait for a command before each echo so that the
// master is never read while the slave is closed (Linux returns EIO).
const peer = String.raw`
import os, sys
master, slave = os.openpty()
path = os.ttyname(slave)
os.close(slave)
print(path, flush=True)
while sys.stdin.buffer.read(1):
    os.write(master, os.read(master, 1))
`;

async function exclusion(): Promise<void> {
    const pty = spawn("python3", ["-c", peer], { timeout: 3 * timeout, killSignal: "SIGKILL" });
    const closed = once(pty, "close");
    try {
        const port = await next(lines(pty.stdout));
        assert.match(port, /^\/dev\/pts\/\d+$/);
        async function exchange(owner: AdapterTransport, byte: number): Promise<void> {
            assert.ok(owner.isOpen && owner.isSerial);
            const reply = once(owner, "data", { signal: AbortSignal.timeout(timeout) });
            pty.stdin.write("e");
            owner.write(Buffer.of(byte));
            assert.deepEqual((await reply)[0], Buffer.of(byte));
        }
        const owner = new AdapterTransport({ path: port, adapter: "zstack" });
        try {
            await owner.open(true);
            await exchange(owner, 0x41);
            await serve("busy", port);
            await exchange(owner, 0x42);
        } finally {
            await owner.close();
        }
        const fresh = new AdapterTransport({ path: port, adapter: "zstack" });
        try {
            await fresh.open(true);
            await exchange(fresh, 0x43);
        } finally {
            await fresh.close();
        }
        // Removal control: release before starting the same contender. Only
        // an actual open may trip this assertion, never a timeout or exit 1.
        await assert.rejects(serve("busy", port), {
            name: "AssertionError", actual: "opened", expected: "rejected",
        });
        pty.stdin.end();
        assert.deepEqual(await closed, [0, null]);
    } finally {
        if (pty.exitCode === null && pty.signalCode === null) pty.kill("SIGKILL");
        await closed;
    }
}

if (new URL(import.meta.url).search === "?observe") {
    observeOpen();
} else {
    for (const run of [1, 2, 3]) {
        test("RAD-02A " + run + ": default harness resumes the saved network and reports ready", () => serve("resumed"));
        test("RAD-02A " + run + ": cli serve fails at serial open on an absent path", () => serve("absent"));
        test("RAD-02A " + run + ": cli serve cannot take a held PTY, which reopens after release", { timeout: 4 * timeout }, exclusion);
    }
}
