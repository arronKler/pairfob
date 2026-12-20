/**
 * The native shell's chunked file-save bridge (`window.PairfobDownload`).
 * Hosted web builds have no bridge, so every caller gets null.
 */

import type { NativeMessagePort } from "./native-app";
import { base64Encode } from "./protocol/bytes";

export type NativeDownloadOpen = {
  name: string;
  mime: string;
  size: number;
};

export type NativeDownloadCloseResult = {
  saved: boolean;
  cancelled?: boolean;
};

export type NativeDownloadBridge = {
  open(meta: NativeDownloadOpen): Promise<string>;
  write(downloadId: string, bytes: Uint8Array): Promise<void>;
  close(downloadId: string): Promise<NativeDownloadCloseResult>;
  abort(downloadId: string): Promise<void>;
};

type NativeDownloadWindow = Window & { PairfobDownload?: NativeMessagePort };

const INVALID = "invalid native download response";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Correlate replies and bound failed native file-save calls. */
export function createNativeDownload(
  port: NativeMessagePort,
  writeTimeoutMs = 30_000,
  closeTimeoutMs = 180_000,
): NativeDownloadBridge {
  let counter = 0;
  const pending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  port.onmessage = (event) => {
    let message: unknown;
    try { message = JSON.parse(event.data); } catch { return; }
    if (!isObject(message) || typeof message.id !== "string") return;
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.ok === true) {
      waiter.resolve(message.value);
    } else if (message.error === "cancelled") {
      waiter.reject(new DOMException("取消下载", "AbortError"));
    } else {
      waiter.reject(new Error(typeof message.error === "string" ? message.error : "native download failed"));
    }
  };

  function request(method: string, payload: Record<string, unknown>, timeoutMs = writeTimeoutMs): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = String(++counter);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("native download request timed out"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        port.postMessage(JSON.stringify({ id, method, ...payload }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error("native download failed"));
      }
    });
  }

  return {
    open: async (meta) => {
      const value = await request("open", { ...meta });
      if (!isObject(value) || typeof value.downloadId !== "string" || !value.downloadId) throw new Error(INVALID);
      return value.downloadId;
    },
    write: async (downloadId, bytes) => {
      const value = await request("write", { downloadId, data_b64: bytes.byteLength ? base64Encode(bytes) : "" });
      if (!isObject(value)) throw new Error(INVALID);
    },
    close: async (downloadId) => {
      const value = await request("close", { downloadId }, closeTimeoutMs);
      if (!isObject(value) || typeof value.saved !== "boolean") throw new Error(INVALID);
      return { saved: value.saved, ...(value.cancelled === true ? { cancelled: true } : {}) };
    },
    abort: async (downloadId) => {
      const value = await request("abort", { downloadId });
      if (!isObject(value)) throw new Error(INVALID);
    },
  };
}

let cachedPort: NativeMessagePort | undefined;
let cachedBridge: NativeDownloadBridge | null = null;

/** The native download bridge, or null when running outside a native shell. */
export function nativeDownload(): NativeDownloadBridge | null {
  if (typeof window === "undefined") return null;
  const port = (window as NativeDownloadWindow).PairfobDownload;
  if (!port || typeof port.postMessage !== "function") return null;
  if (port !== cachedPort) {
    cachedPort = port;
    cachedBridge = createNativeDownload(port);
  }
  return cachedBridge;
}

export function nativeDownloadAvailable(): boolean {
  return nativeDownload() !== null;
}
