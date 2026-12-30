// SPDX-License-Identifier: GPL-3.0-or-later
// LOCK-PIN-NOT-KEPT-1 (os #3280): a door code that a lock sends does not leave this service, and stays in no copy that the
// service or the library keeps: no line, no memory of the last lines, no file, no answer.
//
// Every code here is MADE UP and every frame is SYNTHESIZED from the MT, EZSP, deCONZ and ZCL layouts (the fixtures' files):
// test inputs, never evidence of a real lock.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deconzFrame, slipped, u16 } from "./deconz.fixtures.js";
import { KEPT, KEPT_FIELDS } from "./door-lock.js";
import { INCOMING_MESSAGE_HANDLER_FN2_EZSP } from "./ember.fixtures.js";
import { NETWORK, mt, oldDatabase } from "./records.fixtures.js";
import { Subscriber, type StreamLine } from "./subscriber.fixtures.js";
import { tapSlip } from "./tap-deconz.js";
import { tapEzsp } from "./tap-ember.js";
import type { Line, Transport } from "./tap.js";

const DIST = fileURLToPath(new URL(".", import.meta.url));
const STEP_MS = 60_000;
const DOOR_LOCK = 0x0101;

const le16 = (n: number): number[] => [n & 0xff, n >> 8];
const le32 = (n: number): number[] => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return [...b]; };
const ascii = (code: string): number[] => [...Buffer.from(code)];
const packed = (code: string): number[] => [...Buffer.from(code, "hex")];
const digits = (code: string): number[] => [...code].map(Number);
const hex = (b: number[]): string => Buffer.from(b).toString("hex");
const str = (b: number[]): number[] => [b.length, ...b];

let tsn = 0;
const next = (): number => { tsn = (tsn + 1) % 256; return tsn; };
const report = (...records: number[][]): number[] => [0x18, next(), 0x0a, ...records.flat()];
const answer = (...records: number[][]): number[] => [0x18, next(), 0x01, ...records.flat()];
const command = (id: number, ...payload: number[][]): number[] => [0x19, next(), id, ...payload.flat()];
const STATE = [0x00, 0x00, 0x30, 0x01];
const TIME = 0x2f000000;

/** Every way a lock can send a code, the names that the line gives for what is withheld, and what it passes on. */
const WAYS: { name: string; zcl: (code: string) => number[]; fields: string[]; kept?: Record<string, unknown> }[] = [
    { name: "a report of 0x0101, text of digits", zcl: (c) => report([0x01, 0x01, 0x41, ...str(ascii(c))]), fields: ["attribute 0x0101"] },
    { name: "a report of 0x0101, two digits in a byte", zcl: (c) => report([0x01, 0x01, 0x41, ...str(packed(c))]), fields: ["attribute 0x0101"] },
    { name: "a report of 0x0101, a digit in a byte", zcl: (c) => report([0x01, 0x01, 0x41, ...str(digits(c))]), fields: ["attribute 0x0101"] },
    // Its last four digits lie where the next attribute would: a name taken from the frame would tell two of them.
    { name: "a code whose length says too little", zcl: (c) => report([0x01, 0x01, 0x41, 6, ...ascii(c)]), fields: ["attribute 0x0101", "another attribute"] },
    { name: "a code whose length says too much", zcl: (c) => report([0x01, 0x01, 0x41, 60, ...ascii(c)]), fields: ["payload"] },
    { name: "a report of 0x0101, a character string", zcl: (c) => report([0x01, 0x01, 0x42, ...str(ascii(c))]), fields: ["attribute 0x0101"] },
    { name: "a report of 0x0101, a number", zcl: (c) => report([0x01, 0x01, 0x23, ...le32(Number(c))]), fields: ["attribute 0x0101"] },
    { name: "a read answer of 0x0101", zcl: (c) => answer([0x01, 0x01, 0x00, 0x41, ...str(ascii(c))]), fields: ["attribute 0x0101"] },
    { name: "the state, then the code, in one report", zcl: (c) => report(STATE, [0x01, 0x01, 0x41, ...str(ascii(c))]), fields: ["attribute 0x0101"], kept: { attributes_hex: ["00003001"] } },
    { name: "the code, then the state, in one report", zcl: (c) => report([0x01, 0x01, 0x41, ...str(packed(c))], STATE), fields: ["attribute 0x0101"], kept: { attributes_hex: ["00003001"] } },
    { name: "the state and the code in one read answer", zcl: (c) => answer([0x00, 0x00, 0x00, 0x30, 0x01], [0x01, 0x01, 0x00, 0x41, ...str(ascii(c))]), fields: ["attribute 0x0101"], kept: { attributes_hex: ["0000003001"] } },
    { name: "a maker's frame with 0x0101", zcl: (c) => [0x1c, 0x34, 0x12, next(), 0x0a, 0x01, 0x01, 0x41, ...str(ascii(c))], fields: ["payload"] },
    { name: "a maker's frame with an attribute that has a standard number", zcl: (c) => [0x1c, 0x34, 0x12, next(), 0x0a, 0x23, 0x00, 0x23, ...le32(Number(c))], fields: ["payload"] },
    { name: "a standard attribute with a text in it", zcl: (c) => report([0x23, 0x00, 0x41, ...str(ascii(c))]), fields: ["attribute 0x0023"] },
    { name: "the language, with digits in it", zcl: (c) => report([0x21, 0x00, 0x42, ...str(ascii(c))]), fields: ["attribute 0x0021"] },
    { name: "an attribute that the standard does not name", zcl: (c) => report([0x48, 0x00, 0x23, ...le32(Number(c))]), fields: ["another attribute"] },
    { name: "bytes after a report's end", zcl: (c) => report(STATE, ascii(c)), fields: ["payload"] },
    { name: "a log entry (0x04)", zcl: (c) => command(0x04, le16(7), le32(1), [1, 0, 2], le16(3), str(ascii(c))), fields: ["log_entry", "timestamp", "event_type", "source", "event", "pin_code"], kept: { user: 3 } },
    { name: "the answer to Get PIN (0x06)", zcl: (c) => command(0x06, le16(3), [1, 0], str(ascii(c))), fields: ["user_type", "pin_code"], kept: { user: 3, status: 1 } },
    { name: "the answer to Get RFID (0x17)", zcl: (c) => command(0x17, le16(3), [1, 0], str(ascii(c))), fields: ["user_type", "rfid_code"], kept: { user: 3, status: 1 } },
    { name: "an operation event (0x20)", zcl: (c) => command(0x20, [2, 2], le16(3), str(ascii(c)), le32(TIME), str([])), fields: ["pin_code", "event_text"], kept: { source: 2, event: 2, user: 3, lock_time: TIME } },
    { name: "an operation event (0x20) with the code in its free text", zcl: (c) => command(0x20, [2, 2], le16(3), str([]), le32(TIME), str(ascii(c))), fields: ["pin_code", "event_text"], kept: { source: 2, event: 2, user: 3, lock_time: TIME } },
    { name: "an operation event (0x20) that stops after the code", zcl: (c) => command(0x20, [2, 2], le16(3), str(ascii(c))), fields: ["pin_code", "event_text"], kept: { source: 2, event: 2, user: 3 } },
    { name: "an operation event (0x20) that is not of the standard's form", zcl: (c) => command(0x20, [2, 2, 3], ascii(c)), fields: ["payload"] },
    { name: "a programming event (0x21)", zcl: (c) => command(0x21, [0, 2], le16(3), str(ascii(c)), [0, 1], le32(TIME), str([])), fields: ["pin_code", "user_type", "user_status", "event_text"], kept: { source: 0, event: 2, user: 3, lock_time: TIME } },
    { name: "a command that the standard does not name", zcl: (c) => command(0x30, ascii(c)), fields: ["payload"] },
    { name: "an answer to an unlock with more in it than its status", zcl: (c) => command(0x01, [0], ascii(c)), fields: ["payload"] },
    { name: "an unlock with a code in it, sent by a keypad", zcl: (c) => [0x01, next(), 0x01, ...str(ascii(c))], fields: ["payload"] },
    { name: "a default response with more in it", zcl: (c) => [0x18, next(), 0x0b, 0x01, 0x00, ...ascii(c)], fields: ["payload"] },
];
/** Each way has its own code, so a leak names its way. Ten digits: no stamp or count is one of these by chance. */
const codeOf = (i: number): string => String(3915862000 + i);
const NOISE = codeOf(90), DAMAGED = codeOf(91);

/** The code in every form a place could hold it: in clear or two digits in a byte (the same characters as hex); as ASCII, as digits in bytes and as a number, each as hex and as a list. */
function forms(code: string): string[] {
    const n = le32(Number(code));
    return [code, ...[ascii(code), digits(code), n, [...n].reverse()].map(hex), ...[ascii(code), digits(code), packed(code), n].map((b) => b.join(",")), Buffer.from(code).toString("base64").slice(0, 12)];
}
const holds = (text: string, code: string): boolean => forms(code).some((f) => text.toLowerCase().includes(f.toLowerCase()));
/** Which codes are in which places. */
function leaks(places: Map<string, string>): string[] {
    const codes: [string, string][] = [...WAYS.map((w, i): [string, string] => [w.name, codeOf(i)]), ["noise on the port", NOISE], ["a damaged frame", DAMAGED]];
    return codes.flatMap(([name, code]) => [...places].filter(([, text]) => holds(text, code)).map(([place]) => `${name}: ${place}`));
}

// ---- the real service ---------------------------------------------------------------------------------------------------

const ONESTI = { ieee: "0x00158d000c0de101", nwk: 0x6b01, maker: "Onesti Products AS" };
const OTHER = { ieee: "0x00158d000c0de102", nwk: 0x6b02, maker: "_TZ3000_test" };
/** The database of records.fixtures.ts with two locks in it, as the library writes a device after its interview. */
function database(): string {
    const rows = oldDatabase().split("\n");
    const locks = [ONESTI, OTHER].map((l, i) => {
        const d = JSON.parse(rows.find((r) => r.includes('"BI-1"'))!) as Record<string, unknown> & { endpoints: Record<string, Record<string, unknown>> };
        return JSON.stringify({ ...d, id: 20 + i, ieeeAddr: l.ieee, nwkAddr: l.nwk, manufName: l.maker, modelId: `LOCK-${i}`, epList: [11], endpoints: { 11: { ...d.endpoints["1"], epId: 11, devId: 0x000a, inClusterList: [0, 1, 3, DOOR_LOCK] } } });
    });
    return [...rows, ...locks].join("\n");
}

test("the real service with a lock in its network: a code that the lock sends, in every way it can, is in no line, not in the memory of the last lines, in no file and in no answer", { timeout: 4 * STEP_MS }, async () => {
    const disk = mkdtempSync(join(tmpdir(), "noga-radio-lock-disk-"));
    const mem = mkdtempSync(join("/dev/shm", "noga-radio-lock-mem-"));
    const dir = mkdtempSync(join("/dev/shm", "noga-radio-lock-run-"));
    writeFileSync(join(disk, "network.json"), `${JSON.stringify(NETWORK)}\n`, { mode: 0o600 });
    writeFileSync(join(disk, "database.db"), database(), { mode: 0o600 });
    const socket = join(dir, "radio.sock");
    const env = {
        PATH: process.env.PATH, HOME: process.env.HOME, NOGA_RADIO_STATE: disk, NOGA_RADIO_DATA: mem, NOGA_RADIO_SOCKET: socket,
        NOGA_RADIO_PORT: "/dev/ttyFAKE0", XDG_RUNTIME_DIR: dir, NOGA_KEEP_ALL_FILE: join(dir, "no-keep-all.json"),
    };
    const p = spawn(process.execPath, [join(DIST, "records-harness.fixtures.js"), join(DIST, "service.js"), String(Date.parse("2026-12-24T10:00:00Z"))], { env, stdio: ["ignore", "pipe", "pipe", "pipe"] });
    let output = "";
    p.stdout!.on("data", (d: Buffer) => { output += d.toString(); });
    p.stderr!.on("data", (d: Buffer) => { output += d.toString(); });
    const exited = new Promise<number | string | null>((r) => p.on("exit", (code, signal) => r(code ?? signal)));
    const ctl = p.stdio[3] as unknown as NodeJS.ReadWriteStream;
    const said = new Promise<never>((_, reject) => { void exited.then((c) => reject(new Error(`the run exited ${String(c)}: ${output}`))); });
    said.catch(() => undefined);
    /** One line on fd 3; its one answer. */
    const ask = (o: Record<string, unknown> | null): Promise<Record<string, unknown>> => Promise.race([said, new Promise<Record<string, unknown>>((resolve) => {
        ctl.once("data", (d: Buffer) => resolve(JSON.parse(d.toString()) as Record<string, unknown>));
        if (o) ctl.write(`${JSON.stringify(o)}\n`);
    })]);
    const feed = async (lock: { ieee: string; nwk: number }, zcl: number[]): Promise<void> => {
        assert.equal((await ask({ op: "zcl", ieee: lock.ieee, nwk: lock.nwk, endpoint: 11, cluster: DOOR_LOCK, hex: hex(zcl) })).ok, true);
    };
    const subs: Subscriber[] = [];
    const subscribe = (): Subscriber => { const s = Subscriber.subscribe(socket); subs.push(s); return s; };
    try {
        assert.equal((await ask(null)).ready, true);
        const live = subscribe();
        await live.waitFor("network_start", (l) => l.type === "network_start", STEP_MS);
        const rx = (): StreamLine[] => live.lines.filter((l) => l.dir === "rx");
        for (const [i, w] of WAYS.entries()) await feed(ONESTI, w.zcl(codeOf(i)));
        // What a lock tells and NOGA needs: with its bytes, as before.
        const plain: [typeof ONESTI, number[]][] = [
            [ONESTI, report(STATE)], [ONESTI, answer([0x23, 0x00, 0x00, 0x23, ...le32(30)], [0x24, 0x00, 0x00, 0x20, 2])], [ONESTI, report([0x21, 0x00, 0x42, ...str(ascii("en"))])], [ONESTI, answer([0x01, 0x01, 0x86])],
            [ONESTI, report([0x00, 0x01, 0x1b, ...le32(0x02020003)])], [ONESTI, command(0x01, [0])], [ONESTI, [0x18, next(), 0x0b, 0x05, 0x81]],
        ];
        for (const [lock, zcl] of plain) await feed(lock, zcl);
        assert.equal((await ask({ op: "feed", name: "occupancy" })).ok, true);
        // The same attribute 0x0100 at a lock of another maker: what it holds there is not known.
        await feed(OTHER, report([0x00, 0x01, 0x1b, ...le32(0x02020003)]));
        // Bytes that cannot be read as anybody's: noise with a piece of a frame in it, and a frame damaged where its cluster stood.
        assert.equal((await ask({ op: "bytes", hex: hex(ascii(NOISE)) })).ok, true);
        const damaged = mt(0x44, 0x81, [0, 0, ...le16(0x0001), ...le16(ONESTI.nwk), 11, 1, 0, 80, 0, 1, 2, 3, 4, 0, 14, 0x18, 9, 0x0a, 0x01, ...ascii(DAMAGED), ...le16(ONESTI.nwk), 0x1d]);
        damaged[damaged.length - 1]! ^= 0xff;
        assert.equal((await ask({ op: "bytes", hex: damaged.toString("hex") })).ok, true);
        const total = WAYS.length + plain.length + 4;
        await live.waitFor("the last of them", () => rx().length >= total, STEP_MS);

        assert.ok(Number((await ask({ op: "advance", ms: 6 * 60_000 })).fired) >= 1, "the library's five-minute save ran");
        const backup = await new Promise<string>((resolve, reject) => {
            const c = connect(socket);
            let b = "";
            c.on("connect", () => c.write('{"op":"backup_create"}\n'));
            c.on("data", (d) => { b += d.toString(); if (b.includes("\n")) { c.destroy(); resolve(b); } });
            c.on("error", reject);
        });
        assert.equal((JSON.parse(backup) as { ok?: boolean }).ok, true);
        const late = subscribe();
        await late.waitFor("the memory of the last lines", () => late.lines.filter((l) => l.dir === "rx").length >= total, STEP_MS);
        const places = new Map([["the stream", JSON.stringify(live.lines)], ["the memory of the last lines", JSON.stringify(late.lines)], ["the backup's answer", backup]]);
        const files = (d: string, name: string): void => { for (const f of readdirSync(d, { recursive: true, withFileTypes: true })) if (f.isFile()) places.set(`${name}/${f.name}`, readFileSync(join(f.parentPath, f.name), "latin1")); };
        files(mem, "the library's memory");
        files(disk, "the disk");
        const memory = places.get("the library's memory/database.db")!;
        assert.deepEqual([memory.includes(ONESTI.ieee), memory.includes("msOccupancySensing"), memory.includes("closuresDoorLock")], [true, true, false], "the library writes every device's last values to its memory copy, but no lock's");
        p.kill("SIGTERM");
        assert.equal(await exited, 0);
        files(disk, "the disk after a stop");
        places.set("stdout and stderr", output);
        assert.deepEqual(leaks(places), []);

        // Each line says what came, from whom, and the names of what is withheld; never a length and never a digest.
        const lines = rx();
        for (const [i, w] of WAYS.entries()) {
            const l = lines[i]!;
            assert.deepEqual([l.raw_hex, l.raw_withheld, l.door_lock, l.payload_at], [null, { reason: "door_code", fields: w.fields }, w.kept, null], w.name);
            assert.deepEqual([l.type, l.adapter, l.source, l.endpoint, l.cluster, l.cluster_kind, l.lqi], ["frame", "zstack", "0x6b01", 11, DOOR_LOCK, "zcl", 80], w.name);
            const head = w.zcl("0000000000");
            const maker = (head[0]! & 0x04) !== 0;
            assert.deepEqual(l.zcl, {
                frame_type: (head[0]! & 0x03) === 0 ? "global" : "cluster", direction: (head[0]! & 0x08) === 0 ? "client_to_server" : "server_to_client", disable_default_response: (head[0]! & 0x10) !== 0,
                manufacturer_code: maker ? 0x1234 : null, tsn: (l.zcl as { tsn: number }).tsn, command_id: head[maker ? 4 : 2],
            }, `${w.name}: the header's identifiers and nothing of the payload`);
        }
        for (const [i, [, zcl]] of plain.entries()) {
            const l = lines[WAYS.length + i]!;
            assert.ok(String(l.raw_hex).includes(hex(zcl)) && !("raw_withheld" in l) && !("door_lock" in l), `with its bytes: ${hex(zcl)}`);
        }
        const [other, noise, broken] = lines.slice(-3) as [StreamLine, StreamLine, StreamLine];
        assert.deepEqual([other.source, other.raw_hex, other.raw_withheld], ["0x6b02", null, { reason: "door_code", fields: ["attribute 0x0100"] }]);
        assert.deepEqual([noise.type, noise.raw_hex, noise.raw_withheld], ["serial_junk", null, { reason: "door_code", fields: ["bytes"] }]);
        assert.deepEqual([broken.type, broken.adapter, broken.raw_hex, broken.raw_withheld], ["frame", "zstack", null, { reason: "door_code", fields: ["bytes"] }]);
        for (const l of [noise, broken]) assert.deepEqual(["mt", "source", "endpoint", "cluster", "payload_at", "zcl"].filter((k) => k in l), [], "no address: it was read from the same bytes");
    } finally {
        p.kill("SIGKILL");
        for (const s of subs) await s.close(STEP_MS).catch(() => undefined);
        for (const d of [disk, mem, dir]) rmSync(d, { recursive: true, force: true });
    }
});

// ---- the list -----------------------------------------------------------------------------------------------------------

test("nothing is on the list of what is kept without the word why no code can be in it, and the list is the protocol's", (t) => {
    for (const k of [...KEPT, ...KEPT_FIELDS]) assert.match(k.why, /\w+ \w+/, `${k.name}: why can no code be in it?`);
    for (const k of KEPT) assert.ok(k.id <= 0x0047 ? k.maker === undefined : k.maker !== undefined, `attribute 0x${k.id.toString(16)}: the standard's own, or of a maker that is named`);
    assert.equal(KEPT.some((k) => k.id === 0x0101), false, "the attribute that holds the code");
    // The protocol's document is not part of the public source (scripts/export-radio-source.sh).
    const doc = join(DIST, "../../../docs/protocol.md");
    if (!existsSync(doc)) return t.skip("no docs/protocol.md beside this source");
    const told = (row: RegExp): string[] => readFileSync(doc, "utf8").split("\n").filter((l) => row.test(l));
    assert.deepEqual(told(/^\| 0x[0-9a-f]{4} \|/), KEPT.map((k) => `| 0x${k.id.toString(16).padStart(4, "0")} | ${k.name}${k.maker ? ` (locks of ${k.maker} only)` : ""} | ${k.bytes} | ${k.why} |`));
    assert.deepEqual(told(/^\| `[a-z_]+` \| \d \|/), KEPT_FIELDS.map((k) => `| \`${k.name}\` | ${k.bytes} | ${k.why} |`));
});

// ---- the other two adapters' taps ---------------------------------------------------------------------------------------

test("the same rule on a ConBee (deconz) and on an EFR32 (ember) coordinator", () => {
    const port = { listeners: [] as ((b: Buffer) => void)[], prependListener(_: string, cb: (b: Buffer) => void) { this.listeners.push(cb); }, on: () => undefined, write: () => true };
    const lines: Line[] = [];
    tapSlip(port as unknown as Transport, (l) => lines.push(l));
    const queue = { addTail: () => undefined as void } as { addTail(b: { data: Buffer; len: number }): void };
    tapEzsp({ rxQueue: queue, send: () => 0 }, () => 14, (l) => lines.push(l));
    const fixture = [...Buffer.from(INCOMING_MESSAGE_HANDLER_FN2_EZSP, "hex")];
    /** The fixture's frame with a lock's cluster, sender, options and payload in place of its own. */
    const ember = (zcl: number[], options: number[]): void => {
        const f = [...fixture.slice(0, 8), ...le16(DOOR_LOCK), 11, fixture[11]!, ...options, ...fixture.slice(14, 17), ...le16(ONESTI.nwk), ...fixture.slice(19, 35), zcl.length, ...zcl, 0x02];
        queue.addTail({ data: Buffer.from(f), len: f.length });
    };
    for (const [i, w] of WAYS.entries()) {
        const zcl = w.zcl(codeOf(i));
        const asdu = [0x22, 0x02, ...u16(0), 1, 0x02, ...u16(ONESTI.nwk), 11, ...u16(0x0104), ...u16(DOOR_LOCK), ...u16(zcl.length), ...zcl, 0, 0, 90, 0, 0, 0, 0, 0xc4];
        const frame = slipped(deconzFrame(0x17, i, 0, [...u16(asdu.length), ...asdu]));
        for (const cb of port.listeners) cb(frame);
        ember(zcl, fixture.slice(12, 14));
        for (const l of lines.splice(0)) {
            assert.equal(holds(JSON.stringify(l), codeOf(i)), false, `${String(l.adapter)}: ${w.name}`);
            assert.deepEqual([l.source, l.endpoint, l.cluster, l.raw_hex, l.raw_withheld, l.door_lock, l.payload_at], ["0x6b01", 11, DOOR_LOCK, null, { reason: "door_code", fields: w.fields }, w.kept, null], `${String(l.adapter)}: ${w.name}`);
            assert.equal((l.deconz as { frame_length: number | null } | undefined)?.frame_length ?? null, null, "no length");
        }
    }
    // EmberZNet hands a long message over piece by piece (EmberApsOption FRAGMENT, 0x8000), and herdsman does not join them. A later piece
    // begins in the middle, maybe of the code: none of it is read as a header, so two codes give the same line. As a header, the
    // digits 9471 would be a plain "done" from the lock.
    ember([9, 4, 7, 1], le16(0x8100));
    ember([8, 2, 6, 0], le16(0x8100));
    const [one, two] = lines.splice(0) as [Line, Line];
    assert.deepEqual(one, two);
    assert.deepEqual([one.source, one.raw_hex, one.raw_withheld, one.zcl], ["0x6b01", null, { reason: "door_code", fields: ["payload"] }, { error: "zcl header not readable" }]);
});
