/**
 * Dashboard page bridge.
 *
 * Owns the two things that must not happen inside a React render, and the reads
 * the route takes from the approved domains:
 *
 * 1. Attention is consumed exactly once per presentation (`openHerdPaint`
 *    remembers the previous statuses), and a completion batch vibrates once, only
 *    while the document is visible. The result is published through a small
 *    store, so a self-subscribed page renders the marks the paint boundary
 *    consumed — React never consumes attention itself.
 * 2. The accordion defaults are reconciled through the typed preferences action,
 *    and only when the reconciled map really differs, so a presentation that
 *    changes nothing publishes nothing.
 *
 * The boundary projects no list: each route projects for its own render from the
 * domains it subscribes to, so a view built here would be work nobody reads.
 *
 * Every write here is a typed domain action (`preferences.setListGroupCollapsed`),
 * so a mounted herd list updates from its own subscription and no manual repaint
 * is requested. Reads come from the domains' live canonical readers and published
 * snapshots; the App commit pipeline (`app/commit.ts`) owns publication, so the
 * presentation never flushes.
 *
 * Presentation (`features/dashboard`) and the pure models never import this file.
 */
import { capabilityEnabled, operationBusy } from "../../features/operations/capabilities-store";
import { computersStore, currentHerdSession, liveSession } from "../../features/computers/catalog-store";
import { computerDisplayName } from "../../lib/computer-catalog";
import { settingsNetworkPath, settingsNetworkPathInUse } from "../../features/settings/model";
import { t } from "../../lib/i18n";
import { connectionStore, networkOnline } from "../../features/connection/connection-store";
import { dashboardStore, liveAgents } from "../../features/dashboard/catalog-store";
import { listGroup, listGroupCollapsed, paneActivated, panePinned, paneTouched, preferencesStore, setListGroupCollapsed, togglePanePin, type PreferencesRecord } from "../../features/settings/preferences-store";
import { acknowledgeAllCompletions, acknowledgePaneCompletion, restoreCompletions } from "../../features/dashboard/catalog-store";
import { openGroupModeSheet } from "../../features/dashboard/components/group-mode-sheet";
import { openCreateSheet, openQuickCreate } from "./create-bridge";
import { loadCreateMemory } from "../../features/operations/create-memory";
import { openHostMenu } from "./host-menu";
import { runtimeStore } from "../../features/connection/runtime-store";
import { openPaneId } from "../../features/session/session-store";
import type { HerdActionPorts } from "../../features/dashboard/actions";
import type { DashboardAgentCard } from "../../lib/dashboard";
import type { HerdPaint, StatusMark } from "../../lib/herd-attention";
import { openHerdPaint } from "../../lib/herd-attention";
import { groupAgents, holdActivation, syncGroupCollapsed, toggleCollapsedForIds, type ActivationHold, type TouchedAt } from "../../lib/ranking";
import { herdListScope, rememberShownListOrder, resetShownListOrder } from "../../features/dashboard/list-order";
import { isDesk } from "../../app/viewport";
import { connectionPhaseOf } from "../../lib/connection-phase";
import { haptic } from "../../shared/ui/dom/feedback";
import { herdLivenessModel, herdStatusModel } from "../../features/dashboard/model/herd-status";
import { buildHerdViewModel, herdAttentionCount, STATUS_JOIN, type HerdHostView, type HerdModelInput, type HerdStatus, type HerdViewModel } from "../../features/dashboard/model/herd-view";
import { morphingPane } from "../../app/transition";
import { openDesktop } from "../../app/desktop-nav";
import { openBoard } from "../board/board-bridge";
import { boardStore, clearBoardReturn } from "../../features/board/layout-store";
import { navigationStore } from "../../app/navigation-store";
import { openListPaneMenu, openListWorkspaceMenu } from "./object-menu";

/** Completion acknowledgement for a batch that just landed, while visible. */
/** The pages the rail's Settings entry leads to. */
const SETTINGS_SCREENS: ReadonlySet<string> = new Set(["settings", "quota", "computers"]);

const COMPLETION_HAPTIC_MS = 14;

const NO_ATTENTION: HerdPaint = Object.freeze({
  stagger: false,
  markOf: (): StatusMark => "",
  isDismissing: () => false,
  completed: Object.freeze([]) as unknown as string[],
});

let attention = NO_ATTENTION;
const attentionListeners = new Set<() => void>();

/**
 * Detach one presentation's marks from the live attention maps. `openHerdPaint`
 * closes over mutable module state, so a retained paint would otherwise start
 * reporting a later presentation's marks without a new snapshot or notify.
 */
function freezeHerdPaint(paint: HerdPaint, agents: readonly DashboardAgentCard[], stagger: boolean): HerdPaint {
  const marks: Record<string, StatusMark> = Object.create(null);
  const dismissing: Record<string, boolean> = Object.create(null);
  for (const agent of agents) {
    marks[agent.paneId] = paint.markOf(agent.paneId);
    dismissing[agent.paneId] = paint.isDismissing(agent.paneId);
  }
  return Object.freeze({
    stagger,
    completed: Object.freeze(paint.completed.slice()) as unknown as string[],
    markOf: (paneId: string): StatusMark => marks[paneId] ?? "",
    isDismissing: (paneId: string) => dismissing[paneId] === true,
  });
}

export function subscribeHerdAttention(listener: () => void): () => void {
  attentionListeners.add(listener);
  return () => {
    attentionListeners.delete(listener);
  };
}

/** The attention the last presentation consumed; stable until the next change. */
export function readHerdAttention(): HerdPaint {
  return attention;
}

/**
 * The list the last presentation showed: whose list it is, its grouping, its
 * rows, how many lists there have been, and the count subscribers were last
 * told.
 */
type Roster = { scope: string; mode: string; ids: ReadonlySet<string>; epoch: number; published: number };
const NO_ROSTER: Roster = { scope: "", mode: "", ids: new Set(), epoch: 0, published: 0 };
let roster = NO_ROSTER;

/** Test seam: forget the consumed attention, and the list it was consumed for, so a suite starts unseen. */
export function resetHerdAttentionSnapshot(): void {
  attention = NO_ATTENTION;
  roster = NO_ROSTER;
}

/**
 * Whose list this is. A disconnect retires the rows and a reconnect brings them
 * back, so the rows alone cannot say whether the list that comes back is the one
 * the reader was looking at: the computer and its Herdr session can. Pane ids
 * repeat across both, so another of either is always another list.
 */
function herdScope(): string {
  return `${computersStore.get().credential?.daemonId ?? ""}\u0000${currentHerdSession() ?? ""}`;
}

/**
 * Whether this presentation shows another list than the last one did, as
 * opposed to that list with a session more or less. Another grouping builds the
 * list again, and so does a list of another computer or Herdr session; so does
 * a list that shares no row with the one before. Only then does the whole list
 * replay its entrance; within one list a row that joins or leaves moves alone
 * (`HerdViewModel.epoch`).
 *
 * A list that is momentarily empty — a disconnect retiring the session before
 * the reconnect brings the same rows back — is not another list: what the
 * reader last saw is kept, so those rows return to a list that is still itself
 * instead of replaying the entrance over unchanged sessions.
 */
function openRoster(agents: readonly DashboardAgentCard[], mode: string, scope: string): boolean {
  const ids = new Set(agents.map((agent) => agent.paneId));
  if (!ids.size) return false;
  const rebuilt = scope !== roster.scope || mode !== roster.mode || ![...ids].some((id) => roster.ids.has(id));
  roster = { scope, mode, ids, epoch: roster.epoch + Number(rebuilt), published: roster.published };
  return rebuilt;
}

function attentionSignature(paint: HerdPaint, agents: readonly DashboardAgentCard[]): string {
  const marks = agents.map((agent) => `${agent.paneId}:${paint.markOf(agent.paneId)}:${paint.isDismissing(agent.paneId)}`);
  return `${paint.stagger}\u0000${paint.completed.join(",")}\u0000${marks.join(",")}`;
}

function sameCollapsed(left: Record<string, boolean>, right: Record<string, boolean>): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

let orderHold: ActivationHold | null = null;

/**
 * The stamps the list is ordered by. On the phone they are the live ones: its
 * list is rebuilt each time the reader comes back to it. Beside the session the
 * list never leaves, so its order is held until it is built again — another
 * computer, another grouping, a first snapshot, or a return to the tab. Only a
 * memo of what was read: deriving it twice from the same records changes nothing.
 */
function listActivation(live: TouchedAt, agents: readonly DashboardAgentCard[], loaded: boolean): TouchedAt {
  if (!loaded || !isDesk() || document.visibilityState !== "visible") {
    orderHold = null;
    return live;
  }
  const scope = herdListScope();
  orderHold = holdActivation(orderHold, scope, live, agents.map((agent) => agent.paneId));
  return orderHold.stamps;
}

/** Forget the held list order (tests, and a list that must be built afresh). */
export function resetHerdListOrder(): void {
  orderHold = null;
  resetShownListOrder();
}

/**
 * What the herd surfaces render from the dashboard domain, as a scalar: which
 * rows, not which record carries them. The domain publishes for the refresh
 * flag and for a snapshot that reported the same list; neither changes a row,
 * and `lastHerdSig` is the list's own signature, written with every write that
 * does.
 */
export { herdAgentsKey } from "../../features/dashboard/catalog-store";

/** The open session: the only thing the herd surfaces read from the session domain. */
export { herdSessionKey } from "../../features/session/session-store";

/**
 * What the herd surfaces render from the preferences domain. The domain owns
 * every device-local choice, and most of them — a terminal's font, its wrap, the
 * key pad, the compose mode — are no part of the list a subscription is for: a
 * reader changing one beside the rail must not build the whole list again.
 */
export function herdPreferencesKey(snapshot: object): string {
  const record = snapshot as Pick<PreferencesRecord, "listGroup" | "listGroupCollapsed" | "paneTouched" | "paneActivated" | "panePinned">;
  const stamps = (map: Record<string, number>) => Object.keys(map).map((paneId) => `${paneId}=${map[paneId]}`).join(",");
  const folds = (map: Record<string, boolean>) => Object.keys(map).map((id) => `${id}=${map[id] ? 1 : 0}`).join(",");
  return `${record.listGroup}\u0000${stamps(record.paneActivated)}\u0000${stamps(record.paneTouched)}`
    + `\u0000${stamps(record.panePinned)}\u0000${folds(record.listGroupCollapsed)}`;
}

/**
 * Everything the herd projection reads, from the domains that own it. Called
 * during render, so it mutates nothing: the presentation boundary below is where
 * attention is consumed and accordion defaults are reconciled.
 */
/**
 * Option B header. The name is the computer; the line is how it is reached when
 * all is well, and the status sentence itself when it is not.
 */
export function readHerdHost(status: HerdStatus): HerdHostView {
  const runtime = runtimeStore.get();
  const pair = computersStore.get().credential;
  const name = computerDisplayName(pair, runtime.herdHost);
  if (status.tone !== "live") {
    // Connected but the state cannot be confirmed, or Herdr is off: the title
    // opens the panel whose first entry retries, so the line says so where the
    // eye already is. While offline or reconnecting the phone is already retrying.
    const connected = liveSession()?.isConnected() === true;
    // "Cannot confirm Herdr" already carries "retrying" in its long form; the
    // header's short form names the action instead of repeating it.
    if (networkOnline() && status.tone === "warn" && connected) return { name, line: t("host.unverifiedLine"), tone: status.tone };
    const retry = networkOnline() && status.tone === "off";
    const line = retry ? `${status.text}${STATUS_JOIN}${t("host.retryShort")}` : status.text;
    return { name, line, tone: status.tone, brief: troubleBrief(status, line, retry) };
  }
  const connection = connectionStore.get();
  const path = settingsNetworkPath({
    sessionTransport: connection.sessionTransport,
    relayRttMs: connection.relayRttMs,
    p2pEnabled: connection.p2pEnabled,
    networkMode: connection.networkMode,
    lastP2PAttempt: connection.lastP2PAttempt,
    lastP2PFailure: connection.lastP2PFailure,
    lastP2PCandidates: connection.lastP2PCandidates,
  });
  // The rail's head: the green dot already says connected, and the path in use
  // comes before the preference it fell back from.
  const brief = settingsNetworkPathInUse(connection).split(STATUS_JOIN);
  return { name, line: `${t("chrome.connected")}${STATUS_JOIN}${path}`, tone: status.tone, brief };
}

/**
 * A status that is not "connected", cut for the rail's head: the two sentences
 * too long for it in any language get their short form, and "connected" steps
 * aside for what follows it (still reading the sessions).
 */
function troubleBrief(status: HerdStatus, line: string, retry: boolean): readonly string[] {
  if (status.tone === "off") return retry ? [t("rail.herdrOff"), t("host.retryShort")] : [t("rail.herdrOff")];
  if (status.tone === "warn" && networkOnline()) return [t("rail.reconnecting")];
  const parts = line.split(STATUS_JOIN);
  return parts.length > 1 && parts[0] === t("chrome.connected") ? parts.slice(1) : parts;
}

/**
 * The verdict on its own — the reachability the list is read under, without
 * grouping or cards. The host panel's title needs this and nothing else, so it
 * is not handed a whole list to read one word from.
 */
function herdStatus(): HerdStatus {
  const runtime = runtimeStore.get();
  const pair = computersStore.get().credential;
  const phase = connectionPhaseOf(liveSession());
  const online = networkOnline();
  return herdStatusModel({
    phase,
    networkOnline: online,
    runtimeKind: runtime.runtimeKind,
    herdHost: runtime.herdHost ? computerDisplayName(pair, runtime.herdHost) : "",
    reading: runtime.identityPending,
  });
}

export function readHerdInput(painted: HerdPaint): HerdModelInput {
  const dashboard = dashboardStore.get();
  const preferences = preferencesStore.get();
  const runtime = runtimeStore.get();
  const phase = connectionPhaseOf(liveSession());
  const connected = phase === "connected";
  const online = networkOnline();
  const status = herdStatus();
  return {
    agents: dashboard.agents,
    listGroup: listGroup(),
    paneTouched: preferences.paneTouched,
    paneActivated: listActivation(preferences.paneActivated, dashboard.agents, dashboard.snapshotLoaded),
    panePinned: preferences.panePinned,
    groupCollapsed: preferences.listGroupCollapsed,
    selectedPaneId: openPaneId(),
    attention: painted,
    listEpoch: roster.epoch,
    liveness: herdLivenessModel({ connected, networkOnline: online, runtimeKind: runtime.runtimeKind }),
    status,
    reading: runtime.identityPending,
    snapshotLoaded: dashboard.snapshotLoaded,
    // Only an empty list shows them; reading the phone's memory then is cheap.
    recentDirs: dashboard.agents.length ? [] : loadCreateMemory().dirs,
    host: readHerdHost(status),
    createTab: capabilityEnabled("create_tab"),
    now: Date.now(),
    connected,
    networkOnline: online,
    runtimeKind: runtime.runtimeKind,
    createConversation: capabilityEnabled("create_conversation"),
    operationBusy: operationBusy(),
    morphingPaneId: morphingPane(),
    viewDesktop: capabilityEnabled("view_desktop"),
    desktopOpen: navigationStore.get().screen === "desktop",
    boardOpen: navigationStore.get().screen === "board",
    settingsOpen: SETTINGS_SCREENS.has(navigationStore.get().screen),
    boardTabId: boardStore.get().boardTabId,
  };
}

/** The few things the badge counts with; see `herdAttentionCount`. */
export type HerdAttentionInput = Parameters<typeof herdAttentionCount>[0];

/**
 * The tab bar's count, read without projecting the list: the rows and the
 * verdict a status is claimed under. No header copy is written and nothing is
 * grouped, because the bar shows how many sessions wait, not what they are.
 */
export function readHerdAttentionInput(): HerdAttentionInput {
  const runtime = runtimeStore.get();
  const connected = liveSession()?.isConnected() === true;
  const online = networkOnline();
  return {
    agents: dashboardStore.get().agents,
    connected,
    networkOnline: online,
    reading: runtime.identityPending,
    runtimeKind: runtime.runtimeKind,
    liveness: herdLivenessModel({ connected, networkOnline: online, runtimeKind: runtime.runtimeKind }),
  };
}

/**
 * The rail's frame while the only computer cannot be reached: that computer
 * and why in its head, nothing listed, nothing to create, no destination
 * current. Rows an earlier session left in the dashboard record are not this
 * page's to show.
 */
export function unreachableHerdView(host: HerdHostView): HerdViewModel {
  return buildHerdViewModel({
    agents: [],
    listGroup: listGroup(),
    paneTouched: {},
    paneActivated: {},
    panePinned: {},
    groupCollapsed: {},
    selectedPaneId: "",
    attention: NO_ATTENTION,
    liveness: "unverifiable",
    status: { tone: host.tone, text: host.line },
    reading: false,
    snapshotLoaded: false,
    recentDirs: [],
    host,
    createTab: false,
    now: Date.now(),
    connected: false,
    networkOnline: networkOnline(),
    runtimeKind: "",
    createConversation: false,
    operationBusy: false,
    morphingPaneId: null,
  });
}

/**
 * Consume attention, acknowledge a visible completion batch and reconcile the
 * accordion defaults. Called once per paint by the imperative boundary — never
 * from inside a React render.
 *
 * It projects nothing: the route renders the list from the domains it
 * subscribes to, so a view built here would be a second projection of the same
 * paint that nobody reads.
 */
export function consumeHerdAttention(): void {
  // Action-time boundary: read the live owner records, not the published
  // snapshots, so a typed action that landed since the last commit is visible
  // here. React projections keep using readHerdInput's stable snapshots.
  const agents = liveAgents();
  const group = listGroup();
  const consumed = openHerdPaint([...agents], group);
  const rebuilt = openRoster(agents, group, herdScope());
  const activation = listActivation(paneActivated(), agents, dashboardStore.get().snapshotLoaded);
  // The list the reader is looking at, for controls that outlive this paint.
  rememberShownListOrder(activation, agents.map((agent) => agent.paneId));
  if (consumed.completed.length && document.visibilityState === "visible") haptic(COMPLETION_HAPTIC_MS);
  if (group !== "flat") {
    const groups = groupAgents([...agents], group, activation, panePinned());
    const collapsed = listGroupCollapsed();
    const synced = syncGroupCollapsed(groups, collapsed);
    if (!sameCollapsed(synced, collapsed)) setListGroupCollapsed(synced);
  }
  const snapshot = freezeHerdPaint(consumed, agents, rebuilt);
  // Publish only when a subscriber would render something different. Comparison
  // uses the captured marks, not the live closures, so idle→working is visible.
  if (attentionSignature(snapshot, agents) !== attentionSignature(attention, agents) || roster.epoch !== roster.published) {
    roster = { ...roster, published: roster.epoch };
    attention = snapshot;
    for (const listener of [...attentionListeners]) listener();
  }
}

/**
 * Collapse or open one group of the list the reader clicked. `groupIds` is that
 * rendered list's order, so a fold never reaches a group the screen does not show
 * and never drops one it does.
 *
 * The typed action publishes and the subscribed route re-renders: no repaint is
 * requested, on the phone page or in the desktop rail.
 */
export function toggleHerdGroup(groupId: string, groupIds: string[]): void {
  setListGroupCollapsed(toggleCollapsedForIds(groupIds, listGroupCollapsed(), groupId));
}

export function herdActionPorts(): HerdActionPorts {
  return {
    // Read when the press lands: a hold that began while idle must still be
    // refused once a mutation is in flight or the session dropped.
    canOpenMenu: () => !operationBusy() && liveSession()?.isConnected() === true,
    forgetBoardReturn: clearBoardReturn,
    toggleGroup: toggleHerdGroup,
    openDesktop,
    openBoard: () => {
      void openBoard();
    },
    openPaneMenu: openListPaneMenu,
    openWorkspaceMenu: openListWorkspaceMenu,
    openHostMenu: () => openHostMenu(readHerdHost(herdStatus())),
    openGroupModeMenu: openGroupModeSheet,
    togglePin: togglePanePin,
    markRead: (paneId) => {
      acknowledgePaneCompletion(paneId);
    },
    markAllRead: () => {
      const done = acknowledgeAllCompletions();
      return done ? { count: done.count, undo: () => restoreCompletions(done.added) } : null;
    },
    openCreate: (workspace) => {
      void openCreateSheet({ workspaceId: workspace?.workspaceId });
    },
    openQuickCreate,
    openCreateInDir: (dir) => {
      void openCreateSheet({ newWorkspace: true, dir });
    },
  };
}
