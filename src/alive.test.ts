// RADIO-HUNG-1 (#3896): an antenna that takes every byte and says nothing is noticed. The rule on a clock that the test moves; then
// herdsman 11.1.1's own Znp, Ezsp and Driver over a made-up antenna (antenna.fixtures.ts) of each kind; then the service itself, whose
// antenna hangs at the start. Every answer here is SYNTHESIZED: no real stick has been tried (the lab trial is a card of its own).

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ANSWER_MS, Alive, QUIET_MS, UNANSWERED, watchAntenna, type AliveTimes, type Silence } from "./alive.js";
import { install, stop, type Behave } from "./antenna.fixtures.js";
import type { AdapterKind } from "./adapters.js";
import { Sends } from "./fence.js";
import { NETWORK, oldDatabase } from "./records.fixtures.js";
import type { SendRequest } from "./send.js";
import { sendDeconz, sendEmber, sendZstack } from "./senders.js";
import { monoMs } from "./stamp.js";

after(stop);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The rule alone. `asked` counts the questions; `replies` false: nobody answers them. */
function rule(o: { ask?: boolean } = {}) {
    let t = 1_000_000;
    const w = { asked: 0, replies: true, busy: false, delay: 0, said: [] as { silent: boolean; at: number; s: Silence }[] };
    const due: { at: number; fn: () => void }[] = [];
    const alive: Alive = new Alive({
        now: () => t, busy: () => w.busy,
        ask: o.ask === false ? null : async () => { w.asked += 1; alive.wrote(); if (w.replies) due.push({ at: t + w.delay, fn: () => alive.heard() }); },
        silent: (s) => w.said.push({ silent: true, at: t, s }), answers: (s) => w.said.push({ silent: false, at: t, s }),
    });
    const go = async (ms: number): Promise<void> => {
        for (const end = t + ms; t < end;) {
            t += 1000;
            for (const d of due.splice(0)) if (d.at <= t) d.fn(); else due.push(d);
            alive.tick();
            await Promise.resolve();
            await Promise.resolve();
        }
    };
    alive.heard();
    alive.started();
    return { w, alive, go, now: () => t };
}

test("an antenna that is heard is never asked; a quiet one is asked once in a while, and answers", async () => {
    const r = rule();
    for (let i = 0; i < 20; i += 1) { await r.go(QUIET_MS / 2); r.alive.heard(); }
    assert.equal(r.w.asked, 0, "it spoke by itself");
    await r.go(10 * QUIET_MS);
    assert.ok(r.w.asked >= 8 && r.w.asked <= 10, `asked ${r.w.asked} times in ten quiet spells`);
    assert.deepEqual(r.w.said, []);
});

test("three questions in a row without an answer: silent, said once, within two minutes; the first byte says that it answers", async () => {
    const r = rule(), last = r.now();
    r.w.replies = false;
    await r.go(QUIET_MS + UNANSWERED * (ANSWER_MS + 2000));
    assert.equal(r.w.said.length, 1);
    const { at, s } = r.w.said[0]!;
    assert.ok(at - last <= 120_000, `${at - last} ms`);
    assert.deepEqual([s.at, s.last_heard_mono_ms, s.questions], ["running", last, UNANSWERED]);
    assert.ok(s.since_mono_ms > last && s.since_mono_ms < at, "since the first question that nobody answered");
    assert.deepEqual(r.alive.view().silent, s);
    await r.go(20 * QUIET_MS);
    assert.equal(r.w.said.length, 1, "said once, however long it lasts");
    assert.ok(r.w.asked > UNANSWERED, "it is asked on, so that its return is noticed");
    r.alive.heard();
    assert.deepEqual(r.w.said.map((x) => x.silent), [true, false]);
    assert.deepEqual(r.w.said[1]!.s, s);
    assert.equal(r.alive.view().silent, null);
});

test("one that answers slowly lives", async () => {
    const r = rule();
    r.w.delay = ANSWER_MS - 1500;
    await r.go(30 * QUIET_MS);
    assert.ok(r.w.asked > 10);
    assert.deepEqual(r.w.said, []);
});

test("two unanswered questions and then an answer: nothing is said, and it counts from the start again", async () => {
    const r = rule();
    for (let i = 0; i < 5; i += 1) {
        r.w.replies = false;
        const had = r.w.asked;
        while (r.w.asked < had + UNANSWERED) await r.go(1000);
        r.alive.heard(); // before the third one's time is over
        r.w.replies = true;
    }
    assert.deepEqual(r.w.said, []);
});

test("nothing is asked in the middle of a send; a send that nobody answers counts as a question", async () => {
    const r = rule();
    r.w.replies = false;
    r.w.busy = true;
    await r.go(3 * QUIET_MS);
    assert.equal(r.w.asked, 0);
    for (let i = 0; i < UNANSWERED; i += 1) { r.alive.wrote(); await r.go(ANSWER_MS + 1000); }
    assert.deepEqual([r.w.asked, r.w.said.length], [0, 1]);
});

test("a driver that asks by itself is only listened to; one that writes nothing (its port is closed) proves nothing", async () => {
    const r = rule({ ask: false });
    await r.go(30 * QUIET_MS);
    assert.equal(r.w.said.length, 0, "nothing was written, so nothing went unanswered");
    for (let i = 0; i < 60; i += 1) { r.alive.wrote(); await r.go(1000); }
    assert.deepEqual(r.w.said.map((x) => x.silent), [true]);
});

test("a question that can't be asked is no unanswered one", async () => {
    let t = 0;
    const said: Silence[] = [];
    const alive = new Alive({ now: () => t, busy: () => false, ask: () => { throw new Error("the port is closed"); }, silent: (s) => said.push(s), answers: () => undefined });
    alive.heard();
    alive.started();
    for (; t < 1_000_000; t += 1000) { alive.tick(); await Promise.resolve(); }
    assert.deepEqual(said, []);
});

test("at the start: silent when it was written to and said nothing; not when the port never opened, and not when it spoke a moment ago", () => {
    let t = 5000;
    const make = (): { alive: Alive; said: Silence[] } => {
        const said: Silence[] = [];
        return { said, alive: new Alive({ now: () => t, busy: () => false, ask: null, silent: (s) => said.push(s), answers: () => undefined }) };
    };
    const hung = make();
    hung.alive.wrote();
    t += 3 * ANSWER_MS;
    hung.alive.tick();
    assert.deepEqual(hung.said, [], "the start has its own waits: nothing is concluded before it is over");
    hung.alive.ended();
    hung.alive.ended();
    assert.deepEqual(hung.said, [{ at: "start", since_mono_ms: 5000, last_heard_mono_ms: null, questions: 1 }]);
    const closed = make();
    t += 3 * ANSWER_MS;
    closed.alive.ended();
    const spoke = make();
    spoke.alive.wrote();
    t += 3 * ANSWER_MS;
    spoke.alive.heard();
    spoke.alive.wrote();
    t += 1000;
    spoke.alive.ended();
    assert.deepEqual([closed.said, spoke.said], [[], []]);
});

// ---- herdsman's own drivers ----

const TIMES: AliveTimes = { quiet: 300, answer: 700, tick: 20 };
const answers: Behave = () => ({ take: "ok", confirm: 20 });
function antenna(kind: AdapterKind, times = TIMES) {
    const a = install(kind, () => undefined, answers);
    a.answers = true;
    const lines: Record<string, unknown>[] = [];
    const sends = new Sends(monoMs);
    let out = 0;
    const alive = watchAntenna(kind, a, (l) => lines.push(l), () => out > 0, times);
    alive.heard();
    alive.started();
    const send = async (): Promise<{ handoff: string; ms: number }> => {
        const r: SendRequest = { dst_nwk: 0x1001, dst_endpoint: 1, src_endpoint: 1, profile_id: 260, cluster_id: 6, payload: Buffer.from("press") };
        const raw = (x: SendRequest) => (kind === "ember" ? sendEmber(a, x, 500) : kind === "deconz" ? sendDeconz(a, x, 500) : sendZstack(a, x, 500));
        const t = monoMs();
        out += 1;
        try {
            const { handoff } = await sends.run({ id: null, expires: Infinity, urgent: false }, () => false, (fence) => raw({ ...r, fence }));
            return { handoff, ms: monoMs() - t };
        } finally { out -= 1; }
    };
    const until = async (type: string, ms: number): Promise<Record<string, unknown>> => {
        for (const end = monoMs() + ms; monoMs() < end; await sleep(10)) { const l = lines.find((x) => x.type === type); if (l) return l; }
        throw new Error(`no ${type} within ${ms} ms; lines: ${JSON.stringify(lines)}`);
    };
    return { a, alive, lines, send, until };
}

for (const kind of ["zstack", "ember", "deconz"] as const) {
    test(`${kind}: one that lives is asked and never called silent, also when it is slow; a press leaves at once`, async () => {
        const x = antenna(kind);
        try {
            await sleep(1200);
            x.a.slow = 400;
            await sleep(2500);
            assert.deepEqual(x.lines, []);
            x.a.slow = 0;
            await sleep(500);
            const s = await x.send();
            assert.equal(s.handoff, "sent");
            assert.ok(s.ms < 400, `${Math.round(s.ms)} ms`);
        } finally { x.alive.stop(); }
    });
}

// ember has one command at a time and herdsman's own end of it: its test is below.
for (const kind of ["zstack", "deconz"] as const) {
    test(`${kind}: one that hangs in the idle is noticed; its next byte says that it answers, and a press then leaves`, async () => {
        const x = antenna(kind);
        try {
            await sleep(100);
            x.a.hung = true;
            const l = await x.until("antenna_silent", 6000);
            assert.deepEqual([l.at, l.questions], ["running", UNANSWERED]);
            x.a.hung = false;
            await x.until("antenna_answers", 4000);
            await sleep(100);
            assert.equal((await x.send()).handoff, "sent");
            assert.deepEqual(x.lines.map((y) => y.type), ["antenna_silent", "antenna_answers"]);
        } finally { x.alive.stop(); }
    });
}

test("zstack: one that hangs in a send is noticed too, and the press waits for no question", async () => {
    const x = antenna("zstack");
    try {
        await sleep(50);
        x.a.hung = true;
        const s = await x.send();
        assert.equal(s.handoff, "unknown", "herdsman's 6 s are over: whether it left isn't known");
        await x.until("antenna_silent", 6000);
    } finally { x.alive.stop(); }
});

test("ember: herdsman ends a hung one by its own timer; the word that it was silent comes before that", async () => {
    const x = antenna("ember");
    try {
        x.a.ezsp.ash.responseTimeout = 1500;
        let over = false;
        x.a.ezsp.on("ncpNeedsResetAndInit", () => { over = true; x.alive.ended(); x.alive.stop(); });
        await sleep(50);
        x.a.hung = true;
        const l = await x.until("antenna_silent", 5000);
        assert.deepEqual([over, l.at], [true, "running"]);
        assert.equal(x.lines.length, 1);
    } finally { x.alive.stop(); }
});

// ---- the service ----

test("the service: an antenna that hangs at the start is said to be silent before the service ends, and before the error", { timeout: 60_000 }, async (t) => {
    const runtime = mkdtempSync("/dev/shm/noga-alive-"), disk = mkdtempSync(join(tmpdir(), "noga-alive-"));
    t.after(() => { rmSync(runtime, { recursive: true, force: true }); rmSync(disk, { recursive: true, force: true }); });
    writeFileSync(join(disk, "network.json"), JSON.stringify(NETWORK) + "\n");
    writeFileSync(join(disk, "database.db"), oldDatabase());
    const socket = join(runtime, "radio.sock");
    const child = spawn(process.execPath, [join(import.meta.dirname, "records-harness.fixtures.js"), join(import.meta.dirname, "service.js"), String(Date.parse("2026-12-25T10:00:00Z")), "hung_start"], {
        env: { HOME: disk, XDG_RUNTIME_DIR: runtime, NOGA_RADIO_STATE: disk, NOGA_RADIO_DATA: join(runtime, "memory"), NOGA_RADIO_SOCKET: socket, NOGA_RADIO_PORT: "/dev/ttyFAKE0" },
        stdio: ["ignore", "ignore", "inherit", "pipe"],
    });
    const ended = new Promise<number | null>((r) => child.once("close", r));
    t.after(() => { child.kill("SIGKILL"); });
    const lines: Record<string, unknown>[] = [];
    for (let i = 0; i < 200 && lines.length === 0; i += 1) {
        await sleep(50);
        const sock = connect(socket);
        sock.on("error", () => undefined);
        sock.once("connect", () => {
            sock.write('{"op":"subscribe"}\n{"op":"status"}\n');
            createInterface({ input: sock }).on("line", (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
        });
        await sleep(50);
    }
    assert.equal(await ended, 1);
    assert.deepEqual(lines.map((l) => l.type).filter((x) => x !== "status" && x !== "frame"), ["service_start", "antenna_silent", "error"]);
    const status = lines.find((l) => l.type === "status")! as { network_start: unknown; antenna: { silent: unknown } }, silent = lines.find((l) => l.type === "antenna_silent")!;
    assert.deepEqual([status.network_start, status.antenna.silent], [null, null]);
    assert.deepEqual([silent.at, silent.last_heard_mono_ms, silent.questions], ["start", null, 1]);
    assert.equal(lines.at(-1)!.where, "network_start");
});
