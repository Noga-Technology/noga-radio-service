// EZSP frames (EmberZNet Serial Protocol, Silicon Labs UG100) as herdsman's ASH layer hands them
// to its EZSP layer: after ASH de-framing, the CRC check and de-randomisation (UG101). That is the
// "raw" of the ember adapter, one layer above the wire. ASH control frames (ACK, NAK, RST, RSTACK,
// ERROR) and ASH retransmissions are link layer and are not carried.
//
// Extended frame format (EZSP 8 and newer; herdsman 11.1.1 needs 13 or newer):
//   seq(1) frameControl low(1) frameControl high(1) frameId(2, LE) parameters...
//   frameControl low: bit 7 direction (0 command, 1 response or callback), bit 4 asynchronous callback.
//   frameControl high: bits 0-1 frame format version (1 = extended).
// Legacy format, used only for the first VERSION command and its answer: seq(1) frameControl(1) frameId(1).
//
// This module lifts addressing from fixed offsets (source, endpoints, cluster, LQI, RSSI) and the
// position of the application payload, as mt.ts does for Z-Stack. It never interprets a value.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const FrameID = (require("zigbee-herdsman/dist/adapter/ember/ezsp/enums.js") as { EzspFrameID: Record<string | number, string | number> }).EzspFrameID;

export const EZSP_VERSION = 0x0000;
export const INCOMING_MESSAGE_HANDLER = 0x0045;
export const MESSAGE_SENT_HANDLER = 0x003f;
export const SEND_UNICAST = 0x0034;

export interface EzspMeta {
    ezsp: {
        /** The EZSP protocol version herdsman negotiated for this run, or null before the VERSION exchange. */
        version: number | null;
        format: "extended" | "legacy";
        seq: number;
        frame_control: number;
        frame_id: number;
        /** herdsman's EzspFrameID name, null if unknown. */
        name: string | null;
        direction: "command" | "response";
        callback: boolean;
    };
    source: string | null;
    source_ieee: string | null;
    endpoint: number | null;
    dst_endpoint: number | null;
    cluster: number | null;
    cluster_kind: "zcl" | "zdo" | null;
    /** EmberZNet's last-hop LQI (incomingMessageHandler only). */
    lqi: number | null;
    /** EmberZNet's last-hop RSSI in dBm (incomingMessageHandler only). */
    rssi: number | null;
    /** Byte offset and length of the APS payload (ZCL or ZDP frame) inside the raw EZSP frame. */
    payload_at: { offset: number; length: number } | null;
}

const hex16 = (n: number): string => "0x" + n.toString(16).padStart(4, "0");

export function frameName(id: number): string | null {
    const n = FrameID[id];
    return typeof n === "string" ? n : null;
}

/** The EZSP frame's header, or null if it is too short to have one. */
export function ezspHeader(f: Buffer): { format: "extended" | "legacy"; seq: number; frame_control: number; frame_id: number; params: number } | null {
    if (f.length < 3) return null;
    if (f.length >= 5 && ((f[2] as number) & 0x03) === 0x01) {
        return { format: "extended", seq: f[0] as number, frame_control: f.readUInt16LE(1), frame_id: f.readUInt16LE(3), params: 5 };
    }
    return { format: "legacy", seq: f[0] as number, frame_control: f[1] as number, frame_id: f[2] as number, params: 3 };
}

/**
 * Describes one EZSP frame. `version` is the protocol version herdsman negotiated (its ezsp.version),
 * which fixes the layout of incomingMessageHandler and messageSentHandler (UG100: before 14 the
 * status is one byte and the message tag one byte; from 14 the status is four and the tag two).
 */
export function describeEzsp(f: Buffer, version: number | null): EzspMeta {
    const h = ezspHeader(f);
    const meta: EzspMeta = {
        ezsp: {
            version, format: h?.format ?? "legacy", seq: h?.seq ?? (f[0] ?? 0), frame_control: h?.frame_control ?? 0,
            frame_id: h?.frame_id ?? -1, name: h ? frameName(h.frame_id) : null,
            direction: h && ((h.frame_control & 0x80) !== 0) ? "response" : "command",
            callback: h ? (h.frame_control & 0x10) !== 0 : false,
        },
        source: null, source_ieee: null, endpoint: null, dst_endpoint: null,
        cluster: null, cluster_kind: null, lqi: null, rssi: null, payload_at: null,
    };
    if (!h || h.format !== "extended" || meta.ezsp.direction !== "response" || version === null) return meta;
    if (h.frame_id === INCOMING_MESSAGE_HANDLER) {
        const m = incomingAt(f, version);
        if (!m) return meta;
        meta.cluster = m.cluster;
        meta.cluster_kind = m.profile === 0x0000 ? "zdo" : "zcl";
        meta.source = hex16(m.sender);
        if (m.sender_ieee) meta.source_ieee = m.sender_ieee;
        meta.endpoint = m.src_endpoint;
        meta.dst_endpoint = m.dst_endpoint;
        meta.lqi = m.lqi;
        meta.rssi = m.rssi;
        meta.payload_at = { offset: m.payload_offset, length: m.payload_length };
    }
    return meta;
}

/** incomingMessageHandler's fields by offset (UG100; herdsman ezsp.js callbackDispatch, INCOMING_MESSAGE_HANDLER). */
export function incomingAt(f: Buffer, version: number): {
    profile: number; cluster: number; src_endpoint: number; dst_endpoint: number; sender: number; sender_ieee: string | null;
    lqi: number; rssi: number; payload_offset: number; payload_length: number;
} | null {
    // type(1) at 5, then the APS frame (11): profile(2) cluster(2) srcEp dstEp options(2) groupId(2) sequence.
    const aps = 6;
    if (version >= 0x0e) {
        // packetInfo: senderShortId(2) senderLongId(8) bindingIndex addressIndex lastHopLqi lastHopRssi lastHopTimestamp(4), then length, message.
        const p = aps + 11;
        const len = p + 18;
        if (f.length < len + 1) return null;
        const n = f[len] as number;
        if (f.length < len + 1 + n) return null;
        const long = Buffer.from(f.subarray(p + 2, p + 10)).reverse();
        return {
            profile: f.readUInt16LE(aps), cluster: f.readUInt16LE(aps + 2), src_endpoint: f[aps + 4] as number, dst_endpoint: f[aps + 5] as number,
            sender: f.readUInt16LE(p), sender_ieee: long.every((b) => b === 0) ? null : "0x" + long.toString("hex"),
            lqi: f[p + 12] as number, rssi: f.readInt8(p + 13), payload_offset: len + 1, payload_length: n,
        };
    }
    // Before 14: lastHopLqi lastHopRssi senderShortId(2) bindingIndex addressIndex, then length, message.
    const p = aps + 11;
    const len = p + 6;
    if (f.length < len + 1) return null;
    const n = f[len] as number;
    if (f.length < len + 1 + n) return null;
    return {
        profile: f.readUInt16LE(aps), cluster: f.readUInt16LE(aps + 2), src_endpoint: f[aps + 4] as number, dst_endpoint: f[aps + 5] as number,
        sender: f.readUInt16LE(p + 2), sender_ieee: null, lqi: f[p] as number, rssi: f.readInt8(p + 1), payload_offset: len + 1, payload_length: n,
    };
}

// Coordinator frames that carry keys, key material, tokens (EmberZNet's NVM3 tokens hold the network
// key, link keys and frame counters) or frame counters. Their bytes are withheld from the stream
// (length and sha256 kept), so no key ever leaves the hub; as for Z-Stack (mt.ts WITHHELD).
// Explicit allowlist of EZSP frame ids by herdsman's EzspFrameID name; a frame id carries the same
// name as command and as response, and both are withheld. A frame not listed here is never withheld.
// None of these was observed (no EFR32 coordinator in the lab yet): the list is from UG100 and
// from which of them herdsman's ember adapter and its backup use.
export const WITHHELD_EZSP: readonly { name: string; reason: string }[] = [
    { name: "GET_TOKEN", reason: "reads a token (may hold keys or frame counters)" },
    { name: "SET_TOKEN", reason: "writes a token (may hold keys or frame counters)" },
    { name: "GET_MFG_TOKEN", reason: "reads a manufacturing token (install code)" },
    { name: "SET_MFG_TOKEN", reason: "writes a manufacturing token (install code)" },
    { name: "GET_TOKEN_DATA", reason: "reads NVM3 token data (herdsman's token backup: keys, frame counters)" },
    { name: "SET_TOKEN_DATA", reason: "writes NVM3 token data (herdsman's token restore: keys, frame counters)" },
    { name: "GET_VALUE", reason: "can read the NWK and APS frame counters" },
    { name: "SET_VALUE", reason: "can write the NWK and APS frame counters" },
    { name: "GET_EXTENDED_VALUE", reason: "can read per-device frame counters" },
    { name: "SET_INITIAL_SECURITY_STATE", reason: "carries the network key and the preconfigured key" },
    { name: "EXPORT_KEY", reason: "answer carries a key (herdsman reads the network key with it)" },
    { name: "IMPORT_KEY", reason: "carries a key" },
    { name: "GET_NETWORK_KEY_INFO", reason: "answer carries the network key frame counter and sequence" },
    { name: "GET_APS_KEY_INFO", reason: "answer carries APS key frame counters" },
    { name: "IMPORT_LINK_KEY", reason: "carries a link key" },
    { name: "EXPORT_LINK_KEY_BY_INDEX", reason: "answer carries a link key and its frame counters" },
    { name: "EXPORT_LINK_KEY_BY_EUI", reason: "answer carries a link key and its frame counters" },
    { name: "IMPORT_TRANSIENT_KEY", reason: "carries a transient link key" },
    { name: "EXPORT_TRANSIENT_KEY_BY_INDEX", reason: "answer carries a transient link key" },
    { name: "EXPORT_TRANSIENT_KEY_BY_EUI", reason: "answer carries a transient link key" },
    { name: "BROADCAST_NEXT_NETWORK_KEY", reason: "carries the next network key" },
    { name: "UNICAST_NWK_KEY_UPDATE", reason: "carries a network key" },
    { name: "AES_MMO_HASH", reason: "derives a link key from an install code (carries both)" },
    { name: "ZIGBEE_KEY_ESTABLISHMENT_HANDLER", reason: "key establishment" },
    { name: "SET_INCOMING_TC_LINK_KEY_FRAME_COUNTER", reason: "carries a frame counter" },
    { name: "GET_NEIGHBOR_FRAME_COUNTER", reason: "answer carries a frame counter" },
    { name: "SET_NEIGHBOR_FRAME_COUNTER", reason: "carries a frame counter" },
    { name: "GET_PARENT_INCOMING_NWK_FRAME_COUNTER", reason: "answer carries a frame counter" },
    { name: "SET_PARENT_INCOMING_NWK_FRAME_COUNTER", reason: "carries a frame counter" },
    { name: "GP_PROXY_TABLE_GET_ENTRY", reason: "answer carries a Green Power device key" },
    { name: "GP_SINK_TABLE_GET_ENTRY", reason: "answer carries a Green Power device key" },
    { name: "GP_SINK_TABLE_SET_ENTRY", reason: "carries a Green Power device key" },
    { name: "GP_PROXY_TABLE_PROCESS_GP_PAIRING", reason: "carries a Green Power device key" },
    { name: "GP_SINK_TABLE_SET_SECURITY_FRAME_COUNTER", reason: "carries a Green Power frame counter" },
    { name: "ZLL_GET_TOKENS", reason: "answer carries ZLL tokens (security)" },
    { name: "ZLL_SET_DATA_TOKEN", reason: "writes a ZLL token" },
    { name: "ZLL_SET_INITIAL_SECURITY_STATE", reason: "carries ZLL key material" },
    { name: "GENERATE_CBKE_KEYS", reason: "key establishment" },
    { name: "GENERATE_CBKE_KEYS_HANDLER", reason: "key establishment (public key)" },
    { name: "GENERATE_CBKE_KEYS283K1", reason: "key establishment" },
    { name: "GENERATE_CBKE_KEYS_HANDLER283K1", reason: "key establishment (public key)" },
    { name: "CLEAR_TEMPORARY_DATA_MAYBE_STORE_LINK_KEY", reason: "key establishment" },
    { name: "CLEAR_TEMPORARY_DATA_MAYBE_STORE_LINK_KEY283K1", reason: "key establishment" },
    { name: "GET_CERTIFICATE", reason: "answer carries the CBKE certificate" },
    { name: "GET_CERTIFICATE283K1", reason: "answer carries the CBKE certificate" },
    { name: "SET_PREINSTALLED_CBKE_DATA", reason: "carries the CBKE private key" },
    { name: "SAVE_PREINSTALLED_CBKE_DATA283K1", reason: "carries the CBKE private key" },
];

const withheldIds = new Set(WITHHELD_EZSP.map((w) => FrameID[w.name]).filter((x): x is number => typeof x === "number"));

export function withholdsEzsp(meta: EzspMeta): boolean {
    return meta.ezsp.frame_id >= 0 && withheldIds.has(meta.ezsp.frame_id);
}

/** herdsman's EzspFrameID names, for the test that checks the allowlist against them. */
export function ezspNames(): Set<string> {
    return new Set(Object.keys(FrameID).filter((k) => !/^[0-9]+$/.test(k)));
}
