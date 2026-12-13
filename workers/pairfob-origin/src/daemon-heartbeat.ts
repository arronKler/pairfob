import { HEARTBEAT_HEADER } from "./constants.ts";
import { isZeroRoute } from "./crypto.ts";
import { HEADER_SIZE, Typ } from "./envelope.ts";
import { decodeMessage } from "./frames.ts";
import { watchUpgradeCancellation } from "./room/upgrade-cancellation.ts";

function zeroRouteFrame(data: unknown, typ: number): boolean {
  if (!(data instanceof ArrayBuffer) || new Uint8Array(data)[1] !== typ) return false;
  const decoded = decodeMessage(data);
  return !!decoded && isZeroRoute(decoded.frame.routeId);
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    if (code === 1005 || code === 1006 || code === 1015) socket.close();
    else socket.close(code, reason);
  } catch {
    // A peer can use a close status the runtime will not let us transmit.
    socket.close();
  }
}

/**
 * Only legacy daemon links need a Worker endpoint. The other end is still
 * the room's hibernating socket. No queues, async conversions or retries:
 * preserve message boundaries, order, and the original encrypted bytes.
 */
function bridgeDaemonHeartbeat(
  daemon: WebSocket, room: WebSocket, onHeartbeat: (bytes: number) => void,
): (code: number, reason: string) => void {
  let registered = false;
  let stopped = false;
  function stop(code: number, reason: string) {
    if (stopped) return;
    stopped = true;
    try {
      closeSocket(daemon, code, reason);
    } finally {
      closeSocket(room, code, reason);
    }
  }
  for (const socket of [daemon, room]) {
    socket.binaryType = "arraybuffer";
    socket.addEventListener("close", event => stop(event.code, event.reason));
    socket.addEventListener("error", () => stop(1011, "relay error"));
  }
  room.addEventListener("message", ({ data }) => {
    if (stopped) return;
    try {
      // Only a successful registration emits HELLO_DAEMON from the room.
      // Refusals emit ERROR. Never inspect the echoed reconnect credential.
      if (!registered && zeroRouteFrame(data, Typ.HELLO_DAEMON)) registered = true;
      daemon.send(data);
    } catch {
      stop(1011, "relay send failed");
    }
  });
  daemon.addEventListener("message", ({ data }) => {
    if (stopped) return;
    try {
      if (registered && room.readyState === WebSocket.OPEN && data instanceof ArrayBuffer &&
          data.byteLength === HEADER_SIZE + 8 && zeroRouteFrame(data, Typ.PING)) {
        const pong = new Uint8Array(data);
        pong[1] = Typ.PONG;
        daemon.send(pong);
        onHeartbeat(data.byteLength);
        return;
      }
      room.send(data);
    } catch {
      stop(1011, "relay send failed");
    }
  });
  daemon.accept();
  room.accept();
  return stop;
}

export function daemonUpgrade(response: Response, signal: AbortSignal, onHeartbeat: (bytes: number) => void): Response {
  if (!response.webSocket || response.headers.get(HEARTBEAT_HEADER) !== "1") return response;
  const headers = new Headers(response.headers);
  headers.delete(HEARTBEAT_HEADER);
  const pair = new WebSocketPair();
  const stop = bridgeDaemonHeartbeat(pair[1], response.webSocket, onHeartbeat);
  watchUpgradeCancellation(signal, pair[0], { close: stop });
  return new Response(null, { status: 101, headers, webSocket: pair[0] });
}
