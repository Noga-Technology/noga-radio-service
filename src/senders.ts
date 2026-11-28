// The send op per adapter (docs/protocol.md, `send`): the payload bytes go to the coordinator
// unchanged, through the adapter's own unicast call the way herdsman's sendZclFrameToEndpoint uses
// it, then the service waits for the adapter's own transmit result. The payload is never parsed.
//
//   zstack  AF_DATA_REQUEST, then AF_DATA_CONFIRM carrying the same transaction id.
//   ember   EZSP sendUnicast (herdsman's ezsp.send, DIRECT), then messageSentHandler carrying the same message tag.
//   deconz  APS_DATA_REQUEST (herdsman's driver.enqueueApsDataRequest), then APS_DATA_CONFIRM carrying the same request id.
//
// `aps_trans_id` names the id that ties the request to its confirm in the stream: the AF transaction
// id, the EZSP message tag, or the deCONZ request id. `data_confirm` is the confirm's status as the
// adapter reported it (0 = success), null when none came within the wait.

import { createRequire } from "node:module";
import type { SendRequest } from "./send.js";
import type { Transport } from "./tap.js";

const require = createRequire(import.meta.url);

export interface SendOutcome { aps_trans_id: number | null; data_confirm: number | null; error?: string }

// ---- zstack (unchanged from the service before §23) ----

const UnpiConstants = require("zigbee-herdsman/dist/adapter/z-stack/unpi/constants.js") as {
    Type: { AREQ: number }; Subsystem: { AF: number };
};
const AF_DEFAULT_RADIUS = (require("zigbee-herdsman/dist/adapter/z-stack/constants/af.js") as { default: { DEFAULT_RADIUS: number } }).default.DEFAULT_RADIUS;

// The few members of herdsman's zstack adapter the send op uses; the same calls its own dataRequest makes.
export interface ZStackLike {
    transport: Transport;
    queue: { execute<T>(fn: () => Promise<T>, key?: number): Promise<T> };
    nextTransactionID(): number;
    znp: {
        waitFor(type: number, subsystem: number, command: string, target: undefined, transid: number, state: undefined, timeout: number):
            { ID: number; start(): { promise: Promise<{ payload: { status: number } }> } };
        request(subsystem: number, command: string, payload: Record<string, unknown>, waiterID?: number): Promise<unknown>;
    };
}

/**
 * Hands the payload bytes to Z-Stack as AF_DATA_REQUEST, unchanged, through herdsman's own
 * queue and transaction counter (so its ids never collide with herdsman's), then waits for
 * the AF_DATA_CONFIRM carrying that transaction id.
 */
export async function sendZstack(a: ZStackLike, r: SendRequest, waitMs: number): Promise<SendOutcome> {
    return a.queue.execute(async () => {
        const transid = a.nextTransactionID();
        const confirm = a.znp.waitFor(UnpiConstants.Type.AREQ, UnpiConstants.Subsystem.AF, "dataConfirm", undefined, transid, undefined, waitMs);
        try {
            await a.znp.request(UnpiConstants.Subsystem.AF, "dataRequest", {
                dstaddr: r.dst_nwk, destendpoint: r.dst_endpoint, srcendpoint: r.src_endpoint, clusterid: r.cluster_id,
                transid, options: 0, radius: AF_DEFAULT_RADIUS, len: r.payload.length, data: r.payload,
            }, confirm.ID);
        } catch (e) {
            return { aps_trans_id: transid, data_confirm: null, error: (e as Error).message };
        }
        try {
            return { aps_trans_id: transid, data_confirm: (await confirm.start().promise).payload.status };
        } catch {
            return { aps_trans_id: transid, data_confirm: null };
        }
    }, r.dst_nwk);
}

// ---- ember ----

/** herdsman ember/adapter/emberAdapter.js DEFAULT_APS_OPTIONS: RETRY | ENABLE_ROUTE_DISCOVERY | ENABLE_ADDRESS_DISCOVERY. */
export const EMBER_APS_OPTIONS = (require("zigbee-herdsman/dist/adapter/ember/adapter/emberAdapter.js") as { DEFAULT_APS_OPTIONS: number }).DEFAULT_APS_OPTIONS;
const EmberEnums = require("zigbee-herdsman/dist/adapter/ember/enums.js") as {
    SLStatus: Record<number, string>; EmberOutgoingMessageType: { DIRECT: number };
};

export interface EmberApsFrame { profileId: number; clusterId: number; sourceEndpoint: number; destinationEndpoint: number; options: number; groupId: number; sequence: number }

/** The members of herdsman's EmberAdapter the send op uses. */
export interface EmberLike {
    queue: { execute<T>(fn: () => Promise<T>, key?: number): Promise<T> };
    checkInterpanLock?: () => void;
    ezsp: {
        send(type: number, indexOrDestination: number, apsFrame: EmberApsFrame, message: Buffer, alias: number, sequence: number): Promise<[number, number]>;
        on(event: "messageSent", cb: (status: number, type: number, indexOrDestination: number, apsFrame: EmberApsFrame, messageTag: number) => void): unknown;
        removeListener(event: "messageSent", cb: (...a: never[]) => void): unknown;
    };
}

/**
 * EZSP sendUnicast through herdsman's queue and its ezsp.send (which assigns the message tag from
 * the counter herdsman's own sends use), APS options as herdsman's sendZclFrameToEndpoint sets them
 * for a frame that expects an answer: APS retry (acknowledged), route and address discovery. The
 * service does not read the payload, so it cannot know whether an answer is expected; it always
 * asks for the APS acknowledgement, and messageSentHandler then reports whether the destination
 * acknowledged (SLStatus OK) or not (e.g. ZIGBEE_DELIVERY_FAILED). Listening starts before the call:
 * EmberZNet may deliver the callback before herdsman returns the tag.
 */
export async function sendEmber(a: EmberLike, r: SendRequest, waitMs: number): Promise<SendOutcome> {
    return a.queue.execute(async () => {
        a.checkInterpanLock?.();
        const seen: { tag: number; status: number }[] = [];
        let wake: (() => void) | null = null;
        const onSent = (status: number, _type: number, _dest: number, _aps: EmberApsFrame, messageTag: number): void => {
            seen.push({ tag: messageTag, status });
            wake?.();
        };
        a.ezsp.on("messageSent", onSent);
        try {
            const apsFrame: EmberApsFrame = {
                profileId: r.profile_id, clusterId: r.cluster_id, sourceEndpoint: r.src_endpoint, destinationEndpoint: r.dst_endpoint,
                options: EMBER_APS_OPTIONS, groupId: 0, sequence: 0,
            };
            let status: number;
            let tag: number;
            try {
                [status, tag] = await a.ezsp.send(EmberEnums.EmberOutgoingMessageType.DIRECT, r.dst_nwk, apsFrame, r.payload, 0, 0);
            } catch (e) {
                return { aps_trans_id: null, data_confirm: null, error: (e as Error).message };
            }
            if (status !== 0) {
                return { aps_trans_id: tag, data_confirm: null, error: `sendUnicast status ${EmberEnums.SLStatus[status] ?? status} (0x${status.toString(16)})` };
            }
            const found = (): { status: number } | undefined => seen.find((s) => s.tag === tag);
            if (!found()) {
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, waitMs);
                    wake = () => { if (found()) { clearTimeout(timer); resolve(); } };
                });
            }
            return { aps_trans_id: tag, data_confirm: found()?.status ?? null };
        } finally {
            a.ezsp.removeListener("messageSent", onSent);
        }
    }, r.dst_nwk);
}

// ---- deconz ----

const DeconzConstants = require("zigbee-herdsman/dist/adapter/deconz/driver/constants.js") as {
    default: { PARAM: { txRadius: { DEFAULT_RADIUS: number } } }; ApsAddressMode: { Nwk: number };
};
/** deCONZ Serial Protocol v1.22 7.5.1: Tx options 0x04 = use APS ACKs. */
export const DECONZ_TX_APS_ACK = 0x04;

/** The members of herdsman's DeconzAdapter the send op uses. */
export interface DeconzLike {
    driver: {
        nextTransactionID(): number;
        enqueueApsDataRequest(request: Record<string, unknown>): Promise<number>;
    };
}

/**
 * APS_DATA_REQUEST through herdsman's driver queue, with herdsman's next request id. Tx options
 * 0x04 (APS acknowledgement): herdsman's sendZclFrameToEndpoint sends 0x00 and, when that confirm
 * fails, its driver re-sends the same request with 0x04 by itself (frameParser.js
 * parseApsConfirmResponse); asking for the acknowledgement at once keeps one request and one
 * confirm per send. herdsman resolves with the confirm status on success and rejects with
 * "Failed APS-DATA.request with confirm status: <name> (0xNN)" on a failed confirm; the status is
 * taken from that text. The APS_DATA_CONFIRM frame in the stream is the observation either way.
 */
export async function sendDeconz(a: DeconzLike, r: SendRequest, waitMs: number): Promise<SendOutcome> {
    const requestId = a.driver.nextTransactionID();
    const request = {
        requestId, destAddrMode: DeconzConstants.ApsAddressMode.Nwk, destAddr16: r.dst_nwk, destEndpoint: r.dst_endpoint,
        profileId: r.profile_id, clusterId: r.cluster_id, srcEndpoint: r.src_endpoint,
        asduLength: r.payload.length, asduPayload: r.payload, txOptions: DECONZ_TX_APS_ACK,
        radius: DeconzConstants.default.PARAM.txRadius.DEFAULT_RADIUS, timeout: waitMs,
    };
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<SendOutcome>((resolve) => { timer = setTimeout(() => resolve({ aps_trans_id: requestId, data_confirm: null }), waitMs); });
    const confirmed = a.driver.enqueueApsDataRequest(request).then(
        (status): SendOutcome => ({ aps_trans_id: requestId, data_confirm: typeof status === "number" ? status : 0 }),
        (e: Error): SendOutcome => {
            const m = /confirm status: .*\(0x([0-9a-f]{2})\)/i.exec(e.message);
            if (m) return { aps_trans_id: requestId, data_confirm: Number.parseInt(m[1]!, 16) };
            if (/^Timeout/i.test(e.message)) return { aps_trans_id: requestId, data_confirm: null };
            return { aps_trans_id: requestId, data_confirm: null, error: e.message };
        },
    );
    try {
        return await Promise.race([confirmed, timeout]);
    } finally {
        clearTimeout(timer);
    }
}
