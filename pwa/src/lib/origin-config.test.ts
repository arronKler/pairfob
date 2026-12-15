import { describe, expect, test } from "bun:test";
import { ProtocolError } from "./protocol/client.ts";
import { clientWsURL, loadOriginConfig, originConfigErrorIsRecoverable, parseOriginConfig, probeOrigin } from "./origin-config.ts";

describe("origin config", () => {
  test("parses protocol 2 only", () => {
    expect(parseOriginConfig({ protocol: 2, build: "abc", p2p: true })).toEqual({ protocol: 2, build: "abc", p2p: true });
    expect(parseOriginConfig({ protocol: 2, build: "old" })).toEqual({ protocol: 2, build: "old", p2p: false });
    expect(parseOriginConfig({
      protocol: 2,
      build: "self",
      p2p: true,
      ice_servers: [{ urls: "turn:turn.example.com:3478", username: "u", credential: "p" }],
    })).toEqual({
      protocol: 2,
      build: "self",
      p2p: true,
      iceServers: [{ urls: "turn:turn.example.com:3478", username: "u", credential: "p" }],
    });
    expect(parseOriginConfig({ protocol: 2, build: "empty", ice_servers: [] })).toEqual({ protocol: 2, build: "empty", p2p: false });
    expect(() => parseOriginConfig({ protocol: 2, build: "bad-ice", ice_servers: "nope" })).toThrow(ProtocolError);
    expect(() => parseOriginConfig({ protocol: 2, build: "bad-ice", ice_servers: [{}] })).toThrow(ProtocolError);
    expect(() => parseOriginConfig({ protocol: 2, build: "bad", p2p: 1 })).toThrow(ProtocolError);
    expect(() => parseOriginConfig({ protocol: 1, build: "dev" })).toThrow(ProtocolError);
    expect(() => parseOriginConfig({ protocol: 3, build: "x" })).toThrow(ProtocolError);
    expect(() => parseOriginConfig({ protocol: 2 })).toThrow(ProtocolError);
  });

  test("GET /api/config uses no-store and stores protocol", async () => {
    const calls: string[] = [];
    const config = await loadOriginConfig(async (input, init) => {
      calls.push(`${init?.cache}:${String(input)}`);
      return new Response(JSON.stringify({ protocol: 2, build: "s11", p2p: false }), { status: 200 });
    }, "http://localhost");
    expect(config).toEqual({ protocol: 2, build: "s11", p2p: false });
    expect(calls).toEqual(["no-store:http://localhost/api/config"]);
  });

  test("network failures become bad_relay instead of a generic TypeError", async () => {
    try {
      await loadOriginConfig(async () => {
        throw new TypeError("Failed to fetch");
      });
      throw new Error("expected loadOriginConfig to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code).toBe("bad_relay");
    }
  });

  test("an unavailable origin status is a recoverable bad_relay, not invalid config", async () => {
    try {
      await loadOriginConfig(async () => new Response("", { status: 503 }));
      throw new Error("expected loadOriginConfig to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code).toBe("bad_relay");
      expect(originConfigErrorIsRecoverable(error)).toBeTrue();
    }
  });

  test("a malformed body is invalid config and is not recoverable", async () => {
    try {
      await loadOriginConfig(async () => new Response("not json", { status: 200 }));
      throw new Error("expected loadOriginConfig to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code).toBe("bad_message");
      expect(originConfigErrorIsRecoverable(error)).toBeFalse();
    }
  });

  test("only transport failures and timeouts earn retry eligibility", () => {
    expect(originConfigErrorIsRecoverable(new ProtocolError("bad_relay", "relay"))).toBeTrue();
    expect(originConfigErrorIsRecoverable(new ProtocolError("timeout", "timed out"))).toBeTrue();
    expect(originConfigErrorIsRecoverable(new ProtocolError("bad_message", "shape"))).toBeFalse();
    expect(originConfigErrorIsRecoverable(new ProtocolError("bad_message", "version"))).toBeFalse();
    expect(originConfigErrorIsRecoverable(new TypeError("Failed to fetch"))).toBeFalse();
    expect(originConfigErrorIsRecoverable(null)).toBeFalse();
    expect(originConfigErrorIsRecoverable(undefined)).toBeFalse();
  });

  test("ws URL is /v2/ws with role, daemon_id, and ticket", () => {
    const relay = "https://pairfob.com";
    expect(clientWsURL(2, relay)).toBe("wss://pairfob.com/v2/ws?role=client");
    expect(clientWsURL(2, relay, { daemonId: "d_0123456789abcdefabcd" })).toBe(
      "wss://pairfob.com/v2/ws?role=client&daemon_id=d_0123456789abcdefabcd",
    );
    expect(
      clientWsURL(2, relay, { daemonId: "d_0123456789abcdefabcd", pairTicket: "aa".repeat(16) }),
    ).toBe(`wss://pairfob.com/v2/ws?role=client&daemon_id=d_0123456789abcdefabcd&pair_ticket=${"aa".repeat(16)}`);
    expect(() => clientWsURL(1, relay)).toThrow(ProtocolError);
    expect(clientWsURL(2, relay)).not.toContain("/v1/ws");
    expect(clientWsURL(2, relay, { daemonId: "d_0123456789abcdefabcd" })).not.toContain("pair_loc");
    expect(clientWsURL(2, "http://127.0.0.1:18786")).toBe("ws://127.0.0.1:18786/v2/ws?role=client");
  });
});

test("the origin probe answers reachability from a real read, never throwing", async () => {
  expect(await probeOrigin(async () => Response.json({ protocol: 2, build: "x" }))).toBe(true);
  expect(await probeOrigin(async () => new Response("", { status: 503 }))).toBe(false);
  expect(await probeOrigin(async () => { throw new TypeError("Failed to fetch"); })).toBe(false);
});
