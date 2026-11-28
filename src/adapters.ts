// The coordinator families the radio service drives (PLAN.md §23). One per instance, chosen by
// NOGA_RADIO_ADAPTER in the instance's env file: zstack (TI Z-Stack, the default, unchanged),
// ember (Silicon Labs EmberZNet, EZSP 13 or newer) or deconz (dresden elektronik ConBee/RaspBee).
// This module holds only what differs per adapter at the edge of the service; it decides nothing.

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const ADAPTERS = ["zstack", "ember", "deconz"] as const;
export type AdapterKind = (typeof ADAPTERS)[number];

/** NOGA_RADIO_ADAPTER: unset or empty is zstack; anything not listed is refused, never guessed. */
export function parseAdapter(value: string | undefined): { adapter: AdapterKind } | { error: string } {
    if (value === undefined || value === "") return { adapter: "zstack" };
    if ((ADAPTERS as readonly string[]).includes(value)) return { adapter: value as AdapterKind };
    return { error: `NOGA_RADIO_ADAPTER=${JSON.stringify(value)}: must be one of ${ADAPTERS.join(", ")}` };
}

export interface Endpoint { endpoint: number; profile: number }

/**
 * The coordinator endpoints herdsman registers for each adapter: a send may use only these as its
 * source endpoint.
 * - zstack: zigbee-herdsman adapter/z-stack/adapter/endpoints.js (AF_REGISTER at start).
 * - ember: zigbee-herdsman adapter/ember/adapter/endpoints.js FIXED_ENDPOINTS (ADD_ENDPOINT at start).
 * - deconz: the firmware's two endpoints as herdsman's deconzAdapter.js sendZclFrameToEndpoint uses them
 *   (source endpoint 1, profile 0x0104; 242 to 242 with profile 0xa1e0).
 */
export function registeredEndpoints(kind: AdapterKind): Endpoint[] {
    if (kind === "zstack") {
        return (require("zigbee-herdsman/dist/adapter/z-stack/adapter/endpoints.js") as { Endpoints: { endpoint: number; appprofid: number }[] })
            .Endpoints.map((e) => ({ endpoint: e.endpoint, profile: e.appprofid }));
    }
    if (kind === "ember") {
        return (require("zigbee-herdsman/dist/adapter/ember/adapter/endpoints.js") as { FIXED_ENDPOINTS: { endpoint: number; profileId: number }[] })
            .FIXED_ENDPOINTS.map((e) => ({ endpoint: e.endpoint, profile: e.profileId }));
    }
    return [{ endpoint: 1, profile: 0x0104 }, { endpoint: 242, profile: 0xa1e0 }];
}

/**
 * Whether the adapter's unicast call carries the profile id itself (EZSP sendUnicast's APS frame,
 * deCONZ APS_DATA_REQUEST) or takes it from the source endpoint (Z-Stack AF_DATA_REQUEST has no
 * profile field, so a mismatch is refused there, not corrected).
 */
export const CARRIES_PROFILE: Readonly<Record<AdapterKind, boolean>> = { zstack: false, ember: true, deconz: true };

/**
 * The largest payload a send may carry, per adapter:
 * - zstack: the MT data limit (250) minus the 10 header bytes of AF_DATA_REQUEST.
 * - ember: EZSP_MAX_FRAME_LENGTH (220, herdsman ember/ezsp/consts.js) minus the 5-byte extended frame
 *   header and the 17 bytes of sendUnicast before the message (type 1, destination 2, APS frame 11,
 *   message tag 2, length 1).
 * - deconz: "ASDU length 0–127" (deCONZ Serial Protocol v1.22, 7.5.1).
 * The coordinator may still refuse a shorter one (e.g. a frame too long for the radio); that refusal
 * is reported as it comes, not predicted here.
 */
export const MAX_PAYLOAD: Readonly<Record<AdapterKind, number>> = { zstack: 240, ember: 198, deconz: 127 };

/**
 * What herdsman needs to open the port for each adapter. zstack keeps exactly what it always passed.
 * For ember and deconz the baud rate and RTS/CTS come from the env file when set (NOGA_RADIO_BAUD,
 * NOGA_RADIO_RTSCTS) and are otherwise left to herdsman: its adapterDiscovery fills them from the USB
 * fingerprint (e.g. RTS/CTS on for Home Assistant Connect ZBT-1), else its transport defaults apply
 * (115200, no flow control).
 */
export function transportOptions(kind: AdapterKind, env: Record<string, string | undefined>): { baudRate?: number; rtscts?: boolean } | { error: string } {
    if (kind === "zstack") return { baudRate: 115200, rtscts: false };
    const out: { baudRate?: number; rtscts?: boolean } = {};
    const baud = env.NOGA_RADIO_BAUD;
    if (baud !== undefined && baud !== "") {
        if (!/^[0-9]+$/.test(baud)) return { error: `NOGA_RADIO_BAUD=${JSON.stringify(baud)}: must be an integer` };
        out.baudRate = Number(baud);
    }
    const rtscts = env.NOGA_RADIO_RTSCTS;
    if (rtscts !== undefined && rtscts !== "") {
        if (rtscts !== "true" && rtscts !== "false") return { error: `NOGA_RADIO_RTSCTS=${JSON.stringify(rtscts)}: must be true or false` };
        out.rtscts = rtscts === "true";
    }
    return out;
}
