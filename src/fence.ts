// SEND-EXPIRY-1 (#3238; docs/protocol.md, "A send that waited too long"): the sends that have not left yet, and what ends
// their right to leave: their expiry, a `cancel`, or the end of the connection that asked. The senders ask `refusal()` in
// the same act as the write to the coordinator (senders.ts `pass`), so a send that was refused here never leaves later, and
// one that was written is never called "not sent" on the strength of a timer. The payload and its meaning are not looked at.

import type { Fence, Handoff, WaitTerms, Withdrawn } from "./send.js";
import type { SendOutcome } from "./senders.js";

/** What the reply says of a send. `out` is null when it was withdrawn before the coordinator's turn came. */
export interface Handed { out: SendOutcome | null; handoff: Handoff; reason: Withdrawn | null; /** When it was written (this boot's monotonic clock, ms); null: never. */ written: number | null }

/** Cancels that came before their send (two connections have no order between them) are remembered, this many. */
const EARLY_MAX = 256;
const TIMER_MAX_MS = 2 ** 31 - 1;

export class Sends {
    private readonly waiting = new Map<string, () => boolean>();
    private readonly early = new Set<string>();

    constructor(private readonly now: () => number) {}

    has(id: string): boolean { return this.waiting.has(id); }

    /** Ends a send that has not been written. False when the id is not waiting (it left, it ended, or it has not come yet). */
    cancel(id: string): boolean {
        const end = this.waiting.get(id);
        if (end) return end();
        this.early.add(id);
        if (this.early.size > EARLY_MAX) this.early.delete(this.early.values().next().value!);
        return false;
    }

    /** `gone`: the connection that asked has closed. */
    async run(terms: WaitTerms, gone: () => boolean, send: (fence: Fence) => Promise<SendOutcome>): Promise<Handed> {
        const { id, expires, urgent } = terms;
        let over: Withdrawn | null = null;
        let result: Handoff | null = null;
        let written: number | null = null;
        let withdraw!: () => void;
        const withdrawn = new Promise<null>((resolve) => { withdraw = () => resolve(null); });
        const fence: Fence = {
            wrote: false, urgent, limited: expires !== Infinity,
            refusal: () => (over ??= gone() ? "connection_closed" : this.now() >= expires ? "expired" : null),
            handed: (r) => { result ??= r; },
            writing: () => { written = this.now(); },
        };
        const end = (why: Withdrawn): boolean => {
            if (fence.wrote || over !== null) return false;
            over = why;
            withdraw(); // answered now, not when its turn comes: that can take herdsman up to 14.4 s more
            return true;
        };
        const left = expires - this.now();
        const timer = left <= TIMER_MAX_MS ? setTimeout(() => end("expired"), Math.max(0, Math.ceil(left))) : undefined;
        if (id !== null) {
            this.waiting.set(id, () => end("cancelled"));
            if (this.early.delete(id)) end("cancelled");
        }
        try {
            const out = await Promise.race([send(fence), withdrawn]);
            if (fence.wrote) return { out, handoff: result ?? "unknown", reason: null, written };
            // deCONZ: the driver has not written the frame within DECONZ_TURN_MS (senders.ts); from here it never does.
            if (out?.error === undefined) over ??= "not_written";
            return { out, handoff: "not_sent", reason: over, written };
        } finally {
            clearTimeout(timer);
            if (id !== null) this.waiting.delete(id);
        }
    }
}

/** The `error` of a reply whose send was withdrawn. */
export const WITHDRAWN_TEXT: Record<Withdrawn, string> = {
    expired: "not sent: it waited past its expires_mono_ms",
    cancelled: "not sent: cancelled before it was written",
    connection_closed: "not sent: the connection that asked for it closed",
    not_written: "not sent: the coordinator took no frame within the wait",
};
