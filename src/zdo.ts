// The zdo op (docs/protocol.md, F2 of PLAN.md §13): a client asks the service for one ZDO request
// to one device — Node_Desc_req, Simple_Desc_req, Active_EP_req or (issue #721) a Bind_req that binds
// one of the device's clusters to the coordinator — or (#3754) a NWK_addr_req, which asks the whole
// network for the short address of one device in the table; or (#4228) an IEEE_addr_req, which asks one
// short address which device it is; nothing else. The service
// hands it to herdsman's own ZDO request path (adapter.sendZdo, as herdsman's interview does) and
// answers once it is handed over; the device's response arrives in the stream as every frame
// does. This module only checks the request's shape; it decides nothing.

/**
 * The four ZDO requests the op takes, by cluster id, with the payload length herdsman's zstack adapter takes (no TSN:
 * NWKAddrOfInterest LE, and the endpoint for Simple_Desc_req). Bind_req 0x0021 (issue #721) has no NWKAddrOfInterest:
 * its payload is the ZDP one, SrcAddress (IEEE, LE, 8) SrcEndpoint (1) ClusterID (LE, 2) DstAddrMode (1, must be 0x03)
 * DstAddress (IEEE, LE, 8) DstEndpoint (1) = 21 bytes; herdsman's zstack adapter adds the destination NWK in front.
 */
export const ZDO_REQUESTS: Readonly<Record<number, { name: string; length: number }>> = {
    0x0002: { name: "Node_Desc_req", length: 2 },
    0x0004: { name: "Simple_Desc_req", length: 3 },
    0x0005: { name: "Active_EP_req", length: 2 },
    0x0021: { name: "Bind_req", length: 21 },
};

export const BIND_REQ = 0x0021;

/**
 * PRESS-RIGHT-DEVICE-1 (#3754): NWK_addr_req, "which short address has the device with this IEEE?": herdsman's own requestNetworkAddress. It goes to every device
 * whose receiver is always on (0xfffd), and to nobody else. Its payload: IEEEAddr (LE, 8) RequestType (1) StartIndex (1), the last two always 0.
 */
export const NWK_ADDR_REQ = 0x0000;
const RX_ON_WHEN_IDLE = "0xfffd";
/**
 * NAMELESS-ALARM-1 (#4228): IEEE_addr_req, "which device are you?": the question herdsman itself asks an address it doesn't know. It goes to that one address, which need not be
 * in the table: that is what is asked. Its payload: NWKAddrOfInterest (LE, 2) RequestType (1) StartIndex (1), the last two always 0.
 */
export const IEEE_ADDR_REQ = 0x0001;

/** What the service knows of its network, for the Bind_req checks only (the others need none). */
export interface ZdoContext {
    /** The IEEE (herdsman's form, "0x" + 16 lowercase hex digits) of the device with this short address, or null. */
    ieeeOf: (nwk: number) => string | null;
    /** The coordinator's own IEEE, or null before the network is started. */
    coordinatorIeee: () => string | null;
    /** Whether the table has a device with this IEEE (NWK_addr_req). */
    has?: (ieee: string) => boolean;
}

/** An IEEE as ZDP carries it (8 bytes, least significant first) in herdsman's written form. */
function ieeeAt(b: Buffer, at: number): string {
    return "0x" + Buffer.from(b.subarray(at, at + 8)).reverse().toString("hex");
}

/**
 * The payload as herdsman's adapter takes it (§23). The op's payload never carries a TSN. herdsman's
 * zstack adapter sends it as is (hasZdoMessageOverhead false: Z-Stack numbers the frame). Its ember
 * and deconz adapters (hasZdoMessageOverhead true) take a leading TSN byte and overwrite it with
 * their own (emberAdapter.js sendZdo `payload[0] = messageTag`, deconzAdapter.js sendZdo
 * `payload[0] = transactionID`): the service puts a 0x00 placeholder there, which they replace.
 */
export function zdoPayload(payload: Buffer, hasZdoMessageOverhead: boolean): Buffer {
    return hasZdoMessageOverhead ? Buffer.concat([Buffer.from([0x00]), payload]) : payload;
}

export interface ZdoRequest {
    dst_nwk: number;
    cluster_id: number;
    name: string;
    payload: Buffer;
}

export function parseZdo(req: Record<string, unknown>, known: (nwk: number) => boolean = () => true, ctx?: ZdoContext): { request: ZdoRequest } | { error: string } {
    const { dst_nwk, cluster_id, payload_hex } = req;
    const extra = Object.keys(req).filter((k) => !["op", "dst_nwk", "cluster_id", "payload_hex"].includes(k));
    if (extra.length > 0) return { error: `unexpected field(s): ${extra.join(", ")}` };
    if (typeof dst_nwk !== "string" || !/^0x[0-9a-f]{4}$/.test(dst_nwk)) return { error: "dst_nwk must be a string \"0x\" + 4 lowercase hex digits" };
    const nwk = Number.parseInt(dst_nwk.slice(2), 16);
    if (cluster_id === NWK_ADDR_REQ) {
        if (dst_nwk !== RX_ON_WHEN_IDLE) return { error: `a NWK_addr_req goes to ${RX_ON_WHEN_IDLE}, every device whose receiver is always on` };
        if (typeof payload_hex !== "string" || !/^[0-9a-f]{16}0000$/.test(payload_hex)) return { error: "NWK_addr_req takes 10 payload bytes (IEEEAddr, RequestType 0, StartIndex 0; no TSN), lowercase hex" };
        const payload = Buffer.from(payload_hex, "hex"), ieee = ieeeAt(payload, 0);
        if (ctx?.has?.(ieee) !== true) return { error: `${ieee} is not in this network's device table` };
        return { request: { dst_nwk: nwk, cluster_id, name: "NWK_addr_req", payload } };
    }
    if (nwk === 0x0000 || nwk >= 0xfff8) return { error: "dst_nwk must be one device: not the coordinator 0x0000, not a broadcast address" };
    if (cluster_id === IEEE_ADDR_REQ) {
        const own = Buffer.from([nwk & 0xff, nwk >> 8, 0, 0]);
        if (payload_hex !== own.toString("hex")) return { error: "IEEE_addr_req takes 4 payload bytes (dst_nwk LE, RequestType 0, StartIndex 0; no TSN), lowercase hex" };
        return { request: { dst_nwk: nwk, cluster_id, name: "IEEE_addr_req", payload: own } };
    }
    if (typeof cluster_id !== "number" || !Number.isInteger(cluster_id)) return { error: "cluster_id must be an integer" };
    const def = ZDO_REQUESTS[cluster_id];
    if (!def) return { error: `cluster_id 0x${cluster_id.toString(16).padStart(4, "0")} refused: only Node_Desc_req 0x0002, Simple_Desc_req 0x0004, Active_EP_req 0x0005, Bind_req 0x0021, NWK_addr_req 0x0000 and IEEE_addr_req 0x0001` };
    if (typeof payload_hex !== "string" || !/^([0-9a-f]{2})*$/.test(payload_hex)) return { error: "payload_hex must be lowercase hex, an even number of digits" };
    const payload = Buffer.from(payload_hex, "hex");
    if (payload.length !== def.length) return { error: `${def.name} takes ${def.length} payload bytes (${cluster_id === BIND_REQ ? "SrcAddress, SrcEndpoint, ClusterID, DstAddrMode, DstAddress, DstEndpoint" : `NWKAddrOfInterest LE${def.length === 3 ? ", endpoint" : ""}`}; no TSN), got ${payload.length}` };
    if (cluster_id === BIND_REQ) {
        // Issue #721: a binding of one cluster of the device, to the coordinator and nothing else. The source must be the
        // device addressed; the destination is the coordinator's own IEEE (unicast mode 0x03), so this op cannot make a
        // device report to, or be controlled by, any other node.
        if (payload[8]! < 1 || payload[8]! > 240) return { error: "the Bind_req SrcEndpoint must be 1..240" };
        if (payload[11] !== 0x03) return { error: "the Bind_req DstAddrMode must be 0x03 (a 64-bit unicast address)" };
        if (payload[20]! < 1 || payload[20]! > 240) return { error: "the Bind_req DstEndpoint must be 1..240" };
        if (!known(nwk)) return { error: `${dst_nwk} is not in this network's device table` };
        if (ctx) {
            const dev = ctx.ieeeOf(nwk);
            if (dev !== null && ieeeAt(payload, 0) !== dev) return { error: `the Bind_req SrcAddress ${ieeeAt(payload, 0)} is not the device ${dev} at ${dst_nwk}` };
            const coord = ctx.coordinatorIeee();
            if (coord === null) return { error: "the coordinator's IEEE is not known yet" };
            if (ieeeAt(payload, 12) !== coord) return { error: `the Bind_req DstAddress ${ieeeAt(payload, 12)} is not the coordinator ${coord}: this op binds to the coordinator only` };
        }
        return { request: { dst_nwk: nwk, cluster_id, name: def.name, payload } };
    }
    if (payload.readUInt16LE(0) !== nwk) return { error: `NWKAddrOfInterest 0x${payload.readUInt16LE(0).toString(16).padStart(4, "0")} is not dst_nwk ${dst_nwk}` };
    if (def.length === 3 && (payload[2]! < 1 || payload[2]! > 240)) return { error: "the Simple_Desc_req endpoint must be 1..240" };
    // F5 (§14): like leave, only a device this network's table holds.
    if (!known(nwk)) return { error: `${dst_nwk} is not in this network's device table` };
    return { request: { dst_nwk: nwk, cluster_id, name: def.name, payload } };
}
