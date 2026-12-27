// The frame tap for the ember adapter: every EZSP frame herdsman's ASH layer accepts from the
// coordinator, and every EZSP frame herdsman hands to it, emitted unchanged (PLAN.md §23).
//
// rx: herdsman's UartAsh adds each in-sequence DATA frame, de-randomised, to its rxQueue
// (ash.js receiveFrame: randomizeBuffer, then rxQueue.addTail) and signals its EZSP layer on the
// next tick (setImmediate). The tap wraps that addTail, so a frame is stamped before herdsman
// reacts to it, as the Z-Stack tap stamps ahead of herdsman's serial listener.
// tx: herdsman's EZSP layer calls ash.send(len, buffer) with the plain EZSP frame; ash copies it
// before randomising, so the bytes seen here are the EZSP frame itself. A frame ash refuses (not
// connected, no buffer) never reached the wire and is not emitted as a frame.
// Duplicates and out-of-sequence frames are dropped by ASH before rxQueue; they are link layer.

import { createHash } from "node:crypto";
import { NO_LOCKS, passOn, type Locks } from "./door-lock.js";
import { INCOMING_MESSAGE_HANDLER, describeEzsp, withholdsEzsp } from "./ezsp.js";
import { zclIds } from "./zcl.js";
import type { Line } from "./tap.js";

/** The members of herdsman's UartAsh the tap uses. */
export interface AshLike {
    rxQueue: { addTail(buffer: { data: Buffer; len: number }): void };
    send(len: number, inBuf: Buffer): number;
}

/** herdsman ember/enums.js EzspStatus.SUCCESS. */
const EZSP_SUCCESS = 0;
/** One piece of a longer message: herdsman ember/enums.js EmberApsOption.FRAGMENT, in the options of incomingMessageHandler's APS frame. */
const isPiece = (f: Buffer): boolean => (f.readUInt16LE(12) & 0x8000) !== 0;

export function emberLine(dir: "rx" | "tx", f: Buffer, version: number | null, locks: Locks = NO_LOCKS): Line {
    const meta = describeEzsp(f, version);
    if (withholdsEzsp(meta)) {
        const raw_withheld = { reason: "coordinator key/token/frame-counter traffic", length: f.length, sha256: createHash("sha256").update(f).digest("hex") };
        return { type: "frame", dir, adapter: "ember", raw_hex: null, raw_withheld, ...meta };
    }
    const line: Line = { type: "frame", dir, adapter: "ember", raw_hex: f.toString("hex"), ...meta };
    let zcl: Buffer | null = null;
    if (meta.cluster_kind === "zcl" && meta.payload_at && meta.cluster !== null) {
        zcl = f.subarray(meta.payload_at.offset, meta.payload_at.offset + meta.payload_at.length);
        line.zcl = zclIds(meta.cluster, zcl);
        // herdsman does not join the pieces, and a later one begins in the middle of the message, maybe of a door code: it has no header.
        if (isPiece(f)) zcl = null;
    }
    return passOn(line, zcl, !(meta.cluster === null && meta.ezsp.frame_id === INCOMING_MESSAGE_HANDLER), locks);
}

/**
 * Attaches the tap to herdsman's UartAsh (adapter.ezsp.ash). `version` reads herdsman's negotiated
 * EZSP protocol version at the moment of each frame (adapter.ezsp.version; 0 before VERSION).
 */
export function tapEzsp(ash: AshLike, version: () => number, emit: (line: Line) => unknown, locks: Locks = NO_LOCKS): void {
    const v = (): number | null => (version() > 0 ? version() : null);
    const queue = ash.rxQueue;
    const addTail = queue.addTail.bind(queue);
    queue.addTail = (buffer) => {
        emit(emberLine("rx", Buffer.from(buffer.data.subarray(0, buffer.len)), v(), locks));
        addTail(buffer);
    };
    const send = ash.send.bind(ash);
    ash.send = (len, inBuf) => {
        const frame = Buffer.from(inBuf.subarray(0, len));
        const status = send(len, inBuf);
        if (status === EZSP_SUCCESS) emit(emberLine("tx", frame, v()));
        return status;
    };
}
