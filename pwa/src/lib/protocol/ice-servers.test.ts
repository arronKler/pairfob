import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_DIRECT_ICE_SERVERS,
  directIceServers,
  parseOriginIceServers,
  setOriginIceServers,
} from "./ice-servers.ts";

afterEach(() => {
  setOriginIceServers(undefined);
});

describe("browser direct ICE servers", () => {
  test("returns default Cloudflare and Google STUN servers when origin supplies none", () => {
    expect(directIceServers()).toEqual([
      { urls: "stun:stun.cloudflare.com:3478" },
      { urls: "stun:stun.l.google.com:19302" },
    ]);
    expect(directIceServers()).toEqual([...DEFAULT_DIRECT_ICE_SERVERS]);
  });

  test("returns defensive copies so callers cannot mutate shared config", () => {
    const first = directIceServers();
    first[0]!.urls = "stun:evil.example:3478";
    first.push({ urls: "turn:evil.example:3478" });
    expect(directIceServers()).toEqual([...DEFAULT_DIRECT_ICE_SERVERS]);
  });

  test("adopts origin ICE servers and resets to defaults on undefined or empty", () => {
    const custom: RTCIceServer[] = [
      { urls: ["turn:turn.example.com:3478", "turns:turn.example.com:5349"], username: "u", credential: "p" },
    ];
    setOriginIceServers(custom);
    const adopted = directIceServers();
    expect(adopted).toEqual(custom);
    (adopted[0]!.urls as string[]).push("stun:tampered");
    expect(directIceServers()).toEqual(custom);

    setOriginIceServers([]);
    expect(directIceServers()).toEqual([...DEFAULT_DIRECT_ICE_SERVERS]);

    setOriginIceServers(custom);
    setOriginIceServers(undefined);
    expect(directIceServers()).toEqual([...DEFAULT_DIRECT_ICE_SERVERS]);
  });

  test("parseOriginIceServers validates RTCIceServer shape", () => {
    expect(parseOriginIceServers([])).toEqual([]);
    expect(parseOriginIceServers([{ urls: "stun:a.example:3478" }])).toEqual([{ urls: "stun:a.example:3478" }]);
    expect(parseOriginIceServers([{ urls: ["turn:b.example:3478"], username: "u", credential: "c" }])).toEqual([
      { urls: ["turn:b.example:3478"], username: "u", credential: "c" },
    ]);
    expect(parseOriginIceServers("bad")).toBeUndefined();
    expect(parseOriginIceServers([{}])).toBeUndefined();
    expect(parseOriginIceServers([{ urls: "" }])).toBeUndefined();
    expect(parseOriginIceServers([{ urls: ["stun:ok:3478", ""] }])).toBeUndefined();
    expect(parseOriginIceServers([{ urls: "stun:ok:3478", username: 1 }])).toBeUndefined();
  });
});
