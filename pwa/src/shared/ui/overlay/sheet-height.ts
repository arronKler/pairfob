import { useLayoutEffect, type RefObject } from "react";
import { MOTION_MS, MOTION_SPRING, motionMs } from "../dom/motion";

/** The sheet card's last laid-out height, kept current while any view of it is shown. */
const heights = new WeakMap<Element, number>();
const watchers = new WeakMap<Element, { observer: ResizeObserver; count: number }>();

function watch(card: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  let entry = watchers.get(card);
  if (!entry) {
    const observer = new ResizeObserver(() => heights.set(card, card.getBoundingClientRect().height));
    observer.observe(card);
    entry = { observer, count: 0 };
    watchers.set(card, entry);
  }
  entry.count += 1;
  return () => {
    const current = watchers.get(card);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      current.observer.disconnect();
      watchers.delete(card);
    }
  };
}

/**
 * A sheet whose content is replaced whole (a page pushed or popped, a form
 * swapping in its full list) eases from the height it had to the one it has,
 * instead of jumping. Call it from the component that is mounted anew with
 * each view, with a ref inside the sheet. Only the card animates; it sits in
 * the top layer, so nothing behind it is laid out again.
 *
 * The first view of a sheet has no height to come from and is just there.
 */
export function useSheetHeight(inside: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const card = inside.current?.closest<HTMLElement>("dialog > form");
    if (!card) return;
    const before = heights.get(card);
    const after = card.getBoundingClientRect().height;
    heights.set(card, after);
    const unwatch = watch(card);
    const duration = motionMs(MOTION_MS.panel);
    if (before !== undefined && Math.abs(before - after) >= 2 && duration && typeof card.animate === "function") {
      const animation = card.animate([{ height: `${before}px` }, { height: `${after}px` }], { duration, easing: MOTION_SPRING });
      void animation.finished?.catch(() => undefined);
    }
    return unwatch;
  }, [inside]);
}
