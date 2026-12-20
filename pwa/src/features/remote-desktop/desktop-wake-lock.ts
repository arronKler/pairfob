import { useEffect } from "react";

type WakeLockSentinelLike = {
  released?: boolean;
  release(): Promise<void>;
};

type NavigatorWithWakeLock = Navigator & {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
};

/** Keeps the screen awake while a remote desktop stream is live and visible. */
export function useDesktopWakeLock(live: boolean): void {
  useEffect(() => {
    if (!live) return;
    let active = true;
    let sentinel: WakeLockSentinelLike | null = null;

    async function acquireWakeLock() {
      if (!active || document.hidden || (sentinel && !sentinel.released)) return;
      const wakeLock = (navigator as NavigatorWithWakeLock).wakeLock;
      if (!wakeLock?.request) return;
      try {
        const next = await wakeLock.request("screen");
        if (!active || document.hidden) {
          void next.release().catch(() => {});
          return;
        }
        sentinel = next;
      } catch {
        /* Wake Lock unsupported or denied */
      }
    }

    function releaseWakeLock() {
      const cur = sentinel;
      sentinel = null;
      if (cur && !cur.released) {
        void cur.release().catch(() => {});
      }
    }

    function onVisibility() {
      if (document.hidden) releaseWakeLock();
      else void acquireWakeLock();
    }

    void acquireWakeLock();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      releaseWakeLock();
    };
  }, [live]);
}
