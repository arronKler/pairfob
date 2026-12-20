import { ProtocolError } from "../src/lib/protocol/errors";
import { record } from "./environment";
import {
  readDesktopObservation,
  type DesktopQuality,
  type DesktopQualityResult,
  type DesktopRPC,
  type DesktopSelectSourceResult,
  type DesktopSourcesResult,
} from "../src/lib/protocol/remote-desktop";

const origin = "http://127.0.0.1:18846";

let desktopOverride: (() => DesktopRPC) | null = null;

/** Allow QA unit tests without the Go loopback peer to supply a deterministic DesktopRPC. */
export function setFixtureDesktopOverride(factory: (() => DesktopRPC) | null): void {
  desktopOverride = factory;
}

// QA blocks application fetches. This dedicated loopback peer sends a generated H.264 test card.
function request<T = Record<string, unknown>>(path: string, data: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", origin + path);
    xhr.timeout = 12000;
    xhr.responseType = "json";
    xhr.onload = () => {
      if (xhr.status === 200 && xhr.response !== null && xhr.response !== undefined) {
        resolve(xhr.response as T);
        return;
      }
      const msg = typeof xhr.response === "string" ? xhr.response.trim() : "Desktop QA peer rejected the request";
      if (xhr.status === 409) reject(new ProtocolError("conflict", msg));
      else if (xhr.status === 403) reject(new ProtocolError("forbidden", msg));
      else if (xhr.status === 413) reject(new ProtocolError("too_large", msg));
      else if (xhr.status === 404) reject(new ProtocolError("forbidden", "desktop session closed normally"));
      else reject(new Error(msg));
    };
    xhr.ontimeout = xhr.onerror = () => reject(new Error("Start the local desktop peer described in pwa/qa/README.md"));
    xhr.send(JSON.stringify(data));
  });
}

export function fixtureDesktop(): DesktopRPC {
  if (desktopOverride) {
    const inner = desktopOverride();
    return {
      async open(sdp, control, audio, quality, display) {
        record("mutation", "DesktopOpen", display ? [control, audio, quality, display] : [control, audio, quality]);
        return inner.open(sdp, control, audio, quality, display);
      },
      async ping(observe = false, keyframe = false) {
        const result = await inner.ping(observe, keyframe);
        if (observe && result) record("read", "DesktopPing", [observe, keyframe, result]);
        return result;
      },
      ...(inner.restart && { restart: inner.restart.bind(inner) }),
      ...(inner.sources && {
        async sources() {
          const result = await inner.sources!();
          record("read", "DesktopSources", [result]);
          return result;
        },
      }),
      ...(inner.selectSource && {
        async selectSource(sourceId: string) {
          record("mutation", "DesktopSelectSource", [sourceId]);
          return inner.selectSource!(sourceId);
        },
      }),
      ...(inner.setQuality && {
        async setQuality(opts) {
          record("mutation", "DesktopSetQuality", [opts]);
          return inner.setQuality!(opts);
        },
      }),
      ...(inner.clipboardRead && {
        async clipboardRead() {
          record("read", "DesktopClipboardRead");
          return inner.clipboardRead!();
        },
      }),
      ...(inner.clipboardWrite && {
        async clipboardWrite(text: string) {
          record("mutation", "DesktopClipboardWrite", [text.length]);
          return inner.clipboardWrite!(text);
        },
      }),
      async input(event) {
        record("mutation", "DesktopInput", [event]);
        return inner.input(event);
      },
      async close() {
        record("mutation", "DesktopClose");
        return inner.close();
      },
    };
  }
  // Exercise the production input queue across delayed acknowledgements.
  const ackDelay = Math.min(500, Math.max(0, Number(new URLSearchParams(location.search).get("desktopAckMs")) || 0));
  const mode = new URLSearchParams(location.search).get("desktopFrames");
  const observation = mode === "idle" || mode === "recover" || mode === "freeze";
  let id = "", closed = false;
  const closePeer = () => request("/close?id=" + encodeURIComponent(id), {});
  return {
    async open(sdp, control, audio, quality, display) {
      record("mutation", "DesktopOpen", display ? [control, audio, quality, display] : [control, audio, quality]);
      const payload = { sdp, control, audio, quality, ...(display ? { display } : {}) };
      const result = await request<{
        id: string;
        sdp: string;
        display: string;
        source_id?: string;
        quality?: DesktopQuality;
      }>("/open" + (observation ? "?mode=" + mode : ""), payload);
      id = result.id;
      if (closed) { await closePeer(); throw new Error("Closed"); }
      return {
        sdp: result.sdp,
        display: result.display,
        ...(result.source_id ? { source_id: result.source_id } : {}),
        ...(result.quality ? { quality: result.quality } : {}),
      };
    },
    async restart(sdp: string) {
      record("mutation", "DesktopRestart");
      const result = await request<{ sdp: string }>("/restart?id=" + encodeURIComponent(id), { sdp });
      return { sdp: result.sdp };
    },
    async sources() {
      if (closed) throw new ProtocolError("disconnected");
      const suffix = id ? "?id=" + encodeURIComponent(id) : "";
      const result = await request<DesktopSourcesResult>("/sources" + suffix, {});
      record("read", "DesktopSources", [result]);
      return result;
    },
    async selectSource(sourceId: string) {
      if (closed) throw new ProtocolError("disconnected");
      record("mutation", "DesktopSelectSource", [sourceId]);
      return request<DesktopSelectSourceResult>("/select-source?id=" + encodeURIComponent(id), { source_id: sourceId });
    },
    async setQuality(opts) {
      if (closed) throw new ProtocolError("disconnected");
      record("mutation", "DesktopSetQuality", [opts]);
      return request<DesktopQualityResult>("/set-quality?id=" + encodeURIComponent(id), opts);
    },
    async clipboardRead() {
      if (closed) throw new ProtocolError("disconnected");
      record("read", "DesktopClipboardRead");
      const result = await request<{ text: string }>("/clipboard-read?id=" + encodeURIComponent(id), {});
      return result.text;
    },
    async clipboardWrite(text: string) {
      if (closed) throw new ProtocolError("disconnected");
      record("mutation", "DesktopClipboardWrite", [text.length]);
      await request("/clipboard-write?id=" + encodeURIComponent(id), { text });
    },
    async ping(observe = false, keyframe = false) {
      if (closed) throw new ProtocolError("forbidden", "desktop session closed normally");
      if (!observation) return;
      const result = await request("/ping?id=" + encodeURIComponent(id), { observe, keyframe });
      record("read", "DesktopPing", [observe, keyframe, result]);
      return readDesktopObservation(result);
    },
    async input(event) {
      record("mutation", "DesktopInput", [event]);
      if (ackDelay) await new Promise(resolve => setTimeout(resolve, ackDelay));
    },
    async close() {
      record("mutation", "DesktopClose"); closed = true;
      if (id) await closePeer();
    },
  };
}
