#!/usr/bin/env node
// noga-radio: the radio service and its command-line client.
//
//   noga-radio serve                          run the service (systemd unit noga-radio): NOGA_RADIO_STATE (disk) and
//                                             NOGA_RADIO_DATA (memory) both set (paths.ts; os #654); nothing on stdout
//   noga-radio status                         adapter, network state, backup file
//   noga-radio permit-join <seconds>          open the join window (0 closes it)
//   noga-radio stream [--no-follow]           one JSON line per frame or radio event
//   noga-radio send <dst_nwk> <dst_ep> <src_ep> <profile_id> <cluster_id> <payload_hex>
//                                             transmit payload bytes unchanged (AF data request);
//                                             ids in hex (0x...) or decimal
//   noga-radio leave <ieee> --yes-leave       remove one device from this network (A3: herdsman's
//                                             removeFromNetwork, Mgmt_Leave_req without rejoin; destructive;
//                                             F2: refused without --yes-leave)
//   noga-radio forget <ieee> --yes-forget     drop one device from herdsman's database, sending nothing
//                                             (Phase B of §13: a device that cannot answer a leave)
//   noga-radio zdo <dst_nwk> <cluster_id> <payload_hex>
//                                             one ZDO request (F2): Node_Desc_req 0x0002, Simple_Desc_req
//                                             0x0004 or Active_EP_req 0x0005; payload without TSN
//   noga-radio probe <path>                   §23: which coordinator family answers on a serial port or
//                                             tcp://host:port, read-only (USB hint, then Z-Stack, EZSP, deCONZ
//                                             probes); one JSON line; exit 1 when none answered. Never while a
//                                             service holds the port or the antenna.
//   noga-radio backup-restore <backup.json> --yes-restore
//                                             §28 H3: write a backup (the backup_create op's `backup`) of the same
//                                             coordinator family into this instance's data dir, which must hold no
//                                             network; frame counters advanced (backup.ts). The service must be stopped;
//                                             its next start restores the coordinator. Prints no key material.
//   noga-radio backup-match <backup.json>
//                                             §28 H3 D-7: read-only. Whether the coordinator on NOGA_RADIO_PORT holds the
//                                             backup's network: PAN, extended PAN, network key and coordinator IEEE
//                                             (identity.ts; zstack). Prints only matches and non-secret values, never a
//                                             key. The service must be stopped.
//   noga-radio init-network [--channel N] --yes-form-new-network
//                                             write fresh network keys (channel 11..26, default 15);
//                                             the next service start forms a NEW network (destructive)

import { connect } from "node:net";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import * as paths from "./paths.js";
import { StateStore } from "./state-store.js";
import { RADIO_FILES } from "./records.js";
import { monoMs, bootId } from "./stamp.js";
import { parseChannel } from "./channel.js";

/** Sends one request and prints its reply. F5 (§14): the process exits 1 when the reply says ok: false. */
function request(op: Record<string, unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
        const sock = connect(paths.socketPath);
        let buf = "";
        sock.once("error", reject);
        sock.on("connect", () => sock.write(JSON.stringify(op) + "\n"));
        sock.on("data", (c) => {
            buf += c.toString("utf8");
            const nl = buf.indexOf("\n");
            if (nl >= 0) {
                process.stdout.write(buf.slice(0, nl + 1));
                sock.end();
                try {
                    if ((JSON.parse(buf.slice(0, nl)) as { ok?: unknown }).ok === false) process.exitCode = 1;
                } catch {
                    process.exitCode = 1;
                }
                resolve();
            }
        });
    });
}

/** Whether a service answers on the socket. */
function answers(path: string): Promise<boolean> {
    return new Promise((resolve) => {
        const c = connect(path);
        c.once("connect", () => { c.destroy(); resolve(true); });
        c.once("error", () => resolve(false));
    });
}

/** Lines written by this client (not the service) carry origin "client" and no receipt sequence. */
function clientNote(event: string, extra: Record<string, unknown> = {}): void {
    process.stdout.write(JSON.stringify({ type: "client_note", origin: "client", event, ...extra, mono_ms: monoMs(), boot_id: bootId }) + "\n");
}

function stream(follow: boolean): void {
    let connected = false;
    const attempt = (): void => {
        const sock = connect(paths.socketPath);
        sock.on("connect", () => {
            connected = true;
            clientNote("connected", { socket: paths.socketPath });
            sock.write(JSON.stringify({ op: "subscribe" }) + "\n");
        });
        sock.pipe(process.stdout, { end: false });
        sock.on("error", () => undefined);
        sock.on("close", () => {
            if (connected) clientNote("disconnected");
            connected = false;
            if (follow) setTimeout(attempt, 1000);
            else process.exit(0);
        });
    };
    attempt();
}

function initNetwork(confirmed: boolean, channel: number): void {
    if (!confirmed) {
        console.error("refusing: forming a new network drops every existing pairing. Pass --yes-form-new-network.");
        process.exit(2);
    }
    if (existsSync(paths.networkFile)) {
        console.error(`refusing: ${paths.networkFile} already exists`);
        process.exit(2);
    }
    const cfg = {
        panID: randomInt(0x0001, 0xfff7),
        extendedPanID: [...randomBytes(8)],
        networkKey: [...randomBytes(16)],
        channel,
    };
    // SABBATH-RECORDS-CLOSED-1: through the state store (closed form, write-sync-rename, 0600 in a 0700 directory).
    new StateStore({ diskDir: paths.stateDir, files: RADIO_FILES }).writeFile("command", "network.json", Buffer.from(JSON.stringify(cfg) + "\n"), { exclusive: true });
    console.log(JSON.stringify({ written: paths.networkFile, pan_id: "0x" + cfg.panID.toString(16).padStart(4, "0"), channel: cfg.channel, note: "keys not printed; next service start forms the network" }));
}

async function status(): Promise<void> {
    try {
        await request({ op: "status" });
    } catch (e) {
        console.log(JSON.stringify({
            type: "status", origin: "client", service: "unreachable", error: (e as Error).message, socket: paths.socketPath,
            network_config_present: existsSync(paths.networkFile),
            backup: paths.backupInfo(),
        }));
        process.exitCode = 1;
    }
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
    case "serve": {
        const { serve } = await import("./service.js");
        await serve();
        break;
    }
    case "status":
        await status();
        break;
    case "permit-join": {
        const s = Number(rest[0]);
        if (!Number.isInteger(s) || s < 0 || s > 254) {
            console.error("usage: noga-radio permit-join <seconds 0..254>");
            process.exit(2);
        }
        await request({ op: "permit_join", seconds: s });
        break;
    }
    case "stream":
        stream(!rest.includes("--no-follow"));
        break;
    case "send": {
        if (rest.length !== 6) {
            console.error("usage: noga-radio send <dst_nwk 0xNNNN> <dst_ep> <src_ep> <profile_id> <cluster_id> <payload_hex>");
            process.exit(2);
        }
        const [dst_nwk, dst_ep, src_ep, profile, cluster, payload_hex] = rest as [string, string, string, string, string, string];
        // Number() reads both 0x-prefixed hex and decimal; the service validates ranges.
        await request({ op: "send", dst_nwk, dst_endpoint: Number(dst_ep), src_endpoint: Number(src_ep), profile_id: Number(profile), cluster_id: Number(cluster), payload_hex });
        break;
    }
    case "leave": {
        if (rest.length !== 2 || rest[1] !== "--yes-leave") {
            console.error("usage: noga-radio leave <ieee 0x + 16 hex digits> --yes-leave (removes the device from this network)");
            process.exit(2);
        }
        await request({ op: "leave", ieee: rest[0], yes_leave: true });
        break;
    }
    case "forget": {
        if (rest.length !== 2 || rest[1] !== "--yes-forget") {
            console.error("usage: noga-radio forget <ieee 0x + 16 hex digits> --yes-forget (drops the device from herdsman's database; sends nothing)");
            process.exit(2);
        }
        await request({ op: "forget", ieee: rest[0], yes_forget: true });
        break;
    }
    case "zdo": {
        if (rest.length !== 3) {
            console.error("usage: noga-radio zdo <dst_nwk 0xNNNN> <cluster_id> <payload_hex>");
            process.exit(2);
        }
        await request({ op: "zdo", dst_nwk: rest[0], cluster_id: Number(rest[1]), payload_hex: rest[2] });
        break;
    }
    case "probe": {
        if (rest.length !== 1) {
            console.error("usage: noga-radio probe <serial path | tcp://host:port>");
            process.exit(2);
        }
        const path = rest[0]!;
        const { probe, realIo } = await import("./probe.js");
        const { createRequire } = await import("node:module");
        // herdsman's own logging goes to stderr; stdout carries only the probe's line.
        (createRequire(import.meta.url)("zigbee-herdsman") as typeof import("zigbee-herdsman")).setLogger({
            debug: () => undefined,
            info: (m, ns) => process.stderr.write(`herdsman info ${ns}: ${typeof m === "function" ? m() : m}\n`),
            warning: (m, ns) => process.stderr.write(`herdsman warning ${ns}: ${typeof m === "function" ? m() : m}\n`),
            error: (m, ns) => process.stderr.write(`herdsman error ${ns}: ${m}\n`),
        });
        const transport = paths.transportOf(path);
        const out = await probe(realIo(path, transport.kind === "tcp"));
        process.stdout.write(JSON.stringify({ type: "probe", origin: "client", path, transport, ...out, mono_ms: monoMs(), boot_id: bootId }) + "\n");
        process.exit(out.adapter ? 0 : 1);
        break;
    }
    case "backup-match": {
        // §28 H3 D-7: read-only. Does the coordinator on NOGA_RADIO_PORT hold the backup's network (identity.ts)?
        if (rest.length !== 1) {
            console.error("usage: noga-radio backup-match <backup.json> (reads the coordinator's PAN, extended PAN, network key and IEEE, writes nothing; the service must be stopped)");
            process.exit(2);
        }
        if (existsSync(paths.socketPath) && await answers(paths.socketPath)) {
            console.error(`refusing: a service answers on ${paths.socketPath}; stop it first (the port is read while nothing holds it)`);
            process.exit(2);
        }
        const setting = paths.adapterSetting;
        if ("error" in setting) {
            console.error(`refusing: ${setting.error}`);
            process.exit(2);
        }
        const { checkRadioBackup, MAX_BACKUP_BYTES } = await import("./backup.js");
        const { matchCoordinator } = await import("./identity.js");
        const { realIo } = await import("./probe.js");
        const { readFileSync, statSync } = await import("node:fs");
        if (statSync(rest[0]!).size > MAX_BACKUP_BYTES) {
            console.error(`refusing: ${rest[0]} is larger than ${MAX_BACKUP_BYTES} bytes`);
            process.exit(2);
        }
        let parsed: unknown;
        try { parsed = JSON.parse(readFileSync(rest[0]!, "utf8")); } catch (e) {
            console.error(`refusing: ${rest[0]} is not JSON (${(e as Error).message})`);
            process.exit(2);
        }
        const checked = checkRadioBackup(parsed, setting.adapter);
        if ("error" in checked) {
            console.log(JSON.stringify({ type: "backup_match", origin: "client", ok: false, error: checked.error, mono_ms: monoMs(), boot_id: bootId }));
            process.exit(1);
        }
        const io = realIo(paths.serialPath, paths.transport.kind === "tcp");
        const m = await matchCoordinator(setting.adapter, checked.files, () => io.transport("zstack", null));
        // No key material: whether each value matches, and the PAN, extended PAN and IEEE the coordinator gave.
        console.log(JSON.stringify({ type: "backup_match", origin: "client", ok: true, port: paths.serialPath, adapter: setting.adapter, ...m, mono_ms: monoMs(), boot_id: bootId }));
        break;
    }
    case "backup-restore": {
        // §28 H3: offline, into this instance's data dir, which holds no network yet (backup.ts restoreRadioBackup).
        if (rest.length !== 2 || rest[1] !== "--yes-restore") {
            console.error("usage: noga-radio backup-restore <backup.json> --yes-restore (writes a backup of the same coordinator family into an instance with no network; the service must be stopped)");
            process.exit(2);
        }
        if (existsSync(paths.socketPath) && await answers(paths.socketPath)) {
            console.error(`refusing: a service answers on ${paths.socketPath}; stop it first (a restore is written while nothing holds the coordinator)`);
            process.exit(2);
        }
        const setting = paths.adapterSetting;
        if ("error" in setting) {
            console.error(`refusing: ${setting.error}`);
            process.exit(2);
        }
        const { restoreRadioBackup, MAX_BACKUP_BYTES } = await import("./backup.js");
        const { readFileSync, statSync } = await import("node:fs");
        if (statSync(rest[0]!).size > MAX_BACKUP_BYTES) {
            console.error(`refusing: ${rest[0]} is larger than ${MAX_BACKUP_BYTES} bytes`);
            process.exit(2);
        }
        let parsed: unknown;
        try { parsed = JSON.parse(readFileSync(rest[0]!, "utf8")); } catch (e) {
            console.error(`refusing: ${rest[0]} is not JSON (${(e as Error).message})`);
            process.exit(2);
        }
        const out = restoreRadioBackup(paths.stateDir, parsed, setting.adapter);
        if ("error" in out) {
            console.log(JSON.stringify({ type: "backup_restore", origin: "client", ok: false, error: out.error, mono_ms: monoMs(), boot_id: bootId }));
            process.exit(1);
        }
        // No key material: PAN, channel, device count and the counters' values only.
        console.log(JSON.stringify({ type: "backup_restore", origin: "client", ok: true, ...out.result, note: "the next service start restores the coordinator from these files", mono_ms: monoMs(), boot_id: bootId }));
        break;
    }
    case "init-network": {
        const parsed = parseChannel(rest);
        if ("error" in parsed) {
            console.error(`usage: noga-radio init-network [--channel 11..26] --yes-form-new-network (${parsed.error})`);
            process.exit(2);
        }
        initNetwork(rest.includes("--yes-form-new-network"), parsed.channel);
        break;
    }
    default:
        console.error("usage: noga-radio serve | status | permit-join <seconds> | stream [--no-follow] | send <dst_nwk> <dst_ep> <src_ep> <profile_id> <cluster_id> <payload_hex> | probe <path> | init-network [--channel N] --yes-form-new-network");
        process.exit(2);
}
