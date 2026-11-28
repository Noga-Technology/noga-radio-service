// SPDX-License-Identifier: MIT
// The events writer (SABBATH-PILOT-SCOPE-1 piece 5, layer 2; SABBATH-RECORDS-CLOSED-1, os #654).
//
// A protocol service's own events go to `<its directory on disk>/events.jsonl` through this one writer and nowhere
// else: a service's stdout and stderr are closed by its unit (layer 1). The grammar is closed: every line is
// `{v, type, ...fields, stamp}` with a type and fields from the table below and values from closed sets (an
// enumeration, an integer in a stated range, a version by a fixed pattern). No device address, no payload, no path,
// no free text, no count of anything. A line that does not pass the grammar is not written (never "written with a
// note"). Nothing is written in answer to a received report: the service never calls this writer from a frame's
// handler, and library text passes only while the service's gate says no frame can arrive (`libraryGate`).
//
//   service_start   service, instance, version, protocol_version, runtime_version, adapter, transport
//   service_stop    reason (signal, exit, config), exit_code (0..255)
//   link            state (up, down, reconnecting)
//   error           where (the service's list), code (the service's list, an error class, or an errno name)
//   command         op (the service's list), result (ok, refused, timeout): only for a command core sent, never its target
//   library         level (warning, error), namespace (the service's list, else other): at most one line a namespace a
//                   minute, the first; no count of the rest
//   data_held       path (events_trim, state_archive), ruling (F-0044): LABHUB-KEEP-ALL-1 (#907). With the hub's keep-all setting
//                   on (the file $NOGA_KEEP_ALL_FILE, by default ~/.config/noga/keep-all.json, present), the file is never trimmed:
//                   the first time a write would have trimmed it in a process, this line says it was held (events_trim); and the
//                   state store copies a file's bytes to its archive before it rewrites it: the first time in a process, this
//                   line says so (state_archive; FIX-908, #913). Absent (every hub in a home), as before.
//
// This file is self-contained (node only): the radio service carries a byte-identical copy (its source is published
// alone and its release installs no workspace package), which its test compares with this one.

import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join } from "node:path";

export const EVENTS_FILE = "events.jsonl";
export const EVENTS_VERSION = 1;
/** The file is kept under this size: past it the older half of its lines is dropped (the service's own events only). */
export const EVENTS_MAX_BYTES = 256 * 1024;
/** One library line a namespace in this window, the first. */
export const LIBRARY_WINDOW_MS = 60_000;

/** LABHUB-KEEP-ALL-1 (#907): the hub's keep-all setting, the same file core reads (core's keep-all.ts). Present: on. */
export function keepAllFile(env: NodeJS.ProcessEnv = process.env): string {
    if (env.NOGA_KEEP_ALL_FILE) return env.NOGA_KEEP_ALL_FILE;
    return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "noga", "keep-all.json");
}

/** The error classes an uncaught exception is written by (where `uncaught`); any other is `other`. */
export const ERROR_CLASSES = ["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "AssertionError", "AbortError", "other"] as const;
/** A system error by its errno name: the closed set the runtime knows. */
export const ERRNO_NAMES: readonly string[] = Object.keys(constants.errno);

/** What one service may write: its closed lists. */
export interface EventsGrammar {
    /** The service's name, as its unit is named (`radio`, `matter`, …). */
    service: string;
    /** `error.where` */
    where: readonly string[];
    /** `error.code`, besides ERROR_CLASSES and ERRNO_NAMES. */
    codes: readonly string[];
    /** `command.op` */
    ops: readonly string[];
    /** `library.namespace`, besides `other`. */
    namespaces: readonly string[];
    /** `service_start.adapter`, besides `other`. */
    adapters: readonly string[];
}

export interface EventStamp { boot_id: string; mono_ms: number }
export type EventLine = Record<string, unknown> & { v: number; type: string; stamp: EventStamp };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANCE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const RUNTIME = /^v\d{1,3}\.\d{1,3}\.\d{1,4}$/;

const isInt = (v: unknown, lo: number, hi: number): boolean => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const oneOf = (v: unknown, set: readonly string[]): boolean => typeof v === "string" && set.includes(v);

/** The fields of each type, and the check of each field's value. */
function fieldChecks(g: EventsGrammar): Record<string, Record<string, (v: unknown) => boolean>> {
    return {
        service_start: {
            service: (v) => v === g.service,
            instance: (v) => typeof v === "string" && INSTANCE.test(v),
            version: (v) => typeof v === "string" && SEMVER.test(v),
            protocol_version: (v) => isInt(v, 1, 99),
            runtime_version: (v) => typeof v === "string" && RUNTIME.test(v),
            adapter: (v) => v === "other" || oneOf(v, g.adapters),
            transport: (v) => v === "serial" || v === "tcp",
        },
        service_stop: {
            reason: (v) => v === "signal" || v === "exit" || v === "config",
            exit_code: (v) => isInt(v, 0, 255),
        },
        link: { state: (v) => v === "up" || v === "down" || v === "reconnecting" },
        error: {
            where: (v) => oneOf(v, g.where),
            code: (v) => oneOf(v, g.codes) || oneOf(v, ERROR_CLASSES) || oneOf(v, ERRNO_NAMES),
        },
        command: {
            op: (v) => oneOf(v, g.ops),
            result: (v) => v === "ok" || v === "refused" || v === "timeout",
        },
        data_held: {
            path: (v) => v === "events_trim" || v === "state_archive",
            ruling: (v) => v === "F-0044",
        },
        library: {
            level: (v) => v === "warning" || v === "error",
            namespace: (v) => v === "other" || oneOf(v, g.namespaces),
        },
    };
}

/** null when the line passes the grammar; otherwise why not (a key name or a rule, never the value). */
export function checkEvent(g: EventsGrammar, line: unknown): string | null {
    if (!line || typeof line !== "object" || Array.isArray(line)) return "not an object";
    const o = line as Record<string, unknown>;
    if (o.v !== EVENTS_VERSION) return "v";
    const types = fieldChecks(g);
    if (typeof o.type !== "string" || !Object.hasOwn(types, o.type)) return "type";
    const checks = types[o.type]!;
    const st = o.stamp as Record<string, unknown> | undefined;
    if (!st || typeof st !== "object" || Object.keys(st).sort().join(",") !== "boot_id,mono_ms") return "stamp";
    if (typeof st.boot_id !== "string" || !UUID.test(st.boot_id)) return "stamp.boot_id";
    if (typeof st.mono_ms !== "number" || !Number.isFinite(st.mono_ms) || st.mono_ms < 0) return "stamp.mono_ms";
    const want = new Set(["v", "type", "stamp", ...Object.keys(checks)]);
    for (const k of Object.keys(o)) if (!want.has(k)) return `field ${k} is not in the grammar of ${o.type}`;
    for (const [k, ok] of Object.entries(checks)) if (!ok(o[k])) return `${o.type}.${k}`;
    return null;
}

/** The closed form of an events file: its lines that pass the grammar, in order; anything else is dropped. */
export function formEvents(g: EventsGrammar, bytes: Buffer): Buffer {
    const kept: string[] = [];
    for (const text of bytes.toString("utf8").split("\n")) {
        if (!text) continue;
        let o: unknown;
        try { o = JSON.parse(text); } catch { continue; }
        if (checkEvent(g, o) === null) kept.push(JSON.stringify(o));
    }
    return Buffer.from(kept.map((l) => `${l}\n`).join(""), "utf8");
}

let bootIdCache: string | null = null;
function bootIdNow(): string {
    if (bootIdCache === null) bootIdCache = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return bootIdCache;
}
/** CLOCK_MONOTONIC in ms (process.hrtime on Linux) and the boot id: the same clock as every stamp of this boot. */
export function eventStamp(): EventStamp {
    return { boot_id: bootIdNow(), mono_ms: Number(process.hrtime.bigint() / 1000n) / 1000 };
}

/** A service's own events file. One instance per service process. */
export class EventsWriter {
    readonly file: string;
    private readonly grammar: EventsGrammar;
    private readonly maxBytes: number;
    private readonly stamp: () => EventStamp;
    /** The namespace's last library line (mono ms), for the one-a-minute rule. Memory only. */
    private readonly libraryAt = new Map<string, number>();
    private gate = true;
    /** LABHUB-KEEP-ALL-1 (#907): whether the hub's keep-all setting is on (read at every would-be trim). */
    private readonly keepAll: () => boolean;
    /** The `data_held` line was written in this process. Memory only. */
    private held = false;

    constructor(o: { dir: string; grammar: EventsGrammar; maxBytes?: number; stamp?: () => EventStamp; keepAll?: () => boolean }) {
        this.file = `${o.dir.replace(/\/+$/, "")}/${EVENTS_FILE}`;
        this.grammar = o.grammar;
        this.maxBytes = o.maxBytes ?? EVENTS_MAX_BYTES;
        this.stamp = o.stamp ?? eventStamp;
        this.keepAll = o.keepAll ?? (() => existsSync(keepAllFile()));
    }

    /**
     * Writes one event; false (and nothing written) when it does not pass the grammar or the disk refuses it. A write
     * never throws: an events file that cannot be written leaves the service as it was.
     */
    write(type: string, fields: Record<string, unknown>): boolean {
        const line: Record<string, unknown> = { v: EVENTS_VERSION, type, ...fields, stamp: this.stamp() };
        if (checkEvent(this.grammar, line) !== null) return false;
        const text = `${JSON.stringify(line)}\n`;
        try {
            this.keepUnder(Buffer.byteLength(text));
            appendFileSync(this.file, text, { mode: 0o600 });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * The service opens the gate only while no frame can be received (before its port opens, after it has closed), so a
     * library line can never be one a report caused. Closed, a library line is dropped.
     */
    libraryGate(open: boolean): void { this.gate = open; }

    /** One library line: level and namespace only, never the text; the first of a namespace in a minute. */
    library(level: string, namespace: string): boolean {
        if (!this.gate) return false;
        if (level !== "warning" && level !== "error") return false;
        const ns = this.grammar.namespaces.includes(namespace) ? namespace : "other";
        const now = this.stamp().mono_ms;
        const last = this.libraryAt.get(ns);
        if (last !== undefined && now - last < LIBRARY_WINDOW_MS) return false;
        this.libraryAt.set(ns, now);
        return this.write("library", { level, namespace: ns });
    }

    /**
     * Past the cap the older half of the lines goes (written through a temporary file, synced, renamed). With the hub's keep-all
     * setting on nothing goes: the first time in a process a `data_held` line says so, and the file grows past the cap.
     */
    private keepUnder(adding: number): void {
        if (!existsSync(this.file)) return;
        const size = statSync(this.file).size;
        if (size + adding <= this.maxBytes) return;
        if (this.keepAll()) {
            if (!this.held) {
                appendFileSync(this.file, `${JSON.stringify({ v: EVENTS_VERSION, type: "data_held", path: "events_trim", ruling: "F-0044", stamp: this.stamp() })}\n`, { mode: 0o600 });
                this.held = true;
            }
            return;
        }
        const lines = readFileSync(this.file, "utf8").split("\n").filter((l) => l !== "");
        const kept = lines.slice(Math.ceil(lines.length / 2));
        const tmp = `${this.file}.tmp`;
        writeFileSync(tmp, kept.map((l) => `${l}\n`).join(""), { mode: 0o600 });
        const fd = openSync(tmp, "r+");
        try { fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(tmp, this.file);
    }
}
