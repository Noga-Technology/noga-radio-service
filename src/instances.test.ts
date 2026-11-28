import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseChannel, DEFAULT_CHANNEL } from "./channel.js";
import { parseSocketMode, transportOf } from "./paths.js";

test("NOGA_RADIO_SOCKET_MODE: 0660 or 0600 only; unset or anything else keeps the umask's mode", () => {
    assert.equal(parseSocketMode("0660"), 0o660);
    assert.equal(parseSocketMode("0600"), 0o600);
    for (const s of [undefined, "", "0666", "0777", "660", "rw"]) assert.equal(parseSocketMode(s), null, String(s));
});

test("--channel: absent is 15, 11..26 accepted, anything else refused", () => {
    assert.equal(DEFAULT_CHANNEL, 15);
    assert.deepEqual(parseChannel(["--yes-form-new-network"]), { channel: 15 });
    assert.deepEqual(parseChannel(["--channel", "25", "--yes-form-new-network"]), { channel: 25 });
    assert.deepEqual(parseChannel(["--yes-form-new-network", "--channel", "11"]), { channel: 11 });
    assert.deepEqual(parseChannel(["--channel", "26"]), { channel: 26 });
    for (const bad of ["10", "27", "0", "-1", "25.0", "0x19", "", "x"]) {
        assert.ok("error" in parseChannel(["--channel", bad]), `refuses ${JSON.stringify(bad)}`);
    }
    assert.ok("error" in parseChannel(["--channel"]));
    assert.ok("error" in parseChannel(["--channel", "--yes-form-new-network"]));
});

test("transport kind: a URL is tcp (herdsman opens a socket), a device path is serial", () => {
    // Documentation examples only (RFC 5737 address, made-up serial): the public export carries no lab address or dongle.
    assert.deepEqual(transportOf("tcp://192.0.2.10:6638"), { kind: "tcp", path: "tcp://192.0.2.10:6638" });
    const byId = "/dev/serial/by-id/usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_EXAMPLE0SERIAL-if00-port0";
    assert.deepEqual(transportOf(byId), { kind: "serial", path: byId });
    assert.deepEqual(transportOf("/dev/ttyUSB0"), { kind: "serial", path: "/dev/ttyUSB0" });
});

function unit(name: string): Map<string, string[]> {
    const text = readFileSync(fileURLToPath(new URL(`../systemd/${name}`, import.meta.url)), "utf8");
    const keys = new Map<string, string[]>();
    for (const line of text.split("\n")) {
        const m = /^([A-Za-z]+)=(.*)$/.exec(line);
        if (m) keys.set(m[1]!, [...(keys.get(m[1]!) ?? []), m[2]!]);
    }
    return keys;
}

test("noga-radio@.service: same process settings as noga-radio.service; port from %i.env, data dir and socket per instance", () => {
    const tpl = unit("noga-radio@.service");
    // noga-radio.service is the lab hub's own unit (it names the lab dongle); the public source export
    // (scripts/export-radio-source.sh, PLAN.md §22 P0) leaves it out, so compare only where it is present.
    const singleFile = fileURLToPath(new URL("../systemd/noga-radio.service", import.meta.url));
    if (existsSync(singleFile)) {
        const single = unit("noga-radio.service");
        for (const k of ["ExecStart", "WorkingDirectory", "UMask", "Restart", "RestartSec", "RestartPreventExitStatus", "TimeoutStopSec", "WantedBy", "Type",
            "StandardOutput", "StandardError", "LimitCORE", "MemorySwapMax", "RuntimeDirectoryMode"]) {
            assert.deepEqual(tpl.get(k), single.get(k), k);
        }
    }
    assert.deepEqual(tpl.get("ExecStart"), ["%h/.local/node/bin/node %h/noga-os/packages/radio-service/dist/cli.js serve"]);
    assert.deepEqual(tpl.get("Restart"), ["on-failure"]);
    assert.deepEqual(tpl.get("UMask"), ["0077"]);
    assert.deepEqual(tpl.get("RestartPreventExitStatus"), ["78"]);
    assert.deepEqual(tpl.get("EnvironmentFile"), ["%h/.config/noga-radio/%i.env"]);
    // §26 A3: zstack named unless the env file names another adapter (EnvironmentFile= overrides Environment=).
    // os #654 (layer 1): the directory on disk by NOGA_RADIO_STATE; NOGA_RADIO_DATA, which every build reads, in memory.
    assert.deepEqual(tpl.get("Environment"), ["NOGA_RADIO_ADAPTER=zstack", "NOGA_RADIO_STATE=%h/.local/share/noga-radio/%i", "NOGA_RADIO_DATA=%t/noga-radio-mem-%i", "NOGA_RADIO_INSTANCE=%i", "NOGA_RADIO_SOCKET=%t/noga-radio-%i.sock"]);
    assert.deepEqual(tpl.get("RuntimeDirectory"), ["noga-radio-mem-%i"]);
    // The port comes only from the env file; the template names no device.
    assert.ok(!(tpl.get("Environment") ?? []).some((e) => e.startsWith("NOGA_RADIO_PORT=")));
});
