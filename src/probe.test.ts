// §23 `noga-radio probe`: each adapter's read-only probe on recorded answers, and the order and
// stop rules of the whole probe.
//   zstack  SYS_PING and SYS_VERSION: real answers of the lab's CC2652 (lines cited); the network answer is synthetic.
//   ember   zigbee-herdsman v11.1.1's own fixtures (ember.fixtures.ts), through herdsman's ASH and EZSP layers.
//   deconz  frames assembled from the v1.22 protocol tables (deconz.fixtures.ts); no recorded deCONZ answer exists.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { EMBER_TCP_SKIPPED, probe, probeDeconz, probeEmber, probeZstack, type ProbeIo, type ProbeTransport } from "./probe.js";
import { SlipSplitter } from "./deconz.js";
import * as E from "./ember.fixtures.js";
import { VERSION_RSP, deconzFrame, slipped, u16 } from "./deconz.fixtures.js";

const require = createRequire(import.meta.url);
(require("zigbee-herdsman") as typeof import("zigbee-herdsman")).setLogger({ debug: () => undefined, info: () => undefined, warning: () => undefined, error: () => undefined });

class Fake extends EventEmitter implements ProbeTransport {
    isOpen = false;
    readonly isClosing = false;
    readonly isSerial = false;
    readonly rtscts = false;
    readonly written: string[] = [];
    opens = 0;
    closes = 0;
    constructor(private readonly answer: (data: Buffer) => Buffer | null, private readonly openError?: Error) { super(); }
    async open(): Promise<void> { this.opens += 1; if (this.openError) throw this.openError; this.isOpen = true; }
    async close(): Promise<void> { this.closes += 1; this.isOpen = false; }
    write(data: Buffer): boolean {
        this.written.push(data.toString("hex"));
        const a = this.answer(data);
        if (a) setImmediate(() => this.emit("data", a));
        return true;
    }
}

/** docs/evidence/w1/session-1.jsonl: SYS_PING SRSP (line 4), SYS_VERSION SRSP (line 8). ZDO_EXT_NWK_INFO SRSP: synthetic (PAN 0x1234, extended PAN 0x1122334455667788, channel 15; no real network's). */
const ZSTACK: Record<string, string> = {
    fe00210120: "fe02610159063d",
    fe00210223: "fe0a6102020102070114643401002b",
    fe00255075: "fe18655000000934120000887766554433221100000000000000000f85",
};
const zstackAnswers = (d: Buffer): Buffer | null => (ZSTACK[d.toString("hex")] ? Buffer.from(ZSTACK[d.toString("hex")]!, "hex") : null);

test("zstack probe on the lab dongle's recorded version answers and a synthetic network answer: version, and the network as Z-Stack reports it", async () => {
    const t = new Fake(zstackAnswers);
    await t.open();
    const r = await probeZstack(t, 200);
    assert.ok(typeof r !== "string", String(r));
    assert.deepEqual(r.coordinator, { stack: "Z-Stack", capabilities: "0x0659", transportrev: 2, product: 1, majorrel: 2, minorrel: 7, maintrel: 1, revision: 20210708 });
    assert.deepEqual(r.network, { read: true, dev_state: 9, pan_id: "0x1234", extended_pan_id: "0x1122334455667788", channel: 15, holds_network: true, source: "Z-Stack ZDO_EXT_NWK_INFO" });
    assert.deepEqual(t.written, ["fe00210120", "fe00210223", "fe00255075"], "three read requests, nothing else");
});

/** An MT frame (SOF, length, CMD0, CMD1, data, FCS), as Z-Stack's MT API lays it out. */
function mt(cmd0: number, cmd1: number, data: number[]): string {
    let fcs = data.length ^ cmd0 ^ cmd1;
    for (const b of data) fcs ^= b;
    return Buffer.from([0xfe, data.length, cmd0, cmd1, ...data, fcs]).toString("hex");
}
/** ZDO_EXT_NWK_INFO of a coordinator whose stack is not started (devState 0 = DEV_HOLD): PAN 0xffff, channel 11. */
const NOT_STARTED = mt(0x65, 0x50, [0xfe, 0xff, 0x00, 0xff, 0xff, 0xfe, 0xff, ...Array(16).fill(0), 11]);
const NV_LEN_0060 = mt(0x21, 0x13, [0x60, 0x00]);
const NV_READ_0060 = mt(0x21, 0x08, [0x60, 0x00, 0x00]);
/** The same dongle answers, with the stack held, NV length/read of 0x0060 as given. */
const heldAnswers = (nv: { len: number; value?: number } | null) => (d: Buffer): Buffer | null => {
    const h = d.toString("hex");
    if (h === "fe00255075") return Buffer.from(NOT_STARTED, "hex");
    if (nv && h === NV_LEN_0060) return Buffer.from(mt(0x61, 0x13, [nv.len, 0x00]), "hex");
    if (nv && h === NV_READ_0060 && nv.value !== undefined) return Buffer.from(mt(0x61, 0x08, [0x00, 0x01, nv.value]), "hex");
    return zstackAnswers(d);
};

test("§22b zstack probe, stack not started: herdsman's configured flag decides (0x55 holds a network; absent is empty; no answer is unknown); reads only", async () => {
    const empty = new Fake(heldAnswers({ len: 0 }));
    const e = await probeZstack(empty, 100);
    assert.ok(typeof e !== "string", String(e));
    assert.equal(e.network.holds_network, false);
    assert.equal(e.network.configured_flag, "absent");
    assert.equal(e.network.dev_state, 0);
    assert.equal(e.network.source, "Z-Stack ZDO_EXT_NWK_INFO and NV ZNP_HAS_CONFIGURED_ZSTACK3 (0x0060)");
    assert.deepEqual(empty.written, ["fe00210120", "fe00210223", "fe00255075", NV_LEN_0060], "SYS_PING, SYS_VERSION, ZDO_EXT_NWK_INFO, NV length: reads only");

    const configured = new Fake(heldAnswers({ len: 1, value: 0x55 }));
    const c = await probeZstack(configured, 100);
    assert.ok(typeof c !== "string");
    assert.equal(c.network.holds_network, true);
    assert.equal(c.network.configured_flag, "0x55");
    assert.deepEqual(configured.written.slice(3), [NV_LEN_0060, NV_READ_0060]);

    const other = await probeZstack(new Fake(heldAnswers({ len: 1, value: 0x00 })), 100);
    assert.ok(typeof other !== "string");
    assert.equal(other.network.holds_network, false, "a flag other than 0x55: herdsman would commission a new network itself");

    const silent = await probeZstack(new Fake(heldAnswers(null)), 50);
    assert.ok(typeof silent !== "string");
    assert.equal(silent.network.holds_network, null, "no NV answer: unknown, never 'empty'");
    // Every request the probe can write is one of the five read requests (no NV write, no reset, no start).
    for (const f of [empty, configured]) for (const w of f.written) assert.ok(["fe00210120", "fe00210223", "fe00255075", NV_LEN_0060, NV_READ_0060].includes(w), w);
});

/** SYS_VERSION SRSP of the lab dongle with another product byte (Z-Stack MT: transportrev product major minor maint). */
const versionWith = (product: number): string => mt(0x61, 0x02, [0x02, product, 0x02, 0x07, 0x01]);
const NV_LEN_0F00 = mt(0x21, 0x13, [0x00, 0x0f]);
const NV_READ_0F00 = mt(0x21, 0x08, [0x00, 0x0f, 0x00]);
/**
 * A coordinator whose stack is held: SYS_VERSION with `product` (null: no answer), ZDO_EXT_NWK_INFO answered or not,
 * and NV items by id ("0060" / "0f00": { len, value }).
 */
const zAnswers = (o: { product: number | null; nwk: boolean; nv: Record<string, { len: number; value?: number }> }) => (d: Buffer): Buffer | null => {
    const h = d.toString("hex");
    if (h === "fe00210223") return o.product === null ? null : Buffer.from(versionWith(o.product), "hex");
    if (h === "fe00255075") return o.nwk ? Buffer.from(NOT_STARTED, "hex") : null;
    for (const [id, lo, hi] of [["0060", 0x60, 0x00], ["0f00", 0x00, 0x0f]] as const) {
        const nv = o.nv[id];
        if (!nv) continue;
        if (h === mt(0x21, 0x13, [lo, hi])) return Buffer.from(mt(0x61, 0x13, [nv.len, 0x00]), "hex");
        if (h === mt(0x21, 0x08, [lo, hi, 0x00]) && nv.value !== undefined) return Buffer.from(mt(0x61, 0x08, [0x00, 0x01, nv.value]), "hex");
    }
    return zstackAnswers(d);
};

test("R3-1 zstack probe: Z-Stack 1.2 (SYS_VERSION product 0) is judged by herdsman's ZSTACK1 flag 0x0F00, never by 0x0060", async () => {
    // A 1.2 coordinator herdsman commissioned: 0x0F00 = 0x55, and no 0x0060 item at all (1.2 never writes it).
    const held = new Fake(zAnswers({ product: 0, nwk: true, nv: { "0f00": { len: 1, value: 0x55 }, "0060": { len: 0 } } }));
    const h = await probeZstack(held, 50);
    assert.ok(typeof h !== "string", String(h));
    assert.equal(h.network.holds_network, true, "a 1.2 network is not 'empty' because 0x0060 is absent");
    assert.equal(h.network.configured_flag, "0x55");
    assert.equal(h.network.source, "Z-Stack ZDO_EXT_NWK_INFO and NV ZNP_HAS_CONFIGURED_ZSTACK1 (0x0f00)");
    assert.deepEqual(held.written.slice(3), [NV_LEN_0F00, NV_READ_0F00], "only the 1.2 flag is read");
    const empty = await probeZstack(new Fake(zAnswers({ product: 0, nwk: true, nv: { "0f00": { len: 0 } } })), 50);
    assert.ok(typeof empty !== "string");
    assert.equal(empty.network.holds_network, false, "1.2, stack held, 0x0F00 absent: empty");
});

test("R3-1 zstack probe: Z-Stack 3.0.x (product 2) reads 0x0060 like 3.x.0", async () => {
    const f = new Fake(zAnswers({ product: 2, nwk: true, nv: { "0060": { len: 1, value: 0x55 } } }));
    const r = await probeZstack(f, 50);
    assert.ok(typeof r !== "string");
    assert.equal(r.network.holds_network, true);
    assert.deepEqual(f.written.slice(3), [NV_LEN_0060, NV_READ_0060]);
});

test("R3-1 zstack probe: no SYS_VERSION, or a product herdsman does not know, is unknown (null) and no flag is read", async () => {
    for (const product of [null, 3, 0x20]) {
        const f = new Fake(zAnswers({ product, nwk: true, nv: { "0060": { len: 0 }, "0f00": { len: 0 } } }));
        const r = await probeZstack(f, 50);
        assert.ok(typeof r !== "string", String(r));
        assert.equal(r.network.holds_network, null, `product ${String(product)}: never 'empty'`);
        assert.equal(r.network.configured_flag, null);
        assert.match(String(r.network.why), product === null ? /SYS_VERSION/ : new RegExp(`product ${product}`));
        assert.deepEqual(f.written, ["fe00210120", "fe00210223", "fe00255075"], "no NV read when the flag item is unknown");
    }
});

test("R3-1 zstack probe: ZDO_EXT_NWK_INFO silent: an absent or other flag is unknown, not empty; 0x55 still holds a network", async () => {
    for (const nv of [{ len: 0 }, { len: 1, value: 0x00 }]) {
        const r = await probeZstack(new Fake(zAnswers({ product: 1, nwk: false, nv: { "0060": nv } })), 50);
        assert.ok(typeof r !== "string");
        assert.equal(r.network.read, false);
        assert.equal(r.network.holds_network, null, JSON.stringify(nv));
        assert.match(String(r.network.why), /ZDO_EXT_NWK_INFO/);
    }
    const c = await probeZstack(new Fake(zAnswers({ product: 1, nwk: false, nv: { "0060": { len: 1, value: 0x55 } } })), 50);
    assert.ok(typeof c !== "string");
    assert.equal(c.network.holds_network, true);
    assert.equal(c.network.source, "NV ZNP_HAS_CONFIGURED_ZSTACK3 (0x0060)");
    const silent = await probeZstack(new Fake(zAnswers({ product: 1, nwk: false, nv: {} })), 50);
    assert.ok(typeof silent !== "string");
    assert.equal(silent.network.holds_network, null);
});

test("R3-4 the whole probe over TCP: ember (whose first step is an ASH reset) is never opened; reported not probed", async () => {
    const opened: string[] = [];
    const r = await probe({ tcp: true, usbHint: async () => null, transport: (adapter) => { opened.push(adapter); return new Fake(() => null); } }, 30);
    assert.equal(r.adapter, null);
    assert.deepEqual(opened, ["zstack", "deconz"], "no transport made for ember");
    const ember = r.tried.find((t) => t.adapter === "ember")!;
    assert.equal(ember.answered, false);
    assert.equal(ember.detail, EMBER_TCP_SKIPPED);
    assert.deepEqual(r.tried.map((t) => t.adapter), ["zstack", "ember", "deconz"]);
});

test("zstack probe: no answer to SYS_PING is not Z-Stack", async () => {
    const t = new Fake(() => null);
    assert.equal(await probeZstack(t, 50), "no SRSP to SYS_PING within 50 ms");
});

test("ember probe through herdsman's ASH/EZSP on herdsman's fixtures: EZSP 13, EmberZNet 7.4.1.0; network not read, and why", async () => {
    const t = new Fake((d) => {
        const h = d.toString("hex");
        if (h.endsWith("c038bc7e")) return E.RECD_RSTACK_BYTES;
        if (h === E.SEND_DATA_VERSION) return Buffer.from(E.RCED_DATA_VERSION, "hex");
        return null;
    });
    t.isOpen = true;
    const r = await probeEmber(t);
    assert.ok(typeof r !== "string", String(r));
    assert.deepEqual(r.coordinator, { stack: "EmberZNet", ezsp_protocol_version: 13, stack_type: 2, stack_version: "7.4.1.0", supported: true });
    assert.equal(r.network.read, false);
    assert.match(String(r.network.why), /networkInit/);
});

/** Answers each SLIP-wrapped request with the v1.22 response shape; values are synthetic (PAN 0x1234, extended PAN 0x1122334455667788, channel 15). */
function deconzAnswers(): (d: Buffer) => Buffer | null {
    const sp = new SlipSplitter();
    return (d) => {
        const [f] = sp.push(d);
        if (!f) return null;
        const seq = f[1]!;
        if (f[0] === 0x0d) return slipped(VERSION_RSP(seq));
        if (f[0] === 0x07) return slipped(deconzFrame(0x07, seq, 0x00, [0x22, 0x00])); // 7.1.2: NET_CONNECTED
        if (f[0] === 0x0a && f[7] === 0x05) return slipped(deconzFrame(0x0a, seq, 0x00, [...u16(3), 0x05, ...u16(0x1234)]));
        if (f[0] === 0x0a && f[7] === 0x08) return slipped(deconzFrame(0x0a, seq, 0x00, [...u16(9), 0x08, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]));
        if (f[0] === 0x0a && f[7] === 0x1c) return slipped(deconzFrame(0x0a, seq, 0x00, [...u16(2), 0x1c, 15]));
        return null;
    };
}

test("deconz probe on v1.22-shaped answers: firmware version and platform, network state, PAN, extended PAN, channel", async () => {
    const t = new Fake(deconzAnswers());
    await t.open();
    const r = await probeDeconz(t, 200);
    assert.ok(typeof r !== "string", String(r));
    assert.deepEqual(r.coordinator, { stack: "deCONZ firmware", version: "0x26330500", major: 0x26, minor: 0x33, platform: 0x05, platform_name: "ConBee / RaspBee (AVR)" });
    assert.deepEqual(r.network, { read: true, network_state: "NET_CONNECTED", holds_network: true, pan_id: "0x1234", extended_pan_id: "0x1122334455667788", channel: 15, source: "deCONZ DEVICE_STATE and READ_PARAMETER 0x05, 0x08, 0x1c" });
    // Only reads: VERSION, DEVICE_STATE, READ_PARAMETER ×3 (commands 0x0d, 0x07, 0x0a), each SLIP-wrapped.
    assert.deepEqual(t.written.map((w) => w.slice(2, 4)), ["0d", "07", "0a", "0a", "0a"]);
});

test("the whole probe: the USB hint goes first; the first adapter that answers wins; each probe opens and closes its own port", async () => {
    const made: Fake[] = [];
    const io = (hint: string | null, answers: Partial<Record<string, (d: Buffer) => Buffer | null>>): ProbeIo => ({
        usbHint: async () => (hint ? { adapter: hint, path: "/dev/ttyUSB0" } : null),
        transport: (adapter) => { const f = new Fake(answers[adapter] ?? (() => null)); made.push(f); return f; },
    });
    const z = await probe(io(null, { zstack: zstackAnswers }), 100);
    assert.equal(z.adapter, "zstack");
    assert.deepEqual(z.tried, [{ adapter: "zstack", answered: true, detail: "answered" }]);
    made.length = 0;
    const d = await probe(io("deconz", { deconz: deconzAnswers() }), 100);
    assert.equal(d.adapter, "deconz");
    assert.equal(d.tried[0]!.adapter, "deconz", "the hinted adapter first");
    assert.deepEqual(made.map((f) => [f.opens, f.closes]), [[1, 1]]);
});

test("the whole probe: a busy port stops at once, nothing else is tried and nothing is killed", async () => {
    const busy = new Error("Error Resource temporarily unavailable Cannot lock port");
    let n = 0;
    const r = await probe({ usbHint: async () => null, transport: () => { n += 1; return new Fake(() => null, busy); } }, 50);
    assert.equal(r.adapter, null);
    assert.match(r.error ?? "", /port busy/);
    assert.equal(n, 1);
});
