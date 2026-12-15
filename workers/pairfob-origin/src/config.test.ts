import { describe, expect, test } from "bun:test";
import { handleFetch } from "./worker.ts";
import { testEnv } from "./testutil/make-room.ts";

describe("GET /api/config", () => {
  test("omits ice_servers when ICE_SERVERS is unset, blank, or empty", async () => {
    for (const value of [undefined, "", "   ", "[]"]) {
      const env = { ...testEnv(), BUILD: "b1", P2P_OPEN: "1", ICE_SERVERS: value };
      const res = await handleFetch(new Request("https://pairfob.com/api/config"), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const json = await res.json() as Record<string, unknown>;
      expect(json).toEqual({ protocol: 2, build: "b1", p2p: true });
      expect("ice_servers" in json).toBe(false);
    }
  });

  test("includes validated ice_servers when ICE_SERVERS is a valid array", async () => {
    const servers = [
      { urls: "stun:stun.example.com:3478" },
      { urls: ["turn:turn.example.com:3478", "turns:turn.example.com:5349"], username: "u", credential: "p" },
    ];
    const env = {
      ...testEnv(),
      BUILD: "b2",
      P2P_OPEN: "1",
      APP_ORIGINS: "https://localhost",
      ICE_SERVERS: JSON.stringify(servers),
    };
    const res = await handleFetch(new Request("https://pairfob.com/api/config", {
      headers: { Origin: "https://localhost" },
    }), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://localhost");
    expect(await res.json()).toEqual({
      protocol: 2,
      build: "b2",
      p2p: true,
      ice_servers: servers,
    });
  });

  test("strips unexpected fields from valid ICE_SERVERS entries", async () => {
    const env = {
      ...testEnv(),
      BUILD: "b3",
      ICE_SERVERS: JSON.stringify([{ urls: "stun:stun.example.com:3478", extra: "drop" }]),
    };
    const res = await handleFetch(new Request("https://pairfob.com/api/config"), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      protocol: 2,
      build: "b3",
      p2p: false,
      ice_servers: [{ urls: "stun:stun.example.com:3478" }],
    });
  });

  test("omits ice_servers when ICE_SERVERS is malformed or invalid", async () => {
    for (const bad of [
      "{not-json",
      "123",
      "[{}]",
      JSON.stringify([{ urls: "" }]),
      JSON.stringify([{ urls: ["stun:ok:3478", ""] }]),
      JSON.stringify([{ urls: "stun:ok:3478", username: 42 }]),
      JSON.stringify([{ urls: "stun:ok:3478", credential: false }]),
    ]) {
      const env = { ...testEnv(), BUILD: "b4", P2P_OPEN: "1", ICE_SERVERS: bad };
      const res = await handleFetch(new Request("https://pairfob.com/api/config"), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ protocol: 2, build: "b4", p2p: true });
    }
  });
});
