import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MtSplitter, describe, fcsOk, withholdsRaw, definedNames, WITHHELD, type MtMeta } from "./mt.js";
import { zclIds } from "./zcl.js";

function mtFrame(cmd0: number, cmd1: number, data: number[]): Buffer {
    const body = [data.length, cmd0, cmd1, ...data];
    const fcs = body.reduce((x, b) => x ^ b, 0);
    return Buffer.from([0xfe, ...body, fcs]);
}

// AF_INCOMING_MSG carrying a ZCL attribute report: genOnOff (0x0006) attr 0x0000, boolean, value 1.
const zclReport = [0x18, 0x2a, 0x0a, 0x00, 0x00, 0x10, 0x01];
const afIncoming = mtFrame(0x44, 0x81, [
    0x00, 0x00, // groupid
    0x06, 0x00, // clusterid
    0x34, 0x12, // srcaddr
    0x01, 0x01, // src/dst endpoint
    0x00, 0x80, 0x00, // wasbroadcast, linkquality, securityuse
    0x01, 0x02, 0x03, 0x04, // timestamp
    0x07, // transseqnumber
    zclReport.length, ...zclReport,
]);

test("splitter reassembles frames across chunks and reports leading junk", () => {
    const s = new MtSplitter();
    const a = s.push(Buffer.concat([Buffer.from([0x00, 0x11]), afIncoming.subarray(0, 10)]));
    assert.equal(a.frames.length, 0);
    assert.deepEqual(a.junk.map((j) => j.toString("hex")), ["0011"]);
    const b = s.push(Buffer.concat([afIncoming.subarray(10), afIncoming]));
    assert.equal(b.frames.length, 2);
    assert.ok(b.frames.every((f) => f.equals(afIncoming)));
});

test("describe lifts AF incomingMsg addressing without touching values", () => {
    const m = describe(afIncoming);
    assert.ok(fcsOk(afIncoming));
    assert.deepEqual(m.mt, { type: "AREQ", subsystem: "AF", cmd_id: 0x81, name: "incomingMsg", fcs_ok: true });
    assert.equal(m.source, "0x1234");
    assert.equal(m.endpoint, 1);
    assert.equal(m.cluster, 6);
    assert.equal(m.cluster_kind, "zcl");
    assert.equal(m.lqi, 0x80);
    assert.equal(m.rssi, null);
    assert.deepEqual(m.payload_at, { offset: 21, length: zclReport.length });
    assert.deepEqual([...afIncoming.subarray(21, 21 + zclReport.length)], zclReport);
});

test("describe marks a corrupted checksum", () => {
    const bad = Buffer.from(afIncoming);
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 0xff;
    assert.equal(describe(bad).mt.fcs_ok, false);
});

test("describe takes ZDO source and cluster from the MT definition", () => {
    // ZDO_END_DEVICE_ANNCE_IND: srcaddr, nwkaddr, ieeeaddr[8], capabilities
    const f = mtFrame(0x45, 0xc1, [0x34, 0x12, 0x34, 0x12, 1, 2, 3, 4, 5, 6, 7, 8, 0x80]);
    const m = describe(f);
    assert.equal(m.mt.name, "endDeviceAnnceInd");
    assert.equal(m.source, "0x1234");
    assert.equal(m.cluster, 0x0013);
    assert.equal(m.cluster_kind, "zdo");
});

test("zclIds gives attribute ids of a report, never values", () => {
    const ids = zclIds(6, Buffer.from(zclReport));
    assert.deepEqual(ids, {
        frame_type: "global", direction: "server_to_client", disable_default_response: true,
        manufacturer_code: null, tsn: 0x2a, command_id: 0x0a, attribute_ids: [0],
    });
});

test("zclIds keeps header ids when the payload cannot be walked", () => {
    const ids = zclIds(6, Buffer.from([0x18, 0x2a, 0x0a, 0x00, 0x00, 0x42])) as { command_id: number; attribute_ids?: number[]; error?: string };
    assert.equal(ids.command_id, 0x0a);
    assert.equal(ids.attribute_ids, undefined);
    assert.match(ids.error ?? "", /not walkable/);
});

test("NV and key frames are withheld, device frames are not", () => {
    // SYS_OSAL_NV_WRITE_EXT (SREQ 0x21 0x1d) and AF incomingMsg
    assert.equal(withholdsRaw(describe(mtFrame(0x21, 0x1d, [0x62, 0x00, 0x00, 0x00, 0x10, 0x00]))), true);
    // SYS_RAM_READ (SREQ 0x21 0x05) and its SRSP (0x61 0x05) carrying RAM bytes; SYS_RAM_WRITE (SREQ 0x21 0x06).
    assert.equal(withholdsRaw(describe(mtFrame(0x21, 0x05, [0x00, 0x10, 0x04]))), true);
    assert.equal(withholdsRaw(describe(mtFrame(0x61, 0x05, [0x00, 0x04, 0xde, 0xad, 0xbe, 0xef]))), true);
    assert.equal(withholdsRaw(describe(mtFrame(0x21, 0x06, [0x00, 0x10, 0x01, 0x00]))), true);
    assert.equal(withholdsRaw(describe(afIncoming)), false);
});

const metaFor = (subsystem: string, name: string | null): MtMeta => ({
    mt: { type: "SREQ", subsystem, cmd_id: 0, name, fcs_ok: true },
    source: null, source_ieee: null, endpoint: null, dst_endpoint: null,
    cluster: null, cluster_kind: null, lqi: null, rssi: null, payload_at: null,
});

test("every withheld name exists in herdsman's MT definition table", () => {
    const names = definedNames();
    for (const w of WITHHELD) {
        assert.ok(names.get(w.subsystem)?.has(w.name), `${w.subsystem} ${w.name} not in herdsman's table`);
        assert.ok(w.reason.length > 0);
    }
    assert.equal(new Set(WITHHELD.map((w) => `${w.subsystem} ${w.name}`)).size, WITHHELD.length, "duplicate entry");
});

test("a name not in the list is never withheld", () => {
    const listed = new Set(WITHHELD.map((w) => `${w.subsystem} ${w.name}`));
    let checked = 0;
    for (const [sub, set] of definedNames()) {
        for (const name of set) {
            if (listed.has(`${sub} ${name}`)) continue;
            assert.equal(withholdsRaw(metaFor(sub, name)), false, `${sub} ${name}`);
            checked++;
        }
    }
    assert.ok(checked > 150);
    assert.equal(withholdsRaw(metaFor("SYS", null)), false);
    // Listed name under another subsystem is not withheld.
    assert.equal(withholdsRaw(metaFor("AF", "osalNvReadExt")), false);
});

test("device-traffic commands seen in the capture are never withheld", () => {
    const device: [string, string][] = [
        ["AF", "incomingMsg"], ["AF", "dataRequest"], ["AF", "dataConfirm"],
        ["ZDO", "endDeviceAnnceInd"], ["ZDO", "tcDeviceInd"],
        ["ZDO", "nodeDescRsp"], ["ZDO", "activeEpRsp"], ["ZDO", "simpleDescRsp"],
        ["ZDO", "mgmtPermitJoinReq"], ["ZDO", "mgmtPermitJoinRsp"],
    ];
    for (const [sub, name] of device) assert.equal(withholdsRaw(metaFor(sub, name)), false, `${sub} ${name}`);
});

// The capture is lab evidence of noga-os-v1, not part of the public source export (PLAN.md §22 P0): skipped there.
const capture = fileURLToPath(new URL("../../../docs/evidence/w1/session-1.jsonl", import.meta.url));
test("week-1 capture replayed through withholdsRaw withholds exactly the lines withheld today", { skip: !existsSync(capture) && "no lab capture in this tree" }, () => {
    const today: string[] = [];
    const replay: string[] = [];
    let frames = 0;
    for (const text of readFileSync(capture, "utf8").split("\n")) {
        if (!text) continue;
        const line = JSON.parse(text) as { type: string; run_id: string; seq: number; raw_hex: string | null; raw_withheld?: unknown } & MtMeta;
        if (line.type !== "frame") continue;
        frames++;
        const id = `${line.run_id} ${line.seq}`;
        if (line.raw_withheld !== undefined) today.push(id);
        // Device frames still carry their bytes: replay them through describe() as the service would.
        const meta = line.raw_hex !== null ? describe(Buffer.from(line.raw_hex, "hex")) : line;
        if (withholdsRaw(meta)) replay.push(id);
    }
    assert.ok(frames > 8000);
    assert.equal(replay.length, today.length);
    assert.deepEqual(replay, today);
});
