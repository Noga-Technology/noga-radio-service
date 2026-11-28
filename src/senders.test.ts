// §23: the send op per adapter against fakes of herdsman's adapters (no coordinator): the bytes go
// to the adapter's unicast call unchanged, and the reply carries the adapter's own transmit result,
// or null when none came, or the refusal. Nothing is retried by the service.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DECONZ_TX_APS_ACK, EMBER_APS_OPTIONS, sendDeconz, sendEmber, type DeconzLike, type EmberApsFrame, type EmberLike } from "./senders.js";
import { parseSend, type SendRequest } from "./send.js";
import { MAX_PAYLOAD, parseAdapter, registeredEndpoints, transportOptions } from "./adapters.js";

const r: SendRequest = { dst_nwk: 0xc9de, dst_endpoint: 1, src_endpoint: 1, profile_id: 0x0104, cluster_id: 6, payload: Buffer.from("110400", "hex") }; // On/Off "Off", TSN 4
const queue = { execute: <T>(fn: () => Promise<T>): Promise<T> => fn() };

class FakeEzsp extends EventEmitter {
    sent: { type: number; dest: number; aps: EmberApsFrame; message: Buffer }[] = [];
    constructor(private readonly answer: (tag: number, ezsp: FakeEzsp) => [number, number] | Error, private tag = 2) { super(); }
    async send(type: number, dest: number, aps: EmberApsFrame, message: Buffer): Promise<[number, number]> {
        this.sent.push({ type, dest, aps: { ...aps }, message: Buffer.from(message) });
        this.tag += 1;
        const a = this.answer(this.tag, this);
        if (a instanceof Error) throw a;
        return a;
    }
}
const ember = (ezsp: FakeEzsp): EmberLike => ({ queue, ezsp: ezsp as unknown as EmberLike["ezsp"] });

test("ember: sendUnicast DIRECT with the payload unchanged and herdsman's APS options; messageSentHandler's status by message tag", async () => {
    const ezsp = new FakeEzsp((tag, e) => {
        // A messageSentHandler for another tag first, then ours, the way callbacks may interleave.
        setImmediate(() => { e.emit("messageSent", 0x0c02, 0, 0x1111, {}, tag + 7); e.emit("messageSent", 0, 0, 0xc9de, {}, tag); });
        return [0, tag];
    });
    const out = await sendEmber(ember(ezsp), r, 1000);
    assert.deepEqual(out, { aps_trans_id: 3, data_confirm: 0 });
    assert.equal(ezsp.sent[0]!.type, 0, "EmberOutgoingMessageType.DIRECT");
    assert.equal(ezsp.sent[0]!.dest, 0xc9de);
    assert.deepEqual(ezsp.sent[0]!.aps, { profileId: 0x0104, clusterId: 6, sourceEndpoint: 1, destinationEndpoint: 1, options: EMBER_APS_OPTIONS, groupId: 0, sequence: 0 });
    assert.equal(EMBER_APS_OPTIONS, 0x40 | 0x100 | 0x1000, "RETRY | ENABLE_ROUTE_DISCOVERY | ENABLE_ADDRESS_DISCOVERY");
    assert.ok(ezsp.sent[0]!.message.equals(r.payload));
    assert.equal(ezsp.listenerCount("messageSent"), 0, "the listener is removed");
});

test("ember: a callback that arrives before herdsman returns the tag still counts; a failed delivery is reported as received", async () => {
    const early = new FakeEzsp((tag, e) => { e.emit("messageSent", 0x0c02, 0, 0xc9de, {}, tag); return [0, tag]; });
    assert.deepEqual(await sendEmber(ember(early), r, 1000), { aps_trans_id: 3, data_confirm: 0x0c02 });
});

test("ember: no messageSentHandler within the wait is null; a refused sendUnicast or a thrown EZSP error is an error, nothing retried", async () => {
    const silent = new FakeEzsp((tag) => [0, tag]);
    assert.deepEqual(await sendEmber(ember(silent), r, 30), { aps_trans_id: 3, data_confirm: null });
    const refused = new FakeEzsp((tag) => [0x0c03, tag]);
    const out = await sendEmber(ember(refused), r, 30);
    assert.equal(out.data_confirm, null);
    assert.match(out.error ?? "", /sendUnicast status/);
    assert.equal(refused.sent.length, 1);
    const thrown = new FakeEzsp(() => new Error("NOT_CONNECTED"));
    assert.deepEqual(await sendEmber(ember(thrown), r, 30), { aps_trans_id: null, data_confirm: null, error: "NOT_CONNECTED" });
});

test("deconz: APS_DATA_REQUEST with herdsman's request id, NWK addressing, APS ACK, the payload unchanged; the confirm status as herdsman reports it", async () => {
    const requests: Record<string, unknown>[] = [];
    let id = 6;
    const make = (answer: () => Promise<number>): DeconzLike => ({ driver: { nextTransactionID: () => ++id, enqueueApsDataRequest: async (q) => { requests.push(q); return answer(); } } });
    assert.deepEqual(await sendDeconz(make(async () => 0), r, 1000), { aps_trans_id: 7, data_confirm: 0 });
    const q = requests[0]!;
    assert.equal(q.requestId, 7);
    assert.equal(q.destAddrMode, 2);
    assert.equal(q.destAddr16, 0xc9de);
    assert.equal(q.txOptions, DECONZ_TX_APS_ACK);
    assert.ok((q.asduPayload as Buffer).equals(r.payload));
    // herdsman's own rejection text for a failed confirm (frameParser.js parseApsConfirmResponse).
    const failed = await sendDeconz(make(async () => { throw new Error("Failed APS-DATA.request with confirm status: MAC_NO_ACK (0xe9)"); }), r, 1000);
    assert.deepEqual(failed, { aps_trans_id: 8, data_confirm: 0xe9 });
    const never = await sendDeconz(make(() => new Promise<number>(() => undefined)), r, 30);
    assert.deepEqual(never, { aps_trans_id: 9, data_confirm: null });
    const other = await sendDeconz(make(async () => { throw new Error("no network"); }), r, 1000);
    assert.deepEqual(other, { aps_trans_id: 10, data_confirm: null, error: "no network" });
});

test("NOGA_RADIO_ADAPTER: unset is zstack, the three names are taken, anything else refused", () => {
    assert.deepEqual(parseAdapter(undefined), { adapter: "zstack" });
    assert.deepEqual(parseAdapter(""), { adapter: "zstack" });
    for (const a of ["zstack", "ember", "deconz"]) assert.deepEqual(parseAdapter(a), { adapter: a });
    for (const a of ["ezsp", "EMBER", "zigate", " zstack"]) assert.ok("error" in parseAdapter(a), a);
});

test("port options: zstack exactly as before; ember/deconz from the env file or left to herdsman", () => {
    assert.deepEqual(transportOptions("zstack", { NOGA_RADIO_BAUD: "9600" }), { baudRate: 115200, rtscts: false });
    assert.deepEqual(transportOptions("ember", {}), {});
    assert.deepEqual(transportOptions("ember", { NOGA_RADIO_BAUD: "460800", NOGA_RADIO_RTSCTS: "true" }), { baudRate: 460800, rtscts: true });
    assert.ok("error" in transportOptions("deconz", { NOGA_RADIO_BAUD: "fast" }));
    assert.ok("error" in transportOptions("deconz", { NOGA_RADIO_RTSCTS: "yes" }));
});

test("send shape per adapter: registered source endpoints; the profile is checked only where Z-Stack takes it from the endpoint; payload limits", () => {
    const req = { op: "send", dst_nwk: "0xc9de", dst_endpoint: 1, src_endpoint: 1, profile_id: 0x0104, cluster_id: 6, payload_hex: "110400" };
    for (const a of ["zstack", "ember", "deconz"] as const) assert.ok("request" in parseSend(req, a), a);
    assert.ok(registeredEndpoints("ember").some((e) => e.endpoint === 1 && e.profile === 0x0104), "herdsman's FIXED_ENDPOINTS[0]");
    // A different profile from endpoint 1: refused for zstack, carried as given by EZSP and deCONZ.
    assert.ok("error" in parseSend({ ...req, profile_id: 0xc05e }, "zstack"));
    assert.ok("request" in parseSend({ ...req, profile_id: 0xc05e }, "ember"));
    assert.ok("request" in parseSend({ ...req, profile_id: 0xc05e }, "deconz"));
    assert.ok("error" in parseSend({ ...req, src_endpoint: 9 }, "deconz"));
    assert.ok("request" in parseSend({ ...req, payload_hex: "00".repeat(MAX_PAYLOAD.deconz) }, "deconz"));
    assert.ok("error" in parseSend({ ...req, payload_hex: "00".repeat(MAX_PAYLOAD.deconz + 1) }, "deconz"));
    assert.ok("error" in parseSend({ ...req, payload_hex: "00".repeat(MAX_PAYLOAD.ember + 1) }, "ember"));
});
