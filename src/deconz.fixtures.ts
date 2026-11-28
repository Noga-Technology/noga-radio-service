// Test inputs for the deconz adapter, not evidence of any device. No recorded deCONZ frame exists for
// this repo: the lab has no ConBee, zigbee-herdsman 11.1.1 ships no deCONZ test fixtures, and the
// protocol document gives layouts, not captures. These frames are ASSEMBLED field by field from the
// tables of "deCONZ Serial Protocol" v1.22 (dresden elektronik, 2024-09-11; section cited at each),
// with addresses and the ZCL frame taken from herdsman's ember fixture (ember.fixtures.ts: nwk 0xc9de,
// endpoint 1, cluster 6, ZCL 18040b0000) and the firmware version from the document's own example.

import { deconzCrc } from "./deconz.js";

/** commandId seq status frameLength(LE) payload, then the CRC of v1.22 4.1 (LE). */
export function deconzFrame(cmd: number, seq: number, status: number, payload: number[]): Buffer {
    const len = 5 + payload.length;
    const body = Buffer.from([cmd, seq, status, len & 0xff, len >> 8, ...payload]);
    const crc = deconzCrc(body);
    return Buffer.concat([body, Buffer.from([crc & 0xff, crc >> 8])]);
}
export const u16 = (n: number): number[] => [n & 0xff, n >> 8];

/** SLIP (RFC 1055) around one frame, END at both ends, as herdsman's driver writes it. */
export function slipped(f: Buffer): Buffer {
    const out = [0xc0];
    for (const b of f) out.push(...(b === 0xc0 ? [0xdb, 0xdc] : b === 0xdb ? [0xdb, 0xdd] : [b]));
    out.push(0xc0);
    return Buffer.from(out);
}

/** v1.22 7.4.3 APS_DATA_INDICATION, NWK source (mode 0x02), from 0xc9de/1 to 0x0000/1, profile 0x0104, cluster 6. */
const INDICATION_PAYLOAD = [
    0x22, // device state: NET_CONNECTED (0x02) | APSDE-DATA.request free slots (0x20)
    0x02, ...u16(0x0000), 0x01, // destination address mode NWK, 0x0000, endpoint 1
    0x02, ...u16(0xc9de), 0x01, // source address mode NWK, 0xc9de, endpoint 1
    ...u16(0x0104), ...u16(0x0006), ...u16(5), 0x18, 0x04, 0x0b, 0x00, 0x00, // profile, cluster, ASDU length, ASDU
    0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, // reserved ×2, LQI 3, reserved ×4, RSSI 0
];
export const INDICATION = deconzFrame(0x17, 0x05, 0x00, [...u16(INDICATION_PAYLOAD.length), ...INDICATION_PAYLOAD]);
/** v1.22 7.5.4 APS_DATA_CONFIRM for request id 7 to 0xc9de/1 from endpoint 1, confirm status 0x00 (payload length 12). */
export const CONFIRM_OK = deconzFrame(0x04, 0x06, 0x00, [...u16(12), 0x22, 0x07, 0x02, ...u16(0xc9de), 0x01, 0x01, 0x00, 0, 0, 0, 0]);
/** v1.22 5.1.2 VERSION response with the document's example version 0x26330500 (major 0x26, minor 0x33, platform 0x05). */
export const VERSION_RSP = (seq: number): Buffer => deconzFrame(0x0d, seq, 0x00, [0x00, 0x05, 0x33, 0x26]);
