import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Pencil,
  Save,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { MemoryDomain, ProjectDomainMemory } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';

const DOMAIN_TABS: Array<{ id: MemoryDomain; label: string }> = [
  { id: 'frontend', label: '前端' },
  { id: 'backend', label: '后端' },
  { id: 'qa', label: '测试' },
  { id: 'infra', label: '基建' },
  { id: 'general', label: '通用' },
];

function isPopulated(m?: ProjectDomainMemory): boolean {
  if (!m) return false;
  return Boolean(
    m.architecture.trim() ||
      m.keyFiles.length > 0 ||
      m.verifiedCommands.length > 0 ||
      m.pitfalls.length > 0
  );
}

function formatUpdatedAt(ts: number): string {
  if (!ts) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return '刚刚更新';
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h 前`;
  return `${Math.floor(diffHr / 24)}d 前`;
}

function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.replace(/^[-*•]\s*/, '').trim())
    .filter(Boolean);
}

export const DomainMemoryPanel: React.FC<{ projectId: string }> = ({ projectId }) => {
  const showToast = useCoveStore((s) => s.showToast);
  const [expanded, setExpanded] = useState(false);
  const [activeDomain, setActiveDomain] = useState<MemoryDomain>('frontend');
  const [memories, setMemories] = useState<ProjectDomainMemory[]>([]);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  const [draftArch, setDraftArch] = useState('');
  const [draftFiles, setDraftFiles] = useState('');
  const [draftCmds, setDraftCmds] = useState('');
  const [draftPitfalls, setDraftPitfalls] = useState('');

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setEditing(false);
    void api
      .getDomainMemories(projectId)
      .then((res) => {
        if (!cancelled) {
          setMemories(res.memories || []);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const byDomain = new Map(memories.map((m) => [m.domain, m]));
  const populatedCount = DOMAIN_TABS.filter((t) => isPopulated(byDomain.get(t.id))).length;
  const current = byDomain.get(activeDomain);

  const startEdit = () => {
    setDraftArch(current?.architecture ?? '');
    setDraftFiles((current?.keyFiles ?? []).join('\n'));
    setDraftCmds((current?.verifiedCommands ?? []).join('\n'));
    setDraftPitfalls((current?.pitfalls ?? []).join('\n'));
    setEditing(true);
  };

  const handleSave = async () => {
    if (!projectId) return;
    setSaving(true);
    try {
      const updated = await api.upsertDomainMemory(projectId, activeDomain, {
        architecture: draftArch,
        keyFiles: splitLines(draftFiles),
        verifiedCommands: splitLines(draftCmds),
        pitfalls: splitLines(draftPitfalls),
      });
      setMemories((prev) => [
        updated,
        ...prev.filter((x) => x.domain !== activeDomain),
      ]);
      setEditing(false);
      showToast('已保存领域记忆卡（新派专才首轮自动生效）');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    if (!projectId) return;
    setSaving(true);
    try {
      await api.deleteDomainMemory(projectId, activeDomain);
      setMemories((prev) => prev.filter((x) => x.domain !== activeDomain));
      setEditing(false);
      showToast('已清空该领域记忆卡');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清空失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="cw-soft-card p-3.5 text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--cw-text)]">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--cw-text-faint)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--cw-text-faint)]" />
          )}
          <BookOpen className="h-3.5 w-3.5 text-sky-400" />
          <span>领域记忆卡</span>
        </span>
        <span className="text-[10px] text-[var(--cw-text-faint)]">
          {populatedCount > 0 ? `已沉淀 ${populatedCount} 个领域` : '未沉淀'}
        </span>
      </button>

      {expanded && (
        <div className="mt-2.5 space-y-2.5 border-t border-[var(--cw-border)]/70 pt-2.5">
          {/* Domain Selector Tabs */}
          <div className="flex flex-wrap gap-1">
            {DOMAIN_TABS.map((tab) => {
              const hasContent = isPopulated(byDomain.get(tab.id));
              const isActive = activeDomain === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setActiveDomain(tab.id);
                    setEditing(false);
                  }}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] transition ${
                    isActive
                      ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                      : 'bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  <span>{tab.label}</span>
                  {hasContent && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  )}
                </button>
              );
            })}
          </div>

          {editing ? (
            <div className="space-y-2 text-[11px]">
              <div>
                <label className="mb-0.5 block text-[10px] text-[var(--cw-text-faint)]">
                  架构与目录速览（限 1200 字）
                </label>
                <textarea
                  rows={3}
                  value={draftArch}
                  onChange={(e) => setDraftArch(e.target.value)}
                  placeholder="例如：packages/web 使用 React 19 + Zustand..."
                  className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2 py-1.5 text-[11px] outline-none focus:border-sky-400"
                />
              </div>
              <div>
                <label className="mb-0.5 block text-[10px] text-[var(--cw-text-faint)]">
                  核心文件地图（每行 1 条，最多 20 条）
                </label>
                <textarea
                  rows={3}
                  value={draftFiles}
                  onChange={(e) => setDraftFiles(e.target.value)}
                  placeholder="packages/web/src/store/useCoveStore.ts：全局状态"
                  className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2 py-1.5 font-mono text-[10.5px] outline-none focus:border-sky-400"
                />
              </div>
              <div>
                <label className="mb-0.5 block text-[10px] text-[var(--cw-text-faint)]">
                  已验证命令（每行 1 条，最多 8 条）
                </label>
                <textarea
                  rows={2}
                  value={draftCmds}
                  onChange={(e) => setDraftCmds(e.target.value)}
                  placeholder="npm run typecheck --workspace=@coveworker/web"
                  className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2 py-1.5 font-mono text-[10.5px] outline-none focus:border-sky-400"
                />
              </div>
              <div>
                <label className="mb-0.5 block text-[10px] text-[var(--cw-text-faint)]">
                  踩坑与约束（每行 1 条，最多 12 条）
                </label>
                <textarea
                  rows={2}
                  value={draftPitfalls}
                  onChange={(e) => setDraftPitfalls(e.target.value)}
                  placeholder="沙箱内 rg 不可用，请用 grep；改 shared 后需先 build"
                  className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2 py-1.5 text-[11px] outline-none focus:border-sky-400"
                />
              </div>
              <div className="flex items-center justify-between pt-1">
                {isPopulated(current) ? (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleClear()}
                    className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[10.5px] text-rose-400 transition hover:bg-rose-500/10 disabled:opacity-50"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>清空</span>
                  </button>
                ) : (
                  <span />
                )}
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setEditing(false)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2 py-1 text-[10.5px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    <X className="h-3 w-3" />
                    <span>取消</span>
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSave()}
                    className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[10.5px] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                  >
                    <Save className="h-3 w-3" />
                    <span>{saving ? '保存中…' : '保存'}</span>
                  </button>
                </div>
              </div>
            </div>
          ) : isPopulated(current) && current ? (
            <div className="space-y-2 text-[11px]">
              <div className="flex items-center justify-between text-[10px] text-[var(--cw-text-faint)]">
                <span>{formatUpdatedAt(current.updatedAt)} · 首轮冷启动自动注入</span>
                <button
                  type="button"
                  onClick={startEdit}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <Pencil className="h-3 w-3" />
                  <span>编辑</span>
                </button>
              </div>

              {current.architecture.trim() && (
                <p className="whitespace-pre-wrap leading-relaxed text-[var(--cw-text-muted)]">
                  {current.architecture.trim()}
                </p>
              )}

              {current.keyFiles.length > 0 && (
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--cw-text-faint)]">
                    <FileCode2 className="h-3 w-3" />
                    <span>核心文件 ({current.keyFiles.length})</span>
                  </div>
                  <div className="space-y-0.5 pl-1 font-mono text-[10px] text-[var(--cw-text-muted)]">
                    {current.keyFiles.map((f, i) => (
                      <div key={i} className="truncate" title={f}>
                        · {f}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {current.verifiedCommands.length > 0 && (
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--cw-text-faint)]">
                    <Terminal className="h-3 w-3" />
                    <span>验证命令</span>
                  </div>
                  <div className="space-y-0.5">
                    {current.verifiedCommands.map((cmd, i) => (
                      <div
                        key={i}
                        className="truncate rounded-md bg-[var(--cw-surface)] px-1.5 py-0.5 font-mono text-[10px] text-emerald-400/90"
                        title={cmd}
                      >
                        {cmd}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {current.pitfalls.length > 0 && (
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-400/90">
                    <AlertTriangle className="h-3 w-3" />
                    <span>踩坑与约束</span>
                  </div>
                  <ul className="space-y-0.5 pl-1 text-[10.5px] text-[var(--cw-text-muted)]">
                    {current.pitfalls.map((p, i) => (
                      <li key={i} className="leading-snug">
                        · {p}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--cw-surface)]/70 px-2.5 py-2 text-[10.5px] text-[var(--cw-text-faint)]">
              <span>暂未沉淀该领域地图，专才探索时可自动更新或手动填写。</span>
              <button
                type="button"
                onClick={startEdit}
                className="shrink-0 rounded-lg border border-[var(--cw-border)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
              >
                填写
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
