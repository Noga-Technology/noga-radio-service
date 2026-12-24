// SABBATH-RECORDS-CLOSED-1 (os #654): the test that defines the radio's closed records (SABBATH-PILOT-SCOPE-1 piece 5,
// "the test that defines it", extended as REVIEW-483 R1 asks: past the library's timers, across restart, stop and
// backup).
//
// The real service (dist/service.js) with the real pinned library (zigbee-herdsman 11.1.1) runs in a child process; only
// herdsman's Adapter is the fake coordinator of records.fixtures.ts, so herdsman's own Controller, Database, models and
// timers run as on a hub. Two runs: A is fed the held reports (once, then a hundred times each), B is fed none. Each
// run: start; the reports; herdsman's clock moved past its save interval (6 minutes) and past a day (its daily backup);
// backup_create; a clean stop; a start; a kill with no stop handler; a start; a clean stop. Compared at every step:
// every file name and every byte of the directory on disk, the events file (its stamps aside: the time of the service's
// own events), the journal (all the build wrote to stdout and stderr), and the backup answer. They are equal, except
// the network frame counters of coordinator_backup.json, which the fake coordinator advances for every frame it sends
// (the acknowledgement of a report among them): the one field piece 5 names as outside the invariant.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { HELD, MEMBERSHIP, NETWORK, OCC, OCC_MOVED, MOTION, oldDatabase, FRAME_COUNTER_START } from "./records.fixtures.js";
import { DEVICE_DROPPED, DEVICE_KEYS, ENDPOINT_DROPPED, ENDPOINT_KEYS, GROUP_DROPPED, GROUP_KEYS, formDatabase } from "./records.js";

const DIST = fileURLToPath(new URL(".", import.meta.url));
const HARNESS = join(DIST, "records-harness.fixtures.js");
const SERVICE = join(DIST, "service.js");
const WALL0 = Date.parse("2026-11-20T10:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

type Snapshot = Map<string, { bytes: Buffer; stat: string }>;
/**
 * CI-FLAKES-2 (#963): the longest any one step of a run may take (a start, an answer on fd 3 or the socket, the exit
 * after SIGTERM). Every step takes well under 2 s, a hundred feeds included. A run that has not answered by then is
 * stuck: the step fails with what the run said (its exit, journal, events and stream), not silently at the test's
 * timeout. Seen on CI on 26.11: "removal controls" timed out at 180 s, a start exited 1, a request met no socket. The
 * cause was outside the test: noga-ci's systemd-logind removed the user's /dev/shm entries at every full logout.
 */
const STEP_MS = 60_000;

/** One hub: a directory on disk, a memory directory, the service's runs one after another. */
class Hub {
    readonly disk = mkdtempSync(join(tmpdir(), "noga-radio-closed-disk-"));
    readonly mem = mkdtempSync(join("/dev/shm", "noga-radio-closed-mem-"));
    readonly run = mkdtempSync(join("/dev/shm", "noga-radio-closed-run-"));
    journal = "";
    wall = WALL0;
    counter = FRAME_COUNTER_START;
    stream: Record<string, unknown>[] = [];
    private proc: ChildProcess | null = null;
    private waiting: ((l: Record<string, unknown>) => void) | null = null;
    private exited: Promise<number | null> = Promise.resolve(null);
    private exitedWith: number | string | null = null;

    /** What this run said: its exit, the end of its journal, of the events file on disk and of the stream. */
    why(): string {
        const events = existsSync(join(this.disk, "events.jsonl")) ? readFileSync(join(this.disk, "events.jsonl"), "utf8").trim().split("\n").slice(-12).join("\n") : "(none)";
        // On a machine whose systemd-logind removes a user's /dev/shm entries at each full logout (RemoveIPC=yes, no
        // linger), this run's memory and run directories can vanish under it: CI-FLAKES-2's cause on noga-ci.
        const gone = [this.mem, this.run].filter((d) => !existsSync(d));
        return (gone.length > 0 ? `REMOVED FROM OUTSIDE THE TEST: ${gone.join(", ")} (see docs/evidence/963-ci-flakes-2/README.md)\n` : "")
            + `control ${this.control}, run ${this.proc?.exitCode === null && this.proc?.signalCode === null ? "still running" : `exited ${String(this.exitedWith)}`}\n`
            + `journal: ${this.journal.slice(-2000) || "(empty)"}\nevents.jsonl: ${events}\nstream: ${JSON.stringify(this.stream.slice(-6)).slice(0, 3000)}`;
    }
    /** `p`, or a failure naming the step and what the run said, after STEP_MS. */
    private within<T>(p: Promise<T>, step: string): Promise<T> {
        let t: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Error(`${step}: no answer within ${STEP_MS} ms\n${this.why()}`)), STEP_MS); });
        return Promise.race([p, late]).finally(() => clearTimeout(t));
    }

    constructor(readonly service = SERVICE, public control = "none", seed = true) {
        if (seed) {
            writeFileSync(join(this.disk, "network.json"), `${JSON.stringify(NETWORK)}\n`, { mode: 0o600 });
            writeFileSync(join(this.disk, "database.db"), oldDatabase(), { mode: 0o600 });
        }
    }
    get socket(): string { return join(this.run, "radio.sock"); }
    env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
        return {
            PATH: process.env.PATH, HOME: process.env.HOME, NOGA_RADIO_STATE: this.disk, NOGA_RADIO_DATA: this.mem, NOGA_RADIO_SOCKET: this.socket,
            NOGA_RADIO_PORT: "/dev/ttyFAKE0", XDG_RUNTIME_DIR: this.run, NOGA_TEST_FRAME_COUNTER: String(this.counter),
            // LABHUB-KEEP-ALL-1: the hub's keep-all setting is off unless a test turns it on (never this machine's own file).
            NOGA_KEEP_ALL_FILE: join(this.run, "no-keep-all.json"), ...extra,
        };
    }

    /** Starts a run; resolves when the network has started, or with the exit code when the build exits first. */
    async start(env?: NodeJS.ProcessEnv): Promise<"ready" | number | null> {
        const p = spawn(process.execPath, [HARNESS, this.service, String(this.wall), this.control], { env: env ?? this.env(), stdio: ["ignore", "pipe", "pipe", "pipe"] });
        this.proc = p;
        p.stdout!.on("data", (d: Buffer) => { this.journal += d.toString(); });
        p.stderr!.on("data", (d: Buffer) => { this.journal += d.toString(); });
        let buf = "";
        (p.stdio[3] as unknown as NodeJS.ReadWriteStream).on("data", (d: Buffer) => {
            buf += d.toString();
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
                const l = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
                buf = buf.slice(nl + 1);
                const w = this.waiting;
                this.waiting = null;
                w?.(l);
            }
        });
        this.exitedWith = null;
        this.exited = new Promise((r) => p.on("exit", (c, s) => { this.exitedWith = c ?? s; r(c); }));
        const ready = new Promise<"ready">((r) => { this.waiting = () => r("ready"); });
        const out = await this.within(Promise.race([ready, this.exited]), "start");
        if (out === "ready") await this.subscribe();
        return out;
    }
    /** start(), which must come up; otherwise a failure with what the run said. */
    async up(env?: NodeJS.ProcessEnv): Promise<void> {
        const out = await this.start(env);
        assert.equal(out, "ready", `the start did not come up\n${this.why()}`);
    }
    private async ask(o: Record<string, unknown>): Promise<Record<string, unknown>> {
        const r = new Promise<Record<string, unknown>>((res) => { this.waiting = res; });
        (this.proc!.stdio[3] as unknown as NodeJS.ReadWriteStream).write(`${JSON.stringify(o)}\n`);
        const a = await this.within(r, `ask ${JSON.stringify(o)}`);
        assert.equal(a.ok, true, JSON.stringify(a));
        return a;
    }
    async feed(name: string, times = 1): Promise<void> { await this.ask({ op: "feed", name, times }); }
    async advance(ms: number): Promise<number> {
        const r = await this.ask({ op: "advance", ms });
        await this.state();
        return r.fired as number;
    }
    async state(): Promise<void> {
        const s = await this.ask({ op: "state" });
        this.wall = s.wall as number;
        if (typeof s.frame_counter === "number") this.counter = s.frame_counter;
    }
    /** One request on the radio's socket; its one answer. */
    request(o: Record<string, unknown>): Promise<Record<string, unknown>> {
        return this.within(new Promise((resolve, reject) => {
            const c = connect(this.socket);
            let b = "";
            c.on("connect", () => c.write(`${JSON.stringify(o)}\n`));
            c.on("data", (d) => {
                b += d.toString();
                const nl = b.indexOf("\n");
                if (nl >= 0) { c.destroy(); resolve(JSON.parse(b.slice(0, nl)) as Record<string, unknown>); }
            });
            c.on("error", reject);
        }), `request ${JSON.stringify(o)}`);
    }
    private subscribe(): Promise<void> {
        return new Promise((resolve) => {
            const c = connect(this.socket);
            let b = "";
            c.on("connect", () => { c.write('{"op":"subscribe"}\n'); setTimeout(resolve, 20); });
            c.on("data", (d) => {
                b += d.toString();
                let nl: number;
                while ((nl = b.indexOf("\n")) >= 0) { this.stream.push(JSON.parse(b.slice(0, nl)) as Record<string, unknown>); b = b.slice(nl + 1); }
            });
            c.on("error", () => undefined);
        });
    }
    async stop(): Promise<number | null> {
        await this.state();
        this.proc!.kill("SIGTERM");
        return this.within(this.exited, "the exit after SIGTERM");
    }
    /** The exit code of a run that ends by itself. */
    exitCode(): Promise<number | null> { return this.within(this.exited, "the run's own exit"); }
    async kill(): Promise<number | null> {
        await this.state();
        this.proc!.kill("SIGKILL");
        return this.exited;
    }
    snapshot(): Snapshot {
        const s: Snapshot = new Map();
        for (const f of readdirSync(this.disk).sort()) {
            const p = join(this.disk, f);
            const st = statSync(p, { bigint: true });
            if (!st.isFile()) continue;
            s.set(f, { bytes: readFileSync(p), stat: `${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}` });
        }
        return s;
    }
    memoryDb(): string { return existsSync(join(this.mem, "database.db")) ? readFileSync(join(this.mem, "database.db"), "utf8") : ""; }
    done(): void {
        try { this.proc?.kill("SIGKILL"); } catch { /* gone */ }
        for (const d of [this.disk, this.mem, this.run]) rmSync(d, { recursive: true, force: true });
    }
}

/** coordinator_backup.json without the frame counters (the field outside the invariant). */
function withoutCounters(text: string): unknown {
    const u = JSON.parse(text) as { network_key?: { frame_counter?: unknown }; devices?: { link_key?: { tx_counter?: unknown; rx_counter?: unknown } }[] };
    if (u.network_key) delete u.network_key.frame_counter;
    for (const d of u.devices ?? []) if (d.link_key) { delete d.link_key.tx_counter; delete d.link_key.rx_counter; }
    return u;
}
/** The events file without the stamps (the time of the service's own events). */
function withoutStamps(text: string): unknown[] {
    return text.split("\n").filter(Boolean).map((l) => { const o = JSON.parse(l) as Record<string, unknown>; delete o.stamp; return o; });
}
/** What differs between two snapshots of the directory on disk, the counters and the events' stamps aside. */
function differences(a: Snapshot, b: Snapshot): string[] {
    const out: string[] = [];
    const names = new Set([...a.keys(), ...b.keys()]);
    for (const n of [...names].sort()) {
        const x = a.get(n);
        const y = b.get(n);
        if (!x || !y) { out.push(`${n}: only in ${x ? "A" : "B"}`); continue; }
        if (n === "coordinator_backup.json") {
            try { assert.deepEqual(withoutCounters(x.bytes.toString()), withoutCounters(y.bytes.toString())); } catch { out.push(`${n}: differs beyond the frame counters`); }
        } else if (n === "events.jsonl") {
            try { assert.deepEqual(withoutStamps(x.bytes.toString()), withoutStamps(y.bytes.toString())); } catch { out.push(`${n}: differs beyond the stamps`); }
        } else if (!x.bytes.equals(y.bytes)) {
            out.push(`${n}: bytes differ`);
        }
    }
    return out;
}
/** The files of a snapshot whose stat (inode, mtime, ctime, size) changed: a write, even of the same bytes. */
function touched(before: Snapshot, after: Snapshot): string[] {
    const out: string[] = [];
    for (const n of new Set([...before.keys(), ...after.keys()])) if (before.get(n)?.stat !== after.get(n)?.stat) out.push(n);
    return out.sort();
}
function backupDiff(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
    const fa = (a.backup as { files: Record<string, string> }).files;
    const fb = (b.backup as { files: Record<string, string> }).files;
    const out: string[] = [];
    for (const f of Object.keys({ ...fa, ...fb })) {
        const x = Buffer.from(fa[f] ?? "", "base64").toString();
        const y = Buffer.from(fb[f] ?? "", "base64").toString();
        if (f === "coordinator_backup.json") {
            try { assert.deepEqual(withoutCounters(x), withoutCounters(y)); } catch { out.push(`backup ${f}: differs beyond the counters`); }
        } else if (x !== y) out.push(`backup ${f}: differs`);
    }
    return out;
}

const HELD_NAMES = Object.keys(HELD);

interface Trace { steps: { name: string; snap: Snapshot }[]; backup: Record<string, unknown>; journal: string; memoryAfterTimers: string; stream: Record<string, unknown>[]; touchedBeforeBackup: string[] }

/** The defining run: the same steps for A (fed) and B (not fed). */
async function definingRun(fed: boolean, control = "none"): Promise<Trace> {
    const h = new Hub(SERVICE, control);
    const steps: Trace["steps"] = [];
    const mark = (name: string): void => { steps.push({ name, snap: h.snapshot() }); };
    try {
        await h.up();
        mark("started");
        if (fed) {
            for (const n of HELD_NAMES) await h.feed(n, 1);
            for (const n of HELD_NAMES) await h.feed(n, 100);
        }
        mark("reports");
        assert.ok(await h.advance(6 * MIN) >= 1, "herdsman's five-minute save ran");
        assert.ok(await h.advance(DAY) >= 1, "herdsman's daily backup ran");
        const memoryAfterTimers = h.memoryDb();
        mark("timers");
        const touchedBeforeBackup = touched(steps[0]!.snap, steps.at(-1)!.snap);
        const backup = await h.request({ op: "backup_create" });
        assert.equal(backup.ok, true, JSON.stringify(backup).slice(0, 300));
        mark("backup_create");
        assert.equal(await h.stop(), 0);
        mark("clean stop");
        await h.up();
        mark("start 2");
        if (fed) for (const n of HELD_NAMES) await h.feed(n, 1);
        assert.equal(await h.kill(), null, "killed, no stop handler");
        mark("kill");
        await h.up();
        mark("start 3");
        if (fed) for (const n of HELD_NAMES) await h.feed(n, 1);
        assert.equal(await h.stop(), 0);
        mark("clean stop 2");
        return { steps, backup, journal: h.journal, memoryAfterTimers, stream: h.stream, touchedBeforeBackup };
    } finally { h.done(); }
}

let A: Trace;
let B: Trace;

test("the defining test: run A fed every held report (once, then a hundred times) and run B fed none leave the same bytes on disk, in the events file, the journal and the backup answer, at every step", { timeout: 120_000 }, async () => {
    [A, B] = await Promise.all([definingRun(true), definingRun(false)]);
    assert.deepEqual(A.steps.map((s) => s.name), B.steps.map((s) => s.name));
    for (let i = 0; i < A.steps.length; i += 1) {
        assert.deepEqual(differences(A.steps[i]!.snap, B.steps[i]!.snap), [], `after "${A.steps[i]!.name}"`);
    }
    assert.deepEqual(backupDiff(A.backup, B.backup), [], "the backup answer");
    assert.equal(A.journal, "", "nothing written to stdout or stderr in run A");
    assert.equal(B.journal, "", "nor in run B");
    // The counters differ, and only they: the fake coordinator acknowledged A's reports.
    const ca = JSON.parse(A.steps.at(-1)!.snap.get("coordinator_backup.json")!.bytes.toString()) as { network_key: { frame_counter: number } };
    const cb = JSON.parse(B.steps.at(-1)!.snap.get("coordinator_backup.json")!.bytes.toString()) as { network_key: { frame_counter: number } };
    assert.ok(ca.network_key.frame_counter > cb.network_key.frame_counter, "A's coordinator sent more frames (its acknowledgements), so its counter is ahead");
});

test("not vacuous: in run A herdsman's own copy in memory does hold lastSeen and the reported values after its save interval; on disk and in the backup there is neither", () => {
    assert.ok(A && B, "the defining test ran");
    const mem = A.memoryAfterTimers.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const occ = mem.find((d) => d.ieeeAddr === OCC)!;
    assert.equal(typeof occ.lastSeen, "number", "the fixture reached herdsman's lastSeen");
    assert.deepEqual((occ.endpoints as Record<string, { clusters: Record<string, unknown> }>)["1"]!.clusters, { msOccupancySensing: { attributes: { occupancy: 1 } } }, "and its attribute cache, saved by its own timer");
    assert.ok(!B.memoryAfterTimers.includes('"lastSeen"'), "run B's copy never heard a device");
    for (const s of A.steps) {
        const db = s.snap.get("database.db")!.bytes.toString();
        assert.ok(!db.includes("lastSeen") && !db.includes("attributes") && !db.includes('"meta"'), `no lastSeen, no cached value, no meta on disk after "${s.name}"`);
    }
    const files = (A.backup.backup as { files: Record<string, string> }).files;
    const bdb = Buffer.from(files["database.db"]!, "base64").toString();
    assert.ok(!bdb.includes("lastSeen") && !bdb.includes("attributes"), "the backup's database.db has no lastSeen and no cached value");
    // The first start brought the old database to the closed form (the start that brings old files to the form).
    assert.equal(A.steps[0]!.snap.get("database.db")!.bytes.toString(), formDatabase(Buffer.from(oldDatabase())).toString());
});

test("only the four triggers write: between the start and backup_create nothing on disk was written at all (inode, mtime, ctime and size unchanged), in either run", () => {
    assert.ok(A && B, "the defining test ran");
    assert.deepEqual(A.touchedBeforeBackup, [], "run A: past herdsman's save timer and its daily backup, no file written");
    assert.deepEqual(B.touchedBeforeBackup, []);
});

test("the stream is unchanged: every held report reached the socket as its frame line, raw and unaltered", () => {
    assert.ok(A, "the defining test ran");
    const frames = A.stream.filter((l) => l.type === "frame" && l.dir === "rx");
    for (const n of HELD_NAMES.filter((x) => x !== "library_error")) {
        const want = (HELD[n]!()[0] as { bytes: Buffer }).bytes.toString("hex").slice(0, 20);
        assert.ok(frames.some((f) => String(f.raw_hex).startsWith(want.slice(0, 12))), `${n} is in the stream`);
    }
    assert.ok(A.stream.some((l) => l.type === "network_start"));
});

test("removal controls: each one makes the defining comparison fail", { timeout: 180_000 }, async () => {
    const found: Record<string, string[]> = {};
    for (const control of ["disk_path", "allow_lastseen", "timer_write", "backup_memory"]) {
        const [a, b] = await Promise.all([definingRun(true, control), definingRun(false, control)]);
        const diffs = [...a.steps.flatMap((s, i) => differences(s.snap, b.steps[i]!.snap).map((d) => `${s.name}: ${d}`)), ...backupDiff(a.backup, b.backup)];
        found[control] = diffs;
        assert.ok(diffs.length > 0, `${control}: the defining test would have failed`);
    }
    // Where each control shows (the first difference), for the evidence.
    process.stdout.write(`# removal controls: ${JSON.stringify(Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v.slice(0, 3)])))}\n`);
});

test("membership: a held report from a device whose address changed, and one on an endpoint the database does not know, change nothing on disk until the next command; after it, only that device's address and endpoint list", { timeout: 60_000 }, async () => {
    const m = new Hub();
    const b = new Hub();
    try {
        await m.up();
        await b.up();
        await m.feed("moved");
        await m.feed("new_endpoint");
        await m.advance(6 * MIN);
        await b.advance(6 * MIN);
        assert.deepEqual(differences(m.snapshot(), b.snapshot()), [], "equal to B until the next command");
        const before = m.snapshot();
        for (const h of [m, b]) assert.equal((await h.request({ op: "permit_join", seconds: 0 })).ok, true);
        const dm = m.snapshot().get("database.db")!.bytes.toString().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
        const db = b.snapshot().get("database.db")!.bytes.toString().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.equal(dm.length, db.length);
        for (let i = 0; i < dm.length; i += 1) {
            const x = dm[i]!;
            const y = db[i]!;
            if (x.ieeeAddr === OCC) {
                assert.equal(x.nwkAddr, OCC_MOVED, "the new address, saved at the command");
                assert.deepEqual({ ...x, nwkAddr: y.nwkAddr }, y, "and nothing else of OCC");
            } else if (x.ieeeAddr === MOTION) {
                assert.deepEqual(x.epList, [1, 2]);
                assert.deepEqual(Object.keys(x.endpoints as object), ["1", "2"]);
                assert.deepEqual((x.endpoints as Record<string, { clusters: unknown }>)["2"]!.clusters, {}, "the new endpoint has no cached value");
                assert.deepEqual({ ...x, epList: y.epList, endpoints: y.endpoints }, y, "and nothing else of MOTION");
            } else {
                assert.deepEqual(x, y);
            }
        }
        assert.ok(touched(before, m.snapshot()).includes("database.db"));
        assert.equal(await m.stop(), 0);
        assert.equal(await b.stop(), 0);
    } finally { m.done(); b.done(); }
});

test("a crash before the write: the new address is lost on disk; after the restart the device is asked who it is on its next frame, the address is corrected in memory, and the frame reached the stream in any case", { timeout: 60_000 }, async () => {
    const h = new Hub();
    try {
        await h.up();
        const initial = h.snapshot().get("database.db")!.bytes.toString();
        await h.feed("moved");
        assert.equal(await h.kill(), null);
        assert.equal(h.snapshot().get("database.db")!.bytes.toString(), initial, "the disk still has the old address");
        h.stream = [];
        await h.up();
        const before = (await h.request({ op: "status" })).devices as { ieee: string; nwk: string }[];
        assert.equal(before.find((d) => d.ieee === OCC)!.nwk, "0x7b01", "rebuilt from disk: the old address");
        await h.feed("from_moved");
        const after = (await h.request({ op: "status" })).devices as { ieee: string; nwk: string }[];
        assert.equal(after.find((d) => d.ieee === OCC)!.nwk, "0x7b99", "herdsman asked the device and corrected its address");
        const raw = (MEMBERSHIP.from_moved!()[1] as { bytes: Buffer }).bytes.toString("hex");
        assert.ok(h.stream.some((l) => l.type === "frame" && typeof l.raw_hex === "string" && l.raw_hex.slice(0, 30) === raw.slice(0, 30)), "the frame itself reached the stream, tapped at the port");
        assert.equal(h.snapshot().get("database.db")!.bytes.toString(), initial, "and nothing is written until the next command");
        assert.equal(await h.stop(), 0);
        assert.match(h.snapshot().get("database.db")!.bytes.toString(), /"ieeeAddr":"0x00158d0001a2b3c4","nwkAddr":31641/, "the clean stop saved it");
    } finally { h.done(); }
});

test("the library's start: an older build's files are brought to the closed form at the first start, and the next start writes nothing", { timeout: 60_000 }, async () => {
    const h = new Hub();
    try {
        writeFileSync(join(h.disk, "database.db.tmp"), "a write herdsman cut short");
        writeFileSync(join(h.disk, "database.db.tmp.2026-11-01T00-00-00.000Z"), oldDatabase());
        await h.up();
        const first = h.snapshot();
        assert.deepEqual([...first.keys()], ["coordinator_backup.json", "database.db", "events.jsonl", "network.json"], "herdsman's leftovers removed; the coordinator backup that was not on disk saved after the start");
        assert.equal(first.get("network.json")!.bytes.toString(), `${JSON.stringify(NETWORK)}\n`, "network.json was already in its form");
        assert.equal(await h.stop(), 0);
        const stopped = h.snapshot();
        await h.up();
        assert.deepEqual(touched(stopped, h.snapshot()).filter((n) => n !== "events.jsonl"), [], "a second start writes nothing but its events");
        assert.equal(await h.stop(), 0);
        assert.deepEqual(readdirSync(h.mem), [], "the clean stop emptied the memory directory");
    } finally { h.done(); }
});

test("the start refuses, exit 78 and nothing on disk changed: no NOGA_RADIO_STATE (an older unit), the memory directory on disk, the directories overlapping, no network", { timeout: 60_000 }, async () => {
    const h = new Hub();
    try {
        const before = h.snapshot();
        const { NOGA_RADIO_STATE: _s, ...older } = h.env();
        assert.equal(await h.start(older), 78, "an older unit (no NOGA_RADIO_STATE)");
        assert.equal(await h.start(h.env({ NOGA_RADIO_DATA: mkdtempSync(join(tmpdir(), "noga-radio-notmem-")) })), 78, "a memory directory on disk");
        assert.equal(await h.start(h.env({ NOGA_RADIO_DATA: h.disk })), 78, "the same directory");
        assert.deepEqual(touched(before, h.snapshot()).filter((n) => n !== "events.jsonl"), [], "nothing but events written");
        const ev = readFileSync(join(h.disk, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.deepEqual(ev.filter((e) => e.type === "error").map((e) => [e.where, e.code]), [["state_store", "memory_not_tmpfs"]], "the same directory refuses before the events file is opened (serveDirs)");
        const empty = new Hub(SERVICE, "none", false);
        try {
            assert.equal(await empty.start(), 78, "no network.json: nothing formed");
            assert.deepEqual([...empty.snapshot().keys()], ["events.jsonl"]);
        } finally { empty.done(); }
        assert.equal(h.journal, "");
    } finally { h.done(); }
});

test("every key the pinned library serialises is on the closed form's list or on its dropped list (an upgrade cannot add a field in silence)", () => {
    const req = createRequire(import.meta.url);
    const Device = (req("zigbee-herdsman/dist/controller/model/device.js") as { default: { fromDatabaseEntry(e: unknown): { toDatabaseEntry(): Record<string, unknown> } } }).default;
    const Group = (req("zigbee-herdsman/dist/controller/model/group.js") as { default: new (...a: unknown[]) => { toDatabaseRecord(): Record<string, unknown> } }).default;
    const entry = JSON.parse(oldDatabase().split("\n")[1]!) as Record<string, unknown>;
    const d = Device.fromDatabaseEntry(entry).toDatabaseEntry();
    const unknownDevice = Object.keys(d).filter((k) => !DEVICE_KEYS.includes(k) && !DEVICE_DROPPED.includes(k));
    assert.deepEqual(unknownDevice, [], "device keys");
    const e = (d.endpoints as Record<string, Record<string, unknown>>)["1"]!;
    assert.deepEqual(Object.keys(e).filter((k) => !ENDPOINT_KEYS.includes(k) && !ENDPOINT_DROPPED.includes(k)), [], "endpoint keys");
    const g = new Group(9, 7, [], {}).toDatabaseRecord();
    assert.deepEqual(Object.keys(g).filter((k) => !GROUP_KEYS.includes(k) && !GROUP_DROPPED.includes(k)), [], "group keys");
    // And the lists name only keys herdsman writes (no stale entry hides a renamed one).
    for (const k of [...DEVICE_KEYS, ...DEVICE_DROPPED]) assert.ok(k in d, `herdsman writes ${k}`);
    for (const k of [...ENDPOINT_KEYS, ...ENDPOINT_DROPPED]) assert.ok(k in e, `herdsman writes endpoint ${k}`);
});

// REVIEW-663 F1 (os #687): a save of the records that fails is never Ready and never success. Each fault is injected
// into the real service with the real pinned library (records-harness.fixtures.ts, `enospc:` and `dbsave_fails`); on PR
// #663 at 7897b09f every one of these tests fails (the start reached Ready, the commands answered ok: true, the stop
// emptied the memory directory and exited 0).

/** The events file's lines (the service's own record of what happened). */
function eventsOf(h: Hub): Record<string, unknown>[] {
    const p = join(h.disk, "events.jsonl");
    return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
}
const SEND = { op: "send", dst_nwk: "0x2d9b", dst_endpoint: 1, src_endpoint: 1, profile_id: 0x0104, cluster_id: 6, payload_hex: "010001" };

test("F1, the start: a start whose records cannot be saved is refused (78), with no network_start line and no link up", { timeout: 60_000 }, async () => {
    const h = new Hub(SERVICE, "enospc:start");
    try {
        assert.equal(await h.start(), 78, "refused, not retried by systemd (RestartPreventExitStatus=78)");
        const ev = eventsOf(h);
        assert.ok(ev.some((e) => e.type === "error" && e.where === "state_store" && e.code === "ENOSPC"), "the failure is an event");
        assert.ok(!ev.some((e) => e.type === "link" && e.state === "up"), "no link up: never Ready");
        assert.deepEqual(ev.filter((e) => e.type === "service_stop").map((e) => [e.reason, e.exit_code]), [["config", 78]]);
        h.control = "none";
        assert.equal(await h.start(), "ready", "the next start begins again from the disk");
        assert.ok(h.stream.some((l) => l.type === "network_start"));
        assert.equal(await h.stop(), 0);
    } finally { h.done(); }
});

test("F1, before a command: when the records cannot be saved first, permit_join, send, zdo, leave and forget are refused and nothing is sent or changed", { timeout: 60_000 }, async () => {
    const h = new Hub(SERVICE, "enospc:command");
    try {
        await h.up();
        await h.state();
        const counter = h.counter;
        const disk = h.snapshot();
        const requests = [
            { op: "permit_join", seconds: 0 }, SEND, { op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0005, payload_hex: "9b2d" },
            { op: "leave", ieee: MOTION, yes_leave: true }, { op: "forget", ieee: MOTION, yes_forget: true },
        ];
        for (const r of requests) {
            const a = await h.request(r);
            assert.equal(a.ok, false, `${r.op}: ${JSON.stringify(a)}`);
            assert.equal(a.saved, false, r.op);
            assert.match(String(a.error), /could not be saved to disk; nothing was done/, r.op);
            assert.equal(a.request, undefined, `${r.op}: nothing was handed to the radio`);
        }
        await h.state();
        assert.equal(h.counter, counter, "the coordinator sent no frame");
        assert.ok(!h.stream.some((l) => l.type === "command"), "no command line in the stream: nothing was done");
        const devices = (await h.request({ op: "status" })).devices as { ieee: string }[];
        assert.ok(devices.some((d) => d.ieee === MOTION), "the device is still in herdsman's table");
        assert.deepEqual(touched(disk, h.snapshot()).filter((n) => n !== "events.jsonl"), [], "nothing on disk changed");
        assert.deepEqual(eventsOf(h).filter((e) => e.type === "command").map((e) => [e.op, e.result]), requests.map((r) => [r.op, "refused"]));
        assert.equal(await h.stop(), 0, "the service went on serving; its stop saves (the stop's own trigger works)");
    } finally { h.done(); }
});

for (const op of ["leave", "forget"] as const) {
    test(`F1, after a ${op}: the change made in memory cannot be saved, so the reply says it is not kept, the service exits 75 and starts again from the disk, which still lists the device`, { timeout: 60_000 }, async () => {
        const h = new Hub(SERVICE, "enospc:command:2");
        try {
            await h.up();
            const disk = h.snapshot().get("database.db")!.bytes.toString();
            const a = await h.request(op === "leave" ? { op, ieee: MOTION, yes_leave: true } : { op, ieee: MOTION, yes_forget: true });
            assert.equal(a.ok, false, JSON.stringify(a));
            assert.equal(a.saved, false);
            assert.equal(a.removed_from_database, undefined, "not removed: the disk still lists it");
            assert.match(String(a.error), /not kept, and the service restarts from the records on disk/);
            assert.equal(typeof a.request, "object", "what was really done is said: the request was handed to the radio");
            if (op === "leave") assert.equal(a.leave_sent, true, "the leave was sent and answered: the reply does not pretend otherwise");
            else assert.equal(a.frames_sent, 0);
            assert.equal(await h.exitCode(), 75, "EX_TEMPFAIL: systemd restarts it once");
            assert.equal(h.snapshot().get("database.db")!.bytes.toString(), disk, "the disk is unchanged");
            assert.ok(eventsOf(h).some((e) => e.type === "service_stop" && e.exit_code === 75));
            h.control = "none";
            await h.up();
            const devices = (await h.request({ op: "status" })).devices as { ieee: string }[];
            assert.ok(devices.some((d) => d.ieee === MOTION), "rebuilt from disk: the device is listed, as the reply said");
            assert.equal(await h.stop(), 0);
        } finally { h.done(); }
    });
}

test("#3040 forget fails on the second peer: restart from the complete pre-command database", async () => {
    const h = new Hub(SERVICE, "second_binding_fails");
    try {
        const db = join(h.disk, "database.db");
        const peer = { cluster: 6, type: "endpoint", deviceIeeeAddress: OCC, endpointID: 1 };
        writeFileSync(db, oldDatabase().replace('"binds":[{', '"binds":[' + JSON.stringify(peer) + ',{')
            .replace('"binds":[]', '"binds":[' + JSON.stringify(peer) + ']'));
        await h.up();
        const before = readFileSync(db, "utf8");
        assert.equal(before.split(JSON.stringify(peer)).length, 3);
        const f = await h.request({ op: "forget", ieee: OCC, yes_forget: true });
        assert.equal(f.ok, false);
        assert.equal(readFileSync(db, "utf8"), before);
        assert.equal(f.saved, false);
        assert.equal(f.frames_sent, 0);
        assert.equal(await h.exitCode(), 75);
        h.control = "none";
        await h.up();
        const devices = (await h.request({ op: "status" })).devices as { ieee: string }[];
        assert.ok(devices.some(d => d.ieee === OCC));
        assert.equal(await h.stop(), 0);
        assert.equal(readFileSync(db, "utf8"), before);
    } finally { h.done(); }
});

test("#3040 forget retry confirms durable absence after a lost reply, with no device frame", async () => {
    const h = new Hub();
    try {
        await h.up();
        const req = { op: "forget", ieee: OCC, yes_forget: true };
        assert.equal((await h.request(req)).ok, true);
        await h.kill();
        h.control = "enospc:command";
        await h.up();
        const refused = await h.request({ ...req, confirm_absent: true });
        assert.deepEqual([refused.ok, refused.saved, refused.already_absent], [false, false, undefined]);
        await h.kill();
        h.control = "none";
        await h.up();
        const devices = (await h.request({ op: "status" })).devices as { ieee: string }[];
        assert.ok(!devices.some(d => d.ieee === OCC));
        const before = h.counter;
        const f = await h.request({ ...req, confirm_absent: true });
        assert.deepEqual([f.ok, f.ieee, f.already_absent, f.saved, f.frames_sent], [true, OCC, true, true, 0]);
        await h.state();
        assert.equal(h.counter, before);
        assert.equal(await h.stop(), 0);
        assert.ok(!readFileSync(join(h.disk, "database.db"), "utf8").includes(OCC));
    } finally { h.done(); }
});

test("#3040 herdsman emits only an announcement for the repeat join in the open window", async () => {
    const h = new Hub();
    try {
        await h.up();
        assert.equal((await h.request({ op: "forget", ieee: OCC, yes_forget: true })).ok, true);
        const events = () => h.stream.filter(l => l.ieee === OCC && ["device_joined", "device_announce"].includes(String(l.type))).map(l => l.type);
        await h.feed("join_then_announce");
        assert.deepEqual(events(), ["device_joined", "device_announce"]);
        assert.equal((await h.request({ op: "permit_join", seconds: 60 })).ok, true);
        await h.feed("join_then_announce");
        assert.deepEqual(events(), ["device_joined", "device_announce", "device_announce"]);
        assert.equal(await h.stop(), 0);
    } finally { h.done(); }
});

test("forget removes peer bindings and the device from disk without transmitting", async () => {
    const h = new Hub();
    try {
        const db = join(h.disk, "database.db");
        const peer = { cluster: 6, type: "endpoint", deviceIeeeAddress: OCC, endpointID: 1 };
        const original = oldDatabase();
        writeFileSync(db, original.replace('"binds":[{', '"binds":[' + JSON.stringify(peer) + ',{'));
        await h.up();
        await h.state();
        const before = h.counter;
        const f = await h.request({ op: "forget", ieee: OCC, yes_forget: true });
        assert.deepEqual([f.ok, f.removed_from_database, f.frames_sent], [true, true, 0]);
        await h.state();
        assert.equal(h.counter, before);
        assert.equal(readFileSync(db, "utf8").includes(OCC), false);
        assert.match(readFileSync(db, "utf8"), /"deviceIeeeAddress":/); // unrelated coordinator binding
        assert.equal(await h.stop(), 0);
    } finally { h.done(); }
});

test("F1, the normal path: a leave and a forget whose saves succeed answer ok with removed_from_database, and the disk no longer lists the device", { timeout: 60_000 }, async () => {
    const h = new Hub();
    try {
        await h.up();
        const l = await h.request({ op: "leave", ieee: MOTION, yes_leave: true });
        assert.equal(l.ok, true, JSON.stringify(l));
        assert.equal(l.removed_from_database, true);
        assert.ok(!h.snapshot().get("database.db")!.bytes.toString().includes(MOTION), "saved at the command");
        const f = await h.request({ op: "forget", ieee: OCC, yes_forget: true });
        assert.equal(f.ok, true, JSON.stringify(f));
        assert.ok(!h.snapshot().get("database.db")!.bytes.toString().includes(OCC));
        assert.equal(await h.stop(), 0);
    } finally { h.done(); }
});

test("LABHUB-KEEP-ALL-1, FIX-908 (#913): off, the start's closed form and a leave lose the older bytes; on, every older byte of database.db and events.jsonl is in keep-all.archive first, the active files are as before (closed, the device gone), and one data_held line says so", { timeout: 60_000 }, async () => {
    const strange = '{"v":1,"type":"old_technical_event","raw_hex":"abcd"}\n';
    const run = async (on: boolean): Promise<{ h: Hub; db0: Buffer; ev0: Buffer; afterStart: Buffer }> => {
        const h = new Hub();
        writeFileSync(join(h.disk, "events.jsonl"), strange, { mode: 0o600 });
        const db0 = readFileSync(join(h.disk, "database.db"));
        const ev0 = readFileSync(join(h.disk, "events.jsonl"));
        const setting = join(h.run, "keep-all.json");
        if (on) writeFileSync(setting, '{"ruling":"F-0044"}\n');
        assert.equal(await h.start(h.env({ NOGA_KEEP_ALL_FILE: setting })), "ready");
        const afterStart = readFileSync(join(h.disk, "database.db"));
        const l = await h.request({ op: "leave", ieee: MOTION, yes_leave: true });
        assert.equal(l.ok, true, JSON.stringify(l));
        assert.equal(await h.stop(), 0);
        return { h, db0, ev0, afterStart };
    };
    const archive = (h: Hub): string => join(h.disk, "keep-all.archive");
    const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
    const off = await run(false);
    try {
        assert.equal(existsSync(archive(off.h)), false, "off: no archive");
        assert.ok(!off.afterStart.equals(off.db0), "off: the start rewrote database.db (lastSeen and cached values gone)");
        assert.ok(!readFileSync(join(off.h.disk, "events.jsonl"), "utf8").includes("old_technical_event"), "off: the line outside the grammar is gone");
        assert.ok(!readFileSync(join(off.h.disk, "events.jsonl"), "utf8").includes("data_held"));
    } finally { off.h.done(); }
    const on = await run(true);
    try {
        assert.equal(readFileSync(join(archive(on.h), `database.db.${sha(on.db0)}`)).equals(on.db0), true, "on: the database as it lay before the start, byte for byte");
        const evEntry = readdirSync(archive(on.h)).filter((n) => n.startsWith("events.jsonl."));
        assert.equal(evEntry.length, 1);
        const evKept = readFileSync(join(archive(on.h), evEntry[0]!));
        assert.equal(evKept.subarray(0, on.ev0.length).equals(on.ev0), true, "on: the events file as it lay before the start's rewrite (the old line, then this start's service_start), byte for byte");
        assert.equal(readFileSync(join(archive(on.h), `database.db.${sha(on.afterStart)}`)).equals(on.afterStart), true, "on: the database the leave changed, with the device, byte for byte");
        assert.ok(on.afterStart.toString().includes(MOTION));
        const active = readFileSync(join(on.h.disk, "database.db"));
        assert.ok(!active.toString().includes(MOTION), "on: the leave is in force on disk");
        assert.equal(active.equals(formDatabase(active)), true, "on: the active database is in its closed form");
        assert.ok(!/lastSeen/.test(active.toString()));
        const events = readFileSync(join(on.h.disk, "events.jsonl"), "utf8");
        assert.ok(!events.includes("old_technical_event"), "on: the active events file is in its closed form");
        const held = events.split("\n").filter(Boolean).map((x) => JSON.parse(x) as Record<string, unknown>).filter((x) => x.type === "data_held");
        assert.deepEqual(held.map((x) => [x.path, x.ruling]), [["state_archive", "F-0044"]], "one data_held line in the process");
        const ix = readFileSync(join(archive(on.h), "index.jsonl"), "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x) as Record<string, unknown>);
        assert.ok(ix.some((x) => x.file === "database.db" && x.why === "start") && ix.some((x) => x.file === "events.jsonl" && x.why === "start") && ix.some((x) => x.file === "database.db" && x.why === "command"));
        assert.deepEqual(on.h.snapshot().has("keep-all.archive"), false, "the archive is a directory beside the files, never one of them");
    } finally { on.h.done(); }
});

test("F1, the stop: when the records cannot be saved at a clean stop, the memory copies are kept and the stop exits 78 (not clean); the next start rebuilds from the disk", { timeout: 60_000 }, async () => {
    const h = new Hub(SERVICE, "enospc:stop");
    try {
        await h.up();
        await h.feed("moved");
        assert.equal(await h.stop(), 78);
        assert.ok(readdirSync(h.mem).includes("database.db"), "herdsman's copy is kept: the only holder of what changed since the last save");
        assert.match(readFileSync(join(h.mem, "database.db"), "utf8"), /"nwkAddr":31641/, "with the change the disk does not have");
        assert.deepEqual(eventsOf(h).filter((e) => e.type === "service_stop").map((e) => [e.reason, e.exit_code]), [["exit", 78]]);
        assert.ok(h.stream.some((l) => l.type === "error" && l.where === "stop"), "the stream says the copies are kept");
        h.control = "none";
        await h.up();
        assert.equal(await h.stop(), 0);
        assert.deepEqual(readdirSync(h.mem), [], "a clean stop empties it");
    } finally { h.done(); }
});

test("F1, herdsman's model cannot reach its memory copy: the command is refused, and the older copy is not saved in its place", { timeout: 60_000 }, async () => {
    const h = new Hub(SERVICE, "dbsave_fails");
    try {
        await h.up();
        await h.feed("moved");
        const disk = h.snapshot();
        const a = await h.request({ op: "permit_join", seconds: 0 });
        assert.equal(a.ok, false, JSON.stringify(a));
        assert.equal(a.saved, false);
        assert.deepEqual(touched(disk, h.snapshot()).filter((n) => n !== "events.jsonl"), [], "nothing written from the older copy");
        assert.ok(!h.stream.some((l) => l.type === "command"));
    } finally { h.done(); }
});

test("the copies of protocol-common's two writers are byte-identical (where the monorepo is present)", () => {
    for (const f of ["events.ts", "state-store.ts"]) {
        const common = fileURLToPath(new URL(`../../protocol-common/src/${f}`, import.meta.url));
        if (!existsSync(common)) continue;
        assert.equal(readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), "utf8"), readFileSync(common, "utf8"), f);
    }
});

test("source scan: no file write outside the two writers, no library path on disk, no debug variable, no stdout or stderr in the service, no hold message, lease or release timer", () => {
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    // A node file-writing call, bare or as fs./fsp./promises. (a method of the state store, store.writeFile(), is the module itself).
    const NAMES = "writeFileSync|appendFileSync|renameSync|copyFileSync|cpSync|createWriteStream|writeSync|mkdirSync|rmSync|rmdirSync|unlinkSync|chmodSync|chownSync|truncateSync|symlinkSync|linkSync|writeFile|appendFile|rename|copyFile|mkdir|unlink|truncate|rm";
    const WRITE = new RegExp(`(?:^|[^.\\w])(?:${NAMES})\\s*\\(|\\b(?:fs|fsp|promises)\\.(?:${NAMES})\\s*\\(`);
    /** Lines allowed outside the writers: the socket (not a record) in service.ts. */
    const allowed = [/unlinkSync\(paths\.socketPath\)/, /chmodSync\(paths\.socketPath, paths\.socketMode\)/];
    const offenders: string[] = [];
    for (const f of readdirSync(src).filter((x) => x.endsWith(".ts") && !x.endsWith(".test.ts") && !x.endsWith(".fixtures.ts"))) {
        const text = readFileSync(join(src, f), "utf8");
        text.split("\n").forEach((line, i) => {
            if (/^\s*(\/\/|\*)/.test(line)) return;
            if (f !== "events.ts" && f !== "state-store.ts" && WRITE.test(line) && !allowed.some((a) => a.test(line))) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
            if (/NOGA_RADIO_DEBUG|NOGA_[A-Z]+_DEBUG/.test(line)) offenders.push(`${f}:${i + 1}: a debug variable`);
            if (/log[_-]?hold|logHold|hold[_-]?lease|holdLease|log[_-]?release|logRelease/i.test(line)) offenders.push(`${f}:${i + 1}: a hold message, lease or release`);
        });
        if (f === "service.ts") {
            if (/process\.(stdout|stderr)\.write|console\./.test(text)) offenders.push("service.ts: writes to stdout or stderr");
            const ctor = text.slice(text.indexOf("new herdsman.Controller("));
            for (const k of ["databasePath", "databaseBackupPath", "backupPath"]) {
                const m = new RegExp(`${k}:\\s*([^,\\n]+)`).exec(ctor);
                if (!m || m[1]!.trim() !== `lib.${k}`) offenders.push(`service.ts: herdsman's ${k} is not the memory copy (${m?.[1] ?? "absent"})`);
            }
        }
    }
    assert.deepEqual(offenders, []);
});
