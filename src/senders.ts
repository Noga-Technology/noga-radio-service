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
import type { Fence, SendRequest } from "./send.js";
import type { Transport } from "./tap.js";

const require = createRequire(import.meta.url);

export interface SendOutcome { aps_trans_id: number | null; data_confirm: number | null; error?: string }

// ---- SEND-EXPIRY-1 (#3238): the last check, under the last lock ----

/** The check and the write are one act: nothing runs between this and the write that follows it. */
function pass(fence: Fence | undefined): void {
    const why = fence?.refusal();
    if (why) throw new Error(why);
    if (fence) { fence.wrote = true; fence.writing?.(); }
}
/** The adapter's queue sends one frame at a time to a device; an urgent one does not wait there. */
function turn<T>(q: { execute<T>(fn: () => Promise<T>, key?: number): Promise<T> }, r: SendRequest, fn: () => Promise<T>): Promise<T> {
    return r.fence?.urgent ? fn() : q.execute(fn, r.dst_nwk);
}
interface Lock { run<T>(fn: () => Promise<T>): Promise<T> }
/** herdsman's znp and ezsp hold one more lock, up to 6 s and 14.4 s: `call` takes it at once, and its turn there begins with the check. */
function fenced<T>(lock: Lock, r: SendRequest, call: () => Promise<T>): Promise<T> {
    if (!r.fence) return call();
    const run = lock.run;
    lock.run = (fn) => run.call(lock, async () => { pass(r.fence); return fn(); }) as ReturnType<typeof fn>;
    try { return call(); } finally { lock.run = run; }
}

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
        queue: Lock;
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
    return turn(a.queue, r, async () => {
        const transid = a.nextTransactionID();
        const confirm = a.znp.waitFor(UnpiConstants.Type.AREQ, UnpiConstants.Subsystem.AF, "dataConfirm", undefined, transid, undefined, waitMs);
        try {
            await fenced(a.znp.queue, r, () => a.znp.request(UnpiConstants.Subsystem.AF, "dataRequest", {
                dstaddr: r.dst_nwk, destendpoint: r.dst_endpoint, srcendpoint: r.src_endpoint, clusterid: r.cluster_id,
                transid, options: 0, radius: AF_DEFAULT_RADIUS, len: r.payload.length, data: r.payload,
            }, confirm.ID));
            r.fence?.handed("sent");
        } catch (e) {
            if (/failed with status/.test((e as Error).message)) r.fence?.handed("not_sent");
            return { aps_trans_id: transid, data_confirm: null, error: (e as Error).message };
        }
        try {
            return { aps_trans_id: transid, data_confirm: (await confirm.start().promise).payload.status };
        } catch {
            return { aps_trans_id: transid, data_confirm: null };
        }
    });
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
        queue: Lock;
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
    return turn(a.queue, r, async () => {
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
                [status, tag] = await fenced(a.ezsp.queue, r, () => a.ezsp.send(EmberEnums.EmberOutgoingMessageType.DIRECT, r.dst_nwk, apsFrame, r.payload, 0, 0));
            } catch (e) {
                return { aps_trans_id: null, data_confirm: null, error: (e as Error).message };
            }
            r.fence?.handed(status === 0 ? "sent" : "not_sent");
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
    });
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
        sendEnqueueApsDataRequest?(request: Record<string, unknown>, seq: number): unknown;
        on?(event: "rxFrame", cb: (f: Uint8Array) => void): unknown;
    };
}

const { apsQueue } = require("zigbee-herdsman/dist/adapter/deconz/driver/driver.js") as { apsQueue: { request: unknown; reject(e: Error): void }[] };
/** herdsman's deCONZ driver keeps its own queue, with no limit: the check goes into the driver's one call that writes a frame. Once per driver. */
function fenceDriver(d: DeconzLike["driver"]): void {
    if (Object.hasOwn(d, "sendEnqueueApsDataRequest")) return;
    const send = d.sendEnqueueApsDataRequest!.bind(d);
    const written = new Map<number, Fence>();
    d.sendEnqueueApsDataRequest = (q, seq) => {
        try { pass(q.fence as Fence | undefined); } catch (e) {
            // The driver puts a request that threw back at the head of its queue; it is taken out before anything else runs.
            queueMicrotask(() => { const i = apsQueue.findIndex((x) => x.request === q); if (i >= 0) apsQueue.splice(i, 1)[0]!.reject(e as Error); });
            throw e;
        }
        if (q.fence) written.set(seq, q.fence as Fence);
        (q.written as (() => void) | undefined)?.();
        return send(q, seq);
    };
    d.on!("rxFrame", (f) => { if (f[0] === 0x12) { written.get(f[1]!)?.handed(f[2] === 0 ? "sent" : "not_sent"); written.delete(f[1]!); } });
}

/**
 * How long a send without an expiry of its own (a read) may wait in the driver's queue. The driver keeps one frame on the wire at a
 * time and has no limit. The client gives a request 30 s (core send-side.ts), and the confirm may take 10 s of them.
 */
export const DECONZ_TURN_MS = 20_000;

/**
 * APS_DATA_REQUEST through herdsman's driver queue, with herdsman's next request id. Tx options
 * 0x04 (APS acknowledgement): herdsman's sendZclFrameToEndpoint sends 0x00 and, when that confirm
 * fails, its driver re-sends the same request with 0x04 by itself (frameParser.js
 * parseApsConfirmResponse); asking for the acknowledgement at once keeps one request and one
 * confirm per send. herdsman resolves with the confirm status on success and rejects with
 * "Failed APS-DATA.request with confirm status: <name> (0xNN)" on a failed confirm; the status is
 * taken from that text. The APS_DATA_CONFIRM frame in the stream is the observation either way.
 *
 * `waitMs` is the time for the confirm, from the write. The wait for the turn is limited by the send's own expiry, or by `turnMs`
 * when it has none; an urgent one (Stop, Off) waits as long as it takes (FIX-3288-1, #3298).
 */
export async function sendDeconz(a: DeconzLike, r: SendRequest, waitMs: number, turnMs = DECONZ_TURN_MS): Promise<SendOutcome> {
    if (r.fence) fenceDriver(a.driver);
    const requestId = a.driver.nextTransactionID();
    let timer: NodeJS.Timeout | undefined;
    let over!: (o: SendOutcome) => void;
    const timeout = new Promise<SendOutcome>((resolve) => { over = resolve; });
    const within = (ms: number): void => {
        clearTimeout(timer);
        timer = setTimeout(() => over({ aps_trans_id: requestId, data_confirm: null }), ms);
    };
    const request = {
        fence: r.fence, written: () => within(waitMs), requestId, destAddrMode: DeconzConstants.ApsAddressMode.Nwk, destAddr16: r.dst_nwk, destEndpoint: r.dst_endpoint,
        profileId: r.profile_id, clusterId: r.cluster_id, srcEndpoint: r.src_endpoint,
        asduLength: r.payload.length, asduPayload: r.payload, txOptions: DECONZ_TX_APS_ACK,
        radius: DeconzConstants.default.PARAM.txRadius.DEFAULT_RADIUS, timeout: waitMs,
    };
    // Before the driver has it: its queue may be free, and then it writes at once.
    if (!r.fence) within(waitMs);
    else if (!r.fence.urgent && !r.fence.limited) within(turnMs);
    const confirmed = a.driver.enqueueApsDataRequest(request).then(
        (status): SendOutcome => ({ aps_trans_id: requestId, data_confirm: typeof status === "number" ? status : 0 }),
        (e: Error): SendOutcome => {
            const m = /confirm status: .*\(0x([0-9a-f]{2})\)/i.exec(e.message);
            if (m) return { aps_trans_id: requestId, data_confirm: Number.parseInt(m[1]!, 16) };
            if (/^Timeout/i.test(e.message)) return { aps_trans_id: requestId, data_confirm: null };
            return { aps_trans_id: requestId, data_confirm: null, error: e.message };
        },
    );
    if (r.fence?.urgent && apsQueue.at(-1)?.request === request) apsQueue.unshift(apsQueue.pop()!);
    try {
        return await Promise.race([confirmed, timeout]);
    } finally {
        clearTimeout(timer);
    }
}
