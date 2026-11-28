// §28 H3 D-10: backup_create answers only core's uid, read from the socket with SO_PEERCRED (peercred.ts).
// The real read runs on a real Unix socket in the test's directory. A peer of another uid cannot be made without root,
// so the group member's refusal is shown on the decision with the credentials such a peer would have.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, createServer, type Socket } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupPeerAllowed, backupPeerUid, peerCredentials, uidOf } from "./peercred.js";

const PASSWD = "root:x:0:0:root:/root:/bin/bash\nnoga-radio:x:996:996::/nonexistent:/usr/sbin/nologin\nnoga-core:x:995:995::/nonexistent:/usr/sbin/nologin\n";

test("D-10: the peer's uid, gid and pid come from the kernel (SO_PEERCRED); the socket still answers afterwards", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "noga-peercred-")), "s.sock");
    const got = new Promise<Awaited<ReturnType<typeof peerCredentials>>>((resolve) => {
        const srv = createServer(async (s: Socket) => {
            const cred = await peerCredentials(s);
            s.end("answered\n");
            srv.close();
            resolve(cred);
        });
        srv.listen(path);
    });
    await new Promise((r) => setTimeout(r, 20));
    const client = connect(path);
    let text = "";
    client.on("data", (d) => { text += d.toString(); });
    const closed = new Promise((r) => client.on("close", r));
    const cred = await got;
    await closed;
    assert.ok(!("error" in cred), JSON.stringify(cred));
    assert.deepEqual({ uid: cred.uid, gid: cred.gid, pid: cred.pid }, { uid: process.getuid!(), gid: process.getgid!(), pid: process.pid });
    assert.equal(text, "answered\n", "the reply still reaches the peer after the read");
    assert.deepEqual(backupPeerAllowed(cred, backupPeerUid({}, () => PASSWD)), { ok: true }, "lab layout: core runs as the service's own user");
});

test("D-10: only core's uid; a member of the socket's group (same gid, another uid) is refused; no perl or a missing user refuses", async () => {
    const core = backupPeerUid({ NOGA_RADIO_BACKUP_USER: "noga-core" }, () => PASSWD);
    assert.deepEqual(core, { uid: 995, basis: "user noga-core (NOGA_RADIO_BACKUP_USER)" });
    assert.deepEqual(backupPeerAllowed({ pid: 10, uid: 995, gid: 995 }, core), { ok: true });
    // The socket is 0660, group noga-radio: a process of another user in that group connects, and is refused.
    const member = backupPeerAllowed({ pid: 11, uid: 1000, gid: 996 }, core);
    assert.equal(member.ok, false);
    assert.match((member as { error: string }).error, /answers only core's user \(uid 995, user noga-core \(NOGA_RADIO_BACKUP_USER\)\); this peer is uid 1000 \(gid 996\): refused/);
    // The radio service itself is in the group too, but is not core.
    assert.equal(backupPeerAllowed({ pid: 12, uid: 996, gid: 996 }, core).ok, false);
    assert.match((backupPeerAllowed({ pid: 1, uid: 995, gid: 995 }, backupPeerUid({ NOGA_RADIO_BACKUP_USER: "nobody-here" }, () => PASSWD)) as { error: string }).error, /answers no one: user nobody-here .* does not exist/);
    assert.match((backupPeerAllowed({ error: "the peer's credentials could not be read: spawn perl ENOENT" }, core) as { error: string }).error, /answers only core's user \(uid 995\); the peer's credentials could not be read/);
    assert.equal(uidOf("noga-radio", PASSWD), 996);
    assert.equal(uidOf("noga", PASSWD), null);
    // Without perl the read itself fails, and the decision refuses.
    const path = join(mkdtempSync(join(tmpdir(), "noga-peercred-")), "s.sock");
    const got = new Promise<Awaited<ReturnType<typeof peerCredentials>>>((resolve) => {
        const srv = createServer(async (s: Socket) => { resolve(await peerCredentials(s, 2000, "/nonexistent/perl")); s.destroy(); srv.close(); });
        srv.listen(path);
    });
    await new Promise((r) => setTimeout(r, 20));
    connect(path).on("error", () => undefined);
    const none = await got;
    assert.ok("error" in none);
    assert.equal(backupPeerAllowed(none, core).ok, false);
});
