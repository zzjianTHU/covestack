import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CornerDownLeft,
  FileCode2,
  FileText,
  FolderOpen,
  GitBranch,
  GitCompare,
  GitFork,
  GitMerge,
  HelpCircle,
  Laptop,
  Lightbulb,
  ListChecks,
  Moon,
  MoreHorizontal,
  MousePointerClick,
  PanelLeft,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat,
  Rocket,
  RotateCw,
  Server,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Split,
  Square,
  Sun,
  Terminal,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type {
  ChatAttachment,
  ChatMessage,
  PlanItem,
  PublishedAgent,
  QuestionPromptCard,
  Role,
  TraceStep,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { resolveRoleVisual } from '../lib/roleVisuals';
import { useCoveStore } from '../store/useCoveStore';
import { MarkdownContent } from './MarkdownContent';
import { MascotAvatar } from './MascotAvatar';
import { GlassSelect } from './ui/GlassSelect';
import { ModelCascadePicker } from './ui/ModelCascadePicker';
import { DecisionModal } from './DecisionModal';

interface SlashMenuItem {
  name: string;
  description: string;
  source: string;
  insertText?: string;
}

function humanizeTraceLabel(rawLabel: string | undefined, detail?: string): string {
  const label = (rawLabel || '').trim();
  const det = (detail || '').trim();
  const normalizedTarget = (label || det)
    .replace(/^(?:调用工具|调用|执行)\s+/, '')
    .replace(/^mcp__coveworker__/, 'coveworker/')
    .trim();

  if (/^(?:调用\s*)?manage_task$/i.test(label) || /^manage_task$/i.test(normalizedTarget)) {
    return '等待后台命令完成';
  }
  if (/^(?:调用工具\s*)?(?:Read|read_file)$/i.test(label)) return '读取文件';
  if (/^(?:调用工具\s*)?(?:Bash|run_command)$/i.test(label)) return '运行命令';
  if (/^(?:调用工具\s*)?(?:Edit|Write|MultiEdit|edit_file|write_file)$/i.test(label)) {
    return '编辑文件';
  }
  if (/^(?:调用工具\s*)?(?:Grep|Glob|LS)$/i.test(label)) return '检索代码';
  if (/^coveworker\/board_read$/i.test(normalizedTarget)) return '读取任务看板';
  if (/^coveworker\/plan_update$/i.test(normalizedTarget)) return '更新任务清单';
  if (/^coveworker\/worktree_merge$/i.test(normalizedTarget)) return '合并工作树分支';
  if (/^coveworker\/worktree_cleanup$/i.test(normalizedTarget)) return '清理过期工作树分支';
  if (/^coveworker\/worktree_diff$/i.test(normalizedTarget)) return '检查工作树变更';
  if (/^coveworker\/(?:context_read|context_publish)$/i.test(normalizedTarget)) return '同步任务上下文';
  if (/^coveworker\/goal_upsert$/i.test(normalizedTarget)) return '创建/更新看板任务';
  if (/^coveworker\/goal_dependency$/i.test(normalizedTarget)) return '编排任务前后置依赖';
  if (/^coveworker\/(?:lead_dispatch|subagent_spawn|subagent_send|role_dispatch)$/i.test(normalizedTarget)) {
    return '派发独立分支专才推进';
  }
  if (/^coveworker\/decision_create$/i.test(normalizedTarget)) return '生成拍板决策卡';
  if (/^toolu_[A-Za-z0-9_-]+$/.test(label)) return '工具返回结果';
  return label || '执行步骤';
}

function normalizeTraceSteps(rawSteps: TraceStep[] | undefined | null): TraceStep[] {
  if (!rawSteps || rawSteps.length === 0) return [];
  let list = rawSteps;
  if (list.length >= 2 && list.length % 2 === 0) {
    const half = list.length / 2;
    let exactDouble = true;
    for (let i = 0; i < half; i += 1) {
      const a = list[i];
      const b = list[half + i];
      if (
        a.kind !== b.kind ||
        (a.label || '') !== (b.label || '') ||
        (a.detail || '') !== (b.detail || '')
      ) {
        exactDouble = false;
        break;
      }
    }
    if (exactDouble) {
      list = list.slice(0, half);
    }
  }

  const seenIds = new Set<string>();
  const out: TraceStep[] = [];
  for (const step of list) {
    if (step.id) {
      if (seenIds.has(step.id)) continue;
      seenIds.add(step.id);
    }
    const rawLabel = (step.label || '').trim();
    const rawDetail = (step.detail || '').trim();
    if (rawLabel === '执行 system_message' && !rawDetail) continue;
    if (
      /^toolu_[A-Za-z0-9_-]+$/.test(rawLabel) &&
      !/requested permissions|requires approval|error|failed|denied/i.test(rawDetail)
    ) {
      continue;
    }
    const nextLabel = humanizeTraceLabel(rawLabel, rawDetail);
    const nextDetail =
      /^coveworker\/[a-z_]+$/i.test(rawDetail) && nextLabel !== '执行步骤' ? undefined : step.detail;
    out.push({
      ...step,
      label: nextLabel,
      ...(nextDetail !== undefined ? { detail: nextDetail } : { detail: undefined }),
    });
  }
  return out;
}

const BUILTIN_SLASH_COMMANDS: SlashMenuItem[] = [
  {
    name: 'grill-me',
    description: '渐进式澄清需求（触发对话内 ask_question 轻量选择题）',
    source: '内置命令',
    insertText: '/grill-me ',
  },
  {
    name: 'loop',
    description: '开启或停止周期巡检（例如：/loop 30s 检查测试是否全过）',
    source: '内置命令',
    insertText: '/loop 30s ',
  },
  {
    name: 'plan',
    description: '先输出分步方案与验收标准，确认后再动手改代码',
    source: '内置命令',
    insertText: '/plan ',
  },
  {
    name: 'compact',
    description: '立即压缩当前会话历史并保留关键锚点',
    source: '内置命令',
    insertText: '/compact',
  },
];

const SESSION_MODEL_PREFS_KEY = 'covestack-session-model-prefs-v1';

interface SessionModelPref {
  engineId?: string;
  model?: string;
  effort?: string;
}

function loadSessionModelPrefs(): Record<string, SessionModelPref> {
  try {
    const raw = localStorage.getItem(SESSION_MODEL_PREFS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export const ChatWorkspace: React.FC = () => {
  const {
    theme,
    toggleTheme,
    actor,
    nodes,
    publishedAgents,
    pickedUiElements,
    removePickedUiElement,
    clearPickedUiElements,
    openWorktreeReview,
    openShareModal,
    handoffSession,
    toggleShareSession,
    requestSessionMerge,
    sessions,
    activeSessionId,
    projects,
    activeProjectId,
    selectProject,
    draftTask,
    goals,
    decisions,
    worktrees,
    activeRuns,
    goalActivityByGoalId,
    loops,
    messagesBySession,
    streamingBySession,
    planBySession,
    archivedPlanBySession,
    planFloatingVisibleBySession,
    planManualReopenBySession,
    sendingSessionIds,
    queuedChatsBySession,
    enqueueChat,
    removeQueuedChat,
    sendQueuedChatNow,
    roles,
    skills,
    engines,
    quotas,
    coopState,
    refreshCoopState,
    rightPaneOpen,
    setRightPaneOpen,
    setRightPaneTab,
    sidebarCollapsed,
    toggleSidebarCollapsed,
    openTabIdsByProject,
    closeSessionTab,
    clearSessionPlan,
    dismissSessionPlanCard,
    reopenSessionPlanCard,
    activeDecisionModal,
    setActiveDecisionModal,
    selectSession,
    openPmoConsole,
    openTaskCabin,
    startDraftTask,
    setDraftTaskTrack,
    cancelDraftTask,
    submitDraftTask,
    rotatePrimaryPmo,
    handoffNextStage,
    mergeWorktreeLocal,
    sendChat,
    cancelSession,
    deleteSession,
    refreshBoard,
    refreshRoles,
    showToast,
  } = useCoveStore();

  const isMember = actor?.kind === 'member';

  const [input, setInput] = useState('');
  const [selectedRoleId, setSelectedRoleId] = useState('role-pmo');
  const [sessionModelPrefs, setSessionModelPrefs] = useState<Record<string, SessionModelPref>>(() =>
    loadSessionModelPrefs()
  );
  const [permissionPreset, setPermissionPreset] = useState<'auto' | 'skip_confirm' | 'read_only'>(
    'auto'
  );

  // Published Genie / SSH Node / Parallel Fan-out State
  const [selectedPublishedAgentId, setSelectedPublishedAgentId] = useState<string>('');
  const [selectedExecNodeId, setSelectedExecNodeId] = useState<string>('');
  const [parallelEnabled, setParallelEnabled] = useState(false);
  const [parallelAgentId, setParallelAgentId] = useState<string>('');
  const [parallelNodeId, setParallelNodeId] = useState<string>('');

  // Handoff Popover State
  const [handoffPopoverOpen, setHandoffPopoverOpen] = useState(false);
  const [handoffTargetAgentId, setHandoffTargetAgentId] = useState<string>('');
  const [handoffTargetNodeId, setHandoffTargetNodeId] = useState<string>('');
  const [handoffNote, setHandoffNote] = useState('');
  const [handoffCriteria, setHandoffCriteria] = useState('');
  const [submittingHandoff, setSubmittingHandoff] = useState(false);
  const [requestingMerge, setRequestingMerge] = useState(false);
  const [syncLocalChanges, setSyncLocalChanges] = useState(false);

  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [selectedCoopOffer, setSelectedCoopOffer] = useState<{
    peerId: string;
    peerName: string;
    offerId: string;
    engineName: string;
    isSubscriptionCli: boolean;
  } | null>(null);
  const [skillQuery, setSkillQuery] = useState<string | null>(null);
  const [skillIndex, setSkillIndex] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [routingPopoverOpen, setRoutingPopoverOpen] = useState(false);
  const [savingRoutingRole, setSavingRoutingRole] = useState<string>('');
  const [acceptingGoalId, setAcceptingGoalId] = useState<string>('');
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [mergingWt, setMergingWt] = useState(false);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const [expandedAnchors, setExpandedAnchors] = useState<Record<string, boolean>>({});
  const [streamingStepsCollapsed, setStreamingStepsCollapsed] = useState(true);
  const [planCardCollapsed, setPlanCardCollapsed] = useState(false);
  const [liveElapsedSec, setLiveElapsedSec] = useState(0);
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, Record<string, string>>>({});
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ url: string; fileName: string } | null>(
    null
  );
  const [artifactModal, setArtifactModal] = useState<{
    id: string;
    toolName: string;
    rawOutput: string;
  } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const compositionEndAtRef = useRef(0);

  const enabledAgents = useMemo(
    () => publishedAgents.filter((a) => a.enabled),
    [publishedAgents]
  );

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        setMentionQuery(null);
        setSkillQuery(null);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  const session = draftTask ? undefined : sessions.find((s) => s.id === activeSessionId);
  const activeGoal =
    !draftTask && session?.goalId ? goals.find((g) => g.id === session.goalId) : undefined;
  const overviewSession = activeGoal
    ? sessions.find((s) => s.goalId === activeGoal.id && s.pmoRole === 'task_overview') ||
      sessions.find((s) => s.goalId === activeGoal.id)
    : undefined;

  // Sibling branches under the same Goal (e.g., from Fan-out or multi-Genie dispatch)
  const siblingBranchSessions = useMemo(() => {
    if (!activeGoal) return [];
    const list = sessions.filter((s) => s.goalId === activeGoal.id && !s.archived);
    return list.length >= 2 ? list : [];
  }, [activeGoal, sessions]);

  const activeTaskWorktree = useMemo(() => {
    if (session?.worktreeId) {
      const exact = worktrees.find((w) => w.status === 'active' && w.id === session.worktreeId);
      if (exact) return exact;
    }
    if (!activeGoal) return undefined;
    return worktrees.find(
      (w) =>
        w.status === 'active' &&
        (w.id === activeGoal.worktreeId || w.goalId === activeGoal.id)
    );
  }, [session?.worktreeId, activeGoal, worktrees]);

  const isPmoConsole =
    !draftTask &&
    !isMember &&
    (session?.pmoRole === 'primary' || session?.pmoRole === 'archived_readonly');
  const isTeammateSharedReadOnly =
    !draftTask && isMember && Boolean(session) && session?.initiatorMemberId !== actor?.id;
  const isReadOnlyShift =
    (!draftTask && session?.pmoRole === 'archived_readonly') || isTeammateSharedReadOnly;
  const isTaskGenieSub = !draftTask && session?.pmoRole === 'task_genie';
  const isTaskOverviewLead = !draftTask && session?.pmoRole === 'task_overview';
  const isWorkerCabin = !draftTask && Boolean(session?.publishedAgentId || session?.execNodeId);
  const isRoleLocked = !draftTask && Boolean(session?.publishedAgentId);

  const messages: ChatMessage[] = draftTask
    ? []
    : activeSessionId
      ? messagesBySession[activeSessionId] || []
      : [];
  const streaming = draftTask
    ? null
    : activeSessionId
      ? streamingBySession[activeSessionId]
      : null;
  const activePlanItems = draftTask
    ? []
    : activeSessionId
      ? planBySession[activeSessionId] || []
      : [];
  const archivedPlanItems = useMemo(() => {
    if (draftTask || !activeSessionId) return [];
    const fromStore =
      activePlanItems.length > 0
        ? activePlanItems
        : archivedPlanBySession[activeSessionId] || [];
    if (fromStore.length > 0) return fromStore;
    const list = messagesBySession[activeSessionId] || [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const metaPlan = list[i].metadata?.planItems;
      if (Array.isArray(metaPlan) && metaPlan.length > 0) {
        return metaPlan as PlanItem[];
      }
    }
    return [];
  }, [draftTask, activeSessionId, activePlanItems, archivedPlanBySession, messagesBySession]);
  const isPlanCardVisible =
    !draftTask && activeSessionId
      ? activePlanItems.length > 0 && planFloatingVisibleBySession[activeSessionId] !== false
      : false;
  const isSending = draftTask
    ? Boolean(sendingSessionIds.__draft__)
    : activeSessionId
      ? Boolean(sendingSessionIds[activeSessionId]) ||
        session?.status === 'running' ||
        Boolean(streaming)
      : false;

  const isAllPlanDone =
    activePlanItems.length > 0 && activePlanItems.every((i) => i.status === 'completed');
  const isManualReopened = Boolean(
    activeSessionId && planManualReopenBySession[activeSessionId]
  );

  // Auto-clean and dismiss the floating checklist immediately (1.2s) once all items check off,
  // unless the user explicitly clicked the toolbar pill to inspect it manually.
  useEffect(() => {
    if (!activeSessionId || !isPlanCardVisible || !isAllPlanDone || isManualReopened) return;
    const timer = setTimeout(() => {
      dismissSessionPlanCard(activeSessionId);
    }, 1200);
    return () => clearTimeout(timer);
  }, [activeSessionId, isPlanCardVisible, isAllPlanDone, isManualReopened, dismissSessionPlanCard]);

  const currentPickedElements = useMemo(() => {
    const key = draftTask ? '__draft__' : activeSessionId;
    return pickedUiElements.filter((el) => el.sessionId === key || el.sessionId === activeSessionId);
  }, [pickedUiElements, draftTask, activeSessionId]);

  const currentQueuedChats = useMemo(
    () => (!draftTask && activeSessionId ? queuedChatsBySession[activeSessionId] || [] : []),
    [draftTask, activeSessionId, queuedChatsBySession]
  );

  const hasSendableInput = Boolean(
    input.trim() || attachments.length > 0 || currentPickedElements.length > 0
  );

  // Keep selectedPublishedAgentId & selectedExecNodeId synchronized
  useEffect(() => {
    if (isMember) {
      if (session?.publishedAgentId) {
        setSelectedPublishedAgentId(session.publishedAgentId);
        setSelectedExecNodeId(session.execNodeId || '');
      } else if (
        !selectedPublishedAgentId ||
        !enabledAgents.some((a) => a.id === selectedPublishedAgentId)
      ) {
        const first = enabledAgents[0];
        setSelectedPublishedAgentId(first?.id || '');
        setSelectedExecNodeId(first?.nodeIds[0] || '');
      }
    } else {
      if (session?.publishedAgentId) {
        setSelectedPublishedAgentId(session.publishedAgentId);
      } else if (draftTask) {
        setSelectedPublishedAgentId('');
      }
      if (session?.execNodeId) {
        setSelectedExecNodeId(session.execNodeId);
      } else if (draftTask) {
        setSelectedExecNodeId('');
      }
    }
    setParallelEnabled(false);
    setSyncLocalChanges(false);
    setHandoffPopoverOpen(false);
  }, [isMember, draftTask, session?.id, session?.publishedAgentId, session?.execNodeId, enabledAgents]);

  useEffect(() => {
    if (draftTask) {
      setSelectedRoleId('role-pmo');
    } else if (session?.pmoRole === 'task_overview') {
      setSelectedRoleId(activeGoal?.assignedRoleId || session.roleId);
    } else if (session?.roleId) {
      setSelectedRoleId(session.roleId);
    }
    setMoreMenuOpen(false);
  }, [Boolean(draftTask), session?.id, session?.roleId, session?.pmoRole, activeGoal?.assignedRoleId]);

  const roleMap = useMemo(() => new Map(roles.map((r) => [r.id, r])), [roles]);
  const engineMap = useMemo(() => new Map(engines.map((e) => [e.id, e])), [engines]);
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const activePublishedAgent: PublishedAgent | undefined = useMemo(
    () => enabledAgents.find((a) => a.id === selectedPublishedAgentId),
    [enabledAgents, selectedPublishedAgentId]
  );

  const allowedNodesForSelectedAgent = useMemo(() => {
    if (!activePublishedAgent) return nodes;
    return nodes.filter((n) => activePublishedAgent.nodeIds.includes(n.id));
  }, [activePublishedAgent, nodes]);

  useEffect(() => {
    if (activePublishedAgent) {
      if (
        !selectedExecNodeId ||
        !activePublishedAgent.nodeIds.includes(selectedExecNodeId)
      ) {
        setSelectedExecNodeId(activePublishedAgent.nodeIds[0] || '');
      }
    }
  }, [activePublishedAgent, selectedExecNodeId]);

  const activeRole = roleMap.get(selectedRoleId) || roles[0];
  const activeVisual = resolveRoleVisual(
    activePublishedAgent?.roleId || selectedRoleId || session?.roleId,
    roles
  );
  const activeEngine = activeRole ? engineMap.get(activeRole.primaryEngineId) : undefined;

  const prefContextKey = draftTask ? '__draft__' : activeSessionId || '__default__';
  const currentSessionPref = sessionModelPrefs[prefContextKey];

  const updateSessionModelPref = (
    patch: Partial<SessionModelPref> | null,
    targetKey = prefContextKey
  ) => {
    setSessionModelPrefs((prev) => {
      const next = { ...prev };
      if (patch === null) {
        delete next[targetKey];
      } else {
        next[targetKey] = { ...(next[targetKey] || {}), ...patch };
      }
      try {
        localStorage.setItem(SESSION_MODEL_PREFS_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  };

  const resolvedModelSelection = useMemo(() => {
    const isReadyEng = (e?: (typeof engines)[number]) =>
      Boolean(
        e &&
          e.id !== 'mock' &&
          (e.healthStatus === 'ok' || e.healthStatus === 'rate_limited')
      );
    const savedEng = currentSessionPref?.engineId
      ? engineMap.get(currentSessionPref.engineId)
      : undefined;
    const validSavedEng = isReadyEng(savedEng) ? savedEng : undefined;

    const fallbackTarget = !isReadyEng(activeEngine)
      ? activeRole?.fallbackChain.find((fb) => isReadyEng(engineMap.get(fb.engineId)))
      : undefined;
    const firstReadyEngine = engines.find((e) => isReadyEng(e));

    const effectiveEngine =
      validSavedEng ||
      (isReadyEng(activeEngine) ? activeEngine : undefined) ||
      (fallbackTarget ? engineMap.get(fallbackTarget.engineId) : undefined) ||
      firstReadyEngine ||
      activeEngine;

    const engineId = effectiveEngine?.id || activeRole?.primaryEngineId || 'gemini';
    const model =
      (validSavedEng && currentSessionPref?.model) ||
      (!currentSessionPref?.engineId && currentSessionPref?.model) ||
      (validSavedEng
        ? validSavedEng.defaultModel || validSavedEng.availableModels?.[0] || ''
        : isReadyEng(activeEngine)
          ? activeRole?.primaryModel || effectiveEngine?.defaultModel || ''
          : fallbackTarget?.model || effectiveEngine?.defaultModel || '');

    const rawEffort =
      currentSessionPref?.effort !== undefined
        ? currentSessionPref.effort
        : (isReadyEng(activeEngine) ? activeRole?.primaryEffort : fallbackTarget?.effort) ||
          effectiveEngine?.defaultEffort ||
          'medium';

    const allowedEfforts = effectiveEngine?.modelEfforts?.[model];
    const effort =
      allowedEfforts && allowedEfforts.length === 0
        ? ''
        : allowedEfforts && allowedEfforts.length > 0 && rawEffort && !allowedEfforts.includes(rawEffort)
          ? allowedEfforts.includes('medium')
            ? 'medium'
            : allowedEfforts[allowedEfforts.length - 1]
          : rawEffort;

    return { engineId, model, effort };
  }, [currentSessionPref, engines, engineMap, activeEngine, activeRole]);

  const isTauriDesktop =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

  const openTabSessions = useMemo(() => {
    const ids = openTabIdsByProject[activeProjectId] || [];
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const list = ids
      .map((id) => byId.get(id))
      .filter((s): s is NonNullable<typeof s> => Boolean(s && s.mode !== 'side_ask'));
    if (session && !list.some((s) => s.id === session.id)) {
      list.push(session);
    }
    if (list.length === 0) {
      const primary = sessions.find((s) => s.pmoRole === 'primary');
      if (primary) list.push(primary);
    }
    return list;
  }, [openTabIdsByProject, activeProjectId, sessions, session]);

  const hasConversationMessages = useMemo(
    () => messages.some((m) => m.senderType !== 'system'),
    [messages]
  );
  const isCenteredHero =
    !isReadOnlyShift && (Boolean(draftTask) || (!hasConversationMessages && !streaming));

  const syncTextareaHeight = useCallback(
    (el: HTMLTextAreaElement | null = textareaRef.current) => {
      if (!el) return;
      el.style.height = 'auto';
      const nextHeight = Math.max(44, el.scrollHeight);
      if (isCenteredHero) {
        el.style.height = `${nextHeight}px`;
        el.style.overflowY = 'hidden';
      } else {
        const viewportCap = Math.max(360, Math.floor(window.innerHeight * 0.68));
        el.style.height = `${Math.min(nextHeight, viewportCap)}px`;
        el.style.overflowY = nextHeight > viewportCap ? 'auto' : 'hidden';
      }
    },
    [isCenteredHero]
  );

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [input, activeSessionId, Boolean(draftTask), syncTextareaHeight]);

  const hasStaleStages = Boolean(activeGoal && (activeGoal.staleStages?.length ?? 0) > 0);
  const pendingDecisions = useMemo(
    () => decisions.filter((d) => d.status === 'pending'),
    [decisions]
  );

  const primaryBranchMonitors = useMemo(() => {
    if (!isPmoConsole || draftTask || isMember) return [];
    const activeWts = worktrees.filter(
      (w) => w.projectId === activeProjectId && w.status === 'active'
    );
    const candidateGoals = goals.filter((g) => {
      if (g.projectId !== activeProjectId || g.status === 'done') return false;
      const hasLiveRun = activeRuns.some(
        (r) =>
          r.goalId === g.id &&
          (r.status === 'running' || r.status === 'queued' || r.status === 'stalled')
      );
      const hasActiveWt = activeWts.some((w) => w.goalId === g.id || w.id === g.worktreeId);
      return (
        hasLiveRun ||
        hasActiveWt ||
        g.status === 'developing' ||
        g.status === 'testing' ||
        g.status === 'awaiting_acceptance'
      );
    });

    return candidateGoals.slice(0, 5).map((g) => {
      const liveRun = activeRuns.find(
        (r) =>
          r.goalId === g.id &&
          (r.status === 'running' || r.status === 'queued' || r.status === 'stalled')
      );
      const wt =
        activeWts.find((w) => w.id === g.worktreeId) ||
        activeWts.find((w) => w.goalId === g.id);
      const activity = goalActivityByGoalId[g.id];
      const specRoleId = liveRun?.roleId || g.assignedRoleId || 'role-backend';
      const specRole = roleMap.get(specRoleId);
      const runEngId = liveRun?.engineId || specRole?.primaryEngineId || '';
      const runEng = engineMap.get(runEngId);
      const runModel = liveRun?.model || specRole?.primaryModel || '';
      const shortEngLabel = runEng
        ? runEng.name
            .replace(/\s*\/\s*Gemini CLI/i, '')
            .replace(/\s*CLI.*$/i, '')
            .trim()
        : runEngId;
      const stepHint = liveRun
        ? liveRun.status === 'stalled'
          ? '响应停滞'
          : activity?.label
            ? humanizeTraceLabel(activity.label, activity.previewText)
            : '分支执行中'
        : g.status === 'awaiting_acceptance' || wt
          ? '已完成待验收'
          : '待推进';

      return {
        goal: g,
        liveRun,
        worktree: wt,
        roleId: specRoleId,
        roleName: specRole?.name || '专才',
        engineBadge: [shortEngLabel, runModel].filter(Boolean).join(' · '),
        stepHint,
        isReadyToAccept: !liveRun && (Boolean(wt) || g.status === 'awaiting_acceptance'),
      };
    });
  }, [
    isPmoConsole,
    draftTask,
    isMember,
    worktrees,
    activeProjectId,
    goals,
    activeRuns,
    goalActivityByGoalId,
    roleMap,
    engineMap,
  ]);

  const handleQuickAcceptBranch = async (goalId: string, worktreeId?: string) => {
    if (acceptingGoalId) return;
    setAcceptingGoalId(goalId);
    try {
      if (worktreeId) {
        await mergeWorktreeLocal(worktreeId, { autoStash: true });
      }
      await api.updateGoal(goalId, { status: 'done' });
      await refreshBoard();
      if (!worktreeId) {
        showToast('已确认验收结单');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '验收合流失败');
    } finally {
      setAcceptingGoalId('');
    }
  };

  const handleApplyStageRoute = async (
    targetRoleIds: string[],
    engineId: string,
    model: string,
    effort: string,
    alsoSyncPrimarySession = false
  ) => {
    const key = targetRoleIds.join(',');
    setSavingRoutingRole(key);
    try {
      await Promise.all(
        targetRoleIds.map((rid) =>
          api.updateRole(rid, {
            primaryEngineId: engineId,
            primaryModel: model,
            ...(effort ? { primaryEffort: effort } : {}),
          })
        )
      );
      if (alsoSyncPrimarySession) {
        updateSessionModelPref({
          engineId,
          model,
          ...(effort ? { effort } : {}),
        });
      }
      await refreshRoles();
      const engName = engineMap.get(engineId)?.name.replace(/\s*CLI.*$/i, '').trim() || engineId;
      showToast(`已更新分工路由 → ${engName} · ${model}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新分工路由失败');
    } finally {
      setSavingRoutingRole('');
    }
  };

  // Determine member submission block reason (quota / empty grant)
  const memberSubmitBlockedReason = useMemo(() => {
    if (!isMember) return null;
    if (isTeammateSharedReadOnly) return '团队共享只读会话';
    if (enabledAgents.length === 0) return '管理员暂未发布可用 Genie';
    const target = activePublishedAgent;
    if (!target) return '请先选择要调用的 Genie';
    if (target.remainingRuns24h !== undefined && target.remainingRuns24h <= 0) {
      return '该 Genie 今日调用次数已用完';
    }
    if (target.remainingTokens24h !== undefined && target.remainingTokens24h <= 0) {
      return '该 Genie 今日 Token 额度已用完';
    }
    return null;
  }, [isMember, isTeammateSharedReadOnly, enabledAgents.length, activePublishedAgent]);

  // Handoff candidates
  const handoffCandidates = useMemo(() => {
    return enabledAgents.filter((a) => a.id !== session?.publishedAgentId);
  }, [enabledAgents, session?.publishedAgentId]);

  const canHandoffCurrentSession = useMemo(() => {
    if (!session || isReadOnlyShift || isSending || handoffCandidates.length === 0) return false;
    const hasCompletedRoleTurn = messages.some((m) => m.senderType === 'role');
    if (!hasCompletedRoleTurn) return false;
    if (isMember && session.publishedAgentId) {
      const currentAg = publishedAgents.find((a) => a.id === session.publishedAgentId);
      if (currentAg && !currentAg.allowHandoff) return false;
    }
    return true;
  }, [session, isReadOnlyShift, isSending, handoffCandidates.length, messages, isMember, publishedAgents]);

  useEffect(() => {
    if (!streaming) {
      setLiveElapsedSec(0);
      setStreamingStepsCollapsed(true);
      return;
    }
    const tick = () => {
      setLiveElapsedSec(Math.max(0, Math.floor((Date.now() - streaming.startedAt) / 1000)));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [streaming?.runId, streaming?.startedAt, Boolean(streaming)]);

  useEffect(() => {
    if (!isCenteredHero) {
      scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length, streaming?.text, streaming?.steps.length, isCenteredHero]);

  const remoteCoopOffers = useMemo(() => {
    if (!coopState || coopState.mode !== 'host') return [];
    const out: Array<{
      peerId: string;
      peerName: string;
      offerId: string;
      engineName: string;
      isSubscriptionCli: boolean;
      defaultModel: string;
    }> = [];
    for (const p of coopState.peers) {
      if (p.peerId === coopState.selfPeerId || !p.online) continue;
      for (const o of p.offers) {
        if (o.permission === 'off') continue;
        out.push({
          peerId: p.peerId,
          peerName: p.name,
          offerId: o.offerId,
          engineName: o.engineName,
          isSubscriptionCli: o.isSubscriptionCli,
          defaultModel: o.defaultModel,
        });
      }
    }
    return out;
  }, [coopState]);

  const filteredCoopMentionOffers = useMemo(() => {
    if (mentionQuery === null || isMember) return [];
    const q = mentionQuery.toLowerCase();
    return remoteCoopOffers.filter(
      (o) =>
        !q ||
        o.peerName.toLowerCase().includes(q) ||
        o.engineName.toLowerCase().includes(q)
    );
  }, [mentionQuery, remoteCoopOffers, isMember]);

  const filteredMentionRoles = useMemo(() => {
    if (mentionQuery === null || isMember) return [];
    const q = mentionQuery.toLowerCase();
    return roles.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.slug.toLowerCase().includes(q) ||
        r.title.toLowerCase().includes(q)
    );
  }, [mentionQuery, roles, isMember]);

  const filteredSkills = useMemo<SlashMenuItem[]>(() => {
    if (skillQuery === null || isMember) return [];
    const q = skillQuery.toLowerCase();
    const merged: SlashMenuItem[] = [
      ...BUILTIN_SLASH_COMMANDS,
      ...skills.map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
      })),
    ];
    const seen = new Set<string>();
    return merged.filter((item) => {
      if (seen.has(item.name)) return false;
      seen.add(item.name);
      return item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q);
    });
  }, [skillQuery, skills, isMember]);

  const detectMentionTrigger = (text: string, cursorPos: number) => {
    if (isMember) return;
    const before = text.slice(0, cursorPos);
    const roleMatch = before.match(/@([^\s@]*)$/);
    if (roleMatch) {
      setMentionQuery(roleMatch[1]);
      setMentionIndex(0);
      setSkillQuery(null);
      return;
    }
    const skillMatch = before.match(/(?:^|\s)\/([^\s/]*)$/);
    if (skillMatch) {
      setSkillQuery(skillMatch[1]);
      setSkillIndex(0);
      setMentionQuery(null);
      return;
    }
    setMentionQuery(null);
    setSkillQuery(null);
  };

  const insertMention = (role: Role) => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? input.length;
    const before = input.slice(0, cursor);
    const after = input.slice(cursor);
    const replaced = before.replace(/@([^\s@]*)$/, `@${role.name} `);
    setInput(replaced + after);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      el?.focus();
      const pos = replaced.length;
      el?.setSelectionRange(pos, pos);
    });
  };

  const insertSkill = (skill: SlashMenuItem) => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? input.length;
    const before = input.slice(0, cursor);
    const after = input.slice(cursor);
    const replacement = skill.insertText ?? `/${skill.name} `;
    const replaced = before.replace(/(^|\s)\/([^\s/]*)$/, `$1${replacement}`);
    setInput(replaced + after);
    setSkillQuery(null);
    requestAnimationFrame(() => {
      el?.focus();
      const pos = replaced.length;
      el?.setSelectionRange(pos, pos);
    });
  };

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const picked = Array.from(fileList);
    if (!picked.length || isReadOnlyShift || isMember) return;
    if (attachments.length + picked.length > 10) {
      showToast('单次最多附加 10 个文件或图片');
      return;
    }
    setUploadingFiles(true);
    try {
      const uploaded = await Promise.all(picked.map((file) => api.uploadFile(file)));
      setAttachments((prev) => [...prev, ...uploaded]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '上传附件失败');
    } finally {
      setUploadingFiles(false);
    }
  };

  const handleSend = async () => {
    const canQueueWhileRunning =
      isSending && !draftTask && Boolean(activeSessionId) && !(selectedCoopOffer && coopState?.mode === 'host');
    if (
      (!input.trim() && attachments.length === 0 && currentPickedElements.length === 0) ||
      (isSending && !canQueueWhileRunning) ||
      uploadingFiles ||
      isReadOnlyShift ||
      Boolean(memberSubmitBlockedReason)
    ) {
      return;
    }

    const rawTypedInput = input.trim();
    if (isSending && /^\/compact$/i.test(rawTypedInput)) {
      showToast('请等当前回合执行结束后再压缩上下文');
      return;
    }

    let content = rawTypedInput || '请根据选中的内容处理';
    if (currentPickedElements.length > 0) {
      const pickedContext = currentPickedElements
        .map((el) => {
          const styleEntries = Object.entries(el.computedStyles || {})
            .slice(0, 6)
            .map(([k, v]) => `${k}: ${v}`)
            .join('; ');
          return [
            `[点选界面元素 <${el.tagName}> \`${el.selector}\`]`,
            el.textPreview ? `文本: ${el.textPreview}` : '',
            styleEntries ? `样式: ${styleEntries}` : '',
            el.htmlSnippet ? `HTML: ${el.htmlSnippet.slice(0, 260)}` : '',
          ]
            .filter(Boolean)
            .join('\n');
        })
        .join('\n\n');
      content = `${pickedContext}\n\n${content}`;
    }

    const currentAttachments = attachments;
    setInput('');
    setAttachments([]);
    clearPickedUiElements(draftTask ? '__draft__' : activeSessionId);
    setMentionQuery(null);
    setSkillQuery(null);

    if (!isMember && !draftTask && activeSessionId && /^\/compact$/i.test(content)) {
      try {
        await api.compactSession(activeSessionId);
        await selectSession(activeSessionId);
        showToast('已压缩当前会话上下文并保留关键锚点');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '压缩会话失败');
      }
      return;
    }

    if (!isMember && !draftTask && activeSessionId && /^\/loop(?:\s+|$)/i.test(content)) {
      const rest = content.replace(/^\/loop\s*/i, '').trim();
      if (/^(stop|cancel|停止)$/i.test(rest)) {
        const activeInSession = loops.filter(
          (l) =>
            l.sessionId === activeSessionId && (l.status === 'active' || l.status === 'paused')
        );
        await Promise.all(activeInSession.map((l) => api.deleteLoop(l.id)));
        showToast(activeInSession.length > 0 ? '已停止本会话定时巡检' : '当前没有运行中的巡检');
        return;
      }
      const match = rest.match(/^(\d+)\s*(s|sec|m|min|h|hr)?\s+([\s\S]+)$/i);
      if (!match) {
        showToast('用法：/loop 30s 检查测试是否全过（或 /loop stop 停止）');
        return;
      }
      const rawNum = Number(match[1]);
      const unit = (match[2] || 's').toLowerCase();
      const mult = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
      const intervalSec = Math.max(10, rawNum * mult);
      const loopPrompt = match[3].trim();
      try {
        await api.createLoop({
          projectId: activeProjectId,
          sessionId: activeSessionId,
          goalId: activeGoal?.id ?? null,
          prompt: loopPrompt,
          intervalSec,
        });
        showToast(`已开启定时巡检：每 ${intervalSec}s 执行`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '创建定时巡检失败');
      }
      return;
    }

    // Dispatch directly to selected Co-op friend's isolated sandbox when chosen via @mention
    if (!isMember && selectedCoopOffer && coopState?.mode === 'host' && activeProjectId) {
      const target = selectedCoopOffer;
      setSelectedCoopOffer(null);
      try {
        await api.dispatchCoopTask({
          projectId: activeProjectId,
          goalId: activeGoal?.id ?? undefined,
          prompt: content,
          targetPeerId: target.peerId,
          offerId: target.offerId,
        });
        await refreshBoard();
        await refreshCoopState();
        showToast(
          `已派发隔离任务给 ${target.peerName} 的 ${target.engineName}，完成后将回传 Worktree 补丁供 PMO 审核`
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : '派发联机任务失败');
      }
      return;
    }

    // Launch a new task when in draftTask OR when Member has no active session yet
    if (draftTask || (isMember && !activeSessionId)) {
      const pubId = isMember
        ? selectedPublishedAgentId
        : selectedPublishedAgentId || undefined;
      const nodeId = selectedExecNodeId || undefined;
      const chosenNode = nodeId ? nodes.find((n) => n.id === nodeId) : undefined;

      const draftSavedPref = sessionModelPrefs.__draft__;
      await submitDraftTask({
        content,
        publishedAgentId: pubId,
        execNodeId: nodeId,
        syncLocalChanges:
          !isMember && chosenNode?.kind === 'ssh' && syncLocalChanges ? true : undefined,
        ...(parallelEnabled && pubId && parallelAgentId
          ? {
              parallelTarget: {
                publishedAgentId: parallelAgentId,
                execNodeId: parallelNodeId || undefined,
              },
            }
          : {}),
        roleId: !pubId ? selectedRoleId : undefined,
        engineOverride: !pubId ? resolvedModelSelection.engineId || undefined : undefined,
        modelOverride: !pubId ? resolvedModelSelection.model || undefined : undefined,
        effortOverride: !pubId ? resolvedModelSelection.effort || undefined : undefined,
        permissionPreset,
        attachments: currentAttachments.length ? currentAttachments : undefined,
      });
      const createdSid = useCoveStore.getState().activeSessionId;
      if (draftSavedPref && createdSid) {
        updateSessionModelPref(draftSavedPref, createdSid);
      }
      setParallelEnabled(false);
      return;
    }

    if (!activeSessionId) return;
    const chatPayload = {
      content,
      ...(session?.publishedAgentId
        ? { publishedAgentId: session.publishedAgentId }
        : selectedPublishedAgentId
          ? { publishedAgentId: selectedPublishedAgentId }
          : {}),
      ...(session?.execNodeId
        ? { execNodeId: session.execNodeId }
        : selectedExecNodeId
          ? { execNodeId: selectedExecNodeId }
          : {}),
      roleId: selectedRoleId,
      engineOverride: resolvedModelSelection.engineId || undefined,
      modelOverride: resolvedModelSelection.model || undefined,
      effortOverride: resolvedModelSelection.effort || undefined,
      permissionPreset,
      attachments: currentAttachments.length ? currentAttachments : undefined,
    };

    if (isSending) {
      enqueueChat(activeSessionId, chatPayload, rawTypedInput);
      return;
    }

    await sendChat(activeSessionId, chatPayload);
  };

  const handleConfirmHandoff = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!session || !handoffTargetAgentId || submittingHandoff) return;
    setSubmittingHandoff(true);
    try {
      await handoffSession(session.id, {
        targetPublishedAgentId: handoffTargetAgentId,
        targetExecNodeId: handoffTargetNodeId || undefined,
        handoffNote: handoffNote.trim() || undefined,
        acceptanceCriteria: handoffCriteria.trim() || undefined,
      });
      setHandoffPopoverOpen(false);
      setHandoffNote('');
      setHandoffCriteria('');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '跨 Genie 接力失败');
    } finally {
      setSubmittingHandoff(false);
    }
  };

  const handleToggleGoalTrack = async () => {
    if (!activeGoal) return;
    const nextTrack = activeGoal.track === 'side' ? 'main' : 'side';
    try {
      await api.updateGoal(activeGoal.id, { track: nextTrack });
      await refreshBoard();
      showToast(nextTrack === 'main' ? '已升格为主线任务' : '已转为支线快任务');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '切换任务轨道失败');
    }
  };

  const handleHandoffNext = async () => {
    if (!activeGoal || handoffBusy) return;
    setHandoffBusy(true);
    try {
      await handoffNextStage(activeGoal.id);
    } finally {
      setHandoffBusy(false);
    }
  };

  const handleMergeWorktree = async () => {
    if (!activeTaskWorktree || mergingWt) return;
    setMergingWt(true);
    try {
      await mergeWorktreeLocal(activeTaskWorktree.id);
    } finally {
      setMergingWt(false);
    }
  };

  const handleDiscardWorktree = async () => {
    if (!activeTaskWorktree) return;
    try {
      await api.cleanupWorktree(activeTaskWorktree.id, true);
      await refreshBoard();
      showToast('已丢弃临时工作树变更');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '丢弃工作树失败');
    }
  };

  const handleCaptureIdea = async () => {
    if (!input.trim()) {
      showToast('先输入一句想法再记入灵感表');
      return;
    }
    try {
      await api.createIdea(activeProjectId, input.trim());
      setInput('');
      await refreshBoard();
      showToast('已收入灵感表');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存灵感失败');
    }
  };

  const openArtifact = async (artifactId: string) => {
    try {
      const art = await api.getArtifact(artifactId);
      setArtifactModal(art);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加载折叠日志失败');
    }
  };

  const isPendingQuestionCard = (msg: ChatMessage) =>
    msg.senderType === 'system' &&
    msg.metadata?.kind === 'ask_question' &&
    (msg.metadata.questionCard as QuestionPromptCard | undefined)?.status !== 'answered';

  const renderSystemChip = (msg: ChatMessage) => {
    // 1. Apple Handoff Timeline Card (cross-Genie / cross-node relay)
    if (msg.metadata?.kind === 'agent_handoff') {
      let parsed: {
        fromAgentId?: string;
        toAgentId?: string;
        baseCommitSha?: string;
        sourceHeadSha?: string;
        filesChanged?: string[];
        handoffNote?: string;
        acceptanceCriteria?: string;
      } = {};
      try {
        parsed = JSON.parse(msg.content) as typeof parsed;
      } catch {
        parsed = (msg.metadata as typeof parsed) || {};
      }
      const fromAg = publishedAgents.find((a) => a.id === parsed.fromAgentId);
      const toAg = publishedAgents.find((a) => a.id === parsed.toAgentId);
      const fromVis = resolveRoleVisual(fromAg?.roleId || parsed.fromAgentId, roles);
      const toVis = resolveRoleVisual(toAg?.roleId || parsed.toAgentId, roles);
      const fromName = fromAg?.name || fromVis.fallbackName;
      const toName = toAg?.name || toVis.fallbackName;
      const fileCount = Array.isArray(parsed.filesChanged) ? parsed.filesChanged.length : 0;

      return (
        <div key={msg.id} className="mx-auto w-full max-w-2xl">
          <div className="cw-glass rounded-2xl border border-[var(--cw-border)] px-4 py-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium text-[var(--cw-text)]">
                <MascotAvatar
                  avatarKey={fromVis.avatarKey}
                  accentColor={fromVis.accentColor}
                  size={20}
                />
                <span>{fromName}</span>
                <ArrowRight className="h-3.5 w-3.5 text-[var(--cw-text-faint)]" />
                <MascotAvatar
                  avatarKey={toVis.avatarKey}
                  accentColor={toVis.accentColor}
                  size={20}
                />
                <span>{toName}</span>
              </div>

              <div className="flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--cw-text-muted)]">
                {parsed.baseCommitSha && (
                  <span className="rounded-full bg-[var(--cw-card-soft)] px-2 py-0.5">
                    快照 {(parsed.sourceHeadSha || parsed.baseCommitSha).slice(0, 7)}
                  </span>
                )}
                {fileCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-blue-500/12 px-2 py-0.5 font-sans text-blue-500">
                    <FileCode2 className="h-3 w-3" />
                    <span>{fileCount} 个变更文件</span>
                  </span>
                )}
              </div>
            </div>

            {(parsed.handoffNote || parsed.acceptanceCriteria) && (
              <div className="mt-2 space-y-1 border-t border-[var(--cw-border)] pt-2 text-[11.5px] text-[var(--cw-text-muted)]">
                {parsed.handoffNote && <div>交接说明：{parsed.handoffNote}</div>}
                {parsed.acceptanceCriteria && <div>验收标准：{parsed.acceptanceCriteria}</div>}
              </div>
            )}
          </div>
        </div>
      );
    }

    // 2. Interactive Clarification Question Card
    const qCard =
      msg.metadata?.kind === 'ask_question'
        ? (msg.metadata.questionCard as QuestionPromptCard | undefined)
        : undefined;

    if (qCard) {
      const draftAnswers = questionDrafts[qCard.id] || {};
      const isAnswered = qCard.status === 'answered';
      return (
        <div key={msg.id} className="w-full">
          <div className="cw-composer-shell rounded-[22px] px-5 py-3.5 text-xs">
            <div className="space-y-3.5">
              {qCard.questions.map((q) => {
                const chosen = isAnswered ? qCard.answers?.[q.id] : draftAnswers[q.id];
                const matchesPreset = q.options.some((opt) => opt.label === chosen);
                const customAnswer = chosen && !matchesPreset ? chosen : '';
                return (
                  <div key={q.id} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 pb-1">
                      <span className="flex items-center gap-2 text-[13.5px] font-semibold tracking-tight text-[var(--cw-text)]">
                        <HelpCircle className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
                        <span>{q.question}</span>
                      </span>
                      {isAnswered && (
                        <span className="shrink-0 rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)]">
                          已确认
                        </span>
                      )}
                    </div>
                    <div className="space-y-0.5">
                      {q.options.map((opt, idx) => {
                        const selected = chosen === opt.label;
                        const hasRecText = /推荐|recommended/i.test(opt.label);
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={isAnswered || isReadOnlyShift}
                            onClick={() =>
                              setQuestionDrafts((prev) => ({
                                ...prev,
                                [qCard.id]: { ...(prev[qCard.id] || {}), [q.id]: opt.label },
                              }))
                            }
                            className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition ${
                              selected
                                ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-text)]'
                                : 'text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]'
                            } disabled:cursor-default`}
                          >
                            <span
                              className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[11px] transition ${
                                selected
                                  ? 'bg-[var(--cw-text)] font-semibold text-[var(--cw-bg)]'
                                  : 'bg-[var(--cw-card-soft)] font-medium text-[var(--cw-text-muted)]'
                              }`}
                            >
                              {idx + 1}
                            </span>
                            <span className="text-[13px] leading-snug">
                              {opt.recommended && !hasRecText ? '(推荐) ' : ''}
                              {opt.label}
                            </span>
                          </button>
                        );
                      })}
                      {!isAnswered && !isReadOnlyShift && (
                        <div className="flex items-center gap-2.5 rounded-xl px-2.5 py-1.5 hover:bg-[var(--cw-surface-hover)]">
                          <span
                            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[11px] ${
                              customAnswer
                                ? 'bg-[var(--cw-text)] font-semibold text-[var(--cw-bg)]'
                                : 'bg-[var(--cw-card-soft)] font-medium text-[var(--cw-text-muted)]'
                            }`}
                          >
                            {q.options.length + 1}
                          </span>
                          <input
                            value={customAnswer}
                            onChange={(e) =>
                              setQuestionDrafts((prev) => ({
                                ...prev,
                                [qCard.id]: { ...(prev[qCard.id] || {}), [q.id]: e.target.value },
                              }))
                            }
                            placeholder="其他想法（直接输入你的回答）"
                            className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--cw-text)] placeholder:text-[var(--cw-text-faint)] outline-none"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {!isAnswered && !isReadOnlyShift && (
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  disabled={qCard.questions.some((q) => !draftAnswers[q.id]?.trim())}
                  onClick={async () => {
                    if (!activeSessionId) return;
                    try {
                      const res = await api.answerQuestionCard(
                        activeSessionId,
                        qCard.id,
                        draftAnswers
                      );
                      await sendChat(activeSessionId, {
                        content: `【澄清回复】\n${res.formattedReply}`,
                        roleId: selectedRoleId,
                        engineOverride: resolvedModelSelection.engineId || undefined,
                        modelOverride: resolvedModelSelection.model || undefined,
                        effortOverride: resolvedModelSelection.effort || undefined,
                        permissionPreset,
                      });
                    } catch (err) {
                      showToast(err instanceof Error ? err.message : '提交澄清回答失败');
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cw-text)] px-4 py-1.5 text-[12px] font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-35"
                >
                  <span>确认</span>
                  <CornerDownLeft className="h-3.5 w-3.5 opacity-80" />
                </button>
              </div>
            )}
          </div>
        </div>
      );
    }

    // 3. PMO Shift Rotation & Context Compaction Anchor (collapsed pill by default)
    const isCompactionAnchor =
      msg.metadata?.kind === 'compaction_anchor' ||
      msg.content.trim().startsWith('### 上下文已锚点压缩');
    const isHandoffAnchor =
      isCompactionAnchor ||
      msg.metadata?.kind === 'pmo_rotation_anchor' ||
      msg.content.trim().startsWith('【PMO 换班锚点交接');

    if (isHandoffAnchor) {
      const open = Boolean(expandedAnchors[msg.id]);
      const pillLabel = isCompactionAnchor
        ? '已自动整理历史上下文 · 可继续无缝对话'
        : 'PMO 换班锚点交接';
      const cleanedAnchorBody = isCompactionAnchor
        ? msg.content
            .replace(/^###\s*上下文已锚点压缩[^\n]*\n*/u, '')
            .replace(/^\s*-\s*协同摘要:\s*⚠️\s*本轮执行失败[^\n]*\n?/gmu, '')
            .trim()
        : msg.content;
      return (
        <div key={msg.id} className="flex flex-col items-center">
          <button
            type="button"
            onClick={() => setExpandedAnchors((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))}
            className="cw-glass inline-flex items-center gap-1.5 rounded-full px-3.5 py-1 text-[11px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
          >
            <RotateCw className="h-3 w-3 text-sky-500 dark:text-sky-400" />
            <span>{pillLabel}</span>
            {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          </button>
          {open && (
            <div className="cw-glass mt-2 w-full max-w-2xl rounded-2xl px-4 py-3 text-xs text-[var(--cw-text-muted)]">
              <MarkdownContent content={cleanedAnchorBody} className="text-xs" />
            </div>
          )}
        </div>
      );
    }

    if (msg.metadata?.kind === 'pmo_escalation') {
      const severity = String(msg.metadata?.severity || 'blocker');
      const category = String(msg.metadata?.category || '');
      const goalId = typeof msg.metadata?.goalId === 'string' ? msg.metadata.goalId : '';
      const sourceSessionId =
        typeof msg.metadata?.sourceSessionId === 'string' ? msg.metadata.sourceSessionId : '';
      const metaRoleName =
        typeof msg.metadata?.roleName === 'string' ? msg.metadata.roleName.trim() : '';
      const isError = severity === 'error';
      const detailOpen = Boolean(expandedAnchors[msg.id]);

      const rawLines = msg.content.split('\n');
      const firstLineRaw = (rawLines[0] || '')
        .replace(/^(?:🚨|⚠️|ℹ️)\s*/u, '')
        .trim();
      const quoteDetail = rawLines
        .slice(1)
        .map((line) => line.replace(/^>\s?/, '').trim())
        .filter(Boolean)
        .join('\n');

      let parsedRole = metaRoleName;
      let parsedTaskTitle = '';
      let parsedIssue = firstLineRaw;

      const headerMatch = firstLineRaw.match(
        /^\*\*([^*]+)\*\*(?:（任务「([^」]+)」）)?(?:遇到问题：)?(.*)$/
      );
      if (headerMatch) {
        parsedRole = parsedRole || headerMatch[1].trim();
        parsedTaskTitle = (headerMatch[2] || '').trim();
        parsedIssue = (headerMatch[3] || '').trim();
      } else {
        parsedIssue = firstLineRaw.replace(/\*\*/g, '').trim();
      }

      if (!parsedTaskTitle && goalId) {
        parsedTaskTitle = goals.find((g) => g.id === goalId)?.title || '';
      }

      let friendlySummary = parsedIssue;
      let extraLog = '';
      const toolBlockPrefix = '工具调用遭遇环境/权限阻断：';
      if (parsedIssue.startsWith(toolBlockPrefix)) {
        friendlySummary = '沙箱工具调用遇到环境或权限限制，已同步 PMO 协调接管';
        extraLog = parsedIssue.slice(toolBlockPrefix.length).trim();
      } else if (category === 'stalled' || /运行已停滞/.test(parsedIssue)) {
        friendlySummary = '长时间未返回心跳，已标记停滞等待 PMO 评估续接';
      } else if (parsedIssue.length > 110 || /\/private\/tmp\/|⎯{3,}/.test(parsedIssue)) {
        const colonIdx = parsedIssue.indexOf('：');
        if (colonIdx > 4 && colonIdx < 48) {
          friendlySummary = parsedIssue.slice(0, colonIdx).trim();
          extraLog = parsedIssue.slice(colonIdx + 1).trim();
        } else {
          friendlySummary = `${parsedIssue.slice(0, 78).trim()}…`;
          extraLog = parsedIssue;
        }
      }

      const fullTechnicalDetail = [extraLog, quoteDetail].filter(Boolean).join('\n\n').trim();
      const statusBadgeText = isError
        ? '运行异常'
        : category === 'stalled'
          ? '响应停滞'
          : '协作上报';

      return (
        <div key={msg.id} className="flex justify-center">
          <div className="cw-glass w-full max-w-2xl rounded-2xl px-4 py-3 text-xs transition hover:border-[var(--cw-border-strong)]">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <div
                  className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                    isError
                      ? 'bg-rose-500/12 text-rose-500 dark:text-rose-400'
                      : 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                  }`}
                >
                  <AlertTriangle className="h-3.5 w-3.5" />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[12.5px] font-semibold text-[var(--cw-text)]">
                      {parsedRole || '专才'}
                    </span>
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                        isError
                          ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
                          : 'bg-amber-500/12 text-amber-700 dark:text-amber-400'
                      }`}
                    >
                      {statusBadgeText}
                    </span>
                    {parsedTaskTitle && (
                      <span
                        title={parsedTaskTitle}
                        className="max-w-[300px] truncate text-[11px] text-[var(--cw-text-faint)]"
                      >
                        · {parsedTaskTitle}
                      </span>
                    )}
                  </div>

                  <p className="mt-1 leading-relaxed text-[12px] text-[var(--cw-text-muted)]">
                    {friendlySummary || '专才上报了需要协调的状态'}
                  </p>

                  {fullTechnicalDetail && (
                    <div className="mt-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedAnchors((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                        }
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--cw-text-faint)] transition hover:text-[var(--cw-text)]"
                      >
                        {detailOpen ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                        <span>{detailOpen ? '收起诊断详情' : '查看诊断详情'}</span>
                      </button>

                      {detailOpen && (
                        <div className="mt-2 max-h-44 overflow-y-auto rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-3 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-[var(--cw-text-muted)]">
                          {fullTechnicalDetail}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {(goalId || sourceSessionId) && (
                <button
                  type="button"
                  onClick={() => {
                    if (goalId) {
                      void openTaskCabin(goalId);
                    } else if (sourceSessionId) {
                      void selectSession(sourceSessionId);
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                >
                  <span>查看任务舱</span>
                  <ArrowRight className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    if (msg.metadata?.kind === 'child_delegation') {
      const childSessionId =
        typeof msg.metadata?.childSessionId === 'string' ? msg.metadata.childSessionId : '';
      const roleId = typeof msg.metadata?.roleId === 'string' ? msg.metadata.roleId : '';
      const roleName =
        (typeof msg.metadata?.roleName === 'string' && msg.metadata.roleName) ||
        (roleId ? roleMap.get(roleId)?.name : '') ||
        '子专才';
      const childSession = childSessionId ? sessions.find((s) => s.id === childSessionId) : undefined;
      const isChildRunning =
        childSession?.status === 'running' ||
        Boolean(childSessionId && streamingBySession[childSessionId]);
      const childVis = resolveRoleVisual(roleId || childSession?.roleId, roles);

      return (
        <div key={msg.id} className="flex justify-center">
          <div className="cw-glass flex w-full max-w-2xl items-center justify-between gap-3 rounded-2xl px-4 py-2.5 text-xs transition hover:border-[var(--cw-border-strong)]">
            <div className="flex min-w-0 items-center gap-2.5">
              <MascotAvatar
                avatarKey={childVis.avatarKey}
                accentColor={childVis.accentColor}
                size={20}
                working={isChildRunning}
              />
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-semibold text-[var(--cw-text)]">@{roleName}</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                    isChildRunning
                      ? 'bg-sky-500/12 text-sky-600 dark:text-sky-400'
                      : 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  {isChildRunning ? '正在下一层级执行与回复…' : '已在下一层级完成回复'}
                </span>
              </div>
            </div>
            {childSessionId && (
              <button
                type="button"
                onClick={() => void selectSession(childSessionId)}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--cw-text)] px-3 py-1 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90"
              >
                <span>进入子会话查看</span>
                <ArrowRight className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      );
    }

    if (msg.metadata?.kind === 'auto_resume_notice') {
      return (
        <div key={msg.id} className="flex justify-center">
          <div className="inline-flex max-w-2xl items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-3.5 py-1 text-[11.5px] text-sky-600 dark:text-sky-300">
            <RotateCw className="h-3 w-3 shrink-0 text-sky-500 dark:text-sky-400" />
            <MarkdownContent content={msg.content} className="text-[11.5px]" />
          </div>
        </div>
      );
    }

    // Worktree Merge & Conflict Cards (clean Apple glass card with 1-click resolution actions)
    const metaEvent = typeof msg.metadata?.event === 'string' ? msg.metadata.event : '';
    const legacyMergeConflictMatch = msg.content.match(
      /^(?:⚠️\s*)?(?:Worktree\s*)?分支\s*`([^`]+)`\s*(?:合并到本地失败或出现冲突|暂未直接合并)：([\s\S]+)$/
    );
    const legacyMergeOkMatch = msg.content.match(
      /^(?:✅\s*)?(?:Worktree\s*)?分支\s*`([^`]+)`\s*已合并(?:回|至)本地\s*`([^`]+)`\s*\(([^)]+)\)(.*)$/
    );

    if (metaEvent === 'worktree_conflict' || legacyMergeConflictMatch) {
      const branchName =
        (typeof msg.metadata?.branchName === 'string' && msg.metadata.branchName) ||
        legacyMergeConflictMatch?.[1] ||
        '工作树分支';
      const rawDetail =
        (typeof msg.metadata?.detail === 'string' && msg.metadata.detail) ||
        legacyMergeConflictMatch?.[2]?.trim() ||
        msg.content.replace(/^(?:⚠️\s*)?/, '').trim();
      const wtId = typeof msg.metadata?.worktreeId === 'string' ? msg.metadata.worktreeId : '';
      const goalId = typeof msg.metadata?.goalId === 'string' ? msg.metadata.goalId : '';
      const matchedWt =
        (wtId ? worktrees.find((w) => w.id === wtId && w.status === 'active') : undefined) ||
        worktrees.find((w) => w.branchName === branchName && w.status === 'active');
      const linkedGoalTitle =
        (goalId ? goals.find((g) => g.id === goalId)?.title : undefined) ||
        (matchedWt?.goalId ? goals.find((g) => g.id === matchedWt.goalId)?.title : undefined) ||
        '';
      const isDirtyHost =
        msg.metadata?.reason === 'dirty_host' || /主工作区存在未提交改动/.test(rawDetail);
      const isAlreadyResolved = !matchedWt;

      const friendlyHint = isAlreadyResolved
        ? '该工作树分支已完成合流或清理归档，无需重复处理。'
        : isDirtyHost
          ? '主工作区当前有未提交的本地修改，为保护现场暂未直接写入。可一键「自动暂存并合并」（合完自动恢复你的本地修改），或交由 PMO 统筹收口。'
          : rawDetail;

      return (
        <div key={msg.id} className="flex justify-center">
          <div className="cw-glass w-full max-w-2xl rounded-2xl px-4 py-3 text-xs transition hover:border-[var(--cw-border-strong)]">
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <div
                  className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                    isAlreadyResolved
                      ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                      : 'bg-amber-500/12 text-amber-600 dark:text-amber-400'
                  }`}
                >
                  {isAlreadyResolved ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <GitMerge className="h-3.5 w-3.5" />
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[12.5px] font-semibold text-[var(--cw-text)]">
                      {isAlreadyResolved
                        ? '分支合流已收口'
                        : isDirtyHost
                          ? '主目录有未提交修改 · 已保护拦截'
                          : '分支合并需协调'}
                    </span>
                    <code className="rounded-md border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text-muted)]">
                      {branchName}
                    </code>
                    {linkedGoalTitle && (
                      <span
                        title={linkedGoalTitle}
                        className="max-w-[240px] truncate text-[11px] text-[var(--cw-text-faint)]"
                      >
                        · {linkedGoalTitle}
                      </span>
                    )}
                  </div>

                  <p className="mt-1 leading-relaxed text-[12px] text-[var(--cw-text-muted)]">
                    {friendlyHint}
                  </p>

                  {!isAlreadyResolved && matchedWt && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      {isDirtyHost && (
                        <button
                          type="button"
                          disabled={mergingWt}
                          onClick={async () => {
                            setMergingWt(true);
                            try {
                              await mergeWorktreeLocal(matchedWt.id, { autoStash: true });
                            } finally {
                              setMergingWt(false);
                            }
                          }}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-3 py-1.5 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-40"
                        >
                          <GitMerge className="h-3 w-3" />
                          <span>{mergingWt ? '暂存合并中…' : '自动暂存并安全合并'}</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setRightPaneOpen(true);
                          setRightPaneTab('review');
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                      >
                        <GitCompare className="h-3 w-3" />
                        <span>查看 Diff</span>
                      </button>

                      {activeSessionId && (
                        <button
                          type="button"
                          disabled={isSending}
                          onClick={() => {
                            void sendChat(activeSessionId, {
                              content: `请帮我安全收口主仓未提交改动或解决冲突，并将工作树分支 ${branchName} 合并回当前分支，跑通验证后汇报。`,
                              roleId: 'role-pmo',
                            });
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)] disabled:opacity-40"
                        >
                          <Sparkles className="h-3 w-3" />
                          <span>交给项目经理处理</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    if (metaEvent === 'worktree_merged' || legacyMergeOkMatch) {
      const branchName =
        (typeof msg.metadata?.branchName === 'string' && msg.metadata.branchName) ||
        legacyMergeOkMatch?.[1] ||
        '';
      const targetBranch =
        (typeof msg.metadata?.targetBranch === 'string' && msg.metadata.targetBranch) ||
        legacyMergeOkMatch?.[2] ||
        '本地主干';
      const commitSha =
        (typeof msg.metadata?.commitSha === 'string' && msg.metadata.commitSha) ||
        legacyMergeOkMatch?.[3] ||
        '';
      return (
        <div key={msg.id} className="flex justify-center">
          <div className="cw-glass inline-flex max-w-2xl flex-wrap items-center gap-2 rounded-xl px-3.5 py-2 text-[11.5px] text-[var(--cw-text-muted)]">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            <span>已合并分支</span>
            {branchName && (
              <code className="rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text)]">
                {branchName}
              </code>
            )}
            <span>→</span>
            <code className="rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text)]">
              {targetBranch}
            </code>
            {commitSha && (
              <span className="font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                ({commitSha})
              </span>
            )}
          </div>
        </div>
      );
    }

    let strippedSystemText = msg.content.replace(/^(?:⚠️|🚨|✅|ℹ️|🌿|⏸️)\s*/u, '').trim();
    if (/^本轮执行失败：\s*(?:aborted|cancelled|canceled)$/i.test(strippedSystemText)) {
      return (
        <div key={msg.id} className="flex justify-center">
          <span className="inline-flex items-center gap-1.5 rounded-full px-3 py-0.5 text-[11px] text-[var(--cw-text-faint)]">
            <Square className="h-2.5 w-2.5 fill-current opacity-60" />
            <span>已手动中止该轮执行</span>
          </span>
        </div>
      );
    }
    if (/^本轮执行失败：\s*interrupted$/i.test(strippedSystemText)) {
      const msgIdx = messages.findIndex((m) => m.id === msg.id);
      let prevUserText = '';
      for (let i = msgIdx - 1; i >= 0; i -= 1) {
        if (messages[i]?.senderType === 'user' && messages[i]?.content?.trim()) {
          prevUserText = messages[i].content.trim();
          break;
        }
      }
      return (
        <div key={msg.id} className="flex justify-center">
          <div className="cw-glass inline-flex items-center gap-2 rounded-full px-3.5 py-1 text-[11.5px] text-[var(--cw-text-muted)]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
            <span>模型连接意外中断（未收到完整回复）</span>
            {prevUserText && activeSessionId && !isSending && (
              <button
                type="button"
                onClick={() => void sendChat(activeSessionId, { content: prevUserText })}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--cw-text)]/8 px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-text)]/15"
              >
                <RotateCw className="h-2.5 w-2.5" />
                <span>一键重发</span>
              </button>
            )}
          </div>
        </div>
      );
    }
    const isWarnSystem =
      /^(?:⚠️|🚨)/.test(msg.content.trim()) || msg.metadata?.kind === 'chat_error';
    const isSuccessSystem = /^✅/.test(msg.content.trim());
    const isMultiLineSystem = strippedSystemText.length > 68 || strippedSystemText.includes('\n');

    return (
      <div key={msg.id} className="flex justify-center">
        <div
          className={`cw-glass flex max-w-2xl items-start gap-2 ${
            isMultiLineSystem ? 'w-full rounded-2xl px-4 py-2.5' : 'rounded-xl px-3.5 py-1.5'
          } text-[11.5px] text-[var(--cw-text-muted)]`}
        >
          {isWarnSystem ? (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
          ) : isSuccessSystem ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
          ) : null}
          <div className="min-w-0 flex-1 leading-relaxed">
            <MarkdownContent content={strippedSystemText} className="text-[11.5px]" />
          </div>
        </div>
      </div>
    );
  };

  // Latest completed role message ID for displaying turn collaboration action strip
  const latestRoleMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].senderType === 'role') return messages[i].id;
    }
    return null;
  }, [messages]);

  const composerElement = (
    <div
      ref={composerRef}
      className={`relative mx-auto w-full max-w-3xl ${isCenteredHero ? 'cw-composer-halo' : ''}`}
    >
      {/* Live Multi-Step Task Checklist Card (auto-dismisses when all items complete) */}
      {isPlanCardVisible && activePlanItems.length > 0 && (() => {
        const doneCount = activePlanItems.filter((i) => i.status === 'completed').length;
        const allFinished = doneCount === activePlanItems.length;
        return (
          <div className="cw-step-enter relative z-10 mb-2.5 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)]/85 px-4 py-3 backdrop-blur-xl transition-all duration-300">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setPlanCardCollapsed((v) => !v)}
                className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
              >
                <ChevronRight
                  className={`h-3.5 w-3.5 transition-transform duration-200 ${
                    !planCardCollapsed ? 'rotate-90' : ''
                  }`}
                />
                <span>{allFinished ? '任务清单已完成' : '任务清单'}</span>
                <span
                  className={`font-mono text-[11px] ${
                    allFinished ? 'text-emerald-500' : 'text-[var(--cw-text-faint)]'
                  }`}
                >
                  {doneCount}/{activePlanItems.length}
                </span>
                {allFinished && !isSending && (
                  <span className="text-[10.5px] font-normal text-[var(--cw-text-faint)]">
                    · 即将自动收起
                  </span>
                )}
              </button>
              {activeSessionId && (
                <button
                  type="button"
                  onClick={() => clearSessionPlan(activeSessionId)}
                  title="收起任务清单（可在下方工具栏或消息步骤中随时回看）"
                  className="rounded-full p-0.5 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="cw-accordion" data-open={!planCardCollapsed ? 'true' : 'false'}>
              <div>
                <div className="mt-2.5 space-y-2">
                  {activePlanItems.map((item) => {
                    const isDone = item.status === 'completed';
                    const isActive = item.status === 'in_progress';
                    return (
                      <div
                        key={item.id}
                        className="flex items-start gap-2.5 text-[13px] leading-snug"
                      >
                        {isDone ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cw-text-faint)]" />
                        ) : isActive ? (
                          <span
                            aria-hidden
                            className="mt-1 grid h-3.5 w-3.5 shrink-0 grid-cols-2 gap-[3px] p-[1px]"
                          >
                            <span className="cw-plan-dot h-1 w-1 rounded-full bg-[var(--cw-text)]" />
                            <span className="cw-plan-dot h-1 w-1 rounded-full bg-[var(--cw-text)]" />
                            <span className="cw-plan-dot h-1 w-1 rounded-full bg-[var(--cw-text)]" />
                            <span className="cw-plan-dot h-1 w-1 rounded-full bg-[var(--cw-text)]" />
                          </span>
                        ) : (
                          <Circle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cw-text-faint)]" />
                        )}
                        <span
                          className={
                            isDone
                              ? 'text-[var(--cw-text-muted)]'
                              : isActive
                                ? 'font-medium text-[var(--cw-text)]'
                                : 'text-[var(--cw-text)]/88'
                          }
                        >
                          {item.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Above-Composer Active /loop Scheduler Capsule */}
      {!isMember &&
        !draftTask &&
        activeSessionId &&
        (() => {
          const sessionLoops = loops.filter(
            (l) =>
              l.sessionId === activeSessionId && (l.status === 'active' || l.status === 'paused')
          );
          if (sessionLoops.length === 0) return null;
          return (
            <div className="relative z-10 mb-2 flex flex-wrap justify-center gap-1.5">
              {sessionLoops.map((loop) => (
                <div
                  key={loop.id}
                  className="cw-floating-pill inline-flex items-center gap-2 rounded-full px-3 py-1 text-[11px]"
                >
                  <Repeat
                    className={`h-3 w-3 ${
                      loop.status === 'active'
                        ? 'animate-spin text-emerald-500'
                        : 'text-amber-500'
                    }`}
                  />
                  <span className="font-medium text-[var(--cw-text)]">
                    {loop.status === 'active' ? '巡检中' : '已暂停'} · 每 {loop.intervalSec}s ·{' '}
                    {loop.runCount}/{loop.maxRuns}
                  </span>
                  <span className="max-w-[160px] truncate text-[var(--cw-text-muted)]">
                    {loop.prompt}
                  </span>
                  <button
                    type="button"
                    title={loop.status === 'active' ? '暂停巡检' : '恢复巡检'}
                    onClick={() =>
                      void (loop.status === 'active'
                        ? api.pauseLoop(loop.id)
                        : api.resumeLoop(loop.id))
                    }
                    className="rounded-full p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    {loop.status === 'active' ? (
                      <Pause className="h-3 w-3" />
                    ) : (
                      <Play className="h-3 w-3" />
                    )}
                  </button>
                  <button
                    type="button"
                    title="停止并移除巡检"
                    onClick={() => void api.deleteLoop(loop.id)}
                    className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/15 hover:text-rose-400"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          );
        })()}

      {/* Above-Composer Pending Decision Quick Pill */}
      {pendingDecisions.length > 0 && (
        <div className="relative z-10 mb-2 flex justify-center">
          <button
            type="button"
            onClick={() => setActiveDecisionModal(pendingDecisions[0])}
            className="cw-floating-pill inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium text-amber-500 transition hover:brightness-105"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="max-w-[260px] truncate">待拍板：{pendingDecisions[0].title}</span>
            <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10.5px]">
              立即拍板
            </span>
          </button>
        </div>
      )}

      {/* Primary Workbench Inline Active Branches & 1-Click Acceptance Strip */}
      {primaryBranchMonitors.length > 0 && (
        <div className="relative z-10 mb-2">
          <div className="cw-glass overflow-hidden rounded-2xl border border-[var(--cw-border)] px-3 py-2 text-xs">
            <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--cw-text-faint)]">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--cw-text-muted)]">
                <GitBranch className="h-3 w-3 text-emerald-500" />
                <span>独立分支进度与验收（{primaryBranchMonitors.length}）</span>
              </span>
              <span>主目录保持只读干净 · 分支完成后一键合入</span>
            </div>
            <div className="max-h-32 space-y-1 overflow-y-auto">
              {primaryBranchMonitors.map((item) => {
                const vis = resolveRoleVisual(item.roleId, roles);
                const isAccepting = acceptingGoalId === item.goal.id;
                return (
                  <div
                    key={item.goal.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--cw-card-soft)]/70 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {item.liveRun ? (
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            item.liveRun.status === 'stalled'
                              ? 'bg-amber-500'
                              : 'cw-thinking-dot bg-sky-500'
                          }`}
                        />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                      )}
                      <MascotAvatar
                        avatarKey={vis.avatarKey}
                        accentColor={vis.accentColor}
                        size={16}
                        working={Boolean(item.liveRun)}
                      />
                      <span className="max-w-[200px] truncate font-medium text-[var(--cw-text)]">
                        {item.goal.title}
                      </span>
                      {item.engineBadge && (
                        <span className="hidden truncate rounded-md bg-[var(--cw-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-faint)] sm:inline-block">
                          {item.engineBadge}
                        </span>
                      )}
                      <span className="truncate text-[11px] text-[var(--cw-text-muted)]">
                        · {item.stepHint}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {item.worktree && (
                        <button
                          type="button"
                          onClick={() => openWorktreeReview(item.worktree!.id, 'diff')}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                        >
                          <GitCompare className="h-3 w-3" />
                          <span>看 Diff</span>
                        </button>
                      )}
                      {item.isReadyToAccept && (
                        <button
                          type="button"
                          disabled={Boolean(acceptingGoalId)}
                          onClick={() =>
                            void handleQuickAcceptBranch(item.goal.id, item.worktree?.id)
                          }
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--cw-text)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-40"
                        >
                          <GitMerge className="h-3 w-3" />
                          <span>
                            {isAccepting
                              ? '合入中…'
                              : item.worktree
                                ? '验收合入'
                                : '确认结单'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void openTaskCabin(item.goal.id)}
                        title="打开该独立分支任务标签页"
                        className="rounded-lg px-1.5 py-0.5 text-[11px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface)] hover:text-[var(--cw-text)]"
                      >
                        详情 →
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Above-Composer Lightweight Worktree / Stale Pill */}
      {!draftTask && (activeTaskWorktree || hasStaleStages) && (
        <div className="relative z-10 mb-2.5 flex justify-center">
          <div className="cw-floating-pill inline-flex flex-wrap items-center gap-2 rounded-full px-3 py-1 text-[11px]">
            {activeTaskWorktree && (
              <>
                <span className="inline-flex items-center gap-1 text-emerald-500">
                  <GitBranch className="h-3 w-3" />
                  <code className="max-w-[140px] truncate font-mono text-[10.5px]">
                    {activeTaskWorktree.branchName}
                  </code>
                </span>
                <button
                  type="button"
                  onClick={() => openWorktreeReview(activeTaskWorktree.id, 'diff')}
                  className="rounded-full px-2 py-0.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  查看 Diff
                </button>
                {!isMember ? (
                  <>
                    <button
                      type="button"
                      disabled={mergingWt}
                      onClick={() => void handleMergeWorktree()}
                      className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2.5 py-0.5 font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                    >
                      <GitMerge className="h-3 w-3" />
                      <span>{mergingWt ? '合并中' : '合并'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDiscardWorktree()}
                      title="丢弃工作树变更"
                      className="rounded-full p-1 text-[var(--cw-text-faint)] transition hover:bg-rose-500/15 hover:text-rose-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </>
                ) : (
                  !isReadOnlyShift &&
                  session && (
                    <button
                      type="button"
                      disabled={requestingMerge}
                      onClick={async () => {
                        setRequestingMerge(true);
                        try {
                          await requestSessionMerge(session.id);
                        } catch (err) {
                          showToast(err instanceof Error ? err.message : '提交合入申请失败');
                        } finally {
                          setRequestingMerge(false);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-full bg-blue-600 px-2.5 py-0.5 font-medium text-white transition hover:bg-blue-500 disabled:opacity-50"
                    >
                      <GitMerge className="h-3 w-3" />
                      <span>{requestingMerge ? '提交中' : '申请合入'}</span>
                    </button>
                  )
                )}
              </>
            )}
            {activeTaskWorktree && hasStaleStages && !isMember && (
              <span className="h-3 w-px bg-[var(--cw-border-strong)]" />
            )}
            {hasStaleStages && !isMember && (
              <>
                <span className="inline-flex items-center gap-1 text-amber-500">
                  <AlertTriangle className="h-3 w-3" />
                  <span>需复测</span>
                </span>
                <button
                  type="button"
                  disabled={handoffBusy}
                  onClick={() => void handleHandoffNext()}
                  className="rounded-full bg-amber-500/20 px-2.5 py-0.5 font-medium text-amber-500 transition hover:bg-amber-500/30"
                >
                  复测
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Selected Co-op Friend Sandbox Dispatch Pill */}
      {selectedCoopOffer && (
        <div className="mb-1.5 flex items-center justify-between rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">
          <span>
            本条指令将按任务隔离派发至 <strong>{selectedCoopOffer.peerName}</strong> 的{' '}
            <strong>{selectedCoopOffer.engineName}</strong>（
            {selectedCoopOffer.isSubscriptionCli ? '好友本机订阅 CLI' : '好友 API 引擎'}
            ），完成后补丁落入独立 Worktree 经主机 PMO 审核合并
          </span>
          <button
            type="button"
            onClick={() => setSelectedCoopOffer(null)}
            className="ml-2 rounded px-1.5 py-0.5 text-[11px] hover:bg-emerald-500/15"
          >
            取消
          </button>
        </div>
      )}

      {/* @ Genie Autocomplete Popover */}
      {mentionQuery !== null &&
        (filteredMentionRoles.length > 0 || filteredCoopMentionOffers.length > 0) && (
        <div className="cw-popover absolute bottom-full left-0 z-30 mb-2 w-full max-w-xl overflow-hidden rounded-2xl p-1.5">
          <div className="max-h-60 overflow-y-auto">
            {filteredCoopMentionOffers.map((offer, cIdx) => (
              <button
                key={`${offer.peerId}-${offer.offerId}`}
                type="button"
                onClick={() => {
                  const el = textareaRef.current;
                  const cursor = el?.selectionStart ?? input.length;
                  const before = input.slice(0, cursor).replace(/@([^\s@]*)$/, '');
                  const after = input.slice(cursor);
                  setInput(before + after);
                  setSelectedCoopOffer(offer);
                  setMentionQuery(null);
                  requestAnimationFrame(() => el?.focus());
                }}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition ${
                  cIdx === mentionIndex
                    ? 'bg-[var(--cw-surface-hover)]'
                    : 'hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  <span className="font-medium text-[var(--cw-text)]">
                    {offer.engineName} · {offer.peerName}
                  </span>
                  <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                    {offer.isSubscriptionCli ? '好友订阅沙箱' : '好友 API 沙箱'}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-[var(--cw-text-faint)]">
                  {offer.defaultModel}
                </span>
              </button>
            ))}
            {filteredMentionRoles.map((r, idx) => {
              const eng = engineMap.get(r.primaryEngineId);
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => insertMention(r)}
                  className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition ${
                    idx + filteredCoopMentionOffers.length === mentionIndex
                      ? 'bg-[var(--cw-surface-hover)]'
                      : 'hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    <MascotAvatar avatarKey={r.avatarKey} accentColor={r.accentColor} size={20} />
                    <span className="font-medium text-[var(--cw-text)]">{r.name}</span>
                    {r.permission === 'read_only' && (
                      <span className="rounded-full bg-[var(--cw-surface-hover)] px-1.5 text-[10px] text-[var(--cw-text-faint)]">
                        只读
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-[var(--cw-text-faint)]">
                    {r.primaryModel} · {eng?.name || r.primaryEngineId}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* / Skill Autocomplete Popover */}
      {skillQuery !== null && filteredSkills.length > 0 && (
        <div className="cw-popover absolute bottom-full left-0 z-30 mb-2 w-full max-w-xl overflow-hidden rounded-2xl p-1.5">
          <div className="max-h-60 overflow-y-auto">
            {filteredSkills.map((sk, idx) => (
              <button
                key={`${sk.source}:${sk.name}`}
                type="button"
                onClick={() => insertSkill(sk)}
                className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs transition ${
                  idx === skillIndex
                    ? 'bg-[var(--cw-surface-hover)]'
                    : 'hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  <span className="shrink-0 font-mono font-medium text-[var(--cw-text)]">
                    /{sk.name}
                  </span>
                  <span className="truncate text-[11px] text-[var(--cw-text-muted)]">
                    {sk.description}
                  </span>
                </div>
                <span className="shrink-0 rounded-full bg-[var(--cw-surface-hover)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-faint)]">
                  {sk.source}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Above-Composer Floating Environment & Context Pills */}
      {!isMember && (
        <div className="relative z-10 mb-1.5 flex flex-wrap items-center justify-between gap-2 px-1 text-[11.5px] text-[var(--cw-text-muted)]">
          <div className="flex flex-wrap items-center gap-1.5">
            {projects.length > 0 && (
              <GlassSelect
                size="sm"
                variant="ghost"
                placement="top"
                menuMinWidth={210}
                ariaLabel="切换当前工作区"
                value={activeProjectId}
                onChange={(pid) => {
                  if (pid !== activeProjectId) void selectProject(pid);
                }}
                options={projects.map((p) => ({
                  value: p.id,
                  label: p.name,
                  subLabel: p.defaultBranch || 'main',
                  icon: <FolderOpen className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />,
                }))}
              />
            )}

            {isWorkerCabin && session?.displayNodeName ? (
              <span className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                <Server className="h-3.5 w-3.5 text-[var(--cw-text-faint)]" />
                <span>{session.displayNodeName}</span>
              </span>
            ) : nodes.length > 0 ? (
              <>
                <GlassSelect
                  size="sm"
                  variant="ghost"
                  placement="top"
                  menuMinWidth={195}
                  ariaLabel="切换执行环境节点"
                  value={selectedExecNodeId}
                  onChange={(val) => {
                    setSelectedExecNodeId(val);
                    const nextNode = nodes.find((n) => n.id === val);
                    if (nextNode?.kind !== 'ssh') {
                      setSyncLocalChanges(false);
                    }
                  }}
                  options={[
                    {
                      value: '',
                      label: '本机',
                      subLabel: '主工作区自动编排',
                      icon: <Laptop className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />,
                    },
                    ...nodes.map((n) => ({
                      value: n.id,
                      label: n.name,
                      subLabel:
                        n.kind === 'ssh'
                          ? `${n.sshHost} · ${n.branch || 'main'}`
                          : `独立工作树 · ${n.branch || 'main'}`,
                      icon:
                        n.kind === 'local' ? (
                          <Laptop className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                        ) : (
                          <Server className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                        ),
                    })),
                  ]}
                />
                {draftTask &&
                  selectedExecNodeId &&
                  nodes.find((n) => n.id === selectedExecNodeId)?.kind === 'ssh' && (
                    <button
                      type="button"
                      onClick={() => setSyncLocalChanges((v) => !v)}
                      title="将本机当前未提交的改动与新文件作为补丁带入远端 SSH 隔离分支"
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                        syncLocalChanges
                          ? 'bg-[var(--cw-text)] text-[var(--cw-bg)]'
                          : 'border border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <GitBranch className="h-3 w-3" />
                      <span>同步本机改动</span>
                    </button>
                  )}
              </>
            ) : (
              <span className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                <Laptop className="h-3.5 w-3.5 text-[var(--cw-text-faint)]" />
                <span>本机</span>
              </span>
            )}

            {isCenteredHero && (
              <div className="inline-flex items-center rounded-full bg-[var(--cw-card-soft)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => void openPmoConsole()}
                  className={`rounded-full px-2.5 py-0.5 transition ${
                    !draftTask && !activeGoal
                      ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-2xs'
                      : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  主工作台
                </button>
                <button
                  type="button"
                  onClick={() => (draftTask ? setDraftTaskTrack('main') : startDraftTask('main'))}
                  className={`rounded-full px-2.5 py-0.5 transition ${
                    draftTask?.track === 'main'
                      ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-2xs'
                      : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  分支任务
                </button>
                <button
                  type="button"
                  onClick={() => (draftTask ? setDraftTaskTrack('side') : startDraftTask('side'))}
                  className={`rounded-full px-2.5 py-0.5 transition ${
                    draftTask?.track === 'side'
                      ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-2xs'
                      : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  快任务
                </button>
              </div>
            )}

            {draftTask && enabledAgents.length >= 2 && (
              <button
                type="button"
                onClick={() => {
                  const next = !parallelEnabled;
                  setParallelEnabled(next);
                  if (next) {
                    const a1 = enabledAgents[0];
                    const a2 = enabledAgents[1] || enabledAgents[0];
                    setSelectedPublishedAgentId(a1.id);
                    setSelectedExecNodeId(a1.nodeIds[0] || '');
                    setParallelAgentId(a2.id);
                    setParallelNodeId(a2.nodeIds[0] || '');
                  } else {
                    setSelectedPublishedAgentId('');
                    setSelectedExecNodeId('');
                  }
                }}
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition ${
                  parallelEnabled
                    ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                    : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                }`}
                title="让两个共享 Genie 在同一基线 Commit 各自开独立分支并行实现"
              >
                <GitFork className="h-3 w-3" />
                <span>并行对比</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {!draftTask && activeSessionId && !isPlanCardVisible && archivedPlanItems.length > 0 && (() => {
              const archivedDoneCount = archivedPlanItems.filter(
                (i) => i.status === 'completed'
              ).length;
              return (
                <button
                  type="button"
                  onClick={() => {
                    setPlanCardCollapsed(false);
                    reopenSessionPlanCard(activeSessionId);
                  }}
                  title="重新展开最近一轮任务清单"
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--cw-card-soft)] px-2.5 py-0.5 text-[11px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <ListChecks className="h-3 w-3 text-emerald-500" />
                  <span>步骤 {archivedDoneCount}/{archivedPlanItems.length}</span>
                </button>
              );
            })()}
            {streaming && (
              <span className="tabular-nums text-[11px] text-[var(--cw-text-faint)]">
                {streaming.tokensPerSec} tok/s
              </span>
            )}
          </div>
        </div>
      )}

      {/* Above-Composer Queued Follow-up Messages Strip */}
      {currentQueuedChats.length > 0 && activeSessionId && (
        <div className="cw-step-enter relative z-10 mb-2 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)]/90 px-3.5 py-2 backdrop-blur-xl">
          <div className="divide-y divide-[var(--cw-border)]/60">
            {currentQueuedChats.map((qItem, idx) => {
              const previewText = (qItem.rawInput || qItem.payload.content)
                .replace(/\s+/g, ' ')
                .trim();
              const attCount = qItem.payload.attachments?.length || 0;
              return (
                <div
                  key={qItem.id}
                  className="flex items-center justify-between gap-2.5 py-1.5 first:pt-0.5 last:pb-0.5"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0 rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-text-muted)]">
                      {currentQueuedChats.length > 1 ? `排队 ${idx + 1}` : '排队待发'}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--cw-text)]">
                      {previewText || '（附件消息）'}
                    </span>
                    {attCount > 0 && (
                      <span className="shrink-0 rounded bg-[var(--cw-card-soft)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)]">
                        +{attCount} 附件
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        const popped = removeQueuedChat(activeSessionId, qItem.id);
                        if (!popped) return;
                        setInput((prev) =>
                          prev.trim()
                            ? `${popped.rawInput}\n${prev}`
                            : popped.rawInput
                        );
                        if (popped.payload.attachments?.length) {
                          setAttachments((prev) => [
                            ...popped.payload.attachments!,
                            ...prev,
                          ]);
                        }
                        requestAnimationFrame(() => textareaRef.current?.focus());
                      }}
                      title="取回输入框重新编辑"
                      className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void sendQueuedChatNow(activeSessionId, qItem.id)}
                      title={
                        isSending
                          ? '停止当前执行并立即插队发送此条'
                          : '立即发送此条排队消息'
                      }
                      className="inline-flex h-6 items-center gap-0.5 rounded-lg bg-[var(--cw-card-soft)] px-2 text-[11px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-active-pill)]"
                    >
                      <ArrowUp className="h-3 w-3" />
                      <span>{isSending ? '插队' : '发送'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => removeQueuedChat(activeSessionId, qItem.id)}
                      title="移出队列"
                      className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Floating Glass Input Shell */}
      <div
        className="cw-composer-shell relative z-10 rounded-[22px] p-3.5 transition focus-within:ring-1 focus-within:ring-sky-400/50"
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          if (e.dataTransfer?.files?.length) {
            e.preventDefault();
            void handleUploadFiles(e.dataTransfer.files);
          }
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) {
              void handleUploadFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />

        {/* Parallel Fan-out Second Branch Selector Strip (when toggled on new task) */}
        {parallelEnabled && (draftTask || (isMember && !activeSessionId)) && (
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--cw-card-soft)] px-3 py-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
              <GitFork className="h-3.5 w-3.5 text-blue-500" />
              <span>并行对比分支 B</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <GlassSelect
                size="sm"
                placement="top"
                menuMinWidth={200}
                value={parallelAgentId}
                onChange={(val) => {
                  setParallelAgentId(val);
                  const ag = enabledAgents.find((a) => a.id === val);
                  setParallelNodeId(ag?.nodeIds[0] || '');
                }}
                options={enabledAgents.map((ag) => {
                  const vis = resolveRoleVisual(ag.roleId, roles);
                  return {
                    value: ag.id,
                    label: ag.name,
                    subLabel:
                      ag.permission === 'read_only' ? '只读审阅' : '独立工作树分支可写',
                    icon: (
                      <MascotAvatar
                        avatarKey={vis.avatarKey}
                        accentColor={vis.accentColor}
                        size={16}
                      />
                    ),
                  };
                })}
              />
              {(() => {
                const agB = enabledAgents.find((a) => a.id === parallelAgentId);
                const nodesB = agB
                  ? nodes.filter((n) => agB.nodeIds.includes(n.id))
                  : [];
                if (nodesB.length <= 1) return null;
                return (
                  <GlassSelect
                    size="sm"
                    placement="top"
                    menuMinWidth={160}
                    value={parallelNodeId || nodesB[0]?.id || ''}
                    onChange={(val) => setParallelNodeId(val)}
                    options={nodesB.map((n) => ({
                      value: n.id,
                      label: n.name,
                      subLabel: n.branch || 'main',
                    }))}
                  />
                );
              })()}
              <button
                type="button"
                onClick={() => setParallelEnabled(false)}
                className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                title="关闭并行对比"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
        )}

        {/* Uploaded Attachments + Picked UI Elements Chips */}
        {(attachments.length > 0 || uploadingFiles || currentPickedElements.length > 0) && (
          <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
            {currentPickedElements.map((el) => (
              <div
                key={el.id}
                className="inline-flex items-center gap-1.5 rounded-full border border-blue-500/35 bg-blue-500/10 px-2.5 py-1 text-[11px] text-blue-500"
              >
                <MousePointerClick className="h-3 w-3 shrink-0" />
                <span className="font-mono font-medium">&lt;{el.tagName}&gt;</span>
                <span className="max-w-[140px] truncate font-mono opacity-85">
                  {el.selector}
                </span>
                <button
                  type="button"
                  onClick={() => removePickedUiElement(el.id)}
                  className="rounded-full p-0.5 hover:bg-blue-500/15"
                  title="移除拾取元素"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}

            {attachments.map((att) => (
              <div
                key={att.id}
                className="group relative flex items-center gap-1.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-1 text-[11px] text-[var(--cw-text)]"
              >
                {att.isImage ? (
                  <img
                    src={att.url}
                    alt={att.fileName}
                    className="h-8 w-8 rounded-lg object-cover"
                  />
                ) : (
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-muted)]" />
                )}
                <span className="max-w-[140px] truncate">{att.fileName}</span>
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                  }
                  title="移除附件"
                  className="rounded-full p-0.5 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            {uploadingFiles && (
              <span className="text-[11px] text-[var(--cw-text-muted)]">上传中…</span>
            )}
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={2}
          disabled={isReadOnlyShift}
          value={input}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            compositionEndAtRef.current = Date.now();
          }}
          onChange={(e) => {
            setInput(e.target.value);
            syncTextareaHeight(e.target);
            detectMentionTrigger(e.target.value, e.target.selectionStart ?? 0);
          }}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData?.files || []);
            if (files.length > 0 && !isMember) {
              e.preventDefault();
              void handleUploadFiles(files);
            }
          }}
          onKeyDown={(e) => {
            const nativeEv = e.nativeEvent as KeyboardEvent;
            if (
              nativeEv.isComposing ||
              nativeEv.keyCode === 229 ||
              isComposingRef.current ||
              Date.now() - compositionEndAtRef.current < 80
            ) {
              return;
            }
            const totalMentions =
              filteredCoopMentionOffers.length + filteredMentionRoles.length;
            if (mentionQuery !== null && totalMentions > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setMentionIndex((i) => (i + 1) % totalMentions);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setMentionIndex((i) => (i - 1 + totalMentions) % totalMentions);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                if (mentionIndex < filteredCoopMentionOffers.length) {
                  const offer = filteredCoopMentionOffers[mentionIndex];
                  const el = textareaRef.current;
                  const cursor = el?.selectionStart ?? input.length;
                  const before = input.slice(0, cursor).replace(/@([^\s@]*)$/, '');
                  const after = input.slice(cursor);
                  setInput(before + after);
                  setSelectedCoopOffer(offer);
                  setMentionQuery(null);
                  requestAnimationFrame(() => el?.focus());
                } else {
                  insertMention(
                    filteredMentionRoles[mentionIndex - filteredCoopMentionOffers.length]
                  );
                }
                return;
              }
              if (e.key === 'Escape') {
                setMentionQuery(null);
                return;
              }
            }
            if (skillQuery !== null && filteredSkills.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSkillIndex((i) => (i + 1) % filteredSkills.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSkillIndex((i) => (i - 1 + filteredSkills.length) % filteredSkills.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                insertSkill(filteredSkills[skillIndex]);
                return;
              }
              if (e.key === 'Escape') {
                setSkillQuery(null);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder={
            isTeammateSharedReadOnly
              ? '当前为团队共享会话（只读浏览），点击左侧「新建任务」可启动独立分支…'
              : isReadOnlyShift
                ? '已归档会话（只读），请切换到当前主工作台继续…'
                : isMember
                  ? activePublishedAgent
                    ? `向「${activePublishedAgent.name}」描述修改需求…`
                    : '请先选择已授权的共享 Genie…'
                  : draftTask
                    ? '描述修改需求，支持 @后端大师 / @点子王 协同，或选择远程 SSH 节点执行…'
                    : '输入需求，使用 @Genie 指派搭档或 /skill 调用技能…'
          }
          className="min-h-[44px] w-full resize-none overflow-hidden bg-transparent text-[13.5px] leading-relaxed outline-none placeholder:text-[var(--cw-text-faint)] disabled:opacity-50"
        />

        {/* Clean Micro-Toolbar */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px] text-[var(--cw-text-muted)]">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {isMember ? (
              /* MEMBER TOOLBAR: Published Genie Picker + Optional Node Picker + Quota Summary */
              <>
                {isWorkerCabin && session ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cw-surface-hover)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)]">
                    <MascotAvatar
                      avatarKey={activeVisual.avatarKey}
                      accentColor={activeVisual.accentColor}
                      size={16}
                    />
                    <span>{session.displayAgentName || activePublishedAgent?.name || 'Genie'}</span>
                    {session.displayNodeName && (
                      <span className="text-[10.5px] text-[var(--cw-text-muted)]">
                        · {session.displayNodeName}
                      </span>
                    )}
                  </span>
                ) : (
                  <>
                    <GlassSelect
                      size="sm"
                      variant="glass"
                      placement="top"
                      menuMinWidth={220}
                      value={selectedPublishedAgentId}
                      onChange={(val) => {
                        setSelectedPublishedAgentId(val);
                        const ag = enabledAgents.find((a) => a.id === val);
                        setSelectedExecNodeId(ag?.nodeIds[0] || '');
                      }}
                      placeholder="选择可用 Genie"
                      options={enabledAgents.map((ag) => {
                        const vis = resolveRoleVisual(ag.roleId, roles);
                        return {
                          value: ag.id,
                          label: ag.name,
                          subLabel:
                            ag.description ||
                            (ag.permission === 'read_only'
                              ? '只读代码审阅'
                              : '独立分支隔离可写'),
                          icon: (
                            <MascotAvatar
                              avatarKey={vis.avatarKey}
                              accentColor={vis.accentColor}
                              size={16}
                            />
                          ),
                          badge:
                            ag.remainingRuns24h !== undefined
                              ? `余 ${ag.remainingRuns24h} 次`
                              : ag.permission === 'read_only'
                                ? '只读'
                                : '独立分支',
                        };
                      })}
                    />

                    {allowedNodesForSelectedAgent.length > 1 && (
                      <GlassSelect
                        size="sm"
                        variant="ghost"
                        placement="top"
                        menuMinWidth={170}
                        value={selectedExecNodeId}
                        onChange={(val) => setSelectedExecNodeId(val)}
                        options={allowedNodesForSelectedAgent.map((n) => ({
                          value: n.id,
                          label: n.name,
                          subLabel: `${n.branch || 'main'}${
                            n.headSha ? ` @ ${n.headSha.slice(0, 7)}` : ''
                          }`,
                          icon:
                            n.kind === 'local' ? (
                              <Laptop className="h-3.5 w-3.5 text-emerald-500" />
                            ) : (
                              <Server className="h-3.5 w-3.5 text-blue-400" />
                            ),
                        }))}
                      />
                    )}
                  </>
                )}

                {activePublishedAgent && (draftTask || !activeSessionId) && (
                  <span className="hidden items-center gap-1 rounded-full bg-[var(--cw-card-soft)] px-2.5 py-0.5 text-[10.5px] tabular-nums text-[var(--cw-text-muted)] sm:inline-flex">
                    <span>
                      {activePublishedAgent.permission === 'read_only'
                        ? '只读审阅'
                        : '独立分支'}
                    </span>
                    {activePublishedAgent.remainingRuns24h !== undefined && (
                      <span>· 今日余 {activePublishedAgent.remainingRuns24h} 次</span>
                    )}
                  </span>
                )}

                {(draftTask || !activeSessionId) && enabledAgents.length >= 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = !parallelEnabled;
                      setParallelEnabled(next);
                      if (next) {
                        const alt =
                          enabledAgents.find((a) => a.id !== selectedPublishedAgentId) ||
                          enabledAgents[0];
                        setParallelAgentId(alt?.id || '');
                        setParallelNodeId(alt?.nodeIds[0] || '');
                      }
                    }}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                      parallelEnabled
                        ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                        : 'border border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    <GitFork className="h-3 w-3" />
                    <span>并行对比</span>
                  </button>
                )}
              </>
            ) : (
              /* OWNER MINIMALIST TOOLBAR: [+] Attachment + [Permission] + [Genie] + [Two-Pane Model & Effort Cascade] */
              <>
                <button
                  type="button"
                  disabled={isReadOnlyShift || uploadingFiles}
                  onClick={() => fileInputRef.current?.click()}
                  title="添加图片或文件（支持粘贴 / 拖拽）"
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-40"
                >
                  <Plus className="h-4 w-4" />
                </button>

                <GlassSelect
                  size="sm"
                  variant="ghost"
                  placement="top"
                  menuMinWidth={170}
                  ariaLabel="切换执行权限"
                  value={permissionPreset}
                  onChange={(val) =>
                    setPermissionPreset(val as 'auto' | 'skip_confirm' | 'read_only')
                  }
                  options={[
                    {
                      value: 'auto',
                      label: '默认权限',
                      subLabel: '按 Genie 工牌设定',
                      icon: <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />,
                    },
                    {
                      value: 'skip_confirm',
                      label: '自动执行',
                      subLabel: '跳过常规写文件确认',
                      icon: <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--cw-text)]" />,
                    },
                    {
                      value: 'read_only',
                      label: '仅只读',
                      subLabel: '只读分析与规划方案',
                      icon: <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />,
                    },
                  ]}
                />

                {isRoleLocked ? (
                  <span
                    title={
                      isWorkerCabin
                        ? '当前为绑定算力节点的工作舱，可通过消息下方「交给其他 Genie 接力」切换'
                        : isTaskOverviewLead
                          ? '当前为任务 Lead 对话，角色与看板负责人同步'
                          : '当前为专属 Genie 子对话，角色已锁定'
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-surface-hover)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--cw-text)]"
                  >
                    <MascotAvatar
                      avatarKey={activeVisual.avatarKey}
                      accentColor={activeVisual.accentColor}
                      size={15}
                    />
                    <span>
                      {session?.displayAgentName ||
                        roleMap.get(selectedRoleId)?.name ||
                        session?.title.split(' · ')[0]?.trim() ||
                        activeVisual.fallbackName}
                    </span>
                    {isTaskOverviewLead && (
                      <span className="rounded bg-[var(--cw-card-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--cw-text-muted)]">
                        负责
                      </span>
                    )}
                  </span>
                ) : (
                  <GlassSelect
                    size="sm"
                    variant="ghost"
                    placement="top"
                    menuMinWidth={190}
                    value={selectedRoleId}
                    onChange={(val) => {
                      setSelectedRoleId(val);
                      updateSessionModelPref(null);
                      if (isTaskOverviewLead && activeGoal && val !== activeGoal.assignedRoleId) {
                        void api.updateGoal(activeGoal.id, { assignedRoleId: val }).catch(() => undefined);
                      }
                    }}
                    options={roles.map((r) => ({
                      value: r.id,
                      label: r.name,
                      icon: (
                        <MascotAvatar
                          avatarKey={r.avatarKey}
                          accentColor={r.accentColor}
                          size={16}
                        />
                      ),
                    }))}
                  />
                )}

                {!isWorkerCabin && (
                  <ModelCascadePicker
                    engines={engines}
                    quotas={quotas}
                    currentEngineId={resolvedModelSelection.engineId}
                    currentModel={resolvedModelSelection.model}
                    currentEffort={resolvedModelSelection.effort}
                    disabled={isReadOnlyShift}
                    onSelectModel={(chosenEngId, chosenModel, nextEffort) => {
                      updateSessionModelPref({
                        engineId: chosenEngId,
                        model: chosenModel,
                        ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
                      });
                    }}
                    onChangeEffort={(nextEffort) => {
                      setSessionModelPrefs((prev) => {
                        const cur = prev[prefContextKey];
                        const next = {
                          ...prev,
                          [prefContextKey]: {
                            engineId: cur?.engineId || resolvedModelSelection.engineId,
                            model: cur?.model || resolvedModelSelection.model,
                            effort: nextEffort,
                          },
                        };
                        try {
                          localStorage.setItem(SESSION_MODEL_PREFS_KEY, JSON.stringify(next));
                        } catch {
                          // ignore storage quota errors
                        }
                        return next;
                      });
                    }}
                  />
                )}
              </>
            )}
          </div>

          <div className="relative flex items-center gap-1.5">
            {memberSubmitBlockedReason && (
              <span className="text-[11px] text-amber-500">{memberSubmitBlockedReason}</span>
            )}

            {!isMember && input.trim().length > 0 && (
              <button
                type="button"
                onClick={() => void handleCaptureIdea()}
                title="记入备忘池"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <Lightbulb className="h-3.5 w-3.5" />
              </button>
            )}

            {isSending ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => activeSessionId && void cancelSession(activeSessionId)}
                  className={`flex h-7 w-7 items-center justify-center rounded-full transition ${
                    !draftTask && activeSessionId && hasSendableInput
                      ? 'border border-rose-500/30 bg-rose-500/12 text-rose-500 hover:bg-rose-500 hover:text-white'
                      : 'bg-rose-500 text-white hover:bg-rose-400'
                  }`}
                  title="停止当前任务"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
                {!draftTask &&
                  activeSessionId &&
                  hasSendableInput &&
                  !uploadingFiles &&
                  !isReadOnlyShift &&
                  !memberSubmitBlockedReason && (
                    <button
                      type="button"
                      onClick={() => void handleSend()}
                      className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--cw-text)] px-2.5 text-[11.5px] font-medium text-[var(--cw-bg)] transition hover:opacity-90"
                      title="加入排队队列 (Enter)，当前回复完成后自动接着发"
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                      <span>排队</span>
                    </button>
                  )}
              </div>
            ) : (
              <button
                type="button"
                disabled={
                  !hasSendableInput ||
                  uploadingFiles ||
                  isReadOnlyShift ||
                  Boolean(memberSubmitBlockedReason)
                }
                onClick={() => void handleSend()}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--cw-text)] text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-25"
                title="发送"
              >
                <ArrowUp className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {/* Multi-Session Apple Tab Bar */}
      <header
        className={`flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--cw-border)]/75 bg-[var(--cw-bg)]/90 pr-3 ${
          isTauriDesktop && sidebarCollapsed ? 'pl-20' : 'pl-3'
        }`}
      >
        <div className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={toggleSidebarCollapsed}
              title="展开侧边栏 (⌘B)"
              className="mr-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <PanelLeft className="h-4 w-4" />
            </button>
          )}

          {openTabSessions.map((tabSess) => {
            const tabGoal = tabSess.goalId
              ? goals.find((g) => g.id === tabSess.goalId)
              : undefined;
            const tabRole = tabSess.roleId ? roleMap.get(tabSess.roleId) : undefined;
            const tabVis = resolveRoleVisual(tabSess.roleId, roles);
            const tabTitle =
              tabSess.pmoRole === 'primary' || tabSess.title === 'PMO 指挥台'
                ? '主工作台'
                : tabSess.pmoRole === 'task_genie' && tabGoal && tabRole
                  ? `${tabGoal.title} / ${tabRole.name}`
                  : tabGoal
                    ? tabGoal.title
                    : tabSess.title || '对话';
            const isTabActive = !draftTask && tabSess.id === activeSessionId;

            return (
              <div
                key={tabSess.id}
                role="tab"
                aria-selected={isTabActive}
                onClick={() => void selectSession(tabSess.id)}
                onAuxClick={(e) => {
                  if (e.button === 1 && openTabSessions.length > 1) {
                    e.preventDefault();
                    closeSessionTab(tabSess.id);
                  }
                }}
                className={`group flex h-7.5 max-w-[210px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-[12px] transition select-none ${
                  isTabActive
                    ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-2xs ring-1 ring-[var(--cw-border)]'
                    : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]/70 hover:text-[var(--cw-text)]'
                }`}
              >
                <MascotAvatar
                  avatarKey={tabVis.avatarKey}
                  accentColor={tabVis.accentColor}
                  size={15}
                  working={tabSess.status === 'running'}
                />
                <span className="truncate">{tabTitle}</span>
                {(queuedChatsBySession[tabSess.id]?.length || 0) > 0 && (
                  <span
                    title={`有 ${queuedChatsBySession[tabSess.id].length} 条排队消息待发`}
                    className="shrink-0 rounded-full bg-[var(--cw-card-soft)] px-1.5 text-[10px] font-medium tabular-nums text-[var(--cw-text-muted)]"
                  >
                    +{queuedChatsBySession[tabSess.id].length}
                  </span>
                )}
                {tabSess.pmoRole === 'archived_readonly' && (
                  <span className="shrink-0 rounded bg-[var(--cw-card-soft)] px-1 text-[9.5px] text-[var(--cw-text-faint)]">
                    旧班
                  </span>
                )}
                {openTabSessions.length > 1 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeSessionTab(tabSess.id);
                    }}
                    title="关闭标签页"
                    className={`ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] ${
                      isTabActive
                        ? 'opacity-70 hover:opacity-100'
                        : 'opacity-0 group-hover:opacity-100'
                    }`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}

          {draftTask && (
            <div className="flex h-7.5 shrink-0 items-center gap-1.5 rounded-lg bg-[var(--cw-surface-strong)] px-2.5 text-[12px] font-medium text-[var(--cw-text)] shadow-2xs ring-1 ring-[var(--cw-border)] select-none">
              <span>{draftTask.track === 'side' ? '新建快任务' : '新建任务'}</span>
              <button
                type="button"
                onClick={cancelDraftTask}
                title="关闭草稿标签"
                className="ml-0.5 flex h-4 w-4 items-center justify-center rounded text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => startDraftTask('main')}
            title="新建任务标签"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>

          <div data-tauri-drag-region className="h-full min-w-[20px] flex-1" />
        </div>

        {/* Top-Right Minimalist Floating Dual Pills */}
        <div className="flex shrink-0 items-center gap-2">
          <div className="cw-floating-pill relative inline-flex items-center gap-0.5 rounded-full p-1">
            {!isMember && !isCenteredHero && (
              <button
                type="button"
                onClick={() => openShareModal({ tab: 'publish' })}
                title="共享 Genie 与成员凭证"
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <Users className="h-3.5 w-3.5" />
                <span>共享</span>
              </button>
            )}

            {session &&
              !draftTask &&
              (actor?.kind === 'owner' || session.initiatorMemberId === actor?.id) &&
              session.pmoRole !== 'primary' && (
                <button
                  type="button"
                  onClick={() =>
                    void toggleShareSession(session.id, session.visibility !== 'shared')
                  }
                  title={
                    session.visibility === 'shared'
                      ? '已共享至团队工作区，点击设为私有'
                      : '将此会话结果共享给同工作区成员'
                  }
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] transition ${
                    session.visibility === 'shared'
                      ? 'bg-blue-500/15 font-medium text-blue-500'
                      : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  <Share2 className="h-3.5 w-3.5" />
                  <span>
                    {session.visibility === 'shared' ? '已共享' : '分享'}
                  </span>
                </button>
              )}

            {isPmoConsole && !isReadOnlyShift && (
              <>
                <button
                  type="button"
                  onClick={() => setRoutingPopoverOpen((v) => !v)}
                  title="快速配置「架构主控 → 分支写码 → 红队验收」多模型分工路由"
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] transition ${
                    routingPopoverOpen
                      ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                      : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span>分工路由</span>
                </button>
                <button
                  type="button"
                  onClick={() => void rotatePrimaryPmo()}
                  title="PMO 换班"
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  <span>换班</span>
                </button>
              </>
            )}

            {!isMember && isReadOnlyShift && (
              <>
                {session?.pmoRole === 'archived_readonly' && (
                  <button
                    type="button"
                    onClick={async () => {
                      await deleteSession(session.id);
                      showToast(`已删除历史版本「${session.title}」`);
                    }}
                    title="删除此历史版本"
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] text-rose-500 transition hover:bg-rose-500/12"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>删除此版本</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void openPmoConsole()}
                  className="rounded-full bg-[var(--cw-text)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--cw-bg)] transition hover:opacity-90"
                >
                  回到主工作台
                </button>
              </>
            )}

            {!isMember && activeGoal && (
              <button
                type="button"
                title="更多任务操作"
                onClick={() => setMoreMenuOpen((v) => !v)}
                className="rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            )}

            <button
              type="button"
              onClick={toggleTheme}
              title={theme === 'dark' ? '切换浅色' : '切换暗色'}
              className="rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>

            {routingPopoverOpen && isPmoConsole && !isMember && (
              <div className="cw-popover absolute top-full right-0 z-40 mt-2 w-[380px] rounded-2xl p-3.5 text-xs shadow-xl">
                <div className="mb-2.5 flex items-center justify-between">
                  <div>
                    <div className="text-[12.5px] font-semibold text-[var(--cw-text)]">
                      多模型强项分工路由
                    </div>
                    <div className="text-[11px] text-[var(--cw-text-faint)]">
                      按环节绑定不同订阅或 API，100% 忠实执行不抢跑降级
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRoutingPopoverOpen(false)}
                    className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="space-y-2">
                  {[
                    {
                      key: 'arch',
                      title: '1. 架构规划与主台验收',
                      sub: '项目经理（只读统筹 + 合流把关）',
                      roleIds: ['role-pmo'],
                      primaryRole: roleMap.get('role-pmo'),
                      syncSession: true,
                    },
                    {
                      key: 'code',
                      title: '2. 分支编码与自动化单测',
                      sub: '后端大师 + 测试工程师（独立 Worktree）',
                      roleIds: ['role-backend', 'role-tester'],
                      primaryRole: roleMap.get('role-backend'),
                      syncSession: false,
                    },
                    {
                      key: 'ui',
                      title: '3. 前端视觉与交互实现',
                      sub: '前端设计师（独立 Worktree）',
                      roleIds: ['role-frontend'],
                      primaryRole: roleMap.get('role-frontend'),
                      syncSession: false,
                    },
                    {
                      key: 'review',
                      title: '4. 独立盲审与事实核查',
                      sub: '审查官 + 核查员（隔离上下文）',
                      roleIds: ['role-reviewer', 'role-checker'],
                      primaryRole: roleMap.get('role-reviewer'),
                      syncSession: false,
                    },
                  ].map((stage) => {
                    const r = stage.primaryRole;
                    const curEngId = stage.syncSession
                      ? resolvedModelSelection.engineId
                      : r?.primaryEngineId || 'codex';
                    const curModel = stage.syncSession
                      ? resolvedModelSelection.model
                      : r?.primaryModel || 'default';
                    const curEffort = stage.syncSession
                      ? resolvedModelSelection.effort
                      : r?.primaryEffort || 'medium';
                    const busy = savingRoutingRole === stage.roleIds.join(',');

                    return (
                      <div
                        key={stage.key}
                        className="flex items-center justify-between gap-2 rounded-xl bg-[var(--cw-card-soft)]/75 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-[var(--cw-text)]">{stage.title}</div>
                          <div className="truncate text-[10.5px] text-[var(--cw-text-faint)]">
                            {stage.sub}
                          </div>
                        </div>
                        <div className="shrink-0">
                          <ModelCascadePicker
                            engines={engines}
                            quotas={quotas}
                            currentEngineId={curEngId}
                            currentModel={curModel}
                            currentEffort={curEffort}
                            disabled={busy}
                            onSelectModel={(engId, mod, eff) => {
                              void handleApplyStageRoute(
                                stage.roleIds,
                                engId,
                                mod,
                                eff ?? curEffort,
                                stage.syncSession
                              );
                            }}
                            onChangeEffort={(eff) => {
                              void handleApplyStageRoute(
                                stage.roleIds,
                                curEngId,
                                curModel,
                                eff,
                                stage.syncSession
                              );
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {moreMenuOpen && activeGoal && !isMember && (
              <div className="cw-popover absolute top-full right-0 z-30 mt-2 w-40 rounded-2xl p-1.5 text-[11.5px]">
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    void handleToggleGoalTrack();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  <span>{activeGoal.track === 'side' ? '升格为主线' : '转为支线'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    startDraftTask('side', activeGoal.id);
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <Split className="h-3.5 w-3.5" />
                  <span>拆出支线</span>
                </button>
              </div>
            )}
          </div>

          <div className="cw-floating-pill inline-flex items-center rounded-full p-1">
            <button
              type="button"
              onClick={() => setRightPaneOpen(!rightPaneOpen)}
              title={rightPaneOpen ? '收起右侧抽屉' : '打开右侧审阅抽屉'}
              className={`rounded-full p-1.5 transition ${
                rightPaneOpen
                  ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Multi-Branch Segmented Switcher Bar (when Fan-out or multi-Genie branches exist under activeGoal) */}
      {!draftTask && siblingBranchSessions.length >= 2 && (
        <div className="flex shrink-0 justify-center px-4 pb-2">
          <div className="inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-full bg-[var(--cw-card-soft)] p-1 text-xs">
            {siblingBranchSessions.map((br, idx) => {
              const bVis = resolveRoleVisual(br.roleId, roles);
              const rawRoleLabel =
                br.displayAgentName ||
                roleMap.get(br.roleId)?.name ||
                (br.pmoRole === 'task_overview' ? '主会话' : `子会话 ${idx + 1}`);
              const bLabel =
                br.pmoRole === 'task_overview' ? `主层级 · ${rawRoleLabel}` : `↳ ${rawRoleLabel}`;
              const isSelected = br.id === activeSessionId;
              return (
                <button
                  key={br.id}
                  type="button"
                  onClick={() => void selectSession(br.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 transition ${
                    isSelected
                      ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                      : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  <MascotAvatar
                    avatarKey={bVis.avatarKey}
                    accentColor={bVis.accentColor}
                    size={15}
                    working={br.status === 'running'}
                  />
                  <span>{bLabel}</span>
                  {br.displayNodeName && (
                    <span className="text-[10.5px] opacity-70">· {br.displayNodeName}</span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Main Content Area: Centered Hero OR Conversation Stream */}
      {isCenteredHero ? (
        <div className="flex flex-1 flex-col items-center overflow-y-auto px-4 py-10 sm:px-6">
          <div className="my-auto flex w-full flex-col items-center">
            {messages.length > 0 && (
              <div className="mb-6 w-full max-w-2xl space-y-2">
                {messages.map((msg) => renderSystemChip(msg))}
              </div>
            )}

            {/* Minimal Greeting */}
            <div className="mb-7 flex flex-col items-center text-center">
              <MascotAvatar
                avatarKey={activeVisual.avatarKey}
                accentColor={activeVisual.accentColor}
                size={54}
                interactive
              />
              <h1 className="mt-3.5 text-[22px] font-semibold tracking-tight text-[var(--cw-text)]">
                {isMember
                  ? activePublishedAgent
                    ? `调用 ${activePublishedAgent.name}`
                    : '选择共享 Agent 开始协作'
                  : draftTask
                    ? draftTask.track === 'side'
                      ? '新建轻量快任务'
                      : '新建独立分支任务'
                    : activeGoal
                      ? activeGoal.title
                      : '准备推进哪项工作'}
              </h1>
              {isMember && activePublishedAgent?.description && (
                <p className="mt-1.5 max-w-md text-xs text-[var(--cw-text-muted)]">
                  {activePublishedAgent.description}
                </p>
              )}
            </div>

            {/* Centered Composer (or Inline Docked Decision Card) */}
            {activeDecisionModal ? (
              <DecisionModal inline composerFallback={composerElement} />
            ) : (
              composerElement
            )}

            {/* Available Genies Quick Chips (Member only) */}
            {isMember && enabledAgents.length > 1 && (
              <div className="relative z-10 mt-5 flex flex-wrap justify-center gap-1.5">
                {enabledAgents.map((ag) => {
                  const vis = resolveRoleVisual(ag.roleId, roles);
                  const active = ag.id === selectedPublishedAgentId;
                  return (
                    <button
                      key={ag.id}
                      type="button"
                      onClick={() => {
                        setSelectedPublishedAgentId(ag.id);
                        setSelectedExecNodeId(ag.nodeIds[0] || '');
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs transition ${
                        active
                          ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] ring-1 ring-[var(--cw-border-strong)] shadow-xs'
                          : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <MascotAvatar
                        avatarKey={vis.avatarKey}
                        accentColor={vis.accentColor}
                        size={16}
                      />
                      <span>{ag.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Message Stream */}
          <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
            <div className="mx-auto max-w-3xl space-y-5">
              {messages.map((msg, idx) => {
                // Deduplicate adjacent identical system messages so repeated clicks don't spam the stream
                if (
                  msg.senderType === 'system' &&
                  idx > 0 &&
                  messages[idx - 1].senderType === 'system' &&
                  messages[idx - 1].content === msg.content
                ) {
                  return null;
                }
                // Pending question cards are pinned to the bottom (see below) so they never get buried above later replies
                if (isPendingQuestionCard(msg)) return null;
                if (msg.senderType === 'user') {
                  const msgAttachments = Array.isArray(msg.metadata?.attachments)
                    ? (msg.metadata.attachments as ChatAttachment[])
                    : [];
                  const decisionConfirmMatch = msg.content
                    .trim()
                    .match(
                      /^【(?:拍板确认|决策卡已拍板)：([^】]+)】([^\n]+)\n(?:decisionId:\s*[^\n]+\n)?(?:选定方案：([^\n]+))?(?:\n补充说明：([\s\S]+))?$/
                    );
                  if (decisionConfirmMatch && msgAttachments.length === 0) {
                    const statusBadge = decisionConfirmMatch[1]?.trim() || '已拍板';
                    const decisionTopic = decisionConfirmMatch[2]?.trim() || '';
                    const chosenLabel = decisionConfirmMatch[3]?.trim() || '';
                    const extraNote = decisionConfirmMatch[4]?.trim() || '';
                    const isRejected = /驳回|拒绝/.test(statusBadge);
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl bg-[var(--cw-user-bubble)] px-4 py-2.5 text-[13px] leading-relaxed">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                                isRejected
                                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                                  : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              }`}
                            >
                              <CheckCircle2 className="h-3 w-3 shrink-0" />
                              <span>{statusBadge}</span>
                            </span>
                            {chosenLabel && (
                              <span className="font-medium text-[var(--cw-text)]">
                                {chosenLabel}
                              </span>
                            )}
                          </div>
                          {decisionTopic && (
                            <div className="mt-1 text-[11.5px] text-[var(--cw-text-muted)]">
                              {decisionTopic}
                            </div>
                          )}
                          {extraNote && (
                            <div className="mt-1.5 border-t border-[var(--cw-border)] pt-1.5 text-[12.5px] whitespace-pre-wrap">
                              {extraNote}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[85%] space-y-2 rounded-2xl bg-[var(--cw-user-bubble)] px-4 py-2.5 text-[13.5px] leading-relaxed">
                        {msgAttachments.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {msgAttachments.map((att) =>
                              att.isImage ? (
                                <button
                                  key={att.id}
                                  type="button"
                                  onClick={() =>
                                    setLightboxImage({ url: att.url, fileName: att.fileName })
                                  }
                                  className="block cursor-zoom-in overflow-hidden rounded-xl border border-white/10 transition hover:opacity-90"
                                >
                                  <img
                                    src={att.url}
                                    alt={att.fileName}
                                    className="max-h-44 max-w-[240px] object-cover"
                                  />
                                </button>
                              ) : (
                                <a
                                  key={att.id}
                                  href={att.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-black/15 px-2.5 py-1 text-xs"
                                >
                                  <FileText className="h-3.5 w-3.5 shrink-0" />
                                  <span className="max-w-[180px] truncate">{att.fileName}</span>
                                </a>
                              )
                            )}
                          </div>
                        )}
                        {msg.content && <div className="whitespace-pre-wrap">{msg.content}</div>}
                      </div>
                    </div>
                  );
                }

                if (msg.senderType === 'system') {
                  return renderSystemChip(msg);
                }

                const msgRole = msg.roleId ? roleMap.get(msg.roleId) : undefined;
                const msgVisual = resolveRoleVisual(msg.roleId, roles);
                const displayName =
                  msgRole?.name ||
                  (msg.roleId === session?.roleId && session?.displayAgentName
                    ? session.displayAgentName
                    : msgVisual.fallbackName);
                const trace = msg.collapsedTrace;
                const normalizedSteps = trace ? normalizeTraceSteps(trace.steps) : [];
                const msgPlanItems = Array.isArray(msg.metadata?.planItems)
                  ? (msg.metadata.planItems as PlanItem[])
                  : [];
                const hasTraceOrPlan =
                  normalizedSteps.length > 0 || msgPlanItems.length > 0;
                const isTraceOpen = Boolean(expandedTraces[msg.id]);
                const degradedNotice = msg.metadata?.degradedNotice as string | undefined;
                const isLatestRoleTurn = msg.id === latestRoleMessageId;

                return (
                  <div key={msg.id} className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                        <MascotAvatar
                          avatarKey={msgVisual.avatarKey}
                          accentColor={msgVisual.accentColor}
                          size={20}
                        />
                        <span>{displayName}</span>
                      </span>

                      {hasTraceOrPlan && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTraces((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                          }
                          className="group inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                        >
                          <Sparkles className="h-3 w-3 text-sky-400/75 transition-transform duration-200 group-hover:scale-110" />
                          <span>
                            {trace && normalizedSteps.length > 0
                              ? `已思考 ${Math.max(1, Math.round(trace.durationMs / 1000))}s · ${normalizedSteps.length} 步`
                              : '任务清单'}
                            {msgPlanItems.length > 0
                              ? ` · 清单 ${msgPlanItems.filter((p) => p.status === 'completed').length}/${msgPlanItems.length}`
                              : ''}
                          </span>
                          <ChevronRight
                            className={`h-3 w-3 transition-transform duration-200 ${
                              isTraceOpen ? 'rotate-90' : ''
                            }`}
                          />
                        </button>
                      )}
                      {degradedNotice && (
                        <span
                          title={degradedNotice}
                          className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-500/90"
                        >
                          已自动接力
                        </span>
                      )}
                    </div>

                    {hasTraceOrPlan && (
                      <div className="cw-accordion" data-open={isTraceOpen ? 'true' : 'false'}>
                        <div>
                          {msgPlanItems.length > 0 && (
                            <div className="mt-1 mb-2 ml-2.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-3 py-2 text-[11.5px]">
                              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-medium text-[var(--cw-text-muted)]">
                                <ListChecks className="h-3.5 w-3.5 text-emerald-500" />
                                <span>
                                  本轮任务清单（
                                  {msgPlanItems.filter((p) => p.status === 'completed').length}/
                                  {msgPlanItems.length}）
                                </span>
                              </div>
                              <div className="space-y-1">
                                {msgPlanItems.map((pItem) => (
                                  <div
                                    key={pItem.id}
                                    className="flex items-center gap-2 text-[var(--cw-text-muted)]"
                                  >
                                    {pItem.status === 'completed' ? (
                                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500/85" />
                                    ) : (
                                      <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" />
                                    )}
                                    <span>{pItem.label}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {normalizedSteps.length > 0 && (
                          <div className="relative mt-1 mb-1 ml-2.5 pl-4">
                            <div className="absolute top-1.5 bottom-1.5 left-0 w-[1.5px] rounded-full bg-[var(--cw-border-strong)]" />
                            <div className="space-y-2.5 py-1 text-[11.5px] text-[var(--cw-text-muted)]">
                              {normalizedSteps.map((step) => (
                                <div
                                  key={step.id}
                                  className="flex items-start justify-between gap-2"
                                >
                                  <div className="flex min-w-0 items-start gap-2">
                                      {step.kind === 'thinking' ? (
                                        <Sparkles className="mt-0.5 h-3 w-3 shrink-0 text-[var(--cw-text-faint)]" />
                                      ) : step.kind === 'subagent' ? (
                                        <Users className="mt-0.5 h-3 w-3 shrink-0 text-[var(--cw-text-muted)]" />
                                      ) : step.kind === 'tool' ? (
                                        <Terminal className="mt-0.5 h-3 w-3 shrink-0 text-[var(--cw-text-muted)]" />
                                      ) : step.kind === 'warning' ? (
                                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" />
                                      ) : (
                                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cw-text-faint)]" />
                                      )}
                                    <div className="min-w-0 flex-1">
                                      <div className="font-medium text-[var(--cw-text)]/85">
                                        {step.label}
                                      </div>
                                      {step.detail && (
                                        <div
                                          className={`mt-0.5 whitespace-pre-wrap leading-relaxed ${
                                            step.kind === 'tool'
                                              ? 'font-mono text-[11px] text-[var(--cw-text-faint)]'
                                              : 'text-[11.5px] text-[var(--cw-text-muted)]'
                                          }`}
                                        >
                                          {step.detail}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                  {step.artifactId && !isMember && (
                                    <button
                                      type="button"
                                      onClick={() => void openArtifact(step.artifactId!)}
                                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                                    >
                                      <Terminal className="h-2.5 w-2.5" />
                                      <span>终端输出</span>
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="pl-1">
                      <MarkdownContent content={msg.content} />
                    </div>

                    {/* Linked Decision Card */}
                    {typeof msg.metadata?.decisionId === 'string' && (() => {
                      const linkedDec = decisions.find((d) => d.id === msg.metadata?.decisionId);
                      if (!linkedDec) return null;
                      const isPending = linkedDec.status === 'pending';
                      return (
                        <button
                          type="button"
                          onClick={() => setActiveDecisionModal(linkedDec)}
                          className={`mt-2 flex w-full max-w-md items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5 text-left text-xs transition ${
                            isPending
                              ? 'bg-amber-500/12 text-amber-500 hover:bg-amber-500/18'
                              : 'cw-soft-card text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate font-medium">{linkedDec.title}</span>
                          </span>
                          <span className="shrink-0 rounded-full bg-[var(--cw-surface)] px-2.5 py-0.5 text-[10.5px] font-medium">
                            {isPending
                              ? '点击拍板 →'
                              : linkedDec.status === 'approved'
                                ? '已批准'
                                : linkedDec.status === 'revised'
                                  ? '已退回'
                                  : '已驳回'}
                          </span>
                        </button>
                      );
                    })()}

                    {/* Quiet Tactile Collaboration Action Pills on Latest Completed Turn */}
                    {isLatestRoleTurn &&
                      !isSending &&
                      (activeTaskWorktree || canHandoffCurrentSession) && (
                        <div className="relative flex flex-wrap items-center gap-1.5 pt-1 pl-1">
                          {activeTaskWorktree && (
                            <button
                              type="button"
                              onClick={() => openWorktreeReview(activeTaskWorktree.id, 'diff')}
                              className="inline-flex items-center gap-1 rounded-full bg-[var(--cw-card-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                            >
                              <GitCompare className="h-3 w-3 text-blue-400" />
                              <span>审阅 Diff 并批注</span>
                            </button>
                          )}

                          {canHandoffCurrentSession && (
                            <button
                              type="button"
                              onClick={() => {
                                const nextOpen = !handoffPopoverOpen;
                                setHandoffPopoverOpen(nextOpen);
                                if (nextOpen && !handoffTargetAgentId) {
                                  const first = handoffCandidates[0];
                                  setHandoffTargetAgentId(first?.id || '');
                                  setHandoffTargetNodeId(first?.nodeIds[0] || '');
                                }
                              }}
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                                handoffPopoverOpen
                                  ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                                  : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                              }`}
                            >
                              <ArrowRight className="h-3 w-3 text-emerald-500" />
                              <span>交给其他 Genie 接力</span>
                            </button>
                          )}

                          {/* Handoff Popover Sheet */}
                          {handoffPopoverOpen && (
                            <form
                              onSubmit={handleConfirmHandoff}
                              className="cw-popover cw-modal-pop mt-2 w-full max-w-md space-y-3 rounded-2xl p-4 text-xs"
                            >
                              <div className="flex items-center justify-between">
                                <span className="font-semibold text-[var(--cw-text)]">
                                  将当前改动与上下文接力给下一位 Genie
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setHandoffPopoverOpen(false)}
                                  className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)]"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>

                              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                                <div>
                                  <label className="mb-1 block text-[10.5px] text-[var(--cw-text-muted)]">
                                    接力 Genie
                                  </label>
                                  <GlassSelect
                                    size="sm"
                                    className="w-full"
                                    value={handoffTargetAgentId}
                                    onChange={(val) => {
                                      setHandoffTargetAgentId(val);
                                      const ag = handoffCandidates.find((a) => a.id === val);
                                      setHandoffTargetNodeId(ag?.nodeIds[0] || '');
                                    }}
                                    options={handoffCandidates.map((ag) => {
                                      const vis = resolveRoleVisual(ag.roleId, roles);
                                      return {
                                        value: ag.id,
                                        label: ag.name,
                                        subLabel:
                                          ag.permission === 'read_only'
                                            ? '只读复核'
                                            : '继续修改代码',
                                        icon: (
                                          <MascotAvatar
                                            avatarKey={vis.avatarKey}
                                            accentColor={vis.accentColor}
                                            size={16}
                                          />
                                        ),
                                      };
                                    })}
                                  />
                                </div>

                                {(() => {
                                  const targetAg = handoffCandidates.find(
                                    (a) => a.id === handoffTargetAgentId
                                  );
                                  const targetNodes = targetAg
                                    ? nodes.filter((n) => targetAg.nodeIds.includes(n.id))
                                    : [];
                                  return (
                                    <div>
                                      <label className="mb-1 block text-[10.5px] text-[var(--cw-text-muted)]">
                                        运行节点
                                      </label>
                                      {targetNodes.length > 1 ? (
                                        <GlassSelect
                                          size="sm"
                                          className="w-full"
                                          value={handoffTargetNodeId || targetNodes[0]?.id || ''}
                                          onChange={(val) => setHandoffTargetNodeId(val)}
                                          options={targetNodes.map((n) => ({
                                            value: n.id,
                                            label: n.name,
                                            subLabel: n.branch || 'main',
                                          }))}
                                        />
                                      ) : (
                                        <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1.5 text-[11px] text-[var(--cw-text-muted)]">
                                          {nodeMap.get(targetNodes[0]?.id || '')?.name ||
                                            '自动分配授权节点'}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })()}
                              </div>

                              <div>
                                <input
                                  value={handoffNote}
                                  onChange={(e) => setHandoffNote(e.target.value)}
                                  placeholder="交接说明（例如：已完成接口改造，请重点审查并发锁与边界异常）"
                                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs outline-none focus:border-blue-500"
                                />
                              </div>

                              <div>
                                <input
                                  value={handoffCriteria}
                                  onChange={(e) => setHandoffCriteria(e.target.value)}
                                  placeholder="验收重点（可选，例如：零回归、覆盖单元测试）"
                                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs outline-none focus:border-blue-500"
                                />
                              </div>

                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setHandoffPopoverOpen(false)}
                                  className="rounded-full px-3 py-1 text-[11px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                                >
                                  取消
                                </button>
                                <button
                                  type="submit"
                                  disabled={!handoffTargetAgentId || submittingHandoff}
                                  className="inline-flex items-center gap-1 rounded-full bg-blue-600 px-3.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-40"
                                >
                                  <span>{submittingHandoff ? '接力中…' : '确认接力'}</span>
                                  <ArrowRight className="h-3 w-3" />
                                </button>
                              </div>
                            </form>
                          )}
                        </div>
                      )}
                  </div>
                );
              })}

              {/* Live Streaming Draft (Collapsed Shimmer + Subagent Activity Card) */}
              {streaming && (() => {
                const liveSteps = normalizeTraceSteps(streaming.steps);
                const latestStep = liveSteps[liveSteps.length - 1];
                const subagents = streaming.subagents || [];
                const activeSubagents = subagents.filter((sa) => sa.status === 'running');
                const completedSubagents = subagents.filter((sa) => sa.status === 'completed');

                const activeActionLabel = (() => {
                  if (activeSubagents.length === 1) {
                    return `等待子 Agent · ${activeSubagents[0].role} · ${liveElapsedSec}s`;
                  }
                  if (activeSubagents.length > 1) {
                    return `并行执行 ${activeSubagents.length} 个子 Agent 中 · ${liveElapsedSec}s`;
                  }
                  if (!latestStep) {
                    return `思考中 · ${liveElapsedSec}s`;
                  }
                  if (latestStep.kind === 'tool' && latestStep.detail) {
                    const brief = latestStep.detail.replace(/\s+/g, ' ').trim().slice(0, 32);
                    return `${latestStep.label} · ${brief}${
                      latestStep.detail.length > 32 ? '…' : ''
                    } · ${liveElapsedSec}s`;
                  }
                  if (latestStep.kind === 'thinking' && latestStep.detail) {
                    const brief = latestStep.detail.replace(/\s+/g, ' ').trim().slice(0, 36);
                    return `${brief}${
                      latestStep.detail.length > 36 ? '…' : ''
                    } · ${liveElapsedSec}s`;
                  }
                  return `${latestStep.label} · ${liveElapsedSec}s`;
                })();

                const sVis = resolveRoleVisual(streaming.roleId, roles);
                const sName =
                  roleMap.get(streaming.roleId)?.name ||
                  session?.displayAgentName ||
                  sVis.fallbackName;

                return (
                  <div className="cw-step-enter space-y-2">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <MascotAvatar
                          avatarKey={sVis.avatarKey}
                          accentColor={sVis.accentColor}
                          size={20}
                          working
                        />
                        <span>{sName}</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setStreamingStepsCollapsed((v) => !v)}
                        className="inline-flex max-w-lg items-center gap-1.5 rounded-full px-2 py-0.5 text-[12px] transition hover:bg-[var(--cw-surface-hover)]"
                      >
                        <span className="cw-shimmer-text truncate font-medium">
                          {activeActionLabel}
                        </span>
                        {liveSteps.length > 0 && (
                          <>
                            <span className="shrink-0 font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                              · {liveSteps.length} 步
                            </span>
                            <ChevronRight
                              className={`h-3 w-3 shrink-0 text-[var(--cw-text-faint)] transition-transform duration-200 ${
                                !streamingStepsCollapsed ? 'rotate-90' : ''
                              }`}
                            />
                          </>
                        )}
                      </button>
                    </div>

                    {subagents.length > 0 && (
                      <div className="cw-soft-card cw-step-enter border border-sky-500/20 px-3.5 py-2.5 text-xs">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 font-medium text-sky-500">
                            <Users className="h-3.5 w-3.5" />
                            <span>并行子 Agent</span>
                          </span>
                          <span className="font-mono text-[11px] text-[var(--cw-text-muted)]">
                            {activeSubagents.length > 0
                              ? `${activeSubagents.length} 个执行中 · 已完成 ${completedSubagents.length}/${subagents.length}`
                              : `已完成 ${completedSubagents.length}/${subagents.length}`}
                          </span>
                        </div>
                        <div className="space-y-1.5">
                          {subagents.map((sa, idx) => (
                            <div
                              key={sa.id || `${sa.role}-${idx}`}
                              className="flex items-center justify-between gap-3 rounded-xl bg-[var(--cw-surface)]/55 px-2.5 py-1.5"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                {sa.status === 'running' ? (
                                  <span className="cw-thinking-dot h-2 w-2 shrink-0 rounded-full bg-sky-400" />
                                ) : sa.status === 'completed' ? (
                                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                                ) : (
                                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                                )}
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate font-medium text-[var(--cw-text)]">
                                      {sa.role}
                                    </span>
                                    {sa.typeName && (
                                      <span className="shrink-0 rounded-full bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-faint)]">
                                        {sa.typeName}
                                      </span>
                                    )}
                                  </div>
                                  {sa.task && (
                                    <div className="line-clamp-1 text-[11px] text-[var(--cw-text-muted)]">
                                      {sa.task}
                                    </div>
                                  )}
                                </div>
                              </div>
                              <span
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                                  sa.status === 'running'
                                    ? 'bg-sky-500/15 text-sky-500'
                                    : sa.status === 'completed'
                                      ? 'bg-emerald-500/15 text-emerald-500'
                                      : 'bg-amber-500/15 text-amber-500'
                                }`}
                              >
                                {sa.status === 'running'
                                  ? '执行中'
                                  : sa.status === 'completed'
                                    ? '已回报'
                                    : '失败'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {liveSteps.length > 0 && (
                      <div
                        className="cw-accordion"
                        data-open={!streamingStepsCollapsed ? 'true' : 'false'}
                      >
                        <div>
                          <div className="relative ml-2.5 pl-4">
                            <div className="cw-rail-glint absolute top-1.5 bottom-1.5 left-0 w-[1.5px] rounded-full bg-[var(--cw-border-strong)]" />
                            <div className="space-y-2.5 py-1 text-[11.5px] text-[var(--cw-text-muted)]">
                              {liveSteps.map((step, idx) => {
                                const isActive = idx === liveSteps.length - 1;
                                return (
                                  <div
                                    key={step.id}
                                    className="cw-step-enter flex items-start justify-between gap-2"
                                  >
                                    <div className="flex min-w-0 items-start gap-2">
                                      {isActive ? (
                                        <span className="cw-thinking-dot mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cw-text)]" />
                                      ) : step.kind === 'thinking' ? (
                                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cw-text-faint)]" />
                                      ) : step.kind === 'subagent' ? (
                                        <Users className="mt-0.5 h-3 w-3 shrink-0 text-[var(--cw-text-muted)]" />
                                      ) : step.kind === 'tool' ? (
                                        <Terminal className="mt-0.5 h-3 w-3 shrink-0 text-[var(--cw-text-muted)]" />
                                      ) : step.kind === 'warning' ? (
                                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" />
                                      ) : (
                                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cw-text-faint)]" />
                                      )}
                                      <div className="min-w-0 flex-1">
                                        <div
                                          className={
                                            isActive
                                              ? 'cw-shimmer-text font-medium'
                                              : 'font-medium text-[var(--cw-text)]/85'
                                          }
                                        >
                                          {step.label}
                                        </div>
                                        {step.detail && (
                                          <div
                                            className={`mt-0.5 whitespace-pre-wrap leading-relaxed ${
                                              step.kind === 'tool'
                                                ? 'font-mono text-[11px] text-[var(--cw-text-faint)]'
                                                : 'text-[11.5px] text-[var(--cw-text-muted)]'
                                            }`}
                                          >
                                            {step.detail}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                    {step.artifactId && !isMember && (
                                      <button
                                        type="button"
                                        onClick={() => void openArtifact(step.artifactId!)}
                                        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--cw-border)] bg-[var(--cw-surface-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--cw-text-muted)] transition-colors hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                                      >
                                        <Terminal className="h-2.5 w-2.5" />
                                        <span>终端输出</span>
                                      </button>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}

                    {streaming.text && (
                      <div className="pl-1">
                        <MarkdownContent content={streaming.text} />
                      </div>
                    )}
                  </div>
                );
              })()}

              {!streaming && session?.status === 'running' && (
                <div className="cw-step-enter flex items-center gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <MascotAvatar
                      avatarKey={activeVisual.avatarKey}
                      accentColor={activeVisual.accentColor}
                      size={20}
                      working
                    />
                    <span>
                      {session?.displayAgentName || activeRole?.name || activeVisual.fallbackName}
                    </span>
                  </span>
                  <span className="cw-thinking-dot h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400" />
                  <span className="cw-shimmer-text text-[12px] font-medium">
                    后台任务执行中…
                  </span>
                </div>
              )}
              {messages.filter(isPendingQuestionCard).map((msg) => renderSystemChip(msg))}
              <div ref={scrollEndRef} />
            </div>
          </div>

          {/* Bottom Floating Composer (or Inline Docked Decision Card) */}
          <div className="shrink-0 px-4 pb-4 sm:px-6">
            {activeDecisionModal ? (
              <DecisionModal inline composerFallback={composerElement} />
            ) : (
              composerElement
            )}
          </div>
        </>
      )}

      {/* Image Lightbox Modal */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6 backdrop-blur-sm"
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="relative flex max-h-[90vh] max-w-[90vw] flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={lightboxImage.url}
              alt={lightboxImage.fileName}
              className="max-h-[82vh] max-w-[88vw] rounded-2xl object-contain shadow-2xl"
            />
            <div className="cw-floating-pill flex items-center gap-3 rounded-full px-4 py-1.5 text-xs">
              <span className="max-w-[260px] truncate">{lightboxImage.fileName}</span>
              <a
                href={lightboxImage.url}
                download={lightboxImage.fileName}
                className="text-sky-400 hover:underline"
              >
                下载原图
              </a>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="rounded-full p-0.5 hover:bg-[var(--cw-surface-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Terminal / Tool Output Modal */}
      {artifactModal && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setArtifactModal(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
        >
          <div className="cw-popover cw-modal-pop flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl">
            <div className="flex items-center justify-between border-b border-[var(--cw-border)] px-5 py-3 text-xs">
              <div className="flex min-w-0 items-center gap-2">
                <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-muted)]" />
                <span className="truncate font-mono font-semibold text-[var(--cw-text)]">
                  {artifactModal.toolName}
                </span>
                <span className="font-mono text-[11px] text-[var(--cw-text-faint)]">
                  {artifactModal.id}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(artifactModal.rawOutput);
                    showToast('已复制终端输出');
                  }}
                  className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  复制输出
                </button>
                <button
                  type="button"
                  onClick={() => setArtifactModal(null)}
                  className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <pre className="flex-1 overflow-auto bg-[var(--cw-code-bg)] p-5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-[var(--cw-text)]">
              {artifactModal.rawOutput}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
