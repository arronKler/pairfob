import { expect, test } from "bun:test";
import { SessionDesktopBinding } from "./session-desktop.ts";
import type { SessionTransport } from "./session-transport.ts";

function fakeTransport(kind: "p2p" | "relay" = "p2p") {
  const sent: Array<{ op: string; params: object }> = [];
  const transport = {
    kind,
    rpc: async (op: string, params: object) => {
      sent.push({ op, params });
      if (op === "DesktopOpen") return { sdp: "answer", display: "Main", control: true, audio: false };
      if (op === "DesktopClipboardRead") return { text: "hello" };
      return {};
    },
  } as unknown as SessionTransport;
  return { transport, sent };
}

test("SessionDesktopBinding allows release and DesktopClose during checking while blocking other desktop RPCs", async () => {
  const binding = new SessionDesktopBinding();
  const { transport, sent } = fakeTransport("p2p");
  let live: SessionTransport | null = transport;
  let checking = false;
  let switching = false;

  const desktop = binding.bind({
    transport: () => live,
    checking: () => checking,
    switching: () => switching,
  });

  await desktop.open("offer", true, false, "balanced");

  // Simulate backgrounding (`visibilitychange` -> `checking = true`).
  checking = true;

  await desktop.input({ kind: "release" });
  await expect(desktop.input({ kind: "move", x: 10, y: 20 })).rejects.toMatchObject({ code: "disconnected" });
  await expect(desktop.ping()).rejects.toMatchObject({ code: "disconnected" });
  await expect(desktop.clipboardRead?.()).rejects.toMatchObject({ code: "disconnected" });
  await desktop.close();

  expect(sent.map((entry) => entry.op)).toEqual(["DesktopOpen", "DesktopInput", "DesktopClose"]);
  expect((sent[1].params as { event: { kind: string } }).event.kind).toBe("release");

  // New binds still fail while checking or switching.
  expect(() => binding.bind({ transport: () => live, checking: () => true, switching: () => false }))
    .toThrow(/p2p_required|P2P/);
  checking = false;
  switching = true;
  expect(() => binding.bind({ transport: () => live, checking: () => false, switching: () => true }))
    .toThrow(/p2p_required|P2P/);

  // Switching or losing transport blocks even cleanup.
  switching = false;
  const desktop2 = binding.bind({ transport: () => live, checking: () => false, switching: () => switching });
  await desktop2.open("offer", true, false, "balanced");
  live = null;
  await expect(desktop2.input({ kind: "release" })).rejects.toMatchObject({ code: "disconnected" });
  await expect(desktop2.close()).rejects.toMatchObject({ code: "disconnected" });
});
