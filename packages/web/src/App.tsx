import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Cpu,
  FolderGit2,
  MessageSquare,
  PanelLeft,
  Plus,
  Rocket,
  Search,
  Settings2,
  Sparkles,
} from 'lucide-react';
import { api } from './lib/api';
import { useCoveStore } from './store/useCoveStore';
import { AmbientBackground } from './components/AmbientBackground';
import { AuthGateModal } from './components/AuthGateModal';
import { ChatWorkspace } from './components/ChatWorkspace';
import { CoopModal } from './components/CoopModal';
import { DecisionModal } from './components/DecisionModal';
import { DeliveryProfileView } from './components/DeliveryProfileView';
import { EngineQuotaView } from './components/EngineQuotaView';
import { GenieShareModal } from './components/GenieShareModal';
import { IdeaInbox } from './components/IdeaInbox';
import { OnboardingWizardModal } from './components/OnboardingWizardModal';
import { ProjectBoard } from './components/ProjectBoard';
import { RightContextPane } from './components/RightContextPane';
import { RoleBadgeWall } from './components/RoleBadgeWall';
import { Sidebar } from './components/Sidebar';
import { SkillsView } from './components/SkillsView';

export const App: React.FC = () => {
  const {
    theme,
    actor,
    authRequired,
    activeNav,
    setActiveNav,
    sessions,
    projects,
    activeProjectId,
    engines,
    loading,
    setSetupWizardStep,
    selectSession,
    selectProject,
    startDraftTask,
    toast,
    coopState,
    coopModalOpen,
    refreshCoopState,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    cmdPaletteOpen,
    setCmdPaletteOpen,
    bootstrap,
    connectWs,
  } = useCoveStore();
  const [cmdQuery, setCmdQuery] = useState('');
  const isMember = actor?.kind === 'member';
  const isSettingsTab =
    !isMember &&
    (activeNav === 'engines' || activeNav === 'skills' || activeNav === 'delivery');

  useEffect(() => {
    void bootstrap();
    const disconnect = connectWs();
    return disconnect;
  }, [bootstrap, connectWs]);

  useEffect(() => {
    if (loading || authRequired || isMember || engines.length === 0) return;
    if (!localStorage.getItem('covestack-onboarding-done')) {
      setSetupWizardStep(1);
    }
  }, [loading, authRequired, isMember, engines.length, setSetupWizardStep]);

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
        const next = !useCoveStore.getState().cmdPaletteOpen;
        setCmdPaletteOpen(next);
        setCmdQuery('');
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggleSidebarCollapsed();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        window.location.reload();
      } else if (e.key === 'Escape') {
        setCmdPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setCmdPaletteOpen, toggleSidebarCollapsed]);

  const cmdMatches = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    const activeSessions = sessions.filter((s) => !s.archived && s.mode !== 'side_ask');
    return {
      sessions: activeSessions
        .filter((s) => !q || s.title.toLowerCase().includes(q))
        .slice(0, 8),
      projects: projects
        .filter(
          (p) =>
            !q ||
            p.name.toLowerCase().includes(q) ||
            (p.repoPath || '').toLowerCase().includes(q)
        )
        .slice(0, 5),
    };
  }, [cmdQuery, sessions, projects]);

  const isTauriDesktop =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

  return (
    <div className="relative flex h-screen w-screen overflow-hidden text-[var(--cw-text)]">
      <AmbientBackground theme={theme} />
      {isTauriDesktop && (
        <div
          data-tauri-drag-region
          className="fixed top-0 right-28 left-20 z-30 h-7 select-none"
        />
      )}

      <div className="relative z-10 flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {!sidebarCollapsed && <Sidebar />}

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {sidebarCollapsed &&
            !(activeNav === 'chat' || (isMember && activeNav !== 'board')) && (
              <div
                data-tauri-drag-region
                className={`flex h-10 shrink-0 items-center justify-between border-b border-[var(--cw-border)] bg-[var(--cw-bg)] pr-4 ${
                  isTauriDesktop ? 'pl-20' : 'pl-3'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={toggleSidebarCollapsed}
                    title="展开侧边栏 (⌘B)"
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    <PanelLeft className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveNav('chat')}
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span>返回对话</span>
                  </button>
                </div>
              </div>
            )}

          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            {(activeNav === 'chat' ||
              (isMember && activeNav !== 'board')) && (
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
            {!isMember && activeNav === 'ideas' && (
              <div className="min-w-0 flex-1 overflow-hidden">
                <IdeaInbox />
              </div>
            )}
            {!isMember && activeNav === 'roles' && (
              <div className="min-w-0 flex-1 overflow-hidden">
                <RoleBadgeWall />
              </div>
            )}
            {isSettingsTab && (
              <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--cw-bg)]">
                <div
                  data-tauri-drag-region
                  className="flex shrink-0 items-center justify-between border-b border-[var(--cw-border)] px-6 py-3"
                >
                  <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--cw-text)]">
                    <Settings2 className="h-4 w-4 text-[var(--cw-text-muted)]" />
                    <span>设置</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveNav('chat')}
                    className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span>返回对话</span>
                  </button>
                </div>

                <div className="flex min-h-0 flex-1 overflow-hidden">
                  <aside className="w-48 shrink-0 space-y-1 border-r border-[var(--cw-border)] p-3">
                    {[
                      {
                        id: 'engines' as const,
                        label: '引擎与节点',
                        desc: 'API、订阅与好友共享',
                        icon: <Cpu className="h-3.5 w-3.5" />,
                      },
                      {
                        id: 'skills' as const,
                        label: '技能库',
                        desc: 'SKILL.md 与规则',
                        icon: <Sparkles className="h-3.5 w-3.5" />,
                      },
                      {
                        id: 'delivery' as const,
                        label: '交付配置',
                        desc: '一键合并与自动迭代',
                        icon: <Rocket className="h-3.5 w-3.5" />,
                      },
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
          </div>
        </main>
      </div>

      {!(activeNav === 'chat' || (isMember && activeNav !== 'board')) && <DecisionModal />}
      {!isMember && <OnboardingWizardModal />}
      {!isMember && <GenieShareModal />}
      {!isMember && <CoopModal />}
      <AuthGateModal />

      {!isMember &&
        !coopModalOpen &&
        coopState &&
        coopState.pendingApprovals.length > 0 && (
          <div className="cw-popover fixed top-10 right-5 z-50 w-96 space-y-2 rounded-2xl p-4 shadow-2xl">
            <div className="text-xs font-semibold text-[var(--cw-text)]">
              联机算力调用确认
            </div>
            {coopState.pendingApprovals.slice(0, 2).map((req) => (
              <div
                key={req.requestId}
                className="space-y-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3 text-xs"
              >
                <div className="text-[var(--cw-text)]">
                  <strong>{req.requesterName}</strong> 请求调用你的{' '}
                  <strong>{req.engineName}</strong> 执行隔离任务「{req.taskTitle}」
                </div>
                <div className="truncate text-[11px] text-[var(--cw-text-muted)]">
                  {req.promptPreview}
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      void api
                        .respondCoopApproval(req.requestId, false)
                        .then(() => refreshCoopState())
                    }
                    className="rounded-lg border border-[var(--cw-border)] px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    拒绝
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void api
                        .respondCoopApproval(req.requestId, true)
                        .then(() => refreshCoopState())
                    }
                    className="rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                  >
                    同意调用
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

      {cmdPaletteOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 pt-[14vh] backdrop-blur-sm"
          onClick={() => setCmdPaletteOpen(false)}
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
                  startDraftTask('main');
                  setActiveNav('chat');
                  setCmdPaletteOpen(false);
                }}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--cw-surface-hover)]"
              >
                <Plus className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                <span className="font-medium">新建分支任务</span>
              </button>

              {cmdMatches.sessions.length > 0 && (
                <div className="mt-2">
                  <div className="px-3 py-1 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                    会话
                  </div>
                  {cmdMatches.sessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => {
                        void selectSession(s.id);
                        setActiveNav('chat');
                        setCmdPaletteOpen(false);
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
                  <div className="px-3 py-1 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                    项目组
                  </div>
                  {cmdMatches.projects.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        if (p.id !== activeProjectId) void selectProject(p.id);
                        setCmdPaletteOpen(false);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition hover:bg-[var(--cw-surface-hover)]"
                    >
                      <span className="flex items-center gap-2.5 truncate">
                        <FolderGit2 className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                        <span className="truncate">{p.name}</span>
                      </span>
                      {p.id === activeProjectId && (
                        <span className="text-[10px] text-emerald-500">当前</span>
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
