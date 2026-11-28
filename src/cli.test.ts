// F5 of PLAN.md §14: noga-radio leave / forget / zdo exit non-zero when the service answers ok: false.
// The service is a fake Unix socket that answers one reply line; the CLI runs as a child process.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

async function run(answer: Record<string, unknown>, args: string[]): Promise<{ code: number | null; out: string; asked: unknown }> {
    const dir = mkdtempSync(join(tmpdir(), "noga-radio-cli-"));
    const sock = join(dir, "s.sock");
    let asked: unknown = null;
    const server = createServer((c) => c.on("data", (d) => { asked = JSON.parse(d.toString()); c.end(JSON.stringify(answer) + "\n"); }));
    await new Promise<void>((r) => server.listen(sock, r));
    try {
        const p = await new Promise<{ code: number | null; out: string }>((resolve) => {
            const ch = spawn(process.execPath, [join(import.meta.dirname, "cli.js"), ...args], { env: { ...process.env, NOGA_RADIO_SOCKET: sock } });
            let out = "";
            ch.stdout.on("data", (b: Buffer) => { out += b.toString(); });
            ch.on("close", (code: number | null) => resolve({ code, out }));
        });
        return { ...p, asked };
    } finally {
        server.close();
        rmSync(dir, { recursive: true, force: true });
    }
}
// An async spawn: a synchronous one would block the fake service in this same process.

test("leave, forget, zdo: exit 1 on ok: false, 0 on ok: true; the reply is printed either way", async () => {
    const no = { type: "reply", op: "leave", ok: false, error: "0x0000000000000001 is not in this network's device table" };
    const r1 = await run(no, ["leave", "0x0000000000000001", "--yes-leave"]);
    assert.deepEqual([r1.code, JSON.parse(r1.out).ok, (r1.asked as { yes_leave: boolean }).yes_leave], [1, false, true]);
    assert.equal((await run({ ...no, op: "forget" }, ["forget", "0x0000000000000001", "--yes-forget"])).code, 1);
    assert.equal((await run({ ...no, op: "zdo", error: "0x1234 is not in this network's device table" }, ["zdo", "0x1234", "2", "3412"])).code, 1);
    assert.equal((await run({ type: "reply", op: "zdo", ok: true }, ["zdo", "0x2d9b", "2", "9b2d"])).code, 0);
});
