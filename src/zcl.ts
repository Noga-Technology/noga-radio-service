// ZCL identifiers only: frame control bits, manufacturer code, sequence number,
// command id, and for global commands the attribute ids. Attribute values are
// never emitted; herdsman's parser walks them only to find where the next id starts.

import { Zcl } from "zigbee-herdsman";

export interface ZclIds {
    frame_type: "global" | "cluster";
    direction: "client_to_server" | "server_to_client";
    disable_default_response: boolean;
    manufacturer_code: number | null;
    tsn: number;
    command_id: number;
    /** Present for global commands that carry attribute ids (read, report, write, configure...). */
    attribute_ids?: number[];
    /** Set when the frame could not be walked; ids that could not be established are absent, not guessed. */
    error?: string;
}

export function zclIds(cluster: number, bytes: Buffer): ZclIds | { error: string } {
    const header = Zcl.Header.fromBuffer(bytes);
    if (!header) return { error: "zcl header too short" };
    const ids: ZclIds = {
        frame_type: header.frameControl.frameType === Zcl.FrameType.GLOBAL ? "global" : "cluster",
        direction: header.frameControl.direction === Zcl.Direction.CLIENT_TO_SERVER ? "client_to_server" : "server_to_client",
        disable_default_response: header.frameControl.disableDefaultResponse,
        manufacturer_code: header.manufacturerCode ?? null,
        tsn: header.transactionSequenceNumber,
        command_id: header.commandIdentifier,
    };
    if (header.frameControl.frameType !== Zcl.FrameType.GLOBAL) return ids;
    try {
        const frame = Zcl.Frame.fromBuffer(cluster, header, bytes, {});
        const payload: unknown = frame.payload;
        if (Array.isArray(payload)) {
            const attrs = payload
                .map((e: unknown) => (e && typeof e === "object" && "attrId" in e ? (e as { attrId: unknown }).attrId : undefined))
                .filter((a): a is number => typeof a === "number");
            if (attrs.length > 0) ids.attribute_ids = attrs;
        }
    } catch (e) {
        ids.error = `zcl payload not walkable: ${(e as Error).message}`;
    }
    return ids;
}
