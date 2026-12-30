// SPDX-License-Identifier: GPL-3.0-or-later
// A door lock's messages (cluster 0x0101) and the codes in them (LOCK-PIN-NOT-KEPT-1, os #3280; docs/protocol.md, "What a
// door lock sends"). Some locks tell the code that opened the door: in an attribute of the maker's own, or in a command of the
// standard. A code leaves this service in no form: not the code, not its length, not a digest.
//
// The rule is a list of what is KEPT, never of what is dropped. A message goes out with its bytes only when it was read to its
// last byte and everything in it is on the list. Of any other message the line says that it came and was withheld, with the
// names of the fields, and carries what is on the list: a lock's state in the message that also held the code, and the user's
// number, source, event and time of a command. What this file cannot read, it withholds whole.

import type { Line } from "./tap.js";

export const DOOR_LOCK = 0x0101;

/**
 * The attributes whose value goes out: number, name, the most bytes a number may take there (or: letters only), and why no code
 * can be in it. An entry without that word is not an entry (door-lock.test.ts). Each is one of the ZCL's own for this cluster
 * (0x0000 to 0x0047), but the last: it is a maker's own, and goes out for that maker's locks only.
 */
export const KEPT: readonly { id: number; name: string; bytes: number | "letters"; why: string; maker?: string }[] = [
    { id: 0x0000, name: "LockState", bytes: 1, why: "locked, unlocked or not fully locked" },
    { id: 0x0001, name: "LockType", bytes: 1, why: "the kind of bolt" },
    { id: 0x0002, name: "ActuatorEnabled", bytes: 1, why: "yes or no" },
    { id: 0x0003, name: "DoorState", bytes: 1, why: "open, closed, jammed or forced" },
    { id: 0x0004, name: "DoorOpenEvents", bytes: 4, why: "how many times the door was opened" },
    { id: 0x0005, name: "DoorClosedEvents", bytes: 4, why: "how many times the door was closed" },
    { id: 0x0006, name: "OpenPeriod", bytes: 2, why: "for how many minutes the door has been open" },
    { id: 0x0010, name: "NumberOfLogRecordsSupported", bytes: 2, why: "how many log entries there is room for" },
    { id: 0x0011, name: "NumberOfTotalUsersSupported", bytes: 2, why: "how many users there is room for" },
    { id: 0x0012, name: "NumberOfPINUsersSupported", bytes: 2, why: "how many users with a code there is room for" },
    { id: 0x0013, name: "NumberOfRFIDUsersSupported", bytes: 2, why: "how many users with a card there is room for" },
    { id: 0x0014, name: "NumberOfWeekDaySchedulesSupportedPerUser", bytes: 1, why: "how many schedules there is room for" },
    { id: 0x0015, name: "NumberOfYearDaySchedulesSupportedPerUser", bytes: 1, why: "how many schedules there is room for" },
    { id: 0x0016, name: "NumberOfHolidaySchedulesSupported", bytes: 1, why: "how many schedules there is room for" },
    { id: 0x0017, name: "MaxPINCodeLength", bytes: 1, why: "the longest code the lock takes, not how long a code is" },
    { id: 0x0018, name: "MinPINCodeLength", bytes: 1, why: "the shortest code the lock takes, not how long a code is" },
    { id: 0x0019, name: "MaxRFIDCodeLength", bytes: 1, why: "the longest card number the lock takes" },
    { id: 0x001a, name: "MinRFIDCodeLength", bytes: 1, why: "the shortest card number the lock takes" },
    { id: 0x0020, name: "EnableLogging", bytes: 1, why: "yes or no" },
    { id: 0x0021, name: "Language", bytes: "letters", why: "at most three letters, and nothing but letters" },
    { id: 0x0022, name: "LEDSettings", bytes: 1, why: "one setting out of a few" },
    { id: 0x0023, name: "AutoRelockTime", bytes: 4, why: "after how many seconds the lock locks itself" },
    { id: 0x0024, name: "SoundVolume", bytes: 1, why: "one setting out of a few" },
    { id: 0x0025, name: "OperatingMode", bytes: 1, why: "one mode out of a few" },
    { id: 0x0026, name: "SupportedOperatingModes", bytes: 2, why: "flags: which modes the lock has" },
    { id: 0x0027, name: "DefaultConfigurationRegister", bytes: 2, why: "flags: how the lock is set at its own switches" },
    { id: 0x0028, name: "EnableLocalProgramming", bytes: 1, why: "yes or no" },
    { id: 0x0029, name: "EnableOneTouchLocking", bytes: 1, why: "yes or no" },
    { id: 0x002a, name: "EnableInsideStatusLED", bytes: 1, why: "yes or no" },
    { id: 0x002b, name: "EnablePrivacyModeButton", bytes: 1, why: "yes or no" },
    { id: 0x0030, name: "WrongCodeEntryLimit", bytes: 1, why: "after how many wrong codes the lock stops taking any" },
    { id: 0x0031, name: "UserCodeTemporaryDisableTime", bytes: 1, why: "for how many seconds it then takes none" },
    { id: 0x0032, name: "SendPINOverTheAir", bytes: 1, why: "yes or no: whether the lock sends codes" },
    { id: 0x0033, name: "RequirePINforRFOperation", bytes: 1, why: "yes or no" },
    { id: 0x0034, name: "SecurityLevel", bytes: 1, why: "one level out of a few" },
    { id: 0x0040, name: "AlarmMask", bytes: 2, why: "flags: which alarms the lock sends" },
    { id: 0x0041, name: "KeypadOperationEventMask", bytes: 2, why: "flags: which events the lock sends" },
    { id: 0x0042, name: "RFOperationEventMask", bytes: 2, why: "flags: which events the lock sends" },
    { id: 0x0043, name: "ManualOperationEventMask", bytes: 2, why: "flags: which events the lock sends" },
    { id: 0x0044, name: "RFIDOperationEventMask", bytes: 2, why: "flags: which events the lock sends" },
    { id: 0x0045, name: "KeypadProgrammingEventMask", bytes: 2, why: "flags: which events the lock sends" },
    { id: 0x0046, name: "RFProgrammingEventMask", bytes: 2, why: "flags: which events the lock sends" },
    { id: 0x0047, name: "RFIDProgrammingEventMask", bytes: 2, why: "flags: which events the lock sends" },
    { id: 0x0100, name: "LastUse", bytes: 4, maker: "Onesti Products AS", why: "one byte of source, one of action, two of the user's number" },
];

/** The fields of a lock's commands that go out, and why no code can be in them. Only one of these can be kept (`keep` below). */
export const KEPT_FIELDS = [
    { name: "source", bytes: 1, why: "how the lock was used: at the keypad, with a card, by hand or over the air" },
    { name: "event", bytes: 1, why: "what happened, one event out of a few" },
    { name: "user", bytes: 2, why: "the number of the user's place in the lock" },
    { name: "lock_time", bytes: 4, why: "the lock's own clock, in seconds" },
    { name: "status", bytes: 1, why: "whether the user's place is free, in use or switched off" },
] as const;

/** A message's fields by the standard, in order: name and bytes, or a text (a length byte, then so many bytes). */
type Layout = readonly (readonly [name: string, bytes: number | "text"])[];
const USER_CODE = (code: string): Layout => [["user", 2], ["status", 1], ["user_type", 1], [code, "text"]];
/** The commands of a lock that can carry a code (ZCL 7.3.2.17), and the fields of each that are kept. */
const WITH_CODE: Readonly<Record<number, { layout: Layout; keep: readonly (typeof KEPT_FIELDS)[number]["name"][] }>> = {
    0x04: { layout: [["log_entry", 2], ["timestamp", 4], ["event_type", 1], ["source", 1], ["event", 1], ["user", 2], ["pin_code", "text"]], keep: ["user"] },
    0x06: { layout: USER_CODE("pin_code"), keep: ["user", "status"] },
    0x17: { layout: USER_CODE("rfid_code"), keep: ["user", "status"] },
    0x20: { layout: [["source", 1], ["event", 1], ["user", 2], ["pin_code", "text"], ["lock_time", 4], ["event_text", "text"]], keep: ["source", "event", "user", "lock_time"] },
    0x21: { layout: [["source", 1], ["event", 1], ["user", 2], ["pin_code", "text"], ["user_type", 1], ["user_status", 1], ["lock_time", 4], ["event_text", "text"]], keep: ["source", "event", "user", "lock_time"] },
};
/** A lock's other answers, by their length: a status alone; or a user's number and one byte about that user. */
const STATUS_ONLY = new Set([0x00, 0x01, 0x02, 0x03, 0x05, 0x07, 0x08, 0x09, 0x0b, 0x0d, 0x0e, 0x10, 0x11, 0x13, 0x14, 0x16, 0x18, 0x19]);
const USER_AND_BYTE = new Set([0x0a, 0x15]);

/** What the library knows of the network's devices: who made the device at an address, and whether a door lock is among them. */
export interface Locks { maker(source: string | null, ieee: string | null): string | null; any(): boolean }
export const NO_LOCKS: Locks = { maker: () => null, any: () => false };

/** What is withheld of a message (names only), and what is passed on of it. */
interface Withheld { fields: string[]; kept?: Record<string, unknown> }
const WHOLE: Withheld = { fields: ["payload"] };
const REASON = "door_code";

interface Head { type: number; fromLock: boolean; quiet: boolean; maker: number | null; tsn: number; command: number; body: Buffer }
function head(b: Buffer): Head | null {
    const at = ((b[0] ?? 0) & 0x04) !== 0 ? 3 : 1;
    if (b.length < at + 2) return null;
    const control = b[0] as number;
    return { type: control & 0x03, fromLock: (control & 0x08) !== 0, quiet: (control & 0x10) !== 0, maker: at === 3 ? b.readUInt16LE(1) : null, tsn: b[at] as number, command: b[at + 1] as number, body: b.subarray(at + 2) };
}

/** Bytes of a text at `at`: its length byte (0xff: no text) and so many more. */
const textBytes = (b: Buffer, at: number): number => 1 + (b[at] === 0xff ? 0 : (b[at] ?? 0));
/** Types that are one number, flags or yes/no: their bytes. */
function numberBytes(type: number): number | null {
    if (type >= 0x08 && type <= 0x0f) return type - 0x07;
    if (type >= 0x18 && type <= 0x1f) return type - 0x17;
    if (type >= 0x20 && type <= 0x2f) return (type & 0x07) + 1;
    return type === 0x10 || type === 0x30 ? 1 : type === 0x31 ? 2 : null;
}
/** Bytes of a value of `type` at `at`; null when this file does not know the type's length. */
function valueBytes(type: number, b: Buffer, at: number): number | null {
    if (type === 0x41 || type === 0x42) return textBytes(b, at);
    if (type === 0x43 || type === 0x44) return at + 2 > b.length ? 2 : 2 + (b.readUInt16LE(at) === 0xffff ? 0 : b.readUInt16LE(at));
    const other: Record<number, number> = { 0x00: 0, 0x38: 2, 0x39: 4, 0x3a: 8, 0xe0: 4, 0xe1: 4, 0xe2: 4, 0xe8: 2, 0xe9: 2, 0xea: 4, 0xf0: 8, 0xf1: 16 };
    return numberBytes(type) ?? other[type] ?? null;
}

const byId = new Map(KEPT.map((k) => [k.id, k]));
function keeps(id: number, type: number, value: Buffer, maker: string | null): boolean {
    const k = byId.get(id);
    if (!k) return false;
    if (k.maker !== undefined) return maker === k.maker && type === 0x1b;
    if (k.bytes === "letters") return type === 0x42 && /^[A-Za-z]{0,3}$/.test(value.toString("latin1", 1));
    return numberBytes(type) !== null && value.length <= k.bytes;
}
/** An attribute that is not on the list is named by its number only where the number is known: in a message that is not of the standard's form the two bytes could be a piece of the code. */
const known = (id: number): boolean => byId.has(id) || id === 0x0101;
const nameOf = (id: number): string => (known(id) ? `attribute 0x${id.toString(16).padStart(4, "0")}` : "another attribute");

/** The records of a report, or of a read answer (each with a status before its type). */
function attributes(b: Buffer, answer: boolean, maker: string | null): Withheld | null {
    const kept: string[] = [];
    const fields = new Set<string>();
    for (let at = 0; at < b.length;) {
        const from = at;
        if (at + 3 > b.length) return WHOLE;
        const id = b.readUInt16LE(at);
        at += 2;
        const failed = answer && b[at++] !== 0;
        let keep = known(id);
        if (!failed) {
            const type = b[at++];
            const n = type === undefined ? null : valueBytes(type, b, at);
            if (n === null || at + n > b.length) return WHOLE;
            keep = keeps(id, type!, b.subarray(at, at + n), maker);
            at += n;
        }
        if (keep) kept.push(b.subarray(from, at).toString("hex"));
        else fields.add(nameOf(id));
    }
    return fields.size === 0 ? null : { fields: [...fields], ...(kept.length > 0 ? { kept: { attributes_hex: kept } } : {}) };
}

/** A command that can carry a code: its own fields, read by the standard's order; a lock may stop after any of them. */
function withCode(b: Buffer, { layout, keep }: { layout: Layout; keep: readonly string[] }): Withheld {
    const kept: Record<string, unknown> = {};
    let at = 0;
    for (const [name, bytes] of layout) {
        if (at === b.length) break;
        const n = bytes === "text" ? textBytes(b, at) : bytes;
        if (at + n > b.length) return WHOLE;
        if (keep.includes(name)) kept[name] = b.readUIntLE(at, n);
        at += n;
    }
    if (at !== b.length) return WHOLE;
    return { fields: layout.map(([name]) => name).filter((name) => !keep.includes(name)), ...(Object.keys(kept).length > 0 ? { kept } : {}) };
}

/** What of a message on the door lock cluster may not go out; null: everything in it is on the list. */
function judge(h: Head | null, maker: string | null): Withheld | null {
    if (h === null || h.type > 1 || h.maker !== null) return WHOLE;
    const b = h.body;
    if (h.type === 0) {
        if ((h.command === 0x0a || h.command === 0x01) && h.fromLock) return attributes(b, h.command === 0x01, maker);
        // "Done", to a write (0x04) and to a reporting configuration (0x07): a status; and the default response: a command and a status.
        return ((h.command === 0x04 || h.command === 0x07) && b.length === 1) || (h.command === 0x0b && b.length === 2) ? null : WHOLE;
    }
    // Lock, unlock or toggle that a remote sends, without a code.
    if (!h.fromLock) return h.command <= 0x02 && (b.length === 0 || (b.length === 1 && b[0] === 0)) ? null : WHOLE;
    const w = WITH_CODE[h.command];
    if (w) return withCode(b, w);
    return (STATUS_ONLY.has(h.command) && b.length === 1) || (USER_AND_BYTE.has(h.command) && b.length === 3) ? null : WHOLE;
}

/**
 * The line of a frame, as it may leave the service: unchanged, or without its bytes when it came in from a door lock and holds
 * anything that is not on the list. `zcl`: the frame's ZCL bytes, null when it has none.
 *
 * `readable` false: bytes that cannot be read as anybody's (noise, a frame whose check byte is wrong, a payload without its
 * address). They may be a piece of a lock's message, so they are withheld while a door lock is in the network, the address too.
 */
export function passOn(line: Line, zcl: Buffer | null, readable: boolean, locks: Locks): Line {
    if (line.dir !== "rx") return line;
    if (!readable) {
        if (!locks.any()) return line;
        return { type: line.type, dir: line.dir, ...("adapter" in line ? { adapter: line.adapter } : {}), raw_hex: null, raw_withheld: { reason: REASON, fields: ["bytes"] } };
    }
    if (line.cluster !== DOOR_LOCK || line.cluster_kind !== "zcl") return line;
    const h = zcl && head(zcl);
    const w = judge(h, locks.maker(line.source as string | null, line.source_ieee as string | null));
    if (!w) return line;
    return {
        ...line, raw_hex: null, raw_withheld: { reason: REASON, fields: w.fields }, payload_at: null,
        ...(line.deconz ? { deconz: { ...line.deconz, frame_length: null } } : {}),
        zcl: h && h.type <= 1
            ? { frame_type: h.type === 0 ? "global" : "cluster", direction: h.fromLock ? "server_to_client" : "client_to_server", disable_default_response: h.quiet, manufacturer_code: h.maker, tsn: h.tsn, command_id: h.command }
            : { error: "zcl header not readable" },
        ...(w.kept ? { door_lock: w.kept } : {}),
    };
}
