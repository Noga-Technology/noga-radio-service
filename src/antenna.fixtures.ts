// SEND-EXPIRY-1 (#3238): a fake antenna at the serial wire, for tests and for scripts/send-expiry. Not part of the service.
// herdsman's own Znp, Ezsp and Driver run on it unchanged, each with its own inner lock or queue: a coordinator behind the wire
// is all this file plays. From the experiment of noga-os-v2 PR #212 (experiments/handoff/antenna.mjs), same owner and licence.
// Its answers are SYNTHESIZED after herdsman's parsers: test inputs, not evidence of any real coordinator.
//
// `air(frame)` gets every data frame at the moment herdsman writes it. `behave(dst, payload)` says what then happens:
//   take: "ok" (accepted), "refuse" (a failure status, nothing on the air), "lost" (on the air, the answer never comes)
//   confirm: ms until the radio's own confirm, or null for a device that stays silent
//
// RADIO-HUNG-1 (#3896): with `answers = true` it also answers the lightest question of its kind (alive.ts), as a living coordinator
// does. `hung = true`: from now on it takes every byte and says nothing. `slow`: so many ms later than usual comes every answer.

/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { AdapterKind } from "./adapters.js";
import { FakeAdapter, mt } from "./records.fixtures.js";

type Any = any;
export type Take = "ok" | "refuse" | "lost";
export interface AirFrame { dst: number; payload: string; take: Take }
export type Air = (f: AirFrame) => void;
export type Behave = (dst: number, payload: Buffer) => { take: Take; confirm: number | null };
/** What a test may ask of the installed adapter beside herdsman's own members: `stall` keeps the coordinator busy, so the next send waits in herdsman's own lock or queue. */
export type FakeAntenna = Any;

const require = createRequire(import.meta.url);
const from = (p: string): Any => require(`zigbee-herdsman/dist/${p}`);
const { Queue } = from("utils/queue.js");
const { Znp } = from("adapter/z-stack/znp/znp.js");
const { Ezsp } = from("adapter/ember/ezsp/ezsp.js");
const driverModule = from("adapter/deconz/driver/driver.js");
const parser = from("adapter/deconz/driver/frameParser.js");
const slip = createRequire(require.resolve("zigbee-herdsman"))("slip");
const models = from("controller/model/index.js");
const { Adapter } = from("adapter/adapter.js");

class Wire extends EventEmitter {
    isOpen = true;
    constructor(private readonly onWrite: (b: Buffer) => void) { super(); }
    write(data: Buffer): boolean { this.onWrite(data); return true; }
}
const later = (ms: number, fn: () => void): Any => setTimeout(fn, ms);
/** An answer of this antenna: later when it is slow, never when it hangs by then. */
const says = (a: Any, ms: number, fn: () => void): Any => later(ms + (a.slow ?? 0), () => { if (!a.hung) fn(); });

function zstack(a: Any, air: Air, behave: Behave): void {
    const wire: Wire = new Wire((b: Buffer) => {
        if (a.hung) return;
        if (a.answers && b[2] === 0x21 && b[3] === 0x01) says(a, 2, () => wire.emit("data", mt(0x61, 0x01, [0x79, 0x07]))); // SYS_PING
        if (b[2] !== 0x24 || b[3] !== 0x01) return; // only AF_DATA_REQUEST is answered; anything else stays unanswered
        const dst = b.readUInt16LE(4), id = b[10]!, payload = b.subarray(14, 14 + b[13]!);
        const h = behave(dst, payload);
        air({ dst, payload: payload.toString("hex"), take: h.take });
        if (h.take === "lost") return;
        says(a, 2, () => wire.emit("data", mt(0x64, 0x01, [h.take === "refuse" ? 0x10 : 0])));
        if (h.take === "ok" && h.confirm !== null) says(a, 2 + h.confirm, () => wire.emit("data", mt(0x44, 0x80, [0, 1, id])));
    });
    a.transport = wire;
    a.znp = new Znp(wire);
    a.queue = new Queue(16);
    let id = 0;
    a.nextTransactionID = () => (id = (id % 255) + 1);
    a.stall = () => void a.znp.request(1, "ping", { capabilities: 1 }).catch(() => {}); // a request nobody answers: 6 s
}

function ember(a: Any, air: Air, behave: Behave): void {
    const rx: Any[] = [];
    const answer = (bytes: number[]): void => { a.transport.emit("data", Buffer.from(bytes)); a.ezsp.ash.rxQueue.addTail({ data: Buffer.from(bytes), len: bytes.length }); a.ezsp.onAshFrame(); };
    a.transport = new Wire(() => {});
    a.ezsp = new Ezsp(a.transport);
    a.ezsp.version = 13;
    a.ezsp.initialVersionSent = true;
    a.ezsp.ash = {
        connected: true, responseTimeout: 14400, // herdsman's own value: 6 timeouts of 2400 ms
        rxQueue: { addTail: (b: Any) => rx.push(b), getPrecedingEntry: () => rx[0], removeEntry: () => rx.shift() },
        rxFree: { freeBuffer: () => {} },
        send: (len: number, buf: Buffer) => {
            const f = Buffer.from(buf.subarray(0, len));
            if (a.hung) return 0;
            if (a.answers && f.readUInt16LE(3) === 0x0005) says(a, 2, () => answer([f[0]!, 0x80, 0x01, 0x05, 0x00])); // nop
            if (f.readUInt16LE(3) !== 0x0034) return 0; // only sendUnicast is answered
            const dst = f.readUInt16LE(6), payload = f.subarray(21, 21 + f[20]!);
            const h = behave(dst, payload);
            air({ dst, payload: payload.toString("hex"), take: h.take });
            if (h.take === "lost") return 0;
            says(a, 2, () => answer([f[0]!, 0x80, 0x01, 0x34, 0x00, h.take === "refuse" ? 0x70 : 0, 1]));
            if (h.take === "ok" && h.confirm !== null) says(a, 2 + h.confirm, () => answer([0, 0x90, 0x01, 0x3f, 0x00, ...f.subarray(5, 20), 0]));
            return 0;
        },
    };
    a.queue = new Queue(16);
    a.checkInterpanLock = () => {};
    a.stall = () => void a.ezsp.ezspNop().catch(() => {});
}

function deconz(a: Any, air: Air, behave: Behave): void {
    const confirms: { id: number; dst: number }[] = [];
    let stalled = false;
    const answer = (body: number[]): void => {
        const f = Buffer.from(body);
        f.writeUInt16LE(f.length, 3);
        const crc = (~f.reduce((x: number, b: number) => x + b, 0) + 1) & 0xffff;
        wire.emit("data", Buffer.from(slip.encode(Buffer.concat([f, Buffer.from([crc & 0xff, crc >> 8])]))));
    };
    const state = (): number => 0x02 | (stalled ? 0 : 0x20) | (confirms.length ? 0x04 : 0); // connected, free slots, a confirm waits
    const wire: Wire = new Wire((s: Buffer) => {
        const f = unslip(s), seq = f[1]!;
        if (a.hung) return;
        if (f[0] === 0x07) says(a, 2, () => answer([0x07, seq, 0, 0, 0, state(), 0, 0]));
        if (f[0] === 0x04) {
            const c = confirms.shift();
            if (c) says(a, 2, () => answer([0x04, seq, 0, 0, 0, 11, 0, state(), c.id, 2, c.dst & 0xff, c.dst >> 8, 1, 1, 0, 0, 0, 0, 0]));
        }
        if (f[0] !== 0x12) return;
        const dst = f.readUInt16LE(10), n = f.readUInt16LE(18), payload = f.subarray(20, 20 + n), id = f[7]!;
        const h = behave(dst, payload);
        air({ dst, payload: payload.toString("hex"), take: h.take });
        if (h.take === "lost") return;
        says(a, 2, () => answer([0x12, seq, h.take === "refuse" ? 1 : 0, 0, 0, 2, 0, state(), id]));
        if (h.take === "ok" && h.confirm !== null) later(2 + h.confirm, () => confirms.push({ id, dst }));
    });
    a.transport = wire;
    a.driver = new driverModule.default(wire, {}, undefined, undefined);
    ticking = a.driver.tickTimer;
    a.driver.driverState = 1; // connected: the start-up conversation is not part of this test
    a.driver.watchdogTriggeredTime = Date.now();
    a.driver.on("rxFrame", (f: Any) => parser.default(f));
    a.stall = () => { stalled = true; setTimeout(() => { stalled = false; }, 6000); }; // no free slot for 6 s
}
const unslip = (s: Buffer): Buffer => {
    const out: number[] = [];
    for (let i = 0; i < s.length; i += 1) {
        if (s[i] === 0xc0) continue;
        if (s[i] === 0xdb) { i += 1; out.push(s[i] === 0xdc ? 0xc0 : 0xdb); } else out.push(s[i]!);
    }
    return Buffer.from(out);
};

let ticking: Any = null;
/** Ends the tick (every 100 ms) of the last deCONZ driver. herdsman never ends it, and a process with one never exits. */
export function stop(): void {
    clearInterval(ticking);
    ticking = null;
}

/** The next `Controller.start()` gets this adapter. Returns it. The one before it is stopped: the drivers share their queues. */
export function install(kind: AdapterKind, air: Air, behave: Behave): FakeAntenna {
    stop();
    // herdsman keeps devices and deCONZ requests in module variables: a new process starts without them
    models.Device.resetCache();
    models.Group.resetCache();
    for (const q of [driverModule.apsQueue, driverModule.apsBusyQueue, driverModule.busyQueue]) q.length = 0;
    parser.frameParserEvents.removeAllListeners();
    const a: Any = new FakeAdapter();
    a.hasZdoMessageOverhead = kind !== "zstack";
    ({ zstack, ember, deconz })[kind](a, air, behave);
    Adapter.create = async () => a;
    return a;
}
