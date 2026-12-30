// The frame tap: every byte herdsman's transport reads or writes, split into MT frames and
// emitted unchanged. It sits on herdsman's AdapterTransport, which wraps either the serial
// port or a TCP socket and raises the same "data" and "close" events for both.
// Two kinds of frame go out without their bytes: the coordinator's key traffic (mt.ts) and a door
// lock's message with anything in it that is not on the list of door-lock.ts.

import { createHash } from "node:crypto";
import { NO_LOCKS, passOn, type Locks } from "./door-lock.js";
import { MtSplitter, describe, withholdsRaw, type MtMeta } from "./mt.js";
import { zclIds } from "./zcl.js";

export interface Transport {
    prependListener(event: "data", cb: (b: Buffer) => void): void;
    on(event: "close", cb: (e?: unknown) => void): void;
    write(data: Buffer): boolean;
}

export type Line = Record<string, unknown> & { type: string };

/** The AF messages that carry a device's payload: without a cluster it cannot be told whose it is. */
const PAYLOADS = ["incomingMsg", "incomingMsgExt", "dataRetrieve"];
const readable = (m: MtMeta): boolean => m.mt.fcs_ok && !(m.cluster === null && PAYLOADS.includes(m.mt.name ?? ""));

export function tapFrames(transport: Transport, emit: (line: Line) => unknown, locks: Locks = NO_LOCKS): void {
    const rx = new MtSplitter();
    const tx = new MtSplitter();
    const onFrames = (dir: "rx" | "tx", chunk: Buffer, splitter: MtSplitter): void => {
        const { frames, junk } = splitter.push(chunk);
        for (const j of junk) emit(passOn({ type: "serial_junk", dir, raw_hex: j.toString("hex") }, null, false, locks));
        for (const f of frames) {
            const meta = describe(f);
            if (withholdsRaw(meta)) {
                const raw_withheld = { reason: "coordinator nv/key traffic", length: f.length, sha256: createHash("sha256").update(f).digest("hex") };
                emit({ type: "frame", dir, raw_hex: null, raw_withheld, ...meta });
                continue;
            }
            const line: Line = { type: "frame", dir, raw_hex: f.toString("hex"), ...meta };
            let zcl: Buffer | null = null;
            if (meta.cluster_kind === "zcl" && meta.payload_at && meta.cluster !== null) {
                zcl = f.subarray(meta.payload_at.offset, meta.payload_at.offset + meta.payload_at.length);
                line.zcl = zclIds(meta.cluster, zcl);
            }
            emit(passOn(line, zcl, readable(meta), locks));
        }
    };
    // Ahead of herdsman's own listener: a frame herdsman writes in reaction to a read
    // must be stamped after the frame that caused it.
    transport.prependListener("data", (chunk) => onFrames("rx", chunk, rx));
    const write = transport.write.bind(transport);
    transport.write = (data: Buffer): boolean => {
        onFrames("tx", data, tx);
        return write(data);
    };
    transport.on("close", (e) => emit({ type: "port_closed", error: e ? String(e) : null }));
}
