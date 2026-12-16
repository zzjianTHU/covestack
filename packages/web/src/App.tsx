import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Cpu, FolderGit2, MessageSquare, Palette, Plus, Radio, Rocket, Search, Settings2, Sparkles } from 'lucide-react';
import { useCoveStore } from './store/useCoveStore';
import { AmbientBackground } from './components/AmbientBackground';
import { AppearanceView } from './components/AppearanceView';
import { ChatWorkspace } from './components/ChatWorkspace';
import { DecisionModal } from './components/DecisionModal';
import { DeliveryProfileView } from './components/DeliveryProfileView';
import { EngineQuotaView } from './components/EngineQuotaView';
import { GoalStatusView } from './components/GoalStatusView';
import { HostedJobSpectator } from './components/HostedJobSpectator';
import { IdeaInbox } from './components/IdeaInbox';
import { MobilePwaShell } from './components/MobilePwaShell';
import { OnboardingWizardModal } from './components/OnboardingWizardModal';
import { PairConnectModal } from './components/PairConnectModal';
import { ProjectBoard } from './components/ProjectBoard';
import { ProjectTopBar } from './components/ProjectTopBar';
import { RemoteRelayView } from './components/RemoteRelayView';
import { ReportInboxPane } from './components/ReportInboxPane';
import { RightContextPane } from './components/RightContextPane';
import { RoleBadgeWall } from './components/RoleBadgeWall';
import { Sidebar } from './components/Sidebar';
import { SkillsView } from './components/SkillsView';

function useIsMobileViewport(): boolean {
  const check = () => {
    if (typeof window === 'undefined') return false;
    if (new URLSearchParams(window.location.search).get('mobile') === '1') return true;
    return window.matchMedia('(max-width: 767px)').matches;
  };
  const [isMobile, setIsMobile] = useState(check);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)');
    const onChange = () => setIsMobile(check());
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return isMobile;
}

export const App: React.FC = () => {
  const {
    theme,
    surfaceStyle,
    activeNav,
    setActiveNav,
    activeGoalOverviewId,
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
    activeHostId,
    bootstrap,
    connectWs,
  } = useCoveStore();
  const isMobilePwa = useIsMobileViewport();
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const isSettingsTab =
    activeNav === 'appearance' ||
    activeNav === 'engines' ||
    activeNav === 'skills' ||
    activeNav === 'delivery' ||
    activeNav === 'remote';

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    const disconnect = connectWs();
    return disconnect;
  }, [connectWs, activeHostId]);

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
          className="fixed top-0 left-20 z-30 h-7 w-[188px] select-none"
        />
      )}

      {isMobilePwa ? (
        <MobilePwaShell />
      ) : (
        <div className="relative z-10 flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <Sidebar />

          <main className="flex min-w-0 flex-1 overflow-hidden">
          {(activeNav === 'chat' || activeNav === 'board' || activeNav === 'ideas') && (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <ProjectTopBar />
              <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                {activeNav === 'chat' &&
                  (activeGoalOverviewId ? (
                    <GoalStatusView goalId={activeGoalOverviewId} />
                  ) : (
                    <>
                      <ChatWorkspace />
                      <ReportInboxPane />
                      <RightContextPane />
                    </>
                  ))}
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
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--cw-bg)]/80 backdrop-blur-md">
              <div
                data-tauri-drag-region
                className="flex shrink-0 items-center justify-between border-b border-[var(--cw-border)] bg-[var(--cw-surface)]/65 px-6 py-3 backdrop-blur-md"
              >
                <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--cw-text)]">
                  <Settings2 className="h-4 w-4 text-[var(--cw-text-muted)]" />
                  <span>设置</span>
                </span>
                <div className="flex items-center gap-2">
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
                    { id: 'appearance' as const, label: '外观主题', icon: <Palette className="h-3.5 w-3.5" /> },
                    { id: 'engines' as const, label: 'CLI 引擎', icon: <Cpu className="h-3.5 w-3.5" /> },
                    { id: 'skills' as const, label: '技能库', icon: <Sparkles className="h-3.5 w-3.5" /> },
                    { id: 'delivery' as const, label: '交付配置', icon: <Rocket className="h-3.5 w-3.5" /> },
                    { id: 'remote' as const, label: '远程与中继', icon: <Radio className="h-3.5 w-3.5" /> },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveNav(tab.id)}
                      className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition ${
                        activeNav === tab.id
                          ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)] shadow-sm'
                          : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <span className="shrink-0">{tab.icon}</span>
                      <span className="min-w-0 truncate text-xs font-medium">{tab.label}</span>
                    </button>
                  ))}
                </aside>

                <div className="min-w-0 flex-1 overflow-hidden">
                  {activeNav === 'appearance' && <AppearanceView />}
                  {activeNav === 'engines' && <EngineQuotaView />}
                  {activeNav === 'skills' && <SkillsView />}
                  {activeNav === 'delivery' && <DeliveryProfileView />}
                  {activeNav === 'remote' && <RemoteRelayView />}
                </div>
              </div>
            </div>
          )}
          </main>
        </div>
      )}

      <DecisionModal />
      <OnboardingWizardModal />
      <PairConnectModal />
      <HostedJobSpectator />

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
        <div className="cw-floating-pill fixed right-5 bottom-5 z-50 rounded-full px-4 py-1.5 text-xs font-medium shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
};
