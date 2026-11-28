import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer, type Socket, type AddressInfo } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tapFrames, type Transport, type Line } from "./tap.js";

const require = createRequire(import.meta.url);
// herdsman's own transport wrapper, the object the service taps (adapter.transport).
const { AdapterTransport } = require("zigbee-herdsman/dist/adapter/transport.js") as {
    AdapterTransport: new (o: { path: string; baudRate?: number; rtscts?: boolean }) => Transport & {
        open(): Promise<void>; close(): Promise<void>; on(event: string, cb: (...a: unknown[]) => void): void; isSerial: boolean;
    };
};

// The capture is lab evidence of noga-os-v1, not part of the public source export (PLAN.md §22 P0): skipped there.
const capture = fileURLToPath(new URL("../../../docs/evidence/w1/session-1.jsonl", import.meta.url));

/** The rx frames of week-1 run 9384078c (the join) with raw bytes, in receipt order. */
function capturedRx(): Buffer[] {
    const out: Buffer[] = [];
    for (const text of readFileSync(capture, "utf8").split("\n")) {
        if (!text) continue;
        const l = JSON.parse(text) as { type: string; dir?: string; raw_hex?: string | null; run_id: string };
        if (l.type === "frame" && l.dir === "rx" && l.raw_hex && l.run_id.startsWith("9384078c")) out.push(Buffer.from(l.raw_hex, "hex"));
    }
    return out;
}

test("the tap sees a TCP stream exactly as the serial one: rx frames unchanged across odd chunks, tx after the rx that caused it, close as port_closed", { skip: !existsSync(capture) && "no lab capture in this tree" }, async () => {
    const rx = capturedRx();
    assert.ok(rx.length > 100, `capture has ${rx.length} rx frames`);
    const bytes = Buffer.concat(rx);

    let peer: Socket | undefined;
    const fromHub: Buffer[] = [];
    const server = createServer((s) => { peer = s; s.on("data", (d) => fromHub.push(d)); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;

    const transport = new AdapterTransport({ path: `tcp://127.0.0.1:${port}`, baudRate: 115200, rtscts: false });
    // Like herdsman's znp, whose data listener exists before the service taps the transport:
    // it answers the first rx chunk with a tx.
    const answer = Buffer.from("fe00210120", "hex"); // SYS_PING SREQ, a stand-in reaction
    let answered = false;
    transport.on("data", () => { if (!answered) { answered = true; transport.write(answer); } });
    const lines: Line[] = [];
    tapFrames(transport, (l) => lines.push(l));
    const closed = new Promise<void>((r) => transport.on("close", () => r()));

    await transport.open();
    assert.equal(transport.isSerial, false);
    await new Promise<void>((r) => setTimeout(r, 50));
    // Odd chunk sizes: TCP segments never line up with MT frames.
    for (let i = 0, n = 1; i < bytes.length; i += n, n = (n % 37) + 3) peer!.write(bytes.subarray(i, i + n));
    await new Promise<void>((r) => setTimeout(r, 300));
    peer!.destroy();
    await closed;
    server.close();

    const frames = lines.filter((l) => l.type === "frame");
    const rxLines = frames.filter((l) => l.dir === "rx");
    // Withheld frames keep their sha256 instead of raw_hex; compare both kinds against the capture.
    assert.equal(rxLines.length, rx.length);
    rxLines.forEach((l, i) => {
        if (l.raw_hex !== null) assert.equal(l.raw_hex, rx[i]!.toString("hex"), `rx frame ${i}`);
        else assert.equal((l.raw_withheld as { length: number }).length, rx[i]!.length, `withheld rx frame ${i}`);
    });
    assert.equal(lines.filter((l) => l.type === "serial_junk").length, 0);

    const txIndex = lines.findIndex((l) => l.type === "frame" && l.dir === "tx");
    assert.ok(txIndex > 0, "tx frame tapped");
    assert.equal(lines[txIndex]!.raw_hex, answer.toString("hex"));
    assert.equal(lines[txIndex - 1]!.dir, "rx", "the rx that caused the tx comes right before it");
    assert.deepEqual(Buffer.concat(fromHub), answer, "the bytes reached the far end unchanged");

    assert.equal(lines.at(-1)!.type, "port_closed");
});
