import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseAdapter } from "./adapters.js";

const env = process.env;

// SABBATH-RECORDS-CLOSED-1 (os #654, SABBATH-PILOT-SCOPE-1 piece 5, layer 1): two directories.
//
//   NOGA_RADIO_STATE  the directory on disk: network.json, the closed forms of herdsman's files, events.jsonl. Only a
//                     build of this design reads this variable.
//   NOGA_RADIO_DATA   the memory directory (the unit points it into its runtime directory, a tmpfs): herdsman's own
//                     copies, rebuilt from disk at every start. It is the variable every older build reads for its
//                     data, so an older build under the new unit finds no network.json there, exits 78 and forms nothing.
//
// `serve` needs both, distinct (serveDirs). The command-line tools (init-network, backup-restore, status when the
// service does not answer) work on the directory on disk: NOGA_RADIO_STATE, else NOGA_RADIO_DATA as core and
// noga-machine pass it to them today (a directory on disk), else the default.

/** The directory on disk, for the command-line tools. */
export const stateDir: string = env.NOGA_RADIO_STATE ?? env.NOGA_RADIO_DATA ?? join(homedir(), ".local", "share", "noga-radio");
/** Holds PAN id, extended PAN id, channel and network key. Lives only on the hub, mode 0600. */
export const networkFile: string = join(stateDir, "network.json");
/** Herdsman's coordinator backup (NV snapshot incl. keys), in its closed form. Lives only on the hub. */
export const backupFile: string = join(stateDir, "coordinator_backup.json");
export const socketPath: string = env.NOGA_RADIO_SOCKET ?? join(env.XDG_RUNTIME_DIR ?? stateDir, "noga-radio.sock");
export const serialPath: string = env.NOGA_RADIO_PORT ?? "/dev/ttyUSB0";
/** NOGA_RADIO_SOCKET_MODE: only 0660 or 0600 (octal); anything else is ignored and the umask's mode stays. */
export const socketMode: number | null = parseSocketMode(env.NOGA_RADIO_SOCKET_MODE);
/** The instance's id for the events file: the template units set NOGA_RADIO_INSTANCE=%i; the lab's own unit has none. */
export const instance: string = parseInstance(env.NOGA_RADIO_INSTANCE);

export function parseSocketMode(s: string | undefined): number | null {
    return s === "0660" ? 0o660 : s === "0600" ? 0o600 : null;
}
/** An instance id as the configured ids are made (lowercase letters, digits, - and _); unset is `default`, anything else `other`. */
export function parseInstance(s: string | undefined): string {
    if (s === undefined || s === "") return "default";
    return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s) ? s : "other";
}

/** `serve`'s two directories: both set, neither the other. Anything else refuses the start (exit 78, never a retry). */
export function serveDirs(e: NodeJS.ProcessEnv = env): { state: string; memory: string } | { error: string } {
    const state = e.NOGA_RADIO_STATE;
    const memory = e.NOGA_RADIO_DATA;
    if (!state) return { error: "NOGA_RADIO_STATE (the directory on disk) is not set: the unit is older than this build" };
    if (!memory) return { error: "NOGA_RADIO_DATA (the memory directory) is not set" };
    if (state === memory) return { error: "NOGA_RADIO_STATE and NOGA_RADIO_DATA name the same directory" };
    return { state, memory };
}

/** §23: the coordinator family of this instance (NOGA_RADIO_ADAPTER in its env file; unset = zstack). */
export const adapterSetting = parseAdapter(env.NOGA_RADIO_ADAPTER);

/**
 * How herdsman will open the port: its AdapterTransport opens a TCP socket for any path that
 * parses as a URL (e.g. tcp://192.0.2.10:6638) and a serial port otherwise. Same rule here.
 */
export function transportOf(path: string): { kind: "serial" | "tcp"; path: string } {
    try {
        new URL(path);
        return { kind: "tcp", path };
    } catch {
        return { kind: "serial", path };
    }
}

export const transport = transportOf(serialPath);

/** The coordinator backup on disk (its closed form): what status reports. */
export function backupInfo(file: string = backupFile): { path: string; present: boolean; size?: number; mtime?: string } {
    if (!existsSync(file)) return { path: file, present: false };
    const st = statSync(file);
    return { path: file, present: true, size: st.size, mtime: st.mtime.toISOString() };
}
