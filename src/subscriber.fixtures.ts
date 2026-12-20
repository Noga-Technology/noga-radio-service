// SPDX-License-Identifier: GPL-3.0-or-later
// Test helper, not part of the service (RAD-01C, os #1998): a subscriber on the radio's socket that keeps every line as
// it arrived, stamps included, waits a bounded time for one line, and closes.

import { connect, type Socket } from "node:net";

export type StreamLine = Record<string, unknown> & { type: string };

/** More lines than any short test run makes: a runaway stream fails instead of growing. */
const MAX_LINES = 1000;

export class Subscriber {
    readonly lines: StreamLine[] = [];
    private buf = "";
    private failure: Error | null = null;
    private readonly waiters = new Set<() => void>();
    private readonly closed: Promise<void>;

    private constructor(private readonly sock: Socket) {
        this.closed = new Promise((resolve) => sock.once("close", () => { this.fail("the socket closed"); resolve(); }));
        sock.on("error", (e) => this.fail(`socket error: ${e.message}`));
        sock.on("data", (d: Buffer) => this.read(d));
    }

    /** Connects and subscribes: the service sends its backlog first, then each new line. */
    static subscribe(path: string): Subscriber {
        const sock = connect(path);
        const s = new Subscriber(sock);
        sock.write('{"op":"subscribe"}\n');
        return s;
    }

    private read(d: Buffer): void {
        this.buf += d.toString("utf8");
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) >= 0) {
            const text = this.buf.slice(0, nl);
            this.buf = this.buf.slice(nl + 1);
            if (this.lines.length >= MAX_LINES) return this.fail(`more than ${MAX_LINES} lines`);
            try { this.lines.push(JSON.parse(text) as StreamLine); } catch { return this.fail("a line that is not JSON"); }
        }
        this.wake();
    }

    private fail(why: string): void {
        this.failure ??= new Error(why);
        this.wake();
    }

    private wake(): void {
        for (const w of [...this.waiters]) w();
    }

    /** The first line, received or still to come, that `match` accepts. Rejects after `ms`, or when the stream ends. */
    waitFor(what: string, match: (l: StreamLine) => boolean, ms: number): Promise<StreamLine> {
        return new Promise((resolve, reject) => {
            const settle = (): void => {
                clearTimeout(timer);
                this.waiters.delete(look);
            };
            const look = (): void => {
                const found = this.lines.find(match);
                if (found) { settle(); resolve(found); } else if (this.failure) { settle(); reject(new Error(`waiting for ${what}: ${this.failure.message}`)); }
            };
            const timer = setTimeout(() => { settle(); reject(new Error(`no ${what} within ${ms} ms; received: ${this.lines.map((l) => l.type).join(", ") || "nothing"}`)); }, ms);
            this.waiters.add(look);
            look();
        });
    }

    /** Ends the connection and waits until it is closed; after `ms` it is destroyed and the close is a failure. */
    async close(ms: number): Promise<void> {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { this.sock.destroy(); reject(new Error(`the socket did not close within ${ms} ms`)); }, ms); });
        this.sock.end();
        await Promise.race([this.closed, late]).finally(() => clearTimeout(timer));
    }
}
