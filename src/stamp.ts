// Receipt stamp: monotonic clock (CLOCK_MONOTONIC, ms since kernel boot) + boot id.
// Age between two stamps is meaningful only when boot_id is equal.

import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

export const bootId: string = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

/** One id per service process; (run_id, seq) is unique across restarts. */
export const runId: string = randomUUID();

/** process.hrtime is CLOCK_MONOTONIC on Linux, shared by every process of this boot. */
export function monoMs(): number {
    return Number(process.hrtime.bigint() / 1000n) / 1000;
}

let seq = 0;

export interface Stamp {
    seq: number;
    mono_ms: number;
    boot_id: string;
    run_id: string;
}

export function stamp(): Stamp {
    seq += 1;
    return { seq, mono_ms: monoMs(), boot_id: bootId, run_id: runId };
}
