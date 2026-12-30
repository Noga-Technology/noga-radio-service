// §28 H3: the radio service's part of a home backup (backup.ts), and a restore onto a fresh data dir that
// herdsman 11.1.1's own z-stack start code then restores into a coordinator.
//
// The keys below are test values made up for this file; no real network's key is in the repository.
// The coordinator is a request-level fake of Z-Stack's MT SYS/NV commands: its SYS_VERSION answer is the lab
// dongle's recorded one (docs/evidence/w1/session-1.jsonl line 8: product 1 = Z-Stack 3.x.0, revision 20210708);
// its NV is what a factory-fresh CC2652 holds as herdsman's own structs lay it out (no recording of a fresh
// dongle's NV exists in the repository).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, unlinkSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRAME_COUNTER_LIMIT, FRAME_COUNTER_MARGIN, advanceFrameCounters, checkRadioBackup, readRadioBackup, restoreRadioBackup, type RadioBackup } from "./backup.js";

const require = createRequire(import.meta.url);
(require("zigbee-herdsman") as typeof import("zigbee-herdsman")).setLogger({ debug: () => undefined, info: () => undefined, warning: () => undefined, error: () => undefined });

const KEY = [0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe];
const EPAN = [0xdd, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77];
const NETWORK = { panID: 0x1a2b, extendedPanID: EPAN, networkKey: KEY, channel: 15 };
const COUNTER = 123_456;

function unified(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        metadata: { format: "zigpy/open-coordinator-backup", version: 1, source: "zigbee-herdsman@11.1.1", internal: { date: "2026-11-12T00:00:00.000Z", znpVersion: 1 } },
        stack_specific: { zstack: { tclk_seed: "00112233445566778899aabbccddeeff" } },
        coordinator_ieee: "00124b0000c0ffee",
        pan_id: "1a2b",
        extended_pan_id: Buffer.from(EPAN).toString("hex"),
        nwk_update_id: 0,
        security_level: 5,
        channel: 15,
        channel_mask: [15],
        network_key: { key: Buffer.from(KEY).toString("hex"), sequence_number: 0, frame_counter: COUNTER },
        devices: [
            { nwk_address: "2d9b", ieee_address: "a8d4275efe81f68c", is_child: false, link_key: { key: "5a6967426565416c6c69616e63653039", rx_counter: 0, tx_counter: 40 } },
            { nwk_address: "5c01", ieee_address: "0102030405060708", is_child: true },
        ],
        ...over,
    };
}

function dataDir(files: { network?: unknown; coordinator?: unknown; database?: string } = {}): string {
    const d = mkdtempSync(join(tmpdir(), "noga-radio-backup-"));
    writeFileSync(join(d, "network.json"), JSON.stringify(files.network ?? NETWORK) + "\n");
    writeFileSync(join(d, "coordinator_backup.json"), JSON.stringify(files.coordinator ?? unified(), null, 2));
    writeFileSync(join(d, "database.db"), files.database ?? '{"id":1,"type":"Coordinator","ieeeAddr":"0x00124b0000c0ffee","nwkAddr":0}\n{"id":2,"type":"Router","ieeeAddr":"0xa8d4275efe81f68c","nwkAddr":11675,"interviewState":"SUCCESSFUL"}');
    return d;
}

function made(): RadioBackup {
    const r = readRadioBackup(dataDir(), "zstack", "11.1.1");
    assert.ok("backup" in r, JSON.stringify(r));
    return r.backup;
}

test("a backup carries the three instance files unchanged, with their digests and the coordinator family", () => {
    const d = dataDir();
    const r = readRadioBackup(d, "zstack", "11.1.1");
    assert.ok("backup" in r);
    assert.equal(r.backup.format, "noga-radio-backup");
    assert.equal(r.backup.adapter, "zstack");
    for (const f of ["network.json", "coordinator_backup.json", "database.db"] as const) {
        assert.deepEqual(Buffer.from(r.backup.files[f], "base64"), readFileSync(join(d, f)), f);
        assert.match(r.backup.sha256[f], /^[0-9a-f]{64}$/);
    }
});

test("no backup before the network has started once, or when the instance's files disagree", () => {
    const d = mkdtempSync(join(tmpdir(), "noga-radio-backup-"));
    assert.match((readRadioBackup(d, "zstack", "11.1.1") as { error: string }).error, /does not exist; nothing to back up yet/);
    assert.match((readRadioBackup(dataDir({ network: { ...NETWORK, channel: 20 } }), "zstack", "11.1.1") as { error: string }).error, /disagree: the channel list differs/);
    assert.match((readRadioBackup(dataDir({ network: { ...NETWORK, networkKey: [...KEY].reverse() } }), "zstack", "11.1.1") as { error: string }).error, /network key differs/);
    // The extended PAN id is accepted in either byte order, as herdsman's lenient comparison does.
    assert.ok("backup" in readRadioBackup(dataDir({ network: { ...NETWORK, extendedPanID: [...EPAN].reverse() } }), "zstack", "11.1.1"));
});

test("restore: refused for another coordinator family, a tampered file, or a data dir that holds a network", () => {
    const b = made();
    assert.match((checkRadioBackup(b, "ember") as { error: string }).error, /from a zstack coordinator and this instance is ember: a restore needs the same coordinator family/);
    const tampered = { ...b, files: { ...b.files, "database.db": Buffer.from("{}\n").toString("base64") } };
    assert.match((checkRadioBackup(tampered, "zstack") as { error: string }).error, /database\.db does not match its sha256/);
    assert.match((checkRadioBackup({ ...b, version: 2 }, "zstack") as { error: string }).error, /not a noga-radio-backup version 1/);
    const busy = dataDir();
    assert.match((restoreRadioBackup(busy, b, "zstack") as { error: string }).error, /already exists: a restore never replaces a network; nothing written/);
});

test("frame counters: the network key's and every link key's outgoing counter move forward by the margin; past the limit is refused", () => {
    const a = advanceFrameCounters(JSON.stringify(unified()));
    assert.ok(!("error" in a));
    assert.equal(a.from, COUNTER);
    assert.equal(a.to, COUNTER + FRAME_COUNTER_MARGIN);
    assert.equal(a.linkKeys, 1, "the device without a link key is left alone");
    const u = JSON.parse(a.text) as { network_key: { frame_counter: number }; devices: { link_key?: { tx_counter: number; rx_counter: number } }[] };
    assert.equal(u.network_key.frame_counter, COUNTER + FRAME_COUNTER_MARGIN);
    assert.equal(u.devices[0]!.link_key!.tx_counter, 40 + FRAME_COUNTER_MARGIN);
    assert.equal(u.devices[0]!.link_key!.rx_counter, 0, "incoming counters are not touched");
    const near = advanceFrameCounters(JSON.stringify(unified({ network_key: { key: Buffer.from(KEY).toString("hex"), sequence_number: 0, frame_counter: FRAME_COUNTER_LIMIT - 10 } })));
    assert.match((near as { error: string }).error, /passes 4277071598: this network needs a new network key, not a restore/);
});

test("restore onto a fresh data dir: files written 0600, network.json last, counters advanced, nothing else changed", () => {
    const b = made();
    const fresh = join(mkdtempSync(join(tmpdir(), "noga-radio-fresh-")), "usb0");
    const r = restoreRadioBackup(fresh, b, "zstack");
    assert.ok("result" in r, JSON.stringify(r));
    assert.deepEqual(r.result.written, ["database.db", "coordinator_backup.json", "network.json"]);
    assert.deepEqual(r.result.frame_counter, { backup: COUNTER, restored: COUNTER + FRAME_COUNTER_MARGIN, margin: FRAME_COUNTER_MARGIN });
    assert.equal(r.result.pan_id, "0x1a2b");
    assert.equal(r.result.devices, 2);
    assert.ok(!JSON.stringify(r.result).includes(Buffer.from(KEY).toString("hex")), "the result carries no key");
    for (const f of ["network.json", "coordinator_backup.json", "database.db"]) assert.equal(statSync(join(fresh, f)).mode & 0o777, 0o600, f);
    assert.deepEqual(readFileSync(join(fresh, "network.json")), Buffer.from(b.files["network.json"], "base64"));
    assert.deepEqual(readFileSync(join(fresh, "database.db")), Buffer.from(b.files["database.db"], "base64"));
    assert.ok(!existsSync(join(fresh, "coordinator_backup.json.tmp")));
});

test("os #654: a restore point made before the closed form (herdsman's lastSeen, a cached value, meta) is restored in the closed form", () => {
    const old = '{"id":1,"type":"Coordinator","ieeeAddr":"0x00124b0000c0ffee","nwkAddr":0,"lastSeen":1763800000000}\n'
        + '{"id":2,"type":"EndDevice","ieeeAddr":"0x00124b0029aa0502","nwkAddr":27138,"endpoints":{"1":{"epId":1,"clusters":{"msOccupancySensing":{"attributes":{"occupancy":1}}},"meta":{}}},"meta":{"configured":1},"lastSeen":1763800001000}';
    const r = readRadioBackup(dataDir({ database: old }), "zstack", "11.1.1");
    assert.ok("backup" in r);
    const fresh = join(mkdtempSync(join(tmpdir(), "noga-radio-fresh-")), "usb0");
    assert.ok("result" in restoreRadioBackup(fresh, r.backup, "zstack"));
    assert.equal(readFileSync(join(fresh, "database.db"), "utf8"),
        '{"id":1,"type":"Coordinator","ieeeAddr":"0x00124b0000c0ffee","nwkAddr":0}\n{"id":2,"type":"EndDevice","ieeeAddr":"0x00124b0029aa0502","nwkAddr":27138,"endpoints":{"1":{"epId":1,"clusters":{}}}}');
});

// ---- herdsman's own z-stack start on the restored data dir -------------------------------------------------

type Payload = Record<string, unknown>;

/** Z-Stack MT SYS / NV at the request level: osal NV items by id, extended table entries by sysid/itemid/subid. */
class FakeZnp {
    readonly osal = new Map<number, Buffer>();
    readonly ext = new Map<string, Buffer>();
    readonly calls: string[] = [];
    private reply(command: string, p: Payload): { payload: Payload } {
        this.calls.push(command);
        const k = `${String(p.sysid)}/${String(p.itemid)}/${String(p.subid)}`;
        switch (command) {
            // docs/evidence/w1/session-1.jsonl line 8: the lab CC2652's SYS_VERSION SRSP.
            case "version": return { payload: { transportrev: 2, product: 1, majorrel: 2, minorrel: 7, maintrel: 1, revision: 20210708 } };
            case "getExtAddr": return { payload: { extaddress: "0x00124b0000000001" } };
            case "osalNvLength": return { payload: { length: this.osal.get(Number(p.id))?.length ?? 0 } };
            case "osalNvReadExt": {
                const b = this.osal.get(Number(p.id))!;
                return { payload: { status: 0, value: b.subarray(Number(p.offset), Number(p.offset) + 240) } };
            }
            case "osalNvItemInit": {
                const b = Buffer.alloc(Number(p.len));
                (p.initvalue as Buffer).copy(b);
                this.osal.set(Number(p.id), b);
                return { payload: { status: 0x09 } };
            }
            case "osalNvWriteExt": {
                const b = this.osal.get(Number(p.id))!;
                const v = p.value as Buffer;
                const n = Buffer.alloc(Math.max(b.length, Number(p.offset) + v.length));
                b.copy(n);
                v.copy(n, Number(p.offset));
                this.osal.set(Number(p.id), n);
                return { payload: { status: 0 } };
            }
            case "osalNvDelete": this.osal.delete(Number(p.id)); return { payload: { status: 0 } };
            case "nvLength": return { payload: { len: this.ext.get(k)?.length ?? 0 } };
            case "nvRead": return { payload: { status: 0, value: this.ext.get(k)! } };
            case "nvCreate": this.ext.set(k, Buffer.alloc(Number(p.len))); return { payload: { status: 0 } };
            case "nvWrite": this.ext.set(k, Buffer.from(p.value as Buffer)); return { payload: { status: 0 } };
            default: throw new Error(`fake znp: no answer recorded for ${command}`);
        }
    }
    async requestWithReply(_s: number, command: string, p: Payload): Promise<{ payload: Payload }> { return this.reply(command, p); }
    async request(_s: number, command: string, p: Payload): Promise<{ payload: Payload }> { return this.reply(command, p); }
}

const S = require("zigbee-herdsman/dist/adapter/z-stack/structs") as Record<string, (...a: unknown[]) => { serialize(a: string): Buffer; FrameCounter: number; extendedPanID: Buffer }>;
const C = require("zigbee-herdsman/dist/adapter/z-stack/constants/common") as { NvItemsIds: Record<string, number>; NvSystemIds: Record<string, number> };
const { ZnpAdapterManager } = require("zigbee-herdsman/dist/adapter/z-stack/adapter/manager.js") as { ZnpAdapterManager: new (adapter: unknown, znp: unknown, options: unknown) => {
    nwkOptions: unknown; nv: { init(): Promise<void> }; backup: { getStoredBackup(): unknown; restoreBackup(b: unknown): Promise<void> };
    parseConfigNetworkOptions(o: unknown): Promise<unknown>; determineStrategy(): Promise<string>;
} };

/** A factory-fresh coordinator: the network key item exists (its length tells herdsman the NV alignment), nothing is configured. */
function freshCoordinator(): FakeZnp {
    const z = new FakeZnp();
    z.osal.set(C.NvItemsIds.NWKKEY!, Buffer.alloc(24));
    return z;
}

async function managerOn(dir: string, znp: FakeZnp): Promise<InstanceType<typeof ZnpAdapterManager>> {
    const net = JSON.parse(readFileSync(join(dir, "network.json"), "utf8")) as typeof NETWORK;
    // The options the radio service gives herdsman's Controller (service.ts), as the z-stack adapter passes them on.
    const m = new ZnpAdapterManager({}, znp, {
        version: 1, backupPath: join(dir, "coordinator_backup.json"), greenPowerGroup: 0x0b84, adapterOptions: {},
        networkOptions: { panID: net.panID, extendedPanID: net.extendedPanID, networkKey: net.networkKey, channelList: [net.channel] },
    });
    m.nwkOptions = await m.parseConfigNetworkOptions((m as unknown as { options: { networkOptions: unknown } }).options.networkOptions);
    await m.nv.init();
    return m;
}

test("fresh radio: herdsman's z-stack start finds the restored data dir and chooses to restore, not to form a new network", async () => {
    const fresh = join(mkdtempSync(join(tmpdir(), "noga-radio-fresh-")), "usb0");
    assert.ok("result" in restoreRadioBackup(fresh, made(), "zstack"));
    const z = freshCoordinator();
    const m = await managerOn(fresh, z);
    assert.equal(await m.determineStrategy(), "restoreBackup");
    // Control: the same coordinator with no backup file would be commissioned as a NEW network.
    const bare = mkdtempSync(join(tmpdir(), "noga-radio-bare-"));
    writeFileSync(join(bare, "network.json"), JSON.stringify(NETWORK));
    assert.equal(await (await managerOn(bare, freshCoordinator())).determineStrategy(), "startCommissioning");
});

test("fresh radio: herdsman writes the network frame counter past the old one by our margin plus its own 2500", async () => {
    const fresh = join(mkdtempSync(join(tmpdir(), "noga-radio-fresh-")), "usb0");
    assert.ok("result" in restoreRadioBackup(fresh, made(), "zstack"));
    const z = freshCoordinator();
    // What beginRestore's provisional commissioning leaves before restoreBackup: a NIB and empty tables of the
    // coordinator's capacity (4 entries each here; a CC2652's are larger, which changes nothing below).
    z.osal.set(C.NvItemsIds.NIB!, S.nib!().serialize("aligned"));
    z.osal.set(C.NvItemsIds.APS_LINK_KEY_TABLE!, S.securityManagerTable!(4).serialize("aligned"));
    const zs = C.NvSystemIds.ZSTACK!;
    for (let i = 0; i < 4; i++) {
        z.ext.set(`${zs}/${C.NvItemsIds.ZCD_NV_EX_ADDRMGR}/${i}`, S.addressManagerEntry!().serialize("aligned"));
        z.ext.set(`${zs}/${C.NvItemsIds.ZCD_NV_EX_APS_KEY_DATA_TABLE}/${i}`, S.apsLinkKeyDataEntry!().serialize("aligned"));
        z.ext.set(`${zs}/${C.NvItemsIds.EX_TCLK_TABLE}/${i}`, S.apsTcLinkKeyEntry!().serialize("aligned"));
        z.ext.set(`${zs}/${C.NvItemsIds.EX_NWK_SEC_MATERIAL_TABLE}/${i}`, S.nwkSecMaterialDescriptorEntry!().serialize("aligned"));
    }
    const m = await managerOn(fresh, z);
    await m.backup.restoreBackup(m.backup.getStoredBackup());
    const entry = S.nwkSecMaterialDescriptorEntry!(z.ext.get(`${zs}/${C.NvItemsIds.EX_NWK_SEC_MATERIAL_TABLE}/0`));
    assert.equal(entry.FrameCounter, COUNTER + FRAME_COUNTER_MARGIN + 2500);
    assert.equal(entry.extendedPanID.toString("hex"), Buffer.from(EPAN).toString("hex"));
    const generic = S.nwkSecMaterialDescriptorEntry!(z.ext.get(`${zs}/${C.NvItemsIds.EX_NWK_SEC_MATERIAL_TABLE}/3`));
    assert.equal(generic.FrameCounter, COUNTER + FRAME_COUNTER_MARGIN + 2500, "the generic entry too");
    // The coordinator's IEEE address comes back with the network (devices know their coordinator by it).
    assert.equal(Buffer.from(z.osal.get(C.NvItemsIds.EXTADDR!)!).reverse().toString("hex"), "00124b0000c0ffee");
});

test("D-7: a coordinator that already holds the backup's network: herdsman's z-stack start on the restored data dir resumes it and writes nothing to it", async () => {
    const fresh = join(mkdtempSync(join(tmpdir(), "noga-radio-fresh-")), "eth1");
    assert.ok("result" in restoreRadioBackup(fresh, made(), "zstack"));
    // The network antenna that survived the old hub: configured by herdsman, its NIB and keys those of the backup.
    const z = freshCoordinator();
    z.osal.set(C.NvItemsIds.ZNP_HAS_CONFIGURED_ZSTACK3!, Buffer.from([0x55]));
    const nib = S.nib!() as unknown as { nwkPanId: number; extendedPANID: Buffer; serialize(a: string): Buffer };
    nib.nwkPanId = NETWORK.panID;
    nib.extendedPANID = Buffer.from(EPAN);
    z.osal.set(C.NvItemsIds.NIB!, nib.serialize("aligned"));
    for (const item of ["NWK_ACTIVE_KEY_INFO", "NWK_ALTERN_KEY_INFO"]) {
        const k = S.nwkKeyDescriptor!() as unknown as { key: Buffer; serialize(a: string): Buffer };
        k.key = Buffer.from(KEY);
        z.osal.set(C.NvItemsIds[item]!, k.serialize("aligned"));
    }
    z.osal.set(C.NvItemsIds.PRECFGKEY!, Buffer.from(KEY));
    const m = await managerOn(fresh, z);
    z.calls.length = 0;
    assert.equal(await m.determineStrategy(), "startup", "herdsman resumes the coordinator's network: no restore, no commissioning");
    assert.ok(!z.calls.some((c) => /Write|Init|Delete|Create/.test(c)), `only reads: ${z.calls.join(", ")}`);
    // Control: the same coordinator with another key is restored over (the full restore of §5).
    const k2 = S.nwkKeyDescriptor!() as unknown as { key: Buffer; serialize(a: string): Buffer };
    k2.key = Buffer.from([...KEY].reverse());
    z.osal.set(C.NvItemsIds.NWK_ACTIVE_KEY_INFO!, k2.serialize("aligned"));
    assert.notEqual(await (await managerOn(fresh, z)).determineStrategy(), "startup");
});

for (const dir of ["witness", "noga-core-witness", "noga-cloud-link-witness"])
test("D-3182 fixed radio file list, older backup cannot replace or seed " + dir, () => {
    const source = dataDir();
    writeFileSync(join(source, "head"), "old-pin");
    const result = readRadioBackup(source, "zstack", "11.1.1");
    assert.ok("backup" in result);
    const b = result.backup;
    assert.doesNotMatch(JSON.stringify(b), /head|old-pin/);
    unlinkSync(join(source, "database.db"));
    symlinkSync("head", join(source, "database.db"));
    assert.ok("error" in readRadioBackup(source, "zstack", "11.1.1"));
    for (const present of [true, false]) {
        const base = mkdtempSync(join(tmpdir(), "radio-exclusion-"));
        const fresh = join(base, "usb0"), witness = join(base, dir);
        if (present) { mkdirSync(witness); writeFileSync(join(witness, "head"), "new-pin"); }
        for (const bad of [
            { ...b, head: "old-pin" }, { ...b, destination: witness },
            { ...b, files: { ...b.files, [`../${dir}/head`]: "bad" } },
            { ...b, sha256: { ...b.sha256, "guard": "bad" } },
        ]) {
            assert.ok("error" in checkRadioBackup(bad, "zstack"));
            assert.ok("error" in restoreRadioBackup(fresh, bad, "zstack"));
            assert.equal(existsSync(fresh), false);
        }
        assert.ok("result" in restoreRadioBackup(fresh, b, "zstack"));
        if (present) assert.equal(readFileSync(join(witness, "head"), "utf8"), "new-pin");
        else assert.equal(existsSync(witness), false);
    }
});
