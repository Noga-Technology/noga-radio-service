// noga-radio probe <path> (PLAN.md §23, for §22's first boot and the installer check): which
// coordinator family answers on a serial port or a TCP address, and what it says about itself,
// without changing it. One JSON line out.
//
// - USB ids first, as a hint only: herdsman's adapterDiscovery (findUsbAdapter). CP210x 10c4:ea60 is
//   used by both the Sonoff ZBDongle-P (TI) and ZBDongle-E (EFR32), so ids alone do not decide.
// - Then one probe per adapter, the hinted one first, each on its own open of the port, each only
//   reading:
//     zstack  SYS_PING, SYS_VERSION, ZDO_EXT_NWK_INFO (Z-Stack MT; the same requests herdsman makes at start);
//             when no network is running, §22b: NV length and read of herdsman's one-byte configured flag (0x0F00
//             on Z-Stack 1.2, 0x0060 on 3.x, by SYS_VERSION's product; unknown product or no answer: not read, unknown)
//     ember   ASH reset (RST/RSTACK) and EZSP version, through herdsman's own ASH and EZSP layers. Serial only:
//             over TCP the RST would reset a network antenna's EFR32 that another host may be using, so a tcp://
//             probe skips ember and reports it as not probed (adapter unknown for ember over TCP)
//     deconz  VERSION, DEVICE_STATE, READ_PARAMETER of PAN id, extended PAN id and current channel
// - A port another process holds is reported busy and nothing else is tried. A TCP socket is
//   destroyed after each probe, never half-closed (an antenna serves one client, docs/antennas.md).
//   Never point it at an adopted antenna while its radio service runs.

import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { MtSplitter } from "./mt.js";
import { SlipSplitter, crcOk, deconzCrc } from "./deconz.js";
import { ADAPTERS, type AdapterKind } from "./adapters.js";

const require = createRequire(import.meta.url);

/** What a probe needs of a port: herdsman's AdapterTransport, or a test's fake with the same members. */
export interface ProbeTransport {
    readonly isOpen: boolean;
    readonly isClosing: boolean;
    readonly isSerial: boolean;
    readonly rtscts: boolean;
    open(): Promise<void>;
    close(): Promise<void>;
    write(data: Buffer): boolean;
    on(event: "data", cb: (b: Buffer) => void): unknown;
    removeListener(event: "data", cb: (b: Buffer) => void): unknown;
}

export interface Tried { adapter: AdapterKind; answered: boolean; detail: string }
export interface ProbeAnswer { coordinator: Record<string, unknown>; network: Record<string, unknown> }

const hex16 = (n: number): string => "0x" + n.toString(16).padStart(4, "0");
const hex64le = (b: Buffer): string => "0x" + Buffer.from(b).reverse().toString("hex");

/** Writes one request and waits for the first frame `match` accepts, or null after `ms`. */
async function ask<T>(t: ProbeTransport, request: Buffer, split: (chunk: Buffer) => Buffer[], match: (f: Buffer) => T | null, ms: number): Promise<T | null> {
    return new Promise((resolve) => {
        const onData = (chunk: Buffer): void => {
            for (const f of split(chunk)) {
                const m = match(f);
                if (m !== null) { done(m); return; }
            }
        };
        const timer = setTimeout(() => done(null), ms);
        const done = (v: T | null): void => { clearTimeout(timer); t.removeListener("data", onData); resolve(v); };
        t.on("data", onData);
        t.write(request);
    });
}

// ---- zstack ----

function mtRequest(cmd0: number, cmd1: number, data: number[] = []): Buffer {
    let fcs = data.length ^ cmd0 ^ cmd1;
    for (const b of data) fcs ^= b;
    return Buffer.from([0xfe, data.length, cmd0, cmd1, ...data, fcs]);
}

/**
 * §22b: zigbee-herdsman's (and zigpy-znp's) "this coordinator has been configured" flag, value 0x55 once a network
 * was commissioned. Its NV item depends on the Z-Stack generation, which SYS_VERSION's `product` byte names
 * (herdsman 11.1.1 dist/adapter/z-stack/adapter/manager.js determineStrategy / writeConfigurationFlag, and
 * tstype.js ZnpVersion): product 0 = Z-Stack 1.2 → ZNP_HAS_CONFIGURED_ZSTACK1 = 0x0F00; product 1 (3.x.0) and
 * 2 (3.0.x) → ZNP_HAS_CONFIGURED_ZSTACK3 = 0x0060. One byte, no key material.
 */
export const ZNP_HAS_CONFIGURED_ZSTACK3 = 0x0060;
export const ZNP_HAS_CONFIGURED_ZSTACK1 = 0x0f00;

/** The configured flag's NV item for a SYS_VERSION product byte, or null for a product herdsman does not know. */
export function configuredFlagItem(product: number | undefined): { id: number; name: string } | null {
    if (product === 0) return { id: ZNP_HAS_CONFIGURED_ZSTACK1, name: "ZNP_HAS_CONFIGURED_ZSTACK1 (0x0f00)" };
    if (product === 1 || product === 2) return { id: ZNP_HAS_CONFIGURED_ZSTACK3, name: "ZNP_HAS_CONFIGURED_ZSTACK3 (0x0060)" };
    return null;
}
/** The data of an SRSP with this CMD0/CMD1 and a good FCS, else null. */
function srsp(f: Buffer, cmd0: number, cmd1: number): Buffer | null {
    if (f.length < 5 || f[2] !== cmd0 || f[3] !== cmd1) return null;
    let x = 0;
    for (let i = 1; i < f.length - 1; i++) x ^= f[i] as number;
    return x === f[f.length - 1] ? f.subarray(4, f.length - 1) : null;
}

/** SYS_VERSION's SRSP data: transportrev product majorrel minorrel maintrel [revision u32] (Z-Stack MT API). */
export function zstackVersion(d: Buffer): Record<string, unknown> {
    const out: Record<string, unknown> = { transportrev: d[0], product: d[1], majorrel: d[2], minorrel: d[3], maintrel: d[4] };
    if (d.length >= 9) out.revision = d.readUInt32LE(5);
    return out;
}

/** ZDO_EXT_NWK_INFO's SRSP data: shortAddr(2) devState panId(2) parentAddr(2) extendedPanId(8) parentExtAddr(8) channel. */
export function zstackNetwork(d: Buffer): Record<string, unknown> | null {
    if (d.length < 24) return null;
    const dev_state = d[2] as number;
    return {
        read: true, dev_state, pan_id: hex16(d.readUInt16LE(3)), extended_pan_id: hex64le(d.subarray(7, 15)), channel: d[23],
        // devState 9 = DEV_ZB_COORD: started as coordinator. Any other state says the stack is not running a network now;
        // whether its NV holds one is then not shown by this answer.
        holds_network: dev_state === 9 ? true : null,
        source: "Z-Stack ZDO_EXT_NWK_INFO",
    };
}

/**
 * §22b: the configured flag of a Z-Stack coordinator that is not running a network: SYS_OSAL_NV_LENGTH of the
 * product's flag item (0 = never configured), then SYS_OSAL_NV_READ of its one byte. Read-only.
 * "0x55" = configured (a network was formed by herdsman or zigpy-znp), "absent" or another byte = not configured
 * by them, null = no answer (unknown).
 */
async function zstackConfigured(t: ProbeTransport, split: (c: Buffer) => Buffer[], ms: number, item: number): Promise<string | null> {
    const id = [item & 0xff, item >> 8];
    const len = await ask(t, mtRequest(0x21, 0x13, id), split, (f) => srsp(f, 0x61, 0x13), ms);
    if (!len || len.length < 2) return null;
    if (len.readUInt16LE(0) === 0) return "absent";
    const v = await ask(t, mtRequest(0x21, 0x08, [...id, 0x00]), split, (f) => srsp(f, 0x61, 0x08), ms);
    if (!v || v.length < 3 || v[0] !== 0x00 || v[1]! < 1) return null;
    return "0x" + v[2]!.toString(16).padStart(2, "0");
}

/**
 * §22b: holds_network of a Z-Stack coordinator not running a network, from what was read: the SYS_VERSION product
 * (null: no answer), the flag item for it (null: a product herdsman does not know), and the flag (null: no answer).
 *   0x55                                         → true
 *   absent / another byte, ZDO_EXT_NWK_INFO read → false (herdsman would commission a new network itself)
 *   anything else                                → null (unknown)
 */
export function zstackHeld(network: Record<string, unknown>, product: number | null, item: { id: number; name: string } | null, flag: string | null): Record<string, unknown> {
    const via = network.read ? "Z-Stack ZDO_EXT_NWK_INFO and " : "";
    const why = (w: string): string => [network.why, w].filter(Boolean).join("; ");
    if (product === null) return { ...network, configured_flag: null, holds_network: null, why: why("no SRSP to SYS_VERSION: which configured flag applies (Z-Stack 1.2 or 3.x) is unknown; not read"), source: `${via}no SYS_VERSION` };
    if (item === null) return { ...network, configured_flag: null, holds_network: null, why: why(`SYS_VERSION product ${product} is not Z-Stack 1.2 (0) or 3.x (1, 2): no known configured flag; not read`), source: `${via}SYS_VERSION product ${product}` };
    const holds = flag === "0x55" ? true : flag !== null && network.read === true ? false : null;
    return {
        ...network, configured_flag: flag, holds_network: holds,
        ...(holds === null ? { why: why(flag === null ? `no answer reading NV ${item.name}` : `NV ${item.name} is ${flag}, but the stack's state is unknown`) } : {}),
        source: `${via}NV ${item.name}`,
    };
}

export async function probeZstack(t: ProbeTransport, ms: number): Promise<ProbeAnswer | string> {
    const sp = new MtSplitter();
    const split = (c: Buffer): Buffer[] => sp.push(c).frames;
    const ping = await ask(t, mtRequest(0x21, 0x01), split, (f) => srsp(f, 0x61, 0x01), ms);
    if (!ping) return `no SRSP to SYS_PING within ${ms} ms`;
    const ver = await ask(t, mtRequest(0x21, 0x02), split, (f) => srsp(f, 0x61, 0x02), ms);
    const nwk = await ask(t, mtRequest(0x25, 0x50), split, (f) => srsp(f, 0x65, 0x50), ms);
    let network: Record<string, unknown> = (nwk && zstackNetwork(nwk)) ?? { read: false, why: `no SRSP to ZDO_EXT_NWK_INFO within ${ms} ms` };
    // §22b: a coordinator not running a network now may still hold one in NV (it starts only when a host starts
    // it). The configured flag of its Z-Stack generation decides; nothing else is read and nothing is written.
    // "No network" (false) is said only positively: the product is known, ZDO_EXT_NWK_INFO answered (the stack is
    // not running one) and the flag reads absent or not 0x55. Anything less is unknown (null), and first boot
    // never forms on unknown (machine zigbee.ts).
    if (network.holds_network !== true) {
        const product = ver && ver.length >= 2 ? ver[1] as number : null;
        const item = product === null ? null : configuredFlagItem(product);
        const flag = item ? await zstackConfigured(t, split, ms, item.id) : null;
        network = zstackHeld(network, product, item, flag);
    }
    return {
        coordinator: { stack: "Z-Stack", capabilities: ping.length >= 2 ? hex16(ping.readUInt16LE(0)) : null, ...(ver ? zstackVersion(ver) : { version: null }) },
        network,
    };
}

// ---- deconz ----

function slip(body: Buffer): Buffer {
    const crc = deconzCrc(body);
    const f = Buffer.concat([body, Buffer.from([crc & 0xff, crc >> 8])]);
    const out: number[] = [0xc0];
    for (const b of f) {
        if (b === 0xc0) out.push(0xdb, 0xdc);
        else if (b === 0xdb) out.push(0xdb, 0xdd);
        else out.push(b);
    }
    out.push(0xc0);
    return Buffer.from(out);
}

/** The request bodies (before CRC), from the tables of deCONZ Serial Protocol v1.22. */
export const DECONZ_REQUESTS = {
    /** 5.1.1: VERSION, frame length 9, U32 reserved. */
    version: (seq: number): Buffer => Buffer.from([0x0d, seq, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00, 0x00]),
    /** 7.1.1: DEVICE_STATE, frame length 8, three reserved bytes. */
    deviceState: (seq: number): Buffer => Buffer.from([0x07, seq, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00]),
    /** 6.1.1: READ_PARAMETER, frame length 8, payload length 1, parameter id. */
    readParameter: (seq: number, id: number): Buffer => Buffer.from([0x0a, seq, 0x00, 0x08, 0x00, 0x01, 0x00, id]),
};

const deconzMatch = (cmd: number, seq: number) => (f: Buffer): Buffer | null => (f[0] === cmd && f[1] === seq && crcOk(f) ? f : null);

/** 5.1.2: the version U32 (LE) after frameLength; its bytes are major, minor, platform, reserved. */
export function deconzVersion(f: Buffer): Record<string, unknown> | null {
    if (f.length < 11 || f[2] !== 0x00) return null;
    const v = f.readUInt32LE(5);
    const platforms: Record<number, string> = { 0x05: "ConBee / RaspBee (AVR)", 0x07: "ConBee II / RaspBee II (ARM/R21)", 0x09: "ConBee III (MG21)" };
    const platform = (v >> 8) & 0xff;
    return { stack: "deCONZ firmware", version: "0x" + v.toString(16).padStart(8, "0"), major: (v >>> 24) & 0xff, minor: (v >> 16) & 0xff, platform, platform_name: platforms[platform] ?? null };
}

/** 6.1.2: a READ_PARAMETER response's value bytes for this parameter id (after payloadLength and the id), or null. */
export function deconzParameter(f: Buffer, id: number): Buffer | null {
    if (f.length < 10 || f[0] !== 0x0a || f[2] !== 0x00 || f[7] !== id) return null;
    const end = f.readUInt16LE(3);
    return f.subarray(8, end);
}

export async function probeDeconz(t: ProbeTransport, ms: number): Promise<ProbeAnswer | string> {
    const sp = new SlipSplitter();
    const split = (c: Buffer): Buffer[] => sp.push(c);
    let seq = 0;
    const req = async (body: (s: number) => Buffer, cmd: number): Promise<Buffer | null> => {
        seq += 1;
        return ask(t, slip(body(seq)), split, deconzMatch(cmd, seq), ms);
    };
    const vf = await req(DECONZ_REQUESTS.version, 0x0d);
    const version = vf ? deconzVersion(vf) : null;
    if (!version) return `no VERSION response within ${ms} ms`;
    const st = await req(DECONZ_REQUESTS.deviceState, 0x07);
    const pan = await req((s) => DECONZ_REQUESTS.readParameter(s, 0x05), 0x0a);
    const ext = await req((s) => DECONZ_REQUESTS.readParameter(s, 0x08), 0x0a);
    const ch = await req((s) => DECONZ_REQUESTS.readParameter(s, 0x1c), 0x0a);
    const states: Record<number, string> = { 0: "NET_OFFLINE", 1: "NET_JOINING", 2: "NET_CONNECTED", 3: "NET_LEAVING" };
    const netState = st && st.length > 5 && st[2] === 0x00 ? (st[5] as number) & 0x03 : null;
    const p = pan ? deconzParameter(pan, 0x05) : null;
    const e = ext ? deconzParameter(ext, 0x08) : null;
    const c = ch ? deconzParameter(ch, 0x1c) : null;
    return {
        coordinator: version,
        network: {
            read: netState !== null, network_state: netState === null ? null : states[netState] ?? netState,
            holds_network: netState === 2 ? true : null,
            pan_id: p && p.length >= 2 ? hex16(p.readUInt16LE(0)) : null,
            extended_pan_id: e && e.length >= 8 ? hex64le(e.subarray(0, 8)) : null,
            channel: c && c.length >= 1 ? c[0] : null,
            source: "deCONZ DEVICE_STATE and READ_PARAMETER 0x05, 0x08, 0x1c",
        },
    };
}

// ---- ember ----

/** EZSP stackVersion (u16): one nibble each, e.g. 0x7410 = 7.4.1.0. */
export function emberStackVersion(v: number): string {
    return [(v >> 12) & 0xf, (v >> 8) & 0xf, (v >> 4) & 0xf, v & 0xf].join(".");
}

export async function probeEmber(t: ProbeTransport): Promise<ProbeAnswer | string> {
    const { Ezsp } = require("zigbee-herdsman/dist/adapter/ember/ezsp/ezsp.js") as {
        Ezsp: new (t: ProbeTransport) => {
            ash: { resetNcp(): Promise<number>; start(): Promise<number>; stop(): Promise<void>; on(e: "frame", cb: () => void): unknown; removeAllListeners(): unknown };
            onAshFrame(): void;
            ezspVersion(desired: number): Promise<[number, number, number]>;
        };
    };
    const consts = require("zigbee-herdsman/dist/adapter/ember/ezsp/consts.js") as { EZSP_MIN_PROTOCOL_VERSION: number };
    const ezsp = new Ezsp(t);
    try {
        if ((await ezsp.ash.resetNcp()) !== 0) return "could not open the port for ASH";
        if ((await ezsp.ash.start()) !== 0) return "no ASH RSTACK after RST within 5000 ms";
        ezsp.ash.on("frame", () => ezsp.onAshFrame());
        const [protocol, stackType, stackVersion] = await ezsp.ezspVersion(consts.EZSP_MIN_PROTOCOL_VERSION);
        return {
            coordinator: { stack: "EmberZNet", ezsp_protocol_version: protocol, stack_type: stackType, stack_version: emberStackVersion(stackVersion), supported: protocol >= consts.EZSP_MIN_PROTOCOL_VERSION },
            network: { read: false, why: "EmberZNet reports its stored network only after networkInit, which starts the stack; the probe does not start it" },
        };
    } catch (e) {
        return `ASH answered, EZSP version did not: ${(e as Error).message}`;
    } finally {
        try { await ezsp.ash.stop(); } catch { /* the port is closed either way */ }
        ezsp.ash.removeAllListeners();
    }
}

// ---- the whole probe ----

export interface UsbHint { adapter: string; path: string; baudRate?: number; rtscts?: boolean }

export interface ProbeIo {
    /** A fresh, unopened transport for this adapter's probe (zstack: 115200, no flow control; ember: the hint's flow control). */
    transport(adapter: AdapterKind, hint: UsbHint | null): ProbeTransport;
    usbHint(): Promise<UsbHint | null>;
    /** A tcp:// address (a network antenna): the ember probe, which starts with an ASH reset, is skipped. */
    tcp?: boolean;
}

/** Why ember is not probed over TCP (R3-4): its first step resets the radio, and an antenna may serve another host. */
export const EMBER_TCP_SKIPPED = "not probed over TCP: the EmberZNet probe starts with an ASH reset (RST), which would reset a network antenna another host may be using; adapter unknown for ember over TCP";

const isBusy = (e: unknown): boolean => /lock|busy|EBUSY|Resource temporarily unavailable/i.test(String((e as Error)?.message ?? e));
const isMissing = (e: unknown): boolean => /ENOENT|No such file|ECONNREFUSED|EHOSTUNREACH|ENOTFOUND/i.test(String((e as Error)?.message ?? e));

export async function probe(io: ProbeIo, ms = 1500): Promise<{ adapter: AdapterKind | null; usb_hint: UsbHint | null; tried: Tried[]; coordinator: Record<string, unknown> | null; network: Record<string, unknown> | null; error?: string }> {
    let hint: UsbHint | null = null;
    try { hint = await io.usbHint(); } catch { hint = null; }
    const order = [...ADAPTERS].sort((a, b) => (a === hint?.adapter ? -1 : b === hint?.adapter ? 1 : 0));
    const tried: Tried[] = [];
    for (const kind of order) {
        if (kind === "ember" && io.tcp) { tried.push({ adapter: kind, answered: false, detail: EMBER_TCP_SKIPPED }); continue; }
        const t = io.transport(kind, hint);
        let result: ProbeAnswer | string;
        try {
            if (kind !== "ember") await t.open();
            result = kind === "zstack" ? await probeZstack(t, ms) : kind === "deconz" ? await probeDeconz(t, ms) : await probeEmber(t);
        } catch (e) {
            if (isBusy(e)) return { adapter: null, usb_hint: hint, tried, coordinator: null, network: null, error: `port busy: ${(e as Error).message}; another process holds it (stop it first; nothing was killed)` };
            if (isMissing(e)) return { adapter: null, usb_hint: hint, tried, coordinator: null, network: null, error: `cannot open: ${(e as Error).message}` };
            result = `error: ${(e as Error).message}`;
        } finally {
            try { await t.close(); } catch { /* already closed */ }
        }
        if (typeof result === "string") {
            if (/could not open the port/.test(result)) return { adapter: null, usb_hint: hint, tried: [...tried, { adapter: kind, answered: false, detail: result }], coordinator: null, network: null, error: result };
            tried.push({ adapter: kind, answered: false, detail: result });
            continue;
        }
        tried.push({ adapter: kind, answered: true, detail: "answered" });
        return { adapter: kind, usb_hint: hint, tried, coordinator: result.coordinator, network: result.network };
    }
    return { adapter: null, usb_hint: hint, tried, coordinator: null, network: null };
}

/** The real port: herdsman's AdapterTransport and adapterDiscovery. */
export function realIo(path: string, isTcp: boolean): ProbeIo {
    const { AdapterTransport } = require("zigbee-herdsman/dist/adapter/transport.js") as { AdapterTransport: new (o: { path: string; adapter?: string; baudRate?: number; rtscts?: boolean }) => ProbeTransport };
    return {
        tcp: isTcp,
        transport: (adapter, hint) => new AdapterTransport({
            path, adapter,
            baudRate: hint?.adapter === adapter && hint.baudRate !== undefined ? hint.baudRate : 115200,
            rtscts: hint?.adapter === adapter && hint.rtscts !== undefined ? hint.rtscts : false,
        }),
        usbHint: async () => {
            if (isTcp) return null;
            const { findUsbAdapter } = require("zigbee-herdsman/dist/adapter/adapterDiscovery.js") as { findUsbAdapter: (a: string | undefined, p: string) => Promise<UsbHint | undefined> };
            return (await findUsbAdapter(undefined, realpathSync(path))) ?? null;
        },
    };
}
