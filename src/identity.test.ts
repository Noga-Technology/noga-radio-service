// §28 H3 D-7: the read-only identity read of a Z-Stack coordinator (identity.ts) and its match against a backup.
//
// The coordinator is a frame-level fake of Z-Stack MT: SYS_PING and SYS_VERSION are the lab dongle's recorded answers
// (docs/evidence/w1/session-1.jsonl lines 4 and 8: product 1 = Z-Stack 3.x.0, revision 20210708); its NV items are laid
// out by herdsman 11.1.1's own structs (no recording of a coordinator's NIB or key item exists in the repository, and
// none may: they hold a network key). The key below is a test value made up for this file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { MtSplitter } from "./mt.js";
import { matchCoordinator, matchIdentity, readZstackIdentity, NV } from "./identity.js";
import type { ProbeTransport } from "./probe.js";

const require = createRequire(import.meta.url);
const S = require("zigbee-herdsman/dist/adapter/z-stack/structs") as Record<string, (...a: unknown[]) => Record<string, unknown> & { serialize(a: string): Buffer }>;

const KEY = [0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe];
const EPAN = [0xdd, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77];
const IEEE = "00124b0000c0ffee";
const NETWORK = { panID: 0x1a2b, extendedPanID: EPAN, networkKey: KEY, channel: 15 };
const FILES = {
    "network.json": Buffer.from(JSON.stringify(NETWORK)),
    "coordinator_backup.json": Buffer.from(JSON.stringify({ coordinator_ieee: IEEE, pan_id: "1a2b", extended_pan_id: Buffer.from(EPAN).toString("hex") })),
};

function srsp(cmd1: number, data: Buffer): Buffer {
    const body = Buffer.from([data.length, 0x61, cmd1, ...data]);
    let fcs = 0;
    for (const b of body) fcs ^= b;
    return Buffer.from([0xfe, ...body, fcs]);
}

interface Coord { nv: Map<number, Buffer>; ieee: string; silent?: boolean }

/** A coordinator that holds the backup's network, as herdsman leaves one it formed. */
function holding(over: { key?: number[]; pan?: number; epan?: number[]; ieee?: string; configured?: boolean } = {}): Coord {
    const nib = S.nib!();
    nib.nwkPanId = over.pan ?? NETWORK.panID;
    nib.extendedPANID = Buffer.from(over.epan ?? EPAN);
    nib.nwkLogicalChannel = 15;
    const key = S.nwkKeyDescriptor!();
    key.key = Buffer.from(over.key ?? KEY);
    const nv = new Map<number, Buffer>([[NV.NIB, nib.serialize("aligned")], [NV.NWK_ACTIVE_KEY_INFO, key.serialize("aligned")]]);
    if (over.configured !== false) nv.set(NV.ZNP_HAS_CONFIGURED_ZSTACK3, Buffer.from([0x55]));
    return { nv, ieee: over.ieee ?? IEEE };
}

class FakeMt extends EventEmitter implements ProbeTransport {
    isOpen = false;
    readonly isClosing = false;
    readonly isSerial = false;
    readonly rtscts = false;
    readonly asked: string[] = [];
    private readonly sp = new MtSplitter();
    constructor(private readonly c: Coord) { super(); }
    async open(): Promise<void> { this.isOpen = true; }
    async close(): Promise<void> { this.isOpen = false; }
    write(data: Buffer): boolean {
        for (const f of this.sp.push(data).frames) {
            const cmd0 = f[2]!, cmd1 = f[3]!, d = f.subarray(4, f.length - 1);
            this.asked.push(`${cmd0.toString(16)}:${cmd1.toString(16)}`);
            if (this.c.silent || cmd0 !== 0x21) continue;
            let a: Buffer | null = null;
            if (cmd1 === 0x01) a = Buffer.from("fe02610159063d", "hex");
            else if (cmd1 === 0x02) a = Buffer.from("fe0a6102020102070114643401002b", "hex");
            else if (cmd1 === 0x04) a = srsp(0x04, Buffer.from(this.c.ieee, "hex").reverse());
            else if (cmd1 === 0x13) { const n = Buffer.alloc(2); n.writeUInt16LE(this.c.nv.get(d.readUInt16LE(0))?.length ?? 0); a = srsp(0x13, n); }
            else if (cmd1 === 0x1c) {
                const v = this.c.nv.get(d.readUInt16LE(0))!.subarray(d.readUInt16LE(2), d.readUInt16LE(2) + 64);
                a = srsp(0x1c, Buffer.from([0x00, v.length, ...v]));
            }
            if (a) setImmediate(() => this.emit("data", a));
        }
        return true;
    }
}

test("D-7: a coordinator that holds the backup's network matches on PAN, extended PAN, network key and IEEE; only reads were sent", async () => {
    const t = new FakeMt(holding());
    const m = await matchCoordinator("zstack", FILES, () => t, 200);
    assert.equal(m.holds_backup_network, true);
    assert.deepEqual(m.checks, { configured: true, pan_id: true, extended_pan_id: true, network_key: true, coordinator_ieee: true });
    assert.deepEqual(m.seen, { pan_id: "0x1a2b", extended_pan_id: "0x" + Buffer.from(EPAN).toString("hex"), coordinator_ieee: "0x" + IEEE, configured: true });
    assert.ok(!JSON.stringify(m).includes(Buffer.from(KEY).toString("hex")), "the answer carries no key");
    // SYS_PING, SYS_VERSION, SYS_GET_EXTADDR, SYS_OSAL_NV_LENGTH and SYS_OSAL_NV_READ_EXT only: nothing that writes.
    assert.deepEqual([...new Set(t.asked)].sort(), ["21:1", "21:13", "21:1c", "21:2", "21:4"]);
    assert.equal(t.isOpen, false, "the port is closed after the read");
});

test("D-7: another key, another coordinator IEEE, another PAN, or a coordinator never configured is not the backup's network", async () => {
    const other = await matchCoordinator("zstack", FILES, () => new FakeMt(holding({ key: [...KEY].reverse() })), 200);
    assert.equal(other.holds_backup_network, false);
    assert.equal(other.checks!.network_key, false);
    assert.equal(other.checks!.pan_id, true);
    const moved = await matchCoordinator("zstack", FILES, () => new FakeMt(holding({ ieee: "00124b0000000001" })), 200);
    assert.deepEqual([moved.holds_backup_network, moved.checks!.coordinator_ieee], [false, false]);
    const pan = await matchCoordinator("zstack", FILES, () => new FakeMt(holding({ pan: 0x1234 })), 200);
    assert.deepEqual([pan.holds_backup_network, pan.checks!.pan_id], [false, false]);
    const fresh = await matchCoordinator("zstack", FILES, () => new FakeMt(holding({ configured: false })), 200);
    assert.deepEqual([fresh.holds_backup_network, fresh.checks!.configured], [false, false], "herdsman would not resume an unconfigured coordinator");
    // The extended PAN id in the other byte order is accepted, as herdsman's start accepts it.
    const rev = await matchCoordinator("zstack", FILES, () => new FakeMt(holding({ epan: [...EPAN].reverse() })), 200);
    assert.equal(rev.holds_backup_network, true);
});

test("D-7: not read is not a match: a silent coordinator, another family (no identity read), a port that does not open", async () => {
    const silent = await matchCoordinator("zstack", FILES, () => new FakeMt({ nv: new Map(), ieee: IEEE, silent: true }), 50);
    assert.deepEqual([silent.read, silent.holds_backup_network], [false, null]);
    assert.match(silent.why!, /no SRSP to SYS_PING/);
    const ember = await matchCoordinator("ember", FILES, () => { throw new Error("not opened"); });
    assert.deepEqual([ember.read, ember.holds_backup_network], [false, null]);
    assert.match(ember.why!, /built for zstack coordinators only; this instance is ember/);
    const t = new FakeMt(holding());
    t.open = async () => { throw new Error("connect ECONNREFUSED 10.0.2.100:6638"); };
    const shut = await matchCoordinator("zstack", FILES, () => t, 50);
    assert.match(shut.why!, /did not open: connect ECONNREFUSED/);
    // An empty coordinator (NV items absent): read, and not the network.
    const id = await readZstackIdentity(new FakeMt({ nv: new Map(), ieee: IEEE }), 200);
    assert.ok(typeof id !== "string");
    assert.equal(matchIdentity(id, FILES).holds_backup_network, false);
});
