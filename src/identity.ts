// §28 H3, ruling D-7 (the Admin, 2026-11-12 14:15): does the coordinator on this instance's port already hold the network a
// backup carries? Read-only, through the radio service, before anything is written:
//
//   PAN id, extended PAN id   the coordinator's NIB (NV 0x0021), parsed by herdsman's own struct
//   network key               NV NWK_ACTIVE_KEY_INFO (0x003A), herdsman's nwkKeyDescriptor; compared in this process only
//   coordinator IEEE          SYS_GET_EXTADDR
//   configured                herdsman's configured flag (0x0060 on Z-Stack 3.x) is 0x55
//
// These are the reads herdsman 11.1.1's own z-stack start makes before it decides to resume a network
// (manager.js determineStrategy: configured, NIB PAN and extended PAN, the active key; adapter-backup.js: getExtAddr).
// When all of them equal the backup's, herdsman's next start of the instance resumes the coordinator's network and
// writes nothing to it: the restore leaves the coordinator untouched (D-7) and only the hub's own instance files and
// core's project are restored. Nothing here writes to the coordinator (only SYS_PING, SYS_VERSION, SYS_GET_EXTADDR,
// SYS_OSAL_NV_LENGTH and SYS_OSAL_NV_READ_EXT are sent).
//
// The network key read from the coordinator never leaves this process: the answer says only whether it matches.
// Built for zstack (the lab's usb0 and eth1, the pilot's network antenna). ember and deconz answer "not read" with the
// reason, and the restore then follows the rule for a coordinator whose network is unknown (machine zigbee.ts).

import { createRequire } from "node:module";
import { MtSplitter } from "./mt.js";
import type { ProbeTransport } from "./probe.js";
import type { BackupFile } from "./backup.js";

const require = createRequire(import.meta.url);

/** NV items, as herdsman 11.1.1 names them (dist/adapter/z-stack/constants/common.js NvItemsIds). */
export const NV = { NIB: 0x0021, NWK_ACTIVE_KEY_INFO: 0x003a, ZNP_HAS_CONFIGURED_ZSTACK3: 0x0060 } as const;

/** What was read of the coordinator. `network_key` stays in this process (never printed, never returned by matchIdentity). */
export interface ZstackIdentity {
    product: number | null;
    configured: boolean;
    pan_id: number | null;
    /** The NIB's extendedPANID as herdsman's struct gives it (herdsman compares it with network.json's bytes as given). */
    extended_pan_id: Buffer | null;
    network_key: Buffer | null;
    /** As herdsman's backup writes coordinator_ieee: the address's bytes most significant first, lowercase hex. */
    coordinator_ieee: string | null;
}

/** The answer of a match, without key material. */
export interface IdentityMatch {
    read: boolean;
    /** true: the coordinator holds the backup's network (every check true); false: it holds another one or none; null: not read. */
    holds_backup_network: boolean | null;
    checks: { configured: boolean; pan_id: boolean; extended_pan_id: boolean; network_key: boolean; coordinator_ieee: boolean } | null;
    /** What the coordinator said, for the screen and the journal: no key. */
    seen: { pan_id: string | null; extended_pan_id: string | null; coordinator_ieee: string | null; configured: boolean } | null;
    why?: string;
}

function mtRequest(cmd0: number, cmd1: number, data: number[] = []): Buffer {
    let fcs = data.length ^ cmd0 ^ cmd1;
    for (const b of data) fcs ^= b;
    return Buffer.from([0xfe, data.length, cmd0, cmd1, ...data, fcs]);
}

function srsp(f: Buffer, cmd0: number, cmd1: number): Buffer | null {
    if (f.length < 5 || f[2] !== cmd0 || f[3] !== cmd1) return null;
    let x = 0;
    for (let i = 1; i < f.length - 1; i++) x ^= f[i] as number;
    return x === f[f.length - 1] ? f.subarray(4, f.length - 1) : null;
}

/** One request, the first SRSP with this command, or null after `ms`. */
function ask(t: ProbeTransport, sp: MtSplitter, cmd0: number, cmd1: number, data: number[], ms: number): Promise<Buffer | null> {
    return new Promise((resolve) => {
        const onData = (chunk: Buffer): void => {
            for (const f of sp.push(chunk).frames) {
                const m = srsp(f, cmd0 | 0x40, cmd1);
                if (m) { done(m); return; }
            }
        };
        const timer = setTimeout(() => done(null), ms);
        const done = (v: Buffer | null): void => { clearTimeout(timer); t.removeListener("data", onData); resolve(v); };
        t.on("data", onData);
        t.write(mtRequest(cmd0, cmd1, data));
    });
}

/** An osal NV item, read as herdsman's AdapterNvMemory.readItem does (SYS_OSAL_NV_LENGTH, then SYS_OSAL_NV_READ_EXT by offset). Null: absent or no answer. */
async function readNv(t: ProbeTransport, sp: MtSplitter, id: number, ms: number): Promise<Buffer | null> {
    const idb = [id & 0xff, id >> 8];
    const len = await ask(t, sp, 0x21, 0x13, idb, ms);
    if (!len || len.length < 2) return null;
    const n = len.readUInt16LE(0);
    if (n === 0) return null;
    const out = Buffer.alloc(n);
    let offset = 0;
    while (offset < n) {
        const r = await ask(t, sp, 0x21, 0x1c, [...idb, offset & 0xff, offset >> 8], ms);
        // SRSP: status, len, value
        if (!r || r.length < 2 || r[0] !== 0x00 || r[1] === 0) return null;
        const v = r.subarray(2, 2 + (r[1] as number));
        v.copy(out, offset);
        offset += v.length;
    }
    return out;
}

/** The identity of a Z-Stack coordinator, read-only. A string: why it could not be read. */
export async function readZstackIdentity(t: ProbeTransport, ms = 1500): Promise<ZstackIdentity | string> {
    const sp = new MtSplitter();
    const ping = await ask(t, sp, 0x21, 0x01, [], ms);
    if (!ping) return `no SRSP to SYS_PING within ${ms} ms`;
    const ver = await ask(t, sp, 0x21, 0x02, [], ms);
    const product = ver && ver.length >= 2 ? (ver[1] as number) : null;
    // Z-Stack 1.2 keeps its key elsewhere (herdsman reads it through SAPI); not built here.
    if (product !== 1 && product !== 2) return product === null ? "no SRSP to SYS_VERSION" : `SYS_VERSION product ${product} is not Z-Stack 3.x: the identity read is built for Z-Stack 3.x only`;
    const ext = await ask(t, sp, 0x21, 0x04, [], ms);
    const S = require("zigbee-herdsman/dist/adapter/z-stack/structs") as {
        nib(b: Buffer): { nwkPanId: number; extendedPANID: Buffer };
        nwkKeyDescriptor(b: Buffer): { key: Buffer };
    };
    const flag = await readNv(t, sp, NV.ZNP_HAS_CONFIGURED_ZSTACK3, ms);
    const nibRaw = await readNv(t, sp, NV.NIB, ms);
    const keyRaw = await readNv(t, sp, NV.NWK_ACTIVE_KEY_INFO, ms);
    let pan: number | null = null;
    let epan: Buffer | null = null;
    let key: Buffer | null = null;
    try { if (nibRaw) { const n = S.nib(nibRaw); pan = n.nwkPanId; epan = Buffer.from(n.extendedPANID); } } catch { /* a NIB of an unknown length: not read */ }
    try { if (keyRaw) key = Buffer.from(S.nwkKeyDescriptor(keyRaw.subarray(0, 17)).key); } catch { /* not read */ }
    return {
        product,
        configured: flag !== null && flag[0] === 0x55,
        pan_id: pan,
        extended_pan_id: epan,
        network_key: key,
        coordinator_ieee: ext && ext.length >= 8 ? Buffer.from(ext.subarray(0, 8)).reverse().toString("hex") : null,
    };
}

interface NetworkJson { panID: number; extendedPanID: number[]; networkKey: number[] }

/**
 * Whether the identity read equals the backup's network (network.json: PAN, extended PAN, key; coordinator_backup.json:
 * the coordinator's IEEE). The extended PAN id is accepted in either byte order, as herdsman's start accepts it.
 * The answer carries no key.
 */
export function matchIdentity(id: ZstackIdentity, files: Pick<Record<BackupFile, Buffer>, "network.json" | "coordinator_backup.json">): IdentityMatch {
    const net = JSON.parse(files["network.json"].toString("utf8")) as NetworkJson;
    const u = JSON.parse(files["coordinator_backup.json"].toString("utf8")) as { coordinator_ieee?: unknown };
    const epan = Buffer.from(net.extendedPanID);
    const checks = {
        configured: id.configured,
        pan_id: id.pan_id !== null && id.pan_id === net.panID,
        extended_pan_id: id.extended_pan_id !== null && (id.extended_pan_id.equals(epan) || id.extended_pan_id.equals(Buffer.from(epan).reverse())),
        network_key: id.network_key !== null && id.network_key.equals(Buffer.from(net.networkKey)),
        coordinator_ieee: id.coordinator_ieee !== null && typeof u.coordinator_ieee === "string" && u.coordinator_ieee.toLowerCase() === id.coordinator_ieee,
    };
    return {
        read: true,
        holds_backup_network: Object.values(checks).every(Boolean),
        checks,
        seen: {
            pan_id: id.pan_id === null ? null : "0x" + id.pan_id.toString(16).padStart(4, "0"),
            extended_pan_id: id.extended_pan_id === null ? null : "0x" + id.extended_pan_id.toString("hex"),
            coordinator_ieee: id.coordinator_ieee === null ? null : "0x" + id.coordinator_ieee,
            configured: id.configured,
        },
    };
}

/** Not read: the family has no identity read here, or the coordinator did not answer. */
export const notRead = (why: string): IdentityMatch => ({ read: false, holds_backup_network: null, checks: null, seen: null, why });

/**
 * The whole read on a real port (the service stopped: the CLI refuses while it answers): one open of the port with
 * herdsman's AdapterTransport, the zstack reads, the port closed. `open` is the probe's transport for tests.
 */
export async function matchCoordinator(
    adapter: string,
    files: Pick<Record<BackupFile, Buffer>, "network.json" | "coordinator_backup.json">,
    open: () => ProbeTransport,
    ms = 1500,
): Promise<IdentityMatch> {
    if (adapter !== "zstack") return notRead(`the identity read is built for zstack coordinators only; this instance is ${adapter}`);
    const t = open();
    try {
        await t.open();
        const id = await readZstackIdentity(t, ms);
        if (typeof id === "string") return notRead(id);
        return matchIdentity(id, files);
    } catch (e) {
        return notRead(`the port did not open: ${(e as Error).message}`);
    } finally {
        try { await t.close(); } catch { /* closed either way */ }
    }
}
