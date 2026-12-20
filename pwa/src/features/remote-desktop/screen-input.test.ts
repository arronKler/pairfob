import { expect, test } from "bun:test";
import type { DesktopEvent } from "../../lib/protocol/remote-desktop";
import { attachScreenInput, screenPoint } from "./screen-input";
import { pictureBox } from "./trackpad-aim";

function touchSurface() {
  const video = Object.assign(new EventTarget(), {
    videoWidth: 100, videoHeight: 100, clientWidth: 100, clientHeight: 100,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    setPointerCapture: () => {},
  });
  const events: DesktopEvent[] = [];
  const input = attachScreenInput(video as unknown as HTMLVideoElement, e => { events.push(e); return true; }, false);
  const touch = (type: string, id: number, x: number) => video.dispatchEvent(Object.assign(new Event(type), {
    pointerId: id, pointerType: "touch", clientX: x, clientY: 50,
  }));
  return { events, touch, input };
}

test("direct touch distinguishes a tap, drag, scroll and cancelled contact", () => {
  const { events, touch, input } = touchSurface();
  try {
    touch("pointerdown", 1, 30);
    expect(events).toEqual([]);
    touch("pointerup", 1, 30);
    expect(events.splice(0).map(e => e.kind)).toEqual(["down", "up"]);
    touch("pointerdown", 1, 30);
    touch("pointermove", 1, 50);
    touch("pointerup", 1, 50);
    expect(events.splice(0).map(e => e.kind)).toEqual(["down", "move", "up"]);
    touch("pointerdown", 1, 30);
    touch("pointerdown", 2, 70);
    touch("pointermove", 1, 20);
    touch("pointermove", 2, 60);
    touch("pointerup", 1, 20);
    touch("pointerup", 2, 60);
    expect(events.splice(0).map(e => e.kind)).toEqual(["scroll", "scroll"]);
    touch("pointerdown", 1, 40);
    touch("pointercancel", 1, 40);
    expect(events).toEqual([]);
  } finally { input.detach(); }
});

test("trackpad feedback follows only accepted touch coordinates across letterboxes and hides on cancellation or a mouse", () => {
  const rect = { width: 400, height: 400, left: -100, top: 70 } as DOMRect;
  const video = Object.assign(new EventTarget(), { videoWidth: 1600, videoHeight: 900,
    getBoundingClientRect: () => rect, setPointerCapture() {}, focus() {} });
  let accept = false;
  const shown: Array<{ x: number; y: number } | null> = [];
  const input = attachScreenInput(video as unknown as HTMLVideoElement, () => accept, true,
    { show: p => shown.push(p), hide: () => shown.push(null) });
  function pointer(type: string, x: number, y: number, pointerType = "touch") {
    video.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, pointerType, clientX: x, clientY: y }));
  }
  try {
    pointer("pointerdown", 90, 240);
    pointer("pointermove", 100, 245);
    expect(shown).toEqual([]);
    expect(input.position()).toEqual({ x: .5, y: .5 });
    accept = true;
    pointer("pointermove", 140, 290);
    expect(shown).toEqual([{ x: .6, y: .7 }]);
    pointer("pointercancel", 140, 290);
    expect(shown.at(-1)).toBeNull();
    pointer("pointerdown", 140, 290);
    pointer("pointerup", 140, 290);
    expect(shown.at(-1)).toEqual({ x: .6, y: .7 });
    pointer("pointermove", 140, 290, "mouse");
    expect(shown.at(-1)).toBeNull();
    for (const [width, height] of [[1600, 900], [900, 1600]]) {
      const box = pictureBox(rect.width, rect.height, width, height)!;
      const host = screenPoint(rect, width, height, rect.left + box.x + .3 * box.width, rect.top + box.y + .8 * box.height);
      expect(host?.x).toBeCloseTo(.3);
      expect(host?.y).toBeCloseTo(.8);
    }
  } finally { input.detach(); }
});

test("hardware keyboard forwards key repeat for non-modifiers, maps numpad/ISO/JIS/F13-F20, filters modifier repeat, preserves soft text, and releases on blur/hidden", () => {
  const video = Object.assign(new EventTarget(), {
    videoWidth: 1920, videoHeight: 1080, clientWidth: 960, clientHeight: 540,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 }),
    setPointerCapture: () => {},
    focus: () => {},
  });
  const events: DesktopEvent[] = [];
  const input = attachScreenInput(video as unknown as HTMLVideoElement, e => { events.push(e); return true; }, false);
  const key = (type: string, init: Record<string, unknown>) => {
    const ev = Object.assign(new Event(type, { cancelable: true }), init);
    video.dispatchEvent(ev);
    return ev;
  };
  try {
    // Non-modifier physical key forwards repeat: true keydowns, drops duplicate repeat: false, and sends one keyup
    key("keydown", { key: "w", code: "KeyW", repeat: false });
    key("keydown", { key: "w", code: "KeyW", repeat: false });
    key("keydown", { key: "w", code: "KeyW", repeat: true });
    key("keydown", { key: "w", code: "KeyW", repeat: true });
    key("keyup", { key: "w", code: "KeyW" });
    expect(events.splice(0)).toEqual([
      { kind: "keydown", code: "KeyW", modifiers: 0, text: "w" },
      { kind: "keydown", code: "KeyW", modifiers: 0, text: "w" },
      { kind: "keydown", code: "KeyW", modifiers: 0, text: "w" },
      { kind: "keyup", code: "KeyW", modifiers: 0 },
    ]);

    // Non-printable hardware key (Backspace) repeats cleanly
    key("keydown", { key: "Backspace", code: "Backspace", repeat: false });
    key("keydown", { key: "Backspace", code: "Backspace", repeat: true });
    key("keyup", { key: "Backspace", code: "Backspace" });
    expect(events.splice(0)).toEqual([
      { kind: "keydown", code: "Backspace", modifiers: 0 },
      { kind: "keydown", code: "Backspace", modifiers: 0 },
      { kind: "keyup", code: "Backspace", modifiers: 0 },
    ]);

    // Modifier key repeat (ShiftLeft / MetaLeft) is suppressed; Command keyup flushes swallowed non-modifier keys
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true, repeat: false });
    key("keydown", { key: "Meta", code: "MetaLeft", metaKey: true, repeat: true });
    key("keydown", { key: "a", code: "KeyA", metaKey: true, repeat: false });
    key("keyup", { key: "Meta", code: "MetaLeft", metaKey: false });
    expect(events.splice(0)).toEqual([
      { kind: "keydown", code: "MetaLeft", modifiers: 8 },
      { kind: "keydown", code: "KeyA", modifiers: 8 },
      { kind: "keyup", code: "MetaLeft", modifiers: 0 },
      { kind: "keyup", code: "KeyA", modifiers: 0 },
    ]);

    // Numpad, ISO IntlBackslash, JIS IntlRo/IntlYen, F13-F20 use keydown/keyup
    for (const code of ["Numpad0", "NumpadEnter", "IntlBackslash", "IntlRo", "IntlYen", "F13", "F20"]) {
      key("keydown", { key: code, code });
      key("keyup", { key: code, code });
    }
    expect(events.splice(0).map(e => `${e.kind}:${"code" in e ? e.code : ""}`)).toEqual([
      "keydown:Numpad0", "keyup:Numpad0",
      "keydown:NumpadEnter", "keyup:NumpadEnter",
      "keydown:IntlBackslash", "keyup:IntlBackslash",
      "keydown:IntlRo", "keyup:IntlRo",
      "keydown:IntlYen", "keyup:IntlYen",
      "keydown:F13", "keyup:F13",
      "keydown:F20", "keyup:F20",
    ]);

    // Soft-keyboard / unmapped key keeps text intact, filters repeat, and ignores composing keys
    key("keydown", { key: "é", code: "", repeat: false });
    key("keydown", { key: "é", code: "", repeat: true });
    key("keydown", { key: "Process", code: "KeyA", isComposing: true });
    expect(events.splice(0)).toEqual([{ kind: "text", text: "é" }]);

    // Modifier ShiftLeft repeat is suppressed; blur releases held keys cleanly
    key("keydown", { key: "Shift", code: "ShiftLeft", shiftKey: true, repeat: false });
    key("keydown", { key: "Shift", code: "ShiftLeft", shiftKey: true, repeat: true });
    video.dispatchEvent(new Event("blur"));
    key("keyup", { key: "Shift", code: "ShiftLeft", shiftKey: false });
    expect(events.splice(0)).toEqual([
      { kind: "keydown", code: "ShiftLeft", modifiers: 1 },
      { kind: "release" },
    ]);
  } finally { input.detach(); }
});

test("direct touch coordinates 2-finger pinch, zoomed pan, and 1x remote scroll without stray clicks", () => {
  const video = Object.assign(new EventTarget(), {
    videoWidth: 400, videoHeight: 400, clientWidth: 400, clientHeight: 400,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    setPointerCapture: () => {},
  });
  const events: DesktopEvent[] = [];
  let currentZoom = 1;
  const pinchLog: Array<[number, number, number]> = [];
  const panLog: Array<[number, number]> = [];
  let pinchEnds = 0;
  let panEnds = 0;

  const input = attachScreenInput(
    video as unknown as HTMLVideoElement,
    e => { events.push(e); return true; },
    false,
    undefined,
    { x: 0.5, y: 0.5 },
    {
      getZoom: () => currentZoom,
      onPinchStart() {},
      onPinchMove(ratio, mdx, mdy) { pinchLog.push([ratio, mdx, mdy]); },
      onPinchEnd() { pinchEnds += 1; },
      onPanStart() {},
      onPanMove(dx, dy) { panLog.push([dx, dy]); },
      onPanEnd() { panEnds += 1; },
    },
  );
  const touch = (type: string, id: number, x: number, y = 200) => video.dispatchEvent(Object.assign(new Event(type), {
    pointerId: id, pointerType: "touch", clientX: x, clientY: y,
  }));

  try {
    // 1) At 1x, 2-finger parallel drag still sends remote scroll events
    touch("pointerdown", 1, 150, 200);
    touch("pointerdown", 2, 210, 200);
    touch("pointermove", 1, 140, 200);
    touch("pointermove", 2, 200, 200);
    touch("pointerup", 1, 140, 200);
    touch("pointerup", 2, 200, 200);
    expect(events.splice(0).map(e => e.kind)).toEqual(["scroll", "scroll"]);
    expect(pinchLog).toEqual([]);
    expect(panLog).toEqual([]);

    // 2) At 1x, 2-finger gradual pinch enters pinch mode with ZERO remote scroll or click
    touch("pointerdown", 3, 150, 200);
    touch("pointerdown", 4, 250, 200);
    touch("pointermove", 3, 146, 200);
    touch("pointermove", 4, 254, 200);
    touch("pointermove", 3, 140, 200);
    touch("pointermove", 4, 260, 200);
    touch("pointerup", 3, 140, 200);
    touch("pointerup", 4, 260, 200);
    expect(events).toEqual([]);
    expect(pinchLog.length).toBeGreaterThanOrEqual(1);
    expect(pinchLog.at(-1)?.[0]).toBeCloseTo(1.2, 2);
    expect(pinchEnds).toBe(1);

    // 3) While zoomed (2x), 2-finger parallel drag pans viewport with ZERO remote scroll
    currentZoom = 2;
    touch("pointerdown", 5, 150, 200);
    touch("pointerdown", 6, 250, 200);
    touch("pointermove", 5, 170, 210);
    touch("pointermove", 6, 270, 210);
    touch("pointerup", 5, 170, 210);
    touch("pointerup", 6, 270, 210);
    expect(events).toEqual([]);
    expect(panLog).toEqual([[10, 5], [10, 5]]);
    expect(panEnds).toBe(1);
  } finally { input.detach(); }
});
