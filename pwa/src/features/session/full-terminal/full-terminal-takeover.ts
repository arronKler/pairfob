import { t } from "../../../lib/i18n";
import { askConfirm } from "../../../shared/ui/overlay/basic-dialogs";

/** Non-blocking takeover confirmation so heartbeats keep running while the prompt is open. */
export function confirmTerminalTakeover(): Promise<boolean> {
  return askConfirm({
    title: t("confirm.takeoverTitle"),
    message: t("ft.takeoverAsk"),
    confirmLabel: t("confirm.takeoverLabel"),
    tone: "primary",
  });
}
