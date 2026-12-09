import React, { useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  FolderOpen,
  Lightbulb,
  Plus,
  Sparkles,
} from 'lucide-react';
import type { IdeaStatus } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';

const STATUS_META: Record<IdeaStatus, { label: string; badge: string }> = {
  inbox: { label: '待整理', badge: 'bg-blue-500/15 text-blue-400' },
  scheduled: { label: '已排期', badge: 'bg-emerald-500/15 text-emerald-400' },
  merged: { label: '已并入现有目标', badge: 'bg-violet-500/15 text-violet-300' },
  conflict: { label: '与第一性原理冲突', badge: 'bg-rose-500/20 text-rose-400' },
  archived: { label: '已归档', badge: 'bg-slate-500/20 text-slate-400' },
};

export const IdeaInbox: React.FC = () => {
  const { projects, activeProjectId, ideas, goals, refreshBoard, setActiveNav, showToast } =
    useCoveStore();
  const activeProject = projects.find((p) => p.id === activeProjectId);
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState<'all' | IdeaStatus>('all');
  const [triaging, setTriaging] = useState(false);

  const goalMap = new Map(goals.map((g) => [g.id, g]));
  const inboxCount = ideas.filter((i) => i.status === 'inbox').length;

  const handleAdd = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!draft.trim()) return;
    await api.createIdea(activeProjectId, draft.trim());
    setDraft('');
    await refreshBoard();
    showToast('灵感已记录');
  };

  const handleTriage = async () => {
    setTriaging(true);
    try {
      const res = await api.triageIdeas(activeProjectId);
      await refreshBoard();
      showToast(
        `已归类 ${res.updatedIdeas.length} 条备忘，新增 ${res.createdGoals.length} 个开发目标`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '整理失败');
    } finally {
      setTriaging(false);
    }
  };

  const filtered = ideas.filter((i) => (filter === 'all' ? true : i.status === filter));

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cw-border)] px-8 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
              备忘池
            </h1>
            {activeProject && (
              <span
                title={activeProject.repoPath}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text-muted)]"
              >
                <FolderOpen className="h-3 w-3 shrink-0 text-[var(--cw-text-faint)]" />
                <span className="max-w-[220px] truncate">{activeProject.name}</span>
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--cw-text-muted)]">
            {activeProject
              ? `仅属于「${activeProject.name}」文件夹的独立备忘录，与其他工作区完全隔离，支持按本文件夹看板自动归类排期`
              : '每个文件夹独立拥有的专属备忘录，支持按当前看板优先级自动归类排期'}
          </p>
        </div>

        <button
          disabled={triaging || inboxCount === 0}
          onClick={() => void handleTriage()}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--cw-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-35"
        >
          <Sparkles className={`h-3.5 w-3.5 ${triaging ? 'animate-spin' : ''}`} />
          <span>自动归类排期 ({inboxCount})</span>
        </button>
      </header>

      <div className="flex-1 overflow-y-auto px-7 py-5">
        <div className="mx-auto max-w-4xl space-y-5">
          {/* Quick Capture Card */}
          <form onSubmit={handleAdd} className="cw-glass rounded-2xl p-4">
            <textarea
              rows={2}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleAdd();
                }
              }}
              placeholder={
                activeProject
                  ? `记录「${activeProject.name}」的想法或待办：例如「希望给每个工作树合并完自动发总结卡」或「把按钮圆角调柔和一点」（⌘+Enter 保存）`
                  : '想到什么随时记下来（⌘+Enter 保存）'
              }
              className="w-full resize-none bg-transparent text-[13.5px] leading-relaxed outline-none placeholder:text-[var(--cw-text-faint)]"
            />
            <div className="mt-2 flex justify-end">
              <button
                type="submit"
                disabled={!draft.trim()}
                className="inline-flex items-center gap-1 rounded-xl bg-[var(--cw-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--cw-bg)] disabled:opacity-30"
              >
                <Plus className="h-3.5 w-3.5" />
                存入备忘
              </button>
            </div>
          </form>

          {/* Filters */}
          <div className="flex flex-wrap gap-1.5 text-xs">
            {(
              [
                { id: 'all', label: '全部' },
                { id: 'inbox', label: '待整理' },
                { id: 'scheduled', label: '已排期' },
                { id: 'merged', label: '已合并' },
                { id: 'conflict', label: '原则冲突' },
                { id: 'archived', label: '已归档' },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                className={`rounded-full px-3 py-1 transition ${
                  filter === f.id
                    ? 'bg-[var(--cw-surface-strong)] font-medium ring-1 ring-[var(--cw-border-strong)]'
                    : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {/* Ideas List */}
          <div className="space-y-3">
            {filtered.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--cw-border)] py-10 text-center text-xs text-[var(--cw-text-faint)]">
                当前分类暂无灵感记录
              </div>
            ) : (
              filtered.map((idea) => {
                const meta = STATUS_META[idea.status];
                const linkedGoal = idea.linkedGoalId ? goalMap.get(idea.linkedGoalId) : undefined;
                return (
                  <div
                    key={idea.id}
                    className="cw-glass rounded-2xl p-4 transition hover:border-[var(--cw-border-strong)]"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <p className="text-[13.5px] leading-relaxed">{idea.content}</p>
                      <span
                        className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${meta.badge}`}
                      >
                        {meta.label}
                      </span>
                    </div>

                    {idea.conflictReason && (
                      <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{idea.conflictReason}</span>
                      </div>
                    )}

                    {idea.pmoNote && (
                      <div className="mt-2.5 text-xs text-[var(--cw-text-muted)]">
                        <span className="font-medium text-[var(--cw-text)]">PMO 评估：</span>
                        {idea.pmoNote}
                      </div>
                    )}

                    <div className="mt-3 flex items-center justify-between text-[11px] text-[var(--cw-text-faint)]">
                      {linkedGoal ? (
                        <button
                          onClick={() => setActiveNav('board')}
                          className="inline-flex items-center gap-1 text-blue-400 hover:underline"
                        >
                          关联目标：{linkedGoal.title}
                          <ArrowRight className="h-3 w-3" />
                        </button>
                      ) : (
                        <span>{new Date(idea.createdAt).toLocaleString()}</span>
                      )}

                      {idea.status !== 'archived' && (
                        <button
                          onClick={async () => {
                            await api.updateIdea(idea.id, { status: 'archived' });
                            await refreshBoard();
                          }}
                          className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                        >
                          <Archive className="h-3 w-3" />
                          归档
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
