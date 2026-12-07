import React from 'react';
import { ChatView } from '@/components/views/ChatView';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { abortCurrentOperation } from '@/sync/session-actions';
import { useAllLiveSessions, useAllSessionStatuses, useDirectorySync, useSessionMessages, useSessionMessageRecords } from '@/sync/sync-context';
import { useGlobalSessionStatusStore } from '@/sync/global-session-status';
import { useSessionWorkflowRuns } from '@/lib/workflows/store';
import { useContextWindowLimits } from '@/hooks/useContextWindowLimits';
import { computeContextUsage } from '@/components/chat/work-status/contextUsage';
import { useSessionsWithListedChildren, useSubagentCostRollup } from '@/components/chat/work-status/useSubagentCostRollup';
import { formatCost } from '@/components/chat/work-status/subagentCost';
import { useGitStore } from '@/stores/useGitStore';
import type { State } from '@/sync/types';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { useUIStore } from '@/stores/useUIStore';
import { useWaitingBlink } from '@/hooks/useDurationTicker';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { SessionActivityDuration } from '@/components/session/SessionActivityDuration';
import { getProviderModelDisplayName } from '@/lib/modelDisplay';
import { useConfigStore } from '@/stores/useConfigStore';
import type { Session as SessionInfo } from '@/lib/opencode/model';
import { TiledSessionsView } from '@/components/chat/swarm/TiledSessionsView';
import { resolveTiledLayout, shouldCollapseSwarmToSingle } from '@/components/chat/swarm/tiledLayout';
import { collectWorkflowAgentIds, computeSwarmSessions } from '@/components/chat/swarm/swarmSessionIds';
import { buildExecutionTree, extractSessionPlanItems, type PlanStatus } from '@/components/chat/swarm/swarmPlanProgress';

export const SWARM_PLAN_PIN_ID = '__plan__';

const PlanDot: React.FC<{ status: PlanStatus }> = ({ status }) => {
  const blink = useWaitingBlink(status === 'current');
  if (status === 'done') return <span className="w-3 shrink-0 text-center text-emerald-500">✓</span>;
  const cls = status === 'current' ? `bg-primary ${blink ?? ''}` : status === 'blocked' ? 'bg-amber-500' : 'border border-muted-foreground/60';
  return <span className="flex w-3 shrink-0 justify-center"><span className={`size-1.5 rounded-full ${cls}`} /></span>;
};

type SwarmRow = {
  child: SessionInfo;
  blocked: boolean;
  asked: boolean;
  busy: boolean;
  finished: boolean;
  failed: boolean;
  rank: number;
};

/**
 * Status light for one subagent row. A busy row blinks on the shared waiting
 * clock (`useWaitingBlink`) instead of an infinite CSS pulse: the
 * animation contract keeps every unbounded wait on one clock so an idle app
 * stops drawing frames (see `lib/infiniteAnimations.test.ts`). The component
 * exists because the stats card renders these dots from inside a `.map`, where
 * a hook cannot be called.
 */
const SwarmStatusDot: React.FC<{ row: SwarmRow; size: 'sm' | 'md' }> = ({ row, size }) => {
  const blink = useWaitingBlink(row.busy && !row.blocked && !row.asked);
  return (
    <span
      className={`${size === 'sm' ? 'size-1.5' : 'size-2'} shrink-0 rounded-full ${
        row.blocked || row.asked ? 'bg-amber-500' : row.busy ? `bg-emerald-500 ${blink ?? ''}` : row.failed ? 'bg-red-500' : 'bg-muted-foreground/50'
      }`}
    />
  );
};

interface StatsCardProps {
  slotNumber: number;
  sessionId: string | null;
  directory: string | null;
  rows: SwarmRow[];
  full: boolean;
  onPin: (id: string) => void;
  onSelectSession: (id: string) => void;
  isPinnedPlan?: boolean;
  pinnedId?: string | null;
  onSetPinned?: (id: string | null) => void;
}

const SlotSwitcher: React.FC<{ rows: SwarmRow[]; pinnedId: string | null; onPin: (id: string | null) => void }> = ({ rows, pinnedId, onPin }) => (
  <select
    className="h-6 max-w-32 rounded border border-border/50 bg-background px-1 text-[11px] text-muted-foreground"
    value={pinnedId ?? ''}
    onChange={(event) => onPin(event.target.value || null)}
    title="Choose what this slot shows"
  >
    <option value="">Auto (Active first)</option>
    <option value={SWARM_PLAN_PIN_ID}>Plan & Progress</option>
    {rows.map((candidate) => (
      <option key={candidate.child.id} value={candidate.child.id}>
        {candidate.child.title?.trim() || candidate.child.id.slice(0, 8)}
      </option>
    ))}
  </select>
);

const SwarmStatsCard: React.FC<StatsCardProps> = ({ slotNumber, sessionId, directory, rows, full, onPin, onSelectSession, isPinnedPlan = false, pinnedId = null, onSetPinned }) => {
  const records = useSessionMessageRecords(sessionId ?? '', directory ?? undefined);
  const allSessions = useAllLiveSessions();
  const statuses = useAllSessionStatuses();
  const workflowRuns = useSessionWorkflowRuns(sessionId);
  const workflowAgentIds = React.useMemo(() => collectWorkflowAgentIds(workflowRuns), [workflowRuns]);
  const planItems = React.useMemo(() => extractSessionPlanItems(records ?? []), [records]);
  const tree = React.useMemo(
    () => buildExecutionTree(rows, allSessions, statuses, workflowAgentIds),
    [rows, allSessions, statuses, workflowAgentIds],
  );
  const planDone = planItems.filter((item) => item.status === 'done').length;
  const finishedCount = rows.filter((row) => row.finished).length;
  const showPlan = isPinnedPlan || planItems.length > 0 || rows.length > 0;
  const messages = useSessionMessages(sessionId ?? '', directory ?? undefined);
  const { context: contextLimit } = useContextWindowLimits(sessionId, directory ?? undefined);
  const usage = React.useMemo(() => computeContextUsage(messages, contextLimit), [messages, contextLimit]);
  const rollup = useSubagentCostRollup(sessionId);
  const gitStatus = useGitStore((state) => (directory ? state.directories.get(directory)?.status ?? null : null));

  const percent = usage?.state === 'measured' ? Math.min(100, usage.percent) : 0;
  const changed = gitStatus?.files?.length ?? 0;
  const sumStats = (key: 'insertions' | 'deletions') => {
    const stats = gitStatus?.diffStats;
    if (!stats) return 0;
    return [stats.staged, stats.working].reduce(
      (total, group) => total + Object.values(group ?? {}).reduce((sum: number, d: { insertions: number; deletions: number }) => sum + d[key], 0), 0);
  };
  const additions = sumStats('insertions');
  const deletions = sumStats('deletions');

  return (
    <div className="relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-dashed border-border/50 bg-muted/15 shadow-2xs">
      <div className="flex h-8 shrink-0 select-none items-center justify-between border-b border-border/30 bg-muted/20 px-2.5">
        <span className="font-mono text-xs font-medium text-muted-foreground/70">
          {full ? (showPlan ? 'Plan & Execution Progress' : 'Session telemetry') : `Slot #${slotNumber} · idle`}
        </span>
        <span className="flex items-center gap-1.5">
          {full && showPlan ? (
            <span className="rounded bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground/60">
              {planItems.length > 0 ? `${planDone}/${planItems.length} steps` : `${finishedCount}/${rows.length} agents`}
            </span>
          ) : <span className="rounded bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground/60">IDLE</span>}
          {isPinnedPlan && onSetPinned ? <SlotSwitcher rows={rows} pinnedId={pinnedId} onPin={onSetPinned} /> : null}
        </span>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 text-xs">
        {full && showPlan ? (
          <div className="space-y-3">
            {planItems.length > 0 ? (
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px] uppercase tracking-wide text-muted-foreground">
                  <span>Plan Steps</span><span className="font-mono normal-case">{planDone}/{planItems.length} done</span>
                </div>
                {planItems.map((item) => (
                  <div key={item.id}>
                    <div className="flex items-start gap-2 px-1.5 py-0.5">
                      <span className="mt-1"><PlanDot status={item.status} /></span>
                      <span className={item.status === 'done' ? 'text-muted-foreground line-through' : ''}>{item.text}</span>
                    </div>
                    {item.children.length > 0 ? (
                      <div className="ml-3 space-y-0.5 border-l border-border/40 pl-4">
                        {item.children.map((sub) => (
                          <div key={sub.id} className="flex items-start gap-2 py-0.5 text-muted-foreground">
                            <span className="mt-1"><PlanDot status={sub.status} /></span><span>{sub.text}</span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            {tree.length > 0 ? (
              <div className="space-y-1">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Execution Tree</div>
                {tree.map((node) => {
                  const row = rows.find((candidate) => candidate.child.id === node.id);
                  return (
                    <div key={node.id}>
                      <button type="button" onClick={() => (isPinnedPlan ? onSelectSession(node.id) : onPin(node.id))} className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left hover:bg-muted/50">
                        {row ? <SwarmStatusDot row={row} size="sm" /> : null}
                        <span className="truncate">{node.session.title?.trim() || 'Subagent'}</span>
                        <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground">{node.status}</span>
                      </button>
                      {node.children.length > 0 ? (
                        <div className="ml-3 space-y-0.5 border-l border-border/40 pl-4">
                          {node.children.map((leaf) => (
                            <button key={leaf.id} type="button" onClick={() => onSelectSession(leaf.id)} title="Focus this nested subagent session" className="flex w-full items-center gap-2 rounded px-1.5 py-0.5 text-left text-muted-foreground hover:bg-muted/50">
                              <span className={`size-1.5 shrink-0 rounded-full ${leaf.status === 'busy' ? 'bg-emerald-500' : leaf.status === 'failed' ? 'bg-red-500' : 'bg-muted-foreground/50'}`} />
                              <span className="truncate">{leaf.session.title?.trim() || 'Subagent'}</span>
                              <span className="ml-auto shrink-0 font-mono text-[10px]">{leaf.status}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
            {rows.length === 0 && planItems.length === 0 ? (
              <div className="text-muted-foreground/70">Checklist items (- [ ]) and subagent waves from this session will appear here as bullets and sub-bullets.</div>
            ) : null}
          </div>
        ) : null}
        <div>
          <div className="mb-1 flex items-center justify-between text-muted-foreground">
            <span>Context</span>
            <span className="font-mono">
              {usage?.state === 'measured'
                ? `${percent.toFixed(0)}% · ${usage.totalTokens.toLocaleString()} / ${usage.limit.toLocaleString()}`
                : usage?.state === 'compacted' ? 'compacted' : 'no data'}
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className={`h-full ${percent > 85 ? 'bg-destructive' : percent > 60 ? 'bg-amber-500' : 'bg-primary'}`} style={{ width: `${percent}%` }} />
          </div>
        </div>
        <div className="grid grid-cols-3 gap-2 font-mono">
          <div><div className="text-[10px] text-muted-foreground">Total</div>{formatCost(rollup.totalCost ?? 0)}</div>
          <div><div className="text-[10px] text-muted-foreground">Primary</div>{formatCost(rollup.ownCost ?? 0)}</div>
          <div><div className="text-[10px] text-muted-foreground">Subagents</div>{formatCost(rollup.subagentCost ?? 0)}</div>
        </div>
        {full ? (
          <>
            <div className="font-mono text-muted-foreground">
              {gitStatus ? (
                <>
                  <span className="text-foreground">{gitStatus.current ?? 'detached'}</span>
                  {gitStatus.ahead ? ` ↑${gitStatus.ahead}` : ''}{gitStatus.behind ? ` ↓${gitStatus.behind}` : ''}
                  {' · '}{changed} changed <span className="text-emerald-500">+{additions}</span> <span className="text-red-500">-{deletions}</span>
                </>
              ) : 'No git status'}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
};

interface SubagentSlotProps {
  row?: SwarmRow;
  rows: SwarmRow[];
  slotNumber: number;
  directory: string | null;
  sessionId: string | null;
  fullStats: boolean;
  showSwitcher: boolean;
  pinnedId: string | null;
  onPin: (id: string | null) => void;
  onSelectSession: (id: string) => void;
}

const SubagentSlot: React.FC<SubagentSlotProps> = ({ row, rows, slotNumber, directory, sessionId, fullStats, showSwitcher, pinnedId, onPin, onSelectSession }) => {
  const providers = useConfigStore((state) => state.providers);

  if (!row) {
    return (
      <SwarmStatsCard
        slotNumber={slotNumber}
        sessionId={sessionId}
        directory={directory}
        rows={rows}
        full={fullStats}
        onPin={onPin}
        onSelectSession={onSelectSession}
      />
    );
  }

  const child = row.child;
  const isBusy = row.busy || row.blocked || row.asked;
  const modelName = getProviderModelDisplayName(
    providers.find((provider) => provider.id === child.model?.providerID),
    child.model?.id,
  );

  return (
    <div className="relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-border/80 bg-background shadow-2xs">
      <div className="flex h-8 shrink-0 select-none items-center justify-between border-b border-border/60 bg-muted/30 px-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <SwarmStatusDot row={row} size="md" />
          <h4 className="truncate font-mono text-xs font-semibold text-foreground" title={child.title}>
            {child.title?.trim() || `Subagent #${slotNumber}`}
          </h4>
          {modelName ? (
            <span className="hidden truncate rounded bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">
              {modelName}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {showSwitcher ? (
            <SlotSwitcher rows={rows} pinnedId={pinnedId} onPin={onPin} />
          ) : null}
          <SessionActivityDuration sessionId={child.id} running={isBusy} />
          {isBusy ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-1.5 text-muted-foreground hover:text-foreground"
              onClick={() => void abortCurrentOperation(child.id)}
              title="Stop this subagent"
            >
              <Icon name="stop" className="size-3" />
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => onSelectSession(child.id)}
            title="Focus this session as primary"
          >
            <Icon name="fullscreen" className="size-3" />
            <span className="hidden lg:inline">Focus</span>
          </Button>
        </div>
      </div>
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        <ChatView
          pinnedSession={{
            sessionId: child.id,
            directory: child.directory ?? directory,
          }}
          readOnly
          hideReadOnlyBanner
        />
      </div>
    </div>
  );
};

/**
 * The deck's first cell: the session that owns the swarm, live and editable
 * (unlike the secondary panes, which are read-only mirrors).
 */
const SwarmPrimaryPane: React.FC<{ active: boolean }> = ({ active }) => (
  <div className="relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-primary/30 bg-background shadow-xs">
    <div className="flex h-8 shrink-0 select-none items-center justify-between border-b border-border/60 bg-primary/5 px-2.5">
      <div className="flex items-center gap-2">
        <span className="size-2 rounded-full bg-primary" />
        <span className="font-mono text-xs font-bold text-primary">Primary Agent (Lead)</span>
      </div>
    </div>
    <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
      <ChatView active={active} />
    </div>
  </div>
);

export const TiledSwarmView: React.FC<{ active?: boolean }> = ({ active = true }) => {
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const setCurrentSession = useSessionUIStore((state) => state.setCurrentSession);
  const effectiveDirectory = useEffectiveDirectory();
  // Live sessions plus the children the global list knows about: with windowed
  // child sessions a subagent is not in any directory store until it is loaded,
  // so the live aggregate alone never sees it start (the swarm never re-pops).
  const liveSessions = useSessionsWithListedChildren(currentSessionId);
  const statuses = useAllSessionStatuses();

  const tiledLayout = useUIStore((state) => state.tiledSwarmLayout);
  const setTiledLayout = useUIStore((state) => state.setTiledSwarmLayout);
  const toggleTiledSwarm = useUIStore((state) => state.toggleTiledSwarmView);
  const pinnedId = useUIStore((state) => state.tiledSwarmPinnedId);
  const setPinnedId = useUIStore((state) => state.setTiledSwarmPinnedId);
  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const setSidebarOpen = useUIStore((state) => state.setSidebarOpen);

  const workflowRuns = useSessionWorkflowRuns(currentSessionId);
  const workflowAgentIds = React.useMemo(() => collectWorkflowAgentIds(workflowRuns), [workflowRuns]);
  // The swarm preset's id rule: direct children of the active session, workflow
  // agents excluded. The generic view knows nothing about any of this.
  const children = React.useMemo(
    () => computeSwarmSessions(liveSessions, currentSessionId, workflowAgentIds),
    [liveSessions, currentSessionId, workflowAgentIds],
  );

  const permissions = useDirectorySync(React.useCallback((state: State) => state.permission, []));
  const forms = useDirectorySync(React.useCallback((state: State) => state.form, []));
  const observedChildren = useGlobalSessionStatusStore(React.useCallback((state) => children
    .flatMap((child) => {
      if (state.statusById.has(child.id)) return [`${child.id}\tbusy`];
      const observed = state.observedById.get(child.id);
      return observed ? [`${child.id}\t${observed.outcome === 'failed' ? 'failed' : 'settled'}`] : [];
    })
    .join('\n'), [children]));

  const rows = React.useMemo(() => {
    const observedById = new Map<string, string>();
    for (const line of observedChildren.split('\n')) {
      const [id, observed] = line.split('\t');
      if (id && observed) observedById.set(id, observed);
    }
    const built: SwarmRow[] = children.map((child) => {
      const blocked = (permissions[child.id]?.length ?? 0) > 0;
      const asked = (forms[child.id]?.length ?? 0) > 0;
      const statusType = statuses[child.id]?.type;
      const observed = observedById.get(child.id);
      const busy = statusType === 'busy' || statusType === 'retry' || (!statusType && observed === 'busy');
      const failed = !busy && observed === 'failed';
      const done = !failed && !busy && (statusType === 'idle' || (!statusType && observed === 'settled'));
      const finished = !blocked && !asked && (done || failed);
      const rank = blocked || asked ? 0 : busy ? 1 : finished ? 3 : 2;
      return { child, blocked, asked, busy, failed, finished, rank };
    });
    built.sort((left, right) => (left.rank - right.rank)
      || ((right.child.time?.created ?? 0) - (left.child.time?.created ?? 0)));
    return built;
  }, [children, permissions, forms, statuses, observedChildren]);

  const activeCount = rows.filter((row) => row.busy || row.blocked || row.asked).length;

  const handleSelectSession = React.useCallback(
    (sessionId: string) => {
      setCurrentSession(sessionId, effectiveDirectory || null);
    },
    [effectiveDirectory, setCurrentSession],
  );

  // The preset's slot budget: swarm has always shown 3 secondary panes in the
  // 2x2 grid (2 in 3-col, 1 in 1:1), so the cap comes from the shared layout
  // resolver rather than the generic view.
  const { slotCap: maxSlots } = resolveTiledLayout(tiledLayout, activeCount);

  // Adaptive default: while the layout is `auto`, a swarm with at most one
  // active agent collapses to a single window instead of an idle second pane;
  // tiles re-pop by themselves when activity rises back above one. An explicit
  // pin (subagent or Plan) keeps the deck alive, and fixed layouts never
  // collapse — those are deliberate requests for tiles. Explicitly exiting the
  // tiled view flips `tiledSwarmViewEnabled` off entirely, so this rule can
  // never fight a user who exited.
  const collapsedToSingle = shouldCollapseSwarmToSingle(tiledLayout, activeCount, Boolean(pinnedId));

  const planPinned = pinnedId === SWARM_PLAN_PIN_ID;

  // A pinned subagent takes the first slot; the rest fill by priority rank.
  const visible = React.useMemo(() => {
    if (planPinned) return rows.slice(0, Math.max(0, maxSlots - 1));
    // No pin: nothing to reorder, so skip the filter allocation entirely.
    if (!pinnedId) return rows.slice(0, maxSlots);
    const pinned = rows.find((row) => row.child.id === pinnedId);
    const rest = rows.filter((row) => row !== pinned);
    return (pinned ? [pinned, ...rest] : rest).slice(0, maxSlots);
  }, [rows, pinnedId, maxSlots, planPinned]);

  const rowsById = React.useMemo(() => new Map(rows.map((row) => [row.child.id, row])), [rows]);

  // The lead session plus the visible subagents, in the exact order the deck
  // renders them. The generic view receives this list and only this list.
  const sessionIds = React.useMemo(
    () => (currentSessionId ? [currentSessionId, ...(planPinned ? [SWARM_PLAN_PIN_ID] : []), ...visible.map((row) => row.child.id)] : []),
    [currentSessionId, visible, planPinned],
  );

  const countLabel = rows.length === 0
    ? '0 active agents'
    : activeCount > 0 ? `${activeCount} active · ${rows.length} total` : `0 active · ${rows.length} finished`;

  const layoutButton = (value: typeof tiledLayout, label: string, title: string) => (
    <Button
      type="button"
      size="xs"
      variant={tiledLayout === value ? 'secondary' : 'ghost'}
      className="h-5 px-1.5 font-mono text-[10px]"
      onClick={() => setTiledLayout(value)}
      title={title}
    >
      {label}
    </Button>
  );

  const planButton = (
    <Button
      type="button"
      size="xs"
      variant={planPinned ? 'secondary' : 'ghost'}
      className="h-6 px-2 font-mono text-[10px]"
      onClick={() => setPinnedId(planPinned ? null : SWARM_PLAN_PIN_ID)}
      title="Show plan and execution progress in slot #1"
    >
      Plan
    </Button>
  );

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-background/50 p-1.5">
      <div className="mb-1.5 flex h-8 shrink-0 items-center justify-between rounded-md border border-border/40 bg-muted/20 px-2.5">
        <div className="flex items-center gap-2">
          <Icon name="layout" className="size-4 text-primary" />
          <span className="font-mono text-xs font-semibold text-foreground">Tiled Swarm Deck</span>
          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">{countLabel}</span>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center rounded-md border border-border/40 bg-background/50 p-0.5">
            {layoutButton('auto', 'Auto', 'Adaptive: single window for one active agent, tiles when more are busy')}
            {layoutButton('grid-4', '2x2', '4-Way Split Grid (2x2)')}
            {layoutButton('columns-3', '3-Col', '3 Columns Side-by-Side')}
            {layoutButton('split-2', '1:1', '1:1 Split Screen')}
          </div>
          {planButton}

          <Button
            type="button"
            size="xs"
            variant={isSidebarOpen ? 'ghost' : 'secondary'}
            className="h-6 gap-1 px-2 text-xs"
            onClick={() => {
              if (isSidebarOpen && effectiveDirectory) {
                useUIStore.getState().closeContextPanel(effectiveDirectory);
              }
              setSidebarOpen(!isSidebarOpen);
            }}
            title={isSidebarOpen ? 'Full-bleed: hide the sidebar' : 'Show the sidebar'}
          >
            <Icon name="fullscreen" className="size-3" />
            <span className="hidden sm:inline">{isSidebarOpen ? 'Zen' : 'Sidebar'}</span>
          </Button>

          <Button
            type="button"
            size="xs"
            variant="outline"
            className="h-6 gap-1 px-2 text-xs"
            onClick={toggleTiledSwarm}
            title="Exit Tiled Mode (Return to single chat)"
          >
            <Icon name="close" className="size-3" />
            <span className="hidden sm:inline">Single View</span>
          </Button>
        </div>
      </div>

      {collapsedToSingle ? (
        // Adaptive collapse: one active agent gets the full-width window
        // instead of a deck with idle telemetry slots.
        <div className="relative flex min-h-0 flex-1 flex-col">
          <SwarmPrimaryPane active={active} />
        </div>
      ) : (
        <TiledSessionsView
          sessionIds={sessionIds}
          layout={tiledLayout}
          activeCount={activeCount}
          // The lead pane is a grid cell too: the old deck drew the primary
          // panel plus `maxSlots` secondary panes (4 cells in 2x2).
          maxSlots={maxSlots + 1}
          renderPane={({ index, sessionId }) => {
            if (index === 0) return <SwarmPrimaryPane active={active} />;
            if (sessionId === SWARM_PLAN_PIN_ID) {
              return (
                <SwarmStatsCard
                  slotNumber={index}
                  sessionId={currentSessionId}
                  directory={effectiveDirectory || null}
                  rows={rows}
                  full
                  isPinnedPlan
                  pinnedId={pinnedId}
                  onSetPinned={setPinnedId}
                  onPin={setPinnedId}
                  onSelectSession={handleSelectSession}
                />
              );
            }
            return (
              <SubagentSlot
                row={rowsById.get(sessionId)}
                rows={rows}
                slotNumber={index}
                directory={effectiveDirectory || null}
                sessionId={currentSessionId}
                fullStats={index === visible.length + (planPinned ? 2 : 1)}
                showSwitcher={(rows.length > 0 || planPinned) && index === 1}
                pinnedId={pinnedId}
                onPin={setPinnedId}
                onSelectSession={handleSelectSession}
              />
            );
          }}
          renderEmptySlot={({ index }) => (index === 0
            ? <SwarmPrimaryPane active={active} />
            : (
              <SwarmStatsCard
                slotNumber={index}
                sessionId={currentSessionId}
                directory={effectiveDirectory || null}
                rows={rows}
                full={index === visible.length + (planPinned ? 2 : 1)}
                onPin={setPinnedId}
                onSelectSession={handleSelectSession}
              />
            ))}
        />
      )}
    </div>
  );
};
