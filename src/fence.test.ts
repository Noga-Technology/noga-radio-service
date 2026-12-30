// SEND-EXPIRY-1 (#3238): a send that waited too long never leaves. herdsman 11.1.1's own Znp, Ezsp and Driver over a fake
// antenna (antenna.fixtures.ts), for all three antenna types; the service's own senders and Sends. No socket, no serial port.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { install, stop, type AirFrame, type Behave } from "./antenna.fixtures.js";
import type { AdapterKind } from "./adapters.js";
import { Sends, type Handed } from "./fence.js";
import { parseWait, type SendRequest, type WaitTerms } from "./send.js";
import { sendDeconz, sendEmber, sendZstack } from "./senders.js";
import { monoMs } from "./stamp.js";

const { apsQueue } = createRequire(import.meta.url)("zigbee-herdsman/dist/adapter/deconz/driver/driver.js") as { apsQueue: unknown[] };
const KINDS: AdapterKind[] = ["zstack", "ember", "deconz"];
after(stop);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const DEV = 0x1001;
const SILENT = 0x1002;
const answers: Behave = (dst) => ({ take: "ok", confirm: dst === SILENT ? null : 20 });

function radio(kind: AdapterKind, behave: Behave = answers, waitMs = 1500, turnMs?: number, now: () => number = monoMs) {
    const air: (AirFrame & { at: number })[] = [];
    const a = install(kind, (f) => air.push({ ...f, at: now() }), behave);
    const sends = new Sends(now);
    const request = (name: string, dst: number): SendRequest => ({ dst_nwk: dst, dst_endpoint: 1, src_endpoint: 1, profile_id: 260, cluster_id: 6, payload: Buffer.from(name) });
    const raw = (r: SendRequest) => (kind === "ember" ? sendEmber(a, r, waitMs) : kind === "deconz" ? sendDeconz(a, r, waitMs, turnMs) : sendZstack(a, r, waitMs));
    const send = (name: string, o: Partial<WaitTerms> & { dst?: number; gone?: () => boolean } = {}): Promise<Handed> =>
        sends.run({ id: o.id ?? null, expires: o.expires ?? Infinity, urgent: o.urgent ?? false }, o.gone ?? (() => false), (fence) => raw({ ...request(name, o.dst ?? DEV), fence }));
    /** The coordinator is busy for `ms`: the next send gets past the adapter's queue and waits in herdsman's last lock (deCONZ: its driver's queue). */
    const busy = (ms: number): void => {
        if (kind === "deconz") {
            const write = a.driver.processApsQueue;
            a.driver.processApsQueue = () => undefined;
            setTimeout(() => { a.driver.processApsQueue = write; }, ms);
        } else void (kind === "ember" ? a.ezsp : a.znp).queue.run(() => sleep(ms));
    };
    const names = (): string[] => air.map((f) => Buffer.from(f.payload, "hex").toString());
    return { a, air, sends, send, raw, request, busy, names };
}

for (const kind of KINDS) {
    test(`${kind}: an ordinary send leaves once and is "sent"; one without a fence is as before`, async () => {
        const r = radio(kind);
        assert.deepEqual([(await r.send("a")).handoff, (await r.send("b", { id: "b", expires: monoMs() + 1000 })).handoff], ["sent", "sent"]);
        const plain = await r.raw(r.request("c", DEV));
        assert.equal(plain.data_confirm, 0);
        assert.deepEqual(r.names(), ["a", "b", "c"]);
    });

    test(`${kind}: a send that waits in herdsman's own last lock past its expiry never leaves, and is answered at its expiry`, async () => {
        const r = radio(kind);
        r.busy(700);
        const t = monoMs();
        const h = await r.send("late", { id: "late", expires: t + 200 });
        assert.deepEqual([h.handoff, h.reason], ["not_sent", "expired"]);
        assert.ok(monoMs() - t < 500, `answered after ${Math.round(monoMs() - t)} ms`);
        await sleep(900);
        assert.deepEqual(r.names(), []);
        if (kind === "deconz") assert.equal(apsQueue.length, 0, "taken out of the driver's queue");
        // The lock is free again: the next send leaves.
        assert.equal((await r.send("next")).handoff, "sent");
        assert.deepEqual(r.names(), ["next"]);
    });

    test(`${kind}: cancel ends a waiting send, also when it comes before it; one that left is not cancelled`, async () => {
        const r = radio(kind);
        r.busy(400);
        const waiting = r.send("w", { id: "w" });
        await sleep(20);
        assert.equal(r.sends.has("w"), true);
        assert.equal(r.sends.cancel("w"), true);
        assert.equal((await waiting).reason, "cancelled");
        assert.equal(r.sends.cancel("early"), false);
        assert.equal((await r.send("e", { id: "early" })).reason, "cancelled");
        await sleep(500);
        assert.deepEqual(r.names(), []);
        const gone = r.send("g", { id: "g" });
        while (r.air.length === 0) await sleep(5);
        assert.equal(r.sends.cancel("g"), false);
        assert.equal((await gone).handoff, "sent");
    });

    test(`${kind}: the waiting sends of a closed connection never leave`, async () => {
        const r = radio(kind);
        r.busy(300);
        let closed = false;
        const h = r.send("x", { gone: () => closed });
        await sleep(50);
        closed = true;
        assert.equal((await h).reason, "connection_closed");
        await sleep(300);
        assert.deepEqual(r.names(), []);
    });

    test(`${kind}: an urgent send does not wait behind a silent device's send`, async () => {
        const r = radio(kind);
        const first = r.send("move", { dst: SILENT });
        while (r.air.length === 0) await sleep(5);
        const behind = r.send("more", { dst: SILENT, id: "more" });
        const t = monoMs();
        r.sends.cancel("more");
        void r.send("stop", { dst: SILENT, urgent: true });
        while (r.air.length < 2 && monoMs() - t < 1000) await sleep(5);
        assert.ok(monoMs() - t < 200, `${Math.round(monoMs() - t)} ms`);
        assert.deepEqual(r.names(), ["move", "stop"]);
        assert.equal((await behind).handoff, "not_sent");
        await first;
        await sleep(100);
        assert.deepEqual(r.names(), ["move", "stop"]);
    });

    test(`${kind}: refused by the coordinator is "not_sent"; a coordinator that took it and whose answer is lost is "unknown"`, async () => {
        const refused = await radio(kind, () => ({ take: "refuse", confirm: null })).send("r");
        assert.deepEqual([refused.handoff, refused.reason], ["not_sent", null]);
        const r = radio(kind, () => ({ take: "lost", confirm: null }));
        if (kind === "ember") r.a.ezsp.ash.responseTimeout = 300; // 14.4 s in service; Z-Stack's own 6 s is a constant
        // deCONZ writes on its driver's tick, every 100 ms: an expiry of 100 ms can come first. Each is over before the answer is given up.
        const lost = await r.send("l", { id: "l", expires: monoMs() + (kind === "deconz" ? 500 : 100) });
        assert.deepEqual([lost.handoff, lost.reason, r.names()], ["unknown", null, ["l"]], "its expiry passed after it was written: it is never called not sent");
    });
}

// FIX-3288-1 (#3298): the time for the answer runs from the write, and the turn has its own limit (the waits are short here; Codex's 11 s are in scripts/send-expiry/cases.mjs).
for (const kind of KINDS) {
    test(`${kind}: behind an antenna that is busy for longer than the answer may take, Stop and a read still leave, and each gets its whole time for the answer`, async () => {
        const r = radio(kind, () => ({ take: "ok", confirm: 200 }), 500);
        r.busy(900);
        const stop = r.send("stop", { urgent: true }), read = r.send("read", { dst: 0x1003 });
        const [s, q] = await Promise.all([stop, read]);
        assert.deepEqual([s.handoff, s.out?.data_confirm, q.handoff, q.out?.data_confirm], ["sent", 0, "sent", 0]);
        assert.deepEqual(r.names().sort(), ["read", "stop"]);
    });
}

// FIX-3288-3 (#3451): no timer ends the wait of Stop and Off. The timers of herdsman, of the fake antenna and of the service are the test's own here.
for (const kind of KINDS) for (const held of [119, 121, 600]) {
    test(`${kind}: the antenna is held for ${held} s: Stop, pressed twice, leaves twice when it is free, and the reply says when; a step beside it ended at its 30 s`, async (t) => {
        stop(); // the deCONZ driver of the test before it ticks on a real timer
        t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
        t.after(stop);
        let now = 1000;
        const pass = async (ms: number): Promise<void> => {
            for (const end = now + ms; now < end;) {
                now += 100;
                t.mock.timers.tick(100);
                for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
            }
        };
        const r = radio(kind, answers, 10_000, undefined, () => now);
        r.busy(held * 1000);
        await pass(100);
        const step = r.send("open", { id: "open", expires: now + 30_000 });
        const stops = [r.send("stop", { id: "1", urgent: true }), r.send("stop", { id: "2", urgent: true })];
        await pass(held * 1000 - 300);
        assert.deepEqual([(await step).reason, r.names(), r.sends.has("1"), r.sends.has("2")], ["expired", [], true, true]);
        await pass(3000);
        assert.deepEqual(r.names(), ["stop", "stop"]);
        const ends = await Promise.all(stops);
        assert.deepEqual(ends.map((h) => h.written).sort(), r.air.map((f) => f.at).sort(), "each reply names its frame's own moment");
        for (const h of ends) {
            assert.deepEqual([h.handoff, h.out?.data_confirm], ["sent", 0]);
            assert.ok(h.written! >= held * 1000 && h.written! <= held * 1000 + 2000, `written at ${h.written} ms`);
        }
    });
}

test("deconz: a send's own expiry is its limit, not the turn's", async () => {
    const r = radio("deconz", answers, 300, 200);
    r.busy(600);
    assert.equal((await r.send("step", { id: "step", expires: monoMs() + 2000 })).handoff, "sent");
});

test("deconz: a frame the driver has not written within the turn's limit never leaves after the answer", async () => {
    const r = radio("deconz", answers, 300, 300);
    r.busy(600);
    const h = await r.send("stuck");
    assert.deepEqual([h.handoff, h.reason], ["not_sent", "not_written"]);
    await sleep(600);
    assert.deepEqual(r.names(), []);
});

test("the wait terms: all optional, and checked", () => {
    assert.deepEqual(parseWait({}), { id: null, expires: Infinity, urgent: false });
    assert.deepEqual(parseWait({ id: "a", expires_mono_ms: 5, urgent: true }), { id: "a", expires: 5, urgent: true });
    for (const bad of [{ id: 1 }, { id: "" }, { id: "x".repeat(65) }, { expires_mono_ms: "5" }, { expires_mono_ms: NaN }, { urgent: 1 }]) assert.ok("error" in parseWait(bad), JSON.stringify(bad));
});

test("an expiry further away than a timer can hold is no expiry now", async () => {
    const h = await new Sends(monoMs).run({ id: null, expires: monoMs() + 2 ** 33, urgent: false }, () => false, async (fence) => {
        await sleep(10);
        assert.equal(fence.refusal(), null);
        fence.wrote = true;
        assert.equal(fence.limited, true);
        fence.handed("sent");
        return { aps_trans_id: 1, data_confirm: 0 };
    });
    assert.equal(h.handoff, "sent");
});
