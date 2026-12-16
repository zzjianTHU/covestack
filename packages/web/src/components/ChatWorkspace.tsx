import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Circle,
  FileText,
  FolderGit2,
  GitBranch,
  GitMerge,
  HelpCircle,
  Inbox,
  Info,
  Lightbulb,
  MessageSquare,
  Minimize2,
  Pause,
  Play,
  Plus,
  Repeat,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  ChatAttachment,
  ChatMessage,
  ConsumedReportRef,
  QuestionPromptCard,
  Role,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { SCRATCH_PROJECT_ID, useCoveStore } from '../store/useCoveStore';
import { MarkdownContent } from './MarkdownContent';
import { MascotAvatar } from './MascotAvatar';
import { DecisionPopover } from './DecisionModal';
import { EngineBrandIcon, resolveEngineVendor } from './ui/EngineBrandIcon';
import { GlassSelect } from './ui/GlassSelect';

interface SlashMenuItem {
  name: string;
  description: string;
  source: string;
  insertText?: string;
}

type SystemNoticeTone = 'error' | 'warning' | 'success' | 'info';

const LEADING_STATUS_EMOJI_RE = /^(?:⚠️|⚠|✅|📋|⏸️|⏸|⚡|🚨|🔄|❌|ℹ️|ℹ)\s*/u;

function parseSystemNotice(msg: ChatMessage): {
  tone: SystemNoticeTone;
  cleanContent: string;
  headline?: string;
  detail?: string;
} {
  const raw = (msg.content || '').trim();
  const emojiMatch = raw.match(LEADING_STATUS_EMOJI_RE);
  const leadingEmoji = emojiMatch ? emojiMatch[0].trim() : '';
  const cleanContent = emojiMatch ? raw.slice(emojiMatch[0].length).trim() : raw;
  const kind = typeof msg.metadata?.kind === 'string' ? msg.metadata.kind : '';

  let tone: SystemNoticeTone = 'info';
  if (
    kind === 'chat_error' ||
    kind === 'subagent_error' ||
    kind === 'pmo_wake_error' ||
    leadingEmoji === '🚨' ||
    leadingEmoji === '❌' ||
    ((leadingEmoji === '⚠️' || leadingEmoji === '⚠') &&
      /失败|错误|异常|冲突|超时|timeout|failed|error/i.test(cleanContent))
  ) {
    tone = 'error';
  } else if (
    kind === 'stale_stages_notice' ||
    kind === 'pmo_wake_throttled' ||
    kind === 'auto_resume_exhausted' ||
    leadingEmoji === '⚠️' ||
    leadingEmoji === '⚠' ||
    leadingEmoji === '⏸️' ||
    leadingEmoji === '⏸'
  ) {
    tone = 'warning';
  } else if (leadingEmoji === '✅') {
    tone = 'success';
  }

  if (
    (tone === 'error' || tone === 'warning') &&
    !cleanContent.includes('\n') &&
    !/[*`[\]#]/.test(cleanContent)
  ) {
    const sepMatch = cleanContent.match(/^([^：:]{2,28})[：:]\s*(.+)$/);
    if (sepMatch) {
      return {
        tone,
        cleanContent,
        headline: sepMatch[1].trim(),
        detail: sepMatch[2].trim(),
      };
    }
  }

  return { tone, cleanContent };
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

export const ChatWorkspace: React.FC = () => {
  const {
    projects,
    sessions,
    scratchSessions,
    activeSessionId,
    activeProjectId,
    draftTask,
    goals,
    decisions,
    worktrees,
    loops,
    messagesBySession,
    streamingBySession,
    planBySession,
    queuedBySession,
    highlightedMessageId,
    sendingSessionIds,
    roles,
    skills,
    engines,
    setRightPaneTab,
    clearSessionPlan,
    activeDecisionModal,
    setActiveDecisionModal,
    selectSession,
    openPmoConsole,
    openTaskCabin,
    startDraftTask,
    setDraftTaskTrack,
    setDraftTaskTargetProject,
    submitDraftTask,
    handoffNextStage,
    mergeWorktreeLocal,
    sendChat,
    enqueueChat,
    removeQueuedChat,
    steerChat,
    compactSession,
    cancelSession,
    refreshBoard,
    showToast,
  } = useCoveStore();

  const [input, setInput] = useState('');
  const [selectedRoleId, setSelectedRoleId] = useState('role-pmo');
  const [modelOverride, setModelOverride] = useState<string>('');
  const [effortOverride, setEffortOverride] = useState<string>('');
  const [permissionPreset, setPermissionPreset] = useState<'auto' | 'skip_confirm' | 'read_only'>(
    'auto'
  );
  const [composerOptsOpen, setComposerOptsOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [skillQuery, setSkillQuery] = useState<string | null>(null);
  const [skillIndex, setSkillIndex] = useState(0);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [mergingWt, setMergingWt] = useState(false);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const [expandedAnchors, setExpandedAnchors] = useState<Record<string, boolean>>({});
  const [expandedConsumedReports, setExpandedConsumedReports] = useState<Record<string, boolean>>(
    {}
  );
  const [expandedLegacyNotices, setExpandedLegacyNotices] = useState<Record<string, boolean>>({});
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
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollEndRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const isComposingRef = useRef(false);
  const compositionEndAtRef = useRef(0);

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        setMentionQuery(null);
        setSkillQuery(null);
        setComposerOptsOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  const session = draftTask
    ? undefined
    : scratchSessions.find((s) => s.id === activeSessionId) ||
      sessions.find((s) => s.id === activeSessionId);
  const isScratchSession = Boolean(!draftTask && session?.projectId === SCRATCH_PROJECT_ID);
  const activeGoal =
    !draftTask && !isScratchSession && session?.goalId
      ? goals.find((g) => g.id === session.goalId)
      : undefined;
  const activeTaskWorktree = activeGoal
    ? worktrees.find(
        (w) =>
          w.status === 'active' &&
          (w.id === activeGoal.worktreeId ||
            w.goalId === activeGoal.id ||
            w.id === session?.worktreeId)
      )
    : undefined;

  const isReadOnlyShift = !draftTask && !isScratchSession && session?.pmoRole === 'archived_readonly';
  const isTaskGenieSub = !draftTask && !isScratchSession && session?.pmoRole === 'task_genie';
  const isTaskOverviewLead =
    !draftTask &&
    !isScratchSession &&
    Boolean(session?.goalId) &&
    session?.pmoRole === 'task_overview';
  const isRoleLocked = isTaskGenieSub || isTaskOverviewLead;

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
  const activeQueuedMessages = draftTask
    ? []
    : activeSessionId
      ? queuedBySession[activeSessionId] || []
      : [];
  const isSending = draftTask
    ? Boolean(sendingSessionIds.__draft__)
    : activeSessionId
      ? Boolean(sendingSessionIds[activeSessionId]) ||
        session?.status === 'running' ||
        Boolean(streaming)
      : false;

  useEffect(() => {
    if (draftTask) {
      setSelectedRoleId('role-pmo');
    } else if (session?.pmoRole === 'task_overview') {
      setSelectedRoleId(activeGoal?.assignedRoleId || session.roleId);
    } else if (session?.roleId) {
      setSelectedRoleId(session.roleId);
    }
    setComposerOptsOpen(false);
  }, [draftTask, session?.id, session?.roleId, session?.pmoRole, activeGoal?.assignedRoleId]);

  const roleMap = useMemo(() => new Map(roles.map((r) => [r.id, r])), [roles]);
  const engineMap = useMemo(() => new Map(engines.map((e) => [e.id, e])), [engines]);

  const activeRole = roleMap.get(selectedRoleId) || roles[0];
  const activeEngine = activeRole ? engineMap.get(activeRole.primaryEngineId) : undefined;

  const hasStreamMessages = useMemo(
    () =>
      messages.some(
        (m) =>
          m.senderType !== 'system' ||
          !(
            m.metadata?.kind === 'pmo_rotation_anchor' ||
            m.metadata?.kind === 'compaction_anchor' ||
            m.content.trim().startsWith('【PMO 换班锚点交接')
          )
      ),
    [messages]
  );
  const isCenteredHero =
    !isReadOnlyShift && (Boolean(draftTask) || (!hasStreamMessages && !streaming));

  const hasStaleStages = Boolean(activeGoal && (activeGoal.staleStages?.length ?? 0) > 0);
  const pendingDecisions = useMemo(
    () => decisions.filter((d) => d.status === 'pending'),
    [decisions]
  );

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

  const scrollToBottom = (smooth = false) => {
    stickToBottomRef.current = true;
    setShowJumpToBottom(false);
    const el = scrollContainerRef.current;
    if (!el) return;
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  };

  const handleMessageScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceToBottom <= 110;
    stickToBottomRef.current = isNearBottom;
    setShowJumpToBottom((prev) => (prev === !isNearBottom ? prev : !isNearBottom));
  };

  useEffect(() => {
    if (!highlightedMessageId) return;
    const target = scrollContainerRef.current?.querySelector(
      `[data-message-id="${highlightedMessageId}"]`
    );
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [highlightedMessageId]);

  useEffect(() => {
    stickToBottomRef.current = true;
    setShowJumpToBottom(false);
    if (!isCenteredHero) {
      requestAnimationFrame(() => {
        const el = scrollContainerRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }
  }, [activeSessionId, isCenteredHero]);

  useEffect(() => {
    if (!isCenteredHero && stickToBottomRef.current) {
      const el = scrollContainerRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      } else {
        scrollEndRef.current?.scrollIntoView({ behavior: 'auto' });
      }
    }
  }, [messages.length, streaming?.text, streaming?.steps.length, isCenteredHero]);

  const filteredMentionRoles = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return roles.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.slug.toLowerCase().includes(q) ||
        r.title.toLowerCase().includes(q)
    );
  }, [mentionQuery, roles]);

  const filteredSkills = useMemo<SlashMenuItem[]>(() => {
    if (skillQuery === null) return [];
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
  }, [skillQuery, skills]);

  const detectMentionTrigger = (text: string, cursorPos: number) => {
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
    if (!picked.length || isReadOnlyShift) return;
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

  const handleSend = async (mode: 'default' | 'steer' = 'default') => {
    if ((!input.trim() && attachments.length === 0) || uploadingFiles || isReadOnlyShift) {
      return;
    }
    if (draftTask && isSending) {
      return;
    }
    const content = input.trim() || '请查看附件';
    const currentAttachments = attachments;
    setInput('');
    setAttachments([]);
    setMentionQuery(null);
    setSkillQuery(null);
    stickToBottomRef.current = true;
    setShowJumpToBottom(false);

    if (!draftTask && activeSessionId && isSending) {
      const payload = {
        content,
        roleId: selectedRoleId,
        modelOverride: modelOverride || undefined,
        effortOverride: effortOverride || undefined,
        permissionPreset,
        attachments: currentAttachments.length ? currentAttachments : undefined,
      };
      if (mode === 'steer') {
        await steerChat(activeSessionId, payload);
      } else {
        await enqueueChat(activeSessionId, payload);
      }
      return;
    }

    if (!draftTask && activeSessionId && /^\/compact$/i.test(content)) {
      await compactSession(activeSessionId);
      return;
    }

    if (!draftTask && activeSessionId && /^\/loop(?:\s+|$)/i.test(content)) {
      const rest = content.replace(/^\/loop\s*/i, '').trim();
      if (/^(stop|cancel|停止)$/i.test(rest)) {
        const activeInSession = loops.filter(
          (l) => l.sessionId === activeSessionId && (l.status === 'active' || l.status === 'paused')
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
          projectId: session?.projectId || activeProjectId,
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

    if (draftTask) {
      await submitDraftTask({
        content,
        roleId: selectedRoleId,
        modelOverride: modelOverride || undefined,
        effortOverride: effortOverride || undefined,
        permissionPreset,
        attachments: currentAttachments.length ? currentAttachments : undefined,
      });
      return;
    }

    if (!activeSessionId) return;
    await sendChat(activeSessionId, {
      content,
      roleId: selectedRoleId,
      modelOverride: modelOverride || undefined,
      effortOverride: effortOverride || undefined,
      permissionPreset,
      attachments: currentAttachments.length ? currentAttachments : undefined,
    });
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
    const qCard =
      msg.metadata?.kind === 'ask_question'
        ? (msg.metadata.questionCard as QuestionPromptCard | undefined)
        : undefined;

    if (qCard) {
      const draftAnswers = questionDrafts[qCard.id] || {};
      const isAnswered = qCard.status === 'answered';
      return (
        <div key={msg.id} className="w-full">
          <div className="cw-glass rounded-2xl border border-sky-500/25 p-4 text-xs shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-semibold text-sky-400">
                <HelpCircle className="h-3.5 w-3.5" />
                渐进澄清提问
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] ${
                  isAnswered
                    ? 'bg-emerald-500/15 text-emerald-400'
                    : 'bg-sky-500/15 text-sky-400'
                }`}
              >
                {isAnswered ? '已回答' : '待你选择'}
              </span>
            </div>
            <div className="space-y-3">
              {qCard.questions.map((q) => {
                const chosen = isAnswered ? qCard.answers?.[q.id] : draftAnswers[q.id];
                return (
                  <div key={q.id} className="space-y-1.5">
                    <div className="font-medium text-[var(--cw-text)]">{q.question}</div>
                    <div className="flex flex-wrap gap-1.5">
                      {q.options.map((opt) => {
                        const selected = chosen === opt.label;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={isAnswered}
                            onClick={() =>
                              setQuestionDrafts((prev) => ({
                                ...prev,
                                [qCard.id]: { ...(prev[qCard.id] || {}), [q.id]: opt.label },
                              }))
                            }
                            className={`rounded-xl border px-2.5 py-1.5 text-left text-[11px] transition ${
                              selected
                                ? 'border-sky-400 bg-sky-500/15 text-sky-300'
                                : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]'
                            } disabled:cursor-default`}
                          >
                            {opt.recommended ? '(推荐) ' : ''}
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
            {!isAnswered && (
              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  disabled={qCard.questions.some((q) => !draftAnswers[q.id])}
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
                        modelOverride: modelOverride || undefined,
                        effortOverride: effortOverride || undefined,
                        permissionPreset,
                      });
                    } catch (err) {
                      showToast(err instanceof Error ? err.message : '提交澄清回答失败');
                    }
                  }}
                  className="rounded-xl bg-sky-600 px-3 py-1.5 text-[11px] font-medium text-white transition hover:bg-sky-500 disabled:opacity-40"
                >
                  确认并继续
                </button>
              </div>
            )}
          </div>
        </div>
      );
    }

    const isRotationAnchor =
      msg.metadata?.kind === 'pmo_rotation_anchor' ||
      msg.content.trim().startsWith('【PMO 换班锚点交接');
    const isCompactionAnchor = msg.metadata?.kind === 'compaction_anchor';

    if (isRotationAnchor || isCompactionAnchor) {
      const open = Boolean(expandedAnchors[msg.id]);
      const summarySource = msg.metadata?.summarySource as string | undefined;
      const trigger = msg.metadata?.trigger as string | undefined;
      const anchorTitle = isRotationAnchor
        ? 'PMO 换班交接备忘录'
        : trigger === 'auto'
          ? '上下文自动锚点压缩'
          : '上下文锚点压缩';
      const sourceLabel =
        summarySource === 'agent'
          ? 'Agent 摘要'
          : summarySource === 'fallback'
            ? '规则兜底'
            : null;
      return (
        <div key={msg.id} className="flex flex-col items-center py-0.5">
          <div className="flex w-full max-w-md items-center justify-center gap-3">
            <span className="h-px flex-1 bg-[var(--cw-border)]" />
            <button
              type="button"
              onClick={() => setExpandedAnchors((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              {isRotationAnchor ? (
                <RotateCw className="h-3 w-3 opacity-75" strokeWidth={1.75} />
              ) : (
                <Minimize2 className="h-3 w-3 opacity-75" strokeWidth={1.75} />
              )}
              <span>{anchorTitle}</span>
              {sourceLabel && (
                <span className="rounded-full bg-[var(--cw-card-soft)] px-1.5 py-0.2 text-[9.5px] text-[var(--cw-text-muted)]">
                  {sourceLabel}
                </span>
              )}
              {open ? (
                <ChevronDown className="h-3 w-3 opacity-70" />
              ) : (
                <ChevronRight className="h-3 w-3 opacity-70" />
              )}
            </button>
            <span className="h-px flex-1 bg-[var(--cw-border)]" />
          </div>
          {open && (
            <div className="mt-2 w-full max-w-2xl rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-4 py-3 text-xs text-[var(--cw-text-muted)]">
              <MarkdownContent content={msg.content} className="cw-markdown-muted text-xs" />
            </div>
          )}
        </div>
      );
    }

    if (
      msg.metadata?.kind === 'pmo_escalation' ||
      msg.metadata?.kind === 'pmo_side_brief' ||
      msg.metadata?.kind === 'subagent_visibility_receipt'
    ) {
      const kind = String(msg.metadata?.kind || '');
      const severity = String(msg.metadata?.severity || (kind === 'pmo_escalation' ? 'blocker' : 'info'));
      const goalId = typeof msg.metadata?.goalId === 'string' ? msg.metadata.goalId : '';
      const sourceSessionId =
        typeof msg.metadata?.sourceSessionId === 'string'
          ? msg.metadata.sourceSessionId
          : typeof msg.metadata?.childSessionId === 'string'
            ? msg.metadata.childSessionId
            : '';
      const isError = severity === 'error';
      const isEscalation = kind === 'pmo_escalation';
      const { cleanContent, tone } = parseSystemNotice(msg);
      const firstLine = cleanContent
        .split('\n')[0]
        .replace(/\*\*/g, '')
        .replace(/`/g, '')
        .trim();
      const isOpen = Boolean(expandedLegacyNotices[msg.id]);

      return (
        <div key={msg.id} className="flex flex-col items-start pl-1">
          <div className="flex w-full max-w-2xl items-center justify-between gap-2 rounded-xl border border-[var(--cw-border)]/80 bg-[var(--cw-card-soft)]/70 px-3 py-1.5 text-[11.5px] text-[var(--cw-text-muted)]">
            <button
              type="button"
              onClick={() =>
                setExpandedLegacyNotices((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
              }
              className="flex min-w-0 flex-1 items-center gap-2 text-left transition hover:text-[var(--cw-text)]"
            >
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  isError || tone === 'error'
                    ? 'bg-rose-500'
                    : isEscalation || tone === 'warning'
                      ? 'bg-amber-500'
                      : tone === 'success'
                        ? 'bg-emerald-500'
                        : 'bg-[var(--cw-text-faint)]'
                }`}
              />
              <span className="truncate">{firstLine || '专才汇报记录'}</span>
              <ChevronRight
                className={`h-3 w-3 shrink-0 opacity-65 transition-transform duration-150 ${
                  isOpen ? 'rotate-90' : ''
                }`}
              />
            </button>
            {(goalId || sourceSessionId) && (
              <button
                type="button"
                onClick={() => {
                  if (sourceSessionId) {
                    void selectSession(sourceSessionId);
                  } else if (goalId) {
                    void openTaskCabin(goalId);
                  }
                }}
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                {sourceSessionId ? '查看子会话' : '任务舱'}
              </button>
            )}
          </div>
          {isOpen && (
            <div className="mt-1.5 w-full max-w-2xl rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3.5 py-2.5 text-xs">
              <MarkdownContent content={cleanContent} className="text-[12px]" />
            </div>
          )}
        </div>
      );
    }

    if (msg.metadata?.kind === 'auto_resume_notice') {
      const { cleanContent } = parseSystemNotice(msg);
      return (
        <div key={msg.id} className="flex items-center justify-center gap-2.5 py-0.5 text-[11.5px] text-[var(--cw-text-faint)]">
          <span className="h-px w-8 shrink-0 bg-[var(--cw-border)]" />
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <RotateCw className="h-3 w-3 shrink-0 opacity-75" strokeWidth={1.75} />
            <MarkdownContent content={cleanContent} className="cw-markdown-muted !text-[11.5px] !leading-snug" />
          </span>
          <span className="h-px w-8 shrink-0 bg-[var(--cw-border)]" />
        </div>
      );
    }

    const { tone, cleanContent, headline, detail } = parseSystemNotice(msg);

    if (tone === 'error') {
      return (
        <div key={msg.id} className="flex justify-start pl-1">
          <div className="inline-flex max-w-2xl items-start gap-2.5 rounded-xl border border-rose-500/20 bg-rose-500/[0.045] px-3.5 py-2 text-[12px] leading-relaxed">
            <AlertCircle
              className="mt-[2.5px] h-3.5 w-3.5 shrink-0 text-rose-500/85"
              strokeWidth={1.75}
            />
            <div className="min-w-0">
              {headline && detail ? (
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="font-medium text-[var(--cw-text)]/90">{headline}</span>
                  <span className="break-all font-mono text-[11px] text-[var(--cw-text-muted)]">
                    {detail}
                  </span>
                </div>
              ) : (
                <MarkdownContent
                  content={cleanContent}
                  className="cw-markdown-muted !text-[12px] !leading-relaxed"
                />
              )}
            </div>
          </div>
        </div>
      );
    }

    const isCompactSingleLine =
      !cleanContent.includes('\n') && cleanContent.length <= 72 && !/[*`[\]#]/.test(cleanContent);

    if (tone === 'warning') {
      return (
        <div key={msg.id} className="flex justify-start pl-1">
          <div className="inline-flex max-w-2xl items-start gap-2.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)] px-3.5 py-2 text-[12px] leading-relaxed">
            <AlertCircle
              className="mt-[2.5px] h-3.5 w-3.5 shrink-0 text-amber-500/85"
              strokeWidth={1.75}
            />
            <div className="min-w-0">
              {headline && detail ? (
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="font-medium text-[var(--cw-text)]/90">{headline}</span>
                  <span className="text-[11.5px] text-[var(--cw-text-muted)]">{detail}</span>
                </div>
              ) : (
                <MarkdownContent
                  content={cleanContent}
                  className="cw-markdown-muted !text-[12px] !leading-relaxed"
                />
              )}
            </div>
          </div>
        </div>
      );
    }

    if (isCompactSingleLine) {
      return (
        <div
          key={msg.id}
          className="flex items-center justify-center gap-2.5 py-0.5 text-[11.5px] text-[var(--cw-text-faint)]"
        >
          <span className="h-px w-8 shrink-0 bg-[var(--cw-border)]" />
          <span className="inline-flex min-w-0 items-center gap-1.5">
            {tone === 'success' ? (
              <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500/80" strokeWidth={1.75} />
            ) : (
              <Info className="h-3 w-3 shrink-0 opacity-70" strokeWidth={1.75} />
            )}
            <span className="truncate">{cleanContent}</span>
          </span>
          <span className="h-px w-8 shrink-0 bg-[var(--cw-border)]" />
        </div>
      );
    }

    return (
      <div key={msg.id} className="flex justify-center">
        <div className="inline-flex max-w-2xl items-start gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-3.5 py-2 text-[11.5px] text-[var(--cw-text-muted)]">
          {tone === 'success' ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500/80" strokeWidth={1.75} />
          ) : (
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" strokeWidth={1.75} />
          )}
          <MarkdownContent
            content={cleanContent}
            className="cw-markdown-muted !text-[11.5px] !leading-relaxed"
          />
        </div>
      </div>
    );
  };

  const composerElement = (
    <div
      ref={composerRef}
      className={`relative mx-auto w-full max-w-3xl ${isCenteredHero ? 'cw-composer-halo' : ''}`}
    >
      {/* Live Multi-Step Task Checklist Card (auto-shown only when plan exists) */}
      {activePlanItems.length > 0 && (() => {
        const doneCount = activePlanItems.filter((i) => i.status === 'completed').length;
        return (
          <div className="cw-step-enter relative z-10 mb-2.5 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)]/85 px-4 py-3 backdrop-blur-xl">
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
                <span>任务清单</span>
                <span className="font-mono text-[11px] text-[var(--cw-text-faint)]">
                  {doneCount}/{activePlanItems.length}
                </span>
              </button>
              {activeSessionId && (
                <button
                  type="button"
                  onClick={() => clearSessionPlan(activeSessionId)}
                  title="隐藏任务清单"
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

      {/* Above-Composer Queued Messages Bar (Queue + 1-Click Steer) */}
      {!draftTask && activeSessionId && activeQueuedMessages.length > 0 && (
        <div className="cw-step-enter relative z-10 mb-2 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)]/88 px-3.5 py-2.5 backdrop-blur-xl">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-[var(--cw-text-muted)]">
            <span className="font-medium">
              {isSending
                ? `待发送队列（${activeQueuedMessages.length} 条 · 本轮结束后自动执行）`
                : `待发送队列（${activeQueuedMessages.length} 条 · 上轮已停，可手动立即发送或移除）`}
            </span>
          </div>
          <div className="space-y-1.5">
            {activeQueuedMessages.map((qItem, idx) => (
              <div
                key={qItem.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)] px-2.5 py-1.5 text-[12px]"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="shrink-0 rounded-full bg-[var(--cw-surface-strong)] px-1.5 py-0.2 font-mono text-[10px] text-[var(--cw-text-faint)]">
                    #{idx + 1}
                  </span>
                  <span className="truncate text-[var(--cw-text)]">{qItem.content}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void steerChat(activeSessionId, { queueId: qItem.id })}
                    title={isSending ? '中止当前轮并立即插队执行' : '立即发送该指令'}
                    className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-500 transition hover:bg-amber-500/25"
                  >
                    <Zap className="h-3 w-3" />
                    <span>{isSending ? '立即插队' : '立即发送'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeQueuedChat(activeSessionId, qItem.id)}
                    title="从队列移除"
                    className="rounded-full p-1 text-[var(--cw-text-faint)] transition hover:bg-rose-500/15 hover:text-rose-400"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Above-Composer Active /loop Scheduler Capsule */}
      {!draftTask &&
        activeSessionId &&
        (() => {
          const sessionLoops = loops.filter(
            (l) => l.sessionId === activeSessionId && (l.status === 'active' || l.status === 'paused')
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
                        ? 'animate-spin text-emerald-400'
                        : 'text-amber-400'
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

      {/* Above-Composer Pending Decision Popover or Quick Dock */}
      {activeDecisionModal ? (
        <div className="relative z-20 mb-2.5">
          <DecisionPopover />
        </div>
      ) : (() => {
        if (pendingDecisions.length === 0) return null;
        let lastVisibleMsg: ChatMessage | undefined;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (!isPendingQuestionCard(messages[i])) {
            lastVisibleMsg = messages[i];
            break;
          }
        }
        const alreadyInlineAtBottom =
          pendingDecisions.length === 1 &&
          !showJumpToBottom &&
          !streaming &&
          typeof lastVisibleMsg?.metadata?.decisionId === 'string' &&
          lastVisibleMsg.metadata.decisionId === pendingDecisions[0].id;
        if (alreadyInlineAtBottom) return null;

        return (
          <div className="relative z-10 mb-2.5 flex justify-center">
            <button
              type="button"
              onClick={() => setActiveDecisionModal(pendingDecisions[0])}
              className="cw-floating-pill group inline-flex max-w-full items-center gap-2.5 rounded-xl px-3.5 py-1.5 text-[12px] transition hover:bg-[var(--cw-surface-strong)]"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500 ring-[3px] ring-amber-500/20" />
              <span className="shrink-0 text-[11px] font-medium text-[var(--cw-text-faint)]">
                待拍板
              </span>
              <span className="h-3 w-px shrink-0 bg-[var(--cw-border-strong)]" />
              <span className="max-w-[280px] truncate font-medium text-[var(--cw-text)]">
                {pendingDecisions[0].title}
              </span>
              {pendingDecisions.length > 1 && (
                <span className="shrink-0 font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                  1/{pendingDecisions.length}
                </span>
              )}
              <span className="inline-flex shrink-0 items-center gap-0.5 pl-1 text-[11px] font-medium text-[var(--cw-text-muted)] transition group-hover:text-[var(--cw-text)]">
                <span>处理</span>
                <ChevronUp
                  className="h-3 w-3 transition-transform duration-150 group-hover:-translate-y-0.5"
                  strokeWidth={2}
                />
              </span>
            </button>
          </div>
        );
      })()}

      {/* Above-Composer Lightweight Worktree / Stale Pill (Zero Top Banners) */}
      {activeGoal && (activeTaskWorktree || hasStaleStages) && (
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
                  onClick={() => setRightPaneTab('review')}
                  className="rounded-full px-2 py-0.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  查看 Diff
                </button>
                <button
                  type="button"
                  disabled={mergingWt}
                  onClick={() => void handleMergeWorktree()}
                  className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2.5 py-0.5 font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                >
                  <GitMerge className="h-3 w-3" />
                  {mergingWt ? '合并中' : '合并'}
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
            )}
            {activeTaskWorktree && hasStaleStages && (
              <span className="h-3 w-px bg-[var(--cw-border-strong)]" />
            )}
            {hasStaleStages && (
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

      {/* @ Genie Autocomplete Popover */}
      {mentionQuery !== null && filteredMentionRoles.length > 0 && (
        <div className="cw-popover absolute bottom-full left-0 z-30 mb-2 w-full max-w-xl overflow-hidden rounded-2xl p-1.5">
          <div className="max-h-60 overflow-y-auto">
            {filteredMentionRoles.map((r, idx) => {
              const eng = engineMap.get(r.primaryEngineId);
              const vendor = resolveEngineVendor({
                id: eng?.id || r.primaryEngineId,
                type: eng?.type,
                name: eng?.name,
                baseUrl: eng?.envVars?.COVE_API_BASE_URL || eng?.binaryPath,
              });
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => insertMention(r)}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-xs transition ${
                    idx === mentionIndex
                      ? 'bg-[var(--cw-surface-hover)]'
                      : 'hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <MascotAvatar avatarKey={r.avatarKey} accentColor={r.accentColor} size={20} />
                    <span className="truncate font-medium text-[var(--cw-text)]">{r.name}</span>
                    {r.permission === 'read_only' && (
                      <span className="shrink-0 rounded-full bg-[var(--cw-surface-hover)] px-1.5 text-[10px] text-[var(--cw-text-faint)]">
                        只读
                      </span>
                    )}
                  </div>
                  <span className="inline-flex min-w-0 shrink-0 items-center gap-1.5 text-[11px] text-[var(--cw-text-faint)]">
                    <EngineBrandIcon vendor={vendor} size={12} />
                    <span className="font-mono text-[10.5px] text-[var(--cw-text-muted)]">
                      {r.primaryModel}
                    </span>
                    <span>·</span>
                    <span>{eng?.name || r.primaryEngineId}</span>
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

        {(attachments.length > 0 || uploadingFiles) && (
          <div className="mb-2.5 flex flex-wrap items-center gap-2">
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
              detectMentionTrigger(e.target.value, e.target.selectionStart ?? 0);
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files || []);
              if (files.length > 0) {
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
              if (mentionQuery !== null && filteredMentionRoles.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setMentionIndex((i) => (i + 1) % filteredMentionRoles.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setMentionIndex(
                    (i) => (i - 1 + filteredMentionRoles.length) % filteredMentionRoles.length
                  );
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  insertMention(filteredMentionRoles[mentionIndex]);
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
                  setSkillIndex(
                    (i) => (i - 1 + filteredSkills.length) % filteredSkills.length
                  );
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
              isReadOnlyShift
                ? '已归档只读班次，请切换到当班 PMO 继续…'
                : isSending && !draftTask
                  ? '运行中：输入新指令按 Enter 排队，或点闪电立即插队…'
                  : draftTask
                    ? '描述任务目标，@后端大师 / @点子王 协同…'
                    : '输入需求，@Genie 协同或 /skill 调用…'
            }
            className="max-h-40 min-h-[42px] w-full resize-none bg-transparent text-[13.5px] leading-relaxed outline-none placeholder:text-[var(--cw-text-faint)] disabled:opacity-50"
          />

        {/* Clean Micro-Toolbar */}
        <div className="mt-2 flex items-center justify-between gap-2 pt-0.5 text-[11px] text-[var(--cw-text-muted)]">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={isReadOnlyShift || uploadingFiles}
              onClick={() => fileInputRef.current?.click()}
              title="添加图片或文件（支持粘贴 / 拖拽）"
              className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-40"
            >
              <Plus className="h-4 w-4" />
            </button>

            <button
              type="button"
              disabled={isReadOnlyShift}
              onClick={() => {
                setInput((prev) => prev + (prev.endsWith(' ') || !prev ? '@' : ' @'));
                setMentionQuery('');
                setSkillQuery(null);
                textareaRef.current?.focus();
              }}
              title="召唤 @Genie 协同"
              className="inline-flex items-center gap-1 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:border-amber-400/40 hover:bg-amber-500/10 hover:text-amber-300 disabled:opacity-40"
            >
              <Sparkles className="h-3 w-3 text-amber-400" />
              <span>@Genie</span>
            </button>
            {isRoleLocked && activeRole ? (
              <span
                title={
                  isTaskOverviewLead
                    ? '当前为独立任务对话，角色与看板负责人同步；如需其他 Genie 请 @提及或派生 Subagent'
                    : '当前为专属 Genie / Subagent 子对话，角色已锁定'
                }
                className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cw-surface-hover)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)]"
              >
                <MascotAvatar
                  avatarKey={activeRole.avatarKey}
                  accentColor={activeRole.accentColor}
                  size={15}
                />
                <span>
                  {roleMap.get(selectedRoleId)?.name ||
                    session?.title.split(' · ')[0]?.trim() ||
                    activeRole.name}
                </span>
                {isTaskGenieSub && !roleMap.get(selectedRoleId) && (
                  <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[9.5px] font-medium text-amber-400">
                    临时专才
                  </span>
                )}
              </span>
            ) : (
              <GlassSelect
                size="sm"
                variant="ghost"
                placement="top"
                menuMinWidth={272}
                value={selectedRoleId}
                onChange={(val) => {
                  setSelectedRoleId(val);
                  setModelOverride('');
                  setEffortOverride('');
                }}
                options={roles.map((r) => {
                  const eng = engineMap.get(r.primaryEngineId);
                  const vendor = resolveEngineVendor({
                    id: eng?.id || r.primaryEngineId,
                    type: eng?.type,
                    name: eng?.name,
                    baseUrl: eng?.envVars?.COVE_API_BASE_URL || eng?.binaryPath,
                  });
                  const engineLabel = eng?.name || r.primaryEngineId;
                  return {
                    value: r.id,
                    label: r.name,
                    hint: r.title,
                    subLabel: (
                      <span
                        title={`${r.primaryModel} · ${engineLabel}${r.primaryEffort ? ` (${r.primaryEffort})` : ''}`}
                        className="inline-flex max-w-full items-center gap-1"
                      >
                        <EngineBrandIcon vendor={vendor} size={11} className="shrink-0" />
                        <span className="truncate font-mono text-[10px] text-[var(--cw-text-muted)]">
                          {r.primaryModel}
                        </span>
                        <span className="shrink-0 text-[var(--cw-text-faint)]">·</span>
                        <span className="truncate text-[10px] text-[var(--cw-text-faint)]">
                          {engineLabel}
                        </span>
                      </span>
                    ),
                    icon: (
                      <MascotAvatar avatarKey={r.avatarKey} accentColor={r.accentColor} size={16} />
                    ),
                    badge: r.permission === 'read_only' ? '只读' : undefined,
                  };
                })}
              />
            )}

            <GlassSelect
              size="sm"
              variant="ghost"
              placement="top"
              menuMinWidth={200}
              value={modelOverride || activeRole?.primaryModel || ''}
              onChange={(val) => setModelOverride(val)}
              options={(() => {
                const current = modelOverride || activeRole?.primaryModel || '';
                const base = activeEngine?.availableModels.length
                  ? activeEngine.availableModels
                  : [current || 'default'];
                const merged = current && !base.includes(current) ? [current, ...base] : base;
                const activeVendor = activeRole
                  ? resolveEngineVendor({
                      id: activeEngine?.id || activeRole.primaryEngineId,
                      type: activeEngine?.type,
                      name: activeEngine?.name,
                      baseUrl: activeEngine?.envVars?.COVE_API_BASE_URL || activeEngine?.binaryPath,
                    })
                  : 'cli';
                const engineGroup = activeEngine?.name || activeRole?.primaryEngineId;
                return merged.map((m) => ({
                  value: m,
                  label: m,
                  group: engineGroup,
                  icon: <EngineBrandIcon vendor={activeVendor} size={12} />,
                  badge: m === activeRole?.primaryModel ? '默认' : undefined,
                }));
              })()}
            />

            {streaming && (
              <span className="ml-1 tabular-nums text-[10.5px] text-blue-400">
                {streaming.tokensPerSec} tok/s
              </span>
            )}
          </div>

          <div className="relative flex items-center gap-1">
            <button
              type="button"
              onClick={() => void handleCaptureIdea()}
              title="记入灵感表"
              className="rounded-full p-1.5 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-amber-400"
            >
              <Lightbulb className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setComposerOptsOpen((v) => !v)}
              title="推理强度与权限"
              className={`rounded-full p-1.5 transition ${
                composerOptsOpen || effortOverride || permissionPreset !== 'auto'
                  ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                  : 'text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>

            {composerOptsOpen && (
              <div className="cw-popover absolute right-9 bottom-full z-30 mb-2 w-56 space-y-2.5 rounded-2xl p-3 text-xs">
                <div>
                  <div className="mb-1 text-[10.5px] text-[var(--cw-text-faint)]">推理强度</div>
                  <GlassSelect
                    size="sm"
                    placement="top"
                    value={effortOverride || activeRole?.primaryEffort || 'high'}
                    onChange={(val) => setEffortOverride(val)}
                    options={(() => {
                      const current = effortOverride || activeRole?.primaryEffort || 'high';
                      const base = activeEngine?.availableEfforts.length
                        ? activeEngine.availableEfforts
                        : ['low', 'medium', 'high', 'xhigh'];
                      const merged = current && !base.includes(current) ? [current, ...base] : base;
                      return merged.map((ef) => ({
                        value: ef,
                        label: ef,
                      }));
                    })()}
                  />
                </div>
                <div>
                  <div className="mb-1 text-[10.5px] text-[var(--cw-text-faint)]">执行权限</div>
                  <GlassSelect
                    size="sm"
                    placement="top"
                    value={permissionPreset}
                    onChange={(val) =>
                      setPermissionPreset(val as 'auto' | 'skip_confirm' | 'read_only')
                    }
                    options={[
                      { value: 'auto', label: '按工牌权限', dotColor: '#3b82f6' },
                      { value: 'skip_confirm', label: '跳过权限确认', dotColor: '#f59e0b' },
                      { value: 'read_only', label: '强制只读', dotColor: '#10b981' },
                    ]}
                  />
                </div>
              </div>
            )}

            {isSending ? (
              <div className="flex items-center gap-1">
                {!draftTask && (input.trim() || attachments.length > 0) && (
                  <>
                    <button
                      type="button"
                      disabled={uploadingFiles || isReadOnlyShift}
                      onClick={() => void handleSend('steer')}
                      className="flex h-7 items-center gap-1 rounded-full bg-amber-500/15 px-2.5 text-[11px] font-medium text-amber-500 transition hover:bg-amber-500/25 disabled:opacity-30"
                      title="中止当前轮并立即插队发送"
                    >
                      <Zap className="h-3 w-3" />
                      <span>插队</span>
                    </button>
                    <button
                      type="button"
                      disabled={uploadingFiles || isReadOnlyShift}
                      onClick={() => void handleSend('default')}
                      className="flex h-7 items-center gap-1 rounded-full bg-[var(--cw-text)] px-2.5 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-30"
                      title="加入待发送队列 (Enter)"
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                      <span>排队</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => activeSessionId && void cancelSession(activeSessionId)}
                  className="flex h-7 w-7 items-center justify-center rounded-full bg-rose-500 text-white transition hover:bg-rose-400"
                  title="停止"
                >
                  <Square className="h-3 w-3 fill-current" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={(!input.trim() && attachments.length === 0) || uploadingFiles || isReadOnlyShift}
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
    <div className="relative flex h-full min-w-0 flex-1 flex-col">
      {/* Main Content Area: Centered Hero OR Conversation Stream */}
      {isCenteredHero ? (
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 py-8 pb-12">
          <div className="my-auto flex w-full flex-col items-center">
          {/* Collapsible Handoff Anchor Chips on fresh rotated PMO */}
          {messages.length > 0 && (
            <div className="mb-6 w-full max-w-2xl space-y-2">
              {messages.map((msg) => renderSystemChip(msg))}
            </div>
          )}

          {/* Minimal Greeting */}
          <div className="mb-7 flex flex-col items-center text-center">
            <MascotAvatar
              avatarKey={activeRole?.avatarKey || 'pmo'}
              accentColor={activeRole?.accentColor}
              size={62}
              working={isSending}
              interactive
            />
            <h1 className="mt-3.5 text-[24px] font-semibold tracking-tight text-[var(--cw-text)]">
              {draftTask
                ? draftTask.targetProjectId === null
                  ? '开始一段独立对话'
                  : draftTask.track === 'side'
                    ? '开始一条支线快任务'
                    : '开始一项主线任务'
                : isScratchSession
                  ? session?.title || '独立对话'
                  : activeGoal
                    ? activeGoal.title
                    : '有什么我可以帮你的？'}
            </h1>
          </div>

          {/* Centered Sky-Blue Glow Composer */}
          {composerElement}

          {/* Centered Target & Mode Switcher */}
          {draftTask ? (
            <div className="relative z-10 mt-5 flex flex-wrap items-center justify-center gap-2.5 text-[12px]">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cw-card-soft)] px-2.5 py-1">
                <span className="text-[11px] text-[var(--cw-text-faint)]">归属</span>
                <GlassSelect
                  size="sm"
                  variant="ghost"
                  menuMinWidth={210}
                  value={draftTask.targetProjectId ?? '__scratch__'}
                  onChange={(val) =>
                    setDraftTaskTargetProject(val === '__scratch__' ? null : val)
                  }
                  options={[
                    ...projects.map((p) => ({
                      value: p.id,
                      label: p.name,
                      group: '工作区项目',
                      subLabel: p.repoPath,
                      icon: <FolderGit2 className="h-3.5 w-3.5 text-[var(--cw-accent)]" />,
                    })),
                    {
                      value: '__scratch__',
                      label: '独立对话（未归类）',
                      group: '不归属项目',
                      icon: <MessageSquare className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />,
                    },
                  ]}
                />
              </div>

              {draftTask.targetProjectId !== null && (
                <div className="inline-flex items-center gap-1 rounded-full bg-[var(--cw-card-soft)] p-1">
                  <button
                    type="button"
                    onClick={() => setDraftTaskTrack('main')}
                    className={`rounded-full px-3 py-1 transition ${
                      draftTask.track === 'main'
                        ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    主线任务
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraftTaskTrack('side')}
                    className={`rounded-full px-3 py-1 transition ${
                      draftTask.track === 'side'
                        ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    支线快任务
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="relative z-10 mt-5 inline-flex flex-wrap items-center justify-center gap-1 rounded-full bg-[var(--cw-card-soft)] p-1 text-[12px]">
              <button
                type="button"
                onClick={() => void openPmoConsole()}
                className={`rounded-full px-3.5 py-1.5 transition ${
                  !isScratchSession && !activeGoal
                    ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                对话 (PMO)
              </button>
              <button
                type="button"
                onClick={() => startDraftTask('main', null, activeProjectId)}
                className="rounded-full px-3.5 py-1.5 text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
              >
                主线任务
              </button>
              <button
                type="button"
                onClick={() => startDraftTask('side', null, activeProjectId)}
                className="rounded-full px-3.5 py-1.5 text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
              >
                支线任务
              </button>
              <button
                type="button"
                onClick={() => startDraftTask('main', null, null)}
                className={`rounded-full px-3.5 py-1.5 transition ${
                  isScratchSession
                    ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                独立对话
              </button>
            </div>
          )}
          </div>
        </div>
      ) : (
        <>
          {/* Message Stream */}
          <div className="relative flex min-h-0 flex-1 flex-col">
            <div
              ref={scrollContainerRef}
              onScroll={handleMessageScroll}
              className="flex-1 overflow-y-auto px-6 pt-4 pb-16"
            >
              <div className="mx-auto max-w-3xl space-y-5">
              {messages.map((msg) => {
                // Pending question cards are pinned to the bottom (see below) so they never get buried above later replies
                if (isPendingQuestionCard(msg)) return null;
                if (msg.senderType === 'user') {
                  const msgAttachments = Array.isArray(msg.metadata?.attachments)
                    ? (msg.metadata.attachments as ChatAttachment[])
                    : [];
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[82%] space-y-2 rounded-2xl bg-[var(--cw-user-bubble)] px-4 py-2.5 text-[13.5px] leading-relaxed">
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
                        {msg.content && <div>{msg.content}</div>}
                      </div>
                    </div>
                  );
                }

                if (msg.senderType === 'system') {
                  return renderSystemChip(msg);
                }

                const msgRole = msg.roleId ? roleMap.get(msg.roleId) : undefined;
                const trace = msg.collapsedTrace;
                const isTraceOpen = Boolean(expandedTraces[msg.id]);
                const degradedNotice = msg.metadata?.degradedNotice as string | undefined;
                const consumedReports = Array.isArray(msg.metadata?.consumedReports)
                  ? (msg.metadata.consumedReports as ConsumedReportRef[])
                  : [];
                const isConsumedOpen = Boolean(expandedConsumedReports[msg.id]);
                const isHighlighted = highlightedMessageId === msg.id;

                return (
                  <div
                    key={msg.id}
                    data-message-id={msg.id}
                    className={`space-y-2 transition-all duration-300 ${
                      isHighlighted
                        ? '-mx-2 rounded-2xl bg-blue-500/[0.06] p-2 ring-2 ring-blue-500/40'
                        : ''
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {msgRole && (
                        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                          <MascotAvatar
                            avatarKey={msgRole.avatarKey}
                            accentColor={msgRole.accentColor}
                            size={20}
                          />
                          <span>{msgRole.name}</span>
                        </span>
                      )}
                      {trace && trace.steps.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTraces((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                          }
                          className="group inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                        >
                          <Sparkles className="h-3 w-3 text-sky-400/75 transition-transform duration-200 group-hover:scale-110" />
                          <span>
                            已思考 {Math.max(1, Math.round(trace.durationMs / 1000))}s ·{' '}
                            {trace.steps.length} 步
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

                    {trace && trace.steps.length > 0 && (
                      <div className="cw-accordion" data-open={isTraceOpen ? 'true' : 'false'}>
                        <div>
                          <div className="relative ml-2.5 mt-1 mb-1 pl-4">
                            <div className="absolute top-1.5 bottom-1.5 left-0 w-[1.5px] rounded-full bg-[var(--cw-border-strong)]" />
                            <div className="space-y-2.5 py-1 text-[11.5px] text-[var(--cw-text-muted)]">
                              {trace.steps.map((step) => (
                                <div
                                  key={step.id}
                                  className="flex items-start justify-between gap-2"
                                >
                                  <div className="flex min-w-0 items-start gap-2">
                                    {step.kind === 'thinking' ? (
                                      <Sparkles className="mt-0.5 h-3 w-3 shrink-0 text-sky-400/80" />
                                    ) : step.kind === 'subagent' ? (
                                      <Users className="mt-0.5 h-3 w-3 shrink-0 text-sky-400" />
                                    ) : step.kind === 'tool' ? (
                                      <Terminal className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400/85" />
                                    ) : step.kind === 'warning' ? (
                                      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />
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
                                  {step.artifactId && (
                                    <button
                                      onClick={() => void openArtifact(step.artifactId!)}
                                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-500/12 px-2 py-0.5 text-[10.5px] text-blue-500 hover:bg-blue-500/20"
                                    >
                                      <FileText className="h-3 w-3" />
                                      原文
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}

                    {consumedReports.length > 0 && (
                      <div className="pl-1">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedConsumedReports((prev) => ({
                              ...prev,
                              [msg.id]: !prev[msg.id],
                            }))
                          }
                          className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-2.5 py-0.5 text-[11px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                        >
                          <Inbox className="h-3 w-3 shrink-0 text-emerald-500/80" />
                          <span className="truncate">
                            已吸收 {consumedReports.length} 条专才汇报：
                            {consumedReports
                              .slice(0, 3)
                              .map((r) => r.roleName)
                              .join('、')}
                            {consumedReports.length > 3 ? '…' : ''}
                          </span>
                          <ChevronRight
                            className={`h-3 w-3 shrink-0 transition-transform duration-150 ${
                              isConsumedOpen ? 'rotate-90' : ''
                            }`}
                          />
                        </button>
                        {isConsumedOpen && (
                          <div className="mt-1.5 max-w-2xl space-y-1.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/75 p-2.5 text-[11.5px]">
                            {consumedReports.map((rep) => (
                              <div
                                key={rep.id}
                                className="flex items-start justify-between gap-2 rounded-lg bg-[var(--cw-surface)]/80 px-2.5 py-1.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-medium text-[var(--cw-text)]">
                                      {rep.roleName}
                                    </span>
                                    <span className="rounded-full bg-[var(--cw-card-soft)] px-1.5 py-0.2 text-[9.5px] text-[var(--cw-text-faint)]">
                                      {rep.kind === 'blocker'
                                        ? '阻断'
                                        : rep.kind === 'error'
                                          ? '失败'
                                          : rep.kind === 'completion'
                                            ? '已完成'
                                            : '同步'}
                                    </span>
                                  </div>
                                  <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--cw-text-muted)]">
                                    {rep.summary}
                                  </div>
                                </div>
                                {(rep.sourceSessionId || rep.goalId) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (rep.sourceSessionId) {
                                        void selectSession(rep.sourceSessionId);
                                      } else if (rep.goalId) {
                                        void openTaskCabin(rep.goalId);
                                      }
                                    }}
                                    className="shrink-0 rounded-md border border-[var(--cw-border)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                                  >
                                    {rep.sourceSessionId ? '子会话' : '任务舱'}
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="pl-1">
                      <MarkdownContent content={msg.content} />
                    </div>
                    {typeof msg.metadata?.decisionId === 'string' && (() => {
                      const linkedDec = decisions.find((d) => d.id === msg.metadata?.decisionId);
                      if (!linkedDec) return null;
                      const isPending = linkedDec.status === 'pending';
                      return (
                        <button
                          type="button"
                          onClick={() =>
                            setActiveDecisionModal(
                              activeDecisionModal?.id === linkedDec.id ? null : linkedDec
                            )
                          }
                          className={`group mt-3 ml-1 flex w-full max-w-lg items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition ${
                            isPending
                              ? 'border-[var(--cw-border-strong)] bg-[var(--cw-surface)] shadow-xs hover:border-amber-500/35 hover:bg-[var(--cw-surface-hover)]'
                              : 'border-[var(--cw-border)] bg-[var(--cw-card-soft)] hover:bg-[var(--cw-surface-hover)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                isPending
                                  ? 'bg-amber-500 ring-[3px] ring-amber-500/18'
                                  : 'bg-[var(--cw-text-faint)]/45'
                              }`}
                            />
                            <span className="min-w-0">
                              <span className="block text-[10.5px] font-medium tracking-[0.01em] text-[var(--cw-text-faint)]">
                                {isPending ? '需要确认' : '决策记录'}
                              </span>
                              <span
                                className={`block truncate text-[12.5px] font-medium ${
                                  isPending ? 'text-[var(--cw-text)]' : 'text-[var(--cw-text-muted)]'
                                }`}
                              >
                                {linkedDec.title}
                              </span>
                            </span>
                          </span>
                          {isPending ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)] transition group-hover:bg-[var(--cw-surface-strong)]">
                              <span>去拍板</span>
                              <ChevronRight
                                className="h-3 w-3 text-[var(--cw-text-muted)] transition-transform duration-150 group-hover:translate-x-0.5"
                                strokeWidth={2}
                              />
                            </span>
                          ) : (
                            <span className="shrink-0 text-[11px] text-[var(--cw-text-faint)]">
                              {linkedDec.status === 'approved'
                                ? '已批准'
                                : linkedDec.status === 'revised'
                                  ? '已回复'
                                  : linkedDec.status === 'dismissed'
                                    ? '已忽略'
                                    : '已驳回'}
                            </span>
                          )}
                        </button>
                      );
                    })()}
                  </div>
                );
              })}

              {/* Live Streaming Draft (Antigravity-style Collapsed Shimmer + Subagent Activity Card) */}
              {streaming && (() => {
                const latestStep = streaming.steps[streaming.steps.length - 1];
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
                    return `${latestStep.label} · ${brief}${latestStep.detail.length > 32 ? '…' : ''} · ${liveElapsedSec}s`;
                  }
                  if (latestStep.kind === 'thinking' && latestStep.detail) {
                    const brief = latestStep.detail.replace(/\s+/g, ' ').trim().slice(0, 36);
                    return `${brief}${latestStep.detail.length > 36 ? '…' : ''} · ${liveElapsedSec}s`;
                  }
                  return `${latestStep.label} · ${liveElapsedSec}s`;
                })();

                return (
                  <div className="cw-step-enter space-y-2">
                    <div className="flex items-center gap-2 text-xs">
                      {(() => {
                        const sRole = roleMap.get(streaming.roleId);
                        return sRole ? (
                          <span className="inline-flex items-center gap-1.5 font-medium">
                            <MascotAvatar
                              avatarKey={sRole.avatarKey}
                              accentColor={sRole.accentColor}
                              size={24}
                              working
                            />
                            <span>{sRole.name}</span>
                          </span>
                        ) : null;
                      })()}
                      <button
                        type="button"
                        onClick={() => setStreamingStepsCollapsed((v) => !v)}
                        className="inline-flex max-w-lg items-center gap-1.5 rounded-full px-2 py-0.5 text-[12px] transition hover:bg-[var(--cw-surface-hover)]"
                      >
                        <span className="cw-shimmer-text truncate font-medium">
                          {activeActionLabel}
                        </span>
                        {streaming.steps.length > 0 && (
                          <>
                            <span className="shrink-0 font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                              · {streaming.steps.length} 步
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
                          <span className="inline-flex items-center gap-1.5 font-medium text-sky-400">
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
                                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                                ) : (
                                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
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
                                    ? 'bg-sky-500/15 text-sky-400'
                                    : sa.status === 'completed'
                                      ? 'bg-emerald-500/15 text-emerald-400'
                                      : 'bg-amber-500/15 text-amber-400'
                                }`}
                              >
                                {sa.status === 'running'
                                  ? '执行中…'
                                  : sa.status === 'completed'
                                    ? '已回报'
                                    : '失败'}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {streaming.steps.length > 0 && (
                      <div
                        className="cw-accordion"
                        data-open={!streamingStepsCollapsed ? 'true' : 'false'}
                      >
                        <div>
                          <div className="relative ml-2.5 pl-4">
                            <div className="cw-rail-glint absolute top-1.5 bottom-1.5 left-0 w-[1.5px] rounded-full bg-[var(--cw-border-strong)]" />
                            <div className="space-y-2.5 py-1 text-[11.5px] text-[var(--cw-text-muted)]">
                              {streaming.steps.map((step, idx) => {
                                const isLatest = idx === streaming.steps.length - 1;
                                const isActive = isLatest;
                                return (
                                  <div
                                    key={step.id}
                                    className="cw-step-enter flex items-start justify-between gap-2"
                                  >
                                    <div className="flex min-w-0 items-start gap-2">
                                      {isActive ? (
                                        <span className="cw-thinking-dot mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400" />
                                      ) : step.kind === 'thinking' ? (
                                        <Sparkles className="mt-0.5 h-3 w-3 shrink-0 text-sky-400/75" />
                                      ) : step.kind === 'subagent' ? (
                                        <Users className="mt-0.5 h-3 w-3 shrink-0 text-sky-400" />
                                      ) : step.kind === 'tool' ? (
                                        <Terminal className="mt-0.5 h-3 w-3 shrink-0 text-emerald-400/85" />
                                      ) : step.kind === 'warning' ? (
                                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-400" />
                                      ) : (
                                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400/60" />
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
                                    {step.artifactId && (
                                      <button
                                        onClick={() => void openArtifact(step.artifactId!)}
                                        className="inline-flex shrink-0 items-center gap-1 rounded-full bg-blue-500/12 px-2 py-0.5 text-[10.5px] text-blue-500 hover:bg-blue-500/20"
                                      >
                                        <FileText className="h-3 w-3" />
                                        原文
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
                  {activeRole && (
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <MascotAvatar
                        avatarKey={activeRole.avatarKey}
                        accentColor={activeRole.accentColor}
                        size={24}
                        working
                      />
                      <span>{activeRole.name}</span>
                    </span>
                  )}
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
            {showJumpToBottom && (
              <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center">
                <button
                  type="button"
                  onClick={() => scrollToBottom(true)}
                  className="cw-pill pointer-events-auto inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium text-[var(--cw-text)] shadow-lg transition hover:brightness-110"
                >
                  <ArrowDown className="h-3.5 w-3.5 text-sky-400" />
                  <span>{streaming ? '正在生成 · 回到底部' : '回到底部'}</span>
                </button>
              </div>
            )}
          </div>

          {/* Bottom Floating Composer */}
          <div className="shrink-0 px-6 pb-4">{composerElement}</div>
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

      {/* Artifact Modal */}
      {artifactModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm">
          <div className="cw-popover flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl">
            <div className="flex items-center justify-between px-5 py-3.5 text-xs">
              <span className="font-semibold">
                {artifactModal.toolName} ({artifactModal.id})
              </span>
              <button
                onClick={() => setArtifactModal(null)}
                className="rounded-full p-1 hover:bg-[var(--cw-surface-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto px-5 pb-5 font-mono text-[11px] leading-relaxed">
              {artifactModal.rawOutput}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
