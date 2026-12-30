// Test harness, not part of the service (SABBATH-RECORDS-CLOSED-1, os #654): runs one build's `serve()` with herdsman's
// Adapter replaced by the fake coordinator of records.fixtures.ts, herdsman's long timers (its five-minute save, its
// daily backup) on a clock the test moves, and the wall clock frozen at a value the test gives (so two runs write the
// same dates). The test drives it over fd 3 (one JSON line each way) and the radio's own socket; whatever the build
// writes to stdout and stderr is what its journal would hold without the unit's closed output.
//
//   node records-harness.fixtures.js <service module> <wall clock ms> [control]
//
// `control` is one of the removal controls of the defining test, each of which must make it fail:
//   disk_path       herdsman gets the paths on disk instead of the memory copies
//   allow_lastseen  the closed form of database.db keeps lastSeen
//   timer_write     a timer saves herdsman's copy of database.db to disk as it is
//   backup_memory   backup_create answers from herdsman's copies instead of the files on disk
//
// or one of the faults of REVIEW-663 F1 (os #687), each of which the service must meet by failing closed:
//   enospc:<trigger>[:<n>]  the state store's save at that trigger fails (ENOSPC) from its n-th call on (default the first)
//   dbsave_fails            herdsman's databaseSave throws once the service has started (the model cannot reach memory)
//   second_binding_fails    the second peer edit throws after the first has changed memory
//
// or a synthetic Z-Stack startup fault (RAD-01B). With no fault the adapter resumes as usual.
//   port_busy     Adapter.start() rejects with EBUSY
//   port_missing  Adapter.start() rejects with ENOENT
//   hung_start    the port opens and takes a ping, nothing ever comes back, and Adapter.start() rejects after 11 s (#3896)

import { createRequire } from "node:module";
import { Socket } from "node:net";
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { FakeAdapter, HELD, MEMBERSHIP, OCC, OCC_MOVED, feed, zcl, FRAME_COUNTER_START, mt } from "./records.fixtures.js";

const [serviceModule, wallArg, control = "none"] = process.argv.slice(2);
if (!serviceModule || !wallArg) {
    process.stderr.write("usage: records-harness.fixtures.js <service module> <wall clock ms> [control]\n");
    process.exit(2);
}

// The wall clock: frozen, moved only by `advance`.
let wall = Number(wallArg);
const RealDate = Date;
class FrozenDate extends RealDate {
    constructor(...a: unknown[]) {
        if (a.length === 0) super(wall);
        else super(...(a as [number]));
    }
    static override now(): number { return wall; }
}
globalThis.Date = FrozenDate as DateConstructor;

// herdsman's long intervals (>= 1 minute) run on the moved clock; every shorter one is real.
interface Fake { fn: () => unknown; ms: number; next: number; id: object }
const fakes: Fake[] = [];
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
let moved = 0;
globalThis.setInterval = ((fn: () => unknown, ms?: number, ...rest: unknown[]) => {
    if ((ms ?? 0) >= 60_000) {
        const id = { unref: () => id, ref: () => id, hasRef: () => false, refresh: () => id, [Symbol.toPrimitive]: () => -1 };
        fakes.push({ fn, ms: ms!, next: moved + ms!, id });
        return id;
    }
    return realSetInterval(fn, ms, ...rest);
}) as typeof setInterval;
globalThis.clearInterval = ((id: unknown) => {
    const i = fakes.findIndex((f) => f.id === id);
    if (i >= 0) fakes.splice(i, 1);
    else realClearInterval(id as NodeJS.Timeout);
}) as typeof clearInterval;

async function advance(ms: number): Promise<number> {
    const target = moved + ms;
    let fired = 0;
    for (;;) {
        const due = fakes.filter((f) => f.next <= target).sort((a, b) => a.next - b.next)[0];
        if (!due) break;
        wall += due.next - moved;
        moved = due.next;
        due.next += due.ms;
        await due.fn();
        await settle();
        fired += 1;
    }
    wall += target - moved;
    moved = target;
    return fired;
}

const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 5));
};

const req = createRequire(pathToFileURL(serviceModule).href);
const AdapterModule = req("zigbee-herdsman/dist/adapter/adapter.js") as { Adapter: { create: (...a: unknown[]) => Promise<unknown> } };
/** herdsman's logger as the service set it: looked up at each call (setLogger replaces the module's export). */
const loggerModule = req("zigbee-herdsman/dist/utils/logger") as { logger: { error: (m: string, ns: string) => void } };
let adapter: FakeAdapter | null = null;
const startError = control === "port_busy" ? "EBUSY" : control === "port_missing" ? "ENOENT" : undefined;
AdapterModule.Adapter.create = async () => {
    adapter = new FakeAdapter(
        Number(process.env.NOGA_TEST_FRAME_COUNTER ?? FRAME_COUNTER_START),
        process.env.NOGA_TEST_COORD_IEEE || undefined,
        startError,
    );
    if (control === "hung_start") {
        const a = adapter;
        a.start = async () => {
            a.transport.write(mt(0x21, 0x01, []));
            await new Promise((r) => setTimeout(r, 11_000));
            throw new Error("Failed to connect to the adapter (synthetic)");
        };
    }
    return adapter;
};

const dist = dirname(serviceModule);
/** dbsave_fails: armed once serve() has returned (herdsman's own start saves its database first). */
let armed = false;
if (control === "disk_path") {
    const { Controller } = req("zigbee-herdsman") as { Controller: { prototype: { start: (...a: unknown[]) => unknown } } };
    const start = Controller.prototype.start;
    Controller.prototype.start = function (this: { options: Record<string, string> }, ...a: unknown[]) {
        const state = process.env.NOGA_RADIO_STATE!;
        this.options.databasePath = join(state, "database.db");
        this.options.databaseBackupPath = join(state, "database.db.backup");
        this.options.backupPath = join(state, "coordinator_backup.json");
        return start.apply(this, a);
    };
} else if (control === "allow_lastseen") {
    const records = await import(pathToFileURL(join(dist, "records.js")).href) as { DEVICE_KEYS: string[] };
    records.DEVICE_KEYS.push("lastSeen");
} else if (control === "timer_write") {
    const { StateStore } = await import(pathToFileURL(join(dist, "state-store.js")).href) as { StateStore: { prototype: { open: (...a: unknown[]) => unknown } } };
    const open = StateStore.prototype.open;
    StateStore.prototype.open = function (this: { diskDir: string; memoryDir: string }, ...a: unknown[]) {
        const r = open.apply(this, a);
        setInterval(() => copyFileSync(join(this.memoryDir, "database.db"), join(this.diskDir, "database.db")), 300_000);
        return r;
    };
} else if (control === "backup_memory") {
    // herdsman's copies, with network.json beside them, are what backup_create would hand core.
    const svc = await import(pathToFileURL(serviceModule).href) as { backupSource: { dir: (s: { memoryDir: string; diskDir: string }) => string } };
    svc.backupSource.dir = (s) => {
        copyFileSync(join(s.diskDir, "network.json"), join(s.memoryDir, "network.json"));
        return s.memoryDir;
    };
} else if (control.startsWith("enospc:")) {
    const [, trigger, nth = "1"] = control.split(":");
    const { StateStore } = await import(pathToFileURL(join(dist, "state-store.js")).href) as { StateStore: { prototype: { persist: (t: string, ...a: unknown[]) => unknown } } };
    const persist = StateStore.prototype.persist;
    let calls = 0;
    StateStore.prototype.persist = function (this: unknown, t: string, ...a: unknown[]) {
        if (t === trigger && (calls += 1) >= Number(nth)) throw Object.assign(new Error("no space left on device (synthetic)"), { code: "ENOSPC" });
        return persist.call(this, t, ...a);
    };
} else if (control === "second_binding_fails") {
    const Endpoint = req("zigbee-herdsman/dist/controller/model/endpoint.js").default;
    const save = Endpoint.prototype.saveBindings;
    let edits = 0;
    Endpoint.prototype.saveBindings = function (binds: unknown[]) {
        if (armed && ++edits === 2) throw new Error("second peer edit failed");
        return save.call(this, binds);
    };
} else if (control === "dbsave_fails") {
    const { Controller } = req("zigbee-herdsman") as { Controller: { prototype: { databaseSave: (...a: unknown[]) => unknown } } };
    const databaseSave = Controller.prototype.databaseSave;
    Controller.prototype.databaseSave = function (this: unknown, ...a: unknown[]) {
        if (armed) throw Object.assign(new Error("no space left on device (synthetic)"), { code: "ENOSPC" });
        return databaseSave.apply(this, a);
    };
} else if (control !== "none" && control !== "hung_start" && !startError) {
    process.stderr.write(`unknown control ${control}\n`);
    process.exit(2);
}

// The test's channel: fd 3.
const ctl = new Socket({ fd: 3, readable: true, writable: true });
let buf = "";
ctl.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
        const text = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        void command(JSON.parse(text) as Command);
    }
});
ctl.on("error", () => undefined);
const answer = (o: Record<string, unknown>): void => { ctl.write(`${JSON.stringify(o)}\n`); };

interface Command { op: string; name?: string; times?: number; ms?: number; ieee?: string; nwk?: number; endpoint?: number; cluster?: number; hex?: string }
async function command(c: Command): Promise<void> {
    // Bytes the test gives: one ZCL frame of a device, or bytes on the port as they are.
    if (c.op === "zcl" || c.op === "bytes") {
        if (!adapter) return answer({ ok: false, error: "no adapter yet" });
        const bytes = Buffer.from(c.hex!, "hex");
        if (c.op === "bytes") adapter.transport.emit("data", bytes);
        else feed(adapter, zcl(c.ieee!, c.endpoint!, c.cluster!, [...bytes], c.nwk), () => undefined);
        await settle();
        return answer({ ok: true });
    }
    if (c.op === "feed") {
        if (adapter && c.name === "join_then_announce") {
            adapter.emit("deviceJoined", { ieeeAddr: OCC, networkAddress: OCC_MOVED });
            await settle();
            for (const f of MEMBERSHIP.moved!()) if (f.kind === "zdo") feed(adapter, f, () => {});
            await settle();
            return answer({ ok: true });
        }
        const make = HELD[c.name!] ?? MEMBERSHIP[c.name!];
        if (!adapter || !make) return answer({ ok: false, error: !adapter ? "no adapter yet" : `no fixture ${c.name}` });
        for (let i = 0; i < (c.times ?? 1); i += 1) {
            for (const f of make()) {
                feed(adapter, f, (t, ns) => loggerModule.logger.error(t, ns));
                await settle();
            }
        }
        return answer({ ok: true });
    }
    if (c.op === "advance") return answer({ ok: true, fired: await advance(c.ms!) });
    if (c.op === "state") return answer({ ok: true, frame_counter: adapter?.frameCounter ?? null, wall, moved, fakes: fakes.map((f) => f.ms) });
    return answer({ ok: false, error: `unknown op ${c.op}` });
}

const { serve } = await import(pathToFileURL(serviceModule).href) as { serve: () => Promise<void> };
await serve();
armed = true;
answer({ ready: true });
