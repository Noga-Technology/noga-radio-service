// The channel a new network is formed on: `init-network --channel N`, 11..26, default 15.

export const DEFAULT_CHANNEL = 15;

export function parseChannel(args: string[]): { channel: number } | { error: string } {
    const i = args.indexOf("--channel");
    if (i < 0) return { channel: DEFAULT_CHANNEL };
    const text = args[i + 1];
    if (text === undefined || !/^[0-9]+$/.test(text)) return { error: "--channel needs an integer 11..26" };
    const channel = Number(text);
    if (channel < 11 || channel > 26) return { error: `--channel ${text}: must be 11..26` };
    return { channel };
}
