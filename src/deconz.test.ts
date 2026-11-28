// §23 deconz: SLIP, the CRC, the frame description, the withheld parameters and the tap, on frames
// assembled from the v1.22 protocol tables (deconz.fixtures.ts says how; no recorded frame exists).

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { SlipSplitter, WITHHELD_PARAMS, crcOk, deconzCrc, describeDeconz, withholdsDeconz } from "./deconz.js";
import { deconzLine, tapSlip } from "./tap-deconz.js";
import type { Line, Transport } from "./tap.js";
import { CONFIRM_OK, INDICATION, deconzFrame, slipped, u16 } from "./deconz.fixtures.js";

const require = createRequire(import.meta.url);

test("SLIP (RFC 1055): END delimits, ESC ESC_END is 0xc0, ESC ESC_ESC is 0xdb, across chunks; empty frames skipped", () => {
    const s = new SlipSplitter();
    assert.deepEqual(s.push(Buffer.from([0xc0, 0x01, 0xdb])), []);
    assert.deepEqual(s.push(Buffer.from([0xdc, 0x02, 0xdb, 0xdd, 0x03, 0xc0, 0xc0])).map((b) => b.toString("hex")), ["01c002db03"]);
});

test("CRC per v1.22 4.1: two's complement of the byte sum; frame length must match", () => {
    assert.equal(deconzCrc(Buffer.from([0x0d, 0x01, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00, 0x00])), (0x10000 - 0x17) & 0xffff);
    assert.ok(crcOk(INDICATION));
    const bad = Buffer.from(INDICATION);
    bad.writeUInt8(bad[bad.length - 1]! ^ 0x01, bad.length - 1);
    assert.equal(crcOk(bad), false);
    assert.equal(describeDeconz(bad).source, null, "a frame with a bad CRC is not read");
});

test("APS_DATA_INDICATION: source, endpoints, cluster, LQI, RSSI and the ASDU's place (v1.22 7.4.3)", () => {
    const m = describeDeconz(INDICATION);
    assert.equal(m.deconz.name, "APS_DATA_INDICATION");
    assert.equal(m.deconz.crc_ok, true);
    assert.equal(m.source, "0xc9de");
    assert.equal(m.endpoint, 1);
    assert.equal(m.dst_endpoint, 1);
    assert.equal(m.cluster, 6);
    assert.equal(m.cluster_kind, "zcl");
    assert.equal(m.lqi, 3);
    assert.equal(m.rssi, 0);
    assert.ok(m.payload_at);
    assert.equal(INDICATION.subarray(m.payload_at.offset, m.payload_at.offset + m.payload_at.length).toString("hex"), "18040b0000");
    // A confirm carries no remote sender: nothing is lifted.
    const c = describeDeconz(CONFIRM_OK);
    assert.equal(c.deconz.name, "APS_DATA_CONFIRM");
    assert.equal(c.source, null);
});

test("deconz frame lines carry adapter, raw bytes (CRC included) and ZCL ids", () => {
    const l = deconzLine("rx", INDICATION);
    assert.equal(l.adapter, "deconz");
    assert.equal(l.raw_hex, INDICATION.toString("hex"));
    assert.deepEqual(l.zcl, { frame_type: "global", direction: "server_to_client", disable_default_response: true, manufacturer_code: null, tsn: 4, command_id: 11 });
});

test("network key, link key and frame counter parameters are withheld both ways; other parameters are not", () => {
    const { ParamId } = require("zigbee-herdsman/dist/adapter/deconz/driver/constants.js") as { ParamId: Record<string, number> };
    for (const p of WITHHELD_PARAMS) assert.equal(ParamId[p.name], p.id, p.name);
    // v1.22 6.1.1 request for 0x18 (no key in it) and a 6.1.2 response shape (16 zero bytes, not a key).
    const req = deconzFrame(0x0a, 0x02, 0x00, [...u16(1), 0x18]);
    const rsp = deconzFrame(0x0a, 0x02, 0x00, [...u16(17), 0x18, ...new Array(16).fill(0)]);
    for (const f of [req, rsp]) {
        assert.equal(withholdsDeconz(f), true);
        const l = deconzLine("rx", f);
        assert.equal(l.raw_hex, null);
        assert.equal((l.raw_withheld as { length: number }).length, f.length);
    }
    assert.equal(withholdsDeconz(deconzFrame(0x0a, 0x03, 0x00, [...u16(1), 0x05])), false, "NWK PANID is not a secret");
    assert.equal(withholdsDeconz(INDICATION), false);
});

class FakePort extends EventEmitter {
    readonly written: Buffer[] = [];
    write(data: Buffer): boolean { this.written.push(data); return true; }
}

test("the tap: rx frames SLIP-decoded ahead of herdsman's listener, tx frames from writes, close as port_closed", () => {
    const port = new FakePort();
    const lines: Line[] = [];
    const herdsmanSaw: number[] = [];
    port.on("data", () => herdsmanSaw.push(lines.length));
    tapSlip(port as unknown as Transport, (l) => lines.push(l));
    // An escaped byte inside the frame: wrap the indication in SLIP with escaping, split across two chunks.
    const wire = slipped(INDICATION);
    port.emit("data", wire.subarray(0, 7));
    assert.equal(lines.length, 0);
    port.emit("data", wire.subarray(7));
    assert.deepEqual(herdsmanSaw, [0, 1], "when herdsman's listener got the completing chunk, the tap had already emitted the frame");
    assert.equal(lines[0]!.raw_hex, INDICATION.toString("hex"));
    (port as unknown as Transport).write(slipped(CONFIRM_OK));
    assert.equal(lines[1]!.dir, "tx");
    assert.equal(lines[1]!.raw_hex, CONFIRM_OK.toString("hex"));
    port.emit("close", true);
    assert.equal(lines[2]!.type, "port_closed");
});
