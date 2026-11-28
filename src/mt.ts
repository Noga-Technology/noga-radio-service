// Z-Stack MT (UNPI) framing as it arrives on the serial port.
// Frame: SOF(0xFE) | LEN | CMD0 | CMD1 | DATA[LEN] | FCS
// CMD0 = type (bits 7..5) | subsystem (bits 4..0).
//
// This module only cuts the byte stream into frames and lifts addressing
// metadata (source, endpoint, cluster, LQI) from fixed offsets. It never
// interprets attribute values.

import { createRequire } from "node:module";

const SOF = 0xfe;

export const MT_TYPE: Record<number, string> = { 0: "POLL", 1: "SREQ", 2: "AREQ", 3: "SRSP" };
export const MT_SUBSYSTEM: Record<number, string> = {
    0: "RES0", 1: "SYS", 2: "MAC", 3: "NWK", 4: "AF", 5: "ZDO", 6: "SAPI", 7: "UTIL",
    8: "DEBUG", 9: "APP", 15: "APP_CNF", 21: "GREENPOWER",
};

const AF = 4;
const ZDO = 5;
const AREQ = 2;

/** Splits a serial byte stream into complete MT frames. Bytes before an SOF are reported, not dropped silently. */
export class MtSplitter {
    private buf: Buffer = Buffer.alloc(0);

    push(chunk: Buffer): { frames: Buffer[]; junk: Buffer[] } {
        this.buf = Buffer.concat([this.buf, chunk]);
        const frames: Buffer[] = [];
        const junk: Buffer[] = [];
        for (;;) {
            const sof = this.buf.indexOf(SOF);
            if (sof < 0) {
                if (this.buf.length > 0) junk.push(this.buf);
                this.buf = Buffer.alloc(0);
                break;
            }
            if (sof > 0) {
                junk.push(this.buf.subarray(0, sof));
                this.buf = this.buf.subarray(sof);
            }
            if (this.buf.length < 5) break;
            const total = 5 + (this.buf[1] as number);
            if (this.buf.length < total) break;
            frames.push(Buffer.from(this.buf.subarray(0, total)));
            this.buf = this.buf.subarray(total);
        }
        return { frames, junk };
    }
}

export function fcsOk(frame: Buffer): boolean {
    let x = 0;
    for (let i = 1; i < frame.length - 1; i++) x ^= frame[i] as number;
    return x === frame[frame.length - 1];
}

// Command names and ZDO cluster ids come from herdsman's MT definition table (names only, no parsing).
interface MtCmdDef { name: string; ID: number; type: number; zdoClusterId?: number; request?: { name: string }[] }
const require = createRequire(import.meta.url);
const definition = require("zigbee-herdsman/dist/adapter/z-stack/znp/definition.js").default as Record<number, MtCmdDef[]>;

function lookup(type: number, subsystem: number, cmd: number): MtCmdDef | undefined {
    const list = definition[subsystem];
    if (!list) return undefined;
    // SRSP shares the id and name of its SREQ.
    const want = type === 3 ? 1 : type;
    return list.find((c) => c.ID === cmd && c.type === want);
}

export interface MtMeta {
    mt: { type: string; subsystem: string; cmd_id: number; name: string | null; fcs_ok: boolean };
    /** Network (short) address of the sender, "0x1234"; null when the frame has no remote sender. */
    source: string | null;
    /** IEEE address of the sender when the frame carries it in place of a short address. */
    source_ieee: string | null;
    endpoint: number | null;
    dst_endpoint: number | null;
    /** ZCL cluster id for AF frames, ZDO cluster id for ZDO frames. */
    cluster: number | null;
    cluster_kind: "zcl" | "zdo" | null;
    lqi: number | null;
    /** Z-Stack does not report RSSI in its MT callbacks; null means not observed. */
    rssi: null;
    /** Byte offset and length of the application payload (ZCL frame) inside the raw frame. */
    payload_at: { offset: number; length: number } | null;
}

const hex16 = (n: number): string => "0x" + n.toString(16).padStart(4, "0");

export function describe(frame: Buffer): MtMeta {
    const cmd0 = frame[2] as number;
    const cmd1 = frame[3] as number;
    const type = cmd0 >> 5;
    const subsystem = cmd0 & 0x1f;
    const data = frame.subarray(4, frame.length - 1);
    const def = lookup(type, subsystem, cmd1);
    const meta: MtMeta = {
        mt: {
            type: MT_TYPE[type] ?? String(type),
            subsystem: MT_SUBSYSTEM[subsystem] ?? String(subsystem),
            cmd_id: cmd1,
            name: def?.name ?? null,
            fcs_ok: fcsOk(frame),
        },
        source: null, source_ieee: null, endpoint: null, dst_endpoint: null,
        cluster: null, cluster_kind: null, lqi: null, rssi: null, payload_at: null,
    };
    if (type !== AREQ) return meta;

    if (subsystem === AF && cmd1 === 0x81 && data.length >= 17) {
        // incomingMsg: groupid u16, clusterid u16, srcaddr u16, srcep, dstep, wasbroadcast, lqi, securityuse, timestamp u32, tsn, len, data
        meta.cluster = data.readUInt16LE(2);
        meta.cluster_kind = "zcl";
        meta.source = hex16(data.readUInt16LE(4));
        meta.endpoint = data[6] as number;
        meta.dst_endpoint = data[7] as number;
        meta.lqi = data[9] as number;
        meta.payload_at = { offset: 4 + 17, length: data[16] as number };
    } else if (subsystem === AF && cmd1 === 0x82 && data.length >= 27) {
        // incomingMsgExt: groupid u16, clusterid u16, srcaddrmode, srcaddr[8], srcep, srcpanid u16, dstep, wasbroadcast, lqi, securityuse, timestamp u32, tsn, len u16, data
        meta.cluster = data.readUInt16LE(2);
        meta.cluster_kind = "zcl";
        const mode = data[4] as number;
        const addr = data.subarray(5, 13);
        if (mode === 3) meta.source_ieee = "0x" + Buffer.from(addr).reverse().toString("hex");
        else meta.source = hex16(addr.readUInt16LE(0));
        meta.endpoint = data[13] as number;
        meta.dst_endpoint = data[16] as number;
        meta.lqi = data[18] as number;
        const len = data.readUInt16LE(25);
        // Large payloads are not inline (retrieved later by the adapter); record only what is in this frame.
        meta.payload_at = { offset: 4 + 27, length: Math.min(len, data.length - 27) };
    } else if (subsystem === ZDO && data.length >= 2) {
        const first = def?.request?.[0]?.name;
        if (def?.zdoClusterId !== undefined || first === "srcaddr" || first === "nwkaddr") {
            meta.source = hex16(data.readUInt16LE(0));
        }
        if (def?.zdoClusterId !== undefined) {
            meta.cluster = def.zdoClusterId;
            meta.cluster_kind = "zdo";
        }
    }
    return meta;
}

// Coordinator NV and key-configuration traffic carries the network key, link keys and
// frame counters. These frames are adapter configuration, not device frames; their bytes
// are withheld from the stream (length and sha256 kept) so no key ever leaves the hub.
//
// Explicit allowlist of MT commands (subsystem + name from herdsman's definition table;
// an SRSP carries the name of its SREQ). A command not listed here is never withheld.
// "seen" = withheld in docs/evidence/w1/session-1.jsonl; the rest were not exercised.
export const WITHHELD: readonly { subsystem: string; name: string; reason: string }[] = [
    // SYS: NV items hold the network key, TC link keys, frame counters and the NIB.
    { subsystem: "SYS", name: "osalNvItemInit", reason: "creates an NV item with its initial value" },
    { subsystem: "SYS", name: "osalNvRead", reason: "reads an NV item value" },
    { subsystem: "SYS", name: "osalNvWrite", reason: "writes an NV item value" },
    { subsystem: "SYS", name: "osalNvDelete", reason: "seen; NV item management, keyed by item id" },
    { subsystem: "SYS", name: "osalNvLength", reason: "seen; NV item management, keyed by item id" },
    { subsystem: "SYS", name: "osalNvReadExt", reason: "seen; reads an NV item value (network key observed in week 1)" },
    { subsystem: "SYS", name: "osalNvWriteExt", reason: "seen; writes an NV item value (network key observed in week 1)" },
    { subsystem: "SYS", name: "nvCreate", reason: "creates an extended NV item" },
    { subsystem: "SYS", name: "nvDelete", reason: "deletes an extended NV item" },
    { subsystem: "SYS", name: "nvLength", reason: "seen; extended NV item management, keyed by item id" },
    { subsystem: "SYS", name: "nvRead", reason: "seen; reads an extended NV item value (key and frame-counter tables)" },
    { subsystem: "SYS", name: "nvWrite", reason: "writes an extended NV item value" },
    { subsystem: "SYS", name: "nvUpdate", reason: "writes an extended NV item value" },
    { subsystem: "SYS", name: "nvCompact", reason: "NV management" },
    { subsystem: "SYS", name: "zdiagsRestoreStatsNv", reason: "NV access (diagnostic counters)" },
    { subsystem: "SYS", name: "zdiagsSaveStatsToNv", reason: "NV access (diagnostic counters)" },
    { subsystem: "SYS", name: "ramRead", reason: "can return arbitrary coordinator RAM, which may hold keys; herdsman does not send them today" },
    { subsystem: "SYS", name: "ramWrite", reason: "can return arbitrary coordinator RAM, which may hold keys; herdsman does not send them today" },
    // MAC security PIB.
    { subsystem: "MAC", name: "securityGetReq", reason: "reads MAC security PIB (keys, frame counters)" },
    { subsystem: "MAC", name: "securitySetReq", reason: "writes MAC security PIB (keys, frame counters)" },
    // ZDO key and security-table management.
    { subsystem: "ZDO", name: "setLinkKey", reason: "carries a link key" },
    { subsystem: "ZDO", name: "removeLinkKey", reason: "link-key table management" },
    { subsystem: "ZDO", name: "getLinkKey", reason: "response carries a link key" },
    { subsystem: "ZDO", name: "secAddLinkKey", reason: "carries a link key" },
    { subsystem: "ZDO", name: "secEntryLookupExt", reason: "security table lookup (key NV id, frame counters)" },
    { subsystem: "ZDO", name: "secDeviceRemove", reason: "security table management" },
    { subsystem: "ZDO", name: "extUpdateNwkKey", reason: "carries the network key" },
    { subsystem: "ZDO", name: "extSwitchNwkKey", reason: "network key switch (key sequence number)" },
    { subsystem: "ZDO", name: "extSecApsRemoveReq", reason: "security table management" },
    // SAPI configuration items include the preconfigured network key.
    { subsystem: "SAPI", name: "readConfiguration", reason: "reads a configuration item (incl. preconfigured key)" },
    { subsystem: "SAPI", name: "writeConfiguration", reason: "writes a configuration item (incl. preconfigured key)" },
    // UTIL key and security accessors.
    { subsystem: "UTIL", name: "getNvInfo", reason: "response carries the preconfigured key" },
    { subsystem: "UTIL", name: "setSeclevel", reason: "sets the security level" },
    { subsystem: "UTIL", name: "setPrecfgkey", reason: "carries the preconfigured key" },
    { subsystem: "UTIL", name: "apsmeLinkKeyDataGet", reason: "response carries a link key and its frame counters" },
    { subsystem: "UTIL", name: "apsmeLinkKeyNvIdGet", reason: "link-key NV id" },
    { subsystem: "UTIL", name: "apsmeRequestKeyCmd", reason: "requests a key from the trust centre" },
    { subsystem: "UTIL", name: "zclKeyEstInitEst", reason: "key establishment" },
    { subsystem: "UTIL", name: "zclKeyEstSign", reason: "response carries key material" },
    { subsystem: "UTIL", name: "zclKeyEstablishInd", reason: "key establishment" },
    // APP_CNF commissioning secrets.
    { subsystem: "APP_CNF", name: "bdbAddInstallCode", reason: "carries an install code (derives a link key)" },
    { subsystem: "APP_CNF", name: "bdbSetTcRequireKeyExchange", reason: "trust-centre key exchange policy" },
    { subsystem: "APP_CNF", name: "setNwkFrameCounter", reason: "carries the network frame counter" },
    // Green Power security.
    { subsystem: "GREENPOWER", name: "secReq", reason: "carries a GPD security frame counter" },
];

const withheld = new Set(WITHHELD.map((w) => `${w.subsystem} ${w.name}`));

export function withholdsRaw(meta: MtMeta): boolean {
    return meta.mt.name !== null && withheld.has(`${meta.mt.subsystem} ${meta.mt.name}`);
}

/** Herdsman's MT command names per subsystem name, for tests that check the allowlist against the table. */
export function definedNames(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const [sub, list] of Object.entries(definition)) {
        const key = MT_SUBSYSTEM[Number(sub)] ?? sub;
        out.set(key, new Set(list.map((c) => c.name)));
    }
    return out;
}
