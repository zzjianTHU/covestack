import { create } from 'zustand';
import {
  resolveDecisionTargetSession,
  type AppUpdateState,
  ChatAttachment,
  ChatMessage,
  CliSharePolicy,
  Decision,
  DeliveryRun,
  EngineConfig,
  Goal,
  GoalDependency,
  GoalTrack,
  Idea,
  LoopJob,
  NodeIdentityInfo,
  PeerWorkerConnection,
  PendingPairingRequest,
  PlanItem,
  PmoIncident,
  Project,
  ProjectRuleFile,
  QueuedChatMessage,
  QuotaWindowSummary,
  RelayConfig,
  RelayRuntimeStatus,
  RemoteChannelConfig,
  RemoteHostedJobInfo,
  Role,
  ServerWsEvent,
  Session,
  SessionReport,
  SkillDescriptor,
  SkillTier,
  SubagentTraceInfo,
  TaskRun,
  TraceStep,
  TrustedDeviceInfo,
  WorkerNodeInfo,
  WorktreeRecord,
} from '@coveworker/shared';
import { api } from '../lib/api';
import {
  getActiveHostId,
  listRemoteHosts,
  normalizeWsBase,
  type RemoteHostProfile,
  removeRemoteHost,
  saveRemoteHost,
  setActiveHostId,
  sharedRelayTunnel,
  subscribeRelayEvents,
} from '../lib/remote-hosts';

export type NavTab =
  | 'chat'
  | 'board'
  | 'ideas'
  | 'roles'
  | 'appearance'
  | 'skills'
  | 'engines'
  | 'delivery'
  | 'remote';
export type RightPaneTab = 'overview' | 'review' | 'side_ask';
export type SurfaceStyle = 'starship' | 'glass' | 'minimal';
export type GenieTheme = 'astronaut' | 'plush';
export const SCRATCH_PROJECT_ID = 'proj-scratch';

function readInitialSurfaceStyle(): SurfaceStyle {
  const saved = localStorage.getItem('covestack-surface-style');
  if (saved === 'glass' || saved === 'minimal' || saved === 'starship') {
    return saved;
  }
  return 'starship';
}

function formatUpdateApiError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : fallback;
  if (/404/.test(msg)) {
    return '当前运行的 Daemon 版本较旧，暂不支持自动更新接口，请重启本地 Daemon / CoveStack 后重试';
  }
  return msg;
}

export interface StreamingDraft {
  runId: string;
  sessionId: string;
  roleId: string;
  text: string;
  steps: TraceStep[];
  subagents: SubagentTraceInfo[];
  startedAt: number;
  tokensPerSec: number;
}

function upsertSubagentTrace(
  list: SubagentTraceInfo[],
  incoming: SubagentTraceInfo
): SubagentTraceInfo[] {
  const idx =
    incoming.status === 'running'
      ? list.findIndex((item) =>
          incoming.id
            ? item.id === incoming.id
            : !item.id &&
              item.role === incoming.role &&
              item.task === incoming.task &&
              item.status === 'running'
        )
      : list.findIndex((item) => {
          if (incoming.id && item.id === incoming.id) return true;
          if (item.status === 'running' && item.role === incoming.role) return true;
          return (
            item.role === incoming.role && (!incoming.task || item.task === incoming.task)
          );
        });

  if (idx === -1) {
    return [...list, incoming];
  }

  const prev = list[idx];
  const merged: SubagentTraceInfo = {
    ...prev,
    ...incoming,
    task: prev.task || incoming.task,
    typeName: prev.typeName || incoming.typeName,
  };
  return list.map((item, i) => (i === idx ? merged : item));
}

export interface GoalActivityEntry {
  roleId: string;
  label: string;
  updatedAt: number;
  previewText?: string;
}

interface CoveState {
  theme: 'dark' | 'light';
  surfaceStyle: SurfaceStyle;
  genieTheme: GenieTheme;
  activeNav: NavTab;
  rightPaneOpen: boolean;
  rightPaneTab: RightPaneTab;
  daemonOnline: boolean;
  loading: boolean;
  creatingSession: boolean;
  toast: string | null;

  projects: Project[];
  activeProjectId: string;
  roles: Role[];
  engines: EngineConfig[];
  quotas: QuotaWindowSummary[];
  workers: WorkerNodeInfo[];
  skills: SkillDescriptor[];
  ruleFiles: ProjectRuleFile[];

  goals: Goal[];
  dependencies: GoalDependency[];
  ideas: Idea[];
  decisions: Decision[];
  worktrees: WorktreeRecord[];
  activeRuns: TaskRun[];
  openIncidents: PmoIncident[];
  deliveryRuns: DeliveryRun[];
  channels: RemoteChannelConfig[];
  loops: LoopJob[];
  goalActivityByGoalId: Record<string, GoalActivityEntry>;

  sessions: Session[];
  scratchSessions: Session[];
  activeSessionId: string;
  activeGoalOverviewId: string | null;
  draftTask: {
    track: GoalTrack;
    parentGoalId?: string | null;
    targetProjectId: string | null;
  } | null;
  sideAskSessionId: string | null;
  messagesBySession: Record<string, ChatMessage[]>;
  streamingBySession: Record<string, StreamingDraft | null>;
  planBySession: Record<string, PlanItem[]>;
  queuedBySession: Record<string, QueuedChatMessage[]>;
  reportsBySession: Record<string, SessionReport[]>;
  unreadReportCounts: Record<string, number>;
  reportInboxOpen: boolean;
  reportInboxOpenSource: 'auto' | 'user';
  reportInboxAutoOpenSuppressed: boolean;
  highlightedMessageId: string | null;
  sendingSessionIds: Record<string, boolean>;
  compactingSessionIds: Record<string, boolean>;
  rotatingPmo: boolean;

  activeDecisionModal: Decision | null;
  editingRole: Role | null;
  creatingRole: boolean;
  setupWizardStep: 1 | 2 | null;
  appUpdate: AppUpdateState | null;
  pendingUpdateReload: boolean;
  lastNotifiedRemoteCommit: string | null;

  activeHostId: string;
  remoteHosts: RemoteHostProfile[];
  pairModalOpen: boolean;
  pairModalIntent: 'cli' | 'host';
  relayIdentity: NodeIdentityInfo | null;
  relayConfig: RelayConfig | null;
  relayRuntime: RelayRuntimeStatus | null;
  pendingPairingClaims: PendingPairingRequest[];
  trustedDevices: TrustedDeviceInfo[];
  sharePolicy: CliSharePolicy | null;
  peerWorkers: PeerWorkerConnection[];
  hostedJobs: RemoteHostedJobInfo[];
  hostedJobLogs: Record<string, { text: string; steps: TraceStep[] }>;
  spectatingRunId: string | null;

  setTheme: (t: 'dark' | 'light') => void;
  toggleTheme: () => void;
  setSurfaceStyle: (s: SurfaceStyle) => void;
  toggleSurfaceStyle: () => void;
  setGenieTheme: (t: GenieTheme) => void;
  toggleGenieTheme: () => void;
  setActiveNav: (tab: NavTab) => void;
  setRightPaneOpen: (open: boolean) => void;
  setRightPaneTab: (tab: RightPaneTab) => void;
  setSetupWizardStep: (step: 1 | 2 | null) => void;
  clearSessionPlan: (sessionId: string) => void;
  showToast: (msg: string) => void;

  setActiveDecisionModal: (d: Decision | null) => void;
  setReportInboxOpen: (open: boolean, source?: 'auto' | 'user' | 'outside') => void;
  jumpToMessage: (messageId: string) => void;
  refreshSessionReports: (sessionId: string) => Promise<void>;
  setEditingRole: (r: Role | null) => void;
  setCreatingRole: (v: boolean) => void;
  setPairModalOpen: (open: boolean) => void;
  openPairModal: (intent?: 'cli' | 'host') => void;
  setSpectatingRunId: (runId: string | null) => void;
  stopHostedJob: (runId: string) => Promise<void>;
  switchHost: (hostId: string) => Promise<void>;
  addRemoteHost: (profile: RemoteHostProfile) => Promise<void>;
  removeRemoteHostProfile: (id: string) => Promise<void>;
  refreshRelayState: () => Promise<void>;

  bootstrap: () => Promise<void>;
  selectProject: (projectId: string) => Promise<void>;
  refreshBoard: (projectId?: string) => Promise<void>;
  refreshSkills: (projectId?: string) => Promise<void>;
  updateSkillPolicy: (skillName: string, tier: SkillTier) => Promise<void>;
  resolveIncident: (incidentId: string) => Promise<void>;
  refreshEnginesAndQuota: () => Promise<void>;
  refreshRoles: () => Promise<void>;
  refreshUpdateState: () => Promise<void>;
  checkForUpdates: (silent?: boolean) => Promise<AppUpdateState | null>;
  applyAppUpdate: (autoStash?: boolean) => Promise<AppUpdateState | null>;
  updateAutoCheckConfig: (patch: {
    autoCheckEnabled?: boolean;
    checkIntervalMs?: number;
  }) => Promise<AppUpdateState | null>;
  updateProject: (
    projectId: string,
    body: { name?: string; repoPath?: string; defaultBranch?: string }
  ) => Promise<Project>;
  deleteProject: (projectId: string) => Promise<void>;
  selectSession: (sessionId: string) => Promise<void>;
  openGoalOverview: (goalId: string) => void;
  openPmoConsole: () => Promise<void>;
  openTaskCabin: (goalId: string) => Promise<void>;
  startDraftTask: (
    track?: GoalTrack,
    parentGoalId?: string | null,
    targetProjectId?: string | null
  ) => void;
  setDraftTaskTrack: (track: GoalTrack) => void;
  setDraftTaskTargetProject: (targetProjectId: string | null) => void;
  cancelDraftTask: () => void;
  submitDraftTask: (payload: {
    content: string;
    title?: string;
    roleId?: string;
    modelOverride?: string;
    effortOverride?: string;
    permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
    attachments?: ChatAttachment[];
  }) => Promise<void>;
  rotatePrimaryPmo: () => Promise<void>;
  summonTaskGenie: (goalId: string, roleId: string) => Promise<void>;
  handoffNextStage: (goalId: string) => Promise<void>;
  mergeWorktreeLocal: (worktreeId: string) => Promise<void>;
  createNewTaskSession: (goalId?: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  archiveSession: (sessionId: string, archived: boolean) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  cleanupEmptySessions: () => Promise<number>;
  ensureSideAskSession: () => Promise<string>;
  sendChat: (
    sessionId: string,
    payload: {
      content: string;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      attachments?: ChatAttachment[];
    }
  ) => Promise<void>;
  enqueueChat: (
    sessionId: string,
    payload: {
      content: string;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      attachments?: ChatAttachment[];
    }
  ) => Promise<void>;
  removeQueuedChat: (sessionId: string, queueId: string) => Promise<void>;
  steerChat: (
    sessionId: string,
    payload: {
      queueId?: string;
      content?: string;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      attachments?: ChatAttachment[];
    }
  ) => Promise<void>;
  compactSession: (sessionId: string) => Promise<void>;
  cancelSession: (sessionId: string) => Promise<void>;
  connectWs: () => () => void;
}

export const useCoveStore = create<CoveState>((set, get) => ({
  theme: (localStorage.getItem('cove-theme') as 'dark' | 'light') || 'light',
  surfaceStyle: readInitialSurfaceStyle(),
  genieTheme:
    localStorage.getItem('covestack-genie-theme') === 'plush' ? 'plush' : 'astronaut',
  activeNav: 'chat',
  rightPaneOpen: false,
  rightPaneTab: 'overview',
  daemonOnline: true,
  loading: true,
  creatingSession: false,
  toast: null,

  projects: [],
  activeProjectId: 'proj-coveworker',
  roles: [],
  engines: [],
  quotas: [],
  workers: [],
  skills: [],
  ruleFiles: [],

  goals: [],
  dependencies: [],
  ideas: [],
  decisions: [],
  worktrees: [],
  activeRuns: [],
  openIncidents: [],
  deliveryRuns: [],
  channels: [],
  loops: [],
  goalActivityByGoalId: {},

  sessions: [],
  scratchSessions: [],
  activeSessionId: 'sess-welcome',
  activeGoalOverviewId: null,
  draftTask: null,
  sideAskSessionId: null,
  messagesBySession: {},
  streamingBySession: {},
  planBySession: {},
  queuedBySession: {},
  reportsBySession: {},
  unreadReportCounts: {},
  reportInboxOpen: false,
  reportInboxOpenSource: 'user',
  reportInboxAutoOpenSuppressed: false,
  highlightedMessageId: null,
  sendingSessionIds: {},
  compactingSessionIds: {},
  rotatingPmo: false,

  activeDecisionModal: null,
  editingRole: null,
  creatingRole: false,
  setupWizardStep: null,
  appUpdate: null,
  pendingUpdateReload: false,
  lastNotifiedRemoteCommit: null,

  activeHostId: getActiveHostId(),
  remoteHosts: listRemoteHosts(),
  pairModalOpen:
    typeof window !== 'undefined' &&
    Boolean(new URLSearchParams(window.location.search).get('ticket')),
  pairModalIntent:
    typeof window !== 'undefined' &&
    Boolean(new URLSearchParams(window.location.search).get('ticket'))
      ? 'host'
      : 'cli',
  relayIdentity: null,
  relayConfig: null,
  relayRuntime: null,
  pendingPairingClaims: [],
  trustedDevices: [],
  sharePolicy: null,
  peerWorkers: [],
  hostedJobs: [],
  hostedJobLogs: {},
  spectatingRunId: null,

  setSetupWizardStep: (step) => set({ setupWizardStep: step }),

  setTheme: (t) => {
    localStorage.setItem('cove-theme', t);
    document.documentElement.setAttribute('data-theme', t);
    set({ theme: t });
  },
  toggleTheme: () => {
    const next = get().theme === 'dark' ? 'light' : 'dark';
    get().setTheme(next);
  },
  setSurfaceStyle: (s) => {
    localStorage.setItem('covestack-surface-style', s);
    document.documentElement.setAttribute('data-style', s);
    set({ surfaceStyle: s });
  },
  toggleSurfaceStyle: () => {
    const order: SurfaceStyle[] = ['starship', 'glass', 'minimal'];
    const idx = order.indexOf(get().surfaceStyle);
    const next = order[(idx + 1) % order.length];
    get().setSurfaceStyle(next);
  },
  setGenieTheme: (t) => {
    localStorage.setItem('covestack-genie-theme', t);
    document.documentElement.setAttribute('data-genie-theme', t);
    set({ genieTheme: t });
  },
  toggleGenieTheme: () => {
    const next: GenieTheme = get().genieTheme === 'astronaut' ? 'plush' : 'astronaut';
    get().setGenieTheme(next);
  },
  setActiveNav: (tab) => set({ activeNav: tab }),
  setRightPaneOpen: (open) =>
    set((s) => ({
      rightPaneOpen: open,
      reportInboxOpen: open ? false : s.reportInboxOpen,
    })),
  setRightPaneTab: (tab) => set({ rightPaneTab: tab, rightPaneOpen: true, reportInboxOpen: false }),
  clearSessionPlan: (sessionId) =>
    set((s) => {
      const next = { ...s.planBySession };
      delete next[sessionId];
      return { planBySession: next };
    }),
  showToast: (msg) => {
    set({ toast: msg });
    setTimeout(() => {
      if (get().toast === msg) set({ toast: null });
    }, 3200);
  },

  setActiveDecisionModal: (d) => set({ activeDecisionModal: d }),
  setReportInboxOpen: (open, source = 'user') =>
    set((s) => {
      if (open && source === 'auto' && s.rightPaneOpen) {
        return s;
      }
      return {
        reportInboxOpen: open,
        rightPaneOpen: open ? false : s.rightPaneOpen,
        reportInboxOpenSource: open ? (source === 'auto' ? 'auto' : 'user') : s.reportInboxOpenSource,
        reportInboxAutoOpenSuppressed:
          source === 'user' ? !open : s.reportInboxAutoOpenSuppressed,
      };
    }),
  jumpToMessage: (messageId) => {
    set({ highlightedMessageId: messageId });
    window.setTimeout(() => {
      if (get().highlightedMessageId === messageId) {
        set({ highlightedMessageId: null });
      }
    }, 2600);
  },
  refreshSessionReports: async (sessionId) => {
    if (!sessionId) return;
    try {
      const res = await api.getSessionReports(sessionId);
      set((s) => ({
        reportsBySession: { ...s.reportsBySession, [sessionId]: res.reports },
        unreadReportCounts: { ...s.unreadReportCounts, [sessionId]: res.unreadCount },
      }));
    } catch {
      // Ignore transient fetch errors
    }
  },
  setEditingRole: (r) => set({ editingRole: r }),
  setCreatingRole: (v) => set({ creatingRole: v }),
  setPairModalOpen: (open) => set({ pairModalOpen: open }),
  openPairModal: (intent = 'cli') => set({ pairModalOpen: true, pairModalIntent: intent }),
  setSpectatingRunId: (runId) => set({ spectatingRunId: runId }),
  stopHostedJob: async (runId) => {
    try {
      await api.stopHostedJob(runId);
      const hostedJobs = await api.getHostedJobs().catch(() => get().hostedJobs);
      set({ hostedJobs });
      get().showToast('已终止远端执行任务');
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '终止任务失败');
    }
  },

  refreshRelayState: async () => {
    const [statusRes, policyRes, peersRes, jobsRes] = await Promise.allSettled([
      api.getRelayStatus(),
      api.getSharePolicy(),
      api.getPeerWorkers(),
      api.getHostedJobs(),
    ]);
    const patch: Partial<CoveState> = {};
    if (statusRes.status === 'fulfilled') {
      patch.relayIdentity = statusRes.value.identity;
      patch.relayConfig = statusRes.value.config;
      patch.relayRuntime = statusRes.value.runtime;
      patch.pendingPairingClaims = statusRes.value.pendingClaims;
      patch.trustedDevices = statusRes.value.devices;
    }
    if (policyRes.status === 'fulfilled') {
      patch.sharePolicy = policyRes.value;
    }
    if (peersRes.status === 'fulfilled') {
      patch.peerWorkers = peersRes.value;
    }
    if (jobsRes.status === 'fulfilled') {
      patch.hostedJobs = jobsRes.value;
    }
    if (Object.keys(patch).length > 0) {
      set(patch);
    }
  },

  switchHost: async (hostId) => {
    sharedRelayTunnel.close();
    setActiveHostId(hostId);
    set({
      activeHostId: hostId || 'local',
      projects: [],
      goals: [],
      dependencies: [],
      ideas: [],
      decisions: [],
      worktrees: [],
      sessions: [],
      scratchSessions: [],
      messagesBySession: {},
      streamingBySession: {},
      planBySession: {},
      relayIdentity: null,
      relayConfig: null,
      relayRuntime: null,
      pendingPairingClaims: [],
      trustedDevices: [],
      sharePolicy: null,
      peerWorkers: [],
      hostedJobs: [],
      hostedJobLogs: {},
      spectatingRunId: null,
    });
    await get().bootstrap();
    const label =
      hostId === 'local'
        ? '已切换至本机工作台'
        : `已切换至远程节点：${get().remoteHosts.find((h) => h.id === hostId)?.name || '远程主机'}`;
    get().showToast(label);
  },

  addRemoteHost: async (profile) => {
    const next = saveRemoteHost(profile);
    set({ remoteHosts: next });
    await get().switchHost(profile.id);
  },

  removeRemoteHostProfile: async (id) => {
    const wasActive = get().activeHostId === id;
    const next = removeRemoteHost(id);
    set({ remoteHosts: next });
    if (wasActive) {
      await get().switchHost('local');
    }
  },

  bootstrap: async () => {
    document.documentElement.setAttribute('data-theme', get().theme);
    document.documentElement.setAttribute('data-style', get().surfaceStyle);
    document.documentElement.setAttribute('data-genie-theme', get().genieTheme);
    set({ loading: true });
    try {
      const [projects, roles, engines, quotas, workers, channels, appUpdate, scratchSessions] =
        await Promise.all([
          api.getProjects(),
          api.getRoles(),
          api.getEngines(),
          api.getQuota(),
          api.getWorkers(),
          api.getChannels(),
          api.getUpdateState().catch(() => null),
          api.getSessions(SCRATCH_PROJECT_ID).catch(() => []),
        ]);
      const currentId = get().activeProjectId;
      const savedId = localStorage.getItem('cove-active-project');
      const activeProjectId =
        (currentId && projects.some((p) => p.id === currentId) ? currentId : null) ||
        (savedId && projects.some((p) => p.id === savedId) ? savedId : null) ||
        projects[0]?.id ||
        'proj-coveworker';
      set({
        projects,
        activeProjectId,
        roles,
        engines,
        quotas,
        workers,
        channels,
        appUpdate,
        scratchSessions,
        daemonOnline: true,
      });
      await get().selectProject(activeProjectId);
      void get().refreshRelayState();
      if (typeof window !== 'undefined') {
        const sp = new URLSearchParams(window.location.search);
        const deepProject = sp.get('project');
        if (deepProject && projects.some((p) => p.id === deepProject) && deepProject !== activeProjectId) {
          await get().selectProject(deepProject);
        }
        const deepDecision = sp.get('decision');
        if (deepDecision) {
          const foundDec = get().decisions.find((d) => d.id === deepDecision);
          if (foundDec) {
            set({ activeDecisionModal: foundDec });
          }
        }
      }
    } catch (err) {
      set({ daemonOnline: false });
      get().showToast(err instanceof Error ? err.message : '连接 Daemon 失败');
    } finally {
      set({ loading: false });
    }
  },

  selectProject: async (projectId) => {
    localStorage.setItem('cove-active-project', projectId);
    set({ activeProjectId: projectId });
    const [board, sessions, deliveryRuns, skillScan, loops] = await Promise.all([
      api.getBoard(projectId),
      api.getSessions(projectId),
      api.getDeliveryRuns(projectId),
      api.getSkills(projectId).catch(() => ({ skills: [], ruleFiles: [] })),
      api.getLoops().catch(() => []),
    ]);

    const primaryPmo = sessions.find((s) => s.pmoRole === 'primary');
    const mainSessions = sessions.filter((s) => s.mode !== 'side_ask' && !s.archived);
    const fallbackMain = sessions.filter((s) => s.mode !== 'side_ask');
    const sideSession = sessions.find((s) => s.mode === 'side_ask' || s.pmoRole === 'side_ask') || null;
    const firstSessionId = primaryPmo?.id || mainSessions[0]?.id || fallbackMain[0]?.id || '';

    set((s) => ({
      projects: s.projects.map((p) => (p.id === board.project.id ? board.project : p)),
      goals: board.goals,
      dependencies: board.dependencies ?? [],
      ideas: board.ideas,
      decisions: board.decisions,
      worktrees: board.worktrees,
      activeRuns: board.activeRuns,
      openIncidents: board.openIncidents ?? [],
      unreadReportCounts: board.unreadReportCounts ?? {},
      deliveryRuns,
      sessions,
      skills: skillScan.skills,
      ruleFiles: skillScan.ruleFiles,
      loops,
      activeSessionId: firstSessionId,
      activeGoalOverviewId: null,
      draftTask: null,
      sideAskSessionId: sideSession?.id || null,
    }));

    if (firstSessionId) {
      const [msgs, queueRes, reportsRes] = await Promise.all([
        api.getMessages(firstSessionId),
        api.getSessionQueue(firstSessionId).catch(() => ({ items: [] as QueuedChatMessage[] })),
        api
          .getSessionReports(firstSessionId)
          .catch(() => ({ sessionId: firstSessionId, reports: [] as SessionReport[], unreadCount: 0 })),
      ]);
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [firstSessionId]: msgs },
        queuedBySession: { ...s.queuedBySession, [firstSessionId]: queueRes.items },
        reportsBySession: { ...s.reportsBySession, [firstSessionId]: reportsRes.reports },
        unreadReportCounts: {
          ...s.unreadReportCounts,
          [firstSessionId]: reportsRes.unreadCount,
        },
      }));
    }
    if (sideSession) {
      const sideMsgs = await api.getMessages(sideSession.id);
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [sideSession.id]: sideMsgs },
      }));
    }
  },

  refreshBoard: async (projectId) => {
    const pid = projectId || get().activeProjectId;
    if (!pid) return;
    const board = await api.getBoard(pid);
    set((s) => ({
      projects: s.projects.map((p) => (p.id === board.project.id ? board.project : p)),
      goals: board.goals,
      dependencies: board.dependencies ?? [],
      ideas: board.ideas,
      decisions: board.decisions,
      worktrees: board.worktrees,
      activeRuns: board.activeRuns,
      openIncidents: board.openIncidents ?? [],
      unreadReportCounts: board.unreadReportCounts ?? s.unreadReportCounts,
    }));
  },

  refreshEnginesAndQuota: async () => {
    const [engines, quotas, workers] = await Promise.all([
      api.getEngines(),
      api.getQuota(),
      api.getWorkers(),
    ]);
    set({ engines, quotas, workers });
  },

  refreshRoles: async () => {
    const roles = await api.getRoles();
    set({ roles });
  },

  refreshSkills: async (projectId) => {
    const pid = projectId || get().activeProjectId;
    if (!pid) return;
    const res = await api.getSkills(pid);
    set({ skills: res.skills, ruleFiles: res.ruleFiles });
  },

  updateSkillPolicy: async (skillName, tier) => {
    await api.updateSkillPolicy(skillName, tier);
    await get().refreshSkills();
    get().showToast(
      tier === 'base'
        ? `已将 /${skillName} 设为全局基础 Skill（所有 Genie 默认启用）`
        : `已将 /${skillName} 改为特殊专才 Skill（按 Genie 单独选配）`
    );
  },

  resolveIncident: async (incidentId) => {
    await api.updateIncidentStatus(incidentId, 'resolved');
    await get().refreshBoard();
    get().showToast('已将该专才异常标记为已处理');
  },

  updateProject: async (projectId, body) => {
    const updated = await api.updateProject(projectId, body);
    set((s) => ({
      projects: s.projects.map((p) => (p.id === updated.id ? updated : p)),
    }));
    await get().refreshSkills(projectId);
    return updated;
  },

  deleteProject: async (projectId) => {
    await api.deleteProject(projectId);
    const remaining = get().projects.filter((p) => p.id !== projectId);
    set({ projects: remaining });
    if (get().activeProjectId === projectId && remaining[0]) {
      await get().selectProject(remaining[0].id);
    }
  },

  selectSession: async (sessionId) => {
    set({
      activeSessionId: sessionId,
      activeGoalOverviewId: null,
      activeNav: 'chat',
      draftTask: null,
      reportInboxOpen: false,
    });
    const [msgs, queueRes, reportsRes] = await Promise.all([
      api.getMessages(sessionId),
      api.getSessionQueue(sessionId).catch(() => ({ items: [] as QueuedChatMessage[] })),
      api
        .getSessionReports(sessionId)
        .catch(() => ({ sessionId, reports: [] as SessionReport[], unreadCount: 0 })),
    ]);
    set((s) => ({
      messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
      queuedBySession: { ...s.queuedBySession, [sessionId]: queueRes.items },
      reportsBySession: { ...s.reportsBySession, [sessionId]: reportsRes.reports },
      unreadReportCounts: {
        ...s.unreadReportCounts,
        [sessionId]: reportsRes.unreadCount,
      },
    }));
  },

  openGoalOverview: (goalId) => {
    set({
      activeGoalOverviewId: goalId,
      activeNav: 'chat',
      draftTask: null,
      reportInboxOpen: false,
    });
  },

  openPmoConsole: async () => {
    const primary = get().sessions.find((s) => s.pmoRole === 'primary');
    if (primary) {
      await get().selectSession(primary.id);
      return;
    }
    const created = await api.createSession({
      projectId: get().activeProjectId,
      title: 'PMO 指挥台',
      mode: 'pmo_chat',
      pmoRole: 'primary',
      roleId: 'role-pmo',
    });
    set((s) => ({
      sessions: [created, ...s.sessions],
      activeSessionId: created.id,
      activeGoalOverviewId: null,
      activeNav: 'chat',
      draftTask: null,
    }));
  },

  openTaskCabin: async (goalId) => {
    const existingOverview =
      get().sessions.find((s) => s.goalId === goalId && s.pmoRole === 'task_overview') ||
      get().sessions.find((s) => s.goalId === goalId);
    if (existingOverview) {
      await get().selectSession(existingOverview.id);
      return;
    }
    const goal = get().goals.find((g) => g.id === goalId);
    const created = await api.createSession({
      projectId: get().activeProjectId,
      title: goal?.title || '任务舱',
      mode: 'pmo_chat',
      pmoRole: 'task_overview',
      roleId: goal?.assignedRoleId || 'role-pmo',
      goalId,
    });
    set((s) => ({
      sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
      activeSessionId: created.id,
      activeGoalOverviewId: null,
      activeNav: 'chat',
      draftTask: null,
      messagesBySession: {
        ...s.messagesBySession,
        [created.id]: s.messagesBySession[created.id] || [],
      },
    }));
  },

  startDraftTask: (track = 'main', parentGoalId = null, targetProjectId) => {
    const resolvedTarget =
      targetProjectId === undefined ? get().activeProjectId || null : targetProjectId;
    set({
      draftTask: { track, parentGoalId, targetProjectId: resolvedTarget },
      activeGoalOverviewId: null,
      activeNav: 'chat',
    });
  },

  setDraftTaskTrack: (track) => {
    set((s) => ({
      draftTask: s.draftTask
        ? { ...s.draftTask, track }
        : { track, parentGoalId: null, targetProjectId: get().activeProjectId || null },
    }));
  },

  setDraftTaskTargetProject: (targetProjectId) => {
    set((s) => ({
      draftTask: s.draftTask
        ? { ...s.draftTask, targetProjectId, parentGoalId: null }
        : { track: 'main', parentGoalId: null, targetProjectId },
    }));
  },

  cancelDraftTask: () => {
    set({ draftTask: null });
  },

  submitDraftTask: async (payload) => {
    const draft = get().draftTask;
    if (!draft) return;

    if (draft.targetProjectId === null) {
      const firstLine =
        payload.content
          .split('\n')
          .map((l) => l.trim())
          .find(Boolean) || '';
      const cleanTitle = firstLine.replace(/^#+\s*/, '').slice(0, 32) || '独立对话';
      const created = await api.createSession({
        projectId: SCRATCH_PROJECT_ID,
        title: cleanTitle,
        mode: 'pmo_chat',
        pmoRole: 'task_overview',
        roleId: payload.roleId || 'role-pmo',
        goalId: null,
      });
      set((s) => ({
        draftTask: null,
        activeSessionId: created.id,
        activeGoalOverviewId: null,
        activeNav: 'chat',
        scratchSessions: [created, ...s.scratchSessions.filter((x) => x.id !== created.id)],
        messagesBySession: { ...s.messagesBySession, [created.id]: [] },
      }));
      void get().sendChat(created.id, payload);
      return;
    }

    const targetPid = draft.targetProjectId;
    if (targetPid !== get().activeProjectId) {
      await get().selectProject(targetPid);
    }
    const beforeGoalIds = new Set(get().goals.map((g) => g.id));
    set((s) => ({
      sendingSessionIds: { ...s.sendingSessionIds, __draft__: true },
    }));
    try {
      const res = await api.launchTask(targetPid, {
        ...payload,
        track: draft.track,
        parentGoalId: draft.parentGoalId ?? null,
      });
      const [msgs, sessions] = await Promise.all([
        api.getMessages(res.session.id),
        api.getSessions(targetPid),
      ]);
      localStorage.setItem('cove-active-project', targetPid);
      set((s) => ({
        draftTask: null,
        activeProjectId: targetPid,
        activeSessionId: res.session.id,
        activeNav: 'chat',
        sessions,
        messagesBySession: { ...s.messagesBySession, [res.session.id]: msgs },
      }));
      await Promise.all([get().refreshBoard(targetPid), get().refreshEnginesAndQuota()]);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '启动新任务失败');
      await get().refreshBoard(targetPid).catch(() => {});
      const newestGoal = get().goals.find((g) => !beforeGoalIds.has(g.id));
      if (newestGoal) {
        const sessions = await api.getSessions(targetPid).catch(() => get().sessions);
        const overview = sessions.find(
          (s) => s.goalId === newestGoal.id && s.pmoRole === 'task_overview'
        );
        if (overview) {
          const msgs = await api.getMessages(overview.id).catch(() => []);
          set((s) => ({
            draftTask: null,
            activeSessionId: overview.id,
            activeNav: 'chat',
            sessions,
            messagesBySession: { ...s.messagesBySession, [overview.id]: msgs },
          }));
        }
      }
    } finally {
      set((s) => {
        const next = { ...s.sendingSessionIds };
        delete next.__draft__;
        return { sendingSessionIds: next };
      });
    }
  },

  rotatePrimaryPmo: async () => {
    const pid = get().activeProjectId;
    if (!pid || get().rotatingPmo) return;
    set({ rotatingPmo: true });
    get().showToast('正在由 Agent 生成交接备忘录并切换班次…');
    try {
      const res = await api.rotatePrimaryPmo(pid);
      const [msgs, sessions] = await Promise.all([
        api.getMessages(res.current.id),
        api.getSessions(pid),
      ]);
      set((s) => ({
        sessions,
        activeSessionId: res.current.id,
        activeNav: 'chat',
        draftTask: null,
        messagesBySession: { ...s.messagesBySession, [res.current.id]: msgs },
      }));
      get().showToast(
        res.summarySource === 'agent'
          ? '已由 Agent 生成交接备忘录并切至新 PMO 指挥台，首轮自动注入'
          : '已换班至新 PMO 指挥台，交接锚点将在首轮自动注入'
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : 'PMO 换班失败');
    } finally {
      set({ rotatingPmo: false });
    }
  },

  summonTaskGenie: async (goalId, roleId) => {
    try {
      const sess = await api.summonTaskGenie(goalId, roleId);
      set((s) => ({
        sessions: [sess, ...s.sessions.filter((x) => x.id !== sess.id)],
        activeSessionId: sess.id,
        activeNav: 'chat',
        draftTask: null,
      }));
      const msgs = await api.getMessages(sess.id);
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [sess.id]: msgs },
      }));
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '召唤 Genie 失败');
    }
  },

  handoffNextStage: async (goalId) => {
    try {
      const res = await api.handoffNextStage(goalId);
      const [msgs, sessions] = await Promise.all([
        api.getMessages(res.session.id),
        api.getSessions(get().activeProjectId),
      ]);
      set((s) => ({
        sessions,
        activeSessionId: res.session.id,
        messagesBySession: { ...s.messagesBySession, [res.session.id]: msgs },
      }));
      await Promise.all([get().refreshBoard(), get().refreshEnginesAndQuota()]);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '推进下一阶段失败');
    }
  },

  mergeWorktreeLocal: async (worktreeId) => {
    try {
      const res = await api.mergeWorktreeLocal(worktreeId);
      await get().refreshBoard();
      const pid = get().activeProjectId;
      const sessions = await api.getSessions(pid);
      set({ sessions });
      get().showToast(`已合并 ${res.mergedBranch} → ${res.targetBranch} (${res.commitSha})`);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : 'Worktree 合并失败');
    }
  },

  createNewTaskSession: async (goalId) => {
    if (get().creatingSession) return;
    set({ creatingSession: true });
    try {
      const created = await api.createSession({
        projectId: get().activeProjectId,
        title: '新任务',
        mode: 'pmo_chat',
        roleId: 'role-pmo',
        goalId: goalId ?? null,
      });
      set((s) => ({
        sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
        activeSessionId: created.id,
        activeNav: 'chat',
        messagesBySession: {
          ...s.messagesBySession,
          [created.id]: s.messagesBySession[created.id] || [],
        },
      }));
    } finally {
      set({ creatingSession: false });
    }
  },

  renameSession: async (sessionId, title) => {
    const updated = await api.updateSession(sessionId, { title });
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === updated.id ? updated : x)),
      scratchSessions: s.scratchSessions.map((x) => (x.id === updated.id ? updated : x)),
    }));
  },

  archiveSession: async (sessionId, archived) => {
    const updated = await api.updateSession(sessionId, { archived });
    set((s) => {
      const isScratch = updated.projectId === SCRATCH_PROJECT_ID;
      const nextSessions = isScratch
        ? s.sessions
        : s.sessions.map((x) => (x.id === updated.id ? updated : x));
      const nextScratch = isScratch
        ? s.scratchSessions.map((x) => (x.id === updated.id ? updated : x))
        : s.scratchSessions;
      let nextActiveId = s.activeSessionId;
      if (archived && s.activeSessionId === sessionId) {
        const nextCandidate = isScratch
          ? nextScratch.find((x) => !x.archived) ||
            nextSessions.find((x) => x.pmoRole === 'primary') ||
            nextSessions.find((x) => x.mode !== 'side_ask' && !x.archived)
          : nextSessions.find((x) => x.mode !== 'side_ask' && !x.archived);
        nextActiveId = nextCandidate?.id || '';
      }
      return {
        sessions: nextSessions,
        scratchSessions: nextScratch,
        activeSessionId: nextActiveId,
      };
    });
  },

  deleteSession: async (sessionId) => {
    await api.deleteSession(sessionId);
    set((s) => {
      const wasScratch = s.scratchSessions.some((x) => x.id === sessionId);
      const nextSessions = s.sessions.filter((x) => x.id !== sessionId);
      const nextScratch = s.scratchSessions.filter((x) => x.id !== sessionId);
      let nextActiveId = s.activeSessionId;
      if (s.activeSessionId === sessionId) {
        const nextCandidate = wasScratch
          ? nextScratch.find((x) => !x.archived) ||
            nextSessions.find((x) => x.pmoRole === 'primary') ||
            nextSessions.find((x) => x.mode !== 'side_ask' && !x.archived)
          : nextSessions.find((x) => x.mode !== 'side_ask' && !x.archived);
        nextActiveId = nextCandidate?.id || '';
      }
      return {
        sessions: nextSessions,
        scratchSessions: nextScratch,
        activeSessionId: nextActiveId,
      };
    });
  },

  cleanupEmptySessions: async () => {
    const pid = get().activeProjectId;
    if (!pid) return 0;
    const res = await api.cleanupEmptySessions(pid);
    if (res.deletedIds.length > 0) {
      const delSet = new Set(res.deletedIds);
      set((s) => {
        const nextSessions = s.sessions.filter((x) => !delSet.has(x.id));
        const nextActive = delSet.has(s.activeSessionId)
          ? nextSessions.find((x) => x.mode !== 'side_ask' && !x.archived)?.id || ''
          : s.activeSessionId;
        return {
          sessions: nextSessions,
          activeSessionId: nextActive,
        };
      });
    }
    return res.deletedIds.length;
  },

  ensureSideAskSession: async () => {
    const existing = get().sideAskSessionId;
    if (existing) return existing;
    const created = await api.createSession({
      projectId: get().activeProjectId,
      title: '侧边问',
      mode: 'side_ask',
      roleId: 'role-pmo',
    });
    set((s) => ({
      sideAskSessionId: created.id,
      sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
      messagesBySession: {
        ...s.messagesBySession,
        [created.id]: s.messagesBySession[created.id] || [],
      },
    }));
    return created.id;
  },

  sendChat: async (sessionId, payload) => {
    const now = Date.now();
    const optimisticId = `optimistic-${now}`;
    const optimisticMsg: ChatMessage = {
      id: optimisticId,
      sessionId,
      senderType: 'user',
      roleId: null,
      content: payload.content,
      collapsedTrace: null,
      mentions: [],
      metadata: {
        optimistic: true,
        ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
      },
      createdAt: now,
    };
    const pendingRoleId =
      payload.roleId || get().sessions.find((s) => s.id === sessionId)?.roleId || 'role-pmo';

    set((s) => ({
      sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: true },
      messagesBySession: {
        ...s.messagesBySession,
        [sessionId]: [...(s.messagesBySession[sessionId] || []), optimisticMsg],
      },
      streamingBySession: {
        ...s.streamingBySession,
        [sessionId]: {
          runId: '__pending__',
          sessionId,
          roleId: pendingRoleId,
          text: '',
          steps: [
            {
              id: `init-${now}`,
              kind: 'thinking',
              label: '正在分析请求与上下文',
              timestamp: now,
            },
          ],
          subagents: [],
          startedAt: now,
          tokensPerSec: 0,
        },
      },
    }));
    let asyncAccepted = false;
    try {
      const res = await api.sendChat(sessionId, { ...payload, async: true });
      if ('accepted' in res && res.accepted) {
        asyncAccepted = true;
        return;
      }
      const [msgs, sessions] = await Promise.all([
        api.getMessages(sessionId),
        api.getSessions(get().activeProjectId),
      ]);
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
        sessions,
        streamingBySession: { ...s.streamingBySession, [sessionId]: null },
      }));
      await Promise.all([get().refreshBoard(), get().refreshEnginesAndQuota()]);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '发送失败');
      const refreshedMsgs = await api.getMessages(sessionId).catch(() => null);
      set((s) => ({
        messagesBySession: {
          ...s.messagesBySession,
          [sessionId]:
            refreshedMsgs ??
            (s.messagesBySession[sessionId] || []).filter((m) => m.id !== optimisticId),
        },
        streamingBySession: { ...s.streamingBySession, [sessionId]: null },
      }));
    } finally {
      if (!asyncAccepted) {
        set((s) => ({
          sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
        }));
      }
    }
  },

  enqueueChat: async (sessionId, payload) => {
    try {
      const res = await api.enqueueChat(sessionId, payload);
      set((s) => ({
        queuedBySession: { ...s.queuedBySession, [sessionId]: res.items },
      }));
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '排队失败');
    }
  },

  removeQueuedChat: async (sessionId, queueId) => {
    try {
      const res = await api.removeQueuedChat(sessionId, queueId);
      set((s) => ({
        queuedBySession: { ...s.queuedBySession, [sessionId]: res.items },
      }));
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '移除排队消息失败');
    }
  },

  steerChat: async (sessionId, payload) => {
    try {
      await api.steerChat(sessionId, payload);
      get().showToast('已插队纠偏，正在切入新指令');
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '插队执行失败');
    }
  },

  compactSession: async (sessionId) => {
    if (!sessionId || get().compactingSessionIds[sessionId]) return;
    set((s) => ({
      compactingSessionIds: { ...s.compactingSessionIds, [sessionId]: true },
    }));
    get().showToast('正在由 Agent 提炼结构化上下文摘要…');
    try {
      const res = await api.compactSession(sessionId);
      const msgs = await api.getMessages(sessionId);
      set((s) => ({
        sessions: s.sessions.map((sess) => (sess.id === res.session.id ? res.session : sess)),
        scratchSessions: s.scratchSessions.map((sess) =>
          sess.id === res.session.id ? res.session : sess
        ),
        messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
      }));
      get().showToast(
        res.summarySource === 'agent'
          ? '已由 Agent 生成结构化压缩摘要，下一轮自动注入'
          : '已锚点压缩上下文，下一轮自动注入'
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '压缩上下文失败');
    } finally {
      set((s) => ({
        compactingSessionIds: { ...s.compactingSessionIds, [sessionId]: false },
      }));
    }
  },

  cancelSession: async (sessionId) => {
    await api.cancelSession(sessionId);
    set((s) => ({
      sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
      streamingBySession: { ...s.streamingBySession, [sessionId]: null },
    }));
    get().showToast('已停止当前任务');
  },

  refreshUpdateState: async () => {
    try {
      const update = await api.getUpdateState();
      set({ appUpdate: update });
    } catch {
      // ignore transient error
    }
  },

  checkForUpdates: async (silent = false) => {
    try {
      const update = await api.checkForUpdates();
      set({
        appUpdate: update,
        ...(update.hasUpdate && update.remoteCommit
          ? { lastNotifiedRemoteCommit: update.remoteCommit }
          : {}),
      });
      if (!silent) {
        if (update.phase === 'available') {
          get().showToast(`发现 GitHub 新版本（落后 ${update.behindCount} 个提交）`);
        } else if (update.phase === 'up_to_date') {
          get().showToast('当前已是最新版本');
        } else if (update.phase === 'error') {
          get().showToast(update.lastError || '检查更新失败');
        } else if (update.phase === 'unsupported') {
          get().showToast(update.lastError || '当前环境不支持自动更新');
        }
      }
      return update;
    } catch (err) {
      if (!silent) {
        get().showToast(formatUpdateApiError(err, '检查更新失败'));
      }
      return null;
    }
  },

  applyAppUpdate: async (autoStash = false) => {
    try {
      const update = await api.applyUpdate({ autoStash });
      set({
        appUpdate: update,
        ...(update.phase === 'restarting' ? { pendingUpdateReload: true } : {}),
      });
      return update;
    } catch (err) {
      get().showToast(formatUpdateApiError(err, '一键更新失败'));
      return null;
    }
  },

  updateAutoCheckConfig: async (patch) => {
    try {
      const update = await api.updateUpdaterConfig(patch);
      set({ appUpdate: update });
      get().showToast(
        update.autoCheckEnabled ? '已开启定时检测更新' : '已暂停定时检测更新'
      );
      return update;
    } catch (err) {
      get().showToast(formatUpdateApiError(err, '更新配置失败'));
      return null;
    }
  },

  connectWs: () => {
    const hostId = get().activeHostId;
    const remoteHost =
      hostId && hostId !== 'local'
        ? get().remoteHosts.find((h) => h.id === hostId) ?? null
        : null;

    const handleServerEvent = (event: ServerWsEvent) => {
      switch (event.type) {
            case 'run:delta': {
              const { runId, sessionId, goalId, roleId, delta } = event.payload;
              set((s) => {
                const prev = s.streamingBySession[sessionId];
                const isSameOrPending = Boolean(
                  prev && (prev.runId === runId || prev.runId === '__pending__')
                );
                const startedAt = isSameOrPending && prev ? prev.startedAt : Date.now();
                const text = (prev && prev.runId === runId ? prev.text : '') + delta;
                const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
                const tokensPerSec = Math.round((text.length * 0.65) / elapsedSec);
                const nextGoalActivity = goalId
                  ? {
                      ...s.goalActivityByGoalId,
                      [goalId]: {
                        roleId,
                        label: s.goalActivityByGoalId[goalId]?.label || '正在实时输出分析与代码',
                        updatedAt: Date.now(),
                        previewText: text.slice(-90).replace(/\s+/g, ' '),
                      },
                    }
                  : s.goalActivityByGoalId;
                return {
                  goalActivityByGoalId: nextGoalActivity,
                  streamingBySession: {
                    ...s.streamingBySession,
                    [sessionId]: {
                      runId,
                      sessionId,
                      roleId,
                      text,
                      steps: prev && prev.runId === runId ? prev.steps : [],
                      subagents: prev && prev.runId === runId ? prev.subagents : [],
                      startedAt,
                      tokensPerSec,
                    },
                  },
                };
              });
              break;
            }
            case 'run:trace': {
              const { runId, sessionId, goalId, roleId, step } = event.payload;
              set((s) => {
                const prev = s.streamingBySession[sessionId];
                const isSameRun = Boolean(prev && prev.runId === runId);
                const isPending = Boolean(prev && prev.runId === '__pending__');
                const base: StreamingDraft =
                  isSameRun && prev
                    ? prev
                    : {
                        runId,
                        sessionId,
                        roleId,
                        text: '',
                        steps: [],
                        subagents: [],
                        startedAt: isPending && prev ? prev.startedAt : Date.now(),
                        tokensPerSec: 0,
                      };
                const nextSubagents = step.subagent
                  ? upsertSubagentTrace(base.subagents, step.subagent)
                  : base.subagents;
                const nextGoalActivity = goalId
                  ? {
                      ...s.goalActivityByGoalId,
                      [goalId]: {
                        roleId,
                        label: step.label,
                        updatedAt: Date.now(),
                        previewText: step.detail,
                      },
                    }
                  : s.goalActivityByGoalId;
                return {
                  goalActivityByGoalId: nextGoalActivity,
                  streamingBySession: {
                    ...s.streamingBySession,
                    [sessionId]: {
                      ...base,
                      steps: [...base.steps, step],
                      subagents: nextSubagents,
                    },
                  },
                };
              });
              break;
            }
            case 'run:plan': {
              const { sessionId, items } = event.payload;
              set((s) => ({
                planBySession: {
                  ...s.planBySession,
                  [sessionId]: items,
                },
              }));
              break;
            }
            case 'message:created': {
              const { sessionId, messageId } = event.payload;
              if (
                sessionId === get().activeSessionId ||
                sessionId === get().sideAskSessionId
              ) {
                void api.getMessages(sessionId).then((msgs) => {
                  const created = msgs.find((m) => m.id === messageId);
                  const msgKind = String(
                    (created?.metadata as Record<string, unknown> | null)?.kind || ''
                  );
                  const shouldClearStream =
                    created?.senderType === 'role' ||
                    msgKind === 'subagent_error' ||
                    msgKind === 'chat_error' ||
                    msgKind === 'empty_reply_notice';
                  set((s) => ({
                    messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
                    ...(shouldClearStream
                      ? { streamingBySession: { ...s.streamingBySession, [sessionId]: null } }
                      : {}),
                  }));
                });
              }
              break;
            }
            case 'session:queue': {
              const { sessionId, items } = event.payload;
              set((s) => ({
                queuedBySession: {
                  ...s.queuedBySession,
                  [sessionId]: items,
                },
              }));
              break;
            }
            case 'session:reports': {
              const { sessionId, reports, unreadCount } = event.payload;
              set((s) => ({
                reportsBySession: {
                  ...s.reportsBySession,
                  [sessionId]: reports,
                },
                unreadReportCounts: {
                  ...s.unreadReportCounts,
                  [sessionId]: unreadCount,
                },
              }));
              break;
            }
            case 'session:updated': {
              const updated = event.payload.session;
              const isScratch = updated.projectId === SCRATCH_PROJECT_ID;
              if (!isScratch && updated.projectId !== get().activeProjectId) break;
              const wasRunning =
                Boolean(get().sendingSessionIds[updated.id]) ||
                Boolean(get().streamingBySession[updated.id]) ||
                (isScratch ? get().scratchSessions : get().sessions).some(
                  (x) => x.id === updated.id && x.status === 'running'
                );
              set((s) => ({
                ...(isScratch
                  ? {
                      scratchSessions: s.scratchSessions.some((x) => x.id === updated.id)
                        ? s.scratchSessions.map((x) => (x.id === updated.id ? updated : x))
                        : [updated, ...s.scratchSessions],
                    }
                  : {
                      sessions: s.sessions.some((x) => x.id === updated.id)
                        ? s.sessions.map((x) => (x.id === updated.id ? updated : x))
                        : [updated, ...s.sessions],
                    }),
                ...(updated.status !== 'running'
                  ? {
                      streamingBySession: { ...s.streamingBySession, [updated.id]: null },
                      sendingSessionIds: { ...s.sendingSessionIds, [updated.id]: false },
                    }
                  : {}),
              }));
              if (updated.status !== 'running' && wasRunning) {
                if (
                  updated.id === get().activeSessionId ||
                  updated.id === get().sideAskSessionId
                ) {
                  void api
                    .getMessages(updated.id)
                    .then((msgs) => {
                      set((s) => ({
                        messagesBySession: { ...s.messagesBySession, [updated.id]: msgs },
                      }));
                    })
                    .catch(() => {});
                }
                if (!isScratch) void get().refreshBoard();
                void get().refreshEnginesAndQuota();
              }
              break;
            }
            case 'decision:created': {
              const dec = event.payload.decision;
              if (dec.projectId === get().activeProjectId) {
                const state = get();
                const inChat = state.activeNav === 'chat';
                const targetSess = resolveDecisionTargetSession(dec, state.sessions, {
                  activeSessionId: state.activeSessionId,
                });
                const shouldAutoOpen =
                  inChat &&
                  !state.activeDecisionModal &&
                  Boolean(targetSess && targetSess.id === state.activeSessionId);
                set((s) => ({
                  decisions: [dec, ...s.decisions.filter((x) => x.id !== dec.id)],
                  ...(shouldAutoOpen ? { activeDecisionModal: dec } : {}),
                }));
                if (!shouldAutoOpen) {
                  get().showToast(`新待拍板：${dec.title}`);
                }
                void get().refreshBoard();
              }
              break;
            }
            case 'decision:resolved': {
              const dec = event.payload.decision;
              if (dec.projectId === get().activeProjectId) {
                set((s) => ({
                  decisions: [dec, ...s.decisions.filter((x) => x.id !== dec.id)],
                  activeDecisionModal:
                    s.activeDecisionModal?.id === dec.id && dec.status !== 'pending'
                      ? null
                      : s.activeDecisionModal,
                }));
                void get().refreshBoard();
              }
              break;
            }
            case 'board:updated':
            case 'idea:updated':
              if (
                !('projectId' in event.payload) ||
                event.payload.projectId === get().activeProjectId
              ) {
                void get().refreshBoard();
              }
              break;
            case 'quota:updated':
              set({ quotas: event.payload.quotas });
              break;
            case 'engine:health':
              set({ engines: event.payload.engines });
              break;
            case 'roles:updated':
              set({ roles: event.payload.roles });
              break;
            case 'worker:updated':
              set({ workers: event.payload.workers });
              break;
            case 'delivery:updated':
              if (event.payload.projectId === get().activeProjectId) {
                const run = event.payload.deliveryRun;
                set((s) => ({
                  deliveryRuns: s.deliveryRuns.some((r) => r.id === run.id)
                    ? s.deliveryRuns.map((r) => (r.id === run.id ? run : r))
                    : [run, ...s.deliveryRuns],
                }));
              }
              break;
            case 'channel:updated':
              set({ channels: event.payload.channels });
              break;
            case 'loop:updated':
              void api.getLoops().then((loops) => set({ loops })).catch(() => {});
              break;
            case 'system:update': {
              const update = event.payload.update;
              const prevNotified = get().lastNotifiedRemoteCommit;
              set({
                appUpdate: update,
                ...(update.phase === 'restarting' ? { pendingUpdateReload: true } : {}),
                ...(update.hasUpdate && update.remoteCommit
                  ? { lastNotifiedRemoteCommit: update.remoteCommit }
                  : {}),
              });
              if (
                update.hasUpdate &&
                update.remoteCommit &&
                update.remoteCommit !== prevNotified
              ) {
                get().showToast(
                  `检测到 GitHub 新版本（${update.remoteShortCommit || '新提交'}，落后 ${update.behindCount} 个提交）`
                );
              } else if (update.phase === 'updated') {
                get().showToast('CoveStack 已更新至最新版本');
              }
              break;
            }
            case 'run:status': {
              const run = event.payload.run;
              if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
                set((s) => {
                  const cur = s.streamingBySession[run.sessionId];
                  if (!cur || (cur.runId !== run.id && cur.runId !== '__pending__')) {
                    return {};
                  }
                  return {
                    streamingBySession: { ...s.streamingBySession, [run.sessionId]: null },
                  };
                });
              }
              void get().refreshBoard();
              break;
            }
            case 'relay:status':
              set({ relayRuntime: event.payload.status });
              break;
            case 'pairing:pending': {
              const claim = event.payload.claim;
              set((s) => ({
                pendingPairingClaims: [
                  claim,
                  ...s.pendingPairingClaims.filter((c) => c.claimId !== claim.claimId),
                ],
              }));
              get().showToast(`新设备请求配对：${claim.displayName}`);
              break;
            }
            case 'pairing:resolved': {
              const cid = event.payload.claimId;
              set((s) => ({
                pendingPairingClaims: s.pendingPairingClaims.filter((c) => c.claimId !== cid),
              }));
              break;
            }
            case 'device:updated':
              set({ trustedDevices: event.payload.devices });
              break;
            case 'peer_workers:updated':
              set({ peerWorkers: event.payload.peers });
              void api
                .getEngines()
                .then((engines) => set({ engines }))
                .catch(() => {});
              break;
            case 'remote_job:updated': {
              const incoming = event.payload.job;
              const prevExisting = get().hostedJobs.find((j) => j.runId === incoming.runId);
              set((s) => ({
                hostedJobs: [
                  incoming,
                  ...s.hostedJobs.filter((j) => j.runId !== incoming.runId),
                ].slice(0, 20),
              }));
              if (!prevExisting && incoming.status === 'running') {
                get().showToast(`远端调用：${incoming.callerName} · ${incoming.engineId}`);
              }
              break;
            }
            case 'remote_job:delta': {
              const { runId, delta, trace } = event.payload;
              set((s) => {
                const cur = s.hostedJobLogs[runId] ?? { text: '', steps: [] };
                const nextText = delta
                  ? (cur.text + delta).slice(-24_000)
                  : cur.text;
                const nextSteps = trace
                  ? [...cur.steps, trace].slice(-80)
                  : cur.steps;
                return {
                  hostedJobLogs: {
                    ...s.hostedJobLogs,
                    [runId]: { text: nextText, steps: nextSteps },
                  },
                };
              });
              break;
            }
          }
    };

    if (remoteHost?.mode === 'relay') {
      return subscribeRelayEvents({
        host: remoteHost,
        onOpen: () => set({ daemonOnline: true }),
        onClose: () => set({ daemonOnline: false }),
        onEvent: handleServerEvent,
        onRevoked: (reason) => {
          get().showToast(reason);
          void get().switchHost('local');
        },
      });
    }

    let closed = false;
    let hasDisconnected = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      if (remoteHost?.mode === 'direct' && remoteHost.directUrl) {
        const wsBase = normalizeWsBase(remoteHost.directUrl);
        ws = new WebSocket(`${wsBase}/ws?token=${encodeURIComponent(remoteHost.deviceToken)}`);
      } else {
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      }

      ws.onopen = () => {
        set({ daemonOnline: true });
        if (hasDisconnected) {
          hasDisconnected = false;
          if (get().pendingUpdateReload) {
            set({ pendingUpdateReload: false });
            setTimeout(() => window.location.reload(), 250);
            return;
          }
          set({ streamingBySession: {}, sendingSessionIds: {} });
          void get().selectProject(get().activeProjectId);
          void get().refreshUpdateState();
        }
      };
      ws.onclose = (ev) => {
        if (ev.code === 4001) {
          closed = true;
          get().showToast('当前远程设备权限已被吊销，已切回本机');
          void get().switchHost('local');
          return;
        }
        if (!closed) {
          hasDisconnected = true;
          set({ daemonOnline: false });
          reconnectTimer = setTimeout(connect, get().pendingUpdateReload ? 1200 : 2500);
        }
      };

      ws.onmessage = (ev) => {
        try {
          handleServerEvent(JSON.parse(String(ev.data)) as ServerWsEvent);
        } catch {
          // ignore malformed event
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  },
}));
