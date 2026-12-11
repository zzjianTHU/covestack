import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Cpu, FolderGit2, MessageSquare, Moon, Plus, Rocket, Search, Settings2, Sparkles, Sun } from 'lucide-react';
import { useCoveStore } from './store/useCoveStore';
import { AmbientBackground } from './components/AmbientBackground';
import { ChatWorkspace } from './components/ChatWorkspace';
import { DecisionModal } from './components/DecisionModal';
import { DeliveryProfileView } from './components/DeliveryProfileView';
import { EngineQuotaView } from './components/EngineQuotaView';
import { IdeaInbox } from './components/IdeaInbox';
import { OnboardingWizardModal } from './components/OnboardingWizardModal';
import { ProjectBoard } from './components/ProjectBoard';
import { ProjectTopBar } from './components/ProjectTopBar';
import { RightContextPane } from './components/RightContextPane';
import { RoleBadgeWall } from './components/RoleBadgeWall';
import { Sidebar } from './components/Sidebar';
import { SkillsView } from './components/SkillsView';

export const App: React.FC = () => {
  const {
    theme,
    toggleTheme,
    surfaceStyle,
    setSurfaceStyle,
    activeNav,
    setActiveNav,
    sessions,
    scratchSessions,
    projects,
    activeProjectId,
    engines,
    loading,
    setSetupWizardStep,
    selectSession,
    selectProject,
    startDraftTask,
    toast,
    bootstrap,
    connectWs,
  } = useCoveStore();
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const isSettingsTab =
    activeNav === 'engines' || activeNav === 'skills' || activeNav === 'delivery';

  useEffect(() => {
    void bootstrap();
    const disconnect = connectWs();
    return disconnect;
  }, [bootstrap, connectWs]);

  useEffect(() => {
    if (loading || engines.length === 0) return;
    if (!localStorage.getItem('covestack-onboarding-done')) {
      setSetupWizardStep(1);
    }
  }, [loading, engines.length, setSetupWizardStep]);

  useEffect(() => {
    const tauriInvoke = (
      window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__?.invoke;
    if (tauriInvoke) {
      void tauriInvoke('set_window_theme', { theme }).catch(() => {});
    }
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
        setCmdQuery('');
      } else if (e.key === 'Escape') {
        setCmdOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const cmdMatches = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    const activeSessions = [
      ...sessions.filter((s) => !s.archived && s.mode !== 'side_ask'),
      ...scratchSessions.filter((s) => !s.archived),
    ];
    return {
      sessions: activeSessions
        .filter((s) => !q || s.title.toLowerCase().includes(q))
        .slice(0, 8),
      projects: projects
        .filter((p) => !q || p.name.toLowerCase().includes(q) || p.repoPath.toLowerCase().includes(q))
        .slice(0, 5),
    };
  }, [cmdQuery, sessions, scratchSessions, projects]);

  const isTauriDesktop =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

  return (
    <div className="relative flex h-screen w-screen overflow-hidden text-[var(--cw-text)]">
      <AmbientBackground theme={theme} surfaceStyle={surfaceStyle} />
      {isTauriDesktop && (
        <div
          data-tauri-drag-region
          className="fixed top-0 right-28 left-20 z-30 h-7 select-none"
        />
      )}

      <div className="relative z-10 flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <Sidebar />

        <main className="flex min-w-0 flex-1 overflow-hidden">
          {(activeNav === 'chat' || activeNav === 'board' || activeNav === 'ideas') && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <ProjectTopBar />
              <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                {activeNav === 'chat' && (
                  <>
                    <ChatWorkspace />
                    <RightContextPane />
                  </>
                )}
                {activeNav === 'board' && (
                  <div className="min-w-0 flex-1 overflow-hidden">
                    <ProjectBoard />
                  </div>
                )}
                {activeNav === 'ideas' && (
                  <div className="min-w-0 flex-1 overflow-hidden">
                    <IdeaInbox />
                  </div>
                )}
              </div>
            </div>
          )}
          {activeNav === 'roles' && (
            <div className="min-w-0 flex-1 overflow-hidden">
              <RoleBadgeWall />
            </div>
          )}
          {isSettingsTab && (
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--cw-bg)]">
              <div
                data-tauri-drag-region
                className="flex shrink-0 items-center justify-between border-b border-[var(--cw-border)] bg-[var(--cw-bg)] px-6 py-3"
              >
                <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--cw-text)]">
                  <Settings2 className="h-4 w-4 text-[var(--cw-text-muted)]" />
                  <span>设置</span>
                </span>
                <div className="flex items-center gap-2">
                  <div className="inline-flex items-center rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSurfaceStyle('glass')}
                      className={`rounded-full px-2.5 py-1 transition ${
                        surfaceStyle === 'glass'
                          ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                          : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      玻璃拟态
                    </button>
                    <button
                      type="button"
                      onClick={() => setSurfaceStyle('minimal')}
                      className={`rounded-full px-2.5 py-1 transition ${
                        surfaceStyle === 'minimal'
                          ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                          : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      极简黑白灰
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={toggleTheme}
                    title={theme === 'dark' ? '切换浅色' : '切换暗色'}
                    className="rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveNav('chat')}
                    className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span>返回对话</span>
                  </button>
                </div>
              </div>

              <div className="flex min-h-0 flex-1 overflow-hidden">
                <aside className="w-48 shrink-0 space-y-1 border-r border-[var(--cw-border)] p-3">
                  {[
                    { id: 'engines' as const, label: 'CLI 引擎', desc: '本机 CLI 与 API 分身', icon: <Cpu className="h-3.5 w-3.5" /> },
                    { id: 'skills' as const, label: '技能库', desc: 'SKILL.md 与规则', icon: <Sparkles className="h-3.5 w-3.5" /> },
                    { id: 'delivery' as const, label: '交付配置', desc: '一键合并与门禁', icon: <Rocket className="h-3.5 w-3.5" /> },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveNav(tab.id)}
                      className={`flex w-full items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition ${
                        activeNav === tab.id
                          ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)] shadow-sm'
                          : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <span className="mt-0.5 shrink-0">{tab.icon}</span>
                      <span className="min-w-0">
                        <div className="text-xs font-medium">{tab.label}</div>
                        <div className="mt-0.5 text-[10px] opacity-65">{tab.desc}</div>
                      </span>
                    </button>
                  ))}
                </aside>

                <div className="min-w-0 flex-1 overflow-hidden">
                  {activeNav === 'engines' && <EngineQuotaView />}
                  {activeNav === 'skills' && <SkillsView />}
                  {activeNav === 'delivery' && <DeliveryProfileView />}
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      <DecisionModal />
      <OnboardingWizardModal />

      {cmdOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 pt-[14vh] backdrop-blur-sm"
          onClick={() => setCmdOpen(false)}
        >
          <div
            className="cw-popover w-full max-w-lg overflow-hidden rounded-2xl shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 border-b border-[var(--cw-border)] px-4 py-3">
              <Search className="h-4 w-4 text-[var(--cw-text-muted)]" />
              <input
                autoFocus
                value={cmdQuery}
                onChange={(e) => setCmdQuery(e.target.value)}
                placeholder="快速切换会话、项目，或新建任务 (Esc 关闭)…"
                className="flex-1 bg-transparent text-sm outline-none placeholder:text-[var(--cw-text-faint)]"
              />
              <kbd className="rounded bg-[var(--cw-surface-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-faint)]">
                ⌘K
              </kbd>
            </div>
            <div className="max-h-80 overflow-y-auto p-2 text-xs">
              <button
                type="button"
                onClick={() => {
                  startDraftTask('main', null, activeProjectId);
                  setCmdOpen(false);
                }}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--cw-surface-hover)]"
              >
                <Plus className="h-3.5 w-3.5 text-sky-400" />
                <span className="font-medium">新对话 / 新任务</span>
              </button>

              {cmdMatches.sessions.length > 0 && (
                <div className="mt-2">
                  <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-[var(--cw-text-faint)]">
                    会话
                  </div>
                  {cmdMatches.sessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        void selectSession(s.id);
                        setActiveNav('chat');
                        setCmdOpen(false);
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--cw-surface-hover)]"
                    >
                      <MessageSquare className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                      <span className="truncate">{s.title}</span>
                    </button>
                  ))}
                </div>
              )}

              {cmdMatches.projects.length > 0 && (
                <div className="mt-2">
                  <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-[var(--cw-text-faint)]">
                    项目组
                  </div>
                  {cmdMatches.projects.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        if (p.id !== activeProjectId) void selectProject(p.id);
                        setCmdOpen(false);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--cw-surface-hover)]"
                    >
                      <span className="flex items-center gap-2.5 truncate">
                        <FolderGit2 className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                        <span className="truncate">{p.name}</span>
                      </span>
                      {p.id === activeProjectId && (
                        <span className="text-[10px] text-emerald-400">当前</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="cw-floating-pill fixed top-5 left-1/2 z-50 -translate-x-1/2 rounded-full px-4 py-1.5 text-xs font-medium">
          {toast}
        </div>
      )}
    </div>
  );
};
