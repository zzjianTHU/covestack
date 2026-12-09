import { create } from 'zustand';
import type {
  ActorIdentity,
  AppUpdateState,
  ChatAttachment,
  ChatMessage,
  CoopRoomState,
  Decision,
  DeliveryRun,
  DiffLineAnnotation,
  EngineConfig,
  ExecNode,
  Goal,
  GoalDependency,
  GoalTrack,
  Idea,
  LoopJob,
  PlanItem,
  PmoIncident,
  Project,
  ProjectRuleFile,
  PublishedAgent,
  QuotaWindowSummary,
  RemoteChannelConfig,
  Role,
  ServerWsEvent,
  Session,
  SkillDescriptor,
  SkillTier,
  SubagentTraceInfo,
  TaskRun,
  TraceStep,
  WorkerNodeInfo,
  WorktreeCollision,
  WorktreeRecord,
} from '@coveworker/shared';
import {
  accessToken,
  api,
  ApiError,
  clearStoredAccessToken,
  generateClientRequestId,
  setStoredAccessToken,
  type NeedsYou,
} from '../lib/api';

export type NavTab = 'chat' | 'board' | 'ideas' | 'roles' | 'skills' | 'engines' | 'delivery';
export type RightPaneTab = 'overview' | 'review' | 'side_ask';

export interface SendChatPayload {
  content: string;
  publishedAgentId?: string;
  execNodeId?: string;
  roleId?: string;
  engineOverride?: string;
  modelOverride?: string;
  effortOverride?: string;
  permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
  attachments?: ChatAttachment[];
}

export interface QueuedChatItem {
  id: string;
  sessionId: string;
  payload: SendChatPayload;
  rawInput: string;
  queuedAt: number;
}

const QUEUED_CHATS_STORAGE_KEY = 'covestack-queued-chats-v1';
const PLAN_HISTORY_STORAGE_KEY = 'covestack-plan-history-v1';
const drainingQueueSessions = new Set<string>();
const manualCancelAtBySession = new Map<string, number>();

function loadStoredPlanHistory(): Record<string, PlanItem[]> {
  try {
    const raw = localStorage.getItem(PLAN_HISTORY_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistPlanHistory(map: Record<string, PlanItem[]>): void {
  try {
    const cleaned: Record<string, PlanItem[]> = {};
    const entries = Object.entries(map).slice(-60);
    for (const [sid, list] of entries) {
      if (Array.isArray(list) && list.length > 0) {
        cleaned[sid] = list;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      localStorage.setItem(PLAN_HISTORY_STORAGE_KEY, JSON.stringify(cleaned));
    } else {
      localStorage.removeItem(PLAN_HISTORY_STORAGE_KEY);
    }
  } catch {
    // ignore storage quota errors
  }
}

function loadStoredQueuedChats(): Record<string, QueuedChatItem[]> {
  try {
    const raw = localStorage.getItem(QUEUED_CHATS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistQueuedChats(map: Record<string, QueuedChatItem[]>): void {
  try {
    const cleaned: Record<string, QueuedChatItem[]> = {};
    for (const [sid, list] of Object.entries(map)) {
      if (Array.isArray(list) && list.length > 0) {
        cleaned[sid] = list;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      localStorage.setItem(QUEUED_CHATS_STORAGE_KEY, JSON.stringify(cleaned));
    } else {
      localStorage.removeItem(QUEUED_CHATS_STORAGE_KEY);
    }
  } catch {
    // ignore storage quota errors
  }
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

export interface PickedUiElement {
  id: string;
  sessionId: string;
  selector: string;
  tagName: string;
  htmlSnippet: string;
  textPreview: string;
  computedStyles: Record<string, string>;
}

export interface AnnotationDraft {
  annotations: DiffLineAnnotation[];
  generalNote: string;
  clientRequestId: string;
}

function annotationStorageKey(actor: ActorIdentity, projectId: string, treeId: string): string {
  return `cove-annotations:${JSON.stringify([actor.kind, actor.id, projectId, treeId])}`;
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

let activeWsReconnect: (() => void) | null = null;

interface CoveState {
  theme: 'dark' | 'light';
  activeNav: NavTab;
  rightPaneOpen: boolean;
  rightPaneTab: RightPaneTab;
  reviewSubTab: 'preview' | 'diff';
  reviewWorktreeId: string;
  sidebarCollapsed: boolean;
  cmdPaletteOpen: boolean;
  openTabIdsByProject: Record<string, string[]>;
  mobileSidebarOpen: boolean;
  daemonOnline: boolean;
  loading: boolean;
  creatingSession: boolean;
  toast: string | null;

  actor: ActorIdentity | null;
  authRequired: boolean;
  authModalOpen: boolean;
  shareModalOpen: boolean;
  shareModalTab: 'publish' | 'members';
  shareRoleId: string | null;
  coopModalOpen: boolean;
  coopState: CoopRoomState | null;

  nodes: ExecNode[];
  publishedAgents: PublishedAgent[];
  needsYou: NeedsYou;
  pendingAnnotations: Record<string, AnnotationDraft>;
  pickedUiElements: PickedUiElement[];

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
  worktreeCollisions: WorktreeCollision[];
  worktrees: WorktreeRecord[];
  activeRuns: TaskRun[];
  openIncidents: PmoIncident[];
  deliveryRuns: DeliveryRun[];
  channels: RemoteChannelConfig[];
  loops: LoopJob[];
  goalActivityByGoalId: Record<string, GoalActivityEntry>;

  sessions: Session[];
  activeSessionId: string;
  draftTask: { track: GoalTrack; parentGoalId?: string | null } | null;
  sideAskSessionId: string | null;
  messagesBySession: Record<string, ChatMessage[]>;
  streamingBySession: Record<string, StreamingDraft | null>;
  planBySession: Record<string, PlanItem[]>;
  archivedPlanBySession: Record<string, PlanItem[]>;
  planFloatingVisibleBySession: Record<string, boolean>;
  planManualReopenBySession: Record<string, boolean>;
  sendingSessionIds: Record<string, boolean>;
  queuedChatsBySession: Record<string, QueuedChatItem[]>;

  activeDecisionModal: Decision | null;
  editingRole: Role | null;
  creatingRole: boolean;
  setupWizardStep: 1 | 2 | null;
  appUpdate: AppUpdateState | null;
  pendingUpdateReload: boolean;
  lastNotifiedRemoteCommit: string | null;

  setTheme: (t: 'dark' | 'light') => void;
  toggleTheme: () => void;
  setActiveNav: (tab: NavTab) => void;
  setRightPaneOpen: (open: boolean) => void;
  setRightPaneTab: (tab: RightPaneTab) => void;
  setReviewSubTab: (sub: 'preview' | 'diff') => void;
  setReviewWorktreeId: (wtId: string) => void;
  openWorktreeReview: (wtId?: string, sub?: 'diff' | 'preview') => void;
  toggleSidebarCollapsed: () => void;
  setCmdPaletteOpen: (open: boolean) => void;
  closeSessionTab: (sessionId: string) => void;
  setMobileSidebarOpen: (open: boolean) => void;
  setAuthModalOpen: (open: boolean) => void;
  openShareModal: (opts?: { tab?: 'publish' | 'members'; roleId?: string | null }) => void;
  closeShareModal: () => void;
  setCoopModalOpen: (open: boolean) => void;
  refreshCoopState: () => Promise<void>;
  setSetupWizardStep: (step: 1 | 2 | null) => void;
  clearSessionPlan: (sessionId: string) => void;
  dismissSessionPlanCard: (sessionId: string) => void;
  reopenSessionPlanCard: (sessionId: string) => void;
  showToast: (msg: string) => void;

  setActiveDecisionModal: (d: Decision | null) => void;
  setEditingRole: (r: Role | null) => void;
  setCreatingRole: (v: boolean) => void;

  applyAccessToken: (token: string | null, persist?: boolean) => Promise<boolean>;
  refreshCollaboration: (projectId?: string) => Promise<void>;
  saveAnnotations: (
    treeId: string,
    annotations: DiffLineAnnotation[],
    generalNote: string
  ) => void;
  submitAnnotations: (sessionId: string, treeId: string) => Promise<void>;
  addPickedUiElement: (el: Omit<PickedUiElement, 'id'>) => void;
  removePickedUiElement: (id: string) => void;
  clearPickedUiElements: (sessionId: string) => void;
  handoffSession: (
    sessionId: string,
    body: {
      targetPublishedAgentId: string;
      targetExecNodeId?: string;
      handoffNote?: string;
      acceptanceCriteria?: string;
    }
  ) => Promise<void>;
  toggleShareSession: (sessionId: string, shared: boolean) => Promise<void>;
  requestSessionMerge: (sessionId: string, note?: string) => Promise<void>;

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
  openPmoConsole: () => Promise<void>;
  openTaskCabin: (goalId: string) => Promise<void>;
  startDraftTask: (track?: GoalTrack, parentGoalId?: string | null) => void;
  setDraftTaskTrack: (track: GoalTrack) => void;
  cancelDraftTask: () => void;
  submitDraftTask: (payload: {
    content: string;
    title?: string;
    publishedAgentId?: string;
    execNodeId?: string;
    syncLocalChanges?: boolean;
    parallelTarget?: { publishedAgentId: string; execNodeId?: string };
    roleId?: string;
    engineOverride?: string;
    modelOverride?: string;
    effortOverride?: string;
    permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
    attachments?: ChatAttachment[];
  }) => Promise<void>;
  rotatePrimaryPmo: () => Promise<void>;
  summonTaskGenie: (goalId: string, roleId: string) => Promise<void>;
  handoffNextStage: (goalId: string) => Promise<void>;
  mergeWorktreeLocal: (worktreeId: string, opts?: { autoStash?: boolean }) => Promise<void>;
  createNewTaskSession: (goalId?: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<void>;
  archiveSession: (sessionId: string, archived: boolean) => Promise<void>;
  deleteSession: (sessionId: string) => Promise<void>;
  cleanupEmptySessions: () => Promise<number>;
  ensureSideAskSession: () => Promise<string>;
  sendChat: (sessionId: string, payload: SendChatPayload) => Promise<void>;
  enqueueChat: (sessionId: string, payload: SendChatPayload, rawInput?: string) => void;
  removeQueuedChat: (sessionId: string, itemId: string) => QueuedChatItem | null;
  sendQueuedChatNow: (sessionId: string, itemId: string) => Promise<void>;
  drainNextQueuedChat: (sessionId: string) => Promise<void>;
  compactSession: (sessionId: string) => Promise<void>;
  cancelSession: (sessionId: string) => Promise<void>;
  connectWs: () => () => void;
}

export const useCoveStore = create<CoveState>((set, get) => ({
  theme: (localStorage.getItem('cove-theme') as 'dark' | 'light') || 'light',
  activeNav: 'chat',
  rightPaneOpen: false,
  rightPaneTab: 'overview',
  reviewSubTab: 'diff',
  reviewWorktreeId: '',
  sidebarCollapsed: false,
  cmdPaletteOpen: false,
  openTabIdsByProject: {},
  mobileSidebarOpen: false,
  daemonOnline: true,
  loading: true,
  creatingSession: false,
  toast: null,

  actor: null,
  authRequired: false,
  authModalOpen: false,
  shareModalOpen: false,
  shareModalTab: 'publish',
  shareRoleId: null,
  coopModalOpen: false,
  coopState: null,

  nodes: [],
  publishedAgents: [],
  needsYou: { pendingQuestions: [] },
  pendingAnnotations: {},
  pickedUiElements: [],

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
  worktreeCollisions: [],
  worktrees: [],
  activeRuns: [],
  openIncidents: [],
  deliveryRuns: [],
  channels: [],
  loops: [],
  goalActivityByGoalId: {},

  sessions: [],
  activeSessionId: 'sess-welcome',
  draftTask: null,
  sideAskSessionId: null,
  messagesBySession: {},
  streamingBySession: {},
  planBySession: {},
  archivedPlanBySession: loadStoredPlanHistory(),
  planFloatingVisibleBySession: {},
  planManualReopenBySession: {},
  sendingSessionIds: {},
  queuedChatsBySession: loadStoredQueuedChats(),

  activeDecisionModal: null,
  editingRole: null,
  creatingRole: false,
  setupWizardStep: null,
  appUpdate: null,
  pendingUpdateReload: false,
  lastNotifiedRemoteCommit: null,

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
  setActiveNav: (tab) => set({ activeNav: tab, mobileSidebarOpen: false }),
  setRightPaneOpen: (open) => set({ rightPaneOpen: open }),
  setRightPaneTab: (tab) => set({ rightPaneTab: tab, rightPaneOpen: true }),
  setReviewSubTab: (sub) => set({ reviewSubTab: sub }),
  setReviewWorktreeId: (wtId) => set({ reviewWorktreeId: wtId }),
  openWorktreeReview: (wtId, sub = 'diff') =>
    set({
      rightPaneOpen: true,
      rightPaneTab: 'review',
      reviewSubTab: sub,
      ...(wtId !== undefined ? { reviewWorktreeId: wtId } : {}),
    }),
  toggleSidebarCollapsed: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
  setCmdPaletteOpen: (open) => set({ cmdPaletteOpen: open }),
  closeSessionTab: (sessionId) => {
    const pid = get().activeProjectId;
    const currentTabs = get().openTabIdsByProject[pid] || [];
    const remaining = currentTabs.filter((id) => id !== sessionId);
    const primary = get().sessions.find((s) => s.pmoRole === 'primary');
    const nextTabs =
      remaining.length > 0
        ? remaining
        : primary
          ? [primary.id]
          : get().sessions[0]
            ? [get().sessions[0].id]
            : [];
    set((s) => ({
      openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
    }));
    if (get().activeSessionId === sessionId && nextTabs[0] && nextTabs[0] !== sessionId) {
      void get().selectSession(nextTabs[0]);
    }
  },
  setMobileSidebarOpen: (open) => set({ mobileSidebarOpen: open }),
  setAuthModalOpen: (open) => set({ authModalOpen: open }),
  openShareModal: (opts) =>
    set({
      shareModalOpen: true,
      shareModalTab: opts?.tab || 'publish',
      shareRoleId: opts?.roleId ?? null,
    }),
  closeShareModal: () => set({ shareModalOpen: false }),
  setCoopModalOpen: (open) => set({ coopModalOpen: open }),
  refreshCoopState: async () => {
    try {
      const coopState = await api.getCoopStatus();
      set({ coopState });
    } catch {
      // ignore if older daemon
    }
  },
  clearSessionPlan: (sessionId) =>
    set((s) => {
      const current = s.planBySession[sessionId];
      const nextArchived =
        current && current.length > 0
          ? { ...s.archivedPlanBySession, [sessionId]: current }
          : s.archivedPlanBySession;
      if (current && current.length > 0) {
        persistPlanHistory(nextArchived);
      }
      return {
        archivedPlanBySession: nextArchived,
        planFloatingVisibleBySession: {
          ...s.planFloatingVisibleBySession,
          [sessionId]: false,
        },
        planManualReopenBySession: {
          ...s.planManualReopenBySession,
          [sessionId]: false,
        },
      };
    }),
  dismissSessionPlanCard: (sessionId) =>
    set((s) => {
      const current = s.planBySession[sessionId];
      const nextArchived =
        current && current.length > 0
          ? { ...s.archivedPlanBySession, [sessionId]: current }
          : s.archivedPlanBySession;
      if (current && current.length > 0) {
        persistPlanHistory(nextArchived);
      }
      return {
        archivedPlanBySession: nextArchived,
        planFloatingVisibleBySession: {
          ...s.planFloatingVisibleBySession,
          [sessionId]: false,
        },
        planManualReopenBySession: {
          ...s.planManualReopenBySession,
          [sessionId]: false,
        },
      };
    }),
  reopenSessionPlanCard: (sessionId) =>
    set((s) => {
      const active = s.planBySession[sessionId];
      const archived = s.archivedPlanBySession[sessionId];
      const restored = active && active.length > 0 ? active : archived || [];
      return {
        planBySession:
          restored.length > 0 ? { ...s.planBySession, [sessionId]: restored } : s.planBySession,
        planFloatingVisibleBySession: {
          ...s.planFloatingVisibleBySession,
          [sessionId]: restored.length > 0,
        },
        planManualReopenBySession: {
          ...s.planManualReopenBySession,
          [sessionId]: restored.length > 0,
        },
      };
    }),
  showToast: (msg) => {
    set({ toast: msg });
    setTimeout(() => {
      if (get().toast === msg) set({ toast: null });
    }, 3200);
  },

  setActiveDecisionModal: (d) => set({ activeDecisionModal: d }),
  setEditingRole: (r) => set({ editingRole: r }),
  setCreatingRole: (v) => set({ creatingRole: v }),

  applyAccessToken: async (token, persist = false) => {
    if (token && token.trim()) {
      setStoredAccessToken(token, persist);
    } else {
      clearStoredAccessToken();
    }
    set({
      streamingBySession: {},
      sendingSessionIds: {},
      activeNav: 'chat',
      mobileSidebarOpen: false,
    });
    await get().bootstrap();
    activeWsReconnect?.();
    const ok = !get().authRequired && Boolean(get().actor);
    if (ok) {
      set({ authModalOpen: false });
    }
    return ok;
  },

  refreshCollaboration: async (projectId) => {
    const pid = projectId || get().activeProjectId;
    if (!pid) return;
    try {
      const [nodes, publishedAgents, needsYou] = await Promise.all([
        api.getNodes(pid),
        api.getPublishedAgents(pid),
        api.getNeedsYou(pid),
      ]);
      if (get().activeProjectId === pid) {
        set({ nodes, publishedAgents, needsYou });
      }
    } catch {
      // Keep current state if background refresh races with identity switch
    }
  },

  saveAnnotations: (treeId, annotations, generalNote) => {
    const { actor, activeProjectId, pendingAnnotations } = get();
    if (!actor) return;
    const prev = pendingAnnotations[treeId];
    const draft: AnnotationDraft = {
      annotations,
      generalNote,
      clientRequestId: prev?.clientRequestId || generateClientRequestId(),
    };
    const key = annotationStorageKey(actor, activeProjectId, treeId);
    if (annotations.length > 0 || generalNote.trim()) {
      localStorage.setItem(key, JSON.stringify(draft));
    } else {
      localStorage.removeItem(key);
    }
    set((s) => ({
      pendingAnnotations: {
        ...s.pendingAnnotations,
        [treeId]: {
          ...draft,
          clientRequestId:
            annotations.length > 0 || generalNote.trim()
              ? draft.clientRequestId
              : generateClientRequestId(),
        },
      },
    }));
  },

  submitAnnotations: async (sessionId, treeId) => {
    const { actor, sessions, pendingAnnotations } = get();
    const session = sessions.find((s) => s.id === sessionId);
    if (
      !session ||
      session.worktreeId !== treeId ||
      !actor ||
      (actor.kind === 'member' && session.initiatorMemberId !== actor.id)
    ) {
      throw new Error('请在可写的原工作舱内发回代码批注');
    }
    const draft = pendingAnnotations[treeId];
    if (!draft || draft.annotations.length === 0) return;
    const count = draft.annotations.length;
    set((s) => ({
      sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: true },
    }));
    try {
      await api.sendDiffFeedback(sessionId, {
        annotations: draft.annotations,
        generalNote: draft.generalNote.trim() || undefined,
        clientRequestId: draft.clientRequestId,
      });
      if (
        get().activeProjectId === session.projectId &&
        get().pendingAnnotations[treeId]?.clientRequestId === draft.clientRequestId
      ) {
        get().saveAnnotations(treeId, [], '');
      }
      const [msgs, nextSessions] = await Promise.all([
        api.getMessages(sessionId),
        api.getSessions(session.projectId),
      ]);
      set((s) => ({
        sessions: nextSessions,
        messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
      }));
      await get().refreshBoard(session.projectId);
      get().showToast(`已发回 ${count} 条行级代码批注`);
    } finally {
      set((s) => ({
        sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
      }));
    }
  },

  addPickedUiElement: (el) => {
    const id = `pick-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => {
      const exists = s.pickedUiElements.some(
        (x) => x.sessionId === el.sessionId && x.selector === el.selector
      );
      if (exists) return {};
      return {
        pickedUiElements: [...s.pickedUiElements, { ...el, id }],
      };
    });
  },

  removePickedUiElement: (id) =>
    set((s) => ({
      pickedUiElements: s.pickedUiElements.filter((x) => x.id !== id),
    })),

  clearPickedUiElements: (sessionId) =>
    set((s) => ({
      pickedUiElements: s.pickedUiElements.filter((x) => x.sessionId !== sessionId),
    })),

  handoffSession: async (sessionId, body) => {
    const pid = get().activeProjectId;
    set((s) => ({
      sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: true },
    }));
    try {
      const res = await api.handoffSession(sessionId, body);
      const targetSid = res.session?.id || sessionId;
      const [msgs, sessions] = await Promise.all([
        api.getMessages(targetSid),
        api.getSessions(pid),
      ]);
      set((s) => {
        const curTabs = s.openTabIdsByProject[pid] || [];
        const nextTabs = curTabs.includes(targetSid) ? curTabs : [...curTabs, targetSid].slice(-8);
        return {
          sessions,
          activeSessionId: targetSid,
          activeNav: 'chat',
          draftTask: null,
          openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
          messagesBySession: { ...s.messagesBySession, [targetSid]: msgs },
        };
      });
      await get().refreshBoard(pid);
      get().showToast('已完成跨 Genie 接力并锁定代码快照');
    } finally {
      set((s) => ({
        sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
      }));
    }
  },

  toggleShareSession: async (sessionId, shared) => {
    const updated = await api.shareSession(sessionId, shared);
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === updated.id ? updated : x)),
    }));
    get().showToast(shared ? '已共享至团队工作区（成员只读可见）' : '已设为仅自己可见');
  },

  requestSessionMerge: async (sessionId, note) => {
    await api.requestMerge(sessionId, note ? { note } : {});
    await get().refreshBoard();
    get().showToast('已提交合入审阅申请，等待管理员拍板');
  },

  bootstrap: async () => {
    document.documentElement.setAttribute('data-theme', get().theme);
    set({ loading: true });
    try {
      const who = await api.getWhoAmI();
      const { actor, projects, nodes, publishedAgents } = who;
      const currentId = get().activeProjectId;
      const savedId = localStorage.getItem('cove-active-project');
      const activeProjectId =
        (currentId && projects.some((p) => p.id === currentId) ? currentId : null) ||
        (savedId && projects.some((p) => p.id === savedId) ? savedId : null) ||
        projects[0]?.id ||
        'proj-coveworker';

      if (actor.kind === 'member') {
        set({
          actor,
          authRequired: false,
          projects,
          activeProjectId,
          nodes,
          publishedAgents,
          roles: [],
          engines: [],
          quotas: [],
          workers: [],
          channels: [],
          activeNav: 'chat',
          daemonOnline: true,
        });
        if (projects[0]) {
          await get().selectProject(activeProjectId);
        }
        return;
      }

      const [roles, engines, quotas, workers, channels, appUpdate, coopState] = await Promise.all([
        api.getRoles(),
        api.getEngines(),
        api.getQuota(),
        api.getWorkers(),
        api.getChannels(),
        api.getUpdateState().catch(() => null),
        api.getCoopStatus().catch(() => null),
      ]);
      set({
        actor,
        authRequired: false,
        projects,
        activeProjectId,
        nodes,
        publishedAgents,
        roles,
        engines,
        quotas,
        workers,
        channels,
        appUpdate,
        coopState,
        daemonOnline: true,
      });
      await get().selectProject(activeProjectId);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        set({
          actor: null,
          authRequired: true,
          daemonOnline: true,
        });
      } else {
        set({ daemonOnline: false });
        get().showToast(err instanceof Error ? err.message : '连接 Daemon 失败');
      }
    } finally {
      set({ loading: false });
    }
  },

  selectProject: async (projectId) => {
    localStorage.setItem('cove-active-project', projectId);
    const isMember = get().actor?.kind === 'member';
    set({ activeProjectId: projectId });
    const [board, sessions, deliveryRuns, skillScan, loops] = await Promise.all([
      api.getBoard(projectId),
      api.getSessions(projectId),
      isMember ? Promise.resolve([]) : api.getDeliveryRuns(projectId),
      isMember
        ? Promise.resolve({ skills: [], ruleFiles: [] })
        : api.getSkills(projectId).catch(() => ({ skills: [], ruleFiles: [] })),
      isMember ? Promise.resolve([]) : api.getLoops().catch(() => []),
      get().refreshCollaboration(projectId),
    ]);

    if (projectId !== get().activeProjectId) return;

    const actor = get().actor;
    const pendingAnnotations: Record<string, AnnotationDraft> = {};
    if (actor) {
      for (const tree of board.worktrees) {
        try {
          const key = annotationStorageKey(actor, projectId, tree.id);
          const draft = JSON.parse(localStorage.getItem(key) || 'null') as AnnotationDraft | null;
          if (draft && Array.isArray(draft.annotations) && typeof draft.clientRequestId === 'string') {
            pendingAnnotations[tree.id] = draft;
          }
        } catch {
          // Ignore corrupted draft entries
        }
      }
    }

    const primaryPmo = sessions.find((s) => s.pmoRole === 'primary');
    const ownActive = actor?.kind === 'member'
      ? sessions.filter((s) => s.initiatorMemberId === actor.id && !s.archived)
      : [];
    const mainSessions = sessions.filter((s) => s.mode !== 'side_ask' && !s.archived);
    const fallbackMain = sessions.filter((s) => s.mode !== 'side_ask');
    const sideSession =
      sessions.find((s) => s.mode === 'side_ask' || s.pmoRole === 'side_ask') || null;
    const firstSessionId =
      primaryPmo?.id || ownActive[0]?.id || mainSessions[0]?.id || fallbackMain[0]?.id || '';

    set((s) => {
      const validIds = new Set(sessions.filter((x) => x.mode !== 'side_ask').map((x) => x.id));
      const existingTabs = (s.openTabIdsByProject[projectId] || []).filter((id) =>
        validIds.has(id)
      );
      const nextTabs =
        existingTabs.length > 0
          ? firstSessionId && !existingTabs.includes(firstSessionId)
            ? [firstSessionId, ...existingTabs].slice(0, 8)
            : existingTabs
          : firstSessionId
            ? [firstSessionId]
            : [];
      return {
        projects: s.projects.map((p) => (p.id === board.project.id ? board.project : p)),
        goals: board.goals,
        dependencies: board.dependencies ?? [],
        ideas: board.ideas,
        decisions: board.decisions,
        worktreeCollisions: board.worktreeCollisions ?? [],
        worktrees: board.worktrees,
        activeRuns: board.activeRuns,
        openIncidents: board.openIncidents ?? [],
        deliveryRuns,
        pendingAnnotations,
        sessions,
        skills: skillScan.skills,
        ruleFiles: skillScan.ruleFiles,
        loops,
        activeSessionId: firstSessionId,
        openTabIdsByProject: { ...s.openTabIdsByProject, [projectId]: nextTabs },
        draftTask: isMember && !firstSessionId ? { track: 'main', parentGoalId: null } : null,
        sideAskSessionId: sideSession?.id || null,
      };
    });

    if (firstSessionId) {
      const msgs = await api.getMessages(firstSessionId);
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [firstSessionId]: msgs },
      }));
    }
    if (sideSession && !isMember) {
      const sideMsgs = await api.getMessages(sideSession.id);
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [sideSession.id]: sideMsgs },
      }));
    }
  },

  refreshBoard: async (projectId) => {
    const pid = projectId || get().activeProjectId;
    if (!pid) return;
    const [board] = await Promise.all([api.getBoard(pid), get().refreshCollaboration(pid)]);
    if (get().activeProjectId !== pid) return;
    set((s) => ({
      projects: s.projects.map((p) => (p.id === board.project.id ? board.project : p)),
      goals: board.goals,
      dependencies: board.dependencies ?? [],
      ideas: board.ideas,
      decisions: board.decisions,
      worktreeCollisions: board.worktreeCollisions ?? [],
      worktrees: board.worktrees,
      activeRuns: board.activeRuns,
      openIncidents: board.openIncidents ?? [],
    }));
  },

  refreshEnginesAndQuota: async () => {
    if (get().actor?.kind === 'member') return;
    const [engines, quotas, workers] = await Promise.all([
      api.getEngines(),
      api.getQuota(),
      api.getWorkers(),
    ]);
    set({ engines, quotas, workers });
  },

  refreshRoles: async () => {
    if (get().actor?.kind === 'member') return;
    const roles = await api.getRoles();
    set({ roles });
  },

  refreshSkills: async (projectId) => {
    if (get().actor?.kind === 'member') return;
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
    set((s) => {
      const pid = s.activeProjectId;
      const cur = s.openTabIdsByProject[pid] || [];
      const nextTabs = cur.includes(sessionId) ? cur : [...cur, sessionId].slice(-8);
      return {
        activeSessionId: sessionId,
        activeNav: 'chat',
        draftTask: null,
        mobileSidebarOpen: false,
        openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
      };
    });
    const msgs = await api.getMessages(sessionId);
    set((s) => ({
      messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
    }));
  },

  openPmoConsole: async () => {
    if (get().actor?.kind === 'member') {
      get().startDraftTask('main');
      return;
    }
    const primary = get().sessions.find((s) => s.pmoRole === 'primary');
    if (primary) {
      await get().selectSession(primary.id);
      return;
    }
    const created = await api.createSession({
      projectId: get().activeProjectId,
      title: '主工作台',
      mode: 'pmo_chat',
      pmoRole: 'primary',
      roleId: 'role-pmo',
    });
    set((s) => {
      const pid = s.activeProjectId;
      const curTabs = s.openTabIdsByProject[pid] || [];
      const nextTabs = curTabs.includes(created.id) ? curTabs : [created.id, ...curTabs].slice(0, 8);
      return {
        sessions: [created, ...s.sessions],
        activeSessionId: created.id,
        activeNav: 'chat',
        draftTask: null,
        mobileSidebarOpen: false,
        openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
      };
    });
  },

  openTaskCabin: async (goalId) => {
    const existingOverview =
      get().sessions.find((s) => s.goalId === goalId && s.pmoRole === 'task_overview') ||
      get().sessions.find((s) => s.goalId === goalId);
    if (existingOverview) {
      await get().selectSession(existingOverview.id);
      return;
    }
    if (get().actor?.kind === 'member') return;
    const goal = get().goals.find((g) => g.id === goalId);
    const created = await api.createSession({
      projectId: get().activeProjectId,
      title: goal?.title || '任务舱',
      mode: 'pmo_chat',
      pmoRole: 'task_overview',
      roleId: goal?.assignedRoleId || 'role-pmo',
      goalId,
    });
    set((s) => {
      const pid = s.activeProjectId;
      const curTabs = s.openTabIdsByProject[pid] || [];
      const nextTabs = curTabs.includes(created.id) ? curTabs : [...curTabs, created.id].slice(-8);
      return {
        sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
        activeSessionId: created.id,
        activeNav: 'chat',
        draftTask: null,
        mobileSidebarOpen: false,
        openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
        messagesBySession: {
          ...s.messagesBySession,
          [created.id]: s.messagesBySession[created.id] || [],
        },
      };
    });
  },

  startDraftTask: (track = 'main', parentGoalId = null) => {
    set({
      draftTask: { track, parentGoalId },
      activeNav: 'chat',
      mobileSidebarOpen: false,
    });
  },

  setDraftTaskTrack: (track) => {
    set((s) => ({
      draftTask: s.draftTask ? { ...s.draftTask, track } : { track, parentGoalId: null },
    }));
  },

  cancelDraftTask: () => {
    set({ draftTask: null });
  },

  submitDraftTask: async (payload) => {
    const draft = get().draftTask || { track: 'main' as GoalTrack, parentGoalId: null };
    const pid = get().activeProjectId;
    const beforeGoalIds = new Set(get().goals.map((g) => g.id));
    set((s) => ({
      sendingSessionIds: { ...s.sendingSessionIds, __draft__: true },
    }));
    try {
      if (payload.publishedAgentId && payload.parallelTarget?.publishedAgentId) {
        const fanRes = await api.fanoutTask(pid, {
          content: payload.content,
          title: payload.title,
          track: draft.track,
          targets: [
            {
              publishedAgentId: payload.publishedAgentId,
              execNodeId: payload.execNodeId || undefined,
            },
            {
              publishedAgentId: payload.parallelTarget.publishedAgentId,
              execNodeId: payload.parallelTarget.execNodeId || undefined,
            },
          ],
        });
        const firstBranchSid = fanRes.branches[0]?.session.id || '';
        const [sessions, msgs] = await Promise.all([
          api.getSessions(pid),
          firstBranchSid ? api.getMessages(firstBranchSid) : Promise.resolve([]),
        ]);
        set((s) => {
          const curTabs = s.openTabIdsByProject[pid] || [];
          const branchIds = fanRes.branches.map((b) => b.session.id).filter(Boolean);
          const mergedTabs = [...curTabs, ...branchIds.filter((id) => !curTabs.includes(id))].slice(
            -8
          );
          return {
            draftTask: null,
            activeSessionId: firstBranchSid || s.activeSessionId,
            activeNav: 'chat',
            sessions,
            openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: mergedTabs },
            ...(firstBranchSid
              ? { messagesBySession: { ...s.messagesBySession, [firstBranchSid]: msgs } }
              : {}),
          };
        });
        await Promise.all([get().refreshBoard(pid), get().refreshEnginesAndQuota()]);
        get().showToast(`已并行启动 ${fanRes.branches.length} 个独立分支对比运行`);
        return;
      }

      const { parallelTarget: _unusedParallel, ...singlePayload } = payload;
      const res = await api.launchTask(pid, {
        ...singlePayload,
        track: draft.track,
        parentGoalId: draft.parentGoalId ?? null,
      });
      const [msgs, sessions] = await Promise.all([
        api.getMessages(res.session.id),
        api.getSessions(pid),
      ]);
      set((s) => {
        const curTabs = s.openTabIdsByProject[pid] || [];
        const nextTabs = curTabs.includes(res.session.id)
          ? curTabs
          : [...curTabs, res.session.id].slice(-8);
        return {
          draftTask: null,
          activeSessionId: res.session.id,
          activeNav: 'chat',
          sessions,
          openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
          messagesBySession: { ...s.messagesBySession, [res.session.id]: msgs },
        };
      });
      await Promise.all([get().refreshBoard(pid), get().refreshEnginesAndQuota()]);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '启动新任务失败');
      await get().refreshBoard(pid).catch(() => {});
      const newestGoal = get().goals.find((g) => !beforeGoalIds.has(g.id));
      if (newestGoal) {
        const sessions = await api.getSessions(pid).catch(() => get().sessions);
        const overview =
          sessions.find((s) => s.goalId === newestGoal.id && s.pmoRole === 'task_overview') ||
          sessions.find((s) => s.goalId === newestGoal.id);
        if (overview) {
          const msgs = await api.getMessages(overview.id).catch(() => []);
          set((s) => {
            const curTabs = s.openTabIdsByProject[pid] || [];
            const nextTabs = curTabs.includes(overview.id)
              ? curTabs
              : [...curTabs, overview.id].slice(-8);
            return {
              draftTask: null,
              activeSessionId: overview.id,
              activeNav: 'chat',
              sessions,
              openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
              messagesBySession: { ...s.messagesBySession, [overview.id]: msgs },
            };
          });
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
    if (!pid) return;
    try {
      const res = await api.rotatePrimaryPmo(pid);
      const [msgs, sessions] = await Promise.all([
        api.getMessages(res.current.id),
        api.getSessions(pid),
      ]);
      set((s) => {
        const curTabs = (s.openTabIdsByProject[pid] || []).filter(
          (id) => id !== res.previous?.id
        );
        const nextTabs = curTabs.includes(res.current.id)
          ? curTabs
          : [res.current.id, ...curTabs].slice(0, 8);
        return {
          sessions,
          activeSessionId: res.current.id,
          activeNav: 'chat',
          draftTask: null,
          openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
          messagesBySession: { ...s.messagesBySession, [res.current.id]: msgs },
        };
      });
      get().showToast('已切换至新工作台会话，当前看板上下文已同步');
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : 'PMO 换班失败');
    }
  },

  summonTaskGenie: async (goalId, roleId) => {
    try {
      const sess = await api.summonTaskGenie(goalId, roleId);
      set((s) => {
        const pid = s.activeProjectId;
        const curTabs = s.openTabIdsByProject[pid] || [];
        const nextTabs = curTabs.includes(sess.id) ? curTabs : [...curTabs, sess.id].slice(-8);
        return {
          sessions: [sess, ...s.sessions.filter((x) => x.id !== sess.id)],
          activeSessionId: sess.id,
          activeNav: 'chat',
          draftTask: null,
          openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
        };
      });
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
      set((s) => {
        const pid = s.activeProjectId;
        const curTabs = s.openTabIdsByProject[pid] || [];
        const nextTabs = curTabs.includes(res.session.id)
          ? curTabs
          : [...curTabs, res.session.id].slice(-8);
        return {
          sessions,
          activeSessionId: res.session.id,
          openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
          messagesBySession: { ...s.messagesBySession, [res.session.id]: msgs },
        };
      });
      await Promise.all([get().refreshBoard(), get().refreshEnginesAndQuota()]);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : '推进下一阶段失败');
    }
  },

  mergeWorktreeLocal: async (worktreeId, opts) => {
    try {
      const res = await api.mergeWorktreeLocal(worktreeId, { autoStash: opts?.autoStash });
      await get().refreshBoard();
      const pid = get().activeProjectId;
      const sessions = await api.getSessions(pid);
      set({ sessions });
      const stashNote = res.autoStashed
        ? res.stashRestored
          ? '（已自动暂存并恢复本地未提交改动）'
          : '（本地改动已保留在 git stash）'
        : '';
      get().showToast(`已合并 ${res.mergedBranch} → ${res.targetBranch} (${res.commitSha})${stashNote}`);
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
      set((s) => {
        const pid = s.activeProjectId;
        const curTabs = s.openTabIdsByProject[pid] || [];
        const nextTabs = curTabs.includes(created.id)
          ? curTabs
          : [...curTabs, created.id].slice(-8);
        return {
          sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
          activeSessionId: created.id,
          activeNav: 'chat',
          openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
          messagesBySession: {
            ...s.messagesBySession,
            [created.id]: s.messagesBySession[created.id] || [],
          },
        };
      });
    } finally {
      set({ creatingSession: false });
    }
  },

  renameSession: async (sessionId, title) => {
    const updated = await api.updateSession(sessionId, { title });
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === updated.id ? updated : x)),
    }));
  },

  archiveSession: async (sessionId, archived) => {
    const updated = await api.updateSession(sessionId, { archived });
    set((s) => {
      const nextSessions = s.sessions.map((x) => (x.id === updated.id ? updated : x));
      let nextActiveId = s.activeSessionId;
      if (archived && s.activeSessionId === sessionId) {
        const nextCandidate = nextSessions.find((x) => x.mode !== 'side_ask' && !x.archived);
        nextActiveId = nextCandidate?.id || '';
      }
      const pid = s.activeProjectId;
      const curTabs = s.openTabIdsByProject[pid] || [];
      const filteredTabs = archived ? curTabs.filter((id) => id !== sessionId) : curTabs;
      const nextTabs =
        filteredTabs.length > 0 ? filteredTabs : nextActiveId ? [nextActiveId] : [];
      const nextQueued = { ...s.queuedChatsBySession };
      delete nextQueued[sessionId];
      persistQueuedChats(nextQueued);
      return {
        sessions: nextSessions,
        activeSessionId: nextActiveId,
        openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
        queuedChatsBySession: nextQueued,
      };
    });
  },

  deleteSession: async (sessionId) => {
    await api.deleteSession(sessionId);
    let switchedToId = '';
    set((s) => {
      const nextSessions = s.sessions.filter((x) => x.id !== sessionId);
      let nextActiveId = s.activeSessionId;
      if (s.activeSessionId === sessionId) {
        nextActiveId =
          nextSessions.find((x) => x.pmoRole === 'primary')?.id ||
          nextSessions.find((x) => x.mode !== 'side_ask' && !x.archived)?.id ||
          '';
        switchedToId = nextActiveId;
      }
      const pid = s.activeProjectId;
      const filteredTabs = (s.openTabIdsByProject[pid] || []).filter((id) => id !== sessionId);
      const nextTabs =
        filteredTabs.length > 0 ? filteredTabs : nextActiveId ? [nextActiveId] : [];
      const nextQueued = { ...s.queuedChatsBySession };
      delete nextQueued[sessionId];
      persistQueuedChats(nextQueued);
      return {
        sessions: nextSessions,
        activeSessionId: nextActiveId,
        openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
        queuedChatsBySession: nextQueued,
      };
    });
    if (switchedToId && !get().messagesBySession[switchedToId]) {
      const msgs = await api.getMessages(switchedToId).catch(() => []);
      set((s) => ({
        messagesBySession: { ...s.messagesBySession, [switchedToId]: msgs },
      }));
    }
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
        const filteredTabs = (s.openTabIdsByProject[pid] || []).filter((id) => !delSet.has(id));
        const nextTabs =
          filteredTabs.length > 0 ? filteredTabs : nextActive ? [nextActive] : [];
        return {
          sessions: nextSessions,
          activeSessionId: nextActive,
          openTabIdsByProject: { ...s.openTabIdsByProject, [pid]: nextTabs },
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

  sendChat: async (sessionId, rawPayload) => {
    manualCancelAtBySession.delete(sessionId);
    let payload = rawPayload;
    if (!payload.engineOverride && !payload.modelOverride) {
      try {
        const rawPrefs = localStorage.getItem('covestack-session-model-prefs-v1');
        const parsedPrefs = rawPrefs
          ? (JSON.parse(rawPrefs) as Record<
              string,
              { engineId?: string; model?: string; effort?: string }
            >)
          : {};
        const saved =
          parsedPrefs[sessionId] ||
          (sessionId === get().sideAskSessionId ? parsedPrefs[get().activeSessionId] : undefined);
        if (saved?.engineId) {
          const savedEng = get().engines.find((e) => e.id === saved.engineId);
          if (
            savedEng &&
            savedEng.id !== 'mock' &&
            (savedEng.healthStatus === 'ok' || savedEng.healthStatus === 'rate_limited')
          ) {
            payload = {
              ...payload,
              engineOverride: saved.engineId,
              modelOverride: saved.model || payload.modelOverride,
              effortOverride:
                payload.effortOverride ?? (saved.effort || undefined),
            };
          }
        }
      } catch {
        // ignore storage parse error
      }
    }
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

    set((s) => {
      const prevPlan = s.planBySession[sessionId];
      const shouldClearCompletedPlan =
        Array.isArray(prevPlan) &&
        prevPlan.length > 0 &&
        prevPlan.every((item) => item.status === 'completed');
      const nextPlanBySession = shouldClearCompletedPlan
        ? Object.fromEntries(Object.entries(s.planBySession).filter(([k]) => k !== sessionId))
        : s.planBySession;
      return {
        sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: true },
        planBySession: nextPlanBySession,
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
      };
    });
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
        sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
      }));
      await Promise.all([get().refreshBoard(), get().refreshEnginesAndQuota()]);
      void get().drainNextQueuedChat(sessionId);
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

  enqueueChat: (sessionId, payload, rawInput) => {
    const item: QueuedChatItem = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sessionId,
      payload,
      rawInput: rawInput ?? payload.content,
      queuedAt: Date.now(),
    };
    set((s) => {
      const nextList = [...(s.queuedChatsBySession[sessionId] || []), item];
      const nextMap = { ...s.queuedChatsBySession, [sessionId]: nextList };
      persistQueuedChats(nextMap);
      return { queuedChatsBySession: nextMap };
    });
  },

  removeQueuedChat: (sessionId, itemId) => {
    let removed: QueuedChatItem | null = null;
    set((s) => {
      const cur = s.queuedChatsBySession[sessionId] || [];
      removed = cur.find((x) => x.id === itemId) || null;
      const nextList = cur.filter((x) => x.id !== itemId);
      const nextMap = { ...s.queuedChatsBySession };
      if (nextList.length > 0) {
        nextMap[sessionId] = nextList;
      } else {
        delete nextMap[sessionId];
      }
      persistQueuedChats(nextMap);
      return { queuedChatsBySession: nextMap };
    });
    return removed;
  },

  sendQueuedChatNow: async (sessionId, itemId) => {
    const item = get().removeQueuedChat(sessionId, itemId);
    if (!item) return;
    const sess = get().sessions.find((x) => x.id === sessionId);
    const currentlyBusy =
      Boolean(get().sendingSessionIds[sessionId]) ||
      Boolean(get().streamingBySession[sessionId]) ||
      sess?.status === 'running';
    if (currentlyBusy) {
      manualCancelAtBySession.set(sessionId, Date.now());
      await api.cancelSession(sessionId).catch(() => {});
      set((s) => ({
        sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
        streamingBySession: { ...s.streamingBySession, [sessionId]: null },
      }));
    }
    manualCancelAtBySession.delete(sessionId);
    await get().sendChat(sessionId, item.payload);
  },

  drainNextQueuedChat: async (sessionId) => {
    if (drainingQueueSessions.has(sessionId)) return;
    const cancelledAt = manualCancelAtBySession.get(sessionId) || 0;
    if (Date.now() - cancelledAt < 4000) {
      return;
    }
    const queue = get().queuedChatsBySession[sessionId] || [];
    if (queue.length === 0) return;

    const sess = get().sessions.find((x) => x.id === sessionId);
    if (
      Boolean(get().sendingSessionIds[sessionId]) ||
      Boolean(get().streamingBySession[sessionId]) ||
      sess?.status === 'running'
    ) {
      return;
    }

    // Hold queue if the session's linked goal is explicitly waiting on a blocking human decision card
    if (sess?.goalId) {
      const linkedGoal = get().goals.find((g) => g.id === sess.goalId);
      if (linkedGoal?.status === 'needs_decision') {
        return;
      }
    }

    drainingQueueSessions.add(sessionId);
    try {
      const nextItem = get().removeQueuedChat(sessionId, queue[0].id);
      if (nextItem) {
        await get().sendChat(sessionId, nextItem.payload);
      }
    } finally {
      drainingQueueSessions.delete(sessionId);
    }
  },

  compactSession: async (sessionId) => {
    const res = await api.compactSession(sessionId);
    const msgs = await api.getMessages(sessionId);
    set((s) => ({
      sessions: s.sessions.map((sess) => (sess.id === res.session.id ? res.session : sess)),
      messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
    }));
    get().showToast('已锚点压缩上下文并保留第一性原理');
  },

  cancelSession: async (sessionId) => {
    manualCancelAtBySession.set(sessionId, Date.now());
    await api.cancelSession(sessionId);
    set((s) => ({
      sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
      streamingBySession: { ...s.streamingBySession, [sessionId]: null },
    }));
    const remainingQueued = (get().queuedChatsBySession[sessionId] || []).length;
    get().showToast(
      remainingQueued > 0
        ? `已停止当前任务（队列中 ${remainingQueued} 条消息已暂停，可随时点击发送）`
        : '已停止当前任务'
    );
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
    let closed = false;
    let hasDisconnected = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        ws.onclose = null;
        ws.close();
        ws = null;
      }
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const tok = accessToken();
      const wsUrl = tok
        ? `${proto}//${window.location.host}/ws?token=${encodeURIComponent(tok)}`
        : `${proto}//${window.location.host}/ws`;
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        set({ daemonOnline: true });
        if (hasDisconnected && !get().authRequired) {
          hasDisconnected = false;
          if (get().pendingUpdateReload) {
            set({ pendingUpdateReload: false });
            setTimeout(() => window.location.reload(), 250);
            return;
          }
          set({ streamingBySession: {}, sendingSessionIds: {} });
          void get().selectProject(get().activeProjectId);
          if (get().actor?.kind !== 'member') {
            void get().refreshUpdateState();
          }
        }
      };
      ws.onclose = () => {
        if (!closed) {
          hasDisconnected = true;
          if (!get().authRequired) {
            set({ daemonOnline: false });
          }
          reconnectTimer = setTimeout(connect, get().pendingUpdateReload ? 1200 : 2500);
        }
      };

      ws.onmessage = (ev) => {
        try {
          const event = JSON.parse(String(ev.data)) as ServerWsEvent;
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
                if (base.steps.some((existing) => existing.id === step.id)) {
                  return {};
                }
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
              set((s) => {
                const nextArchived =
                  items.length > 0
                    ? { ...s.archivedPlanBySession, [sessionId]: items }
                    : s.archivedPlanBySession;
                if (items.length > 0) {
                  persistPlanHistory(nextArchived);
                }
                return {
                  planBySession: {
                    ...s.planBySession,
                    [sessionId]: items,
                  },
                  archivedPlanBySession: nextArchived,
                  planFloatingVisibleBySession: {
                    ...s.planFloatingVisibleBySession,
                    [sessionId]: items.length > 0,
                  },
                  planManualReopenBySession: {
                    ...s.planManualReopenBySession,
                    [sessionId]: false,
                  },
                };
              });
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
                    msgKind === 'child_delegation' ||
                    msgKind === 'subagent_error' ||
                    msgKind === 'chat_error' ||
                    msgKind === 'empty_reply_notice';
                  const delegatedChildSid =
                    msgKind === 'child_delegation' &&
                    typeof (created?.metadata as Record<string, unknown> | null)?.childSessionId === 'string'
                      ? String((created?.metadata as Record<string, unknown>).childSessionId)
                      : '';
                  if (delegatedChildSid) {
                    void api.getMessages(delegatedChildSid).then((childMsgs) => {
                      set((s) => ({
                        messagesBySession: { ...s.messagesBySession, [delegatedChildSid]: childMsgs },
                      }));
                    }).catch(() => undefined);
                  }
                  set((s) => ({
                    messagesBySession: { ...s.messagesBySession, [sessionId]: msgs },
                    ...(shouldClearStream
                      ? {
                          streamingBySession: { ...s.streamingBySession, [sessionId]: null },
                          sendingSessionIds: { ...s.sendingSessionIds, [sessionId]: false },
                          planFloatingVisibleBySession: {
                            ...s.planFloatingVisibleBySession,
                            [sessionId]: false,
                          },
                          planManualReopenBySession: {
                            ...s.planManualReopenBySession,
                            [sessionId]: false,
                          },
                        }
                      : {}),
                  }));
                });
              }
              break;
            }
            case 'session:updated': {
              const updated = event.payload.session;
              if (updated.projectId !== get().activeProjectId) break;
              const wasRunning =
                Boolean(get().sendingSessionIds[updated.id]) ||
                Boolean(get().streamingBySession[updated.id]) ||
                get().sessions.some((x) => x.id === updated.id && x.status === 'running');
              set((s) => ({
                sessions: s.sessions.some((x) => x.id === updated.id)
                  ? s.sessions.map((x) => (x.id === updated.id ? updated : x))
                  : [updated, ...s.sessions],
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
                void get().refreshBoard();
                void get().refreshEnginesAndQuota();
                void get().refreshRoles();
                // Automatically dispatch the next queued message once the current turn finishes
                setTimeout(() => {
                  void get().drainNextQueuedChat(updated.id);
                }, 120);
              }
              break;
            }
            case 'decision:created': {
              const dec = event.payload.decision;
              if (dec.projectId === get().activeProjectId) {
                set((s) => ({
                  decisions: [dec, ...s.decisions.filter((x) => x.id !== dec.id)],
                  activeDecisionModal: dec,
                }));
                void get().refreshBoard();
              }
              break;
            }
            case 'board:updated':
            case 'idea:updated':
            case 'decision:resolved':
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
              if (get().actor?.kind !== 'member') {
                void api.getLoops().then((loops) => set({ loops })).catch(() => {});
              }
              break;
            case 'roles:updated':
              if (get().actor?.kind !== 'member') {
                set({ roles: event.payload.roles });
              }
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
            case 'coop:state': {
              set({ coopState: event.payload.state });
              break;
            }
            case 'coop:approval_request': {
              const reqItem = event.payload.request;
              get().showToast(
                `${reqItem.requesterName} 请求调用你的 ${reqItem.engineName} 处理「${reqItem.taskTitle}」`
              );
              void get().refreshCoopState();
              break;
            }
            case 'run:status': {
              const run = event.payload.run;
              if (
                run.status === 'completed' ||
                run.status === 'failed' ||
                run.status === 'cancelled'
              ) {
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
          }
        } catch {
          // ignore malformed event
        }
      };
    };

    activeWsReconnect = connect;
    connect();
    return () => {
      closed = true;
      if (activeWsReconnect === connect) {
        activeWsReconnect = null;
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
    };
  },
}));
