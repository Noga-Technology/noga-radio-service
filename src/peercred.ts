// §28 H3, ruling D-10 (the Admin, 2026-11-12 14:15): backup_create stays on the radio service's socket, but it answers only
// a peer whose uid is core's user, read from the connected socket with SO_PEERCRED. Membership of the socket's group
// (0660, group noga-radio in the product layout) is not enough.
//
// Node has no API for a Unix socket's peer credentials. The accepted socket's file descriptor is handed to a short
// perl program (perl-base is Essential in Debian and in the product image) as its fd 3, which asks the kernel with
// getsockopt(SOL_SOCKET, SO_PEERCRED) and prints "pid uid gid": the credentials the kernel recorded when the peer
// connected, which the peer cannot choose. Anything that goes wrong (no perl, no answer, a malformed line) refuses.
//
// Core's user: NOGA_RADIO_BACKUP_USER (a user name, resolved in /etc/passwd; the product unit sets noga-core), else the
// service's own uid (the lab layout, where core and the radio service run as the same user `noga`).

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Socket } from "node:net";

export interface PeerCred { pid: number; uid: number; gid: number }

export const PEERCRED_PERL = 'use Socket qw(SOL_SOCKET SO_PEERCRED); open(my $s, "+<&=", 3) or die "fd 3: $!\\n"; my $c = getsockopt($s, SOL_SOCKET, SO_PEERCRED) or die "getsockopt: $!\\n"; my ($pid, $uid, $gid) = unpack("iII", $c); print "$pid $uid $gid\\n";';

/** The peer's credentials as the kernel recorded them, or why they could not be read. */
export function peerCredentials(sock: Socket, timeoutMs = 5000, perl = "perl"): Promise<PeerCred | { error: string }> {
    return new Promise((resolve) => {
        let out = "";
        let err = "";
        let settled = false;
        const done = (v: PeerCred | { error: string }): void => { if (!settled) { settled = true; resolve(v); } };
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(perl, ["-e", PEERCRED_PERL], { stdio: ["ignore", "pipe", "pipe", sock], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
        } catch (e) {
            done({ error: `the peer's credentials could not be read: ${(e as Error).message}` });
            return;
        }
        const timer = setTimeout(() => { child.kill("SIGKILL"); done({ error: `the peer's credentials were not read within ${timeoutMs} ms` }); }, timeoutMs);
        child.stdout!.on("data", (d: Buffer) => { out += d.toString("utf8"); });
        child.stderr!.on("data", (d: Buffer) => { err += d.toString("utf8"); });
        child.on("error", (e) => { clearTimeout(timer); done({ error: `the peer's credentials could not be read: ${e.message}` }); });
        child.on("close", (code) => {
            clearTimeout(timer);
            const m = /^(-?\d+) (\d+) (\d+)\n?$/.exec(out);
            if (code !== 0 || !m) return done({ error: `the peer's credentials could not be read (exit ${String(code)}${err.trim() ? `: ${err.trim().slice(0, 200)}` : ""})` });
            done({ pid: Number(m[1]), uid: Number(m[2]), gid: Number(m[3]) });
        });
    });
}

/** A user's uid from an /etc/passwd text, or null. */
export function uidOf(user: string, passwd: string): number | null {
    for (const l of passwd.split("\n")) {
        const f = l.split(":");
        if (f[0] === user && f.length >= 3 && /^\d+$/.test(f[2]!)) return Number(f[2]);
    }
    return null;
}

/** Core's uid, the only peer backup_create answers; an error when the named user does not exist (then it answers no one). */
export function backupPeerUid(env: NodeJS.ProcessEnv = process.env, passwd: () => string = () => readFileSync("/etc/passwd", "utf8"), ownUid: () => number = () => process.getuid!()): { uid: number; basis: string } | { error: string } {
    const user = env.NOGA_RADIO_BACKUP_USER;
    if (user === undefined || user === "") return { uid: ownUid(), basis: "the service's own uid (NOGA_RADIO_BACKUP_USER unset: core runs as the same user)" };
    if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) return { error: `NOGA_RADIO_BACKUP_USER ${JSON.stringify(user)} is not a user name` };
    let text: string;
    try { text = passwd(); } catch (e) { return { error: `/etc/passwd could not be read: ${(e as Error).message}` }; }
    const uid = uidOf(user, text);
    return uid === null ? { error: `user ${user} (NOGA_RADIO_BACKUP_USER) does not exist` } : { uid, basis: `user ${user} (NOGA_RADIO_BACKUP_USER)` };
}

/** Whether this peer may have a backup: its uid only. The gid (a member of the socket's group) never decides. */
export function backupPeerAllowed(cred: PeerCred | { error: string }, allowed: { uid: number; basis: string } | { error: string }): { ok: true } | { ok: false; error: string } {
    if ("error" in allowed) return { ok: false, error: `backup_create answers no one: ${allowed.error}` };
    if ("error" in cred) return { ok: false, error: `backup_create answers only core's user (uid ${allowed.uid}); ${cred.error}` };
    if (cred.uid !== allowed.uid) return { ok: false, error: `backup_create answers only core's user (uid ${allowed.uid}, ${allowed.basis}); this peer is uid ${cred.uid} (gid ${cred.gid}): refused` };
    return { ok: true };
}
