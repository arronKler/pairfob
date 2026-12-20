import { afterEach, expect, test } from "bun:test";
import type { LiveSession, SessionEvent } from "../../../lib/protocol/client";
import { attachLiveSession } from "../../computers/catalog-store";
import { subscribeAttachmentP2P } from "./attachments-connection";

function sessionWithEvents() {
  const listeners = new Set<(event: SessionEvent) => void>();
  const session = {
    onEvent(listener: (event: SessionEvent) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as unknown as LiveSession;
  return {
    session,
    count: () => listeners.size,
    emit: () => { for (const listener of [...listeners]) listener({ type: "connected" }); },
  };
}

afterEach(() => {
  attachLiveSession(null);
});

test("subscribeAttachmentP2P rebinds liveSession listener when active computer changes", () => {
  const s1 = sessionWithEvents();
  const s2 = sessionWithEvents();
  attachLiveSession(s1.session);

  let notifications = 0;
  const unsubscribe = subscribeAttachmentP2P(() => { notifications += 1; });
  expect(s1.count()).toBe(1);
  expect(s2.count()).toBe(0);

  s1.emit();
  expect(notifications).toBe(1);

  attachLiveSession(s2.session);
  expect(s1.count()).toBe(0);
  expect(s2.count()).toBe(1);

  const before = notifications;
  s2.emit();
  expect(notifications).toBe(before + 1);

  unsubscribe();
  expect(s2.count()).toBe(0);
});
