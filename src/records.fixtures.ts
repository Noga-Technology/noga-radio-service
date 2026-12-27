// Test fixtures for the radio's closed records (SABBATH-RECORDS-CLOSED-1, os #654): a fake coordinator on herdsman's
// adapter boundary, the held reports the defining test feeds, and a network's files on disk.
//
// Every frame here is SYNTHESIZED with the MT and ZCL layouts of the lab's captured frames (AF_INCOMING_MSG as in
// docs/evidence/w1/session-1.jsonl, the IAS and Tuya layouts of core's sabbath-mode test): test inputs, not evidence of
// any real sensor. The fake replaces only herdsman's Adapter (the z-stack driver below the library): herdsman's own
// Controller, Database, Device and Endpoint models, its five-minute save timer and its daily backup timer run as on a
// hub, so every place the library stores `lastSeen` and a reported value is reached.

import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Zcl = require("zigbee-herdsman/dist/zspec/zcl") as { Header: { fromBuffer(b: Buffer): unknown } };

export const COORD = "0x00124b0000c0ffee";
export const PLUG = "0xa8d4275efe81f68c";
export const MOTION = "0x00124b0029aa0502";
export const DOOR = "0x00124b0029aa0503";
export const OCC = "0x00158d0001a2b3c4";
export const TUYA = "0xa4c138ffff00aa01";
export const LABEL = "0x00158d0002b3c4d5";
export const NWK: Record<string, number> = { [PLUG]: 0x2d9b, [MOTION]: 0x6a02, [DOOR]: 0x6a03, [OCC]: 0x7b01, [TUYA]: 0x30a0, [LABEL]: 0x5b01 };
/** The address OCC rejoins with in the membership and crash cases. */
export const OCC_MOVED = 0x7b99;

export const NETWORK = { panID: 0x1a2b, extendedPanID: [1, 2, 3, 4, 5, 6, 7, 8], networkKey: [9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 1, 2, 3, 4, 5, 6], channel: 15 };
export const FRAME_COUNTER_START = 120_000;

const ep = (epId: number, devId: number, inClusterList: number[], extra: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ profId: 260, epId, devId, inClusterList, outClusterList: [], clusters: {}, binds: [], configuredReportings: [], meta: {}, ...extra });
const dev = (id: number, type: string, ieee: string, nwk: number, model: string, eps: Record<string, unknown>[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    id, type, ieeeAddr: ieee, nwkAddr: nwk, manufId: 4417, manufName: "_TZ3000_test", powerSource: type === "Router" ? "Mains (single phase)" : "Battery",
    modelId: model, epList: eps.map((e) => e.epId), endpoints: Object.fromEntries(eps.map((e) => [String(e.epId), e])),
    appVersion: 1, stackVersion: 0, hwVersion: 1, dateCode: "20260101", swBuildId: "1.0", zclVersion: 3,
    interviewCompleted: true, interviewState: "SUCCESSFUL", meta: {}, ...extra,
});

/**
 * A database as herdsman 11.1.1 writes it, in the OLD form (before os #654): lastSeen on every device, cached values
 * on the endpoints, meta. The service's first start brings it to the closed form.
 */
export function oldDatabase(): string {
    const rows = [
        dev(1, "Coordinator", COORD, 0, "", [ep(1, 5, [0, 6]), ep(242, 0x61, [])], { manufId: 0, modelId: undefined, lastSeen: 1763800000000 }),
        dev(2, "Router", PLUG, NWK[PLUG]!, "TS011F", [ep(1, 0x51, [0, 6], { binds: [{ cluster: 6, type: "endpoint", deviceIeeeAddress: COORD, endpointID: 1 }], configuredReportings: [{ cluster: 6, attrId: 0, minRepIntval: 0, maxRepIntval: 3600, repChange: 0, manufacturerCode: undefined }], clusters: { genOnOff: { attributes: { onOff: 1 } } } })], { lastSeen: 1763800001000 }),
        dev(3, "EndDevice", MOTION, NWK[MOTION]!, "TS0202", [ep(1, 0x402, [0, 1, 0x500], { clusters: { ssIasZone: { attributes: { zoneStatus: 1, zoneType: 13 } } } })], { lastSeen: 1763800002000, meta: { configured: 1 } }),
        dev(4, "EndDevice", DOOR, NWK[DOOR]!, "TS0203", [ep(1, 0x402, [0, 1, 0x500], { clusters: { ssIasZone: { attributes: { zoneStatus: 0, zoneType: 21 } } } })], { lastSeen: 1763800003000, checkinInterval: 3600 }),
        dev(5, "EndDevice", OCC, NWK[OCC]!, "RTCGQ11LM", [ep(1, 0x107, [0, 0x406], { clusters: { msOccupancySensing: { attributes: { occupancy: 0 } } } })], { lastSeen: 1763800004000 }),
        dev(6, "EndDevice", TUYA, NWK[TUYA]!, "TS0601", [ep(1, 0x51, [0, 0xef00])], { lastSeen: 1763800005000 }),
        dev(7, "EndDevice", LABEL, NWK[LABEL]!, "BI-1", [ep(1, 0x0, [0, 0x000f])], { lastSeen: 1763800006000 }),
        { id: 8, type: "Group", groupID: 7, members: [{ deviceIeeeAddr: PLUG, endpointID: 1 }], meta: { friendlyName: "x" } },
    ];
    return rows.map((r) => JSON.stringify(r)).join("\n");
}

const hex = (b: number[]): string => Buffer.from(b).toString("hex");
const le16 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
const ieeeLe = (ieee: string): number[] => [...Buffer.from(ieee.slice(2), "hex")].reverse();

/** One MT frame (SOF, length, cmd0, cmd1, data, FCS), as Z-Stack sends it. */
export function mt(cmd0: number, cmd1: number, data: number[]): Buffer {
    const body = [data.length, cmd0, cmd1, ...data];
    return Buffer.from([0xfe, ...body, body.reduce((x, b) => x ^ b, 0)]);
}

/** What the fake feeds for one fixture: the bytes on the transport (the tap sees them) and what the adapter raises. */
export type Feed =
    | { kind: "zcl"; bytes: Buffer; payload: Record<string, unknown> }
    | { kind: "zdo"; bytes: Buffer; cluster: number; response: [number, Record<string, unknown>] }
    | { kind: "library_error"; text: string }
    | { kind: "truth"; nwk: number; ieee: string };

let tsn = 0;
/** AF_INCOMING_MSG (0x44 0x81) with a ZCL frame, and herdsman's ZclPayload for it. */
export function zcl(ieee: string, endpoint: number, cluster: number, frame: number[], nwk = NWK[ieee]!): Feed {
    const data = [0x00, 0x00, ...le16(cluster), ...le16(nwk), endpoint, 0x01, 0x00, 0x50, 0x00, 0x01, 0x02, 0x03, 0x04, 0x00, frame.length, ...frame, ...le16(nwk), 0x1d];
    const buf = Buffer.from(frame);
    let header: unknown;
    try { header = Zcl.Header.fromBuffer(buf); } catch { header = undefined; }
    return {
        kind: "zcl", bytes: mt(0x44, 0x81, data),
        payload: { clusterID: cluster, address: nwk, header, data: buf, endpoint, linkquality: 80, groupID: 0, wasBroadcast: false, destinationEndpoint: 1 },
    };
}
const next = (): number => (tsn = (tsn + 1) % 200) + 20;

/** The held reports of the defining test (SABBATH-PILOT-SCOPE-1 piece 5, "the test that defines it"). */
export const HELD: Record<string, () => Feed[]> = {
    /** IAS Zone status change notification (motion). */
    ias_status: () => [zcl(MOTION, 1, 0x0500, [0x19, next(), 0x00, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00])],
    /** Occupancy Sensing 0x0406 occupancy (map8) reported. */
    occupancy: () => [zcl(OCC, 1, 0x0406, [0x18, next(), 0x0a, 0x00, 0x00, 0x18, 0x01])],
    /** A contact's attribute report: IAS Zone zoneStatus (map16) of a contact switch. */
    contact: () => [zcl(DOOR, 1, 0x0500, [0x18, next(), 0x0a, 0x02, 0x00, 0x19, 0x01, 0x00])],
    /** A Tuya presence DP (0xEF00 dataReport, DP 1, enum 1). */
    tuya_presence: () => [zcl(TUYA, 1, 0xef00, [0x09, next(), 0x02, 0x00, 0x07, 0x01, 0x04, 0x00, 0x01, 0x01])],
    /** A short value: genBinaryInput description (charStr) "motion_1". */
    short_value: () => [zcl(LABEL, 1, 0x000f, [0x18, next(), 0x0a, 0x1c, 0x00, 0x42, 0x08, ...Buffer.from("motion_1")])],
    /** A library error carrying a payload (the driver's own error on a frame it could not parse). */
    library_error: () => [{ kind: "library_error", text: `Failed to parse frame fe1d4481 ${MOTION} motion_1` }],
    /** A malformed frame: a ZCL frame cut after its frame control byte. */
    malformed: () => [zcl(OCC, 1, 0x0406, [0x18])],
};

/** The membership cases: OCC rejoins with a new address and reports from it; then reports on an endpoint the database does not know. */
export const MEMBERSHIP: Record<string, () => Feed[]> = {
    moved: () => [
        { kind: "truth", nwk: OCC_MOVED, ieee: OCC },
        { kind: "zdo", bytes: mt(0x45, 0xc1, [...le16(OCC_MOVED), ...le16(OCC_MOVED), ...ieeeLe(OCC), 0x80]), cluster: 0x0013, response: [0, { eui64: OCC, nwkAddress: OCC_MOVED, capabilities: { deviceType: 0, powerSource: 0, rxOnWhenIdle: 0, securityCapability: 0, allocateAddress: 1 } }] },
        zcl(OCC, 1, 0x0406, [0x18, next(), 0x0a, 0x00, 0x00, 0x18, 0x01], OCC_MOVED),
    ],
    new_endpoint: () => [zcl(MOTION, 2, 0x0406, [0x18, next(), 0x0a, 0x00, 0x00, 0x18, 0x01])],
    /** After a crash: OCC reports from its new address, which the database on disk does not know (truth: the fake answers the IEEE request). */
    from_moved: () => [{ kind: "truth", nwk: OCC_MOVED, ieee: OCC }, zcl(OCC, 1, 0x0406, [0x18, next(), 0x0a, 0x00, 0x00, 0x18, 0x00], OCC_MOVED)],
};

/** herdsman's AdapterTransport, as the taps see it: "data" events of read bytes, write() of written ones. */
class FakeTransport extends EventEmitter {
    readonly written: Buffer[] = [];
    write(data: Buffer): boolean { this.written.push(data); return true; }
}

/**
 * The coordinator, at herdsman's Adapter boundary. Every frame it sends (a default response to a report, a ZDO
 * request) advances its network frame counter by one, as a real coordinator's does: the one field of
 * coordinator_backup.json the invariant names as outside it.
 */
export class FakeAdapter extends EventEmitter {
    readonly transport = new FakeTransport();
    readonly hasZdoMessageOverhead = false;
    readonly manufacturerID = 0;
    frameCounter: number;
    /** The network's truth: which device answers an IEEE address request at an address. */
    readonly truth = new Map<number, string>(Object.entries(NWK).map(([ieee, nwk]) => [nwk, ieee]));

    constructor(
        frameCounter = FRAME_COUNTER_START,
        readonly coordinator = COORD,
        private readonly startError?: "EBUSY" | "ENOENT",
    ) { super(); this.frameCounter = frameCounter; }

    async start(): Promise<"resumed"> {
        if (this.startError) {
            throw Object.assign(new Error(`${this.startError}: opening synthetic coordinator port`), { code: this.startError });
        }
        return "resumed";
    }
    async stop(): Promise<void> { this.transport.emit("close"); }
    async getCoordinatorIEEE(): Promise<string> { return this.coordinator; }
    async getCoordinatorVersion(): Promise<Record<string, unknown>> { return { type: "zStack3x0", meta: { transportrev: 2, product: 1, majorrel: 2, minorrel: 7, maintrel: 1, revision: 20240710 } }; }
    async getNetworkParameters(): Promise<Record<string, unknown>> { return { panID: NETWORK.panID, extendedPanID: `0x${hex([...NETWORK.extendedPanID].reverse())}`, channel: NETWORK.channel, nwkUpdateID: 0 }; }
    async supportsBackup(): Promise<boolean> { return true; }
    async backup(ieees: string[]): Promise<Record<string, unknown>> {
        return {
            networkOptions: { panId: NETWORK.panID, extendedPanId: Buffer.from(NETWORK.extendedPanID), channelList: [NETWORK.channel], networkKey: Buffer.from(NETWORK.networkKey), networkKeyDistribute: false },
            logicalChannel: NETWORK.channel,
            networkKeyInfo: { sequenceNumber: 0, frameCounter: this.frameCounter },
            securityLevel: 5,
            networkUpdateId: 0,
            coordinatorIeeeAddress: Buffer.from(this.coordinator.slice(2), "hex"),
            devices: ieees.filter((i) => i !== this.coordinator).sort().map((i) => ({ networkAddress: NWK[i] ?? null, ieeeAddress: Buffer.from(i.slice(2), "hex"), isDirectChild: false })),
            znp: { version: 1, trustCenterLinkKeySeed: Buffer.alloc(16, 0x5a) },
        };
    }
    async permitJoin(): Promise<void> { this.frameCounter += 1; }
    async sendZclFrameToEndpoint(): Promise<undefined> { this.frameCounter += 1; return undefined; }
    async sendZclFrameToAll(): Promise<void> { this.frameCounter += 1; }
    async sendZclFrameToGroup(): Promise<void> { this.frameCounter += 1; }
    async sendZdo(_ieee: string, nwk: number, cluster: number): Promise<unknown> {
        this.frameCounter += 1;
        const ieee = this.truth.get(nwk);
        if (cluster === 0x0001 && ieee) return [0, { eui64: ieee, nwkAddress: nwk, startIndex: 0, assocDevList: [] }];
        // Mgmt_Leave_req to a device of the network: its Mgmt_Leave_rsp, SUCCESS (os #687's leave case).
        if (cluster === 0x0034 && ieee) return [0, undefined];
        throw new Error("no response");
    }
    async addInstallCode(): Promise<void> { /* not used */ }
    async reset(): Promise<void> { /* not used */ }
}

/** Feeds one fixture: the bytes to the tap first (as the real transport does), then what herdsman's driver raises. */
export function feed(a: FakeAdapter, f: Feed, logError: (text: string, ns: string) => void): void {
    if (f.kind === "truth") { a.truth.set(f.nwk, f.ieee); return; }
    if (f.kind === "library_error") { logError(f.text, "zh:zstack:znp"); return; }
    a.transport.emit("data", f.bytes);
    if (f.kind === "zcl") a.emit("zclPayload", f.payload);
    else a.emit("zdoResponse", f.cluster, f.response);
}
