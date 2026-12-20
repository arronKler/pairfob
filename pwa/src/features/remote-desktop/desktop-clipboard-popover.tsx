import { useState, type FormEvent } from "react";
import { ClipboardCopy, ClipboardPaste, X } from "lucide-react";
import { t } from "../../lib/i18n";
import { ProtocolError } from "../../lib/protocol/errors";
import { Button } from "../../shared/ui/primitives";

type ClipboardPopoverProps = {
  controlActive: boolean;
  onClose: () => void;
  onReadClipboard: () => Promise<string>;
  onWriteClipboard: (text: string) => Promise<void>;
};

type ClipboardStatus = {
  tone: "ok" | "muted" | "warn";
  text: string;
};

function describeClipboardError(error: unknown): string {
  if (error instanceof ProtocolError) {
    if (error.code === "unknown_op" || error.code === "unsupported") return t("desktop.clipUnsupported");
    if (error.code === "too_large") return t("desktop.clipTooLarge");
    if (error.code === "forbidden") return t("desktop.clipForbidden");
  }
  return t("desktop.clipError");
}

export function DesktopClipboardPopover({
  controlActive,
  onClose,
  onReadClipboard,
  onWriteClipboard,
}: ClipboardPopoverProps) {
  const [busy, setBusy] = useState<"read" | "write" | null>(null);
  const [status, setStatus] = useState<ClipboardStatus | null>(null);
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);
  const [pasteFallbackOpen, setPasteFallbackOpen] = useState(false);
  const [pasteDraft, setPasteDraft] = useState("");

  async function handleCopyFromMac() {
    if (!controlActive || busy) return;
    setBusy("read");
    setManualCopyText(null);
    setPasteFallbackOpen(false);
    setStatus({ tone: "muted", text: t("desktop.clipReading") });
    let text: string;
    try {
      text = await onReadClipboard();
    } catch (error) {
      setBusy(null);
      setStatus({ tone: "warn", text: describeClipboardError(error) });
      return;
    }
    if (!text) {
      setBusy(null);
      setStatus({ tone: "muted", text: t("desktop.clipEmptyMac") });
      return;
    }
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(text);
      setStatus({ tone: "ok", text: t("desktop.clipCopiedFromMac") });
    } catch {
      setManualCopyText(text);
      setStatus({ tone: "warn", text: t("desktop.clipCopyManualHint") });
    } finally {
      setBusy(null);
    }
  }

  async function handlePasteToMac() {
    if (!controlActive || busy) return;
    setBusy("write");
    setManualCopyText(null);
    let localText: string;
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
        throw new Error("clipboard_unavailable");
      }
      localText = await navigator.clipboard.readText();
    } catch {
      setBusy(null);
      setPasteFallbackOpen(true);
      setStatus({ tone: "warn", text: t("desktop.clipPasteFallbackHint") });
      return;
    }
    if (!localText) {
      setBusy(null);
      setPasteFallbackOpen(true);
      setStatus({ tone: "muted", text: t("desktop.clipEmptyLocal") });
      return;
    }
    setStatus({ tone: "muted", text: t("desktop.clipSending") });
    try {
      await onWriteClipboard(localText);
      setPasteFallbackOpen(false);
      setPasteDraft("");
      setStatus({ tone: "ok", text: t("desktop.clipSentToMac") });
    } catch (error) {
      setStatus({ tone: "warn", text: describeClipboardError(error) });
    } finally {
      setBusy(null);
    }
  }

  async function handleSubmitFallback(event: FormEvent) {
    event.preventDefault();
    if (!controlActive || busy || !pasteDraft) return;
    setBusy("write");
    setStatus({ tone: "muted", text: t("desktop.clipSending") });
    try {
      await onWriteClipboard(pasteDraft);
      setPasteDraft("");
      setPasteFallbackOpen(false);
      setStatus({ tone: "ok", text: t("desktop.clipSentToMac") });
    } catch (error) {
      setStatus({ tone: "warn", text: describeClipboardError(error) });
    } finally {
      setBusy(null);
    }
  }

  function handleManualCopyTap() {
    if (!manualCopyText || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(manualCopyText).then(() => {
      setManualCopyText(null);
      setStatus({ tone: "ok", text: t("desktop.clipCopiedFromMac") });
    }).catch(() => {});
  }

  return (
    <div className="rd-popover rd-popover-clipboard" role="dialog" aria-label={t("desktop.clipboard")}>
      <div className="rd-pop-head">
        <span>{t("desktop.clipboard")}</span>
        <Button className="rd-pop-close" onClick={onClose} aria-label={t("desktop.close")}>
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
      <div className="rd-pop-hint">{t("desktop.clipboardHint")}</div>

      <div className="rd-clip-actions">
        {controlActive ? (
          <>
            <Button
              className="rd-pop-option rd-clip-btn"
              disabled={busy !== null}
              onClick={() => void handleCopyFromMac()}
            >
              <ClipboardCopy size={15} aria-hidden="true" />
              <span className="rd-pop-opt-title">{t("desktop.clipFromMac")}</span>
            </Button>
            <Button
              className="rd-pop-option rd-clip-btn"
              disabled={busy !== null}
              onClick={() => void handlePasteToMac()}
            >
              <ClipboardPaste size={15} aria-hidden="true" />
              <span className="rd-pop-opt-title">{t("desktop.clipToMac")}</span>
            </Button>
          </>
        ) : (
          <div className="rd-clip-status is-warn" role="status" aria-live="polite">
            {t("desktop.clipForbidden")}
          </div>
        )}
      </div>

      {status && (
        <div className={`rd-clip-status is-${status.tone}`} role="status" aria-live="polite">
          {status.text}
        </div>
      )}

      {manualCopyText !== null && (
        <div className="rd-clip-fallback">
          <textarea
            className="rd-clip-box"
            readOnly
            rows={3}
            aria-label={t("desktop.clipFromMac")}
            value={manualCopyText}
            onFocus={event => event.currentTarget.select()}
          />
          <div className="rd-clip-fallback-actions">
            <Button className="rd-pop-chip" onClick={handleManualCopyTap}>
              {t("desktop.copy")}
            </Button>
          </div>
        </div>
      )}

      {controlActive && pasteFallbackOpen && (
        <form className="rd-clip-fallback" onSubmit={event => void handleSubmitFallback(event)}>
          {/* Never auto-focus under touch: tapping the box opens the keyboard intentionally. */}
          <textarea
            className="rd-clip-box"
            rows={3}
            aria-label={t("desktop.clipToMac")}
            placeholder={t("desktop.clipPastePlaceholder")}
            value={pasteDraft}
            onInput={event => setPasteDraft(event.currentTarget.value)}
            onChange={event => setPasteDraft(event.target.value)}
          />
          <div className="rd-clip-fallback-actions">
            <Button type="submit" className="rd-pop-chip is-selected" disabled={busy !== null || !pasteDraft}>
              {t("desktop.clipSend")}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
