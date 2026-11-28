// The radio service's records on disk (SABBATH-PILOT-SCOPE-1 piece 5; SABBATH-RECORDS-CLOSED-1, os #654).
//
// The invariant: a report received from a device changes no byte that outlives the service's process. herdsman 11.1.1
// keeps, in its database, the time each device was last heard (`lastSeen`) and the last value each endpoint reported
// (`clusters`), and saves them by its five-minute timer, at stop, at every backup and when a device's address changes.
// So herdsman never gets a path on disk (service.ts hands it the memory directory) and what the service saves is this
// file's closed form of each file:
//
//   file                     holds                                                       never holds
//   network.json             PAN id, extended PAN id, network key, channel               any other key
//   database.db              per device: id, type, addresses, maker and model fields,     lastSeen; a cached attribute
//                            the endpoint list with each endpoint's profile, device id,   value (clusters is written {}:
//                            cluster lists, bindings and configured reportings, the       Endpoint.fromDatabaseRecord needs
//                            interview's state, the check-in interval, a Green Power      the key); meta (nothing of the
//                            key, a scheduled OTA; the groups and their members           service or herdsman's own code
//                                                                                        reads it); any key not listed
//   database.db.backup       the same form (herdsman's copy of the database before a      as database.db
//                            network reset)
//   coordinator_backup.json  as herdsman wrote it: keys, frame counters, the             any key not listed, at any level
//                            coordinator's device table, the backup's date, each level   (COORDINATOR_BACKUP_FORM); a
//                            named (COORDINATOR_BACKUP_FORM, REVIEW-663 F2)              listed value not of its form
//                                                                                        refuses the file
//   events.jsonl             the events writer's grammar (events.ts, RADIO_EVENTS)        a line outside it
//
// The frame counters of coordinator_backup.json are outside the invariant, and named so (piece 5, "what the invariant
// does not cover"): the standard makes them advance with every frame the coordinator sends, the acknowledgement of a
// report among them; one running total for the whole network, naming no device and no time.

import type { StoreFile } from "./state-store.js";
import { formEvents, type EventsGrammar } from "./events.js";

/** database.db: the keys of a device entry kept on disk, in herdsman's order (Device.toDatabaseEntry). */
export const DEVICE_KEYS = ["id", "type", "ieeeAddr", "nwkAddr", "manufId", "manufName", "powerSource", "modelId", "epList", "endpoints",
    "appVersion", "stackVersion", "hwVersion", "dateCode", "swBuildId", "zclVersion", "interviewCompleted", "interviewState",
    "checkinInterval", "gpSecurityKey", "scheduledOta"];
/** The keys herdsman serialises that are dropped (the key-list test fails on any key on neither list). */
export const DEVICE_DROPPED = ["meta", "lastSeen"];
/** An endpoint record (Endpoint.toDatabaseRecord). `clusters` is kept as a key, always `{}`. */
export const ENDPOINT_KEYS = ["profId", "epId", "devId", "inClusterList", "outClusterList", "clusters", "binds", "configuredReportings"];
export const ENDPOINT_DROPPED = ["meta"];
/** A binding (set by a command) and a configured reporting (set by a command). */
export const BIND_KEYS = ["cluster", "type", "deviceIeeeAddress", "endpointID", "groupID"];
export const REPORTING_KEYS = ["cluster", "attrId", "minRepIntval", "maxRepIntval", "repChange", "manufacturerCode"];
/** A group entry (Group.toDatabaseRecord) and its members. */
export const GROUP_KEYS = ["id", "type", "groupID", "members"];
export const GROUP_DROPPED = ["meta"];
export const MEMBER_KEYS = ["deviceIeeeAddr", "endpointID"];
/** network.json, in init-network's order. */
export const NETWORK_KEYS = ["panID", "extendedPanID", "networkKey", "channel"];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** The object with only the listed keys, in the object's own order. */
function pick(o: Obj, keys: readonly string[]): Obj {
    const out: Obj = {};
    for (const k of Object.keys(o)) if (keys.includes(k)) out[k] = o[k];
    return out;
}
const pickEach = (v: unknown, keys: readonly string[]): unknown => (Array.isArray(v) ? v.filter(isObj).map((x) => pick(x, keys)) : v);

function formEndpoint(r: unknown): unknown {
    if (!isObj(r)) return r;
    const out = pick(r, ENDPOINT_KEYS);
    out.clusters = {};
    if ("binds" in out) out.binds = pickEach(out.binds, BIND_KEYS);
    if ("configuredReportings" in out) out.configuredReportings = pickEach(out.configuredReportings, REPORTING_KEYS);
    return out;
}

/** One database entry in its closed form, or null when herdsman would not load it (no numeric id). */
export function formEntry(e: unknown): Obj | null {
    if (!isObj(e) || !Number.isFinite(e.id)) return null;
    if (e.type === "Group") {
        const g = pick(e, GROUP_KEYS);
        if ("members" in g) g.members = pickEach(g.members, MEMBER_KEYS);
        return g;
    }
    const d = pick(e, DEVICE_KEYS);
    if (isObj(d.endpoints)) {
        const eps: Obj = {};
        for (const [id, r] of Object.entries(d.endpoints)) eps[id] = formEndpoint(r);
        d.endpoints = eps;
    }
    return d;
}

/**
 * database.db as herdsman reads it (Database.open: one JSON entry a line; a line it cannot parse, or without a numeric
 * id, it ignores), with each entry in its closed form, joined as herdsman's Database.write joins them (no newline last).
 */
export function formDatabase(bytes: Buffer): Buffer {
    const lines: string[] = [];
    for (const row of bytes.toString("utf8").split("\n")) {
        if (!row) continue;
        let e: unknown;
        try { e = JSON.parse(row); } catch { continue; }
        const f = formEntry(e);
        if (f) lines.push(JSON.stringify(f));
    }
    return Buffer.from(lines.join("\n"), "utf8");
}

/** network.json: the four keys, as init-network writes them. Refused when one is missing or of another kind. */
export function formNetwork(bytes: Buffer): Buffer {
    const o = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!isObj(o)) throw new Error("not a JSON object");
    const bytesOf = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every((x) => Number.isInteger(x) && x >= 0 && x <= 255);
    if (!Number.isInteger(o.panID) || !bytesOf(o.extendedPanID, 8) || !bytesOf(o.networkKey, 16) || !Number.isInteger(o.channel)) {
        throw new Error("panID, extendedPanID (8 bytes), networkKey (16 bytes) or channel is missing");
    }
    const out: Obj = {};
    for (const k of NETWORK_KEYS) out[k] = o[k];
    return Buffer.from(`${JSON.stringify(out)}\n`, "utf8");
}

/**
 * One node of a closed form for nested JSON (REVIEW-663 F2): an object with its named fields, an array of one form, or a
 * value with its check. A key not named is dropped at every level, never passed through; a named key whose value fails
 * its check, or a required key that is missing, refuses the whole file (its bytes cannot be brought to the form).
 */
export type Form = { fields: Record<string, Form & { optional?: boolean }> } | { each: Form } | { value: (v: unknown) => boolean; nullable?: boolean };

const hex = (lo: number, hi: number) => (v: unknown): boolean => typeof v === "string" && v.length >= lo && v.length <= hi && /^[0-9a-f]*$/i.test(v);
const int = (lo: number, hi: number) => (v: unknown): boolean => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const U32 = 0xffffffff;

/**
 * coordinator_backup.json, the open coordinator backup as the pinned library writes and reads it (herdsman 11.1.1,
 * `models/backup-storage-unified.d.ts`, `utils/backup.js` toUnifiedBackup and fromUnifiedBackup): every level named. The
 * frame counters (`network_key.frame_counter`, each link key's `rx_counter` and `tx_counter`) are kept: piece 5 names
 * them as outside the invariant. Required are the fields fromUnifiedBackup reads without a guard.
 */
export const COORDINATOR_BACKUP_FORM: Form = {
    fields: {
        metadata: {
            fields: {
                format: { value: (v) => v === "zigpy/open-coordinator-backup" },
                version: { value: (v) => v === 1 },
                // herdsman writes "<package>@<version>"; a restored backup another tool wrote names that tool the same way.
                source: { value: (v) => typeof v === "string" && /^[a-z0-9][a-z0-9._/-]{0,63}@\d{1,4}\.\d{1,4}\.\d{1,6}[0-9A-Za-z.+-]{0,32}$/.test(v), optional: true },
                internal: {
                    fields: {
                        date: { value: (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v), optional: true },
                        znpVersion: { value: int(0, 255), optional: true },
                        ezspVersion: { value: int(0, 255), optional: true },
                    },
                    optional: true,
                },
            },
        },
        stack_specific: {
            fields: {
                zstack: { fields: { tclk_seed: { value: hex(32, 32), optional: true } }, optional: true },
                ezsp: { fields: { hashed_tclk: { value: hex(32, 32), optional: true } }, optional: true },
            },
            optional: true,
        },
        coordinator_ieee: { value: hex(16, 16) },
        pan_id: { value: hex(1, 4) },
        extended_pan_id: { value: hex(16, 16) },
        nwk_update_id: { value: int(0, 255) },
        security_level: { value: int(0, 7) },
        channel: { value: int(11, 26) },
        channel_mask: { each: { value: int(11, 26) } },
        network_key: {
            fields: {
                key: { value: hex(32, 32) },
                sequence_number: { value: int(0, 255) },
                frame_counter: { value: int(0, U32) },
            },
        },
        devices: {
            each: {
                fields: {
                    nwk_address: { value: hex(1, 4), nullable: true },
                    ieee_address: { value: hex(16, 16) },
                    is_child: { value: (v) => typeof v === "boolean", optional: true },
                    link_key: {
                        fields: { key: { value: hex(32, 32) }, rx_counter: { value: int(0, U32) }, tx_counter: { value: int(0, U32) } },
                        optional: true,
                    },
                },
            },
        },
    },
};

/** A value in its closed form (see Form); `at` names the place for a refusal, never the value. */
export function formValue(f: Form, v: unknown, at = "$"): unknown {
    if ("fields" in f) {
        if (!isObj(v)) throw new Error(`${at} is not an object`);
        const out: Obj = {};
        // The object's own order, as the library wrote it, so that its own bytes come back unchanged.
        for (const k of Object.keys(v)) if (Object.hasOwn(f.fields, k)) out[k] = formValue(f.fields[k]!, v[k], `${at}.${k}`);
        for (const [k, sub] of Object.entries(f.fields)) if (!sub.optional && !Object.hasOwn(out, k)) throw new Error(`${at}.${k} is missing`);
        return out;
    }
    if ("each" in f) {
        if (!Array.isArray(v)) throw new Error(`${at} is not a list`);
        return v.map((x, i) => formValue(f.each, x, `${at}[${i}]`));
    }
    if (v === null && f.nullable) return null;
    if (!f.value(v)) throw new Error(`${at} is not of its form`);
    return v;
}

/**
 * coordinator_backup.json in its closed form at every level (COORDINATOR_BACKUP_FORM), written as herdsman writes it
 * (two-space JSON, no newline last). A file that is not an open coordinator backup of version 1, or whose named values
 * are not of their form, is refused: it cannot be brought to the form, and the start or the save that met it refuses.
 */
export function formCoordinatorBackup(bytes: Buffer): Buffer {
    const o = JSON.parse(bytes.toString("utf8")) as unknown;
    if (!isObj(o)) throw new Error("not a JSON object");
    return Buffer.from(JSON.stringify(formValue(COORDINATOR_BACKUP_FORM, o), null, 2), "utf8");
}

/** What error.where may say. */
export const RADIO_WHERE = ["startup", "state_store", "network_start", "stop", "uncaught",
    "op_permit_join", "op_send", "op_leave", "op_forget", "op_zdo", "op_backup_create"] as const;
/** What error.code may say (besides an error class and an errno name). */
export const RADIO_CODES = ["config_adapter", "config_transport", "config_dirs", "no_network", "already_running",
    "memory_not_tmpfs", "dirs", "form_refused", "unknown_file", "disk_write", "not_started", "invalid", "peer_refused",
    "start_failed", "stop_failed", "send_failed", "leave_failed", "forget_failed", "zdo_failed", "backup_failed", "backup_read"] as const;
/** The commands core sends that change something (status and subscribe are reads and write nothing). */
export const RADIO_OPS = ["permit_join", "send", "leave", "forget", "zdo", "backup_create"] as const;
/** herdsman's namespaces a library line may name; any other is written as `other`. */
export const RADIO_NAMESPACES = ["zh:controller", "zh:controller:database", "zh:adapter", "zh:zstack", "zh:zstack:znp",
    "zh:zstack:adapter", "zh:zstack:manager", "zh:ember", "zh:ember:ezsp", "zh:ember:uart:ash", "zh:deconz", "zh:deconz:driver",
    "zh:adapter:discovery", "zh:adapter:serialPort", "zh:adapter:socketPort"] as const;

export const RADIO_EVENTS: EventsGrammar = {
    service: "radio",
    where: RADIO_WHERE,
    codes: RADIO_CODES,
    ops: RADIO_OPS,
    namespaces: RADIO_NAMESPACES,
    adapters: ["zstack", "ember", "deconz"],
};

/** The radio's named files, each with its closed form. The library (herdsman) works on copies of three of them. */
export const RADIO_FILES: StoreFile[] = [
    { name: "network.json", form: formNetwork, library: false },
    { name: "database.db", form: formDatabase, library: true },
    { name: "database.db.backup", form: formDatabase, library: true },
    { name: "coordinator_backup.json", form: formCoordinatorBackup, library: true },
    { name: "events.jsonl", form: (b) => formEvents(RADIO_EVENTS, b), library: false },
];
