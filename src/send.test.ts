import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSend } from "./send.js";

// Read Attributes, cluster 0x0006 attribute 0x0000: frame control 0x00, TSN 0x5a, command 0x00, attr id LE.
const read = { op: "send", dst_nwk: "0x2d9b", dst_endpoint: 1, src_endpoint: 1, profile_id: 0x0104, cluster_id: 6, payload_hex: "005a000000" };

test("send request keeps the payload bytes exactly", () => {
    const r = parseSend(read);
    assert.ok("request" in r);
    assert.equal(r.request.dst_nwk, 0x2d9b);
    assert.equal(r.request.payload.toString("hex"), "005a000000");
    assert.deepEqual([...r.request.payload], [0x00, 0x5a, 0x00, 0x00, 0x00]);
});

test("send request is refused when the profile does not match the source endpoint", () => {
    const r = parseSend({ ...read, profile_id: 0x0101 });
    assert.ok("error" in r);
    assert.match(r.error, /does not match src_endpoint 1/);
    // Endpoint 2 is registered by herdsman with 0x0101.
    assert.ok("request" in parseSend({ ...read, src_endpoint: 2, profile_id: 0x0101 }));
    assert.ok("error" in parseSend({ ...read, src_endpoint: 9 }));
});

test("send request rejects malformed fields instead of guessing", () => {
    const bad: Record<string, unknown>[] = [
        { ...read, dst_nwk: 0x2d9b }, { ...read, dst_nwk: "2d9b" }, { ...read, dst_nwk: "0xfffd" },
        { ...read, dst_endpoint: 0 }, { ...read, dst_endpoint: 1.5 }, { ...read, cluster_id: 0x10000 },
        { ...read, payload_hex: "" }, { ...read, payload_hex: "abc" }, { ...read, payload_hex: "zz" },
        { ...read, payload_hex: "00".repeat(241) },
    ];
    for (const b of bad) assert.ok("error" in parseSend(b), JSON.stringify(b));
});
