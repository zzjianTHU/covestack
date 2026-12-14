import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  KanbanSquare,
  Laptop,
  Link2,
  MessageSquare,
  Radio,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { WorktreeDiff } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { ChatWorkspace } from './ChatWorkspace';

type MobileTab = 'chat' | 'decisions' | 'board';

export const MobilePwaShell: React.FC = () => {
  const {
    projects,
    activeProjectId,
    selectProject,
    goals,
    decisions,
    worktrees,
    daemonOnline,
    activeHostId,
    remoteHosts,
    switchHost,
    setPairModalOpen,
    refreshBoard,
    showToast,
  } = useCoveStore();

  const [tab, setTab] = useState<MobileTab>(() => {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      const t = sp.get('tab');
      if (t === 'decisions' || t === 'board' || t === 'chat') return t;
      if (sp.get('decision')) return 'decisions';
    }
    return 'chat';
  });
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [expandedDiffWtId, setExpandedDiffWtId] = useState<string | null>(null);
  const [diffByWt, setDiffByWt] = useState<Record<string, WorktreeDiff>>({});

  const pendingDecisions = decisions.filter((d) => d.status === 'pending');
  const activeHost =
    activeHostId !== 'local'
      ? remoteHosts.find((h) => h.id === activeHostId) ?? null
      : null;

  useEffect(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('decision')) {
      setTab('decisions');
    }
  }, [decisions.length]);

  const handleResolveDecision = async (
    decisionId: string,
    status: 'approved' | 'rejected'
  ) => {
    setResolvingId(decisionId);
    try {
      await api.resolveDecision(decisionId, { status });
      await refreshBoard();
      showToast(status === 'approved' ? '已批准放行' : '已驳回调整');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    } finally {
      setResolvingId(null);
    }
  };

  const toggleWorktreeDiff = async (wtId: string) => {
    if (expandedDiffWtId === wtId) {
      setExpandedDiffWtId(null);
      return;
    }
    setExpandedDiffWtId(wtId);
    if (!diffByWt[wtId]) {
      try {
        const diff = await api.getWorktreeDiff(wtId);
        setDiffByWt((prev) => ({ ...prev, [wtId]: diff }));
      } catch (err) {
        showToast(err instanceof Error ? err.message : '加载 Diff 失败');
      }
    }
  };

  const activeWorktrees = worktrees.filter((w) => w.status === 'active');

  return (
    <div className="relative z-10 flex h-screen w-screen flex-col overflow-hidden bg-[var(--cw-bg)] text-[var(--cw-text)]">
      {/* Mobile Top Bar */}
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--cw-border)] px-3 pt-[max(0.65rem,env(safe-area-inset-top))] pb-2.5 text-xs">
        <div className="relative flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setHostMenuOpen((v) => !v)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium"
          >
            <span
              className={`h-2 w-2 rounded-full ${
                daemonOnline ? 'bg-emerald-400' : 'bg-rose-400'
              }`}
            />
            {activeHost ? (
              <>
                <Radio className="h-3 w-3 text-sky-400" />
                <span className="max-w-[72px] truncate">{activeHost.name}</span>
              </>
            ) : (
              <>
                <Laptop className="h-3 w-3 text-[var(--cw-text-muted)]" />
                <span>本机</span>
              </>
            )}
          </button>

          {hostMenuOpen && (
            <div className="cw-popover absolute top-9 left-0 z-40 w-56 rounded-xl p-1.5 shadow-xl">
              <button
                type="button"
                onClick={() => {
                  setHostMenuOpen(false);
                  void switchHost('local');
                }}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs ${
                  activeHostId === 'local'
                    ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                    : 'hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <span>本机工作台</span>
                {activeHostId === 'local' && <Check className="h-3.5 w-3.5" />}
              </button>
              {remoteHosts.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => {
                    setHostMenuOpen(false);
                    void switchHost(h.id);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs ${
                    activeHostId === h.id
                      ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                      : 'hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  <span className="truncate">{h.name}</span>
                  {activeHostId === h.id && <Check className="h-3.5 w-3.5" />}
                </button>
              ))}
            </div>
          )}

          <select
            value={activeProjectId}
            onChange={(e) => void selectProject(e.target.value)}
            className="min-w-0 max-w-[160px] truncate rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-1 text-xs font-medium outline-none"
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={() => setPairModalOpen(true)}
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text-muted)]"
        >
          <Link2 className="h-3 w-3" />
          <span>联机</span>
        </button>
      </header>

      {/* Main Content */}
      <div className="min-h-0 flex-1 overflow-hidden">
        {tab === 'chat' && <ChatWorkspace />}

        {tab === 'decisions' && (
          <div className="h-full space-y-3 overflow-y-auto p-3.5 text-xs">
            {decisions.length === 0 ? (
              <div className="cw-glass rounded-2xl py-12 text-center text-[var(--cw-text-faint)]">
                当前暂无需要拍板的事项
              </div>
            ) : (
              decisions.map((dec) => {
                const isPending = dec.status === 'pending';
                return (
                  <div
                    key={dec.id}
                    className={`cw-glass rounded-2xl p-4 ${
                      isPending ? 'border-amber-500/40' : 'opacity-75'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-sm font-semibold text-[var(--cw-text)]">
                        {dec.title}
                      </span>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          isPending
                            ? 'bg-amber-500/15 text-amber-500'
                            : dec.status === 'approved'
                              ? 'bg-emerald-500/15 text-emerald-500'
                              : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]'
                        }`}
                      >
                        {isPending ? '待拍板' : dec.status === 'approved' ? '已批准' : dec.status}
                      </span>
                    </div>

                    <p className="mt-2 whitespace-pre-wrap text-[12px] leading-relaxed text-[var(--cw-text-muted)]">
                      {dec.summary}
                    </p>

                    {dec.recommendation && (
                      <div className="mt-2.5 rounded-xl bg-[var(--cw-card-soft)] px-3 py-2 text-[11px] text-[var(--cw-text)]">
                        建议：{dec.recommendation}
                      </div>
                    )}

                    {dec.diffPreview && (
                      <pre className="mt-2.5 max-h-40 overflow-auto rounded-xl border border-[var(--cw-border)] bg-black/50 p-2.5 font-mono text-[10.5px] text-slate-200">
                        {dec.diffPreview}
                      </pre>
                    )}

                    {isPending && (
                      <div className="mt-3 flex items-center gap-2">
                        <button
                          type="button"
                          disabled={resolvingId === dec.id}
                          onClick={() => void handleResolveDecision(dec.id, 'approved')}
                          className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 py-2 font-medium text-white disabled:opacity-50"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>批准放行</span>
                        </button>
                        <button
                          type="button"
                          disabled={resolvingId === dec.id}
                          onClick={() => void handleResolveDecision(dec.id, 'rejected')}
                          className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] py-2 font-medium text-[var(--cw-text)] disabled:opacity-50"
                        >
                          <X className="h-3.5 w-3.5" />
                          <span>驳回</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {tab === 'board' && (
          <div className="h-full space-y-4 overflow-y-auto p-3.5 text-xs">
            {/* Active Goals */}
            <div className="space-y-2">
              <div className="px-1 text-[11px] font-semibold text-[var(--cw-text-muted)]">
                项目目标 ({goals.length})
              </div>
              {goals.length === 0 ? (
                <div className="cw-glass rounded-2xl py-8 text-center text-[var(--cw-text-faint)]">
                  暂无目标
                </div>
              ) : (
                goals.map((g) => (
                  <div key={g.id} className="cw-glass rounded-xl p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--cw-text)]">{g.title}</span>
                      <span className="shrink-0 rounded-full bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                        {g.status}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Worktree Diffs */}
            <div className="space-y-2">
              <div className="px-1 text-[11px] font-semibold text-[var(--cw-text-muted)]">
                工作树改动 Diff ({activeWorktrees.length})
              </div>
              {activeWorktrees.length === 0 ? (
                <div className="cw-glass rounded-2xl py-6 text-center text-[var(--cw-text-faint)]">
                  当前无活跃分支改动
                </div>
              ) : (
                activeWorktrees.map((wt) => {
                  const open = expandedDiffWtId === wt.id;
                  const diff = diffByWt[wt.id];
                  return (
                    <div key={wt.id} className="cw-glass overflow-hidden rounded-xl">
                      <button
                        type="button"
                        onClick={() => void toggleWorktreeDiff(wt.id)}
                        className="flex w-full items-center justify-between px-3.5 py-2.5 text-left"
                      >
                        <span className="flex min-w-0 items-center gap-2 font-mono text-[11.5px]">
                          <GitBranch className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                          <span className="truncate">{wt.branchName}</span>
                        </span>
                        {open ? (
                          <ChevronDown className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
                        ) : (
                          <ChevronRight className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
                        )}
                      </button>
                      {open && (
                        <div className="border-t border-[var(--cw-border)] p-3">
                          {!diff ? (
                            <div className="text-[var(--cw-text-faint)]">加载 Diff 中...</div>
                          ) : (
                            <div className="space-y-1.5">
                              <div className="flex items-center justify-between text-[10.5px] text-[var(--cw-text-muted)]">
                                <span>{diff.filesChanged} 个文件改动</span>
                                <span className="font-mono">
                                  <span className="text-emerald-400">+{diff.insertions}</span>{' '}
                                  <span className="text-rose-400">-{diff.deletions}</span>
                                </span>
                              </div>
                              <pre className="max-h-64 overflow-auto rounded-lg bg-black/55 p-2.5 font-mono text-[10.5px] leading-relaxed text-slate-200">
                                {diff.diffText || diff.statusText || '暂无代码差异'}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>

      {/* Bottom 3-Tab Navigation */}
      <nav className="grid shrink-0 grid-cols-3 border-t border-[var(--cw-border)] bg-[var(--cw-surface)]/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-md">
        <button
          type="button"
          onClick={() => setTab('chat')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] transition ${
            tab === 'chat'
              ? 'font-semibold text-[var(--cw-text)]'
              : 'text-[var(--cw-text-muted)]'
          }`}
        >
          <MessageSquare className="h-4 w-4" />
          <span>PMO 对话</span>
        </button>

        <button
          type="button"
          onClick={() => setTab('decisions')}
          className={`relative flex flex-col items-center gap-1 py-2.5 text-[11px] transition ${
            tab === 'decisions'
              ? 'font-semibold text-[var(--cw-text)]'
              : 'text-[var(--cw-text-muted)]'
          }`}
        >
          <ShieldCheck className="h-4 w-4" />
          <span>待我拍板</span>
          {pendingDecisions.length > 0 && (
            <span className="absolute top-1.5 right-[26%] inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-amber-500 px-1 text-[9.5px] font-bold text-black">
              {pendingDecisions.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setTab('board')}
          className={`flex flex-col items-center gap-1 py-2.5 text-[11px] transition ${
            tab === 'board'
              ? 'font-semibold text-[var(--cw-text)]'
              : 'text-[var(--cw-text-muted)]'
          }`}
        >
          <KanbanSquare className="h-4 w-4" />
          <span>看板与 Diff</span>
        </button>
      </nav>
    </div>
  );
};
