// deCONZ serial protocol frames (dresden elektronik, "deCONZ Serial Protocol" v1.22, 2024-09-11)
// as they travel inside SLIP (RFC 1055). The frame after SLIP decoding is the "raw" of the deconz
// adapter, one layer above the wire: SLIP's END and escape bytes are not carried.
//
//   frame: commandId(1) seq(1) status(1) frameLength(2, LE) [payloadLength(2, LE) payload...] crc(2, LE)
//   frameLength counts every byte before the CRC; crc = two's complement of the byte sum (v1.22 4.1).
//
// This module cuts the stream into frames and lifts addressing from fixed offsets of
// APS_DATA_INDICATION (v1.22 7.4.3). It never interprets a value.

const END = 0xc0;
const ESC = 0xdb;
const ESC_END = 0xdc;
const ESC_ESC = 0xdd;

export const COMMANDS: Readonly<Record<number, string>> = {
    0x04: "APS_DATA_CONFIRM", 0x07: "DEVICE_STATE", 0x08: "CHANGE_NETWORK_STATE", 0x0a: "READ_PARAMETER",
    0x0b: "WRITE_PARAMETER", 0x0d: "VERSION", 0x0e: "DEVICE_STATE_CHANGED", 0x12: "APS_DATA_REQUEST",
    0x17: "APS_DATA_INDICATION", 0x1c: "MAC_POLL_INDICATION", 0x1f: "MAC_BEACON_INDICATION", 0x21: "UPDATE_BOOTLOADER",
    // Not in v1.22's table; names from herdsman's deconz/driver/constants.js FirmwareCommand.
    0x11: "FEATURE", 0x19: "ZGP_DATA_INDICATION", 0x1e: "REBOOT", 0x22: "DEBUG_LOG",
};

/** Splits a byte stream into SLIP frames, decoded. Empty frames (back-to-back END) are skipped. */
export class SlipSplitter {
    private cur: number[] = [];
    private esc = false;

    push(chunk: Buffer): Buffer[] {
        const out: Buffer[] = [];
        for (const b of chunk) {
            if (this.esc) {
                this.esc = false;
                // RFC 1055: ESC followed by anything else is a protocol violation; the byte is kept as it is.
                this.cur.push(b === ESC_END ? END : b === ESC_ESC ? ESC : b);
            } else if (b === ESC) {
                this.esc = true;
            } else if (b === END) {
                if (this.cur.length > 0) out.push(Buffer.from(this.cur));
                this.cur = [];
            } else {
                this.cur.push(b);
            }
        }
        return out;
    }
}

/** v1.22 4.1: two's complement of the 16-bit sum of every byte before the CRC. */
export function deconzCrc(body: Buffer): number {
    let sum = 0;
    for (const b of body) sum = (sum + b) & 0xffff;
    return (~sum + 1) & 0xffff;
}

export interface DeconzMeta {
    deconz: {
        command_id: number;
        name: string | null;
        seq: number;
        status: number;
        frame_length: number | null;
        /** frameLength + 2 equals the frame's length and the CRC matches. */
        crc_ok: boolean;
    };
    source: string | null;
    source_ieee: string | null;
    endpoint: number | null;
    dst_endpoint: number | null;
    cluster: number | null;
    cluster_kind: "zcl" | "zdo" | null;
    lqi: number | null;
    rssi: number | null;
    payload_at: { offset: number; length: number } | null;
}

const hex16 = (n: number): string => "0x" + n.toString(16).padStart(4, "0");

export function crcOk(f: Buffer): boolean {
    if (f.length < 7) return false;
    const len = f.readUInt16LE(3);
    if (len + 2 !== f.length) return false;
    return deconzCrc(f.subarray(0, len)) === f.readUInt16LE(len);
}

/**
 * APS_DATA_INDICATION's fields by offset (v1.22 7.4.3), or null if the frame is not one or is short.
 * After the ASDU: two reserved bytes, LQI, four reserved bytes, RSSI (signed, dBm).
 */
export function indicationAt(f: Buffer): {
    src_nwk: number | null; src_ieee: string | null; src_endpoint: number; dst_endpoint: number; profile: number; cluster: number;
    lqi: number | null; rssi: number | null; asdu_offset: number; asdu_length: number;
} | null {
    if (f.length < 9 || f[0] !== 0x17 || f[2] !== 0x00) return null;
    const end = f.readUInt16LE(3);
    if (end > f.length) return null;
    let i = 8; // after commandId seq status frameLength(2) payloadLength(2) deviceState
    const dstMode = f[i++] as number;
    if (dstMode === 0x01 || dstMode === 0x02) i += 2;
    else if (dstMode === 0x03) i += 8;
    else return null;
    const dst_endpoint = f[i++] as number;
    const srcMode = f[i++] as number;
    let src_nwk: number | null = null;
    let src_ieee: string | null = null;
    if (srcMode === 0x02 || srcMode === 0x04) {
        if (i + 2 > end) return null;
        src_nwk = f.readUInt16LE(i);
        i += 2;
    }
    if (srcMode === 0x03 || srcMode === 0x04) {
        if (i + 8 > end) return null;
        src_ieee = "0x" + Buffer.from(f.subarray(i, i + 8)).reverse().toString("hex");
        i += 8;
    }
    if (srcMode < 0x02 || srcMode > 0x04) return null;
    if (i + 7 > end) return null;
    const src_endpoint = f[i] as number;
    const profile = f.readUInt16LE(i + 1);
    const cluster = f.readUInt16LE(i + 3);
    const asdu_length = f.readUInt16LE(i + 5);
    const asdu_offset = i + 7;
    if (asdu_offset + asdu_length > end) return null;
    const after = asdu_offset + asdu_length;
    const lqi = after + 2 < end ? (f[after + 2] as number) : null;
    const rssi = after + 7 < end ? f.readInt8(after + 7) : null;
    return { src_nwk, src_ieee, src_endpoint, dst_endpoint, profile, cluster, lqi, rssi, asdu_offset, asdu_length };
}

export function describeDeconz(f: Buffer): DeconzMeta {
    const meta: DeconzMeta = {
        deconz: {
            command_id: f[0] ?? -1, name: COMMANDS[f[0] ?? -1] ?? null, seq: f[1] ?? 0, status: f[2] ?? 0,
            frame_length: f.length >= 5 ? f.readUInt16LE(3) : null, crc_ok: crcOk(f),
        },
        source: null, source_ieee: null, endpoint: null, dst_endpoint: null,
        cluster: null, cluster_kind: null, lqi: null, rssi: null, payload_at: null,
    };
    if (!meta.deconz.crc_ok) return meta;
    const ind = indicationAt(f);
    if (ind) {
        meta.source = ind.src_nwk === null ? null : hex16(ind.src_nwk);
        meta.source_ieee = ind.src_ieee;
        meta.endpoint = ind.src_endpoint;
        meta.dst_endpoint = ind.dst_endpoint;
        meta.cluster = ind.cluster;
        meta.cluster_kind = ind.profile === 0x0000 ? "zdo" : "zcl";
        meta.lqi = ind.lqi;
        meta.rssi = ind.rssi;
        meta.payload_at = { offset: ind.asdu_offset, length: ind.asdu_length };
    }
    return meta;
}

// READ_PARAMETER and WRITE_PARAMETER frames (requests and responses) for the parameters that are
// secrets: their bytes are withheld from the stream (length and sha256 kept), so no key ever leaves
// the hub, as for Z-Stack (mt.ts) and ember (ezsp.ts). The parameter id is the byte after
// payloadLength (offset 7) in both directions (v1.22 6.1, 6.2; herdsman driver.js
// sendReadParameterRequest / sendWriteParameterRequest). Names from herdsman's ParamId.
// Not observed (no ConBee in the lab yet). A parameter not listed is never withheld.
export const WITHHELD_PARAMS: readonly { id: number; name: string; reason: string }[] = [
    { id: 0x18, name: "STK_NETWORK_KEY", reason: "the network key" },
    { id: 0x19, name: "STK_LINK_KEY", reason: "a device's link key (install codes are written this way, v1.22 6.2.3)" },
    { id: 0x27, name: "STK_FRAME_COUNTER", reason: "the outgoing NWK frame counter" },
];

const withheldParams = new Set(WITHHELD_PARAMS.map((p) => p.id));

export function withholdsDeconz(f: Buffer): boolean {
    return (f[0] === 0x0a || f[0] === 0x0b) && f.length > 7 && withheldParams.has(f[7] as number);
}
