// The radio service daemon: owns the serial port and the Zigbee network,
// emits every frame from the coordinator unchanged with a receipt stamp,
// and accepts commands over a local Unix socket (docs/protocol.md).
//
// SABBATH-RECORDS-CLOSED-1 (os #654; SABBATH-PILOT-SCOPE-1 piece 5): a report received from a device changes no byte
// that outlives this process. The stream goes to the socket only (its memory backlog and its subscribers), never to
// stdout; herdsman's text goes nowhere, and its warnings and errors are written to the events file by level and
// namespace only while no frame can arrive (events.ts). herdsman works on copies in the memory directory
// (NOGA_RADIO_DATA, a tmpfs); the directory on disk (NOGA_RADIO_STATE) is written through the state store
// (state-store.ts, records.ts), in each file's closed form, at four moments only: the start, a command from core, a
// pairing's own event while core's join window is open, and a clean stop. Never on a timer, never from a frame.

import { createRequire } from "node:module";
import { chmodSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";
import { tapFrames, type Transport, type Line } from "./tap.js";
import { tapEzsp, type AshLike } from "./tap-ember.js";
import { tapSlip } from "./tap-deconz.js";
import { DOOR_LOCK, type Locks } from "./door-lock.js";
import { monoMs, stamp, type Stamp } from "./stamp.js";
import { parseSend, parseWait, type SendRequest } from "./send.js";
import { Sends, WITHDRAWN_TEXT } from "./fence.js";
import { OPS, parseForget, parseLeave } from "./leave.js";
import { parseZdo, zdoPayload } from "./zdo.js";
import { transportOptions, type AdapterKind } from "./adapters.js";
import { watchAntenna, type Alive } from "./alive.js";
import { sendDeconz, sendEmber, sendZstack, type DeconzLike, type EmberLike, type SendOutcome, type ZStackLike } from "./senders.js";
import * as paths from "./paths.js";
import { backupInfo } from "./paths.js";
import { readRadioBackup } from "./backup.js";
import { backupPeerAllowed, backupPeerUid, peerCredentials } from "./peercred.js";
import { ERRNO_NAMES, ERROR_CLASSES, EventsWriter } from "./events.js";
import { StateStore, StoreError, type Trigger } from "./state-store.js";
import { RADIO_EVENTS, RADIO_FILES, RADIO_OPS } from "./records.js";

/** v2 (§23): `frame` carries `adapter`; `service_start` and `status` report it. Every other field as in v1. */
export const PROTOCOL_VERSION = 2;
const BACKLOG_MAX = 20000;
/** systemd: RestartPreventExitStatus=78 (EX_CONFIG) so a missing network config is not retried. */
export const EXIT_NO_NETWORK = 78;
/** The same exit status for any configuration the service refuses (an unknown NOGA_RADIO_ADAPTER, its directories): never a retry loop. */
export const EXIT_CONFIG = 78;
/**
 * REVIEW-663 F1 (os #687): a change a command made in herdsman's memory (a leave, a forget) could not be saved to disk.
 * The service exits so that it starts again from the records on disk, which its reply described; EX_TEMPFAIL, so systemd
 * restarts it once (Restart=on-failure), and a start whose own save fails refuses with 78: never a retry loop.
 */
export const EXIT_NOT_SAVED = 75;
/** The reply's error when a command is refused because the records could not be saved first: nothing was done. */
export const NOT_SAVED_BEFORE = "the radio's records could not be saved to disk; nothing was done";
/** The reply's error when the change was made in memory and its save failed: the service restarts from the disk. */
export const NOT_SAVED_AFTER = "the radio's records could not be saved to disk; the change is not kept, and the service restarts from the records on disk";

const require = createRequire(import.meta.url);
const herdsman = require("zigbee-herdsman") as typeof import("zigbee-herdsman");
const herdsmanVersion = (require("zigbee-herdsman/package.json") as { version: string }).version;
const serviceVersion = (require("../package.json") as { version: string }).version;
// Single point of contact with herdsman internals: we wrap Adapter.create so the
// transport tap is attached before the port is opened and the first byte arrives.
const AdapterModule = require("zigbee-herdsman/dist/adapter/adapter.js") as {
    Adapter: { create: (...args: unknown[]) => Promise<HerdsmanAdapter> };
};
/** How long the send op waits for the adapter's transmit confirm before replying data_confirm: null. herdsman's znp default. */
const DATA_CONFIRM_WAIT_MS = 10000;

/** What the service touches of herdsman's adapter object, whichever adapter it is. */
type HerdsmanAdapter = { transport: Transport; hasZdoMessageOverhead: boolean } & Partial<ZStackLike> & Partial<EmberLike & { ezsp: { ash: AshLike; version: number; ezspNop(): Promise<unknown> } }> & Partial<DeconzLike>;

interface NetworkConfig { panID: number; extendedPanID: number[]; networkKey: number[]; channel: number }

const backlog: string[] = [];
const subscribers = new Set<Socket>();
let events: EventsWriter | null = null;
/** SEND-EXPIRY-1 (#3238): the sends that have not left yet. */
const sends = new Sends(monoMs);

/** One stream line: to the memory backlog and to every subscriber on the socket. Nothing else (no stdout). */
function emit(line: Line): Stamp {
    const st = stamp();
    const text = JSON.stringify({ v: PROTOCOL_VERSION, ...line, ...st });
    backlog.push(text);
    if (backlog.length > BACKLOG_MAX) backlog.shift();
    for (const s of subscribers) s.write(text + "\n");
    return st;
}

function reply(sock: Socket, line: Line): void {
    sock.write(JSON.stringify({ v: PROTOCOL_VERSION, ...line, ...stamp() }) + "\n");
}

/** An event line (events.ts): closed fields only; a line the grammar refuses is not written. */
function ev(type: string, fields: Record<string, unknown>): void {
    events?.write(type, fields);
}

/** An error's code for the events file: a store's code, an errno name, or the error's class; never its message. */
function codeOf(e: unknown, fallback: string): string {
    if (e instanceof StoreError) return e.code === "dirs" ? "dirs" : e.code;
    const errno = (e as { code?: unknown })?.code;
    if (typeof errno === "string" && ERRNO_NAMES.includes(errno)) return errno;
    return fallback;
}
function errorClass(e: unknown): string {
    const n = (e as { constructor?: { name?: unknown } })?.constructor?.name;
    return typeof n === "string" && (ERROR_CLASSES as readonly string[]).includes(n) ? n : "other";
}

function ieeeNwk(device: { ieeeAddr: string; networkAddress: number }): { ieee: string; nwk: string } {
    return { ieee: device.ieeeAddr, nwk: "0x" + device.networkAddress.toString(16).padStart(4, "0") };
}

async function alreadyRunning(): Promise<boolean> {
    if (!existsSync(paths.socketPath)) return false;
    return new Promise((resolve) => {
        const c = connect(paths.socketPath);
        c.once("connect", () => { c.destroy(); resolve(true); });
        c.once("error", () => resolve(false));
    });
}

/** Every path herdsman is given lies in the memory directory: never a path on disk. */
export function libraryPaths(store: StateStore): { databasePath: string; databaseBackupPath: string; backupPath: string } {
    const p = {
        databasePath: store.memoryPath("database.db"),
        databaseBackupPath: store.memoryPath("database.db.backup"),
        backupPath: store.memoryPath("coordinator_backup.json"),
    };
    const mem = resolve(store.memoryDir!);
    for (const v of Object.values(p)) {
        const r = relative(mem, resolve(v));
        if (r === "" || r.startsWith("..") || isAbsolute(r)) throw new StoreError("dirs", "a library path outside the memory directory");
    }
    return p;
}

/**
 * Where backup_create reads the three files it hands core: the directory on disk, in their closed forms, never herdsman's
 * copies in memory (os #654). An object so that the defining test's removal control can point it elsewhere and show
 * that the test then fails; nothing in the service changes it.
 */
export const backupSource = { dir: (store: StateStore): string => store.diskDir };

function refuse(where: string, code: string, exitCode: number): never {
    ev("error", { where, code });
    ev("service_stop", { reason: exitCode === EXIT_CONFIG ? "config" : "exit", exit_code: exitCode });
    process.exit(exitCode);
}

export async function serve(): Promise<void> {
    const dirs = paths.serveDirs();
    // Without the directory on disk there is nowhere to write even an event; the exit status says it (78, not retried).
    if ("error" in dirs) process.exit(EXIT_CONFIG);
    events = new EventsWriter({ dir: dirs.state, grammar: RADIO_EVENTS });
    events.libraryGate(true);
    process.on("uncaughtException", (e) => { ev("error", { where: "uncaught", code: errorClass(e) }); process.exit(1); });
    process.on("unhandledRejection", (e) => { ev("error", { where: "uncaught", code: errorClass(e) }); process.exit(1); });

    const setting = paths.adapterSetting;
    const kind: AdapterKind = "adapter" in setting ? setting.adapter : "zstack";
    emit({ type: "service_start", port: paths.serialPath, transport: paths.transport, adapter: "adapter" in setting ? setting.adapter : null, data_dir: dirs.memory, herdsman: herdsmanVersion, node: process.version, pid: process.pid });
    ev("service_start", { service: "radio", instance: paths.instance, version: serviceVersion, protocol_version: PROTOCOL_VERSION, runtime_version: process.version, adapter: "adapter" in setting ? setting.adapter : "other", transport: paths.transport.kind });
    if ("error" in setting) {
        emit({ type: "error", where: "startup", message: setting.error });
        refuse("startup", "config_adapter", EXIT_CONFIG);
    }
    const portOptions = transportOptions(kind, process.env);
    if ("error" in portOptions) {
        emit({ type: "error", where: "startup", message: portOptions.error });
        refuse("startup", "config_transport", EXIT_CONFIG);
    }

    if (!existsSync(paths.networkFile)) {
        emit({ type: "error", where: "startup", message: `no network config at ${paths.networkFile}; forming a network needs an explicit 'noga-radio init-network --yes-form-new-network'` });
        refuse("startup", "no_network", EXIT_NO_NETWORK);
    }
    const net = JSON.parse(readFileSync(paths.networkFile, "utf8")) as NetworkConfig;

    if (await alreadyRunning()) {
        emit({ type: "error", where: "startup", message: `another service answers on ${paths.socketPath}` });
        refuse("startup", "already_running", 1);
    }
    if (existsSync(paths.socketPath)) unlinkSync(paths.socketPath);

    // The start (trigger a): old files brought to their closed form, the memory directory emptied and rebuilt.
    // LABHUB-KEEP-ALL-1 (FIX-908, #913): with the hub's keep-all setting on, the store copies a file's bytes to its archive
    // before it rewrites it (state-store.ts); the first copy in this process is one data_held line.
    let archiveTold = false;
    const store = new StateStore({
        diskDir: dirs.state, memoryDir: dirs.memory, files: RADIO_FILES,
        onPreserved: () => { if (!archiveTold) { archiveTold = true; ev("data_held", { path: "state_archive", ruling: "F-0044" }); } },
    });
    let lib: ReturnType<typeof libraryPaths>;
    try {
        const opened = store.open();
        if (opened.unknown.length > 0) ev("error", { where: "state_store", code: "unknown_file" });
        lib = libraryPaths(store);
    } catch (e) {
        emit({ type: "error", where: "startup", message: `the radio's records: ${(e as Error).message}` });
        refuse("state_store", codeOf(e, "form_refused"), EXIT_CONFIG);
    }

    // herdsman's text never leaves the process: debug and info are dropped unread; a warning or an error is one events
    // line by level and namespace, and only while the gate is open (no frame can arrive). No variable turns more on.
    herdsman.setLogger({
        debug: () => undefined,
        info: () => undefined,
        warning: (_m, ns) => { events?.library("warning", ns); },
        error: (_m, ns) => { events?.library("error", ns); },
    });

    // What herdsman's own table says, for the rule on a door lock's messages (door-lock.ts, os #3280).
    const locks: Locks = {
        maker: (source, ieee) => (ieee !== null ? controller.getDeviceByIeeeAddr(ieee) : source !== null ? controller.getDeviceByNetworkAddress(Number(source)) : undefined)?.manufacturerName ?? null,
        any: () => controller.getDevicesIterator((d) => d.endpoints.some((e) => e.inputClusters.includes(DOOR_LOCK))).next().done !== true,
    };

    let adapter: HerdsmanAdapter | null = null;
    /** RADIO-HUNG-1 (#3896): whether the coordinator still answers (alive.ts); `sending`: the sends on their way, which no question disturbs. */
    let alive: Alive | null = null;
    let sending = 0;
    let portClosed = false;
    const originalCreate = AdapterModule.Adapter.create.bind(AdapterModule.Adapter);
    AdapterModule.Adapter.create = async (...args: unknown[]) => {
        // From here a frame can arrive: library text is no longer written, it could be one a report caused.
        events?.libraryGate(false);
        const a = await originalCreate(...args);
        adapter = a;
        // Each tap emits the adapter's own frames, after its link layer is undone (docs/protocol.md, frame).
        if (kind === "zstack") {
            tapFrames(a.transport, (l) => emit(l.type === "frame" ? { ...l, adapter: "zstack" } : l), locks);
        } else if (kind === "ember") {
            const ezsp = a.ezsp!;
            tapEzsp(ezsp.ash, () => ezsp.version, emit, locks);
            a.transport.on("close", (e?: unknown) => emit({ type: "port_closed", error: e ? String(e) : null }));
        } else {
            tapSlip(a.transport, emit, locks);
        }
        a.transport.on("close", () => { portClosed = true; });
        alive = watchAntenna(kind, a, emit, () => sending > 0);
        return a;
    };

    /** The adapter's own unicast call and its transmit confirm (senders.ts). The payload is never parsed here. */
    function sendRaw(a: HerdsmanAdapter, r: SendRequest): Promise<SendOutcome> {
        if (kind === "ember") return sendEmber(a as EmberLike, r, DATA_CONFIRM_WAIT_MS);
        if (kind === "deconz") return sendDeconz(a as DeconzLike, r, DATA_CONFIRM_WAIT_MS);
        return sendZstack(a as ZStackLike, r, DATA_CONFIRM_WAIT_MS);
    }

    const controller = new herdsman.Controller({
        network: { panID: net.panID, extendedPanID: net.extendedPanID, networkKey: net.networkKey, channelList: [net.channel] },
        transport: { path: paths.serialPath, adapter: kind, ...portOptions },
        databasePath: lib.databasePath,
        databaseBackupPath: lib.databaseBackupPath,
        backupPath: lib.backupPath,
        adapter: { disableLED: false },
        acceptJoiningDeviceHandler: async () => true,
    });

    let started: string | null = null;
    // No later command, pairing event or clean stop may flush a partial edit while
    // failClosed is waiting for the refusal to reach its socket.
    let restarting = false;

    /**
     * The library's copies to disk, closed, at one of the four triggers (state-store.ts). False when they were not saved;
     * the failure is an event, and every caller acts on the false (REVIEW-663 F1: an event is not a refusal).
     */
    function persist(trigger: Trigger, o: { onlyAbsent?: boolean } = {}): boolean {
        if (restarting) return false;
        try {
            store.persist(trigger, o);
            return true;
        } catch (e) {
            ev("error", { where: "state_store", code: codeOf(e, "disk_write") });
            return false;
        }
    }
    /**
     * herdsman's model to its memory copy (its own databaseSave), then the closed form to disk. False when either failed:
     * a model that could not be written to memory is not saved from the older copy that lies there.
     */
    function save(trigger: Trigger): boolean {
        if (started) {
            try { (controller as unknown as { databaseSave(): void }).databaseSave(); } catch (e) {
                ev("error", { where: "state_store", code: codeOf(e, "disk_write") });
                return false;
            }
        }
        return persist(trigger);
    }
    /**
     * Before a command that changes something (trigger b): what herdsman holds is saved first, so that a disk that cannot
     * take it refuses the command before anything is sent or changed. A refusal here is true: nothing was done.
     */
    function refusedUnsaved(sock: Socket, op: (typeof RADIO_OPS)[number]): void {
        ev("command", { op, result: "refused" });
        reply(sock, { type: "reply", op, ok: false, saved: false, error: NOT_SAVED_BEFORE });
    }
    /**
     * After a leave or a forget changed herdsman's memory and its save failed: the reply says the change is not kept (with
     * what was really done: the leave's request was sent), then the service exits and starts again from the disk, which
     * still lists the device, as the reply said. It never goes on with a memory the disk does not hold.
     */
    function failClosed(sock: Socket, op: "leave" | "forget", line: Line): void {
        restarting = true;
        ev("command", { op, result: "refused" });
        ev("service_stop", { reason: "exit", exit_code: EXIT_NOT_SAVED });
        const exit = (): never => process.exit(EXIT_NOT_SAVED);
        sock.write(JSON.stringify({ v: PROTOCOL_VERSION, ...line, ...stamp() }) + "\n", exit);
        setTimeout(exit, 1000);
    }

    // herdsman keeps the last value of every attribute a device sends, and writes them to its memory copy. Of a door lock it
    // keeps none: one of them can be the code that opened the door (door-lock.ts). This event comes in the same step.
    controller.on("message", (d) => { delete d.endpoint.clusters.closuresDoorLock; });

    // A pairing's own events while core's join window is open (trigger c); a device that joined in the window keeps the
    // trigger until its interview ends. Anything else (an address a device's frame brings, an announce, a leave) waits
    // in memory for the next command or a clean stop. A pairing's save that fails is an event and answers nobody: what it
    // held waits in memory like the rest, and the next command saves it first or is refused (refusedUnsaved).
    const pairing = new Set<string>();
    controller.on("permitJoinChanged", (d) => emit({ type: "permit_join", permitted: d.permitted, time: d.time ?? null, origin: "herdsman" }));
    controller.on("deviceJoined", (d) => {
        emit({ type: "device_joined", ...ieeeNwk(d.device), origin: "herdsman" });
        if (controller.getPermitJoin()) {
            pairing.add(d.device.ieeeAddr);
            save("join_window");
        }
    });
    controller.on("deviceAnnounce", (d) => emit({ type: "device_announce", ...ieeeNwk(d.device), origin: "herdsman" }));
    controller.on("deviceInterview", (d) => {
        emit({ type: "device_interview", status: d.status, ...ieeeNwk(d.device), origin: "herdsman" });
        const ieee = d.device.ieeeAddr;
        if (pairing.has(ieee) || controller.getPermitJoin()) {
            if (d.status !== "started") {
                save("join_window");
                pairing.delete(ieee);
            }
        }
    });
    controller.on("deviceLeave", (d) => emit({ type: "device_leave", ieee: d.ieeeAddr, origin: "herdsman" }));
    controller.on("deviceNetworkAddressChanged", (d) => emit({ type: "device_nwk_address_changed", ...ieeeNwk(d.device), origin: "herdsman" }));
    controller.on("adapterDisconnected", () => {
        // ember: herdsman gave up on a command that nobody answered. A port that closed is another matter, and has its own line.
        if (!portClosed) alive?.ended();
        emit({ type: "adapter_disconnected", origin: "herdsman" });
        ev("link", { state: "down" });
        ev("service_stop", { reason: "exit", exit_code: 1 });
        process.exit(1);
    });

    const server = createServer((sock) => {
        let buf = "";
        sock.on("error", () => subscribers.delete(sock));
        sock.on("close", () => subscribers.delete(sock));
        sock.setEncoding("utf8");
        sock.on("data", (chunk: string) => {
            buf += chunk;
            if (!chunk.includes("\n")) return;
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
                const text = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (text) void handle(sock, text);
            }
        });
    });

    async function handle(sock: Socket, text: string): Promise<void> {
        if (restarting) {
            sock.end();
            return;
        }
        let req: { op?: string; seconds?: unknown } & Record<string, unknown>;
        try { req = JSON.parse(text); } catch { return reply(sock, { type: "reply", ok: false, error: "not json" }); }
        const op = (RADIO_OPS as readonly string[]).includes(req.op as string) ? req.op as (typeof RADIO_OPS)[number] : null;
        try {
            switch (req.op) {
                case "subscribe":
                    for (const l of backlog) sock.write(l + "\n");
                    subscribers.add(sock);
                    return;
                case "status": {
                    const base = { type: "status", network_start: started, port: paths.serialPath, transport: paths.transport, adapter: kind, backup: backupInfo(), herdsman: herdsmanVersion, ops: OPS, antenna: alive?.view() ?? { last_heard_mono_ms: null, silent: null } };
                    if (!started) return reply(sock, { ...base, ok: true });
                    const [coordinator, network] = await Promise.all([controller.getCoordinatorVersion(), controller.getNetworkParameters()]);
                    const devices = [...controller.getDevicesIterator()].map((d) => ({
                        ...ieeeNwk(d), kind: d.type, interview: d.interviewState, source: "herdsman database",
                    }));
                    return reply(sock, {
                        ...base, ok: true, coordinator,
                        network: { pan_id: "0x" + network.panID.toString(16).padStart(4, "0"), extended_pan_id: network.extendedPanID, channel: network.channel, nwk_update_id: network.nwkUpdateID },
                        permit_join: { open: controller.getPermitJoin(), ends_epoch_ms: controller.getPermitJoinEnd() ?? null },
                        devices,
                    });
                }
                case "permit_join": {
                    const s = req.seconds;
                    if (typeof s !== "number" || !Number.isInteger(s) || s < 0 || s > 254) {
                        ev("command", { op: "permit_join", result: "refused" });
                        return reply(sock, { type: "reply", op: "permit_join", ok: false, error: "seconds must be an integer 0..254" });
                    }
                    if (!started) {
                        ev("command", { op: "permit_join", result: "refused" });
                        return reply(sock, { type: "reply", op: "permit_join", ok: false, error: "network not started" });
                    }
                    if (!save("command")) return refusedUnsaved(sock, "permit_join");
                    emit({ type: "command", op: "permit_join", seconds: s });
                    await controller.permitJoin(s);
                    ev("command", { op: "permit_join", result: "ok" });
                    return reply(sock, { type: "reply", op: "permit_join", ok: true, seconds: s });
                }
                case "send": {
                    const parsed = parseSend(req, kind);
                    if ("error" in parsed) {
                        ev("command", { op: "send", result: "refused" });
                        return reply(sock, { type: "reply", op: "send", ok: false, error: parsed.error });
                    }
                    if (!started || !adapter) {
                        ev("command", { op: "send", result: "refused" });
                        return reply(sock, { type: "reply", op: "send", ok: false, error: "network not started" });
                    }
                    const terms = parseWait(req);
                    if ("error" in terms || (terms.id !== null && sends.has(terms.id))) {
                        ev("command", { op: "send", result: "refused" });
                        return reply(sock, { type: "reply", op: "send", ok: false, error: "error" in terms ? terms.error : "a send with this id is waiting" });
                    }
                    if (!save("command")) return refusedUnsaved(sock, "send");
                    const r = parsed.request;
                    const request = emit({
                        type: "command", op: "send", dst_nwk: req.dst_nwk, dst_endpoint: r.dst_endpoint, src_endpoint: r.src_endpoint,
                        profile_id: r.profile_id, cluster_id: r.cluster_id, payload_hex: r.payload.toString("hex"),
                    });
                    const to = adapter;
                    sending += 1;
                    const { out, handoff, reason, written } = await sends.run(terms, () => sock.destroyed || sock.readableEnded, (fence) => sendRaw(to, { ...r, fence })).finally(() => { sending -= 1; });
                    // A frame that was not written has no id and no confirm: the coordinator never saw it.
                    const wrote = reason === null ? out : null;
                    const result = {
                        op: "send", request, aps_trans_id: wrote?.aps_trans_id ?? null, data_confirm: wrote?.data_confirm ?? null, data_confirm_wait_ms: DATA_CONFIRM_WAIT_MS,
                        handoff, handoff_reason: reason, written_mono_ms: written,
                    };
                    // The coordinator said nothing of the frame, neither that it took it nor a confirm: deCONZ's driver gives no error for that.
                    const lost = handoff === "unknown" && result.data_confirm === null ? "the coordinator did not answer the request: whether the frame left is not known" : undefined;
                    const error = reason !== null ? WITHDRAWN_TEXT[reason] : out?.error ?? lost;
                    if (error !== undefined) {
                        emit({ type: "error", where: "op send", message: error, request_seq: request.seq });
                        ev("error", { where: "op_send", code: "send_failed" });
                        ev("command", { op: "send", result: "refused" });
                        return reply(sock, { type: "reply", ok: false, ...result, error });
                    }
                    // The frame was handed to the radio: its reply is the transmission's own result. The records were
                    // saved before it; a send changes nothing herdsman keeps.
                    ev("command", { op: "send", result: result.data_confirm === null ? "timeout" : "ok" });
                    return reply(sock, { type: "reply", ok: true, ...result });
                }
                case "cancel": {
                    // SEND-EXPIRY-1: ends a send that waits. It reads nothing, saves nothing and sends nothing; the send answers for itself.
                    if (typeof req.id !== "string" || req.id.length < 1 || req.id.length > 64) return reply(sock, { type: "reply", op: "cancel", ok: false, error: "id must be a string of 1..64 characters" });
                    return reply(sock, { type: "reply", op: "cancel", ok: true, id: req.id, cancelled: sends.cancel(req.id) });
                }
                case "leave": {
                    // A3: herdsman's removeFromNetwork() (Mgmt_Leave_req without rejoin, then its database entry). One reply.
                    if (!started) {
                        ev("command", { op: "leave", result: "refused" });
                        return reply(sock, { type: "reply", op: "leave", ok: false, error: "network not started" });
                    }
                    const parsed = parseLeave(req, (ieee) => {
                        const d = controller.getDeviceByIeeeAddr(ieee);
                        return d ? { ...ieeeNwk(d), type: d.type } : undefined;
                    });
                    if ("error" in parsed) {
                        ev("command", { op: "leave", result: "refused" });
                        return reply(sock, { type: "reply", op: "leave", ok: false, ieee: req.ieee ?? null, error: parsed.error });
                    }
                    if (!save("command")) return refusedUnsaved(sock, "leave");
                    const request = emit({ type: "command", op: "leave", ieee: parsed.device.ieee, nwk: parsed.device.nwk });
                    try {
                        await controller.getDeviceByIeeeAddr(parsed.device.ieee)!.removeFromNetwork();
                    } catch (e) {
                        emit({ type: "error", where: "op leave", message: (e as Error).message, request_seq: request.seq });
                        ev("error", { where: "op_leave", code: "leave_failed" });
                        // As before this round: what herdsman's attempt left in memory is saved, the refusal stands either way.
                        save("command");
                        ev("command", { op: "leave", result: "refused" });
                        return reply(sock, { type: "reply", op: "leave", ok: false, request, ieee: parsed.device.ieee, error: (e as Error).message });
                    }
                    // herdsman sent Mgmt_Leave_req, had its answer and dropped the entry in memory. Unsaved, the disk still
                    // lists the device: the reply says so (no removed_from_database) and the service starts again from it.
                    if (!save("command")) {
                        return failClosed(sock, "leave", { type: "reply", op: "leave", ok: false, request, ieee: parsed.device.ieee, leave_sent: true, saved: false, error: NOT_SAVED_AFTER });
                    }
                    ev("command", { op: "leave", result: "ok" });
                    return reply(sock, { type: "reply", op: "leave", ok: true, request, ieee: parsed.device.ieee, removed_from_database: true });
                }
                case "forget": {
                    // Phase B (§13): herdsman's removeFromDatabase() only: nothing is sent to the device. One reply.
                    if (!started) {
                        ev("command", { op: "forget", result: "refused" });
                        return reply(sock, { type: "reply", op: "forget", ok: false, error: "network not started" });
                    }
                    const parsed = parseForget(req, (ieee) => {
                        const d = controller.getDeviceByIeeeAddr(ieee);
                        return d ? { ...ieeeNwk(d), type: d.type } : undefined;
                    });
                    if ("error" in parsed) {
                        ev("command", { op: "forget", result: "refused" });
                        return reply(sock, { type: "reply", op: "forget", ok: false, ieee: req.ieee ?? null, error: parsed.error });
                    }
                    if (!save("command")) return refusedUnsaved(sock, "forget");
                    const ieee = "absent" in parsed ? parsed.absent : parsed.device.ieee;
                    const request = emit({ type: "command", op: "forget", ieee, nwk: "absent" in parsed ? null : parsed.device.nwk });
                    try {
                        const device = controller.getDeviceByIeeeAddr(ieee);
                        // Peer endpoints own their outgoing bindings. Edit only the local copies,
                        // including unresolved targets. An over-the-air unbind would send a frame.
                        for (const peer of controller.getDevicesIterator()) {
                            if (peer === device) continue;
                            for (const ep of peer.endpoints) {
                                const binds = ep.toDatabaseRecord().binds as Parameters<typeof ep.saveBindings>[0];
                                const keep = binds.filter(b => b.type !== "endpoint" || b.deviceIeeeAddress !== ieee);
                                if (keep.length !== binds.length) ep.saveBindings(keep);
                            }
                        }
                        device?.removeFromDatabase(true); // discard the cached pairing as well
                        pairing.delete(ieee);
                    } catch (e) {
                        emit({ type: "error", where: "op forget", message: (e as Error).message, request_seq: request.seq });
                        ev("error", { where: "op_forget", code: "forget_failed" });
                        // A peer or group may already have changed in herdsman's memory copy.
                        // Discard it and restart from the pre-command save.
                        return failClosed(sock, "forget", { type: "reply", op: "forget", ok: false, request, ieee, frames_sent: 0, saved: false, error: "local edit failed; restarting from the pre-command database" });
                    }
                    if (!save("command")) {
                        return failClosed(sock, "forget", { type: "reply", op: "forget", ok: false, request, ieee, frames_sent: 0, saved: false, error: NOT_SAVED_AFTER });
                    }
                    ev("command", { op: "forget", result: "ok" });
                    const result = "absent" in parsed ? { already_absent: true, saved: true } : { removed_from_database: true };
                    return reply(sock, { type: "reply", op: "forget", ok: true, request, ieee, ...result, frames_sent: 0 });
                }
                case "zdo": {
                    // F2: one ZDO request through herdsman's own ZDO path (adapter.sendZdo, as its interview does), not
                    // waiting for the response: that arrives in the stream like every frame. One reply once handed over.
                    const parsed = parseZdo(req, (nwk) => controller.getDeviceByNetworkAddress(nwk) !== undefined, {
                        ieeeOf: (nwk) => controller.getDeviceByNetworkAddress(nwk)?.ieeeAddr ?? null,
                        coordinatorIeee: () => controller.getDevicesByType("Coordinator")[0]?.ieeeAddr ?? null,
                        has: (ieee) => controller.getDeviceByIeeeAddr(ieee) !== undefined,
                    });
                    if ("error" in parsed) {
                        ev("command", { op: "zdo", result: "refused" });
                        return reply(sock, { type: "reply", op: "zdo", ok: false, error: parsed.error });
                    }
                    if (!started || !adapter) {
                        ev("command", { op: "zdo", result: "refused" });
                        return reply(sock, { type: "reply", op: "zdo", ok: false, error: "network not started" });
                    }
                    if (!save("command")) return refusedUnsaved(sock, "zdo");
                    const z = parsed.request;
                    const dev = controller.getDeviceByNetworkAddress(z.dst_nwk);
                    const request = emit({ type: "command", op: "zdo", dst_nwk: req.dst_nwk, cluster_id: z.cluster_id, name: z.name, payload_hex: z.payload.toString("hex") });
                    try {
                        // §23: herdsman's ember and deconz adapters take the ZDP payload with a leading TSN byte and
                        // write their own TSN into it (hasZdoMessageOverhead); zstack takes it without (Z-Stack numbers it).
                        const payload = zdoPayload(z.payload, adapter.hasZdoMessageOverhead);
                        await (adapter as unknown as { sendZdo: (ieee: string, nwk: number, cluster: number, payload: Buffer, disableResponse: boolean) => Promise<unknown> })
                            .sendZdo(dev?.ieeeAddr ?? "0x0000000000000000", z.dst_nwk, z.cluster_id, payload, true);
                    } catch (e) {
                        emit({ type: "error", where: "op zdo", message: (e as Error).message, request_seq: request.seq });
                        ev("error", { where: "op_zdo", code: "zdo_failed" });
                        ev("command", { op: "zdo", result: "refused" });
                        return reply(sock, { type: "reply", op: "zdo", ok: false, request, error: (e as Error).message });
                    }
                    ev("command", { op: "zdo", result: "ok" });
                    return reply(sock, { type: "reply", op: "zdo", ok: true, request, cluster_id: z.cluster_id, name: z.name });
                }
                case "backup_create": {
                    // §28 H3: herdsman writes its database and a fresh coordinator backup (controller.backup()) to its
                    // memory copies; the state store saves their closed forms to disk (trigger b), and the instance's
                    // three files ON DISK go back to the requester only: never herdsman's copies (os #654). The stream
                    // carries the command line and the sizes, never the files: they hold the network key.
                    // D-10 (the Admin, 2026-11-12): only core's user, by the kernel's peer credentials (peercred.ts); a member
                    // of the socket's group is refused. The refusal is in the stream; nothing else is done.
                    const peer = await peerCredentials(sock);
                    const allowed = backupPeerAllowed(peer, backupPeerUid());
                    if (!allowed.ok) {
                        emit({ type: "error", where: "op backup_create", message: allowed.error, peer: "error" in peer ? null : peer });
                        ev("error", { where: "op_backup_create", code: "peer_refused" });
                        ev("command", { op: "backup_create", result: "refused" });
                        return reply(sock, { type: "reply", op: "backup_create", ok: false, error: allowed.error });
                    }
                    if (!started) {
                        ev("command", { op: "backup_create", result: "refused" });
                        return reply(sock, { type: "reply", op: "backup_create", ok: false, error: "network not started" });
                    }
                    const request = emit({ type: "command", op: "backup_create" });
                    try {
                        await controller.backup();
                    } catch (e) {
                        emit({ type: "error", where: "op backup_create", message: (e as Error).message, request_seq: request.seq });
                        ev("error", { where: "op_backup_create", code: "backup_failed" });
                        ev("command", { op: "backup_create", result: "refused" });
                        return reply(sock, { type: "reply", op: "backup_create", ok: false, request, error: `herdsman could not write its backup: ${(e as Error).message}` });
                    }
                    if (!persist("command")) {
                        ev("command", { op: "backup_create", result: "refused" });
                        return reply(sock, { type: "reply", op: "backup_create", ok: false, request, error: "the radio's records could not be saved to disk" });
                    }
                    const out = readRadioBackup(backupSource.dir(store), kind, herdsmanVersion);
                    if ("error" in out) {
                        emit({ type: "error", where: "op backup_create", message: out.error, request_seq: request.seq });
                        ev("error", { where: "op_backup_create", code: "backup_read" });
                        ev("command", { op: "backup_create", result: "refused" });
                        return reply(sock, { type: "reply", op: "backup_create", ok: false, request, error: out.error });
                    }
                    const bytes = Object.fromEntries(Object.entries(out.backup.files).map(([f, b64]) => [f, Buffer.from(b64, "base64").length]));
                    emit({ type: "backup_created", request_seq: request.seq, adapter: kind, bytes, sha256: out.backup.sha256 });
                    ev("command", { op: "backup_create", result: "ok" });
                    return reply(sock, { type: "reply", op: "backup_create", ok: true, request, backup: out.backup });
                }
                default:
                    return reply(sock, { type: "reply", ok: false, error: `unknown op ${String(req.op)}` });
            }
        } catch (e) {
            emit({ type: "error", where: `op ${String(req.op)}`, message: (e as Error).message });
            if (op) {
                ev("error", { where: `op_${op}`, code: errorClass(e) });
                ev("command", { op, result: "refused" });
            }
            reply(sock, { type: "reply", op: req.op ?? null, ok: false, error: (e as Error).message });
        }
    }

    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    // Product layout (PLAN.md §22 P1a): core runs as another user in the socket's group; the unit asks for 0660.
    // Unset (labhub's user units), the socket keeps the umask's 0700-style mode.
    if (paths.socketMode !== null) chmodSync(paths.socketPath, paths.socketMode);

    let stopping = false;
    const stop = async (signal: string): Promise<void> => {
        if (stopping || restarting) return;
        stopping = true;
        alive?.stop();
        emit({ type: "service_stop", signal });
        try { await controller.stop(); } catch (e) {
            emit({ type: "error", where: "stop", message: (e as Error).message });
            ev("error", { where: "stop", code: "stop_failed" });
        }
        // The port is closed: no frame can arrive any more.
        events?.libraryGate(true);
        // A clean stop (trigger d): herdsman's stop wrote its copies; their closed forms go to disk, then the memory
        // directory is emptied, so nothing of this run outlives it there. REVIEW-663 F1: when they cannot be saved, the
        // memory copies are the only holder of what changed since the last save: they are kept, and the stop is not
        // clean (78: systemd shows the unit failed and does not restart it over them; the next start rebuilds from disk).
        const saved = persist("stop");
        if (saved) store.clearMemory();
        else emit({ type: "error", where: "stop", message: "the radio's records could not be saved to disk; the memory copies are kept" });
        emit({ type: "service_stopped", backup: backupInfo() });
        ev("service_stop", { reason: saved ? "signal" : "exit", exit_code: saved ? 0 : EXIT_CONFIG });
        server.close();
        process.exit(saved ? 0 : EXIT_CONFIG);
    };
    process.on("SIGTERM", () => void stop("SIGTERM"));
    process.on("SIGINT", () => void stop("SIGINT"));

    try {
        started = await controller.start();
    } catch (e) {
        // A port that never opened was never written to. deCONZ's driver closes the port itself when a start gets no answer, so its close says nothing here.
        (alive as Alive | null)?.ended();
        emit({ type: "error", where: "network_start", message: (e as Error).message });
        refuse("network_start", codeOf(e, "start_failed"), 1);
    }
    // After herdsman's own start (trigger a): a file it made that was not on disk (a first coordinator backup, the
    // coordinator's entry in a new database) is saved; when the start formed or restored the network, the whole start is.
    // REVIEW-663 F1: a start whose records cannot be saved is not a start. No network_start line, no link up: the service
    // refuses with 78 (not retried), and the next start begins again from what the disk holds.
    try {
        store.persist("start", { onlyAbsent: started === "resumed" });
    } catch (e) {
        emit({ type: "error", where: "network_start", message: "the radio's records could not be saved to disk" });
        refuse("state_store", codeOf(e, "disk_write"), EXIT_CONFIG);
    }
    const network = await controller.getNetworkParameters();
    emit({
        type: "network_start",
        result: started,
        network: { pan_id: "0x" + network.panID.toString(16).padStart(4, "0"), extended_pan_id: network.extendedPanID, channel: network.channel },
        coordinator: await controller.getCoordinatorVersion(),
        backup: backupInfo(),
    });
    (alive as Alive | null)?.started();
    ev("link", { state: "up" });
}
