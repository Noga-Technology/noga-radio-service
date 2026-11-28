// SPDX-License-Identifier: MIT
// The state store (SABBATH-PILOT-SCOPE-1 piece 5, layer 2s; SABBATH-RECORDS-CLOSED-1, os #654).
//
// Everything a protocol service keeps on disk, besides its events file, goes through this one module: a named list of
// files for each service, each with a closed form (an allowlist of keys: a key not on it is dropped, never passed
// through). A library works only on copies in the memory directory (a tmpfs: the unit's runtime directory); at every
// start the service empties that directory and rebuilds it from disk. A file on disk is written only
//
//   (a) `start`        at start, to bring an older file to its closed form (and, after the library's own start, a file
//                      that was not on disk at all);
//   (b) `command`      in answer to a command from core;
//   (c) `join_window`  on a pairing's own events while a join window that core opened is open;
//   (d) `stop`         at a clean stop;
//
// and only if its bytes would change. Never on a timer, and never from the handler of a received frame: the trigger is
// named by the caller, and the service's source scan fails on a write outside this module and the events writer.
// The invariant this serves: a report received from a device changes no byte that outlives the service's process.
//
// LABHUB-KEEP-ALL-1 (#907; FIX-908, #913; the Admin's ruling F-0044 of 2026-11-25): with the hub's keep-all setting on (the
// file $NOGA_KEEP_ALL_FILE, by default ~/.config/noga/keep-all.json, present), no byte that lies on disk is lost: before a
// named file is rewritten (its closed form at start, a save at a trigger, a command-line write) and before a cut-short
// write's leftover is removed, its bytes are copied whole into the protected archive beside the store,
// `<disk>/keep-all.archive/<name>.<sha256>`, with one line in `keep-all.archive/index.jsonl`. The active file is then
// written as before, so the closed form and every removal (a device left or forgotten) stay in force: nothing reads the
// archive back, and nothing in NOGA deletes it. A copy that cannot be made refuses the write before it starts. Absent
// (every hub in a home), as before: nothing is copied.
//
// This file is self-contained (node only): the radio service carries a byte-identical copy (its source is published
// alone and its release installs no workspace package), which its test compares with this one.

import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";
import { keepAllFile } from "./events.js";

export const TRIGGERS = ["start", "command", "join_window", "stop"] as const;
export type Trigger = (typeof TRIGGERS)[number];

/** statfs f_type of the filesystems that are memory: tmpfs and ramfs (linux/magic.h). */
export const MEMORY_FS = { tmpfs: 0x01021994, ramfs: 0x858458f6 } as const;

export interface StoreFile {
    /** The file's name in the service's directory on disk (and, for a library's file, in the memory directory). */
    name: string;
    /** The closed form: the bytes as they may lie on disk. Throws when the bytes cannot be brought to it. */
    form(bytes: Buffer): Buffer;
    /** The library works on a copy of it in the memory directory; the service itself never writes it there. */
    library: boolean;
}

export class StoreError extends Error {
    constructor(readonly code: "dirs" | "memory_not_tmpfs" | "form_refused" | "unknown_file" | "trigger" | "exists" | "no_memory", message: string) {
        super(message);
    }
}

export interface OpenResult {
    /** Files on disk rewritten to their closed form at this start. */
    migrated: string[];
    /** The store's own temporary files a cut-short write left (`<name>.tmp`, `<name>.tmp.<anything>`), removed. */
    removed: string[];
    /** Regular files on disk that are not on the service's list: left as they are, and reported. */
    unknown: string[];
    /** The library's files copied to memory. */
    copied: string[];
    /** With the hub's keep-all setting on: the files on disk whose bytes were copied to the archive before this start changed them. */
    archived: string[];
}

/** LABHUB-KEEP-ALL-1 (FIX-908): the protected archive, a directory beside the store's files (a dot in its name: never an instance id). */
export const KEEP_ARCHIVE = "keep-all.archive";

/** One copy into the archive. */
export interface Preserved {
    /** The file's name in the directory. */
    name: string;
    /** The archive entry's path. */
    archived: string;
    sha256: string;
    bytes: number;
    /** False when an entry with these bytes was already in the archive (kept as it was). */
    fresh: boolean;
    /** What was about to change the file (a trigger, or `leftover`). */
    why: string;
}

/** Whether the hub's keep-all setting is on now (read at every use). */
export function keepAllOn(): boolean {
    return existsSync(keepAllFile());
}

/**
 * LABHUB-KEEP-ALL-1 (FIX-908): the bytes of `dir/name`, copied whole into `dir/keep-all.archive/<name>.<sha256>` (0600 in a
 * 0700 directory: written to a unique temporary file, synced, then linked in, so an entry is never half there; an entry with
 * the same bytes is kept as it is) and one line appended to `keep-all.archive/index.jsonl` (when, what, why). Null when there
 * is no such file. Throws when the copy cannot be made: the caller then does not change the file.
 */
export function preserveFile(dir: string, name: string, why: string, now: () => Date = () => new Date()): Preserved | null {
    const src = join(dir, name);
    if (!existsSync(src)) return null;
    const bytes = readFileSync(src);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const archive = join(dir, KEEP_ARCHIVE);
    mkdirSync(archive, { recursive: true, mode: 0o700 });
    const entry = join(archive, `${name}.${sha256}`);
    let fresh = false;
    if (!existsSync(entry)) {
        const tmp = join(archive, `.${name}.${sha256}.tmp.${randomUUID()}`);
        const fd = openSync(tmp, "wx", 0o600);
        try {
            try {
                let off = 0;
                while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            try { linkSync(tmp, entry); fresh = true; } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
            }
        } finally {
            unlinkSync(tmp);
        }
    }
    const line = Buffer.from(`${JSON.stringify({ v: 1, at: now().toISOString(), file: name, sha256, bytes: bytes.length, why, entry: `${name}.${sha256}`, fresh })}\n`, "utf8");
    const ix = openSync(join(archive, "index.jsonl"), "a", 0o600);
    try {
        let off = 0;
        while (off < line.length) off += writeSync(ix, line, off, line.length - off);
        fsyncSync(ix);
    } finally {
        closeSync(ix);
    }
    const d = openSync(archive, "r");
    try { fsyncSync(d); } finally { closeSync(d); }
    return { name, archived: entry, sha256, bytes: bytes.length, fresh, why };
}

/** Whether `p` is inside `dir` (or is it). */
function within(dir: string, p: string): boolean {
    const r = relative(dir, p);
    return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/** The directory's filesystem is memory (tmpfs or ramfs). */
export function onMemory(dir: string): boolean {
    try {
        const t = statfsSync(dir).type;
        return t === MEMORY_FS.tmpfs || t === MEMORY_FS.ramfs;
    } catch {
        return false;
    }
}

/** write, fsync, rename over the file, fsync the directory: a cut-short write leaves the old file and `<name>.tmp`. */
function writeAtomic(dir: string, name: string, bytes: Buffer, exclusive = false): void {
    const path = join(dir, name);
    // An exclusive initializer owns a unique temporary inode. link() publishes it only if the destination is absent.
    const tmp = exclusive ? `${path}.tmp.${randomUUID()}` : `${path}.tmp`;
    const fd = openSync(tmp, exclusive ? "wx" : "w", 0o600);
    try {
        try {
            let off = 0;
            while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        if (exclusive) {
            try { linkSync(tmp, path); } catch (e) {
                if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new StoreError("exists", `${path} already exists`);
                throw e;
            }
        } else {
            renameSync(tmp, path);
        }
    } finally {
        if (exclusive) unlinkSync(tmp);
    }
    const d = openSync(dir, "r");
    try { fsyncSync(d); } finally { closeSync(d); }
}

export class StateStore {
    readonly diskDir: string;
    readonly memoryDir: string | null;
    private readonly files: Map<string, StoreFile>;
    /** Names another writer of this module set keeps in the directory on disk (the events file). */
    private readonly others: Set<string>;
    /** LABHUB-KEEP-ALL-1 (FIX-908): whether the hub's keep-all setting is on (read before every change on disk). */
    private readonly keepAll: () => boolean;
    /** Told, after the operation that made them, of the copies made into the archive (none when the setting is off). */
    private readonly onPreserved: ((p: Preserved[]) => void) | null;

    constructor(o: { diskDir: string; memoryDir?: string | null; files: StoreFile[]; others?: string[]; keepAll?: () => boolean; onPreserved?: (p: Preserved[]) => void }) {
        if (!isAbsolute(o.diskDir)) throw new StoreError("dirs", "the directory on disk must be an absolute path");
        if (o.memoryDir != null && !isAbsolute(o.memoryDir)) throw new StoreError("dirs", "the memory directory must be an absolute path");
        this.diskDir = o.diskDir;
        this.memoryDir = o.memoryDir ?? null;
        this.files = new Map(o.files.map((f) => [f.name, f]));
        this.others = new Set(o.others ?? []);
        this.keepAll = o.keepAll ?? keepAllOn;
        this.onPreserved = o.onPreserved ?? null;
        for (const n of [...this.files.keys(), ...this.others]) if (n.includes("/") || n.includes(sep) || n.endsWith(".tmp")) throw new StoreError("dirs", `not a plain file name: ${n}`);
    }

    /** The named files, in their order. */
    names(): string[] { return [...this.files.keys(), ...this.others]; }

    diskPath(name: string): string {
        if (!this.files.has(name) && !this.others.has(name)) throw new StoreError("unknown_file", `${name} is not on the list`);
        return join(this.diskDir, name);
    }

    /** Where the library finds its copy. Only a library's file has one. */
    memoryPath(name: string): string {
        const f = this.files.get(name);
        if (!f || !f.library) throw new StoreError("unknown_file", `${name} is not a library's file`);
        if (this.memoryDir === null) throw new StoreError("no_memory", "this store has no memory directory");
        return join(this.memoryDir, name);
    }

    /** The two directories are distinct, neither holds the other, and the memory one is memory. */
    private checkDirs(): { disk: string; memory: string } {
        if (this.memoryDir === null) throw new StoreError("no_memory", "this store has no memory directory");
        mkdirSync(this.diskDir, { recursive: true, mode: 0o700 });
        mkdirSync(this.memoryDir, { recursive: true, mode: 0o700 });
        const disk = realpathSync(this.diskDir);
        const memory = realpathSync(this.memoryDir);
        if (within(disk, memory) || within(memory, disk)) throw new StoreError("dirs", "the memory directory and the directory on disk overlap");
        if (!onMemory(memory)) throw new StoreError("memory_not_tmpfs", "the memory directory is not on tmpfs or ramfs");
        return { disk, memory };
    }

    /**
     * At start (trigger a): the store's own leftovers removed, every named file on disk brought to its closed form
     * (written only when its bytes change), the memory directory emptied and the library's files copied into it.
     */
    open(): OpenResult {
        const { memory } = this.checkDirs();
        const out: OpenResult = { migrated: [], removed: [], unknown: [], copied: [], archived: [] };
        const kept: Preserved[] = [];
        const named = new Set(this.names());
        for (const e of readdirSync(this.diskDir).sort()) {
            const st = lstatSync(join(this.diskDir, e));
            if (!st.isFile()) continue;
            if (named.has(e)) continue;
            const own = [...named].some((n) => e === `${n}.tmp` || e.startsWith(`${n}.tmp.`));
            if (own) {
                if (this.keepAll()) { kept.push(preserveFile(this.diskDir, e, "leftover")!); out.archived.push(e); }
                unlinkSync(join(this.diskDir, e));
                out.removed.push(e);
            } else {
                out.unknown.push(e);
            }
        }
        for (const f of this.files.values()) {
            const p = join(this.diskDir, f.name);
            if (!existsSync(p)) continue;
            const raw = readFileSync(p);
            let closed: Buffer;
            try { closed = f.form(raw); } catch (e) { throw new StoreError("form_refused", `${f.name} cannot be brought to its closed form: ${(e as Error).message}`); }
            if (!closed.equals(raw)) {
                if (this.keepAll()) { kept.push(preserveFile(this.diskDir, f.name, "start")!); out.archived.push(f.name); }
                writeAtomic(this.diskDir, f.name, closed);
                out.migrated.push(f.name);
            }
        }
        for (const e of readdirSync(memory)) rmSync(join(memory, e), { recursive: true, force: true });
        for (const f of this.files.values()) {
            if (!f.library) continue;
            const p = join(this.diskDir, f.name);
            if (!existsSync(p)) continue;
            writeAtomic(memory, f.name, readFileSync(p));
            out.copied.push(f.name);
        }
        this.told(kept);
        return out;
    }

    /** The copies an operation made, to the service (after the operation, so a line it writes is not part of a file being rewritten). */
    private told(kept: Preserved[]): void {
        if (kept.length > 0) this.onPreserved?.(kept);
    }

    /**
     * Saves the library's copies to disk in their closed form, at one of the four triggers; a file is written only when
     * its closed bytes differ from the disk's. `onlyAbsent`: only files that are not on disk yet (after the library's
     * own start). Returns the names written.
     */
    persist(trigger: Trigger, o: { onlyAbsent?: boolean } = {}): string[] {
        if (!(TRIGGERS as readonly string[]).includes(trigger)) throw new StoreError("trigger", `not a trigger: ${String(trigger)}`);
        if (this.memoryDir === null) throw new StoreError("no_memory", "this store has no memory directory");
        const written: string[] = [];
        const kept: Preserved[] = [];
        try {
            for (const f of this.files.values()) {
                if (!f.library) continue;
                const m = join(this.memoryDir, f.name);
                if (!existsSync(m)) continue;
                const d = join(this.diskDir, f.name);
                const onDisk = existsSync(d);
                if (o.onlyAbsent && onDisk) continue;
                const closed = f.form(readFileSync(m));
                if (onDisk && readFileSync(d).equals(closed)) continue;
                if (onDisk && this.keepAll()) kept.push(preserveFile(this.diskDir, f.name, trigger)!);
                writeAtomic(this.diskDir, f.name, closed);
                written.push(f.name);
            }
        } finally {
            this.told(kept);
        }
        return written;
    }

    /**
     * One named file written on disk in its closed form, at a trigger (the command-line tools: a network's keys, a
     * restore). `exclusive`: refused when the file exists. Returns false when the bytes were already there.
     */
    writeFile(trigger: Trigger, name: string, bytes: Buffer, o: { exclusive?: boolean } = {}): boolean {
        if (!(TRIGGERS as readonly string[]).includes(trigger)) throw new StoreError("trigger", `not a trigger: ${String(trigger)}`);
        const f = this.files.get(name);
        if (!f) throw new StoreError("unknown_file", `${name} is not on the list`);
        mkdirSync(this.diskDir, { recursive: true, mode: 0o700 });
        const p = join(this.diskDir, name);
        if (o.exclusive && existsSync(p)) throw new StoreError("exists", `${p} already exists`);
        let closed: Buffer;
        try { closed = f.form(bytes); } catch (e) { throw new StoreError("form_refused", `${name} cannot be brought to its closed form: ${(e as Error).message}`); }
        if (!o.exclusive && existsSync(p) && readFileSync(p).equals(closed)) return false;
        const kept = !o.exclusive && existsSync(p) && this.keepAll() ? [preserveFile(this.diskDir, name, trigger)!] : [];
        writeAtomic(this.diskDir, name, closed, o.exclusive);
        this.told(kept);
        return true;
    }

    /** At a clean stop, after `persist("stop")`: the memory directory emptied, so nothing of the run outlives it there. */
    clearMemory(): void {
        if (this.memoryDir === null || !existsSync(this.memoryDir)) return;
        for (const e of readdirSync(this.memoryDir)) rmSync(join(this.memoryDir, e), { recursive: true, force: true });
    }

    /** What lies on disk now: the named files present, and every other regular file. */
    listDisk(): { named: string[]; unknown: string[] } {
        const named = new Set(this.names());
        const out = { named: [] as string[], unknown: [] as string[] };
        if (!existsSync(this.diskDir)) return out;
        for (const e of readdirSync(this.diskDir).sort()) {
            if (!lstatSync(join(this.diskDir, e)).isFile()) continue;
            (named.has(e) ? out.named : out.unknown).push(e);
        }
        return out;
    }
}
