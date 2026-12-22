// SPDX-License-Identifier: GPL-3.0-or-later
// RAD-03A (#2178). One synthetic coordinator run, two real CLI subscribers.
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { HELD, NETWORK, oldDatabase } from "./records.fixtures.js";
import type { Stamp } from "./stamp.js";

const cli = join(import.meta.dirname, "cli.js");
const limit = { timeout: 30_000, killSignal: "SIGKILL" } as const;
const before = 4;
const burst = 196;
const after = 3;
const startup = ["service_start", "network_start"];
const shutdown = ["service_stop", "permit_join", "port_closed", "service_stopped"];
const prefix = startup.length + before;
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const now = (): number => Number(process.hrtime.bigint() / 1000n) / 1000;
type Line = Stamp & { type: string; dir?: string; raw_hex?: string; ok?: boolean; result?: string };

// Generate the input in this process, with its own fresh fixture counter, before opening any socket.
function inputs(): string[] {
    const hex = Array.from({ length: before + burst + 1 + after }, () => {
        const frames = HELD.occupancy!();
        assert.equal(frames.length, 1);
        const frame = frames[0]!;
        assert.equal(frame.kind, "zcl");
        return frame.bytes.toString("hex");
    });
    assert.equal(new Set(hex).size, 200);
    assert.deepEqual(hex.slice(200), hex.slice(0, before), "fixture wraps after 200 reports");
    return hex;
}

// The expected last sequence includes the private status reply. Check both ends as well as interior holes.
function checkRanges(lines: Line[], last: number): void {
    const seen = new Set(lines.map(l => l.seq));
    const ranges: string[] = [];
    for (let i = 1; i <= last; i++) {
        if (seen.has(i)) continue;
        const start = i;
        while (i < last && !seen.has(i + 1)) i++;
        ranges.push(start === i ? String(i) : `${start}-${i}`);
    }
    assert.equal(ranges.length, 0, `missing receipt ranges: ${ranges.join(", ")}`);
}

function note(line: Record<string, unknown>, event: string): void {
    assert.equal(line.type, "client_note");
    assert.equal(line.origin, "client");
    assert.equal(line.event, event);
    assert.ok(!("seq" in line || "run_id" in line));
}

// Only service receipts advance the checkpoint. On EOF (including a killed CLI) or
// an early disconnect, name the missing sequences among inputs already sent.
async function readThrough(output: AsyncIterator<string>, lines: Line[], last: number, status?: Line): Promise<void> {
    if (!lines.length) {
        const first = await output.next();
        if (!first.done) note(JSON.parse(first.value), "connected");
    }
    while (lines.length < last - (status ? 1 : 0)) {
        const next = await output.next();
        if (next.done) break;
        const line = JSON.parse(next.value);
        if (line.type === "client_note") {
            note(line, "disconnected");
            break;
        }
        lines.push(line);
        if (line.seq === last) break;
    }
    checkRanges(status ? [...lines, status] : lines, last);
}

function compare(lines: Line[], expected: string[], from: number): void {
    const count = startup.length + expected.length + 1 + shutdown.length;
    checkRanges(lines, count);
    assert.equal(lines.length, count, "receipt multiplicity including private reply");
    const run = lines[0]!.run_id;
    assert.match(run, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    let last = from;
    const to = now();
    for (const [i, line] of lines.entries()) {
        assert.equal(line.run_id, run);
        assert.equal(line.seq, i + 1, "one new receipt per line in emission order");
        assert.equal(line.boot_id, boot);
        assert.ok(Number.isFinite(line.mono_ms) && line.mono_ms >= last && line.mono_ms <= to, `mono_ms at seq ${line.seq}`);
        last = line.mono_ms;
    }
    assert.deepEqual(lines.slice(0, startup.length).map(l => l.type), startup);
    assert.equal(lines[1]!.result, "resumed");
    assert.equal(lines[prefix]!.type, "status");
    assert.equal(lines[prefix]!.ok, true);
    assert.deepEqual(lines.slice(-shutdown.length).map(l => l.type), shutdown);
    const rx = [...lines.slice(startup.length, prefix), ...lines.slice(prefix + 1, -shutdown.length)];
    for (const [i, line] of rx.entries()) {
        assert.equal(line.type, "frame");
        assert.equal(line.dir, "rx");
        assert.equal(line.raw_hex, expected[i], `full RX bytes for input ${i + 1}`);
    }
    assert.ok(rx[200]!.mono_ms - rx[199]!.mono_ms >= 90, "delayed report after the 100 ms pause");
    for (let i = 0; i < before; i++) {
        assert.equal(rx[200 + i]!.raw_hex, rx[i]!.raw_hex);
        assert.notEqual(rx[200 + i]!.seq, rx[i]!.seq, "identical input is a new receipt");
    }
}

test("RAD-03A: EOF and disconnect report missing replay ranges excluding the private reply", async () => {
    const status: Line = { type: "status", seq: 7, run_id: "test", boot_id: boot, mono_ms: now() };
    async function* partial(disconnect: boolean) {
        yield JSON.stringify({ type: "client_note", origin: "client", event: "connected" });
        for (const seq of [1, 2, 3, 4, 5, 6, 9]) yield JSON.stringify({ type: "frame", seq });
        if (disconnect) yield JSON.stringify({ type: "client_note", origin: "client", event: "disconnected" });
    }
    for (const disconnect of [false, true]) {
        await assert.rejects(readThrough(partial(disconnect), [], 11, status), /missing receipt ranges: 8, 10-11/);
    }
});

test("RAD-03A: full RX bytes, replay stamps and repeated inputs across a subscriber outage", { timeout: 60_000 }, async t => {
    const expected = inputs();
    const dir = mkdtempSync("/dev/shm/radio-replay-");
    const disk = mkdtempSync(join(tmpdir(), "radio-replay-"));
    const env = {
        PATH: process.env.PATH, HOME: dir, XDG_RUNTIME_DIR: dir, NOGA_RADIO_STATE: disk,
        NOGA_RADIO_DATA: join(dir, "mem"), NOGA_RADIO_SOCKET: join(dir, "radio.sock"), NOGA_RADIO_PORT: "/dev/ttyFAKE0",
    };
    const children: ChildProcess[] = [];
    function track(child: ChildProcess) {
        children.push(child);
        return once(child, "close");
    }
    t.after(async () => {
        for (const child of children) {
            if (child.exitCode === null && child.signalCode === null) {
                const closed = once(child, "close");
                child.kill("SIGKILL");
                await closed;
            }
        }
        for (const path of [disk, dir]) rmSync(path, { recursive: true, force: true });
    });

    // Wait for actual backlog lines before feeding live data. A connected note alone precedes subscribe.
    function subscribe(status?: Line) {
        const child = spawn(process.execPath, [cli, "stream", "--no-follow"], { env, ...limit });
        const closed = track(child);
        const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        const lines: Line[] = [];
        async function finish(): Promise<Line[]> {
            if (status) {
                await readThrough(output, lines, startup.length + expected.length + 1 + shutdown.length, status);
                const disconnected = await output.next();
                assert.ok(!disconnected.done, "expected disconnect note");
                note(JSON.parse(disconnected.value), "disconnected");
            } else {
                child.kill("SIGTERM");
            }
            assert.ok((await output.next()).done, "unexpected extra stream line");
            assert.deepEqual(await closed, status ? [0, null] : [null, "SIGTERM"]);
            return lines;
        }
        return { readThrough: (last: number) => readThrough(output, lines, last, status), finish };
    }

    writeFileSync(join(disk, "network.json"), JSON.stringify(NETWORK), { mode: 0o600 });
    writeFileSync(join(disk, "database.db"), oldDatabase(), { mode: 0o600 });
    const from = now();
    const radio = spawn(process.execPath, [
        join(import.meta.dirname, "records-harness.fixtures.js"), join(import.meta.dirname, "service.js"), String(Date.now()),
    ], { env, ...limit, stdio: ["ignore", "ignore", "inherit", "pipe"] });
    const stopped = track(radio);
    const control = radio.stdio[3] as Duplex;
    const answers = createInterface({ input: control })[Symbol.asyncIterator]();
    async function answer(want: object): Promise<void> {
        const next = await answers.next();
        assert.ok(!next.done, "harness closed fd 3 before answering");
        assert.deepEqual(JSON.parse(next.value), want);
    }
    async function feed(n: number): Promise<void> {
        // One write, n commands: the harness starts each feed before waiting for the others to settle.
        control.write('{"op":"feed","name":"occupancy"}\n'.repeat(n));
        for (let i = 0; i < n; i++) await answer({ ok: true });
    }
    await answer({ ready: true });
    const first = subscribe();
    await first.readThrough(startup.length);
    await feed(before);
    await first.readThrough(prefix);
    const original = await first.finish();
    assert.equal(original.length, prefix);

    // No subscriber. Status spends a sequence number but never appears in the backlog.
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "status"], { env, ...limit });
    const status: Line = JSON.parse(stdout);
    await feed(burst);
    await delay(100);
    await feed(1);

    const second = subscribe(status);
    await second.readThrough(prefix + 1 + burst + 1); // private reply, burst and delayed RX
    await feed(after);
    radio.kill("SIGTERM");
    const replay = await second.finish();
    assert.deepEqual(await stopped, [0, null]);
    assert.deepEqual(replay.slice(0, prefix), original, "replay preserves the whole line including run, seq and stamp");

    // Count the shared prefix once. Insert only the private reply actually read, at its known position.
    const lines = [...original, status, ...replay.slice(prefix)];
    const check = (sample: Line[]) => compare(sample, expected, from);
    check(lines);
    t.diagnostic(`${expected.length} RX, ${prefix} replayed lines, private status seq ${status.seq}, ${lines.length} receipts, missing ranges: none (0)`);

    const index = prefix + 1; // first RX during the outage
    const hex = lines[index]!.raw_hex!;
    const changed = { ...lines[index]!, raw_hex: hex.slice(0, -2) + (hex.endsWith("00") ? "01" : "00") };
    assert.throws(() => check(lines.with(index, changed)), /full RX bytes/);
    assert.throws(() => check(lines.toSpliced(index, 1)), /missing receipt ranges: 8\b/);
    assert.throws(() => check([...original, ...lines]), /receipt multiplicity/);
});
