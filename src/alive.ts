// RADIO-HUNG-1 (#3896; docs/protocol.md, `antenna_silent`): whether the coordinator behind the port still answers.
//
// A stick can hang while its USB device stays there: the kernel says nothing, the port takes every byte, and nothing comes back. What
// herdsman 11.1.1 does then differs by kind:
//   zstack  asks nothing by itself. A send waits 6 s for its SRSP, fails, and the next one is tried: it goes on so for ever.
//   ember   reads its counters once an hour. A command without an answer ends the driver after 14.4 s, and with it this service (exit 1).
//   deconz  asks for the device state every 100 ms and gives up on each answer after 2 s, without ever concluding anything from it.
// So the service listens for itself. Any byte from the coordinator proves that it lives. After QUIET_MS without one it asks the lightest
// question that a living one always answers (`question`). A write that no byte follows within ANSWER_MS is an unanswered one, whoever
// wrote it: a send counts too. UNANSWERED in a row: silent. It is asked on, so that its return is noticed.
//
// Nothing is started again here, nothing is formed and no send is held back: this only says what was heard. It looks at no byte's meaning
// and writes nothing to disk (os #654): its two lines go to the stream's memory.

import type { AdapterKind } from "./adapters.js";
import { monoMs } from "./stamp.js";
import type { Line, Transport } from "./tap.js";

/** Nothing heard for so long: ask. In a home with a few devices something is heard more often than this, and nothing is asked. */
export const QUIET_MS = 60_000;
/** A living coordinator answers in milliseconds; one that writes its flash, or waits behind herdsman's own 6 s, may need seconds. */
export const ANSWER_MS = 10_000;
/** So many unanswered in a row. */
export const UNANSWERED = 3;
const TICK_MS = 1000;
/** How long zstack's lock is held for a question: the longest that a press may wait behind it. An answer that comes later is still heard. */
const PING_MS = 250;
/** herdsman z-stack/unpi/constants.js Subsystem.SYS. */
const SYS = 1;

export interface Silence {
    /** While its network ran, or at the start: then the service ends, and systemd starts it again. */
    at: "running" | "start";
    /** When the first unanswered thing was written. */
    since_mono_ms: number;
    /** The last byte it sent to this process, or null: none. */
    last_heard_mono_ms: number | null;
    questions: number;
}
export interface AliveTimes { quiet: number; answer: number; tick: number }

export interface AliveDeps {
    now: () => number;
    /** Asks the coordinator; null: its driver asks by itself all the time. */
    ask: (() => Promise<unknown>) | null;
    /** A send is on its way: it is not disturbed. */
    busy: () => boolean;
    silent: (s: Silence) => void;
    answers: (s: Silence) => void;
}

export class Alive {
    private last: number | null = null;
    /** The first write that no byte has followed yet. */
    private open: number | null = null;
    private since: number | null = null;
    private missed = 0;
    private running = false;
    private asking = false;
    private silence: Silence | null = null;
    private timer: NodeJS.Timeout | undefined;

    constructor(private readonly d: AliveDeps, private readonly times: AliveTimes = { quiet: QUIET_MS, answer: ANSWER_MS, tick: TICK_MS }) {}

    /** The network has started: from now on it is asked. Before that the driver's own start decides, with waits of its own. */
    started(): void {
        this.running = true;
        this.last ??= this.d.now();
        this.timer ??= setInterval(() => this.tick(), this.times.tick).unref();
    }

    stop(): void {
        this.running = false;
        clearInterval(this.timer);
        this.timer = undefined;
    }

    /** A byte came from the coordinator. */
    heard(): void {
        this.last = this.d.now();
        this.open = this.since = null;
        this.missed = 0;
        const was = this.silence;
        this.silence = null;
        if (was) this.d.answers(was);
    }

    /** Something that asks for an answer was written to the coordinator. */
    wrote(): void {
        this.open ??= this.d.now();
    }

    tick(): void {
        if (!this.running) return;
        const now = this.d.now();
        if (this.open !== null && now - this.open >= this.times.answer) {
            this.miss();
            if (this.missed >= UNANSWERED) this.say("running");
        }
        if (this.open !== null || this.asking || this.d.ask === null || this.d.busy()) return;
        if (this.missed === 0 && now - this.last! < this.times.quiet) return;
        this.asking = true;
        // What came of it is told by the bytes alone. One that could not be written (the port is closed) is no unanswered one.
        void (async () => this.d.ask!())().catch(() => undefined).finally(() => { this.asking = false; });
    }

    /** The driver gave up, at the start or later, and the port was not what failed. Silent, if it had been written to and nothing came for the whole of an answer's time. */
    ended(): void {
        if (this.open !== null && this.d.now() - this.open >= this.times.answer) this.miss();
        if (this.missed > 0) this.say(this.running ? "running" : "start");
    }

    /** For the `status` answer. */
    view(): { last_heard_mono_ms: number | null; silent: Silence | null } {
        return { last_heard_mono_ms: this.last, silent: this.silence };
    }

    private miss(): void {
        this.since ??= this.open;
        this.open = null;
        this.missed += 1;
    }

    private say(at: Silence["at"]): void {
        if (this.silence) return;
        this.silence = { at, since_mono_ms: this.since!, last_heard_mono_ms: this.last, questions: this.missed };
        this.d.silent(this.silence);
    }
}

/** The members of herdsman's adapters that this uses. */
export interface Asked {
    transport: Transport;
    znp?: { request(subsystem: number, command: string, payload: Record<string, unknown>, waiterID: undefined, timeout: number): Promise<unknown> };
    ezsp?: { ash: { send(len: number, inBuf: Buffer): number }; ezspNop(): Promise<unknown> };
}

/**
 * The lightest question of each kind, through herdsman's own lock, so that no other command's answer can be taken for its own:
 *   zstack  SYS_PING, as herdsman itself sends it at every start, with herdsman's own 250 ms for it there.
 *   ember   EZSP nop. herdsman's 14.4 s for a command hold for it too, and end the driver as they do after any other command.
 *   deconz  none: the driver asks for the device state ten times a second.
 */
export function question(kind: AdapterKind, a: Asked): (() => Promise<unknown>) | null {
    if (kind === "zstack") return async () => a.znp!.request(SYS, "ping", { capabilities: 1 }, undefined, PING_MS);
    if (kind === "ember") return async () => a.ezsp!.ezspNop();
    return null;
}

/** Listens at the adapter's transport. Attached after the taps and before the port opens: it is told of a byte before the tap makes a frame of it. */
export function watchAntenna(kind: AdapterKind, a: Asked, emit: (l: Line) => unknown, busy: () => boolean, times?: AliveTimes): Alive {
    const alive = new Alive({
        now: monoMs, ask: question(kind, a), busy,
        silent: (s) => emit({ type: "antenna_silent", ...s }),
        answers: ({ since_mono_ms, last_heard_mono_ms }) => emit({ type: "antenna_answers", silent_since_mono_ms: since_mono_ms, last_heard_mono_ms }),
    }, times);
    a.transport.prependListener("data", () => alive.heard());
    const write = a.transport.write.bind(a.transport);
    if (kind === "ember") {
        // The ASH layer also acknowledges what it receives, and nobody answers an acknowledgement. What asks for an answer is a command, and at the start the reset.
        a.transport.write = (data) => {
            if (alive.view().last_heard_mono_ms === null) alive.wrote();
            return write(data);
        };
        const ash = a.ezsp!.ash, send = ash.send.bind(ash);
        ash.send = (len, buf) => {
            const status = send(len, buf);
            if (status === 0) alive.wrote();
            return status;
        };
    } else {
        a.transport.write = (data) => {
            alive.wrote();
            return write(data);
        };
    }
    return alive;
}
