import React, { useMemo, useState } from 'react';
import { FileCode2, FolderOpen, Globe, RefreshCw, Search, ShieldCheck, Sparkles, X } from 'lucide-react';
import type { ProjectRuleFile, SkillDescriptor, SkillTier } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';

export const SkillsView: React.FC = () => {
  const {
    skills,
    ruleFiles,
    roles,
    activeProjectId,
    projects,
    refreshSkills,
    updateSkillPolicy,
    showToast,
  } = useCoveStore();

  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | 'project' | 'global'>('all');
  const [tierFilter, setTierFilter] = useState<'all' | SkillTier>('all');
  const [scanning, setScanning] = useState(false);
  const [updatingTier, setUpdatingTier] = useState<string | null>(null);
  const [previewDoc, setPreviewDoc] = useState<{
    title: string;
    filePath: string;
    content: string;
  } | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId);

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      const tier: SkillTier = s.tier ?? 'specialized';
      if (scopeFilter !== 'all' && s.scope !== scopeFilter) return false;
      if (tierFilter !== 'all' && tier !== tierFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q)
      );
    });
  }, [skills, query, scopeFilter, tierFilter]);

  const baseSkillsCount = useMemo(
    () => skills.filter((s) => (s.tier ?? 'specialized') === 'base').length,
    [skills]
  );
  const specializedSkillsCount = skills.length - baseSkillsCount;

  const baseFilteredSkills = useMemo(
    () => filteredSkills.filter((s) => (s.tier ?? 'specialized') === 'base'),
    [filteredSkills]
  );
  const specializedFilteredSkills = useMemo(
    () => filteredSkills.filter((s) => (s.tier ?? 'specialized') !== 'base'),
    [filteredSkills]
  );

  const handleToggleTier = async (skill: SkillDescriptor, e: React.MouseEvent) => {
    e.stopPropagation();
    const currentTier: SkillTier = skill.tier ?? 'specialized';
    const nextTier: SkillTier = currentTier === 'base' ? 'specialized' : 'base';
    setUpdatingTier(skill.name);
    try {
      await updateSkillPolicy(skill.name, nextTier);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新 Skill 分类失败');
    } finally {
      setUpdatingTier(null);
    }
  };

  const handleRescan = async () => {
    setScanning(true);
    try {
      await refreshSkills();
      showToast('已重新扫描本机与项目级 CLI Skills');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '扫描失败');
    } finally {
      setScanning(false);
    }
  };

  const openSkillOrRule = async (title: string, filePath: string) => {
    setLoadingDoc(true);
    setPreviewDoc({ title, filePath, content: '读取中...' });
    try {
      const res = await api.getSkillContent(filePath, activeProjectId);
      setPreviewDoc({ title, filePath: res.filePath, content: res.content });
    } catch (err) {
      setPreviewDoc(null);
      showToast(err instanceof Error ? err.message : '无法读取文件');
    } finally {
      setLoadingDoc(false);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cw-border)] px-8 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
              技能库
            </h1>
            <span className="text-xs text-[var(--cw-text-faint)]">{skills.length} 项</span>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--cw-text-muted)]">
            自动扫描 ~/.agents / ~/.codex / ~/.claude / ~/.gemini 与项目本地目录（按需渐进注入）
          </p>
        </div>
        <button
          type="button"
          onClick={() => void handleRescan()}
          disabled={scanning}
          className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:cursor-wait disabled:text-[var(--cw-text-muted)]"
        >
          <RefreshCw className={`h-3.5 w-3.5 text-[var(--cw-text-muted)] ${scanning ? 'animate-spin' : ''}`} />
          <span>重新扫描</span>
        </button>
      </header>

      <div className="flex-1 overflow-y-auto px-7 py-5">
        <div className="mx-auto max-w-6xl space-y-6">
          {/* Active Project Context & Rule Files */}
          <section className="cw-glass rounded-2xl p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--cw-text)]">
                <FolderOpen className="h-4 w-4 text-[var(--cw-text-muted)]" />
                <span>当前项目规则文件</span>
                {activeProject && (
                  <span className="font-mono text-[11px] text-[var(--cw-text-faint)]">
                    {activeProject.repoPath}
                  </span>
                )}
              </div>
              <span className="inline-flex items-center gap-1 text-[11px] text-[var(--cw-text-muted)]">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                第一性原理优先于一切规则与 Skill
              </span>
            </div>

            {ruleFiles.length === 0 ? (
              <p className="text-xs text-[var(--cw-text-faint)]">
                当前项目根目录暂未发现 CLAUDE.md / AGENTS.md / GEMINI.md / .cursorrules。
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {ruleFiles.map((rf: ProjectRuleFile) => (
                  <button
                    key={rf.filePath}
                    type="button"
                    onClick={() => void openSkillOrRule(rf.name, rf.filePath)}
                    className="flex items-center gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-left text-xs transition hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    <FileCode2 className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                    <span className="font-mono font-medium">{rf.name}</span>
                    <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                      {Math.max(1, Math.round(rf.sizeBytes / 1024))} KB
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          {/* Search, Tier & Scope Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative min-w-[240px] flex-1 max-w-md">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cw-text-faint)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索 Skill 名称、描述或来源目录..."
                className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] py-2 pr-3 pl-8 text-xs outline-none focus:border-[var(--cw-accent)]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-1 text-xs">
                {(
                  [
                    { id: 'all', label: `全部分类 (${skills.length})` },
                    { id: 'base', label: `全局基础 (${baseSkillsCount})` },
                    { id: 'specialized', label: `特殊专才 (${specializedSkillsCount})` },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setTierFilter(tab.id)}
                    className={`rounded-lg px-2.5 py-1 transition ${
                      tierFilter === tab.id
                        ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-1 text-xs">
                {(
                  [
                    { id: 'all', label: `全部来源 (${skills.length})` },
                    {
                      id: 'project',
                      label: `项目级 (${skills.filter((s) => s.scope === 'project').length})`,
                    },
                    {
                      id: 'global',
                      label: `全局目录 (${skills.filter((s) => s.scope === 'global').length})`,
                    },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setScopeFilter(tab.id)}
                    className={`rounded-lg px-2.5 py-1 transition ${
                      scopeFilter === tab.id
                        ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Skills Grid (Grouped by Global Base vs Specialized) */}
          {filteredSkills.length === 0 ? (
            <div className="cw-glass flex flex-col items-center justify-center rounded-2xl py-16 text-center">
              <Sparkles className="mb-2 h-6 w-6 text-[var(--cw-text-faint)]" />
              <p className="text-sm font-medium text-[var(--cw-text)]">未匹配到相关 Skill</p>
              <p className="mt-1 text-xs text-[var(--cw-text-muted)]">
                可在 ~/.agents/skills、~/.codex/skills、~/.claude/skills 或项目 .agents/skills 下放置 SKILL.md
              </p>
            </div>
          ) : (
            <div className="space-y-6">
              {[
                {
                  key: 'base',
                  title: '全局基础 Skills（默认所有 Genie 自动拥有）',
                  subtitle: '如 Tabbit 浏览器、桌面 Computer Use、Subagent 协同等通用能力，全员默认注入无需逐个勾选',
                  items: baseFilteredSkills,
                  isBaseSection: true,
                },
                {
                  key: 'specialized',
                  title: '特殊专才 Skills（按 Genie 单独选配）',
                  subtitle: '面向特定岗位或专项工作流的技能，请在「Genies」工牌中按需绑定或聊天时 /点名触发',
                  items: specializedFilteredSkills,
                  isBaseSection: false,
                },
              ]
                .filter((section) => section.items.length > 0)
                .map((section) => (
                  <section key={section.key} className="space-y-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <div className="flex items-center gap-2">
                        {section.isBaseSection ? (
                          <Globe className="h-4 w-4 text-emerald-500" />
                        ) : (
                          <Sparkles className="h-4 w-4 text-[var(--cw-text-muted)]" />
                        )}
                        <h2 className="text-xs font-semibold text-[var(--cw-text)]">
                          {section.title}
                        </h2>
                        <span className="rounded-full bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)]">
                          {section.items.length}
                        </span>
                      </div>
                      <span className="text-[11px] text-[var(--cw-text-faint)]">
                        {section.subtitle}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                      {section.items.map((skill: SkillDescriptor) => {
                        const isBase = (skill.tier ?? 'specialized') === 'base';
                        const boundRoles = roles.filter((r) =>
                          (r.skillNames ?? []).includes(skill.name)
                        );
                        return (
                          <div
                            key={`${skill.source}:${skill.filePath}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => void openSkillOrRule(`/${skill.name}`, skill.filePath)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                void openSkillOrRule(`/${skill.name}`, skill.filePath);
                              }
                            }}
                            className={`cw-glass group flex cursor-pointer flex-col justify-between rounded-2xl p-4 text-left transition hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface-hover)] ${
                              isBase ? 'border-emerald-500/25' : ''
                            }`}
                          >
                            <div>
                              <div className="mb-2 flex items-center justify-between gap-2">
                                <span className="inline-flex items-center gap-1.5 font-mono text-[13px] font-semibold text-[var(--cw-text)]">
                                  {isBase ? (
                                    <Globe className="h-3.5 w-3.5 text-emerald-400" />
                                  ) : (
                                    <Sparkles className="h-3.5 w-3.5 text-amber-400" />
                                  )}
                                  /{skill.name}
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                      isBase
                                        ? 'bg-emerald-500/15 text-emerald-400'
                                        : 'bg-amber-500/12 text-amber-400'
                                    }`}
                                  >
                                    {isBase ? '全员默认' : '专才选配'}
                                  </span>
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                      skill.scope === 'project'
                                        ? 'bg-blue-500/15 text-blue-400'
                                        : 'bg-[var(--cw-surface-strong)] text-[var(--cw-text-muted)]'
                                    }`}
                                  >
                                    {skill.scope === 'project' ? '项目级' : '全局'}
                                  </span>
                                </div>
                              </div>
                              <p className="line-clamp-3 text-xs leading-relaxed text-[var(--cw-text-muted)]">
                                {skill.description}
                              </p>
                            </div>

                            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cw-border)]/70 pt-2.5 text-[10.5px]">
                              <span className="min-w-0 flex-1 truncate font-mono text-[var(--cw-text-faint)]">
                                {skill.source}
                              </span>
                              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                {!isBase &&
                                  boundRoles.map((r) => (
                                    <span
                                      key={r.id}
                                      className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                      style={{
                                        backgroundColor: `${r.accentColor}22`,
                                        color: 'var(--cw-text)',
                                      }}
                                    >
                                      {r.name}
                                    </span>
                                  ))}
                                <button
                                  type="button"
                                  disabled={updatingTier === skill.name}
                                  onClick={(e) => void handleToggleTier(skill, e)}
                                  className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)] disabled:opacity-50"
                                >
                                  {isBase ? '改为特殊技能' : '设为全局基础'}
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
            </div>
          )}
        </div>
      </div>

      {/* Skill / Rule File Viewer Modal */}
      {previewDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm">
          <div className="cw-glass flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--cw-border)] px-5 py-3.5">
              <div className="min-w-0">
                <h3 className="truncate font-mono text-sm font-semibold">{previewDoc.title}</h3>
                <p className="truncate font-mono text-[11px] text-[var(--cw-text-faint)]">
                  {previewDoc.filePath}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewDoc(null)}
                className="rounded-lg p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto bg-[var(--cw-bg)]/50 p-5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-[var(--cw-text)]">
              {loadingDoc ? '加载中...' : previewDoc.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
