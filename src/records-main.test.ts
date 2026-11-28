// SABBATH-RECORDS-CLOSED-1 (os #654): two checks against today's `main` build of the radio service, built here from the
// commit SABBATH-PILOT-SCOPE-1 read (243f109) with the repository's own TypeScript and the same pinned herdsman.
//
//   1. "Which old binaries may run: none" (piece 5): today's build under the NEW unit's environment finds no
//      network.json in NOGA_RADIO_DATA (memory), exits 78 and forms nothing; the directory on disk is byte for byte and
//      stat for stat unchanged, the memory directory stays empty. What it wrote to stdout (its service_start and the
//      error) is what the unit's StandardOutput=null discards.
//   2. "The socket stream is unchanged from main": today's build (old layout) and this build (new layout), fed the same
//      frames by the same fake coordinator, put the same lines on the socket, stamps and paths aside.
//
// Skipped where the repository's history is not present (the published radio source has no .git).

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HELD, MEMBERSHIP, NETWORK, oldDatabase } from "./records.fixtures.js";
import { formDatabase } from "./records.js";

const MAIN_COMMIT = "243f109";
const DIST = fileURLToPath(new URL(".", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HARNESS = join(DIST, "records-harness.fixtures.js");
const WALL0 = Date.parse("2026-11-20T10:00:00Z");

function history(): boolean {
    if (!existsSync(join(ROOT, ".git"))) return false;
    return spawnSync("git", ["-C", ROOT, "cat-file", "-e", `${MAIN_COMMIT}^{commit}`]).status === 0;
}

let built: string | null = null;
/** Today's main radio service, built once: <dir>/packages/radio-service/dist/service.js. */
function mainBuild(): string {
    if (built) return built;
    const dir = mkdtempSync(join(tmpdir(), "noga-radio-main-"));
    const tar = spawnSync("git", ["-C", ROOT, "archive", "--format=tar", MAIN_COMMIT, "packages/radio-service", "tsconfig.base.json"], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(tar.status, 0, String(tar.stderr));
    assert.equal(spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout }).status, 0);
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    const tsc = spawnSync(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", join(dir, "packages", "radio-service", "tsconfig.json")], { encoding: "utf8" });
    assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr);
    built = join(dir, "packages", "radio-service", "dist", "service.js");
    return built;
}

function seed(dir: string): void {
    writeFileSync(join(dir, "network.json"), `${JSON.stringify(NETWORK)}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "database.db"), oldDatabase(), { mode: 0o600 });
}
const stats = (dir: string): string[] => readdirSync(dir).sort().map((f) => {
    const s = statSync(join(dir, f), { bigint: true });
    return `${f} ${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size} ${readFileSync(join(dir, f)).toString("base64")}`;
});

test("today's main build under the new unit: exit 78, no network formed, the directory on disk byte for byte unchanged, nothing in memory", { skip: !history() && "no repository history", timeout: 120_000 }, async () => {
    const service = mainBuild();
    const disk = mkdtempSync(join(tmpdir(), "noga-radio-main-disk-"));
    const mem = mkdtempSync(join("/dev/shm", "noga-radio-main-mem-"));
    const run = mkdtempSync(join("/dev/shm", "noga-radio-main-run-"));
    try {
        seed(disk);
        const before = stats(disk);
        // The new unit's environment (systemd/noga-radio@.service): STATE on disk, DATA in memory.
        const env = { PATH: process.env.PATH, HOME: process.env.HOME, NOGA_RADIO_STATE: disk, NOGA_RADIO_DATA: mem, NOGA_RADIO_SOCKET: join(run, "radio.sock"), NOGA_RADIO_PORT: "/dev/ttyFAKE0", NOGA_RADIO_INSTANCE: "usb0", XDG_RUNTIME_DIR: run };
        const p = spawn(process.execPath, [HARNESS, service, String(WALL0)], { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
        let out = "";
        p.stdout!.on("data", (d: Buffer) => { out += d.toString(); });
        p.stderr!.on("data", (d: Buffer) => { out += d.toString(); });
        const code = await new Promise<number | null>((r) => p.on("exit", r));
        assert.equal(code, 78, "exit 78 (RestartPreventExitStatus): no retry, no network formed");
        assert.deepEqual(stats(disk), before, "the directory on disk: every name, byte, inode, mtime and ctime unchanged");
        assert.deepEqual(readdirSync(mem), [], "nothing in memory");
        const lines = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.deepEqual(lines.map((l) => l.type), ["service_start", "error"], "its only lines (to the unit's closed stdout): the start and 'no network config'");
        assert.match(String(lines[1]!.message), /no network config at \/dev\/shm\//);
    } finally {
        for (const d of [disk, mem, run]) rmSync(d, { recursive: true, force: true });
    }
});

/** One build fed the fixture sequence; its socket stream, normalised (stamps, pids, paths and backup times aside). */
async function streamOf(service: string, env: NodeJS.ProcessEnv, sock: string): Promise<Record<string, unknown>[]> {
    const p = spawn(process.execPath, [HARNESS, service, String(WALL0)], { env, stdio: ["ignore", "ignore", "ignore", "pipe"] });
    const ctl = p.stdio[3] as unknown as NodeJS.ReadWriteStream;
    let buf = "";
    let waiting: ((l: Record<string, unknown>) => void) | null = null;
    ctl.on("data", (d: Buffer) => {
        buf += d.toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) { const l = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>; buf = buf.slice(nl + 1); const w = waiting; waiting = null; w?.(l); }
    });
    const ask = (o: Record<string, unknown>): Promise<Record<string, unknown>> => new Promise((r) => { waiting = r; ctl.write(`${JSON.stringify(o)}\n`); });
    const exited = new Promise<number | null>((r) => p.on("exit", r));
    await new Promise((r) => { waiting = r; });
    const lines: Record<string, unknown>[] = [];
    const c = connect(sock);
    let b = "";
    c.on("data", (d) => { b += d.toString(); let nl: number; while ((nl = b.indexOf("\n")) >= 0) { lines.push(JSON.parse(b.slice(0, nl)) as Record<string, unknown>); b = b.slice(nl + 1); } });
    await new Promise((r) => c.on("connect", r));
    c.write('{"op":"subscribe"}\n');
    for (const n of Object.keys(HELD)) await ask({ op: "feed", name: n, times: 2 });
    for (const n of ["moved", "new_endpoint"]) await ask({ op: "feed", name: n, times: 1 });
    await new Promise((r) => setTimeout(r, 50));
    c.destroy();
    p.kill("SIGTERM");
    await exited;
    const strip = (o: unknown): unknown => {
        if (Array.isArray(o)) return o.map(strip);
        if (!o || typeof o !== "object") return o;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(o)) {
            if (["seq", "mono_ms", "boot_id", "run_id", "pid", "data_dir", "mtime", "path", "size"].includes(k)) continue;
            out[k] = strip(v);
        }
        return out;
    };
    return lines.map((l) => strip(l) as Record<string, unknown>);
}

test("the socket stream is unchanged from main: the same frames give the same lines (stamps and paths aside)", { skip: !history() && "no repository history", timeout: 120_000 }, async () => {
    const mainService = mainBuild();
    const oldDir = mkdtempSync(join(tmpdir(), "noga-radio-stream-old-"));
    const newDisk = mkdtempSync(join(tmpdir(), "noga-radio-stream-disk-"));
    const newMem = mkdtempSync(join("/dev/shm", "noga-radio-stream-mem-"));
    const run = mkdtempSync(join("/dev/shm", "noga-radio-stream-run-"));
    try {
        seed(oldDir);
        seed(newDisk);
        const base = { PATH: process.env.PATH, HOME: process.env.HOME, NOGA_RADIO_PORT: "/dev/ttyFAKE0", XDG_RUNTIME_DIR: run };
        const a = await streamOf(mainService, { ...base, NOGA_RADIO_DATA: oldDir, NOGA_RADIO_SOCKET: join(run, "main.sock") }, join(run, "main.sock"));
        const b = await streamOf(join(DIST, "service.js"), { ...base, NOGA_RADIO_STATE: newDisk, NOGA_RADIO_DATA: newMem, NOGA_RADIO_SOCKET: join(run, "new.sock") }, join(run, "new.sock"));
        assert.ok(a.filter((l) => l.type === "frame").length >= 2 * (Object.keys(HELD).length - 1), "the frames reached main's stream");
        assert.deepEqual(b, a);
        assert.ok(MEMBERSHIP.moved);
    } finally {
        for (const d of [oldDir, newDisk, newMem, run]) rmSync(d, { recursive: true, force: true });
    }
});

test("the way back: today's main build, in its own layout, starts on the closed form and lists every device as before", { skip: !history() && "no repository history", timeout: 120_000 }, async () => {
    const service = mainBuild();
    const dir = mkdtempSync(join(tmpdir(), "noga-radio-back-"));
    const run = mkdtempSync(join("/dev/shm", "noga-radio-back-run-"));
    try {
        writeFileSync(join(dir, "network.json"), `${JSON.stringify(NETWORK)}\n`, { mode: 0o600 });
        writeFileSync(join(dir, "database.db"), formDatabase(Buffer.from(oldDatabase())), { mode: 0o600 });
        const env = { PATH: process.env.PATH, HOME: process.env.HOME, NOGA_RADIO_DATA: dir, NOGA_RADIO_SOCKET: join(run, "radio.sock"), NOGA_RADIO_PORT: "/dev/ttyFAKE0", XDG_RUNTIME_DIR: run };
        const p = spawn(process.execPath, [HARNESS, service, String(WALL0)], { env, stdio: ["ignore", "ignore", "ignore", "pipe"] });
        const exited = new Promise<number | null>((r) => p.on("exit", r));
        const ready = new Promise<string>((r) => (p.stdio[3] as unknown as NodeJS.ReadableStream).on("data", () => r("ready")));
        assert.equal(await Promise.race([ready, exited]), "ready", "main's build starts on the closed form");
        const status = await new Promise<Record<string, unknown>>((resolve) => {
            const c = connect(join(run, "radio.sock"));
            let b = "";
            c.on("connect", () => c.write('{"op":"status"}\n'));
            c.on("data", (d) => { b += d.toString(); const nl = b.indexOf("\n"); if (nl >= 0) { c.destroy(); resolve(JSON.parse(b.slice(0, nl)) as Record<string, unknown>); } });
        });
        const want = oldDatabase().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>).filter((r) => r.type !== "Group").map((r) => [r.ieeeAddr, r.type, r.interviewState]);
        assert.deepEqual((status.devices as { ieee: string; kind: string; interview: string }[]).map((d) => [d.ieee, d.kind, d.interview]), want);
        p.kill("SIGTERM");
        assert.equal(await exited, 0);
    } finally {
        for (const d of [dir, run]) rmSync(d, { recursive: true, force: true });
    }
});
