// Test inputs, not evidence from this lab: bytes copied unchanged from zigbee-herdsman's own test
// fixtures at the pinned version, https://github.com/Koenkk/zigbee-herdsman/blob/v11.1.1/test/adapter/ember/consts.ts
// (line numbers below). The *_ASH_RAW strings are what the coordinator writes on the wire (ASH,
// randomised, with CRC and flag); the *_EZSP strings are the same frames after herdsman's ASH layer,
// as herdsman's comments in that file decode them. No EFR32 coordinator has been in the lab yet.

/** consts.ts lines 27-35: CANCEL, RSTACK, ASH_VERSION 2, RESET_SOFTWARE, CRC 0x0a52, FLAG. */
export const RECD_RSTACK_BYTES = Buffer.from([0x1a, 0xc1, 0x02, 0x0b, 0x0a, 0x52, 0x7e]);
/** consts.ts line 91: the host's first VERSION command, desiredProtocolVersion 13, ASH frmTx 0. */
export const SEND_DATA_VERSION = "004221a8597c057e";
/** consts.ts line 93: the NCP's VERSION answer, protocolVersion 13, stackType 2, stackVersion 29712 (line 94). */
export const RCED_DATA_VERSION = "0142a1a8592805c6a8777e";
/** consts.ts line 101: sendUnicast's answer, ASH frmNum 0. */
export const SEND_UNICAST_REPLY_FN0_ASH_RAW = "0065a1a9602a15b25994d0954c7e";
/** consts.ts line 104: the same, as EZSP: SEND_UNICAST (0x34) response, status OK, apsSequence 154. */
export const SEND_UNICAST_REPLY_FN0_EZSP = "2780013400000000009a";
/** consts.ts line 107: messageSentHandler, ASH frmNum 1. */
export const MESSAGE_SENT_HANDLER_FN1_ASH_RAW = "1065b1a96b2a15b259944afb6351934f9c4f26ebfcce677d31fec66357897e";
/**
 * consts.ts line 110: the same, as EZSP. herdsman's decode (line 109): status OK, type DIRECT,
 * indexOrDestination 51678 (0xc9de), apsFrame profile 260 cluster 6 ep 1 -> 1 options 4416 sequence 154, messageTag 3.
 */
export const MESSAGE_SENT_HANDLER_FN1_EZSP = "2790013f000000000000dec9040106000101401100009a030000";
/** consts.ts line 113: incomingMessageHandler, ASH frmNum 2. */
export const INCOMING_MESSAGE_HANDLER_FN2_ASH_RAW = "2065b1a97d312a15b658924a24ab5593499c3ef962edce678bfdc6638903813ca7edcdde6f8ae7c3d0d5d26b68937e";
/**
 * consts.ts line 117: the same, as EZSP. herdsman's decode (lines 115-116): type UNICAST, apsFrame profile 260
 * cluster 6 ep 1 -> 1 options 256 sequence 112, sender 51678 (0xc9de), lastHopLqi 3, lastHopRssi 0,
 * message 18040b0000 (ZCL Default Response, TSN 4, to command 0x00, status 0x00).
 */
export const INCOMING_MESSAGE_HANDLER_FN2_EZSP = "2790014500000401060001010001000070dec90000000000000000ffff0300060000000518040b000002";
/** consts.ts line 123: messageSentHandler for apsSequence 237, messageTag 3. */
export const MESSAGE_SENT_HANDLER_FN0_EZSP = "2790013f000000000000dec904010600010140110000ed030000";
/** consts.ts line 131: SET_POLICY (0x55) response. */
export const SET_POLICY_REPLY_FN1_EZSP = "4f8001550000000000";
