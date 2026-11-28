// §23 ember: the EZSP frame description and the tap, on bytes from zigbee-herdsman v11.1.1's own test
// fixtures (ember.fixtures.ts cites file and line). The tap test drives herdsman's real ASH layer
// (UartAsh inside its Ezsp class) with the fixtures' wire bytes, so what the tap emits is what
// herdsman's ASH layer hands up, not a decoding of ours.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { WITHHELD_EZSP, describeEzsp, ezspNames, frameName, withholdsEzsp } from "./ezsp.js";
import { emberLine, tapEzsp, type AshLike } from "./tap-ember.js";
import type { Line } from "./tap.js";
import * as F from "./ember.fixtures.js";

const require = createRequire(import.meta.url);
const hex = (s: string): Buffer => Buffer.from(s, "hex");
(require("zigbee-herdsman") as typeof import("zigbee-herdsman")).setLogger({ debug: () => undefined, info: () => undefined, warning: () => undefined, error: () => undefined });

test("incomingMessageHandler (EZSP 14+): sender, endpoints, cluster, LQI, RSSI and the ZCL frame's place, from herdsman's fixture", () => {
    const f = hex(F.INCOMING_MESSAGE_HANDLER_FN2_EZSP);
    assert.equal(f.length, 42, "herdsman's log line says Len=42");
    const m = describeEzsp(f, 0x0e);
    assert.equal(m.ezsp.name, "INCOMING_MESSAGE_HANDLER");
    assert.equal(m.ezsp.frame_id, 0x45);
    assert.equal(m.ezsp.direction, "response");
    assert.equal(m.ezsp.callback, true);
    assert.equal(m.source, "0xc9de", "sender 51678");
    assert.equal(m.source_ieee, null, "senderLongId is all zero: not stated");
    assert.equal(m.endpoint, 1);
    assert.equal(m.dst_endpoint, 1);
    assert.equal(m.cluster, 6);
    assert.equal(m.cluster_kind, "zcl");
    assert.equal(m.lqi, 3);
    assert.equal(m.rssi, 0);
    assert.deepEqual(m.payload_at, { offset: 36, length: 5 });
    assert.equal(f.subarray(36, 41).toString("hex"), "18040b0000", "herdsman's messageContents");
});

test("messageSentHandler and command responses are described by name only; no addressing invented", () => {
    const sent = describeEzsp(hex(F.MESSAGE_SENT_HANDLER_FN1_EZSP), 0x0e);
    assert.equal(sent.ezsp.name, "MESSAGE_SENT_HANDLER");
    assert.equal(sent.ezsp.callback, true);
    assert.equal(sent.source, null);
    assert.equal(sent.payload_at, null);
    const reply = describeEzsp(hex(F.SEND_UNICAST_REPLY_FN0_EZSP), 0x0e);
    assert.equal(reply.ezsp.name, "SEND_UNICAST");
    assert.equal(reply.ezsp.direction, "response");
    assert.equal(reply.ezsp.callback, false);
    assert.equal(describeEzsp(hex(F.SET_POLICY_REPLY_FN1_EZSP), 0x0e).ezsp.name, "SET_POLICY");
    // Before the VERSION exchange the layout of the callbacks is not known: nothing is lifted.
    assert.equal(describeEzsp(hex(F.INCOMING_MESSAGE_HANDLER_FN2_EZSP), null).source, null);
});

test("ember frame lines carry adapter, raw bytes and ZCL ids; never values", () => {
    const l = emberLine("rx", hex(F.INCOMING_MESSAGE_HANDLER_FN2_EZSP), 0x0e);
    assert.equal(l.adapter, "ember");
    assert.equal(l.raw_hex, F.INCOMING_MESSAGE_HANDLER_FN2_EZSP);
    assert.deepEqual(l.zcl, { frame_type: "global", direction: "server_to_client", disable_default_response: true, manufacturer_code: null, tsn: 4, command_id: 11 });
});

test("every withheld EZSP name exists in herdsman's EzspFrameID; key frames are withheld, device frames are not", () => {
    const names = ezspNames();
    for (const w of WITHHELD_EZSP) assert.ok(names.has(w.name), w.name);
    // EXPORT_KEY = 0x0114 as command (extended format), from herdsman's own id table.
    const exportKey = Buffer.from([0x10, 0x00, 0x01, 0x14, 0x01, 0x04]);
    assert.equal(frameName(0x0114), "EXPORT_KEY");
    const l = emberLine("tx", exportKey, 0x0e);
    assert.equal(l.raw_hex, null);
    assert.deepEqual(Object.keys(l.raw_withheld as object), ["reason", "length", "sha256"]);
    for (const s of [F.INCOMING_MESSAGE_HANDLER_FN2_EZSP, F.MESSAGE_SENT_HANDLER_FN1_EZSP, F.SEND_UNICAST_REPLY_FN0_EZSP]) {
        assert.equal(withholdsEzsp(describeEzsp(hex(s), 0x0e)), false, s);
    }
});

/** A stand-in for herdsman's AdapterTransport: answers RST with the fixture's RSTACK, records writes. */
class FakeTransport extends EventEmitter {
    readonly isOpen = true;
    readonly isClosing = false;
    readonly isSerial = false;
    readonly rtscts = false;
    readonly written: Buffer[] = [];
    answers = new Map<string, Buffer>();
    async open(): Promise<void> {}
    async close(): Promise<void> {}
    write(data: Buffer): boolean {
        this.written.push(Buffer.from(data));
        const a = this.answers.get(data.toString("hex"));
        if (a) setImmediate(() => this.emit("data", a));
        // ASH RST: CANCEL? RST(0xc0) CRC(0x38bc) FLAG.
        if (data.includes(0xc0) && data.subarray(data.indexOf(0xc0)).toString("hex").startsWith("c038bc7e")) setImmediate(() => this.emit("data", F.RECD_RSTACK_BYTES));
        return true;
    }
}

interface EzspT { ash: AshLike & { stop(): Promise<void> }; start(): Promise<number>; ezspVersion(v: number): Promise<number[]>; callbackDispatch(): void; setProtocolVersion(v: number): void }
const { Ezsp } = require("zigbee-herdsman/dist/adapter/ember/ezsp/ezsp.js") as { Ezsp: new (t: FakeTransport) => EzspT };

test("the tap on herdsman's real ASH layer: tx and rx EZSP frames exactly as herdsman's EZSP layer sees them, stamped before it reacts", async () => {
    const t = new FakeTransport();
    t.answers.set(F.SEND_DATA_VERSION, hex(F.RCED_DATA_VERSION));
    const ezsp = new Ezsp(t);
    ezsp.callbackDispatch = () => undefined; // the handlers' work is herdsman's, not under test
    const lines: Line[] = [];
    let version = 0;
    tapEzsp(ezsp.ash, () => version, (l) => lines.push(l));
    assert.equal(await ezsp.start(), 0, "ASH connected after the fixture's RSTACK");

    // The host's VERSION command and the NCP's answer (fixtures lines 91 and 93).
    const answer = await ezsp.ezspVersion(13);
    assert.deepEqual(answer, [13, 2, 29712], "herdsman's EZSP layer read the fixture's answer (line 94)");
    assert.ok(t.written.some((w) => w.toString("hex") === F.SEND_DATA_VERSION), "on the wire: the fixture's ASH bytes, unchanged by the tap");
    // The plain EZSP frames: legacy VERSION seq 0, fc 0x00, id 0x00, desired 13; answer fc 0x80, 13, stackType 2, 0x7410.
    // (UG101 de-randomisation of the fixture's data field: 42 21 a8 54 2a 15 b2 ... XOR.)
    assert.deepEqual(lines.map((l) => [l.dir, l.raw_hex]), [["tx", "0000000d"], ["rx", "0080000d021074"]]);
    assert.equal((lines[0]!.ezsp as { version: unknown }).version, null, "before VERSION: no version stated");
    version = 13;
    await ezsp.ash.stop();
});

test("the tap on herdsman's real ASH layer: a send's answer, messageSentHandler and incomingMessageHandler, as herdsman's own test feeds them", async () => {
    // As herdsman's ezsp.test.ts "Parses successive valid incoming frames": a fresh link (RSTACK), then
    // the three DATA frames frmNum 0, 1, 2 (fixtures lines 101, 107, 113).
    const t = new FakeTransport();
    const ezsp = new Ezsp(t);
    ezsp.callbackDispatch = () => undefined;
    const lines: Line[] = [];
    tapEzsp(ezsp.ash, () => 0x0e, (l) => lines.push(l));
    assert.equal(await ezsp.start(), 0);
    t.emit("data", hex(F.SEND_UNICAST_REPLY_FN0_ASH_RAW));
    t.emit("data", hex(F.MESSAGE_SENT_HANDLER_FN1_ASH_RAW));
    t.emit("data", hex(F.INCOMING_MESSAGE_HANDLER_FN2_ASH_RAW));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(lines.map((l) => [l.dir, l.raw_hex]), [
        ["rx", F.SEND_UNICAST_REPLY_FN0_EZSP], ["rx", F.MESSAGE_SENT_HANDLER_FN1_EZSP], ["rx", F.INCOMING_MESSAGE_HANDLER_FN2_EZSP],
    ], "the fixture's own EZSP decodings (lines 104, 110, 117)");
    assert.equal(lines[2]!.source, "0xc9de");
    assert.equal(lines[2]!.adapter, "ember");
    assert.equal((lines[1]!.ezsp as { name: string }).name, "MESSAGE_SENT_HANDLER");
    await ezsp.ash.stop();
});
