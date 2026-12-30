// RAD-01B: stand in for serve() to observe the harness's adapter before any service error handling.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import type { FakeAdapter } from "./records.fixtures.js";

export async function serve(): Promise<void> {
    const { Adapter } = createRequire(import.meta.url)("zigbee-herdsman/dist/adapter/adapter.js") as {
        Adapter: { create(): Promise<FakeAdapter> };
    };
    const adapter = await Adapter.create();
    const result = await adapter.start().then(
        (value) => ({ value }),
        (error: NodeJS.ErrnoException) => ({ code: error.code }),
    );
    // End here, before the harness announces service readiness on fd 3.
    writeSync(1, JSON.stringify(result));
    process.exit(0);
}
