import { isPageZoomed } from "../lib/gesture-boundary";

/**
 * Width tiers live in `shared/` so the overlays can ask the same questions the
 * shell does; the application layer keeps importing them from here.
 */
export { DESK_QUERY, ROOMY_QUERY, WIDE_QUERY, handheld, isDesk, isRoomy, isWide } from "../shared/ui/dom/width-tier";

/**
 * Fit fullscreen shells above the software keyboard, including iOS focus pan.
 * Native page zoom changes the visual rectangle too: remove its scale and
 * preserve the existing focus offset so pinching does not reflow the shell.
 */
export type ViewportFrame = {
  top: number;
  height: number;
  kb: number;
};

export function visualViewportFrame(
  innerHeight: number,
  vv: { height: number; offsetTop: number; scale?: number } | null | undefined,
  previous?: ViewportFrame,
): ViewportFrame {
  if (!vv) {
    return { top: 0, height: Math.max(0, Math.round(innerHeight)), kb: 0 };
  }
  // Pinch changes the visible CSS rectangle, not the space available for layout.
  // Remove its scale and pan before interpreting the remainder as keyboard space.
  const scale = vv.scale && vv.scale > 0 ? vv.scale : 1;
  const height = Math.max(0, Math.round(vv.height > 0 ? vv.height * scale : innerHeight));
  // Keep an existing keyboard focus pan while zooming. Once keyboard space
  // changes, discard that offset rather than carrying it into the next layout.
  const zoomTop = previous?.height === height ? previous.top : 0;
  const top = Math.max(0, Math.round(scale > 1 ? zoomTop : vv.offsetTop));
  const kb = Math.max(0, Math.round(innerHeight - height - top));
  return { top, height, kb };
}

export function isStandaloneDisplay(
  win: Partial<Pick<Window, "matchMedia" | "navigator">> = window,
): boolean {
  const nav = win.navigator as (Navigator & { standalone?: boolean }) | undefined;
  if (nav?.standalone === true) return true;
  try {
    return Boolean(win.matchMedia?.("(display-mode: standalone)").matches);
  } catch {
    return false;
  }
}

let viewportFrame: ViewportFrame | undefined;
let viewportWidth = 0;

export function applyVisualViewport(): ViewportFrame {
  const zoomed = isPageZoomed(document);
  const standalone = isStandaloneDisplay(window);
  document.documentElement.classList.toggle("page-zoomed", zoomed);
  if (standalone) document.documentElement.dataset.standalone = "1";
  else delete document.documentElement.dataset.standalone;
  if (!zoomed && document.body.classList.contains("lock")) window.scrollTo(0, 0);
  const frame = visualViewportFrame(
    window.innerHeight, window.visualViewport, viewportWidth === window.innerWidth ? viewportFrame : undefined,
  );
  viewportFrame = frame;
  viewportWidth = window.innerWidth;
  const root = document.documentElement.style;
  const editableFocused = isEditableTarget(document.activeElement);
  const keyboardOverlay = frame.kb >= KEYBOARD_MIN_PX || frame.top > 0;
  if (standalone && !keyboardOverlay && !editableFocused) {
    // In standalone mode there is no browser toolbar; WebKit can report a
    // visualViewport shorter than the screen on launch or after keyboard close.
    // Let CSS 100vh size the shell to the physical screen edge.
    root.setProperty("--vv-top", "0px");
    root.removeProperty("--vv-height");
    root.setProperty("--kb", "0px");
    return frame;
  }
  const height = standalone && !keyboardOverlay
    ? Math.max(frame.height, Math.round(window.innerHeight))
    : frame.height;
  root.setProperty("--vv-top", `${frame.top}px`);
  root.setProperty("--vv-height", `${height}px`);
  root.setProperty("--kb", `${frame.kb}px`);
  return frame;
}

/**
 * Below this a shrunken viewport is a browser toolbar, not a keyboard. The
 * shortest software keyboards on a phone are around 200px.
 */
const KEYBOARD_MIN_PX = 120;
/** iOS reports the keyboard inset over several frames; wait for it to stop moving. */
const KEYBOARD_SETTLE_MS = 90;

let keyboardOpen = false;
let settleTimer = 0;
let keyboardListener: ((open: boolean) => void) | undefined;

export function keyboardIsOpen(): boolean {
  return keyboardOpen;
}

/**
 * Publish keyboard state only once the inset stops changing. The shell height
 * itself keeps tracking every frame — an input must never end up behind the
 * keys — but a flag that flapped mid-slide would restart every animation that
 * reads it.
 */
function trackKeyboard(frame: ViewportFrame, onSettle?: (open: boolean) => void): void {
  const open = frame.kb >= KEYBOARD_MIN_PX;
  window.clearTimeout(settleTimer);
  settleTimer = window.setTimeout(() => {
    if (open === keyboardOpen) return;
    keyboardOpen = open;
    document.documentElement.dataset.kb = open ? "open" : "closed";
    onSettle?.(open);
  }, KEYBOARD_SETTLE_MS);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const closest = (target as { closest?: (selector: string) => unknown }).closest;
  return typeof closest === "function"
    && Boolean(closest.call(target, "input, textarea, select, [contenteditable='true']"));
}

let syncTimers: number[] = [];
let rafIds: number[] = [];
let viewportGeneration = 0;

function clearSyncTimers(): void {
  for (const id of syncTimers) window.clearTimeout(id);
  syncTimers = [];
}

function clearRaf(): void {
  for (const id of rafIds) window.cancelAnimationFrame(id);
  rafIds = [];
}

/** iOS often applies the keyboard inset after focus, not on the first resize. */
export function scheduleVisualViewport(onResize?: () => void): void {
  const generation = viewportGeneration;
  const run = (): void => {
    if (generation !== viewportGeneration) return;
    trackKeyboard(applyVisualViewport(), keyboardListener);
    onResize?.();
  };
  run();
  rafIds.push(requestAnimationFrame(run));
  clearSyncTimers();
  for (const delay of [80, 180, 360, 600]) {
    syncTimers.push(window.setTimeout(run, delay));
  }
}

let releaseViewport: (() => void) | null = null;

/**
 * Bind the shell to the visual viewport for the lifetime of the page, and return
 * the release that removes exactly these listeners.
 *
 * Binding twice releases the first binding, so a re-started application cannot
 * stack listeners and fire one keyboard settle per previous page.
 */
export function bindVisualViewport(onResize: () => void, onKeyboard?: (open: boolean) => void): () => void {
  releaseViewport?.();
  const generation = ++viewportGeneration;
  keyboardListener = onKeyboard;
  let height = applyVisualViewport().height;
  let width = window.innerWidth;
  const resized = (): void => {
    if (generation !== viewportGeneration) return;
    const frame = applyVisualViewport();
    const changed = frame.height !== height || window.innerWidth !== width;
    height = frame.height;
    width = window.innerWidth;
    trackKeyboard(frame, keyboardListener);
    if (changed) onResize();
  };
  const focused = (event: Event): void => {
    if (generation !== viewportGeneration) return;
    if (isEditableTarget(event.target)) scheduleVisualViewport(onResize);
  };
  const resync = (): void => {
    if (generation !== viewportGeneration) return;
    scheduleVisualViewport(onResize);
  };
  const visibilityChanged = (): void => {
    if (document.visibilityState === "visible") resync();
  };
  window.visualViewport?.addEventListener("resize", resized);
  window.visualViewport?.addEventListener("scroll", applyVisualViewport);
  window.addEventListener("resize", resized);
  window.addEventListener("pageshow", resync);
  window.addEventListener("orientationchange", resync);
  document.addEventListener("visibilitychange", visibilityChanged);
  document.addEventListener("focusin", focused);
  document.addEventListener("focusout", focused);
  applyVisualViewport();

  const release = (): void => {
    if (generation !== viewportGeneration) return;
    viewportGeneration += 1;
    window.visualViewport?.removeEventListener("resize", resized);
    window.visualViewport?.removeEventListener("scroll", applyVisualViewport);
    window.removeEventListener("resize", resized);
    window.removeEventListener("pageshow", resync);
    window.removeEventListener("orientationchange", resync);
    document.removeEventListener("visibilitychange", visibilityChanged);
    document.removeEventListener("focusin", focused);
    document.removeEventListener("focusout", focused);
    clearRaf();
    clearSyncTimers();
    window.clearTimeout(settleTimer);
    settleTimer = 0;
    keyboardListener = undefined;
    keyboardOpen = false;
    viewportFrame = undefined;
    viewportWidth = 0;
    if (typeof document !== "undefined") delete document.documentElement.dataset.standalone;
    if (releaseViewport === release) releaseViewport = null;
  };
  releaseViewport = release;
  return release;
}

/** Release the viewport binding without holding the disposer (teardown, fixtures). */
export function releaseVisualViewport(): void {
  releaseViewport?.();
}
