import { ProtocolError } from "../../lib/protocol/errors";
import type { DesktopRPC } from "../../lib/protocol/remote-desktop";

function normalReceipt(error: ProtocolError) {
  return error.code === "forbidden" && error.message === "desktop session closed normally";
}

// Only DesktopPing returns this provisional status while termination is being archived.
// An unknown DesktopInput outcome must retain its original meaning.
export function isDesktopEndStatus(error: unknown): boolean {
  return error instanceof ProtocolError && (normalReceipt(error) ||
    (error.code === "unknown_outcome" && error.message === "desktop session end is unconfirmed"));
}

function hostError(error: unknown): ProtocolError | undefined {
  if (error instanceof ProtocolError &&
      (error.code === "kicked" || error.message.startsWith("[reason:") ||
       error.code === "unsupported" || error.code === "conflict" ||
       ((error.code === "forbidden" || error.code === "unknown_outcome") && !isDesktopEndStatus(error)))) return error;
}

/** Both reads address the original desktop_id on its original authenticated epoch.
 * A media track can end before the daemon archives the native helper's reason.
 * DesktopClose acknowledges that cleanup barrier. Read the final reason after it.
 */
export async function confirmMediaEnd(
  rpc: Pick<DesktopRPC, "ping">,
  close: () => Promise<void>,
): Promise<ProtocolError | undefined> {
  try {
    await rpc.ping();
  } catch (error) {
    const cause = hostError(error);
    if (cause) return cause;
  }
  try {
    await close();
  } catch (error) {
    return hostError(error) ?? new ProtocolError("unconfirmed_end");
  }
  try {
    await rpc.ping();
  } catch (error) {
    if (error instanceof ProtocolError && normalReceipt(error)) return;
    const cause = hostError(error);
    if (cause) return cause;
  }
  return new ProtocolError("unconfirmed_end");
}
