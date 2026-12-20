import { nativeDownload, nativeDownloadAvailable } from "../../lib/native-download";

export { nativeDownloadAvailable };

/**
 * The sink a download writes into. Chromium's File System Access API streams
 * straight to disk, native mobile shells write chunks through
 * `window.PairfobDownload`, and web browsers without File System Access use
 * the service-worker download pump.
 */
export type DownloadSink = {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};

type WritableLike = {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
};

type FileHandleLike = { createWritable(): Promise<WritableLike> };

export type SaveFilePicker = (options?: { suggestedName?: string }) => Promise<FileHandleLike>;

export function fileSystemAccessAvailable(): boolean {
  return typeof window !== "undefined"
    && typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === "function";
}

/**
 * Open the browser's save picker and return a streaming sink. Call this
 * synchronously from a click handler: the picker needs transient activation,
 * and an await before it would lose the gesture on Chromium.
 */
export async function pickFileSink(name: string, picker?: SaveFilePicker): Promise<DownloadSink> {
  const choose = picker ?? (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  if (!choose) throw new Error("showSaveFilePicker is unavailable");
  const handle = await choose({ suggestedName: name });
  const writable = await handle.createWritable();
  return {
    write: (bytes) => writable.write(bytes),
    close: () => writable.close(),
    abort: () => writable.abort(),
  };
}

/** Open a chunked native download sink via `window.PairfobDownload`. */
export async function openNativeFileSink(meta: { name: string; mime: string; size: number }): Promise<DownloadSink> {
  const bridge = nativeDownload();
  if (!bridge) throw new Error("native download is unavailable");
  const downloadId = await bridge.open(meta);
  return {
    write: (bytes) => bridge.write(downloadId, bytes),
    close: async () => {
      const result = await bridge.close(downloadId);
      if (result.cancelled) throw new DOMException("取消下载", "AbortError");
    },
    abort: () => bridge.abort(downloadId),
  };
}

/** The picker's own cancel is a normal answer, not a download failure. */
export function isPickerCancel(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}
