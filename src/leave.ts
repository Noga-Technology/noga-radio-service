// The leave op (docs/protocol.md, A3 of PLAN.md §12 v2): a client asks the service to remove one
// device from this coordinator's network. The service calls herdsman's own removeFromNetwork()
// (ZDO Mgmt_Leave_req without rejoin, then herdsman's database entry is removed). This module only
// checks the request's shape and that the device is in this network's table; it decides nothing.

/** Every op the service answers, as the status line lists it (a client can tell whether an op is deployed). */
export const OPS = ["status", "subscribe", "permit_join", "send", "cancel", "leave", "zdo", "forget", "backup_create"] as const;

export interface KnownDevice {
    ieee: string;
    nwk: string;
    type: string;
}

export function parseLeave(req: Record<string, unknown>, lookup: (ieee: string) => KnownDevice | undefined): { device: KnownDevice } | { error: string } {
    const { ieee } = req;
    if (typeof ieee !== "string" || !/^0x[0-9a-f]{16}$/.test(ieee)) return { error: "ieee must be a string \"0x\" + 16 lowercase hex digits" };
    const extra = Object.keys(req).filter((k) => k !== "op" && k !== "ieee" && k !== "yes_leave");
    if (extra.length > 0) return { error: `unexpected field(s): ${extra.join(", ")}` };
    // F2: a leave is destructive; the request must say so (the CLI sends it only with --yes-leave, core's client always).
    if (req.yes_leave !== true) return { error: "a leave needs \"yes_leave\": true (noga-radio leave <ieee> --yes-leave)" };
    const d = lookup(ieee);
    if (!d) return { error: `${ieee} is not in this network's device table` };
    if (d.type === "Coordinator") return { error: `${ieee} is this network's coordinator` };
    return { device: d };
}

/**
 * The forget op (Phase B of PLAN.md §13): drop one device from herdsman's database without a frame
 * (herdsman's removeFromDatabase, no Mgmt_Leave_req). Both hub removal commands use this op.
 * A retry can ask for proof of absence if the first reply was lost. Plain forget still
 * refuses an unknown IEEE. Neither form can target the coordinator.
 */
export function parseForget(req: Record<string, unknown>, lookup: (ieee: string) => KnownDevice | undefined): { device: KnownDevice } | { absent: string } | { error: string } {
    const { ieee } = req;
    if (typeof ieee !== "string" || !/^0x[0-9a-f]{16}$/.test(ieee)) return { error: "ieee must be a string \"0x\" + 16 lowercase hex digits" };
    const extra = Object.keys(req).filter((k) => k !== "op" && k !== "ieee" && k !== "yes_forget" && k !== "confirm_absent");
    if (extra.length > 0) return { error: `unexpected field(s): ${extra.join(", ")}` };
    if ("confirm_absent" in req && req.confirm_absent !== true) return { error: "confirm_absent must be true when present" };
    if (req.yes_forget !== true) return { error: "a forget needs \"yes_forget\": true (noga-radio forget <ieee> --yes-forget)" };
    const d = lookup(ieee);
    if (!d) return req.confirm_absent === true ? { absent: ieee } : { error: `${ieee} is not in this network's device table` };
    if (d.type === "Coordinator") return { error: `${ieee} is this network's coordinator` };
    return { device: d };
}
