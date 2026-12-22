import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const harness = fileURLToPath(new URL("./records-harness.fixtures.js", import.meta.url));
const probe = fileURLToPath(new URL("./records-startup.fixtures.js", import.meta.url));

function start(control?: string) {
    const args = [harness, probe, "1700000000000"];
    if (control !== undefined) args.push(control);
    const run = spawnSync(process.execPath, args, {
        stdio: ["ignore", "pipe", "pipe", "pipe"], encoding: "utf8", timeout: 10_000,
    });
    if (run.error) throw run.error;
    return run;
}

function expectResumed(control?: string): void {
    const run = start(control);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { value: "resumed" });
}

test("RAD-01B: synthetic Z-Stack startup controls are repeatable and confined to one harness run", () => {
    for (let round = 0; round < 2; round++) {
        expectResumed("none");
        for (const [control, code] of [["port_busy", "EBUSY"], ["port_missing", "ENOENT"]] as const) {
            const run = start(control);
            assert.equal(run.status, 0, run.stderr);
            assert.deepEqual(JSON.parse(run.stdout), { code }, control);
            expectResumed();
        }
        const unknown = start("port_typo");
        assert.equal(unknown.status, 2);
        assert.match(unknown.stderr, /unknown control port_typo/);
        assert.equal(unknown.stdout, "");

        expectResumed();
    }
});
