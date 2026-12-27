// PLAN.md §28 H3: the radio service's part of a home backup, and its restore onto a fresh data dir.
//
//   backup  the instance's three files on disk, in their closed form (records.ts; SABBATH-RECORDS-CLOSED-1, os #654:
//           herdsman's lastSeen and cached values never reach disk, so never a backup): network.json (PAN, extended PAN, channel, network key),
//           herdsman's coordinator_backup.json (open coordinator backup format: keys, frame counters, the
//           coordinator's device table) and herdsman's database.db (the devices herdsman interviewed). The
//           service never reads core's project data and core never reads these: to core this is opaque bytes.
//   restore onto an instance data dir that holds no network yet, from a backup of the SAME coordinator family
//           (zstack → zstack, ember → ember, deconz → deconz). Before the files are written the frame
//           counters in coordinator_backup.json are advanced by FRAME_COUNTER_MARGIN: the network key's
//           outgoing frame counter, and each device link key's outgoing counter. At the next start herdsman
//           finds the coordinator unconfigured (or holding another network), network.json equal to the backup,
//           and restores the backup into the coordinator (z-stack: +2500 more, deconz: +1000 more, ember: as
//           written). Every device keeps its pairing: a device drops a frame whose counter is not above the
//           last one it accepted, so the counter must move past anything the old coordinator sent after the backup.
//
// Cross-family restore is refused: each family keeps keys and counters in its own NV layout and herdsman 11.1.1
// restores the open coordinator backup only into the family that wrote it (z-stack refuses an EZSP backup and
// ember renames a foreign one aside). Nothing here talks to the coordinator.

import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTERS, type AdapterKind } from "./adapters.js";
import { StateStore } from "./state-store.js";
import { RADIO_FILES } from "./records.js";

export const BACKUP_FORMAT = "noga-radio-backup";
export const BACKUP_VERSION = 1;
/** The instance files a backup carries, as herdsman and init-network name them in the data dir (paths.ts). */
export const BACKUP_FILES = ["network.json", "coordinator_backup.json", "database.db"] as const;
export type BackupFile = (typeof BACKUP_FILES)[number];
/**
 * How far a restore moves each outgoing frame counter past the backup's value. A backup is at most a day old
 * (the daily one) unless the owner restores an older restore point; a busy coordinator sends well under one
 * secured frame a second on average (86,400 a day), so 1,000,000 covers more than eleven such days, and uses
 * 0.023 % of the 32-bit counter. herdsman's own margins (z-stack 2500, deconz 1000, ember 0) come on top.
 */
export const FRAME_COUNTER_MARGIN = 1_000_000;
/** herdsman's ember adapter treats a counter above this as close to wrapping (emberAdapter.js); a restore refuses to go past it. */
export const FRAME_COUNTER_LIMIT = 0xfeeeeeee;
/** A backup larger than this is refused before it is parsed (herdsman's database of a large home is well under 1 MiB). */
export const MAX_BACKUP_BYTES = 16 * 1024 * 1024;

export interface RadioBackup {
    format: typeof BACKUP_FORMAT;
    version: typeof BACKUP_VERSION;
    /** The coordinator family of the instance that made it. */
    adapter: AdapterKind;
    /** herdsman's version when it was made (informational). */
    herdsman: string;
    /** Each file, base64, unchanged. */
    files: Record<BackupFile, string>;
    /** sha256 of each file's bytes, hex. */
    sha256: Record<BackupFile, string>;
}

/** What a restore wrote, without key material (it goes to stdout and the journal). */
export interface RestoreResult {
    data_dir: string;
    adapter: AdapterKind;
    written: BackupFile[];
    pan_id: string;
    channel: number;
    devices: number;
    frame_counter: { backup: number; restored: number; margin: number };
    link_keys_advanced: number;
}

const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/** The instance's three files as a backup; refused when one is missing (the network has not started once, or herdsman never wrote its backup). */
export function readRadioBackup(dataDir: string, adapter: AdapterKind, herdsman: string): { backup: RadioBackup } | { error: string } {
    const files = {} as Record<BackupFile, string>;
    const sums = {} as Record<BackupFile, string>;
    for (const f of BACKUP_FILES) {
        const p = join(dataDir, f);
        if (!existsSync(p)) return { error: `${p} does not exist; nothing to back up yet` };
        const st = lstatSync(p);
        if (!st.isFile() || st.nlink !== 1) return { error: "backup requires regular instance files" };
        const fd = openSync(p, constants.O_RDONLY | constants.O_NOFOLLOW);
        let b: Buffer;
        try {
            const opened = fstatSync(fd);
            if (st.ino !== opened.ino || st.dev !== opened.dev || opened.nlink !== 1) return { error: "instance file changed" };
            b = readFileSync(fd);
        } finally { closeSync(fd); }
        files[f] = b.toString("base64");
        sums[f] = sha(b);
    }
    const checked = consistent(Buffer.from(files["network.json"], "base64"), Buffer.from(files["coordinator_backup.json"], "base64"));
    if ("error" in checked) return { error: `the instance's own files disagree: ${checked.error}` };
    return { backup: { format: BACKUP_FORMAT, version: BACKUP_VERSION, adapter, herdsman, files, sha256: sums } };
}

interface NetworkJson { panID: number; extendedPanID: number[]; networkKey: number[]; channel: number }
interface Unified {
    metadata?: { format?: unknown; version?: unknown };
    pan_id?: unknown; extended_pan_id?: unknown; channel?: unknown; channel_mask?: unknown;
    network_key?: { key?: unknown; frame_counter?: unknown; sequence_number?: unknown };
    devices?: { link_key?: { tx_counter?: unknown } }[];
}

const isBytes = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every((x) => Number.isInteger(x) && x >= 0 && x <= 255);
const isCounter = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xffffffff;

/**
 * network.json and coordinator_backup.json describe the same network, as herdsman's start compares them
 * (z-stack's compareNetworkOptions: PAN id, extended PAN id in either byte order, network key, channel list):
 * otherwise herdsman would form a NEW network from network.json instead of restoring.
 */
export function consistent(networkJson: Buffer, coordinatorBackup: Buffer): { network: NetworkJson; unified: Unified } | { error: string } {
    let net: NetworkJson;
    let u: Unified;
    try { net = JSON.parse(networkJson.toString("utf8")) as NetworkJson; } catch { return { error: "network.json is not JSON" }; }
    try { u = JSON.parse(coordinatorBackup.toString("utf8")) as Unified; } catch { return { error: "coordinator_backup.json is not JSON" }; }
    if (!Number.isInteger(net.panID) || !isBytes(net.extendedPanID, 8) || !isBytes(net.networkKey, 16) || !Number.isInteger(net.channel)) return { error: "network.json lacks panID, extendedPanID (8 bytes), networkKey (16 bytes) or channel" };
    if (u.metadata?.format !== "zigpy/open-coordinator-backup" || u.metadata?.version !== 1) return { error: "coordinator_backup.json is not an open coordinator backup, version 1" };
    if (typeof u.pan_id !== "string" || parseInt(u.pan_id, 16) !== net.panID) return { error: "the PAN id differs" };
    const epan = Buffer.from(net.extendedPanID).toString("hex");
    const uepan = typeof u.extended_pan_id === "string" ? u.extended_pan_id.toLowerCase() : "";
    if (uepan !== epan && uepan !== Buffer.from(net.extendedPanID).reverse().toString("hex")) return { error: "the extended PAN id differs" };
    if (typeof u.network_key?.key !== "string" || u.network_key.key.toLowerCase() !== Buffer.from(net.networkKey).toString("hex")) return { error: "the network key differs" };
    const mask = Array.isArray(u.channel_mask) ? [...(u.channel_mask as number[])].sort((a, b) => a - b) : null;
    if (!mask || mask.length !== 1 || mask[0] !== net.channel) return { error: `the channel list differs (network.json: [${net.channel}], backup: ${JSON.stringify(u.channel_mask)})` };
    if (!isCounter(u.network_key.frame_counter)) return { error: "the network key's frame counter is missing or not a 32-bit integer" };
    return { network: net, unified: u };
}

/** A backup as received (parsed JSON): its shape, its digests, and the family it may be restored onto. */
export function checkRadioBackup(b: unknown, adapter: AdapterKind): { backup: RadioBackup; files: Record<BackupFile, Buffer> } | { error: string } {
    if (!b || typeof b !== "object") return { error: "not a backup object" };
    const o = b as Partial<RadioBackup>;
    // Reject extra files, digests and destination fields even when the three
    // expected files are present and valid (DURABLE-STATE-1 lines 24–26).
    const fixed = (v: unknown, keys: readonly string[]) => v && typeof v === "object" && !Array.isArray(v)
        && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
    if (!fixed(b, ["format", "version", "adapter", "herdsman", "files", "sha256"]) || typeof o.herdsman !== "string"
        || !fixed(o.files, BACKUP_FILES) || !fixed(o.sha256, BACKUP_FILES)) return { error: "unexpected radio backup contents" };
    if (o.format !== BACKUP_FORMAT || o.version !== BACKUP_VERSION) return { error: `not a ${BACKUP_FORMAT} version ${BACKUP_VERSION}` };
    if (typeof o.adapter !== "string" || !(ADAPTERS as readonly string[]).includes(o.adapter)) return { error: `unknown coordinator family ${JSON.stringify(o.adapter)}` };
    if (o.adapter !== adapter) return { error: `the backup is from a ${o.adapter} coordinator and this instance is ${adapter}: a restore needs the same coordinator family (keys and counters are kept in each family's own layout)` };
    const files = {} as Record<BackupFile, Buffer>;
    for (const f of BACKUP_FILES) {
        const t = o.files?.[f];
        if (typeof t !== "string") return { error: `${f} is missing from the backup` };
        const buf = Buffer.from(t, "base64");
        if (o.sha256?.[f] !== sha(buf)) return { error: `${f} does not match its sha256` };
        files[f] = buf;
    }
    const c = consistent(files["network.json"], files["coordinator_backup.json"]);
    if ("error" in c) return { error: `the backup's files disagree: ${c.error}` };
    return { backup: o as RadioBackup, files };
}

/**
 * coordinator_backup.json with the network key's frame counter and every device link key's tx counter moved
 * forward by `margin`; refused when that passes FRAME_COUNTER_LIMIT. The rest of the JSON is kept as it was.
 */
export function advanceFrameCounters(text: string, margin = FRAME_COUNTER_MARGIN): { text: string; from: number; to: number; linkKeys: number } | { error: string } {
    let u: Unified;
    try { u = JSON.parse(text) as Unified; } catch { return { error: "coordinator_backup.json is not JSON" }; }
    const from = u.network_key?.frame_counter;
    if (!isCounter(from)) return { error: "the network key's frame counter is missing or not a 32-bit integer" };
    const to = from + margin;
    if (to > FRAME_COUNTER_LIMIT) return { error: `the network frame counter ${from} + ${margin} passes ${FRAME_COUNTER_LIMIT}: this network needs a new network key, not a restore` };
    u.network_key!.frame_counter = to;
    let linkKeys = 0;
    for (const d of u.devices ?? []) {
        const tx = d.link_key?.tx_counter;
        if (!isCounter(tx)) continue;
        if (tx + margin > FRAME_COUNTER_LIMIT) return { error: `a link key's tx counter ${tx} + ${margin} passes ${FRAME_COUNTER_LIMIT}` };
        d.link_key!.tx_counter = tx + margin;
        linkKeys += 1;
    }
    return { text: JSON.stringify(u, null, 2), from, to, linkKeys };
}

/**
 * Writes a checked backup into `dataDir`, which must hold no network.json and no coordinator_backup.json:
 * a restore never replaces a network. (The machine service moves a freshly formed, empty instance aside first;
 * on labhub nothing calls this.) coordinator_backup.json is written with its counters advanced; network.json last,
 * so a restore cut short leaves no network.json and the service does not start on half a restore.
 */
export function restoreRadioBackup(dataDir: string, raw: unknown, adapter: AdapterKind, margin = FRAME_COUNTER_MARGIN): { result: RestoreResult } | { error: string } {
    const checked = checkRadioBackup(raw, adapter);
    if ("error" in checked) return checked;
    if (lstatSync(dataDir, { throwIfNoEntry: false })?.isSymbolicLink()) return { error: "linked instance directory" };
    for (const f of BACKUP_FILES) {
        if (lstatSync(join(dataDir, f), { throwIfNoEntry: false })?.isSymbolicLink()) return { error: "linked instance file" };
    }
    for (const f of ["network.json", "coordinator_backup.json"] as const) {
        if (existsSync(join(dataDir, f))) return { error: `${join(dataDir, f)} already exists: a restore never replaces a network; nothing written` };
    }
    const adv = advanceFrameCounters(checked.files["coordinator_backup.json"].toString("utf8"), margin);
    if ("error" in adv) return adv;
    const net = JSON.parse(checked.files["network.json"].toString("utf8")) as NetworkJson;
    const devices = (JSON.parse(adv.text) as Unified).devices?.length ?? 0;
    // SABBATH-RECORDS-CLOSED-1: through the state store, in each file's closed form (a restore point made before
    // that release still carries herdsman's lastSeen and cached values: they are dropped here, never written).
    const store = new StateStore({ diskDir: dataDir, files: RADIO_FILES });
    store.writeFile("command", "database.db", checked.files["database.db"]);
    store.writeFile("command", "coordinator_backup.json", Buffer.from(adv.text, "utf8"));
    store.writeFile("command", "network.json", checked.files["network.json"]);
    return {
        result: {
            data_dir: dataDir, adapter, written: ["database.db", "coordinator_backup.json", "network.json"],
            pan_id: "0x" + net.panID.toString(16).padStart(4, "0"), channel: net.channel, devices,
            frame_counter: { backup: adv.from, restored: adv.to, margin }, link_keys_advanced: adv.linkKeys,
        },
    };
}
