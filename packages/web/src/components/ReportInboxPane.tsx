import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Inbox,
  Info,
  MessageSquare,
  Send,
  X,
} from 'lucide-react';
import type { SessionReport, SessionReportKind } from '@coveworker/shared';
import { useCoveStore } from '../store/useCoveStore';

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h 前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d 前`;
}

const KIND_META: Record<
  SessionReportKind,
  { label: string; dotClass: string; badgeClass: string }
> = {
  blocker: {
    label: '阻断',
    dotClass: 'bg-amber-500 ring-[3px] ring-amber-500/20',
    badgeClass: 'bg-amber-500/12 text-amber-500',
  },
  error: {
    label: '失败',
    dotClass: 'bg-rose-500 ring-[3px] ring-rose-500/20',
    badgeClass: 'bg-rose-500/12 text-rose-500',
  },
  completion: {
    label: '已完成',
    dotClass: 'bg-emerald-500 ring-[3px] ring-emerald-500/18',
    badgeClass: 'bg-emerald-500/12 text-emerald-500',
  },
  info: {
    label: '同步',
    dotClass: 'bg-sky-500 ring-[3px] ring-sky-500/18',
    badgeClass: 'bg-sky-500/12 text-sky-500',
  },
};

interface DigestingItem {
  report: SessionReport;
  exiting: boolean;
}

interface ReportInboxPanelBodyProps {
  sessionId: string;
  sessionLabel: string;
  openedBy: 'auto' | 'user';
  onClose: () => void;
  onAutoFold?: () => void;
}

const ReportInboxPanelBody: React.FC<ReportInboxPanelBodyProps> = ({
  sessionId,
  sessionLabel,
  openedBy,
  onClose,
  onAutoFold,
}) => {
  const {
    reportsBySession,
    goals,
    refreshSessionReports,
    openGoalOverview,
    selectSession,
    jumpToMessage,
    sendChat,
    showToast,
  } = useCoveStore();

  const [tab, setTab] = useState<'unread' | 'read'>('unread');
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [sendingReportId, setSendingReportId] = useState<string | null>(null);
  const [freshIds, setFreshIds] = useState<Record<string, boolean>>({});
  const [digestingItems, setDigestingItems] = useState<DigestingItem[]>([]);
  const [readTabBumpKey, setReadTabBumpKey] = useState(0);

  const prevUnreadMapRef = useRef<Map<string, SessionReport>>(new Map());
  const initializedRef = useRef(false);
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    initializedRef.current = false;
    prevUnreadMapRef.current = new Map();
    setDigestingItems([]);
    setFreshIds({});
    setExpandedIds({});
    void refreshSessionReports(sessionId);
  }, [sessionId, refreshSessionReports]);

  useEffect(() => {
    return () => {
      for (const t of timersRef.current) window.clearTimeout(t);
      timersRef.current = [];
    };
  }, []);

  const reports: SessionReport[] = reportsBySession[sessionId] || [];
  const unreadReports = reports.filter((r) => r.status === 'unread');
  const readReports = reports.filter((r) => r.status === 'read');

  // Detect newly arrived unread reports (enter animation) & newly digested reports (PMO read animation)
  useEffect(() => {
    const currentUnreadMap = new Map(unreadReports.map((r) => [r.id, r]));
    const readIdSet = new Set(readReports.map((r) => r.id));

    if (!initializedRef.current) {
      initializedRef.current = true;
      prevUnreadMapRef.current = currentUnreadMap;
      return;
    }

    const prevMap = prevUnreadMapRef.current;

    // 1. Newly arrived unread reports
    const arrivedIds: string[] = [];
    for (const id of currentUnreadMap.keys()) {
      if (!prevMap.has(id)) arrivedIds.push(id);
    }
    if (arrivedIds.length > 0) {
      setFreshIds((prev) => {
        const next = { ...prev };
        for (const id of arrivedIds) next[id] = true;
        return next;
      });
      const t = window.setTimeout(() => {
        setFreshIds((prev) => {
          const next = { ...prev };
          for (const id of arrivedIds) delete next[id];
          return next;
        });
      }, 900);
      timersRef.current.push(t);
    }

    // 2. Previously unread reports that just moved into 'read' (digested by PMO!)
    const newlyDigested: SessionReport[] = [];
    for (const [id, oldRep] of prevMap.entries()) {
      if (!currentUnreadMap.has(id) && readIdSet.has(id)) {
        newlyDigested.push(oldRep);
      }
    }

    if (newlyDigested.length > 0) {
      const digestedIds = new Set(newlyDigested.map((r) => r.id));
      setDigestingItems((prev) => [
        ...prev.filter((item) => !digestedIds.has(item.report.id)),
        ...newlyDigested.map((report) => ({ report, exiting: false })),
      ]);
      setReadTabBumpKey((k) => k + 1);

      const exitTimer = window.setTimeout(() => {
        setDigestingItems((prev) =>
          prev.map((item) =>
            digestedIds.has(item.report.id) ? { ...item, exiting: true } : item
          )
        );
      }, 560);
      const removeTimer = window.setTimeout(() => {
        setDigestingItems((prev) => prev.filter((item) => !digestedIds.has(item.report.id)));
        if (currentUnreadMap.size === 0 && openedBy === 'auto' && tab === 'unread') {
          onAutoFold?.();
        }
      }, 900);
      timersRef.current.push(exitTimer, removeTimer);
    }

    prevUnreadMapRef.current = currentUnreadMap;
  }, [unreadReports, readReports, openedBy, tab, onAutoFold]);

  const handleHandToCoordinator = async (report: SessionReport) => {
    if (sendingReportId) return;
    setSendingReportId(report.id);
    try {
      const refBits = [
        report.goalId ? `goalId=${report.goalId}` : '',
        report.sourceSessionId ? `childSessionId=${report.sourceSessionId}` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const prompt = `请立即查看并处理这条未读专才汇报：${report.roleName}（${KIND_META[report.kind].label}）${refBits ? ` [${refBits}]` : ''}——${report.summary}`;
      await sendChat(sessionId, { content: prompt });
    } catch (err) {
      showToast(err instanceof Error ? err.message : '发送给负责人失败');
    } finally {
      setSendingReportId(null);
    }
  };

  const renderReportCard = (
    rep: SessionReport,
    opts?: { digesting?: boolean; exiting?: boolean; fresh?: boolean }
  ) => {
    const meta = KIND_META[rep.kind] || KIND_META.info;
    const isUnread = rep.status === 'unread' && !opts?.digesting;
    const expanded = Boolean(expandedIds[rep.id]);
    const goalTitle = rep.goalId ? goals.find((g) => g.id === rep.goalId)?.title : undefined;
    const hasMoreDetail = Boolean(rep.detail && rep.detail.trim() !== rep.summary.trim());

    return (
      <div
        key={rep.id}
        className={`rounded-xl border p-2.5 transition ${
          opts?.exiting
            ? 'cw-report-digesting cw-report-exit'
            : opts?.digesting
              ? 'cw-report-digesting'
              : opts?.fresh
                ? 'cw-report-enter'
                : ''
        } ${
          isUnread
            ? rep.kind === 'error'
              ? 'border-rose-500/30 bg-rose-500/[0.04]'
              : rep.kind === 'blocker'
                ? 'border-amber-500/30 bg-amber-500/[0.04]'
                : 'border-[var(--cw-border-strong)] bg-[var(--cw-surface)]'
            : 'border-[var(--cw-border)]/80 bg-[var(--cw-card-soft)]/70'
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {opts?.digesting ? (
              <span className="cw-badge-pop inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400">
                <Check className="h-2.5 w-2.5" strokeWidth={2.6} />
              </span>
            ) : isUnread ? (
              <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dotClass}`} />
            ) : rep.kind === 'error' ? (
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400/75" />
            ) : rep.kind === 'blocker' ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400/75" />
            ) : rep.kind === 'completion' ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500/75" />
            ) : (
              <Info className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" />
            )}
            <span className="truncate text-[12px] font-medium text-[var(--cw-text)]">
              {rep.roleName}
            </span>
            <span
              className={`shrink-0 rounded-full px-1.5 py-0.2 text-[9.5px] font-medium ${meta.badgeClass}`}
            >
              {meta.label}
            </span>
            {opts?.digesting && (
              <span className="cw-badge-pop shrink-0 rounded-full bg-emerald-500/18 px-1.5 py-0.2 text-[9.5px] font-medium text-emerald-400">
                {sessionLabel}已读取
              </span>
            )}
          </div>
          <span className="shrink-0 font-mono text-[10px] text-[var(--cw-text-faint)]">
            {formatRelativeTime(rep.createdAt)}
          </span>
        </div>

        {goalTitle && (
          <div className="mt-1 truncate text-[10.5px] text-[var(--cw-text-faint)]">
            任务：{goalTitle}
          </div>
        )}

        <p
          className={`mt-1.5 text-[11.5px] leading-relaxed ${
            isUnread ? 'text-[var(--cw-text)]/90' : 'text-[var(--cw-text-muted)]'
          } ${!expanded ? 'line-clamp-3' : 'whitespace-pre-wrap'}`}
        >
          {rep.summary}
        </p>

        {expanded && hasMoreDetail && rep.detail && (
          <div className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-2 text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
            {rep.detail}
          </div>
        )}

        {!opts?.digesting && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
            <div className="flex items-center gap-1.5">
              {(hasMoreDetail || rep.summary.length > 110) && (
                <button
                  type="button"
                  onClick={() =>
                    setExpandedIds((prev) => ({ ...prev, [rep.id]: !prev[rep.id] }))
                  }
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  {expanded ? (
                    <>
                      <ChevronDown className="h-3 w-3" />
                      <span>收起</span>
                    </>
                  ) : (
                    <>
                      <ChevronRight className="h-3 w-3" />
                      <span>详情</span>
                    </>
                  )}
                </button>
              )}

              {(rep.sourceSessionId || rep.goalId) && (
                <button
                  type="button"
                  onClick={() => {
                    if (rep.sourceSessionId) {
                      void selectSession(rep.sourceSessionId);
                    } else if (rep.goalId) {
                      openGoalOverview(rep.goalId);
                    }
                  }}
                  className="inline-flex items-center gap-0.5 rounded-md border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <span>{rep.sourceSessionId ? '查看子会话' : '查看任务'}</span>
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-1">
              {isUnread ? (
                <button
                  type="button"
                  disabled={sendingReportId === rep.id}
                  onClick={() => void handleHandToCoordinator(rep)}
                  className="inline-flex items-center gap-1 rounded-md bg-blue-500/15 px-2 py-0.5 text-[10.5px] font-medium text-blue-500 transition hover:bg-blue-500/25 disabled:opacity-50"
                >
                  <Send className="h-2.5 w-2.5" />
                  <span>立即交给{sessionLabel}</span>
                </button>
              ) : rep.consumedByMessageId ? (
                <button
                  type="button"
                  onClick={() => jumpToMessage(rep.consumedByMessageId!)}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <MessageSquare className="h-3 w-3" />
                  <span>定位回复</span>
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>
    );
  };

  const unreadListCount = unreadReports.length + digestingItems.length;

  return (
    <div className="cw-floating-drawer flex min-h-0 max-h-full w-full flex-col overflow-hidden rounded-[20px]">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--cw-border)] px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--cw-text)]">
            <Inbox className="h-3.5 w-3.5 shrink-0 text-[var(--cw-accent)]" />
            <span>汇报箱</span>
            {unreadReports.length > 0 && (
              <span
                key={`hdr-${unreadReports.length}`}
                className="cw-badge-pop rounded-full bg-blue-500/15 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-blue-500"
              >
                {unreadReports.length} 待处理
              </span>
            )}
          </div>
          <div className="mt-0.5 truncate text-[10.5px] text-[var(--cw-text-faint)]">
            {unreadReports.length > 0
              ? `等待${sessionLabel}读取消化，吸收后自动归入「已读」`
              : `子 Agent 完工或遇阻断时自动汇入`}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          title="收起汇报栏（后续新汇报不再自动展开，点击顶部按钮恢复）"
          className="shrink-0 rounded-full p-1 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Tabs: Unread first, Read archived separately */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--cw-border)]/70 px-3.5 py-1.5 text-[11px]">
        <div className="inline-flex rounded-full bg-[var(--cw-card-soft)] p-0.5">
          <button
            type="button"
            onClick={() => setTab('unread')}
            className={`rounded-full px-2.5 py-0.5 transition ${
              tab === 'unread'
                ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
            }`}
          >
            未处理 ({unreadReports.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('read')}
            className={`rounded-full px-2.5 py-0.5 transition ${
              tab === 'read'
                ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
            }`}
          >
            <span
              key={readTabBumpKey}
              className={readTabBumpKey > 0 ? 'cw-badge-pop inline-block' : ''}
            >
              已读 ({readReports.length})
            </span>
          </button>
        </div>
        {tab === 'unread' && unreadReports.length > 0 && (
          <span className="truncate text-[10.5px] text-[var(--cw-text-faint)]">
            自动唤醒后同步吸收
          </span>
        )}
      </div>

      {/* Report List */}
      <div className="min-h-0 flex-auto space-y-2 overflow-y-auto p-3 text-xs">
        {tab === 'unread' ? (
          unreadListCount === 0 ? (
            <div className="flex flex-col items-center justify-center py-8 text-center text-[var(--cw-text-faint)]">
              <CheckCircle2 className="mb-2 h-6 w-6 text-emerald-500/45" />
              <div className="text-[12px] font-medium text-[var(--cw-text-muted)]">
                暂无未处理汇报
              </div>
              <div className="mt-0.5 text-[11px]">
                {readReports.length > 0
                  ? `已有 ${readReports.length} 条历史汇报被${sessionLabel}吸收`
                  : '专才完成任务或遇到阻断时会第一时间出现在这里'}
              </div>
              {readReports.length > 0 && (
                <button
                  type="button"
                  onClick={() => setTab('read')}
                  className="mt-3 inline-flex items-center gap-1 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1 text-[11px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                >
                  <span>查看 {readReports.length} 条已读记录</span>
                  <ChevronRight className="h-3 w-3" />
                </button>
              )}
            </div>
          ) : (
            <>
              {digestingItems.map(({ report, exiting }) =>
                renderReportCard(report, { digesting: true, exiting })
              )}
              {unreadReports.map((rep) =>
                renderReportCard(rep, { fresh: Boolean(freshIds[rep.id]) })
              )}
            </>
          )
        ) : readReports.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-8 text-center text-[var(--cw-text-faint)]">
            <Inbox className="mb-2 h-6 w-6 opacity-40" />
            <div className="text-[12px] font-medium text-[var(--cw-text-muted)]">
              暂无已读归档
            </div>
            <div className="mt-0.5 text-[11px]">
              被{sessionLabel}读取消化的汇报会自动收纳到这里
            </div>
          </div>
        ) : (
          readReports.map((rep) => renderReportCard(rep))
        )}
      </div>
    </div>
  );
};

export const ReportInboxPane: React.FC = () => {
  const {
    activeNav,
    sessions,
    scratchSessions,
    activeSessionId,
    activeGoalOverviewId,
    draftTask,
    reportInboxOpen,
    reportInboxOpenSource,
    setReportInboxOpen,
  } = useCoveStore();

  if (!reportInboxOpen || activeNav !== 'chat' || draftTask || activeGoalOverviewId) {
    return null;
  }

  const isScratch = scratchSessions.some((s) => s.id === activeSessionId);
  if (isScratch) return null;

  const session = sessions.find((s) => s.id === activeSessionId);
  if (!session || (session.pmoRole !== 'primary' && session.pmoRole !== 'task_overview')) {
    return null;
  }

  return (
    <aside
      data-testid="report-inbox-pane"
      className="cw-dock-panel-in flex h-full w-[324px] max-w-[40vw] shrink-0 flex-col justify-start overflow-hidden py-3 pr-3 pl-1 lg:w-[348px] xl:w-[368px]"
    >
      <ReportInboxPanelBody
        sessionId={session.id}
        sessionLabel={session.pmoRole === 'primary' ? 'PMO' : '当前负责人'}
        openedBy={reportInboxOpenSource}
        onClose={() => setReportInboxOpen(false, 'user')}
        onAutoFold={() => setReportInboxOpen(false, 'auto')}
      />
    </aside>
  );
};
