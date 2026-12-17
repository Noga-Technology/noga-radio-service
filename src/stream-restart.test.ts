// RAD-02B: one CLI follows both runs. A second subscriber misses a live report
// and must get it back with its original receipt when it subscribes again.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { NETWORK, oldDatabase } from "./records.fixtures.js";
import { bootId, monoMs } from "./stamp.js";

const STEP_MS = 10_000;
type Line = Record<string, unknown>;

async function within<T>(work: Promise<T>, step: string, ms = STEP_MS): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${step} timed out after ${ms} ms`)), ms);
    });
    try { return await Promise.race([work, timeout]); }
    finally { clearTimeout(timer); }
}

// Read in order, including lines buffered together. Searching ahead for a match
// could hide a stale frame, a second startup or an unexpected disconnect.
function reader(input: NodeJS.ReadableStream) {
    const lines = createInterface({ input })[Symbol.asyncIterator]();
    return async (step: string): Promise<Line> => {
        const line = await within(lines.next(), step);
        assert.ok(!line.done, `stream ended waiting for ${step}`);
        return JSON.parse(line.value) as Line;
    };
}

async function note(read: ReturnType<typeof reader>, event: string): Promise<void> {
    const line = await read(event);
    assert.equal(line.type, "client_note");
    assert.equal(line.origin, "client");
    assert.equal(line.event, event);
    assert.ok(!("seq" in line) && !("run_id" in line));
}

async function subscribe(read: ReturnType<typeof reader>, pid: number) {
    await note(read, "connected");
    let seq = 0;
    let run: string | undefined;
    // No private requests in this scenario, so every receipt is on the stream.
    async function receipt(type: string, step = type) {
        const line = await read(step);
        assert.equal(line.type, type, step);
        assert.equal(line.seq, ++seq, step);
        assert.equal(line.boot_id, bootId);
        assert.ok(typeof line.run_id === "string" && line.run_id.length > 0);
        run ??= line.run_id;
        assert.equal(line.run_id, run, step);
        return line;
    }

    const start = await receipt("service_start");
    assert.equal(start.pid, pid);
    const network = await receipt("network_start");
    assert.equal(network.result, "resumed");
    assert.deepEqual(network.network, {
        pan_id: `0x${NETWORK.panID.toString(16).padStart(4, "0")}`,
        extended_pan_id: `0x${Buffer.from(NETWORK.extendedPanID).reverse().toString("hex")}`,
        channel: NETWORK.channel,
    });

    async function rx(report: { name: string; hex: string; sent: number }, pending = receipt("frame", `fresh RX for ${report.name}`)) {
        const line = await pending;
        assert.equal(line.dir, "rx");
        assert.equal(line.raw_hex, report.hex, report.name);
        assert.ok(typeof line.mono_ms === "number" && line.mono_ms >= report.sent && line.mono_ms <= monoMs());
        return line;
    }

    async function disconnected() {
        assert.equal((await receipt("service_stop")).signal, "SIGTERM");
        assert.equal((await receipt("permit_join")).permitted, false);
        await receipt("port_closed");
        await receipt("service_stopped");
        await note(read, "disconnected");
    }
    return { start, network, receipt, rx, disconnected };
}

test("RAD-02B: a lost subscriber replays the same run, a service restart resumes the network and delivers fresh RX", { timeout: 60_000 }, async (t) => {
    const runtime = mkdtempSync("/dev/shm/noga-stream-");
    t.after(() => rmSync(runtime, { recursive: true, force: true }));
    const disk = mkdtempSync(join(tmpdir(), "noga-stream-"));
    t.after(() => rmSync(disk, { recursive: true, force: true }));
    const env = {
        HOME: disk, XDG_RUNTIME_DIR: runtime, NOGA_RADIO_STATE: disk, NOGA_RADIO_DATA: join(runtime, "memory"),
        NOGA_RADIO_SOCKET: join(runtime, "radio.sock"), NOGA_RADIO_PORT: "/dev/ttyFAKE0",
    };
    const networkPath = join(disk, "network.json");
    const seed = JSON.stringify(NETWORK) + "\n";
    const children = new Map<ChildProcess, Promise<number | null>>();
    function track(child: ChildProcess) {
        const closed = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
        });
        children.set(child, closed);
        return closed;
    }
    function stream(follow: boolean) {
        const child = spawn(process.execPath, [join(import.meta.dirname, "cli.js"), "stream", ...(follow ? [] : ["--no-follow"])],
            { env, stdio: ["ignore", "pipe", "inherit"] });
        return { child, closed: track(child), read: reader(child.stdout) };
    }
    async function serve() {
        const child = spawn(process.execPath, [join(import.meta.dirname, "records-harness.fixtures.js"),
            join(import.meta.dirname, "service.js"), String(Date.parse("2026-12-14T10:00:00Z"))],
            { env, stdio: ["ignore", "ignore", "inherit", "pipe"] });
        const closed = track(child);
        const control = child.stdio[3] as Socket;
        const read = reader(control);
        assert.deepEqual(await read("harness ready"), { ready: true });
        assert.ok(readFileSync(networkPath, "utf8") === seed, "saved network changed at startup");
        // The fixture's ZCL transaction counter starts over in each harness process.
        const { HELD } = await import(`./records.fixtures.js?run=${child.pid}`) as typeof import("./records.fixtures.js");
        async function feed(name: string) {
            const frame = HELD[name]!()[0];
            assert.ok(frame?.kind === "zcl");
            const sent = monoMs();
            control.write(JSON.stringify({ op: "feed", name }) + "\n");
            assert.deepEqual(await read(`feed ${name}`), { ok: true });
            return { name, hex: frame.bytes.toString("hex"), sent };
        }
        async function stop() {
            child.kill("SIGTERM");
            assert.equal(await within(closed, "service exit"), 0);
            assert.ok(readFileSync(networkPath, "utf8") === seed, "saved network changed at shutdown");
        }
        return { pid: child.pid!, feed, stop };
    }

    try {
        writeFileSync(networkPath, seed, { mode: 0o600 });
        writeFileSync(join(disk, "database.db"), oldDatabase(), { mode: 0o600 });
        const first = await serve();
        const follower = stream(true);
        const live = await subscribe(follower.read, first.pid);
        const other = stream(false);
        const initial = await subscribe(other.read, first.pid);
        assert.deepEqual(initial.start, live.start);
        const before = await first.feed("occupancy");
        const original = await live.rx(before);
        assert.deepEqual(await initial.rx(before), original);

        other.child.kill("SIGTERM");
        await within(other.closed, "subscriber exit");
        assert.equal(other.child.signalCode, "SIGTERM");
        const missed = await live.rx(await first.feed("contact"));
        const returning = stream(false);
        const replay = await subscribe(returning.read, first.pid);
        assert.deepEqual(replay.start, live.start);
        assert.deepEqual(replay.network, live.network);
        assert.deepEqual(await replay.receipt("frame"), original);
        assert.deepEqual(await replay.receipt("frame"), missed);
        const after = await first.feed("short_value");
        assert.deepEqual(await replay.rx(after), await live.rx(after));

        await first.stop();
        await live.disconnected();
        await replay.disconnected();
        assert.equal(await within(returning.closed, "no-follow exit"), 0);

        const second = await serve();
        const resumed = await subscribe(follower.read, second.pid);
        assert.notEqual(resumed.start.run_id, live.start.run_id);
        // Keep the same read pending across the negative control. No stale
        // line can be discarded between the timeout and the actual feed.
        const recovery = resumed.receipt("frame", "fresh RX after restart");
        await t.test("withholding the final feed times out despite a successful network start", async () => {
            await assert.rejects(within(recovery, "fresh RX", 250), /^Error: fresh RX timed out after 250 ms$/);
        });
        await resumed.rx(await second.feed("tuya_presence"), recovery);
        await second.stop();
        await resumed.disconnected();
    } finally {
        for (const child of children.keys()) {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
        await Promise.allSettled(children.values());
    }
});
