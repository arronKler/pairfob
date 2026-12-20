import { createOperationID } from "../operations";
import { MAX_PLAINTEXT } from "./aead";
import { ProtocolError } from "./errors";
import { isRecord } from "./session-message";

export type DesktopQuality = "balanced" | "detail" | "motion";
export type DesktopEvent =
  | { kind: "move"; x: number; y: number }
  | { kind: "down" | "up"; x: number; y: number; button: "left" | "right" | "middle" }
  | { kind: "scroll"; x: number; y: number; dx: number; dy: number }
  | { kind: "key"; code: string; modifiers: number }
  | { kind: "keydown" | "keyup"; code: string; modifiers: number; text?: string }
  | { kind: "text"; text: string }
  | { kind: "release" };

export const MAX_DESKTOP_CLIPBOARD_BYTES = 192 * 1024;
const CLIPBOARD_ENVELOPE_ID_PLACEHOLDER = "req_" + "x".repeat(32);

export type DesktopObservation = { rtp_time: number; healthy: boolean; encode_ms?: number };

export function readDesktopObservation(reply: unknown): DesktopObservation | undefined {
  if (!isRecord(reply) || !("rtp_time" in reply)) return;
  const stamp = reply.rtp_time;
  if (typeof stamp !== "number" || !Number.isInteger(stamp) || stamp < 0 || stamp > 0xffffffff
    || typeof reply.healthy !== "boolean") throw new ProtocolError("bad_response");
  const encode = reply.encode_ms;
  return { rtp_time: stamp, healthy: reply.healthy,
    encode_ms: typeof encode === "number" && Number.isFinite(encode) && encode >= 0 ? encode : undefined };
}

type DesktopTransport = {
  kind: string;
  rpc(op: string, params: object, timeout: number): Promise<unknown>;
};

const closing = new WeakMap<DesktopTransport, Promise<unknown>>();

// The random prefix belongs to one authenticated direct transport. Its counter
// lets the host reject stale opens without keeping every past operation ID.
const openIDs = new WeakMap<DesktopTransport, { prefix: string; next: bigint }>();

function nextDesktopID(transport: DesktopTransport): string {
  let ids = openIDs.get(transport);
  if (!ids) {
    ids = { prefix: "op_rd1_" + createOperationID().slice(3), next: 1n };
    openIDs.set(transport, ids);
  }
  return ids.prefix + "_" + ids.next++;
}

export function bindDesktop(current: () => DesktopTransport | null) {
  const transport = current();
  if (transport?.kind !== "p2p") throw new ProtocolError("p2p_required");
  const id = nextDesktopID(transport);
  let sequence = 0;
  let opened = false, closed = false;
  const rpc = async (op: string, params: object, timeout: number) => {
    if (current() !== transport) throw new ProtocolError("disconnected");
    return transport.rpc(op, params, timeout);
  };
  return {
    async open(sdp: string, control: boolean, audio: boolean, quality: DesktopQuality) {
      const previous = closing.get(transport);
      if (previous) await previous;
      if (closed) throw new ProtocolError("disconnected");
      opened = true;
      const result = await rpc("DesktopOpen", { operation_id: id, sdp, control, audio, quality }, 65_000);
      if (!isRecord(result) || typeof result.sdp !== "string" || typeof result.display !== "string"
        || result.control !== control || result.audio !== audio) throw new ProtocolError("bad_response");
      return { sdp: result.sdp, display: result.display };
    },
    async ping(observe = false, keyframe = false): Promise<DesktopObservation | undefined | void> {
      const params = { desktop_id: id, ...(observe && { observe: true }), ...(observe && keyframe && { keyframe: true }) };
      return readDesktopObservation(await rpc("DesktopPing", params, 3000));
    },
    input(event: DesktopEvent) {
      sequence++;
      return rpc("DesktopInput", { desktop_id: id, sequence, operation_id: id + "_" + sequence, event }, 2000);
    },
    async restart(sdp: string) {
      if (closed) throw new ProtocolError("disconnected");
      const result = await rpc("DesktopRestart", { desktop_id: id, sdp }, 25_000);
      if (!isRecord(result) || typeof result.sdp !== "string") throw new ProtocolError("bad_response");
      return { sdp: result.sdp };
    },
    async clipboardRead(): Promise<string> {
      if (closed) throw new ProtocolError("disconnected");
      const result = await rpc("DesktopClipboardRead", { desktop_id: id }, 5000);
      if (!isRecord(result) || typeof result.text !== "string") throw new ProtocolError("bad_response");
      return result.text;
    },
    async clipboardWrite(text: string): Promise<void> {
      if (closed) throw new ProtocolError("disconnected");
      if (new TextEncoder().encode(text).length > MAX_DESKTOP_CLIPBOARD_BYTES) {
        throw new ProtocolError("too_large", "clipboard text exceeds 192 KiB");
      }
      const params = { desktop_id: id, operation_id: createOperationID(), text };
      const envelopeBytes = new TextEncoder().encode(
        JSON.stringify({ v: 1, id: CLIPBOARD_ENVELOPE_ID_PLACEHOLDER, op: "DesktopClipboardWrite", params }),
      ).length;
      if (envelopeBytes > MAX_PLAINTEXT) {
        throw new ProtocolError("too_large", "clipboard text exceeds protocol payload limit");
      }
      await rpc("DesktopClipboardWrite", params, 5000);
    },
    async close() {
      if (closed) return;
      closed = true;
      if (!opened) return;
      const done = rpc("DesktopClose", { desktop_id: id, operation_id: createOperationID() }, 5000);
      closing.set(transport, done);
      try { await done; } finally { if (closing.get(transport) === done) closing.delete(transport); }
    },
  };
}
export type DesktopRPC = {
  open(sdp: string, control: boolean, audio: boolean, quality: DesktopQuality): Promise<{ sdp: string; display: string }>;
  ping(observe?: boolean, keyframe?: boolean): Promise<DesktopObservation | undefined | void>;
  input(event: DesktopEvent): Promise<unknown>;
  close(): Promise<void>;
  restart?(sdp: string): Promise<{ sdp: string }>;
  clipboardRead?(): Promise<string>;
  clipboardWrite?(text: string): Promise<void>;
};
