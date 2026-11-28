// The frame tap for the deconz adapter: every byte herdsman's transport reads or writes, SLIP-decoded
// into deCONZ frames and emitted unchanged (PLAN.md §23). It sits on herdsman's AdapterTransport, as
// the Z-Stack tap does: ahead of herdsman's own listener for rx, around write for tx.

import { createHash } from "node:crypto";
import { SlipSplitter, describeDeconz, withholdsDeconz } from "./deconz.js";
import { zclIds } from "./zcl.js";
import type { Line, Transport } from "./tap.js";

export function deconzLine(dir: "rx" | "tx", f: Buffer): Line {
    const meta = describeDeconz(f);
    if (withholdsDeconz(f)) {
        const raw_withheld = { reason: "coordinator key/frame-counter parameter", length: f.length, sha256: createHash("sha256").update(f).digest("hex") };
        return { type: "frame", dir, adapter: "deconz", raw_hex: null, raw_withheld, ...meta };
    }
    const line: Line = { type: "frame", dir, adapter: "deconz", raw_hex: f.toString("hex"), ...meta };
    if (meta.cluster_kind === "zcl" && meta.payload_at && meta.cluster !== null) {
        line.zcl = zclIds(meta.cluster, f.subarray(meta.payload_at.offset, meta.payload_at.offset + meta.payload_at.length));
    }
    return line;
}

export function tapSlip(transport: Transport, emit: (line: Line) => unknown): void {
    const rx = new SlipSplitter();
    const tx = new SlipSplitter();
    transport.prependListener("data", (chunk) => {
        for (const f of rx.push(chunk)) emit(deconzLine("rx", f));
    });
    const write = transport.write.bind(transport);
    transport.write = (data: Buffer): boolean => {
        for (const f of tx.push(data)) emit(deconzLine("tx", f));
        return write(data);
    };
    transport.on("close", (e) => emit({ type: "port_closed", error: e ? String(e) : null }));
}
