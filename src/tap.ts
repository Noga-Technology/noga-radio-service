// The frame tap: every byte herdsman's transport reads or writes, split into MT frames and
// emitted unchanged. It sits on herdsman's AdapterTransport, which wraps either the serial
// port or a TCP socket and raises the same "data" and "close" events for both.

import { createHash } from "node:crypto";
import { MtSplitter, describe, withholdsRaw } from "./mt.js";
import { zclIds } from "./zcl.js";

export interface Transport {
    prependListener(event: "data", cb: (b: Buffer) => void): void;
    on(event: "close", cb: (e?: unknown) => void): void;
    write(data: Buffer): boolean;
}

export type Line = Record<string, unknown> & { type: string };

export function tapFrames(transport: Transport, emit: (line: Line) => unknown): void {
    const rx = new MtSplitter();
    const tx = new MtSplitter();
    const onFrames = (dir: "rx" | "tx", chunk: Buffer, splitter: MtSplitter): void => {
        const { frames, junk } = splitter.push(chunk);
        for (const j of junk) emit({ type: "serial_junk", dir, raw_hex: j.toString("hex") });
        for (const f of frames) {
            const meta = describe(f);
            if (withholdsRaw(meta)) {
                const raw_withheld = { reason: "coordinator nv/key traffic", length: f.length, sha256: createHash("sha256").update(f).digest("hex") };
                emit({ type: "frame", dir, raw_hex: null, raw_withheld, ...meta });
                continue;
            }
            const line: Line = { type: "frame", dir, raw_hex: f.toString("hex"), ...meta };
            if (meta.cluster_kind === "zcl" && meta.payload_at && meta.cluster !== null) {
                const zcl = f.subarray(meta.payload_at.offset, meta.payload_at.offset + meta.payload_at.length);
                line.zcl = zclIds(meta.cluster, zcl);
            }
            emit(line);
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
