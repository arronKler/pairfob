import { ProtocolError } from "./errors.ts";
import { bindDesktop, type DesktopRPC } from "./remote-desktop.ts";
import { isRecord } from "./session-message.ts";
import type { SessionTransport } from "./session-transport.ts";

type DesktopTransport = {
  kind: string;
  rpc(op: string, params: object, timeout: number): Promise<unknown>;
};

export type DesktopBindingState = {
  transport(): SessionTransport | null;
  checking(): boolean;
  switching(): boolean;
};

function isDesktopCleanup(op: string, params: object): boolean {
  if (op === "DesktopClose") return true;
  if (op !== "DesktopInput") return false;
  const record = params as Record<string, unknown>;
  return isRecord(record.event) && record.event.kind === "release";
}

/**
 * Binds remote-desktop RPCs to the live direct transport while allowing
 * background cleanup (`DesktopClose` and `{ kind: "release" }` `DesktopInput`)
 * to transmit even while the session is in `checking` during `visibilitychange`.
 */
export class SessionDesktopBinding {
  private readonly adapters = new WeakMap<SessionTransport, DesktopTransport>();

  bind(state: DesktopBindingState): DesktopRPC {
    if (state.checking() || state.switching()) return bindDesktop(() => null);
    return bindDesktop(() => {
      if (state.switching()) return null;
      const transport = state.transport();
      return transport ? this.adapterFor(transport, state) : null;
    });
  }

  private adapterFor(underlying: SessionTransport, state: DesktopBindingState): DesktopTransport {
    const existing = this.adapters.get(underlying);
    if (existing) return existing;
    const adapter: DesktopTransport = {
      kind: underlying.kind,
      rpc: (op, params, timeout) => {
        if (state.switching() || state.transport() !== underlying) {
          return Promise.reject(new ProtocolError("disconnected"));
        }
        if (state.checking() && !isDesktopCleanup(op, params)) {
          return Promise.reject(new ProtocolError("disconnected"));
        }
        return underlying.rpc(op, params, timeout);
      },
    };
    this.adapters.set(underlying, adapter);
    return adapter;
  }
}
