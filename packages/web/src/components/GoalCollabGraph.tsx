import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BarChart3,
  Check,
  CheckCircle2,
  Dna,
  Info,
  Pause,
  Play,
  Radio,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  GoalCommEvent,
  GoalCommEventKind,
  GoalCommNode,
  GoalCommsGraph,
  RsiProposal,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { MascotAvatar } from './MascotAvatar';

interface GoalCollabGraphProps {
  graph: GoalCommsGraph | null;
  projectId?: string;
  loading?: boolean;
  onSelectSession: (sessionId: string) => void;
  onRefreshGraph?: () => void;
}

interface Point {
  x: number;
  y: number;
}

interface AggregatedEdge {
  key: string;
  fromSessionId: string;
  toSessionId: string;
  events: GoalCommEvent[];
  latest: GoalCommEvent;
  dominantKind: GoalCommEventKind;
  hasReverse: boolean;
}

function formatTimeAgo(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h 前`;
  return `${Math.floor(diffHr / 24)}d 前`;
}

function formatTokensShort(n: number): string {
  if (!n || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatDurationCompact(ms: number): string {
  if (!ms || ms <= 0) return '0s';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min}m${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

function getKindVisual(kind: GoalCommEventKind): {
  stroke: string;
  glow: string;
  pillCls: string;
  shortTag: string;
  label: string;
} {
  switch (kind) {
    case 'spawn':
      return {
        stroke: '#38bdf8',
        glow: 'rgba(56, 189, 248, 0.45)',
        pillCls: 'border-sky-400/35 bg-sky-500/15 text-sky-300',
        shortTag: '派',
        label: '派发任务',
      };
    case 'followup':
      return {
        stroke: '#60a5fa',
        glow: 'rgba(96, 165, 250, 0.45)',
        pillCls: 'border-blue-400/35 bg-blue-500/15 text-blue-300',
        shortTag: '追',
        label: '继续交代',
      };
    case 'blocker':
      return {
        stroke: '#f59e0b',
        glow: 'rgba(245, 158, 11, 0.5)',
        pillCls: 'border-amber-400/40 bg-amber-500/15 text-amber-300',
        shortTag: '阻',
        label: '上报阻断',
      };
    case 'error':
      return {
        stroke: '#fb7185',
        glow: 'rgba(251, 113, 133, 0.5)',
        pillCls: 'border-rose-400/40 bg-rose-500/15 text-rose-300',
        shortTag: '异',
        label: '执行异常',
      };
    case 'progress':
      return {
        stroke: '#a78bfa',
        glow: 'rgba(167, 139, 250, 0.45)',
        pillCls: 'border-violet-400/35 bg-violet-500/15 text-violet-300',
        shortTag: '进',
        label: '进展同步',
      };
    case 'completion':
      return {
        stroke: '#34d399',
        glow: 'rgba(52, 211, 153, 0.48)',
        pillCls: 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300',
        shortTag: '报',
        label: '交付汇报',
      };
    case 'reply':
    default:
      return {
        stroke: '#2dd4bf',
        glow: 'rgba(45, 212, 191, 0.45)',
        pillCls: 'border-teal-400/35 bg-teal-500/15 text-teal-300',
        shortTag: '回',
        label: '回复结果',
      };
  }
}

function computeNodePositions(
  nodes: GoalCommNode[],
  width: number,
  height: number
): Map<string, Point> {
  const map = new Map<string, Point>();
  if (nodes.length === 0) return map;

  const padX = Math.max(76, Math.min(110, width * 0.14));
  const cx = width / 2;

  const pmoNode = nodes.find((n) => n.isPrimaryPmo) ?? nodes[0];
  const others = nodes.filter((n) => n.sessionId !== pmoNode.sessionId);

  if (others.length === 0) {
    map.set(pmoNode.sessionId, { x: cx, y: height * 0.5 });
    return map;
  }

  // 1 specialist + PMO: charming face-to-face horizontal layout
  if (others.length === 1) {
    const span = Math.min(width * 0.25, 165);
    map.set(pmoNode.sessionId, { x: cx - span, y: height * 0.5 });
    map.set(others[0].sessionId, { x: cx + span, y: height * 0.5 });
    return map;
  }

  // 2 to 4 specialists: PMO as golden command beacon at top-center, specialists in a wide arc below
  if (others.length <= 4) {
    map.set(pmoNode.sessionId, { x: cx, y: Math.max(54, height * 0.23) });
    const count = others.length;
    const usableW = Math.max(160, width - padX * 2);
    const baseY = height * 0.72;
    others.forEach((node, idx) => {
      const t = count === 1 ? 0.5 : idx / (count - 1);
      const x = padX + t * usableW;
      // Gentle downward bow in the middle so peer-to-peer chords read cleanly
      const arcOffset = count >= 3 ? Math.sin(t * Math.PI) * 20 : 0;
      const y = Math.min(height - 54, baseY + arcOffset);
      map.set(node.sessionId, { x, y });
    });
    return map;
  }

  // 5+ specialists: PMO at center hub, specialists orbiting around an ellipse
  const cy = height * 0.5;
  map.set(pmoNode.sessionId, { x: cx, y: cy });
  const rx = Math.max(115, width / 2 - padX);
  const ry = Math.max(78, height / 2 - 54);
  others.forEach((node, idx) => {
    const angle = -Math.PI / 2 + (idx / others.length) * Math.PI * 2;
    map.set(node.sessionId, {
      x: cx + Math.cos(angle) * rx,
      y: cy + Math.sin(angle) * ry,
    });
  });

  return map;
}

function buildEdgeGeometry(from: Point, to: Point, hasReverse: boolean) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  const px = -uy;
  const py = ux;

  const startTrim = Math.min(31, dist * 0.28);
  const endTrim = Math.min(36, dist * 0.32);
  const sx = from.x + ux * startTrim;
  const sy = from.y + uy * startTrim;
  const ex = to.x - ux * endTrim;
  const ey = to.y - uy * endTrim;

  const curveOffset = hasReverse
    ? Math.min(34, Math.max(20, dist * 0.13))
    : Math.min(18, Math.max(10, dist * 0.06));
  const cx = (sx + ex) / 2 + px * curveOffset;
  const cy = (sy + ey) / 2 + py * curveOffset;

  const midX = 0.25 * sx + 0.5 * cx + 0.25 * ex;
  const midY = 0.25 * sy + 0.5 * cy + 0.25 * ey;
  const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;

  return { d, midX, midY };
}

export const GoalCollabGraph: React.FC<GoalCollabGraphProps> = ({
  graph,
  projectId,
  loading,
  onSelectSession,
  onRefreshGraph,
}) => {
  const { activeProjectId, refreshRoles, showToast } = useCoveStore();
  const effectiveProjectId = projectId || activeProjectId;
  const uid = useId().replace(/:/g, '');
  const stageRef = useRef<HTMLDivElement>(null);
  const [stageSize, setStageSize] = useState({ width: 680, height: 274 });
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);
  const [replayIndex, setReplayIndex] = useState<number | null>(null);
  const [retrospectOpen, setRetrospectOpen] = useState(false);
  const [applyingRsiId, setApplyingRsiId] = useState<string | null>(null);
  const [togglingRuleId, setTogglingRuleId] = useState<string | null>(null);

  const handleApplyProposal = async (proposal: RsiProposal) => {
    if (!effectiveProjectId || applyingRsiId) return;
    setApplyingRsiId(proposal.id);
    try {
      const res = await api.applyRsiProposal(effectiveProjectId, proposal, graph?.goalId ?? null);
      if (proposal.kind === 'engine_routing') {
        await refreshRoles();
      }
      showToast(res.message);
      onRefreshGraph?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '应用自进化策略失败');
    } finally {
      setApplyingRsiId(null);
    }
  };

  const handleToggleRule = async (ruleId: string, nextEnabled: boolean) => {
    if (!effectiveProjectId || togglingRuleId) return;
    setTogglingRuleId(ruleId);
    try {
      await api.toggleRsiRule(effectiveProjectId, ruleId, nextEnabled);
      showToast(nextEnabled ? '已启用该调度进化规则' : '已暂停该调度进化规则');
      onRefreshGraph?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '切换进化规则状态失败');
    } finally {
      setTogglingRuleId(null);
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (!effectiveProjectId || togglingRuleId) return;
    setTogglingRuleId(ruleId);
    try {
      await api.deleteRsiRule(effectiveProjectId, ruleId);
      showToast('已移除该调度进化规则');
      onRefreshGraph?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除进化规则失败');
    } finally {
      setTogglingRuleId(null);
    }
  };

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 120) {
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) > 2
            ? { width: Math.round(rect.width), height: prev.height }
            : prev
        );
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const nodes = graph?.nodes ?? [];
  const events = graph?.events ?? [];

  // Adjust stage height dynamically if there are 5+ nodes for breathing room
  const desiredHeight = nodes.length >= 6 ? 316 : 274;
  const width = stageSize.width;
  const height = desiredHeight;

  // Reset selections when switching goals
  useEffect(() => {
    setSelectedEdgeKey(null);
    setSelectedNodeId(null);
    setHoveredEdgeKey(null);
    setReplayIndex(null);
  }, [graph?.goalId]);

  // Step through communication events during Replay mode
  useEffect(() => {
    if (replayIndex === null) return;
    if (events.length === 0) {
      setReplayIndex(null);
      return;
    }
    const timer = window.setTimeout(() => {
      if (replayIndex + 1 < events.length) {
        setReplayIndex(replayIndex + 1);
      } else {
        setReplayIndex(null);
      }
    }, 1850);
    return () => window.clearTimeout(timer);
  }, [replayIndex, events.length]);

  const nodeById = useMemo(
    () => new Map(nodes.map((n) => [n.sessionId, n])),
    [nodes]
  );

  const positions = useMemo(
    () => computeNodePositions(nodes, width, height),
    [nodes, width, height]
  );

  const edges = useMemo<AggregatedEdge[]>(() => {
    const grouped = new Map<string, GoalCommEvent[]>();
    for (const ev of events) {
      if (!nodeById.has(ev.fromSessionId) || !nodeById.has(ev.toSessionId)) continue;
      if (ev.fromSessionId === ev.toSessionId) continue;
      const key = `${ev.fromSessionId}->${ev.toSessionId}`;
      const list = grouped.get(key);
      if (list) list.push(ev);
      else grouped.set(key, [ev]);
    }
    const result: AggregatedEdge[] = [];
    for (const [key, list] of grouped.entries()) {
      const [fromSessionId, toSessionId] = key.split('->');
      const latest = list[list.length - 1];
      const hasReverse = grouped.has(`${toSessionId}->${fromSessionId}`);
      result.push({
        key,
        fromSessionId,
        toSessionId,
        events: list,
        latest,
        dominantKind: latest.kind,
        hasReverse,
      });
    }
    return result;
  }, [events, nodeById]);

  const maxEdgeCount = useMemo(
    () => Math.max(1, ...edges.map((e) => e.events.length)),
    [edges]
  );

  const retrospect = graph?.retrospect ?? null;

  const latestEvent = events.length > 0 ? events[events.length - 1] : null;
  const latestEdgeKey = latestEvent
    ? `${latestEvent.fromSessionId}->${latestEvent.toSessionId}`
    : null;

  const replayEvent =
    replayIndex !== null && replayIndex >= 0 && replayIndex < events.length
      ? events[replayIndex]
      : null;
  const replayEdgeKey = replayEvent
    ? `${replayEvent.fromSessionId}->${replayEvent.toSessionId}`
    : null;

  const hasExplicitFocus = Boolean(replayEdgeKey || selectedEdgeKey || hoveredEdgeKey || selectedNodeId);
  const activeEdgeKey = replayEdgeKey ?? selectedEdgeKey ?? hoveredEdgeKey;

  const featuredEvent = useMemo<GoalCommEvent | null>(() => {
    if (replayEvent) return replayEvent;
    if (selectedEdgeKey) {
      const edge = edges.find((e) => e.key === selectedEdgeKey);
      return edge?.latest ?? null;
    }
    if (hoveredEdgeKey) {
      const edge = edges.find((e) => e.key === hoveredEdgeKey);
      return edge?.latest ?? null;
    }
    if (selectedNodeId) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (
          events[i].fromSessionId === selectedNodeId ||
          events[i].toSessionId === selectedNodeId
        ) {
          return events[i];
        }
      }
    }
    return latestEvent;
  }, [replayEvent, selectedEdgeKey, hoveredEdgeKey, selectedNodeId, edges, events, latestEvent]);

  const inspectedEvents = useMemo<GoalCommEvent[]>(() => {
    if (replayEvent) return [replayEvent];
    if (selectedEdgeKey) {
      const edge = edges.find((e) => e.key === selectedEdgeKey);
      return edge ? [...edge.events].reverse() : [];
    }
    if (selectedNodeId) {
      return events
        .filter(
          (e) => e.fromSessionId === selectedNodeId || e.toSessionId === selectedNodeId
        )
        .slice(-8)
        .reverse();
    }
    return events.slice(-3).reverse();
  }, [replayEvent, selectedEdgeKey, selectedNodeId, edges, events]);

  const toggleReplay = () => {
    if (events.length === 0) return;
    if (replayIndex !== null) {
      setReplayIndex(null);
    } else {
      setSelectedEdgeKey(null);
      setSelectedNodeId(null);
      setReplayIndex(0);
    }
  };

  if (!graph && loading) {
    return (
      <div className="cw-soft-card flex h-[180px] items-center justify-center text-xs text-[var(--cw-text-faint)]">
        <Radio className="mr-2 h-3.5 w-3.5 animate-pulse" />
        正在绘制专才协同星图…
      </div>
    );
  }

  if (nodes.length === 0) return null;

  const activeNode = selectedNodeId ? nodeById.get(selectedNodeId) : null;
  const activeEdge = selectedEdgeKey ? edges.find((e) => e.key === selectedEdgeKey) : null;

  return (
    <section className="cw-soft-card overflow-hidden">
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cw-border)]/70 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-5 w-5 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400">
            <Sparkles className="h-3 w-3" />
          </span>
          <span className="text-[12px] font-semibold text-[var(--cw-text)]">
            协同沟通星图
          </span>
          <span className="rounded-full bg-[var(--cw-surface)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-faint)]">
            {nodes.length} 位成员 · {events.length} 次信息传输
          </span>
        </div>

        <div className="flex items-center gap-2 text-[10.5px]">
          <div className="hidden items-center gap-2.5 text-[var(--cw-text-faint)] md:flex">
            <span className="inline-flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
              派发
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              汇报
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
              阻断
            </span>
            <span
              className="inline-flex items-center gap-1 opacity-85"
              title="连线越粗代表两位成员之间沟通越频繁（主沟通干道）"
            >
              <span className="inline-flex items-center gap-0.5">
                <span className="h-[1.5px] w-2 rounded-full bg-[var(--cw-text-faint)]" />
                <span className="h-[3.5px] w-2.5 rounded-full bg-[var(--cw-text-muted)]" />
              </span>
              线粗=频次
            </span>
          </div>

          {retrospect && (
            <button
              type="button"
              onClick={() => setRetrospectOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition ${
                retrospectOpen
                  ? 'border-violet-400/50 bg-violet-500/20 text-violet-300'
                  : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]'
              }`}
              title="查看本任务 Token、并行度、复用率与协同效率复盘"
            >
              <BarChart3 className="h-2.5 w-2.5" />
              <span>效率复盘</span>
              <span
                className={`ml-0.5 h-1.5 w-1.5 rounded-full ${
                  retrospect.rating === 'high'
                    ? 'bg-emerald-400'
                    : retrospect.rating === 'good'
                      ? 'bg-sky-400'
                      : 'bg-amber-400'
                }`}
              />
            </button>
          )}

          {events.length > 0 && (
            <button
              type="button"
              onClick={toggleReplay}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition ${
                replayIndex !== null
                  ? 'border-sky-400/50 bg-sky-500/20 text-sky-300'
                  : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]'
              }`}
            >
              {replayIndex !== null ? (
                <>
                  <Pause className="h-2.5 w-2.5" />
                  <span>
                    回放 {replayIndex + 1}/{events.length}
                  </span>
                </>
              ) : (
                <>
                  <Play className="h-2.5 w-2.5" />
                  <span>回放协同</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* Non-overlapping Live / Hover / Replay Signal Strip */}
      {featuredEvent && (() => {
        const vis = getKindVisual(featuredEvent.kind);
        const fromName = nodeById.get(featuredEvent.fromSessionId)?.roleName ?? '成员';
        const toName = nodeById.get(featuredEvent.toSessionId)?.roleName ?? '成员';
        const stripPrefix = replayEvent
          ? `回放 ${(replayIndex ?? 0) + 1}/${events.length}`
          : hoveredEdgeKey || selectedEdgeKey
            ? '通道详情'
            : selectedNodeId
              ? '节点最新'
              : '最近交互';
        return (
          <div className="flex items-center gap-2 border-b border-[var(--cw-border)]/50 bg-[var(--cw-surface)]/45 px-4 py-1.5 text-[11px]">
            <span className="shrink-0 rounded-full bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--cw-text-faint)]">
              {stripPrefix}
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 font-medium text-[var(--cw-text)]">
              <span>{fromName}</span>
              <ArrowRight className="h-2.5 w-2.5 opacity-70" />
              <span>{toName}</span>
            </span>
            <span
              className={`shrink-0 rounded-full border px-1.5 py-0.2 text-[9.5px] font-medium ${vis.pillCls}`}
            >
              {featuredEvent.label}
            </span>
            <span className="min-w-0 flex-1 truncate text-[var(--cw-text-muted)]">
              {featuredEvent.summary || '已同步协同消息'}
            </span>
            <span className="shrink-0 text-[10px] text-[var(--cw-text-faint)]">
              {formatTimeAgo(featuredEvent.createdAt)}
            </span>
          </div>
        );
      })()}

      {/* Interactive Constellation Stage */}
      <div
        ref={stageRef}
        style={{ height }}
        onClick={() => {
          if (selectedEdgeKey || selectedNodeId) {
            setSelectedEdgeKey(null);
            setSelectedNodeId(null);
          }
        }}
        className="relative w-full select-none overflow-hidden"
      >
        {/* Cosmic Dot-Grid + Soft Command Glow Background */}
        <div
          className="pointer-events-none absolute inset-0 opacity-45"
          style={{
            backgroundImage:
              'radial-gradient(circle, var(--cw-border-strong) 1px, transparent 1px)',
            backgroundSize: '20px 20px',
          }}
        />
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(ellipse 55% 48% at 50% 24%, rgba(56, 189, 248, 0.08), transparent 72%)',
          }}
        />

        {/* SVG Edges + Animated Data Packets */}
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="absolute inset-0 h-full w-full"
        >
          <defs>
            {(['spawn', 'followup', 'reply', 'completion', 'progress', 'blocker', 'error'] as GoalCommEventKind[]).map(
              (kind) => {
                const vis = getKindVisual(kind);
                return (
                  <marker
                    key={kind}
                    id={`${uid}-arrow-${kind}`}
                    viewBox="0 0 10 10"
                    refX="7"
                    refY="5"
                    markerWidth="5.5"
                    markerHeight="5.5"
                    orient="auto-start-reverse"
                  >
                    <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill={vis.stroke} />
                  </marker>
                );
              }
            )}
            <filter id={`${uid}-glow`} x="-40%" y="-40%" width="180%" height="180%">
              <feGaussianBlur stdDeviation="2.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {edges.map((edge) => {
            const fromPos = positions.get(edge.fromSessionId);
            const toPos = positions.get(edge.toSessionId);
            if (!fromPos || !toPos) return null;

            const vis = getKindVisual(
              replayEdgeKey === edge.key && replayEvent ? replayEvent.kind : edge.dominantKind
            );
            const { d } = buildEdgeGeometry(fromPos, toPos, edge.hasReverse);
            const pathId = `${uid}-path-${edge.key.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

            const fromNode = nodeById.get(edge.fromSessionId);
            const toNode = nodeById.get(edge.toSessionId);
            const isLivePair = fromNode?.status === 'running' || toNode?.status === 'running';
            const isArchivedEdge =
              Boolean(fromNode?.archived || toNode?.archived) && !isLivePair;
            const isDefaultLatest = !hasExplicitFocus && latestEdgeKey === edge.key;
            const isDefaultWorkingEdge = !hasExplicitFocus && isLivePair;

            // Frequency-weighted visual encoding: frequent main channels are visibly thicker & brighter
            const edgeCount = edge.events.length;
            const trafficWeight =
              maxEdgeCount <= 1
                ? 0.25
                : Math.log2(edgeCount + 1) / Math.log2(maxEdgeCount + 1);
            const baseStrokeWidth = 1.2 + trafficWeight * 3.4; // 1.2px (rare) -> 4.6px (main trunk)
            const hasBlockerInEdge = edge.events.some(
              (ev) => ev.kind === 'blocker' || ev.kind === 'error'
            );
            const isHeavyChannel = edgeCount >= 3 || (maxEdgeCount >= 2 && edgeCount === maxEdgeCount);

            const isFocused =
              activeEdgeKey === edge.key ||
              (selectedNodeId !== null &&
                (edge.fromSessionId === selectedNodeId || edge.toSessionId === selectedNodeId)) ||
              isDefaultLatest ||
              isDefaultWorkingEdge;
            const isDimmed = hasExplicitFocus
              ? (activeEdgeKey !== null && activeEdgeKey !== edge.key) ||
                (selectedNodeId !== null &&
                  edge.fromSessionId !== selectedNodeId &&
                  edge.toSessionId !== selectedNodeId)
              : !isDefaultLatest && !isDefaultWorkingEdge;

            const strokeWidth =
              replayEdgeKey === edge.key
                ? Math.max(3.2, baseStrokeWidth + 0.8)
                : isFocused
                  ? Math.max(2.2, baseStrokeWidth + 0.45)
                  : baseStrokeWidth;

            const packetDur =
              replayEdgeKey === edge.key
                ? '1.35s'
                : isDefaultLatest || isLivePair || isFocused
                  ? `${Math.max(1.7, 2.5 - trafficWeight * 0.6).toFixed(2)}s`
                  : `${Math.max(3.2, 5.2 - trafficWeight * 1.4).toFixed(2)}s`;

            const packetRadius = Math.min(
              5,
              Math.max(2.2, 2.1 + trafficWeight * 1.9 + (isFocused ? 0.6 : 0))
            );

            return (
              <g
                key={edge.key}
                className="cursor-pointer transition-opacity duration-200"
                style={{
                  opacity: isDimmed
                    ? hasExplicitFocus
                      ? 0.18
                      : isArchivedEdge
                        ? 0.28
                        : 0.36 + trafficWeight * 0.28
                    : 1,
                }}
                onMouseEnter={() => setHoveredEdgeKey(edge.key)}
                onMouseLeave={() => setHoveredEdgeKey((prev) => (prev === edge.key ? null : prev))}
                onClick={(e) => {
                  e.stopPropagation();
                  setReplayIndex(null);
                  setSelectedNodeId(null);
                  setSelectedEdgeKey((prev) => (prev === edge.key ? null : edge.key));
                }}
              >
                {/* Invisible wider hit-area for effortless clicking */}
                <path d={d} fill="none" stroke="transparent" strokeWidth={20} />

                {/* Soft glow channel: scales with traffic weight so main arteries visibly glow */}
                {(isFocused || replayEdgeKey === edge.key || isHeavyChannel) && (
                  <path
                    d={d}
                    fill="none"
                    stroke={vis.stroke}
                    strokeWidth={strokeWidth + (isDefaultLatest || replayEdgeKey === edge.key ? 4.5 : 3.2)}
                    strokeOpacity={
                      isDefaultLatest || replayEdgeKey === edge.key
                        ? 0.28
                        : isFocused
                          ? 0.2
                          : 0.12
                    }
                    filter={`url(#${uid}-glow)`}
                  />
                )}

                {/* Main curved communication line (thickness encodes frequency) */}
                <path
                  id={pathId}
                  d={d}
                  fill="none"
                  stroke={vis.stroke}
                  strokeWidth={strokeWidth}
                  strokeLinecap="round"
                  strokeOpacity={isFocused ? 0.96 : isArchivedEdge ? 0.5 : 0.68 + trafficWeight * 0.2}
                  strokeDasharray={
                    hasBlockerInEdge || isArchivedEdge ? '5 4' : undefined
                  }
                  markerEnd={`url(#${uid}-arrow-${
                    replayEdgeKey === edge.key && replayEvent ? replayEvent.kind : edge.dominantKind
                  })`}
                />

                {/* Primary traveling glowing packet */}
                {(isFocused || !isArchivedEdge) && (
                  <circle
                    r={packetRadius}
                    fill={vis.stroke}
                    fillOpacity={isFocused ? 1 : 0.78}
                    filter={`url(#${uid}-glow)`}
                  >
                    <animateMotion dur={packetDur} repeatCount="indefinite" rotate="auto">
                      <mpath href={`#${pathId}`} />
                    </animateMotion>
                  </circle>
                )}

                {/* Second staggered packet on high-frequency main arteries */}
                {isHeavyChannel && !isArchivedEdge && (
                  <circle
                    r={Math.max(2, packetRadius - 0.9)}
                    fill={vis.stroke}
                    fillOpacity={isFocused ? 0.88 : 0.6}
                  >
                    <animateMotion
                      dur={packetDur}
                      begin={`${(parseFloat(packetDur) / 2).toFixed(2)}s`}
                      repeatCount="indefinite"
                      rotate="auto"
                    >
                      <mpath href={`#${pathId}`} />
                    </animateMotion>
                  </circle>
                )}

                {/* Extra trailing sparkle during replay, latest interaction, or live activity */}
                {(replayEdgeKey === edge.key || isDefaultLatest || isLivePair) && (
                  <circle r={2.2} fill="#ffffff" fillOpacity={0.9}>
                    <animateMotion
                      dur={packetDur}
                      begin="0.22s"
                      repeatCount="indefinite"
                      rotate="auto"
                    >
                      <mpath href={`#${pathId}`} />
                    </animateMotion>
                  </circle>
                )}
              </g>
            );
          })}
        </svg>

        {/* Clickable Midpoint Pills on Edges */}
        {edges.map((edge) => {
          const fromPos = positions.get(edge.fromSessionId);
          const toPos = positions.get(edge.toSessionId);
          if (!fromPos || !toPos) return null;
          const { midX, midY } = buildEdgeGeometry(fromPos, toPos, edge.hasReverse);
          const vis = getKindVisual(
            replayEdgeKey === edge.key && replayEvent ? replayEvent.kind : edge.dominantKind
          );
          const fromNode = nodeById.get(edge.fromSessionId);
          const toNode = nodeById.get(edge.toSessionId);
          const isLivePair = fromNode?.status === 'running' || toNode?.status === 'running';
          const isDefaultLatest = !hasExplicitFocus && latestEdgeKey === edge.key;
          const isFocused = activeEdgeKey === edge.key || isDefaultLatest;
          const isDimmed = hasExplicitFocus
            ? (activeEdgeKey !== null && activeEdgeKey !== edge.key) ||
              (selectedNodeId !== null &&
                edge.fromSessionId !== selectedNodeId &&
                edge.toSessionId !== selectedNodeId)
            : !isDefaultLatest && !isLivePair;

          return (
            <button
              key={`pill-${edge.key}`}
              type="button"
              style={{ left: midX, top: midY }}
              onMouseEnter={() => setHoveredEdgeKey(edge.key)}
              onMouseLeave={() => setHoveredEdgeKey((prev) => (prev === edge.key ? null : prev))}
              onClick={(e) => {
                e.stopPropagation();
                setReplayIndex(null);
                setSelectedNodeId(null);
                setSelectedEdgeKey((prev) => (prev === edge.key ? null : edge.key));
              }}
              className={`absolute z-10 -translate-x-1/2 -translate-y-1/2 rounded-full border px-1.5 py-0.5 text-[9.5px] font-medium backdrop-blur-md transition ${
                vis.pillCls
              } ${isFocused ? 'scale-110 shadow-md ring-2 ring-white/15' : 'hover:scale-105'} ${
                isDimmed ? (hasExplicitFocus ? 'opacity-25' : 'opacity-55') : 'opacity-100'
              }`}
              title={`${nodeById.get(edge.fromSessionId)?.roleName ?? ''} → ${
                nodeById.get(edge.toSessionId)?.roleName ?? ''
              }：${vis.label} (${edge.events.length}次)`}
            >
              {vis.shortTag}
              {edge.events.length > 1 ? `×${edge.events.length}` : ''}
            </button>
          );
        })}

        {/* Specialist & PMO Mascot Nodes */}
        {nodes.map((node) => {
          const pos = positions.get(node.sessionId);
          if (!pos) return null;
          const isRunning = node.status === 'running';
          const isSelected = selectedNodeId === node.sessionId;
          const isReplayEndpoint =
            replayEvent &&
            (replayEvent.fromSessionId === node.sessionId ||
              replayEvent.toSessionId === node.sessionId);
          const isLatestEndpoint =
            !hasExplicitFocus &&
            Boolean(
              latestEvent &&
                (latestEvent.fromSessionId === node.sessionId ||
                  latestEvent.toSessionId === node.sessionId)
            );
          const isHighlighted = isSelected || Boolean(isReplayEndpoint);
          const commCount = events.filter(
            (e) => e.fromSessionId === node.sessionId || e.toSessionId === node.sessionId
          ).length;

          return (
            <button
              key={node.sessionId}
              type="button"
              style={{ left: pos.x, top: pos.y }}
              onClick={(e) => {
                e.stopPropagation();
                setReplayIndex(null);
                setSelectedEdgeKey(null);
                setSelectedNodeId((prev) => (prev === node.sessionId ? null : node.sessionId));
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onSelectSession(node.sessionId);
              }}
              className="group absolute z-10 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center focus:outline-none"
              title={`点击筛选 ${node.roleName} 的往来连线，双击进入会话${
                node.sessionCount && node.sessionCount > 1 ? `（共 ${node.sessionCount} 个历史会话）` : ''
              }`}
            >
              <div className="relative">
                {/* Active Working Halo */}
                {isRunning && (
                  <>
                    <span className="pointer-events-none absolute -inset-2.5 animate-ping rounded-full bg-emerald-400/20" />
                    <span className="pointer-events-none absolute -inset-1.5 rounded-full bg-emerald-400/18 blur-sm" />
                  </>
                )}
                <div
                  className={`relative flex h-12 w-12 items-center justify-center rounded-full border-2 bg-[var(--cw-surface-strong)] shadow-md transition duration-200 ${
                    isHighlighted
                      ? 'scale-110 border-sky-400 ring-4 ring-sky-400/25'
                      : isRunning
                        ? 'scale-105 border-emerald-400 ring-4 ring-emerald-400/25 shadow-[0_0_20px_rgba(52,211,153,0.35)]'
                        : isLatestEndpoint
                          ? 'border-sky-400/75 ring-4 ring-sky-400/15 group-hover:scale-105'
                          : node.isPrimaryPmo
                            ? 'border-amber-400/60 ring-4 ring-amber-400/12 group-hover:scale-105'
                            : node.archived
                              ? 'border-dashed border-[var(--cw-border-strong)] opacity-50 grayscale-[35%] group-hover:opacity-95 group-hover:grayscale-0'
                              : 'border-[var(--cw-border-strong)] group-hover:scale-105 group-hover:border-sky-400/55'
                  }`}
                >
                  <MascotAvatar
                    avatarKey={node.avatarKey}
                    accentColor={node.accentColor}
                    size={34}
                    working={isRunning}
                  />
                </div>

                {/* Status / Role Corner Badge */}
                {isRunning ? (
                  <span className="absolute -right-1 -top-1 inline-flex items-center gap-0.5 rounded-full border border-emerald-400/50 bg-emerald-500/25 px-1.5 py-0.2 text-[8.5px] font-semibold text-emerald-300 backdrop-blur-sm">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-300" />
                    执行中
                  </span>
                ) : node.isPrimaryPmo ? (
                  <span className="absolute -right-1 -top-1 rounded-full border border-amber-400/40 bg-amber-500/20 px-1 text-[8.5px] font-semibold text-amber-300 backdrop-blur-sm">
                    PMO
                  </span>
                ) : node.archived ? (
                  <span className="absolute -right-1 -top-1 rounded-full border border-[var(--cw-border)] bg-[var(--cw-popover-bg)]/90 px-1 text-[8px] font-medium text-[var(--cw-text-faint)] backdrop-blur-sm">
                    归档
                  </span>
                ) : null}
              </div>

              {/* Name & Activity Pill */}
              <div
                className={`mt-1.5 flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium shadow-xs backdrop-blur-sm transition ${
                  isRunning
                    ? 'border-emerald-400/45 bg-emerald-950/75 text-emerald-200'
                    : isLatestEndpoint
                      ? 'border-sky-400/40 bg-[var(--cw-popover-bg)]/95 text-[var(--cw-text)]'
                      : node.archived
                        ? 'border-[var(--cw-border)]/70 bg-[var(--cw-popover-bg)]/60 text-[var(--cw-text-faint)] group-hover:text-[var(--cw-text-muted)]'
                        : 'border-[var(--cw-border)] bg-[var(--cw-popover-bg)]/90 text-[var(--cw-text)]'
                }`}
              >
                <span className="max-w-[92px] truncate">{node.roleName}</span>
                {commCount > 0 && (
                  <span className="text-[9.5px] text-[var(--cw-text-faint)]">{commCount}</span>
                )}
              </div>
            </button>
          );
        })}

        {/* Empty-edges friendly callout */}
        {events.length === 0 && (
          <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
            <span className="rounded-full border border-[var(--cw-border)] bg-[var(--cw-popover-bg)]/90 px-3 py-1 text-[11px] text-[var(--cw-text-faint)]">
              尚未产生专才派发或汇报往来，PMO 派单后这里会自动连线
            </span>
          </div>
        )}
      </div>

      {/* Expandable Efficiency Retrospect Panel (Zero-LLM Real Telemetry) */}
      {retrospectOpen && retrospect && (
        <div className="space-y-3 border-t border-[var(--cw-border)]/70 bg-[var(--cw-surface)]/75 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BarChart3 className="h-3.5 w-3.5 text-violet-400" />
              <span className="text-[12px] font-semibold text-[var(--cw-text)]">
                协同效率复盘
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  retrospect.rating === 'high'
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : retrospect.rating === 'good'
                      ? 'bg-sky-500/15 text-sky-400'
                      : retrospect.rating === 'infra_degraded'
                        ? 'bg-rose-500/15 text-rose-300'
                        : 'bg-amber-500/18 text-amber-400'
                }`}
              >
                {retrospect.ratingLabel}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setRetrospectOpen(false)}
              className="rounded-md p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* 4 Key Telemetry KPI Cards */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-xl border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)] px-2.5 py-2">
              <div className="text-[10px] text-[var(--cw-text-faint)]">任务总消耗</div>
              <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--cw-text)]">
                {formatTokensShort(retrospect.totalTokens)}
                <span className="ml-1 font-sans text-[10px] font-normal text-[var(--cw-text-faint)]">
                  tokens
                </span>
              </div>
              <div className="text-[9.5px] text-[var(--cw-text-faint)]">
                {retrospect.totalRuns} 次运行
              </div>
            </div>

            <div className="rounded-xl border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)] px-2.5 py-2">
              <div className="text-[10px] text-[var(--cw-text-faint)]">并行加速比</div>
              <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--cw-text)]">
                {retrospect.parallelismRatio.toFixed(2)}×
              </div>
              <div className="text-[9.5px] text-[var(--cw-text-faint)]">
                工时 {formatDurationCompact(retrospect.totalWorkMs)} / 活跃{' '}
                {formatDurationCompact(retrospect.wallSpanMs)}
              </div>
            </div>

            <div className="rounded-xl border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)] px-2.5 py-2">
              <div className="text-[10px] text-[var(--cw-text-faint)]">上下文续接率</div>
              <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--cw-text)]">
                {retrospect.reuseRatePct}%
              </div>
              <div className="text-[9.5px] text-[var(--cw-text-faint)]">
                续接 {retrospect.followupCount} · 新派 {retrospect.spawnCount}
              </div>
            </div>

            <div className="rounded-xl border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)] px-2.5 py-2">
              <div className="text-[10px] text-[var(--cw-text-faint)]">渠道故障 / 协作阻断</div>
              <div
                className={`mt-0.5 font-mono text-[13px] font-semibold ${
                  (retrospect.infraFailureCount ?? 0) + (retrospect.collabBlockerCount ?? 0) > 0
                    ? (retrospect.collabBlockerCount ?? 0) > 0
                      ? 'text-amber-400'
                      : 'text-rose-400'
                    : 'text-emerald-400'
                }`}
              >
                {retrospect.infraFailureCount ?? 0}
                <span className="mx-1 font-sans text-[11px] font-normal text-[var(--cw-text-faint)]">
                  /
                </span>
                {retrospect.collabBlockerCount ?? 0}
              </div>
              <div className="text-[9.5px] text-[var(--cw-text-faint)]">
                渠道故障 {retrospect.infraFailureCount ?? 0} · 真实阻断{' '}
                {retrospect.collabBlockerCount ?? 0}
              </div>
            </div>
          </div>

          {/* Per-Role Breakdown */}
          {retrospect.roleStats.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)]/70 p-2.5">
              <div className="text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                各角色投入与沟通占比
              </div>
              <div className="space-y-1.5">
                {retrospect.roleStats.map((rs) => (
                  <div key={`${rs.roleId}-${rs.isPrimaryPmo}`} className="flex items-center gap-2 text-[11px]">
                    <MascotAvatar
                      avatarKey={rs.avatarKey}
                      accentColor={rs.accentColor}
                      size={18}
                    />
                    <span className="w-20 shrink-0 truncate font-medium text-[var(--cw-text)]">
                      {rs.roleName}
                    </span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--cw-surface)]">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.max(
                            rs.totalTokens > 0 ? 6 : 0,
                            rs.tokenSharePct
                          )}%`,
                          backgroundColor: rs.accentColor || '#38bdf8',
                        }}
                      />
                    </div>
                    <span className="w-16 shrink-0 text-right font-mono text-[10.5px] text-[var(--cw-text-muted)]">
                      {formatTokensShort(rs.totalTokens)}
                    </span>
                    <span className="hidden w-28 shrink-0 text-right text-[10px] text-[var(--cw-text-faint)] sm:inline">
                      {rs.sessionCount}会话 · {rs.messageCount}通信
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Automated Retrospect Insights */}
          <div className="space-y-1.5">
            {retrospect.insights.map((ins, i) => (
              <div
                key={i}
                className={`flex items-start gap-2 rounded-xl border px-2.5 py-2 text-[11px] ${
                  ins.level === 'warn'
                    ? 'border-amber-500/25 bg-amber-500/[0.07]'
                    : ins.level === 'good'
                      ? 'border-emerald-500/25 bg-emerald-500/[0.06]'
                      : 'border-[var(--cw-border)] bg-[var(--cw-card-soft)]'
                }`}
              >
                {ins.level === 'warn' ? (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                ) : ins.level === 'good' ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                ) : (
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[var(--cw-text)]">{ins.title}</div>
                  <div className="mt-0.5 leading-snug text-[var(--cw-text-muted)]">
                    {ins.detail}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Executable RSI (Recursive Self-Improvement) Proposals & Active Rules */}
          {((retrospect.rsiProposals?.length ?? 0) > 0 ||
            (retrospect.activeRsiRules?.length ?? 0) > 0) && (
            <div className="space-y-2 rounded-xl border border-violet-500/25 bg-violet-500/[0.05] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-violet-300">
                  <Dna className="h-3.5 w-3.5" />
                  平台调度自进化（RSI 闭环）
                </span>
                <span className="text-[10px] text-[var(--cw-text-faint)]">
                  基于真实遥测归因 · 一键落地至路由 / 记忆卡 / PMO 策略
                </span>
              </div>

              {(retrospect.rsiProposals?.length ?? 0) > 0 && (
                <div className="space-y-1.5">
                  {retrospect.rsiProposals!.map((prop) => {
                    const kindBadge =
                      prop.kind === 'engine_routing'
                        ? { label: '路由自愈', cls: 'bg-rose-500/15 text-rose-300 border-rose-500/25' }
                        : prop.kind === 'domain_memory'
                          ? { label: '记忆沉淀', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/25' }
                          : { label: '调度规则', cls: 'bg-violet-500/15 text-violet-300 border-violet-500/25' };
                    const isApplying = applyingRsiId === prop.id;
                    return (
                      <div
                        key={prop.id}
                        className="flex flex-wrap items-start justify-between gap-2.5 rounded-lg border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)]/90 px-2.5 py-2"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`rounded-full border px-1.5 py-0.2 text-[9.5px] font-medium ${kindBadge.cls}`}
                            >
                              {kindBadge.label}
                            </span>
                            <span className="text-[11px] font-medium text-[var(--cw-text)]">
                              {prop.title}
                            </span>
                            <span className="rounded bg-emerald-500/10 px-1.5 py-0.2 text-[9.5px] text-emerald-300">
                              {prop.impactLabel}
                            </span>
                          </div>
                          <div className="text-[10.5px] leading-snug text-[var(--cw-text-muted)]">
                            {prop.summary}
                          </div>
                          <div className="text-[9.5px] text-[var(--cw-text-faint)]">
                            依据：{prop.evidence}
                          </div>
                        </div>

                        <div className="shrink-0 self-center">
                          {prop.alreadyApplied ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2.5 py-1 text-[10px] font-medium text-emerald-300">
                              <Check className="h-3 w-3" />
                              已生效
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={isApplying || !effectiveProjectId}
                              onClick={() => void handleApplyProposal(prop)}
                              className="inline-flex items-center gap-1 rounded-full border border-violet-400/40 bg-violet-500/20 px-2.5 py-1 text-[10.5px] font-medium text-violet-100 transition hover:bg-violet-500/30 disabled:cursor-wait disabled:opacity-60"
                            >
                              <Sparkles className="h-3 w-3" />
                              {isApplying ? '应用中…' : '一键应用进化'}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {(retrospect.activeRsiRules?.length ?? 0) > 0 && (
                <div className="space-y-1 border-t border-[var(--cw-border)]/60 pt-2">
                  <div className="text-[10px] font-medium text-[var(--cw-text-faint)]">
                    本项目已沉淀的 PMO 进化规则（{retrospect.activeRsiRules!.filter((r) => r.enabled).length}/
                    {retrospect.activeRsiRules!.length} 生效中）
                  </div>
                  {retrospect.activeRsiRules!.map((rule) => (
                    <div
                      key={rule.id}
                      className="flex items-center justify-between gap-2 rounded-lg bg-[var(--cw-surface)]/70 px-2 py-1 text-[10.5px]"
                    >
                      <div className="min-w-0 flex-1">
                        <span
                          className={
                            rule.enabled
                              ? 'font-medium text-[var(--cw-text)]'
                              : 'text-[var(--cw-text-faint)] line-through'
                          }
                        >
                          {rule.title}
                        </span>
                        <span className="ml-1.5 text-[10px] text-[var(--cw-text-faint)]">
                          {rule.instruction}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={togglingRuleId === rule.id}
                          onClick={() => void handleToggleRule(rule.id, !rule.enabled)}
                          className={`rounded-full px-2 py-0.5 text-[9.5px] font-medium transition ${
                            rule.enabled
                              ? 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                              : 'bg-[var(--cw-surface-hover)] text-[var(--cw-text-faint)] hover:text-[var(--cw-text)]'
                          }`}
                        >
                          {rule.enabled ? '生效中' : '已暂停'}
                        </button>
                        <button
                          type="button"
                          disabled={togglingRuleId === rule.id}
                          onClick={() => void handleDeleteRule(rule.id)}
                          title="移除此规则"
                          className="rounded p-1 text-[var(--cw-text-faint)] transition hover:bg-rose-500/15 hover:text-rose-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Bottom Interactive Comms Inspector / Live Feed */}
      {(inspectedEvents.length > 0 || activeNode) && (
        <div className="border-t border-[var(--cw-border)]/70 bg-[var(--cw-surface)]/55 px-4 py-2.5 text-xs">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--cw-text-muted)]">
              {replayEvent ? (
                <span>
                  正在回放第 {(replayIndex ?? 0) + 1}/{events.length} 条协同信号
                </span>
              ) : activeEdge ? (
                <span className="inline-flex items-center gap-1">
                  <span className="text-[var(--cw-text)]">
                    {nodeById.get(activeEdge.fromSessionId)?.roleName}
                  </span>
                  <ArrowRight className="h-3 w-3 opacity-70" />
                  <span className="text-[var(--cw-text)]">
                    {nodeById.get(activeEdge.toSessionId)?.roleName}
                  </span>
                  <span className="text-[var(--cw-text-faint)]">
                    · 共 {activeEdge.events.length} 次信息传输
                  </span>
                </span>
              ) : activeNode ? (
                <span className="inline-flex items-center gap-1.5">
                  <span className="text-[var(--cw-text)]">{activeNode.roleName}</span>
                  <span className="text-[var(--cw-text-faint)]">的协同往来</span>
                </span>
              ) : (
                <span>最近协同脉络（点击任意连线或头像查看往来详情）</span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {activeNode && (
                <button
                  type="button"
                  onClick={() => onSelectSession(activeNode.sessionId)}
                  className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                >
                  <span>进入对话</span>
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              )}
              {activeEdge && (
                <button
                  type="button"
                  onClick={() =>
                    onSelectSession(
                      nodeById.get(activeEdge.toSessionId)?.isPrimaryPmo
                        ? activeEdge.fromSessionId
                        : activeEdge.toSessionId
                    )
                  }
                  className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                >
                  <span>看专才窗口</span>
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              )}
              {(selectedEdgeKey || selectedNodeId || replayIndex !== null) && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedEdgeKey(null);
                    setSelectedNodeId(null);
                    setReplayIndex(null);
                  }}
                  title="显示全部"
                  className="rounded-md p-1 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  {replayIndex !== null ? (
                    <RotateCcw className="h-3 w-3" />
                  ) : (
                    <X className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>
          </div>

          <div className="max-h-[124px] space-y-1 overflow-y-auto pr-0.5">
            {inspectedEvents.map((ev) => {
              const vis = getKindVisual(ev.kind);
              const fromName = nodeById.get(ev.fromSessionId)?.roleName ?? '成员';
              const toName = nodeById.get(ev.toSessionId)?.roleName ?? '成员';
              const edgeKey = `${ev.fromSessionId}->${ev.toSessionId}`;
              return (
                <button
                  key={ev.id}
                  type="button"
                  onClick={() => {
                    setReplayIndex(null);
                    setSelectedNodeId(null);
                    setSelectedEdgeKey(edgeKey);
                  }}
                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1 text-left transition hover:bg-[var(--cw-surface-hover)]"
                >
                  <span
                    className={`mt-0.5 shrink-0 rounded-full border px-1.5 py-0.2 text-[9.5px] font-medium ${vis.pillCls}`}
                  >
                    {ev.label}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--cw-text)]">
                      <span>{fromName}</span>
                      <ArrowRight className="h-2.5 w-2.5 text-[var(--cw-text-faint)]" />
                      <span>{toName}</span>
                    </span>
                    <span className="ml-2 text-[11px] text-[var(--cw-text-muted)]">
                      {ev.summary || '已同步消息'}
                    </span>
                  </span>
                  <span className="shrink-0 text-[10px] text-[var(--cw-text-faint)]">
                    {formatTimeAgo(ev.createdAt)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
