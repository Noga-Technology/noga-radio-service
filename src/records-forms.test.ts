// REVIEW-663 F2 and F3 (os #687): the closed form of coordinator_backup.json at every level, and the radio's events lists
// held equal to the contract core reads them from (docs/protocols/service-events.md).
//
// F2: on PR #663 at 7897b09f the form named only the top-level keys, so `metadata.internal.activity: "motion_1"` and a
// device's `lastSeen` passed through to disk and into a home backup. Each test below that feeds such a file fails there.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { COORDINATOR_BACKUP_FORM, RADIO_EVENTS, formCoordinatorBackup, type Form } from "./records.js";

/** An open coordinator backup as the pinned library writes it for the fake coordinator's network (two devices, one with a link key). */
function unified(): Record<string, unknown> {
    return {
        metadata: { format: "zigpy/open-coordinator-backup", version: 1, source: "zigbee-herdsman@11.1.1", internal: { date: "2026-11-20T10:00:00.000Z", znpVersion: 1 } },
        stack_specific: { zstack: { tclk_seed: "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a" } },
        coordinator_ieee: "00124b0000c0ffee",
        pan_id: "1a2b",
        extended_pan_id: "dd11223344556677",
        nwk_update_id: 0,
        security_level: 5,
        channel: 15,
        channel_mask: [15],
        network_key: { key: "0123456789abcdef1032547698badcfe", sequence_number: 0, frame_counter: 123456 },
        devices: [
            { nwk_address: "2d9b", ieee_address: "a8d4275efe81f68c", is_child: false, link_key: { key: "5a6967426565416c6c69616e63653039", rx_counter: 0, tx_counter: 40 } },
            { nwk_address: null, ieee_address: "0102030405060708", is_child: true },
        ],
    };
}
const form = (o: unknown): Record<string, unknown> => JSON.parse(formCoordinatorBackup(Buffer.from(JSON.stringify(o, null, 2))).toString()) as Record<string, unknown>;

test("a file as herdsman writes it comes back byte for byte (the counters, keys and adapter fields kept)", () => {
    const bytes = Buffer.from(JSON.stringify(unified(), null, 2));
    assert.equal(formCoordinatorBackup(bytes).toString(), bytes.toString());
});

test("an added key is dropped at every level: metadata, internal, stack_specific, its adapter object, network_key, a device and its link key", () => {
    const u = unified() as Record<string, any>;
    u.activity = "motion_1";
    u.metadata.note = "motion_1";
    u.metadata.internal.activity = "motion_1";
    u.metadata.internal.lastSeen = 1763800004000;
    u.stack_specific.zstack.occupancy = 1;
    u.stack_specific.other = { value: "motion_1" };
    u.network_key.last_report = "motion_1";
    u.devices[0].lastSeen = 1763800004000;
    u.devices[0].occupancy = 1;
    u.devices[0].link_key.last_frame = "fe1d4481";
    u.devices[1].meta = { activity: "motion_1" };
    const out = JSON.stringify(form(u));
    for (const s of ["motion_1", "lastSeen", "occupancy", "last_report", "last_frame", "fe1d4481", "\"meta\"", "note", '"other"', "activity"]) {
        assert.ok(!out.includes(s), `${s} is not on disk`);
    }
    assert.deepEqual(form(u), unified(), "and exactly the library's file remains");
});

test("the frame counters, the keys and the adapter-specific fields stay: piece 5 names the counters as outside the invariant", () => {
    const o = form(unified()) as Record<string, any>;
    assert.equal(o.network_key.frame_counter, 123456);
    assert.equal(o.devices[0].link_key.tx_counter, 40);
    assert.equal(o.devices[0].link_key.key, "5a6967426565416c6c69616e63653039");
    assert.equal(o.stack_specific.zstack.tclk_seed, "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a");
    const e = unified() as Record<string, any>;
    e.metadata.internal = { date: "2026-11-20T10:00:00.000Z", ezspVersion: 13 };
    e.stack_specific = { ezsp: { hashed_tclk: "00112233445566778899aabbccddeeff" } };
    assert.deepEqual(form(e), e, "an ember backup keeps its own fields");
});

test("a named value not of its form, a missing required field, or another format is refused (the file cannot be brought to the form)", () => {
    const bad: [string, (u: Record<string, any>) => void][] = [
        ["source as free text", (u) => { u.metadata.source = "motion_1"; }],
        ["date as free text", (u) => { u.metadata.internal.date = "motion_1"; }],
        ["a device address that is not hex", (u) => { u.devices[0].ieee_address = "motion_1motion_1"; }],
        ["a key of another length", (u) => { u.network_key.key = "00"; }],
        ["a counter that is text", (u) => { u.network_key.frame_counter = "motion_1"; }],
        ["is_child as text", (u) => { u.devices[1].is_child = "motion_1"; }],
        ["a channel outside 11..26", (u) => { u.channel_mask = [15, 99]; }],
        ["devices not a list", (u) => { u.devices = { a: 1 }; }],
        ["no network key", (u) => { delete u.network_key; }],
        ["no device list", (u) => { delete u.devices; }],
        ["no frame counter", (u) => { delete u.network_key.frame_counter; }],
        ["a legacy format", (u) => { u.metadata.format = "zigbee2mqtt/legacy"; }],
        ["a later version", (u) => { u.metadata.version = 2; }],
    ];
    for (const [why, change] of bad) {
        const u = unified() as Record<string, any>;
        change(u);
        assert.throws(() => formCoordinatorBackup(Buffer.from(JSON.stringify(u))), (e: Error) => !e.message.includes("motion_1"), why);
    }
    assert.throws(() => formCoordinatorBackup(Buffer.from("[]")), /not a JSON object/);
});

test("a key named after a prototype property is dropped, never set as one (JSON.parse makes it an own key)", () => {
    const text = JSON.stringify(unified()).replace('"metadata":{', '"metadata":{"__proto__":{"activity":"motion_1"},"constructor":"motion_1",');
    const out = formCoordinatorBackup(Buffer.from(text)).toString();
    assert.ok(!out.includes("motion_1") && !out.includes("__proto__"));
});

/** Every key path of a value ("$.a.b", "$.list[].c"). */
function paths(v: unknown, at = "$"): string[] {
    if (Array.isArray(v)) return v.flatMap((x) => paths(x, `${at}[]`));
    if (v && typeof v === "object") return Object.entries(v).flatMap(([k, x]) => [`${at}.${k}`, ...paths(x, `${at}.${k}`)]);
    return [];
}
function formPaths(f: Form, at = "$"): string[] {
    if ("fields" in f) return Object.entries(f.fields).flatMap(([k, x]) => [`${at}.${k}`, ...formPaths(x, `${at}.${k}`)]);
    if ("each" in f) return formPaths(f.each, `${at}[]`);
    return [];
}

test("every key the pinned library writes in a coordinator backup is named by the form, and the form names no key it does not write (an upgrade cannot add a field in silence)", () => {
    const req = createRequire(import.meta.url);
    const { toUnifiedBackup } = req("zigbee-herdsman/dist/utils/backup.js") as { toUnifiedBackup: (b: unknown) => unknown };
    const internal = (fam: "znp" | "ezsp") => ({
        networkOptions: { panId: 0x1a2b, extendedPanId: Buffer.from("dd11223344556677", "hex"), channelList: [15], networkKey: Buffer.alloc(16, 1), networkKeyDistribute: false },
        logicalChannel: 15, networkKeyInfo: { sequenceNumber: 0, frameCounter: 9 }, securityLevel: 5, networkUpdateId: 0,
        coordinatorIeeeAddress: Buffer.from("00124b0000c0ffee", "hex"),
        devices: [{ networkAddress: 0x2d9b, ieeeAddress: Buffer.from("a8d4275efe81f68c", "hex"), isDirectChild: false, linkKey: { key: Buffer.alloc(16, 2), rxCounter: 1, txCounter: 2 } }],
        ...(fam === "znp" ? { znp: { version: 1, trustCenterLinkKeySeed: Buffer.alloc(16, 3) } } : { ezsp: { version: 13, hashed_tclk: Buffer.alloc(16, 4) } }),
    });
    const written = new Set<string>();
    for (const fam of ["znp", "ezsp"] as const) {
        const u = toUnifiedBackup(internal(fam));
        for (const p of paths(JSON.parse(JSON.stringify(u)))) written.add(p);
        const bytes = Buffer.from(JSON.stringify(u, null, 2));
        assert.equal(formCoordinatorBackup(bytes).toString(), bytes.toString(), `${fam}: the library's own file passes unchanged`);
    }
    const named = new Set(formPaths(COORDINATOR_BACKUP_FORM));
    assert.deepEqual([...written].filter((p) => !named.has(p)), [], "a key the library writes that the form does not name");
    assert.deepEqual([...named].filter((p) => !written.has(p)), [], "a key the form names that the library does not write");
});

test("F3: the radio's events lists equal the radio's lists in docs/protocols/service-events.md, which core's reader is held to (where the monorepo is present)", () => {
    const docPath = fileURLToPath(new URL("../../../docs/protocols/service-events.md", import.meta.url));
    if (!existsSync(docPath)) return;
    const doc = readFileSync(docPath, "utf8");
    const section = doc.slice(doc.indexOf("## The radio service's lists"), doc.indexOf("## Who reads it"));
    const list = (name: string): string[] => {
        const m = new RegExp("^- `" + name + "`:([\\s\\S]*?)(?=^- `|$(?![\\s\\S]))", "m").exec(section);
        assert.ok(m, name);
        return [...m[1]!.split(/\(/)[0]!.matchAll(/`([^`]+)`/g)].map((x) => x[1]!);
    };
    assert.deepEqual(list("where"), [...RADIO_EVENTS.where]);
    assert.deepEqual(list("code"), [...RADIO_EVENTS.codes]);
    assert.deepEqual(list("op"), [...RADIO_EVENTS.ops]);
    assert.deepEqual(list("namespace"), [...RADIO_EVENTS.namespaces]);
    assert.deepEqual(list("adapter"), [...RADIO_EVENTS.adapters]);
});
