// The send op (docs/protocol.md): a client hands the service an APS payload and its
// addressing; the service transmits the bytes unchanged. This module only checks the
// request's shape; it never looks inside the payload.

import { CARRIES_PROFILE, MAX_PAYLOAD as MAX_PAYLOAD_OF, registeredEndpoints, type AdapterKind } from "./adapters.js";

/** MT data limit (250) minus the 10 header bytes of AF_DATA_REQUEST (the zstack limit; per adapter in adapters.ts). */
export const MAX_PAYLOAD = MAX_PAYLOAD_OF.zstack;

export interface SendRequest {
    dst_nwk: number;
    dst_endpoint: number;
    src_endpoint: number;
    profile_id: number;
    cluster_id: number;
    payload: Buffer;
    fence?: Fence;
}

/** What became of a send at the coordinator: it took the frame, it never got it (or refused it), or its answer was lost. */
export type Handoff = "sent" | "not_sent" | "unknown";
/** Why a send may no longer leave (docs/protocol.md, "A send that waited too long"). */
export type Withdrawn = "expired" | "cancelled" | "connection_closed" | "not_written";

/** SEND-EXPIRY-1 (#3238): a send's right to leave. `refusal` is asked in the same act as the write to the coordinator. */
export interface Fence {
    /** Why it may no longer leave, or null. */
    refusal(): Withdrawn | null;
    /** True from the moment the frame is written; false for ever when it was refused. */
    wrote: boolean;
    /** Called in the same act as the write. */
    writing?(): void;
    /** Stop and Off: not behind the device's earlier send. */
    urgent: boolean;
    /** It has an expiry of its own: no other limit ends its wait. */
    limited: boolean;
    /** What became of it; the first call counts. */
    handed(result: Handoff): void;
}

/** The optional fields of a `send` that say how long it may wait. All absent: as before #3238. */
export interface WaitTerms { id: string | null; expires: number; urgent: boolean }
export function parseWait(req: Record<string, unknown>): WaitTerms | { error: string } {
    const { id, expires_mono_ms: at, urgent } = req;
    if (id !== undefined && (typeof id !== "string" || id.length < 1 || id.length > 64)) return { error: "id must be a string of 1..64 characters" };
    if (at !== undefined && (typeof at !== "number" || !Number.isFinite(at))) return { error: "expires_mono_ms must be a number (this boot's monotonic clock, ms)" };
    if (urgent !== undefined && typeof urgent !== "boolean") return { error: "urgent must be true or false" };
    return { id: id ?? null, expires: at ?? Infinity, urgent: urgent === true };
}

const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * The request's shape for this instance's adapter. The source endpoint must be one herdsman registers
 * for that adapter. Z-Stack's AF_DATA_REQUEST has no profile field (the coordinator takes the profile
 * of the source endpoint), so there a different profile is refused; EZSP and deCONZ carry the profile
 * in the request, so it is sent as given.
 */
export function parseSend(req: Record<string, unknown>, adapter: AdapterKind = "zstack"): { request: SendRequest } | { error: string } {
    const { dst_nwk, dst_endpoint, src_endpoint, profile_id, cluster_id, payload_hex } = req;
    if (typeof dst_nwk !== "string" || !/^0x[0-9a-fA-F]{4}$/.test(dst_nwk)) return { error: "dst_nwk must be a string \"0x\" + 4 hex digits" };
    const nwk = parseInt(dst_nwk.slice(2), 16);
    if (nwk >= 0xfff8) return { error: "dst_nwk must be a unicast address (below 0xfff8)" };
    if (!isInt(dst_endpoint, 1, 240)) return { error: "dst_endpoint must be an integer 1..240" };
    if (!isInt(src_endpoint, 1, 255)) return { error: "src_endpoint must be an integer 1..255" };
    if (!isInt(profile_id, 0, 0xffff)) return { error: "profile_id must be an integer 0..65535" };
    if (!isInt(cluster_id, 0, 0xffff)) return { error: "cluster_id must be an integer 0..65535" };
    const ep = registeredEndpoints(adapter).find((e) => e.endpoint === src_endpoint);
    if (!ep) return { error: `src_endpoint ${src_endpoint} is not registered on the coordinator` };
    if (!CARRIES_PROFILE[adapter] && ep.profile !== profile_id) {
        return { error: `profile_id 0x${profile_id.toString(16).padStart(4, "0")} does not match src_endpoint ${src_endpoint} (registered with 0x${ep.profile.toString(16).padStart(4, "0")}); Z-Stack takes the profile from the source endpoint` };
    }
    if (typeof payload_hex !== "string" || !/^([0-9a-fA-F]{2})+$/.test(payload_hex)) return { error: "payload_hex must be a non-empty even-length hex string" };
    const payload = Buffer.from(payload_hex, "hex");
    const max = MAX_PAYLOAD_OF[adapter];
    if (payload.length > max) return { error: `payload_hex longer than ${max} bytes` };
    return { request: { dst_nwk: nwk, dst_endpoint, src_endpoint, profile_id, cluster_id, payload } };
}
