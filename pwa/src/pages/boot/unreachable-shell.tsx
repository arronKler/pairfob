import { RecoveryConsole } from "../../features/remote-desktop/recovery-console";
import { MoreHorizontal, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { computerTitle } from "../../lib/computer-catalog";
import { t } from "../../lib/i18n";
import { formatDeviceAge } from "../../lib/ui-model";
import type { PairResult } from "../../lib/protocol/client";
import { beginAddComputer, forgetComputer, resumeComputer } from "../../features/computers/actions";
import { computers, credential } from "../../features/computers/catalog-store";
import { useComputers, useCredential } from "../../features/computers/hooks";
import { unreachableHop } from "../../features/connection/connection-path";
import { connectFailure, setRetryingUnreachable } from "../../features/connection/connection-store";
import { useConnectFailure } from "../../features/connection/hooks";
import { usePointerFine } from "../../app/input-mode";
import { MenuChoice, showActionSheet } from "../../shared/ui/overlay";
import { Button, StatusDot, Swap } from "../../shared/ui/primitives";
import { CommandLine } from "../../features/dashboard/components/herd-empty";
import { relayHost } from "../../lib/runtime-config";
import { ConnectionPathCard } from "./connection-path-card";

/** Automatic retries while the page is up; each is a read-only reconnect. */
export const AUTO_RETRY_S = 15;

/** The single paired computer; the page only exists when there is exactly one. */
function target() {
  return credential() ?? computers()[0] ?? null;
}

/** Retry from this page: it stays up (spinning) while the attempt runs. */
export function retryUnreachable(): void {
  const pair = target();
  if (!pair) return;
  setRetryingUnreachable(true);
  void resumeComputer(pair);
}

function hostView(pair: PairResult | null, failure: string): { name: string; line: string; relay: boolean } {
  const relay = (unreachableHop(failure) ?? "computer") === "relay";
  return {
    name: pair ? computerTitle(pair) : t("boot.computer"),
    line: relay ? t("unreach.lineRelay", { relay: relayHost() }) : t("unreach.lineComputer", { when: formatDeviceAge(pair?.lastSeen) }),
    relay,
  };
}

/** The computer this page is about and what broke on the way to it, in the header's words. */
export function unreachableHost(): { name: string; line: string; relay: boolean } {
  return hostView(target(), connectFailure());
}

/** The same reading, followed: the page repaints when the computer or the failure moves. */
function useUnreachableHost(): { name: string; line: string; relay: boolean } {
  const current = useCredential();
  const saved = useComputers().computers;
  const failure = useConnectFailure();
  return hostView(current ?? saved[0] ?? null, failure);
}

/** The computer panel behind the title: retry, add another computer, forget this one. */
export function openUnreachableSheet(): void {
  const pair = target();
  const { name, line } = unreachableHost();
  showActionSheet(t("host.sheetTitle"), (modal) => (
    <>
      <MenuChoice modal={modal} icon={<RefreshCw size={18} aria-hidden="true" />} title={t("host.retry")} action={retryUnreachable} />
      <MenuChoice modal={modal} icon={<Plus size={18} aria-hidden="true" />} title={t("host.add")} action={beginAddComputer} />
      {pair ? (
        <MenuChoice modal={modal} danger icon={<Trash2 size={18} aria-hidden="true" />} title={t("unreach.forget")}
          action={() => void forgetComputer(pair.daemonId)} />
      ) : null}
    </>
  ), { subtitle: `${name} · ${line}`, popover: "menu" });
}

/**
 * The explanation itself, the same at every width: the route with the broken
 * hop, only the steps that help on that side, and a retry that also runs by
 * itself. The frame around it decides where the retry sits.
 */
export function UnreachableBody({ retrying }: { retrying: boolean }) {
  const { name, relay } = unreachableHost();
  const finePointer = usePointerFine();
  const [left, setLeft] = useState(AUTO_RETRY_S);
  // Count down while idle; the retry itself runs from an effect, never from a
  // state updater (which React may call twice).
  useEffect(() => {
    if (retrying) return;
    setLeft(AUTO_RETRY_S);
    const timer = window.setInterval(() => setLeft((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearInterval(timer);
  }, [retrying]);
  useEffect(() => {
    if (!retrying && left === 0) retryUnreachable();
  }, [left, retrying]);
  const node = (state: "ok" | "fail" | "idle", note: string) => ({ state, note });
  const failNote = retrying ? t("path.retrying") : relay ? t("path.unreachable") : t("path.offline");
  const steps = relay
    ? [
        // A computer has no cellular data to switch to; it has a cable or a phone to tether.
        { title: t("unreach.network"), detail: t(finePointer ? "unreach.networkDetailDesk" : "unreach.networkDetail") },
        { title: t("unreach.vpn"), detail: t("unreach.vpnDetail") },
      ]
    : [
        { title: t("unreach.wake"), detail: t("unreach.wakeDetail") },
        { title: t("unreach.status"), command: "pairfob service status" },
        { title: t("unreach.restart"), command: "pairfob service restart" },
      ];
  return (
    <>
      <ConnectionPathCard host={name}
        phone={node("ok", relay ? t("path.phoneOnline") : t("path.phoneOk"))}
        link1={relay ? "fail" : "ok"}
        relay={relay ? node("fail", failNote) : node("ok", t("path.relayOk"))}
        link2={relay ? "idle" : "fail"}
        computer={relay ? node("idle", t("path.unknown")) : node("fail", failNote)}>
        <p className="conn-path-note">{t(relay ? "unreach.noteRelay" : "unreach.noteComputer", { host: name, relay: relayHost() })}</p>
      </ConnectionPathCard>
      <section className="conn-steps" aria-labelledby="conn-steps-title">
        <h2 id="conn-steps-title" className="herd-empty-recent-label">{relay ? t("unreach.onPhone") : t("unreach.onComputer", { host: name })}</h2>
        <ol className="herd-group-body conn-step-list">
          {steps.map((step, index) => (
            <li key={step.title} className="conn-step">
              <span className="conn-step-n" aria-hidden="true">{index + 1}</span>
              <div className="conn-step-body">
                <b>{step.title}</b>
                {"command" in step && step.command ? <CommandLine command={step.command} /> : <small>{step.detail}</small>}
              </div>
            </li>
          ))}
        </ol>
        {relay ? <p className="herd-empty-note">{t("unreach.relayNote", { host: name, relay: relayHost() })}</p> : null}
      </section>
      <RecoveryConsole />
      <div className="conn-retry-dock">
        <Button className="btn btn-primary conn-retry" disabled={retrying} onClick={retryUnreachable}>
          {/* One box for the mark and one cell for both labels (the other one is
              `data-reserve`, drawn unseen), so starting a retry resizes nothing. */}
          <span className="conn-retry-mark" aria-hidden="true">
            {retrying ? <span className="spinner conn-retry-spin" /> : <RefreshCw size={18} />}
          </span>
          <span className="conn-retry-label" data-reserve={retrying ? t("unreach.retryNow") : t("unreach.retrying")}>
            <Swap on={retrying ? "retrying" : "idle"}>{retrying ? t("unreach.retrying") : t("unreach.retryNow")}</Swap>
          </span>
        </Button>
        {/* A retry has no countdown, and another computer cannot be added while
            one runs (`beginAddComputer`). The way out keeps its place, held, so
            the line under the button is never an empty one and nothing above
            it moves. */}
        <small className="conn-retry-note">
          <span aria-live="polite">{retrying ? null : t("unreach.autoRetry", { n: String(left) })}</span>
          {retrying ? null : " · "}
          <Button className="text-link conn-retry-add" disabled={retrying} onClick={beginAddComputer}>{t("unreach.add")}</Button>
        </small>
      </div>
    </>
  );
}

/**
 * The only paired computer could not be reached, on the phone: the list's own
 * frame — its header, then the explanation — with the retry at thumb height
 * above the tab bar. The desk keeps the list beside it instead
 * (`unreachable-desk.tsx`).
 */
export function UnreachableShell({ retrying = false }: { retrying?: boolean }) {
  const { name, line } = useUnreachableHost();
  return (
    <div className="page herd-page unreachable-shell">
      <h1 className="sr-only">{t("tabs.sessions")}</h1>
      <header className="herd-head">
        <div className="herd-head-row">
          <Button className="host-title is-off" aria-haspopup="dialog" aria-label={t("host.aria", { host: name, status: line })}
            onClick={openUnreachableSheet}>
            <StatusDot tone="off" />
            <span className="host-title-text">
              <span className="host-title-name"><span className="host-title-label">{name}</span><MoreHorizontal size={16} aria-hidden="true" /></span>
              <span className="host-title-line">{line}</span>
            </span>
          </Button>
        </div>
      </header>
      <UnreachableBody retrying={retrying} />
    </div>
  );
}
