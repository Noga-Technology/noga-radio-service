// The leave op's request checks (A3 of PLAN.md §12 v2). herdsman's removeFromNetwork() is not
// called here: these are the shapes the service refuses before anything is sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { OPS, parseForget, parseLeave, type KnownDevice } from "./leave.js";

const table: Record<string, KnownDevice> = {
    "0xfeedfacecafe0001": { ieee: "0xfeedfacecafe0001", nwk: "0x2d9b", type: "Router" },
    "0x00124b0000c0de00": { ieee: "0x00124b0000c0de00", nwk: "0x0000", type: "Coordinator" },
};
const lookup = (i: string): KnownDevice | undefined => table[i];

test("leave: a device of this network is accepted; anything else is refused with the reason", () => {
    assert.deepEqual(parseLeave({ op: "leave", ieee: "0xfeedfacecafe0001", yes_leave: true }, lookup), { device: table["0xfeedfacecafe0001"] });
    assert.deepEqual(parseLeave({ op: "leave", ieee: "0x0000000000000001", yes_leave: true }, lookup), { error: "0x0000000000000001 is not in this network's device table" });
    assert.deepEqual(parseLeave({ op: "leave", ieee: "0x00124b0000c0de00", yes_leave: true }, lookup), { error: "0x00124b0000c0de00 is this network's coordinator" });
    // F2: without yes_leave: true, refused before the table is looked at.
    assert.match((parseLeave({ op: "leave", ieee: "0xfeedfacecafe0001" }, lookup) as { error: string }).error, /needs "yes_leave": true/);
    assert.match((parseLeave({ op: "leave", ieee: "0xfeedfacecafe0001", yes_leave: "yes" }, lookup) as { error: string }).error, /needs "yes_leave": true/);
    assert.match((parseLeave({ op: "leave", ieee: "0xFEEDFACECAFE0001" }, lookup) as { error: string }).error, /lowercase/);
    assert.match((parseLeave({ op: "leave" }, lookup) as { error: string }).error, /ieee must be/);
    assert.match((parseLeave({ op: "leave", ieee: "0xfeedfacecafe0001", rejoin: true }, lookup) as { error: string }).error, /unexpected field\(s\): rejoin/);
});

test("the status line lists every op, leave included", () => {
    assert.deepEqual([...OPS], ["status", "subscribe", "permit_join", "send", "cancel", "leave", "zdo", "forget", "backup_create"]);
});

test("forget: a device of this network with yes_forget: true; refused without it, for an unknown IEEE, the coordinator or an extra field", () => {
    assert.deepEqual(parseForget({ op: "forget", ieee: "0xfeedfacecafe0001", yes_forget: true }, lookup), { device: table["0xfeedfacecafe0001"] });
    assert.match((parseForget({ op: "forget", ieee: "0xfeedfacecafe0001" }, lookup) as { error: string }).error, /needs "yes_forget": true/);
    assert.match((parseForget({ op: "forget", ieee: "0xfeedfacecafe0001", yes_forget: 1 }, lookup) as { error: string }).error, /needs "yes_forget": true/);
    assert.deepEqual(parseForget({ op: "forget", ieee: "0x0000000000000001", yes_forget: true }, lookup), { error: "0x0000000000000001 is not in this network's device table" });
    const retry = { op: "forget", ieee: "0x0000000000000001", yes_forget: true, confirm_absent: true };
    assert.deepEqual(parseForget(retry, lookup), { absent: retry.ieee });
    assert.ok("error" in parseForget({ ...retry, confirm_absent: 1 }, lookup));
    assert.ok("error" in parseForget({ ...retry, yes_forget: false }, lookup));
    assert.ok("error" in parseForget({ ...retry, ieee: "0x00124b0000c0de00" }, lookup));
    assert.deepEqual(parseForget({ op: "forget", ieee: "0x00124b0000c0de00", yes_forget: true }, lookup), { error: "0x00124b0000c0de00 is this network's coordinator" });
    assert.match((parseForget({ op: "forget", ieee: "0xfeedfacecafe0001", yes_forget: true, rejoin: false }, lookup) as { error: string }).error, /unexpected field\(s\): rejoin/);
});
