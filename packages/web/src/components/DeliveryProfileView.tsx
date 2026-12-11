import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BellRing,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Laptop,
  Loader2,
  Play,
  RefreshCw,
  Rocket,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  XCircle,
  Zap,
} from 'lucide-react';
import type { DeliveryDiagnostics, DeliveryProfile, RemoteChannelId } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';

const STAGE_LABEL: Record<string, { label: string; cls: string }> = {
  db_guard: { label: 'DB 安全扫描', cls: 'bg-blue-500/15 text-blue-500' },
  review_gate: { label: '红队审查中', cls: 'bg-indigo-500/15 text-indigo-500' },
  pr_create: { label: '创建 PR', cls: 'bg-cyan-500/15 text-cyan-500' },
  merge: { label: '合入主干', cls: 'bg-emerald-500/15 text-emerald-500' },
  deploy: { label: '受控验证中', cls: 'bg-violet-500/15 text-violet-500' },
  smoke_verify: { label: '冒烟核实', cls: 'bg-blue-500/15 text-blue-500' },
  done: { label: '门禁通过', cls: 'bg-emerald-500/15 text-emerald-500' },
  blocked: { label: '已拦截待拍板', cls: 'bg-amber-500/15 text-amber-500' },
  failed: { label: '执行失败', cls: 'bg-rose-500/15 text-rose-500' },
};

type DeliveryModeKey = 'local_manual' | 'auto_pr' | 'full_auto';

function resolveDeliveryMode(profile: DeliveryProfile): DeliveryModeKey {
  if (!profile.autoCreatePr) return 'local_manual';
  if (!profile.autoMergeLowRisk) return 'auto_pr';
  return 'full_auto';
}

const DELIVERY_MODES: Array<{
  id: DeliveryModeKey;
  title: string;
  tag: string;
  summary: string;
  highlights: string[];
  icon: React.ReactNode;
  patch: Partial<DeliveryProfile>;
}> = [
  {
    id: 'local_manual',
    title: '本地确认合并',
    tag: '最简单 · 日常推荐',
    summary:
      '每次改完代码先在对话里确认效果，满意后点击「合并」落入本地主分支，不自动向远端推送',
    highlights: ['独立分支隔离改动', '一键合并到本地主分支'],
    icon: <Laptop className="h-4 w-4" />,
    patch: {
      autoCreatePr: false,
      autoMergeLowRisk: false,
      maxReviewRounds: 1,
    },
  },
  {
    id: 'auto_pr',
    title: '自动提 GitHub PR',
    tag: '团队协作',
    summary:
      '任务完成并通过自检后，自动推送分支并创建 GitHub Pull Request，由团队在网页确认合并',
    highlights: ['自动关联当前仓库', '红队审查把关'],
    icon: <GitPullRequest className="h-4 w-4" />,
    patch: {
      autoCreatePr: true,
      autoMergeLowRisk: false,
      maxReviewRounds: 2,
    },
  },
  {
    id: 'full_auto',
    title: '全自动闭环迭代',
    tag: '无人值守',
    summary:
      '低风险改动经审查通过后自动合入主干并清理临时分支；遇到破坏性变更强制停下请你拍板',
    highlights: ['低风险自动闭环', '高危变更强制拦截'],
    icon: <Zap className="h-4 w-4" />,
    patch: {
      autoCreatePr: true,
      autoMergeLowRisk: true,
      maxReviewRounds: 2,
    },
  },
];

const ToggleSwitch: React.FC<{
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}> = ({ checked, disabled, onChange }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
      checked ? 'bg-[var(--cw-accent)]' : 'bg-zinc-500/40'
    }`}
  >
    <span
      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
        checked ? 'translate-x-4.5' : 'translate-x-1'
      }`}
    />
  </button>
);

export const DeliveryProfileView: React.FC = () => {
  const {
    activeProjectId,
    projects,
    goals,
    deliveryRuns,
    channels,
    refreshBoard,
    bootstrap,
    showToast,
  } = useCoveStore();

  const activeProject = projects.find((p) => p.id === activeProjectId);

  const [profile, setProfile] = useState<DeliveryProfile>({
    autoCreatePr: false,
    maxReviewRounds: 2,
    autoMergeLowRisk: false,
    autoCleanupWorktree: true,
    blockDestructiveDb: true,
  });
  const [diag, setDiag] = useState<DeliveryDiagnostics | null>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [runningMode, setRunningMode] = useState<'dry' | 'live' | null>(null);
  const [guardsOpen, setGuardsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const loadSeqRef = useRef(0);

  const tgChannel = channels.find((c) => c.id === 'telegram');
  const fsChannel = channels.find((c) => c.id === 'feishu');

  const [tgEnabled, setTgEnabled] = useState(false);
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [fsEnabled, setFsEnabled] = useState(false);
  const [fsWebhook, setFsWebhook] = useState('');
  const [testingChannel, setTestingChannel] = useState<RemoteChannelId | null>(null);

  const loadDeliveryProfile = useCallback(async () => {
    if (!activeProjectId) return;
    const seq = ++loadSeqRef.current;
    setLoadingDiag(true);
    setDiagError(null);
    try {
      const res = await api.getDeliveryProfile(activeProjectId);
      if (seq !== loadSeqRef.current) return;
      setProfile(res.profile);
      setDiag(res.diagnostics);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setDiagError(err instanceof Error ? err.message : '读取交付诊断信息失败');
    } finally {
      if (seq === loadSeqRef.current) {
        setLoadingDiag(false);
      }
    }
  }, [activeProjectId]);

  useEffect(() => {
    void loadDeliveryProfile();
  }, [loadDeliveryProfile, activeProject?.repoPath]);

  useEffect(() => {
    if (tgChannel) {
      setTgEnabled(tgChannel.enabled);
      setTgToken(tgChannel.config.botToken || '');
      setTgChatId(tgChannel.config.chatId || '');
    }
    if (fsChannel) {
      setFsEnabled(fsChannel.enabled);
      setFsWebhook(fsChannel.config.webhookUrl || '');
    }
  }, [tgChannel, fsChannel]);

  const currentMode = resolveDeliveryMode(profile);
  const autoVerifyEnabled = Boolean(profile.deployCommand?.trim());
  const isAutoDetectCmd = profile.deployCommand?.trim() === '@auto';
  const anyChannelEnabled = Boolean(tgEnabled || fsEnabled);
  const enabledGuardCount =
    (profile.blockDestructiveDb ? 1 : 0) +
    (profile.autoCleanupWorktree ? 1 : 0) +
    (autoVerifyEnabled ? 1 : 0);
  const hasAdvancedConfig = Boolean(
    profile.githubRepo?.trim() ||
      (profile.deployCommand?.trim() && profile.deployCommand.trim() !== '@auto') ||
      profile.previewUrl?.trim() ||
      profile.healthcheckUrl?.trim() ||
      diag?.githubRepoMismatch
  );

  // Merge patch while strictly preserving existing githubRepo / previewUrl / healthcheckUrl / deployCommand
  const patchAndAutoSave = async (patch: Partial<DeliveryProfile>, toastText?: string) => {
    if (!activeProjectId) return;
    const nextProfile: DeliveryProfile = {
      ...profile,
      ...patch,
    };
    setProfile(nextProfile);
    setSaving(true);
    try {
      const updated = await api.updateDeliveryProfile(activeProjectId, nextProfile);
      setProfile(updated.deliveryProfile);
      await refreshBoard();
      await loadDeliveryProfile();
      if (toastText) showToast(toastText);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存交付配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAdvanced = async (e: React.FormEvent) => {
    e.preventDefault();
    await patchAndAutoSave({}, '高级交付配置已保存');
  };

  const handleRunGate = async (dryRun: boolean) => {
    if (!activeProjectId) return;
    if (!dryRun) {
      const actions = [
        profile.autoCreatePr ? '推送分支并创建 PR' : null,
        profile.autoCreatePr && profile.autoMergeLowRisk ? '自动合并' : null,
        profile.deployCommand?.trim()
          ? profile.deployCommand.trim() === '@auto'
            ? '自动识别项目并执行编译验证'
            : '执行受控发布命令'
          : null,
        profile.healthcheckUrl?.trim() ? '冒烟健康检查' : null,
      ].filter(Boolean);
      const summary = actions.length > 0 ? actions.join(' → ') : '仅门禁审查';
      const confirmed = window.confirm(
        `确认执行正式交付？\n\n本次将在 DB 拦截与红队审查通过后依次执行：${summary}。`
      );
      if (!confirmed) return;
    }

    setRunningMode(dryRun ? 'dry' : 'live');
    try {
      const run = await api.triggerDeliveryRun(activeProjectId, { dryRun });
      await refreshBoard();
      if (run.stage === 'blocked') {
        showToast('交付门禁已拦截风险项并推送决策卡片');
      } else if (run.stage === 'failed') {
        showToast(run.smokeStatus || '交付门禁执行失败');
      } else {
        showToast(
          dryRun
            ? `安全自检通过：${STAGE_LABEL[run.stage]?.label || run.stage}`
            : `正式交付完成：${STAGE_LABEL[run.stage]?.label || run.stage}`
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '门禁执行失败');
    } finally {
      setRunningMode(null);
    }
  };

  const saveChannel = async (id: RemoteChannelId, explicitEnabled?: boolean) => {
    if (id === 'telegram') {
      await api.updateChannel('telegram', {
        enabled: explicitEnabled ?? tgEnabled,
        config: { botToken: tgToken.trim(), chatId: tgChatId.trim() },
      });
    } else {
      await api.updateChannel('feishu', {
        enabled: explicitEnabled ?? fsEnabled,
        config: { webhookUrl: fsWebhook.trim() },
      });
    }
    await bootstrap();
    showToast(`${id === 'telegram' ? 'Telegram' : '飞书'}通道配置已保存`);
  };

  const toggleChannelSwitch = async (id: RemoteChannelId, nextEnabled: boolean) => {
    if (id === 'telegram') {
      setTgEnabled(nextEnabled);
      if (!nextEnabled || (tgToken.trim() && tgChatId.trim())) {
        await saveChannel('telegram', nextEnabled);
      }
    } else {
      setFsEnabled(nextEnabled);
      if (!nextEnabled || fsWebhook.trim()) {
        await saveChannel('feishu', nextEnabled);
      }
    }
  };

  const testChannel = async (id: RemoteChannelId) => {
    setTestingChannel(id);
    try {
      await saveChannel(id, true);
      const res = await api.testChannel(id);
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '测试发送失败');
    } finally {
      setTestingChannel(null);
    }
  };

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cw-border)] bg-[var(--cw-bg)] px-7 py-4">
        <div className="min-w-0 flex-1">
          <h1 className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
            <Rocket className="h-4 w-4 text-[var(--cw-accent)]" />
            <span>交付迭代方式与门禁配置</span>
          </h1>
          <p className="mt-0.5 text-xs text-[var(--cw-text-muted)]">
            点选交付档位即可生效；高危 DB 拦截、Worktree 清理、自动编译验证 (@auto) 与仓库高级选项按需展开
          </p>
        </div>

        <button
          type="button"
          disabled={runningMode !== null}
          onClick={() => void handleRunGate(true)}
          className="inline-flex min-w-[104px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3.5 py-2 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:cursor-wait disabled:text-[var(--cw-text-muted)]"
        >
          {runningMode === 'dry' ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--cw-text-muted)]" />
          ) : (
            <Play className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-muted)]" />
          )}
          <span>{runningMode === 'dry' ? '安全自检中' : '安全自检'}</span>
        </button>
      </header>

      <div className="flex-1 overflow-y-auto px-7 py-5">
        <div className="mx-auto max-w-4xl space-y-5 text-xs">
          {/* Repo & gh Diagnostics Strip */}
          <div className="cw-glass space-y-2.5 rounded-2xl p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--cw-accent)]" />
                <span className="shrink-0 font-medium text-[var(--cw-text)]">
                  {diag?.projectName || activeProject?.name || '当前项目'}
                </span>
                <span
                  title={diag?.repoPath || activeProject?.repoPath || ''}
                  className="truncate font-mono text-[11px] text-[var(--cw-text-muted)]"
                >
                  {diag?.repoPath || activeProject?.repoPath || '未设置路径'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {saving && (
                  <span className="text-[11px] text-[var(--cw-text-faint)]">已自动保存</span>
                )}
                <button
                  type="button"
                  disabled={loadingDiag}
                  onClick={() => void loadDeliveryProfile()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingDiag ? 'animate-spin' : ''}`} />
                  刷新检测
                </button>
              </div>
            </div>

            {diagError && (
              <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-500">
                <span className="inline-flex items-center gap-1.5">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  {diagError}
                </span>
                <button
                  type="button"
                  onClick={() => void loadDeliveryProfile()}
                  className="shrink-0 underline"
                >
                  重试
                </button>
              </div>
            )}

            {diag && (
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[11.5px]">
                <span className="inline-flex items-center gap-1.5">
                  {!diag.repoExists ? (
                    <>
                      <AlertCircle className="h-3.5 w-3.5 text-rose-500" />
                      <span className="text-rose-500">仓库状态：目录不存在</span>
                    </>
                  ) : !diag.isGitRepo ? (
                    <>
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                      <span className="text-amber-500">仓库状态：尚未检测到 Git 仓库</span>
                    </>
                  ) : (
                    <>
                      <GitBranch className="h-3.5 w-3.5 text-emerald-500" />
                      <span>Git 已就绪 ({diag.currentBranch || 'HEAD'})</span>
                    </>
                  )}
                </span>

                {diag.isGitRepo && diag.detectedGithubRepo && (
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5 text-cyan-500" />
                    <span>
                      远端 {diag.remoteName || 'origin'}：
                      <code className="font-mono text-[var(--cw-text)]">
                        {diag.detectedGithubRepo}
                      </code>
                    </span>
                  </span>
                )}

                <span className="inline-flex items-center gap-1.5 text-[var(--cw-text-muted)]">
                  {diag.ghCliStatus === 'authed' ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                  ) : diag.ghCliStatus === 'not_installed' ? (
                    <XCircle className="h-3.5 w-3.5 text-rose-500" />
                  ) : diag.ghCliStatus === 'unauthenticated' ? (
                    <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                  ) : (
                    <AlertCircle className="h-3.5 w-3.5 text-rose-500" />
                  )}
                  <span>GitHub CLI：{diag.ghCliMessage}</span>
                </span>
              </div>
            )}
          </div>

          {/* 3 Idiot-Proof 1-Click Delivery Mode Cards */}
          <section className="space-y-2.5">
            <div className="px-1">
              <h2 className="text-[13px] font-semibold text-[var(--cw-text)]">
                任务改完后怎么交付
              </h2>
            </div>

            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
              {DELIVERY_MODES.map((mode) => {
                const active = currentMode === mode.id;
                const needsGhHint =
                  (mode.id === 'auto_pr' || mode.id === 'full_auto') &&
                  diag &&
                  !diag.ghCliAuthed;

                return (
                  <button
                    key={mode.id}
                    type="button"
                    disabled={saving}
                    onClick={() => void patchAndAutoSave(mode.patch, `已切换为「${mode.title}」`)}
                    className={`group flex h-full flex-col justify-between rounded-2xl border p-4 text-left transition ${
                      active
                        ? 'border-[var(--cw-accent)] bg-[var(--cw-surface)] shadow-sm'
                        : 'cw-glass border-[var(--cw-border)] hover:border-[var(--cw-border-strong)]'
                    }`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[var(--cw-text)]">
                          {mode.icon}
                        </div>

                        {active ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--cw-text)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-bg)]">
                            <Check className="h-3 w-3" />
                            <span>当前使用</span>
                          </span>
                        ) : (
                          <span className="rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--cw-text-muted)]">
                            {mode.tag}
                          </span>
                        )}
                      </div>

                      <div className="mt-3.5 text-[14px] font-semibold tracking-tight text-[var(--cw-text)]">
                        {mode.title}
                      </div>

                      <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--cw-text-muted)]">
                        {mode.summary}
                      </p>
                    </div>

                    <div className="mt-4 space-y-1.5 border-t border-[var(--cw-border)] pt-3">
                      <div className="flex flex-wrap gap-1.5">
                        {mode.highlights.map((h) => (
                          <span
                            key={h}
                            className="rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)]"
                          >
                            {h}
                          </span>
                        ))}
                      </div>

                      {active && needsGhHint && (
                        <p className="pt-1 text-[11px] text-amber-500">
                          首次自动提 PR 前需先在本机登录 GitHub 授权（gh auth login）
                        </p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Collapsible 1: Zero-Input 1-Click Safety & Post-Merge Switches */}
          <div className="cw-glass overflow-hidden rounded-2xl">
            <button
              type="button"
              onClick={() => setGuardsOpen((v) => !v)}
              className="flex w-full items-center justify-between px-5 py-3.5 text-left transition hover:bg-[var(--cw-surface-hover)]/45"
            >
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="h-4 w-4 text-emerald-500" />
                <div>
                  <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                    自动保护与合并清理
                  </span>
                  <span className="ml-2 text-xs text-[var(--cw-text-faint)]">
                    一键开关：DB 拦截 · 分支清理 · 自动编译验证
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--cw-text-muted)]">
                <span>已开启 {enabledGuardCount} 项</span>
                {guardsOpen ? (
                  <ChevronDown className="h-4 w-4" />
                ) : (
                  <ChevronRight className="h-4 w-4" />
                )}
              </div>
            </button>

            {guardsOpen && (
              <div className="divide-y divide-[var(--cw-border)] border-t border-[var(--cw-border)] px-5">
                <div className="flex items-center justify-between gap-4 py-3.5">
                  <div>
                    <div className="text-[12.5px] font-medium text-[var(--cw-text)]">
                      拦截删表等高危数据库改动
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                      检测到 DROP / 删列等破坏性 SQL 或迁移变更时自动暂停，必须由你拍板才放行
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={Boolean(profile.blockDestructiveDb)}
                    disabled={saving}
                    onChange={(next) =>
                      void patchAndAutoSave(
                        { blockDestructiveDb: next },
                        next ? '已开启高危 DB 改动拦截' : '已关闭高危 DB 改动拦截'
                      )
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-4 py-3.5">
                  <div>
                    <div className="text-[12.5px] font-medium text-[var(--cw-text)]">
                      合并后自动清理临时 Worktree 分支
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                      PR 合并或取消后自动归档 Diff 并回收临时工作目录
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={Boolean(profile.autoCleanupWorktree)}
                    disabled={saving}
                    onChange={(next) =>
                      void patchAndAutoSave(
                        { autoCleanupWorktree: next },
                        next ? '已开启临时分支自动清理' : '已关闭临时分支自动清理'
                      )
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-4 py-3.5">
                  <div>
                    <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--cw-text)]">
                      <span>合并后自动编译验证</span>
                      {autoVerifyEnabled && (
                        <span className="rounded bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-muted)]">
                          {isAutoDetectCmd ? '@auto 自动识别' : '自定义命令'}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                      自动识别 Node / Rust / Go / Python 项目类型并运行一次编译/测试检查，可在高级选项中覆盖命令
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={autoVerifyEnabled}
                    disabled={saving}
                    onChange={(next) =>
                      void patchAndAutoSave(
                        { deployCommand: next ? profile.deployCommand?.trim() || '@auto' : '' },
                        next ? '已开启合并后自动编译验证 (@auto)' : '已关闭合并后自动编译验证'
                      )
                    }
                  />
                </div>
              </div>
            )}
          </div>

          {/* Collapsible 2: Advanced Options (Preserves githubRepo, custom deployCommand, previewUrl, healthcheckUrl) */}
          <div className="cw-glass overflow-hidden rounded-2xl">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between px-5 py-3.5 text-left transition hover:bg-[var(--cw-surface-hover)]/45"
            >
              <div className="flex items-center gap-2.5">
                <SlidersHorizontal className="h-4 w-4 text-[var(--cw-text-muted)]" />
                <div>
                  <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                    高级选项
                  </span>
                  <span className="ml-2 text-xs text-[var(--cw-text-faint)]">
                    GitHub 仓库、审查轮次、自定义部署命令与健康检查 URL
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--cw-text-muted)]">
                {hasAdvancedConfig && (
                  <span className="rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10.5px]">
                    {diag?.githubRepoMismatch ? '仓库待确认' : '已自定义'}
                  </span>
                )}
                {advancedOpen ? (
                  <ChevronDown className="h-4 w-4" />
                ) : (
                  <ChevronRight className="h-4 w-4" />
                )}
              </div>
            </button>

            {advancedOpen && (
              <form
                onSubmit={handleSaveAdvanced}
                className="space-y-4 border-t border-[var(--cw-border)] px-5 py-4"
              >
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="text-[var(--cw-text-muted)]">
                        GitHub 仓库 (owner/repo)
                      </label>
                      {!profile.githubRepo?.trim() && diag?.detectedGithubRepo && (
                        <button
                          type="button"
                          onClick={() =>
                            setProfile({ ...profile, githubRepo: diag.detectedGithubRepo || '' })
                          }
                          className="text-[11px] text-[var(--cw-accent)] hover:underline"
                        >
                          填入 {diag.detectedGithubRepo}
                        </button>
                      )}
                    </div>
                    <input
                      value={profile.githubRepo || ''}
                      onChange={(e) => setProfile({ ...profile, githubRepo: e.target.value })}
                      placeholder={diag?.detectedGithubRepo || 'owner/repo'}
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                    />
                    {diag?.githubRepoMismatch && diag.detectedGithubRepo && (
                      <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-500">
                        <span>
                          与远端 <code className="font-mono">{diag.detectedGithubRepo}</code> 不一致
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setProfile({ ...profile, githubRepo: diag.detectedGithubRepo || '' })
                          }
                          className="shrink-0 font-medium underline"
                        >
                          同步
                        </button>
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="mb-1 block text-[var(--cw-text-muted)]">
                      审查官最大阻断轮次 (1–5)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={5}
                      value={profile.maxReviewRounds}
                      onChange={(e) =>
                        setProfile({ ...profile, maxReviewRounds: Number(e.target.value) || 2 })
                      }
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label className="text-[var(--cw-text-muted)]">
                      合并后验证 / 受控发布命令（填 <code className="font-mono">@auto</code> 自动探测）
                    </label>
                    {profile.deployCommand?.trim() !== '@auto' && (
                      <button
                        type="button"
                        onClick={() => setProfile({ ...profile, deployCommand: '@auto' })}
                        className="text-[11px] text-[var(--cw-accent)] hover:underline"
                      >
                        设为 @auto
                      </button>
                    )}
                  </div>
                  <input
                    value={profile.deployCommand || ''}
                    onChange={(e) => setProfile({ ...profile, deployCommand: e.target.value })}
                    placeholder="@auto 或 npm run build && pm2 reload app"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[var(--cw-text-muted)]">
                      业务前端默认预览 URL
                    </label>
                    <input
                      value={profile.previewUrl || ''}
                      onChange={(e) => setProfile({ ...profile, previewUrl: e.target.value })}
                      placeholder="http://localhost:5173"
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[var(--cw-text-muted)]">
                      上线后冒烟健康检查 URL
                    </label>
                    <input
                      value={profile.healthcheckUrl || ''}
                      onChange={(e) => setProfile({ ...profile, healthcheckUrl: e.target.value })}
                      placeholder="http://localhost:3000/health"
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--cw-border)] pt-3">
                  <button
                    type="button"
                    disabled={runningMode !== null}
                    onClick={() => void handleRunGate(false)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3.5 py-2 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-50"
                  >
                    <Rocket
                      className={`h-3.5 w-3.5 ${runningMode === 'live' ? 'animate-pulse' : ''}`}
                    />
                    {runningMode === 'live' ? '正式交付中...' : '执行正式交付'}
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                  >
                    <Save className="h-3.5 w-3.5" />
                    {saving ? '保存中...' : '保存高级配置'}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Collapsible 3: Optional Mobile Notifications (Telegram / Feishu) */}
          <div className="cw-glass overflow-hidden rounded-2xl">
            <button
              type="button"
              onClick={() => setNotifyOpen((v) => !v)}
              className="flex w-full items-center justify-between px-5 py-3.5 text-left transition hover:bg-[var(--cw-surface-hover)]/45"
            >
              <div className="flex items-center gap-2.5">
                <BellRing className="h-4 w-4 text-amber-500" />
                <div>
                  <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                    手机双向拍板提醒（可选）
                  </span>
                  <span className="ml-2 text-xs text-[var(--cw-text-faint)]">
                    触发 DB 拦截 / 需求定版时推卡片到 Telegram 或飞书
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-[11px] text-[var(--cw-text-muted)]">
                <span>{anyChannelEnabled ? '已开启' : '未开启'}</span>
                {notifyOpen ? (
                  <ChevronDown className="h-4 w-4" />
                ) : (
                  <ChevronRight className="h-4 w-4" />
                )}
              </div>
            </button>

            {notifyOpen && (
              <div className="divide-y divide-[var(--cw-border)] border-t border-[var(--cw-border)] px-5">
                {/* Feishu */}
                <div className="py-3.5">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--cw-text)]">
                        <span>飞书自定义机器人卡片</span>
                        {fsChannel && (
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] ${
                              fsChannel.status === 'connected'
                                ? 'bg-emerald-500/15 text-emerald-500'
                                : fsChannel.status === 'error'
                                  ? 'bg-rose-500/15 text-rose-500'
                                  : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]'
                            }`}
                          >
                            {fsChannel.statusMessage || '未启用'}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                        卡片交互回调端点：<code className="font-mono">POST /api/channels/feishu/callback</code>
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={fsEnabled}
                      onChange={(next) => void toggleChannelSwitch('feishu', next)}
                    />
                  </div>

                  {fsEnabled && (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <input
                        value={fsWebhook}
                        onChange={(e) => setFsWebhook(e.target.value)}
                        placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
                        className="min-w-[220px] flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono text-[11.5px] outline-none focus:border-[var(--cw-border-strong)]"
                      />
                      <button
                        type="button"
                        onClick={() => void saveChannel('feishu', true)}
                        className="rounded-xl border border-[var(--cw-border)] px-3 py-2 hover:bg-[var(--cw-surface-hover)]"
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        disabled={testingChannel === 'feishu' || !fsWebhook.trim()}
                        onClick={() => void testChannel('feishu')}
                        className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--cw-text)] px-3.5 py-2 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-45"
                      >
                        <Send className="h-3 w-3" />
                        <span>连接并测试</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* Telegram */}
                <div className="py-3.5">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--cw-text)]">
                        <span>Telegram Bot 长连接</span>
                        {tgChannel && (
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] ${
                              tgChannel.status === 'connected'
                                ? 'bg-emerald-500/15 text-emerald-500'
                                : tgChannel.status === 'error'
                                  ? 'bg-rose-500/15 text-rose-500'
                                  : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]'
                            }`}
                          >
                            {tgChannel.statusMessage || '未启用'}
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                        支持直接回复消息或发送 /idea 记录灵感（无需公网 IP）
                      </p>
                    </div>
                    <ToggleSwitch
                      checked={tgEnabled}
                      onChange={(next) => void toggleChannelSwitch('telegram', next)}
                    />
                  </div>

                  {tgEnabled && (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <input
                        value={tgToken}
                        onChange={(e) => setTgToken(e.target.value)}
                        placeholder="Bot Token (来自 @BotFather)"
                        className="min-w-[180px] flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono text-[11.5px] outline-none focus:border-[var(--cw-border-strong)]"
                      />
                      <input
                        value={tgChatId}
                        onChange={(e) => setTgChatId(e.target.value)}
                        placeholder="Chat ID"
                        className="w-36 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono text-[11.5px] outline-none focus:border-[var(--cw-border-strong)]"
                      />
                      <button
                        type="button"
                        onClick={() => void saveChannel('telegram', true)}
                        className="rounded-xl border border-[var(--cw-border)] px-3 py-2 hover:bg-[var(--cw-surface-hover)]"
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        disabled={
                          testingChannel === 'telegram' || !tgToken.trim() || !tgChatId.trim()
                        }
                        onClick={() => void testChannel('telegram')}
                        className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--cw-text)] px-3.5 py-2 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-45"
                      >
                        <Send className="h-3 w-3" />
                        <span>连接并测试</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Recent Delivery Runs History */}
          {deliveryRuns.length > 0 && (
            <div className="cw-glass space-y-3 rounded-2xl p-5">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <ShieldAlert className="h-4 w-4 text-[var(--cw-accent)]" />
                近期交付门禁记录
              </div>
              <div className="space-y-2.5">
                {deliveryRuns.slice(0, 8).map((run) => {
                  const meta = STAGE_LABEL[run.stage] || {
                    label: run.stage,
                    cls: 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]',
                  };
                  const goalTitle = run.goalId
                    ? goals.find((g) => g.id === run.goalId)?.title || run.goalId
                    : null;
                  const smokeCls =
                    run.stage === 'failed'
                      ? 'text-rose-500'
                      : run.stage === 'blocked'
                        ? 'text-amber-500'
                        : 'text-[var(--cw-text-muted)]';
                  return (
                    <div
                      key={run.id}
                      className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${meta.cls}`}
                          >
                            {meta.label}
                          </span>
                          <span className="font-mono text-[11px] text-[var(--cw-text-muted)]">
                            审查轮次 {run.reviewRound}/{run.maxReviewRounds}
                          </span>
                          {goalTitle && (
                            <span className="max-w-[220px] truncate rounded-full border border-[var(--cw-border)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)]">
                              目标：{goalTitle}
                            </span>
                          )}
                          {run.prUrl && (
                            <a
                              href={run.prUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded-full bg-cyan-500/15 px-2 py-0.5 text-[10.5px] text-cyan-500 hover:bg-cyan-500/25"
                            >
                              <span>PR 链接</span>
                              <ExternalLink className="h-2.5 w-2.5" />
                            </a>
                          )}
                        </div>
                        <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                          {new Date(run.createdAt).toLocaleString()}
                        </span>
                      </div>
                      {run.findings.length > 0 && (
                        <div className="mt-2 space-y-1 text-rose-500">
                          {run.findings.map((f, i) => (
                            <div key={i} className="font-mono text-[11px]">
                              · {f.rule}: {f.snippet}
                            </div>
                          ))}
                        </div>
                      )}
                      {run.smokeStatus && (
                        <p className={`mt-1.5 text-[11px] ${smokeCls}`}>{run.smokeStatus}</p>
                      )}
                      {run.reviewSummary && (
                        <div className="mt-1.5 max-h-36 overflow-y-auto whitespace-pre-wrap rounded-lg bg-[var(--cw-surface)]/50 p-2 text-[11px] text-[var(--cw-text-muted)]">
                          {run.reviewSummary}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
