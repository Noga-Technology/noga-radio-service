// SPDX-License-Identifier: GPL-3.0-or-later
// RAD-01C (os #1998; NOGA-RADIO-RELIABILITY-001 RAD-01): one synthetic report, compared with its whole receipt on the
// radio's socket. The real service and library run under the default harness (records-harness.fixtures.ts, fake
// coordinator); the report is fed on fd 3 and read back by a subscriber, stamps kept. Each run is a new process with new
// directories. Reconnection, bursts and replay are RAD-03's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NETWORK, oldDatabase } from "./records.fixtures.js";
import { Subscriber, type StreamLine } from "./subscriber.fixtures.js";

const DIST = fileURLToPath(new URL(".", import.meta.url));
/** The longest any one step may take (records-closed.test.ts, CI-FLAKES-2). */
const STEP_MS = 60_000;
/** How long the run that is fed nothing waits for the frame that does not come. */
const ABSENT_MS = 500;

/**
 * The whole MT frame the harness feeds as "occupancy" on a run's first feed, written out by hand from the layout and not
 * built by the fixture's code. Synthetic: a test input, not evidence of any sensor.
 */
const REPORT_HEX = [
    "fe", "1b", "4481",   // SOF, data length 27, AF_INCOMING_MSG
    "0000", "0604",       // group 0, cluster 0x0406 (occupancy sensing)
    "017b", "01", "01",   // source 0x7b01, source endpoint 1, destination endpoint 1
    "00", "50", "00",     // not a broadcast, link quality 80, no security
    "01020304", "00",     // timestamp, transaction sequence
    "07",                 // ZCL length 7:
    "18", "15", "0a",     //   frame control, sequence 21, report attributes
    "0000", "18", "01",   //   attribute 0 (occupancy), map8, occupied
    "017b", "1d",         // MAC source 0x7b01, radius
    "8c",                 // FCS
].join("");

const isRx = (l: StreamLine): boolean => l.type === "frame" && l.dir === "rx";

/** service_start, network_start and one RX frame, once each and in this order; the frame's bytes are all of `hex`. */
function assertReceipt(lines: StreamLine[], hex: string): void {
    const seen = lines.filter((l) => l.type === "service_start" || l.type === "network_start" || isRx(l));
    assert.deepEqual(seen.map((l) => l.type), ["service_start", "network_start", "frame"], "one of each, in order");
    assert.equal(seen[2]!.raw_hex, hex, "raw_hex, every byte");
}

/** CLOCK_MONOTONIC in ms, the clock of the service's stamps, shared by every process of this boot. */
const monoMs = (): number => Number(process.hrtime.bigint() / 1000n) / 1000;

/** One run's stamps: its lines are the whole stream from sequence 1, read between `from` and `to` on this boot's clock. */
function assertStamps(lines: StreamLine[], from: number, to: number): void {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    assert.match(String(lines[0]!.run_id), /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    let last = from;
    lines.forEach((l, i) => {
        assert.equal(l.seq, i + 1, `seq of line ${i} (${l.type}): from 1, none missing`);
        assert.equal(l.boot_id, bootId, `boot_id of seq ${i + 1}`);
        assert.equal(l.run_id, lines[0]!.run_id, `run_id of seq ${i + 1}`);
        const at = l.mono_ms;
        assert.ok(typeof at === "number" && at >= last && at <= to, `mono_ms of seq ${i + 1}: ${String(at)}, expected ${last}..${to}`);
        last = at;
    });
}

/** One fresh run: start, subscribe, then either feed the report once or nothing, then a clean stop. */
async function run(fed: boolean): Promise<{ lines: StreamLine[]; from: number; to: number }> {
    const disk = mkdtempSync(join(tmpdir(), "noga-radio-receipt-disk-"));
    const mem = mkdtempSync(join("/dev/shm", "noga-radio-receipt-mem-"));
    const dir = mkdtempSync(join("/dev/shm", "noga-radio-receipt-run-"));
    writeFileSync(join(disk, "network.json"), `${JSON.stringify(NETWORK)}\n`, { mode: 0o600 });
    writeFileSync(join(disk, "database.db"), oldDatabase(), { mode: 0o600 });
    const socket = join(dir, "radio.sock");
    const env = {
        PATH: process.env.PATH, HOME: process.env.HOME, NOGA_RADIO_STATE: disk, NOGA_RADIO_DATA: mem, NOGA_RADIO_SOCKET: socket,
        NOGA_RADIO_PORT: "/dev/ttyFAKE0", XDG_RUNTIME_DIR: dir, NOGA_KEEP_ALL_FILE: join(dir, "no-keep-all.json"),
    };
    const from = monoMs();
    const p = spawn(process.execPath, [join(DIST, "records-harness.fixtures.js"), join(DIST, "service.js"), String(Date.parse("2026-11-20T10:00:00Z"))], { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    let journal = "";
    p.stdout!.on("data", (d: Buffer) => { journal += d.toString(); });
    p.stderr!.on("data", (d: Buffer) => { journal += d.toString(); });
    const ctl = p.stdio[3] as unknown as NodeJS.ReadWriteStream;
    const exited = new Promise<number | string | null>((r) => p.on("exit", (code, signal) => r(code ?? signal)));
    /** The next line on fd 3, or a failure when the run exits or says nothing. */
    const answer = (step: string): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
        let b = "";
        const timer = setTimeout(() => reject(new Error(`${step}: no answer within ${STEP_MS} ms; journal: ${journal}`)), STEP_MS);
        const read = (d: Buffer): void => {
            b += d.toString();
            const nl = b.indexOf("\n");
            if (nl < 0) return;
            clearTimeout(timer);
            ctl.off("data", read);
            resolve(JSON.parse(b.slice(0, nl)) as Record<string, unknown>);
        };
        ctl.on("data", read);
        void exited.then((code) => { clearTimeout(timer); reject(new Error(`${step}: the run exited ${String(code)}; journal: ${journal}`)); });
    });
    let sub: Subscriber | null = null;
    try {
        assert.equal((await answer("start")).ready, true);
        sub = Subscriber.subscribe(socket);
        await sub.waitFor("network_start", (l) => l.type === "network_start", STEP_MS);
        if (fed) {
            const fedAnswer = answer("feed");
            ctl.write(`${JSON.stringify({ op: "feed", name: "occupancy" })}\n`);
            assert.equal((await fedAnswer).ok, true);
            await sub.waitFor("RX frame", isRx, STEP_MS);
        } else {
            await assert.rejects(sub.waitFor("RX frame", isRx, ABSENT_MS), /^Error: no RX frame within/);
        }
        // service_stop closes the count: every line the run emitted before it has arrived, a second copy included.
        p.kill("SIGTERM");
        await sub.waitFor("service_stop", (l) => l.type === "service_stop", STEP_MS);
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<string>((r) => { timer = setTimeout(() => r("still running"), STEP_MS); });
        assert.equal(await Promise.race([exited, late]).finally(() => clearTimeout(timer)), 0, `the exit after SIGTERM; journal: ${journal}`);
        await sub.close(STEP_MS);
        // Read after the exit: every line of the run was stamped before this.
        const to = monoMs();
        assert.equal(journal, "", "nothing on stdout or stderr");
        return { lines: sub.lines, from, to };
    } finally {
        p.kill("SIGKILL");
        await sub?.close(STEP_MS);
        for (const d of [disk, mem, dir]) rmSync(d, { recursive: true, force: true });
    }
}

test("two fresh runs: each receipt is service_start, network_start and one RX frame with every byte of the report, stamped from seq 1 by its own run", { timeout: 4 * STEP_MS }, async () => {
    const first = await run(true);
    const second = await run(true);
    for (const r of [first, second]) {
        assertReceipt(r.lines, REPORT_HEX);
        assertStamps(r.lines, r.from, r.to);
    }
    assert.notEqual(second.lines[0]!.run_id, first.lines[0]!.run_id, "a new run_id per process");

    // The comparison can fail: the received stream with its last byte changed, or without its frame.
    const changed = REPORT_HEX.slice(0, -2) + "8d";
    const altered = first.lines.map((l) => (isRx(l) ? { ...l, raw_hex: changed } : l));
    assert.throws(() => assertReceipt(altered, REPORT_HEX), { message: /raw_hex, every byte/ }, "a changed trailing byte");
    assert.throws(() => assertReceipt(first.lines.filter((l) => !isRx(l)), REPORT_HEX), { message: /one of each, in order/ }, "a missing frame");
});

test("a missing frame: a run that is fed nothing times out waiting for it, and its receipt fails the comparison", { timeout: 2 * STEP_MS }, async () => {
    const r = await run(false);
    assert.throws(() => assertReceipt(r.lines, REPORT_HEX), { message: /one of each, in order/ });
});
