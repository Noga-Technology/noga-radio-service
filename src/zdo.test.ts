// The zdo op's request checks (F2 of PLAN.md §13). herdsman's sendZdo is not called here: these are
// the shapes the service takes, and the ones it refuses before anything is sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseZdo } from "./zdo.js";

test("zdo: Node_Desc_req, Active_EP_req and Simple_Desc_req to one device, payload NWKAddrOfInterest LE (+ endpoint), no TSN", () => {
    assert.deepEqual(parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0002, payload_hex: "9b2d" }), { request: { dst_nwk: 0x2d9b, cluster_id: 2, name: "Node_Desc_req", payload: Buffer.from("9b2d", "hex") } });
    assert.equal((parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0005, payload_hex: "9b2d" }) as { request: { name: string } }).request.name, "Active_EP_req");
    assert.equal((parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0004, payload_hex: "9b2d03" }) as { request: { name: string } }).request.name, "Simple_Desc_req");
});

test("zdo: everything else is refused with the reason", () => {
    const err = (r: Record<string, unknown>): string => (parseZdo({ op: "zdo", ...r }) as { error: string }).error;
    assert.match(err({ dst_nwk: "0x2d9b", cluster_id: 0x0034, payload_hex: "9b2d" }), /0x0034 refused: only Node_Desc_req/);
    assert.match(err({ dst_nwk: "0x2d9b", cluster_id: 0x0036, payload_hex: "9b2d" }), /refused/, "Mgmt_Permit_Joining_req is not this op");
    assert.match(err({ dst_nwk: "0x0000", cluster_id: 2, payload_hex: "0000" }), /not the coordinator/);
    assert.match(err({ dst_nwk: "0xfffd", cluster_id: 2, payload_hex: "fdff" }), /broadcast/);
    assert.match(err({ dst_nwk: "0x2D9B", cluster_id: 2, payload_hex: "9b2d" }), /lowercase/);
    assert.match(err({ dst_nwk: "0x2d9b", cluster_id: 2, payload_hex: "019b2d" }), /takes 2 payload bytes/, "a TSN in front is refused");
    assert.match(err({ dst_nwk: "0x2d9b", cluster_id: 2, payload_hex: "1234" }), /is not dst_nwk/);
    assert.match(err({ dst_nwk: "0x2d9b", cluster_id: 4, payload_hex: "9b2d00" }), /endpoint must be 1..240/);
    assert.match(err({ dst_nwk: "0x2d9b", cluster_id: 2, payload_hex: "9b2d", tsn: 1 }), /unexpected field\(s\): tsn/);
});

// Issue #721: Bind_req 0x0021, a binding of one cluster of a device to the coordinator, so the device reports to it.
const DEV = "0xfeedfacecafe0001";
const COORD = "0x00124b0000c0de00";
const le = (ieee: string): string => Buffer.from(ieee.slice(2), "hex").reverse().toString("hex");
/** SrcAddress(8) SrcEndpoint ClusterID(2) DstAddrMode DstAddress(8) DstEndpoint, no TSN. */
const bind = (o: { src?: string; ep?: number; cluster?: string; mode?: string; dst?: string; dep?: string } = {}): string =>
    `${le(o.src ?? DEV)}${o.ep === undefined ? "01" : o.ep.toString(16).padStart(2, "0")}${o.cluster ?? "0600"}${o.mode ?? "03"}${le(o.dst ?? COORD)}${o.dep ?? "01"}`;
const ctx = { ieeeOf: (n: number): string | null => (n === 0x2d9b ? DEV : null), coordinatorIeee: (): string | null => COORD };

test("zdo: Bind_req of a device's cluster to the coordinator (21 payload bytes, no TSN) is taken", () => {
    const r = parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0021, payload_hex: bind() }, () => true, ctx) as { request: { name: string; payload: Buffer; dst_nwk: number } };
    assert.equal(r.request.name, "Bind_req");
    assert.equal(r.request.dst_nwk, 0x2d9b);
    assert.equal(r.request.payload.length, 21);
    assert.equal(bind().length, 42);
});

test("zdo: a Bind_req to any node but the coordinator, or from any node but the device addressed, is refused", () => {
    const err = (o: Parameters<typeof bind>[0], c: typeof ctx | undefined = ctx): string => (parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0021, payload_hex: bind(o) }, () => true, c) as { error: string }).error;
    assert.match(err({ dst: "0x00124b0000000001" }), /is not the coordinator 0x00124b0000c0de00/);
    assert.match(err({ src: "0x00124b0000000002" }), /is not the device 0xfeedfacecafe0001/);
    assert.match(err({ mode: "01" }), /DstAddrMode must be 0x03/, "a group binding is refused");
    assert.match(err({ mode: "00" }), /DstAddrMode must be 0x03/);
    assert.match(err({ ep: 0 }), /SrcEndpoint must be 1..240/);
    assert.match(err({ dep: "00" }), /DstEndpoint must be 1..240/);
    assert.match(err({}, { ...ctx, coordinatorIeee: () => null }), /coordinator's IEEE is not known/);
    const short = (parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0021, payload_hex: bind().slice(2) }, () => true, ctx) as { error: string }).error;
    assert.match(short, /Bind_req takes 21 payload bytes/);
    const unknown = (parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0021, payload_hex: bind() }, () => false, ctx) as { error: string }).error;
    assert.equal(unknown, "0x2d9b is not in this network's device table");
    // Unbind_req and the other binding requests stay refused.
    assert.match((parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 0x0022, payload_hex: bind() }) as { error: string }).error, /0x0022 refused: only .* Bind_req 0x0021/);
});

test("F5: a dst_nwk not in this network's device table is refused, like leave", () => {
    const table = new Set([0x2d9b]);
    assert.equal((parseZdo({ op: "zdo", dst_nwk: "0x2d9b", cluster_id: 2, payload_hex: "9b2d" }, (n) => table.has(n)) as { request: { name: string } }).request.name, "Node_Desc_req");
    assert.deepEqual(parseZdo({ op: "zdo", dst_nwk: "0x1234", cluster_id: 2, payload_hex: "3412" }, (n) => table.has(n)), { error: "0x1234 is not in this network's device table" });
});

test("#3754: a NWK_addr_req asks the whole network for the short address of one device in the table, and nothing else", () => {
    const has = { ...ctx, has: (ieee: string): boolean => ieee === DEV }, ask = (o: Record<string, unknown> = {}, c: Parameters<typeof parseZdo>[2] = has) =>
        parseZdo({ op: "zdo", dst_nwk: "0xfffd", cluster_id: 0x0000, payload_hex: `${le(DEV)}0000`, ...o }, () => false, c);
    assert.deepEqual(ask(), { request: { dst_nwk: 0xfffd, cluster_id: 0, name: "NWK_addr_req", payload: Buffer.from(`${le(DEV)}0000`, "hex") } });
    for (const dst_nwk of ["0x2d9b", "0x0000", "0xffff", "0xfffc"]) assert.match((ask({ dst_nwk }) as { error: string }).error, /goes to 0xfffd/);
    for (const payload_hex of [le(DEV), `${le(DEV)}0100`, `${le(DEV)}0001`, `00${le(DEV)}0000`, undefined]) assert.match((ask({ payload_hex }) as { error: string }).error, /takes 10 payload bytes/);
    assert.equal((ask({ payload_hex: `${le(COORD)}0000` }) as { error: string }).error, `${COORD} is not in this network's device table`);
    assert.match((ask({}, ctx) as { error: string }).error, /is not in this network's device table/);
    assert.match((ask({ tsn: 1 }) as { error: string }).error, /unexpected field/);
});

test("#4228: an IEEE_addr_req asks one short address which device it is, whether that address is in the table or not, and nothing else", () => {
    const ask = (o: Record<string, unknown> = {}) => parseZdo({ op: "zdo", dst_nwk: "0x6b01", cluster_id: 0x0001, payload_hex: "016b0000", ...o }, () => false, ctx);
    assert.deepEqual(ask(), { request: { dst_nwk: 0x6b01, cluster_id: 1, name: "IEEE_addr_req", payload: Buffer.from("016b0000", "hex") } });
    for (const payload_hex of ["016b", "016b0100", "016b0001", "026b0000", "00016b0000", "016B0000", undefined]) assert.match((ask({ payload_hex }) as { error: string }).error, /takes 4 payload bytes/);
    assert.match((ask({ dst_nwk: "0x0000", payload_hex: "00000000" }) as { error: string }).error, /not the coordinator/);
    for (const [dst_nwk, payload_hex] of [["0xfffd", "fdff0000"], ["0xffff", "ffff0000"], ["0xfffc", "fcff0000"]]) assert.match((ask({ dst_nwk, payload_hex }) as { error: string }).error, /broadcast/);
    assert.match((ask({ tsn: 1 }) as { error: string }).error, /unexpected field/);
});
