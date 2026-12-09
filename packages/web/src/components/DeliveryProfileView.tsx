import React, { useEffect, useState } from 'react';
import {
  BellRing,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitPullRequest,
  Laptop,
  Loader2,
  Play,
  Send,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import type { DeliveryDiagnostics, DeliveryProfile, RemoteChannelId } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';

const STAGE_LABEL: Record<string, { label: string; cls: string }> = {
  db_guard: { label: '安全扫描', cls: 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]' },
  review_gate: { label: '自动审查中', cls: 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]' },
  pr_create: { label: '创建 PR', cls: 'bg-[var(--cw-card-soft)] text-[var(--cw-text)]' },
  merge: { label: '合入主分支', cls: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400' },
  deploy: { label: '编译检查中', cls: 'bg-[var(--cw-card-soft)] text-[var(--cw-text)]' },
  smoke_verify: { label: '状态校验', cls: 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]' },
  done: { label: '检查通过', cls: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400' },
  blocked: { label: '待你确认', cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400' },
  failed: { label: '未通过', cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-400' },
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
    summary: '每次改完代码先在对话里看效果，满意后点一下「合并」即落入本地主分支，不自动往远端推送',
    highlights: ['独立分支隔离改动', '点一下合并即完成迭代'],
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
    summary: '任务完成并通过自检后，自动推送新分支并创建 GitHub Pull Request，由你在网页确认合并',
    highlights: ['自动连接当前仓库', '自动代码审查把关'],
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
    summary: '常规低风险改动经审查通过后自动合入主分支并清理临时分支；仅遇到高危变更时停下问你',
    highlights: ['小改动自动合入主分支', '高危变更强制停下请示'],
    icon: <Zap className="h-4 w-4" />,
    patch: {
      autoCreatePr: true,
      autoMergeLowRisk: true,
      maxReviewRounds: 2,
    },
  },
];

const AppleSwitch: React.FC<{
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
    className={`relative inline-flex h-5.5 w-10 shrink-0 items-center rounded-full transition-colors disabled:opacity-45 ${
      checked ? 'bg-[var(--cw-text)]' : 'bg-zinc-400/35'
    }`}
  >
    <span
      className={`inline-block h-4 w-4 transform rounded-full bg-[var(--cw-bg)] shadow transition-transform ${
        checked ? 'translate-x-5' : 'translate-x-1'
      }`}
    />
  </button>
);

export const DeliveryProfileView: React.FC = () => {
  const {
    activeProjectId,
    deliveryRuns,
    channels,
    refreshBoard,
    bootstrap,
    showToast,
  } = useCoveStore();

  const [profile, setProfile] = useState<DeliveryProfile>({
    autoCreatePr: false,
    maxReviewRounds: 2,
    autoMergeLowRisk: false,
    autoCleanupWorktree: true,
    blockDestructiveDb: true,
  });
  const [diag, setDiag] = useState<DeliveryDiagnostics | null>(null);
  const [saving, setSaving] = useState(false);
  const [runningGate, setRunningGate] = useState(false);
  const [guardsOpen, setGuardsOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);

  const tgChannel = channels.find((c) => c.id === 'telegram');
  const fsChannel = channels.find((c) => c.id === 'feishu');

  const [tgEnabled, setTgEnabled] = useState(false);
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [fsEnabled, setFsEnabled] = useState(false);
  const [fsWebhook, setFsWebhook] = useState('');
  const [testingChannel, setTestingChannel] = useState<RemoteChannelId | null>(null);

  useEffect(() => {
    if (!activeProjectId) return;
    void api.getDeliveryProfile(activeProjectId).then((res) => {
      setProfile(res.profile);
      setDiag(res.diagnostics);
    });
  }, [activeProjectId]);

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
  const anyChannelEnabled = Boolean(tgEnabled || fsEnabled);

  const patchAndAutoSave = async (patch: Partial<DeliveryProfile>, toastText?: string) => {
    const nextProfile: DeliveryProfile = {
      ...profile,
      ...patch,
      githubRepo: '',
      previewUrl: '',
      healthcheckUrl: '',
    };
    setProfile(nextProfile);
    setSaving(true);
    try {
      await api.updateDeliveryProfile(activeProjectId, nextProfile);
      await refreshBoard();
      if (toastText) showToast(toastText);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存设置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleSelectMode = async (mode: (typeof DELIVERY_MODES)[number]) => {
    await patchAndAutoSave(mode.patch, `已切换为「${mode.title}」`);
  };

  const handleRunGate = async () => {
    setRunningGate(true);
    try {
      const run = await api.triggerDeliveryRun(activeProjectId, { dryRun: true });
      await refreshBoard();
      showToast(
        run.stage === 'blocked'
          ? '发现需确认项，已生成拍板提醒'
          : `安全自检通过：${STAGE_LABEL[run.stage]?.label || run.stage}`
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '执行自检失败');
    } finally {
      setRunningGate(false);
    }
  };

  const toggleChannelSwitch = async (id: RemoteChannelId, nextEnabled: boolean) => {
    if (id === 'telegram') {
      setTgEnabled(nextEnabled);
      if (!nextEnabled) {
        await api.updateChannel('telegram', {
          enabled: false,
          config: { botToken: tgToken.trim(), chatId: tgChatId.trim() },
        });
        await bootstrap();
        showToast('已关闭 Telegram 提醒');
      }
    } else {
      setFsEnabled(nextEnabled);
      if (!nextEnabled) {
        await api.updateChannel('feishu', {
          enabled: false,
          config: { webhookUrl: fsWebhook.trim() },
        });
        await bootstrap();
        showToast('已关闭飞书提醒');
      }
    }
  };

  const connectAndTestChannel = async (id: RemoteChannelId) => {
    setTestingChannel(id);
    try {
      if (id === 'telegram') {
        await api.updateChannel('telegram', {
          enabled: true,
          config: { botToken: tgToken.trim(), chatId: tgChatId.trim() },
        });
      } else {
        await api.updateChannel('feishu', {
          enabled: true,
          config: { webhookUrl: fsWebhook.trim() },
        });
      }
      await bootstrap();
      const res = await api.testChannel(id);
      showToast(res.message);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '连接测试失败');
    } finally {
      setTestingChannel(null);
    }
  };

  const enabledGuardCount =
    (profile.blockDestructiveDb ? 1 : 0) +
    (profile.autoCleanupWorktree ? 1 : 0) +
    (autoVerifyEnabled ? 1 : 0);

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cw-border)] bg-[var(--cw-bg)] px-8 py-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
            交付迭代方式
          </h1>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--cw-text-muted)]">
            点选一种最顺手的交付节奏即可自动生效，全程无需填写命令或网址
          </p>
        </div>

        <button
          type="button"
          disabled={runningGate}
          onClick={() => void handleRunGate()}
          className="inline-flex min-w-[104px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:cursor-wait disabled:text-[var(--cw-text-muted)]"
        >
          {runningGate ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--cw-text-muted)]" />
          ) : (
            <Play className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-muted)]" />
          )}
          <span>{runningGate ? '安全自检中' : '安全自检'}</span>
        </button>
      </header>

      <div className="flex-1 overflow-y-auto px-8 py-6">
        <div className="mx-auto max-w-4xl space-y-5 text-xs">
          {/* Clean Auto-Detected Status Bar (No Raw Repo/URL Prefills) */}
          {diag && (
            <div className="cw-glass flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
              <div className="flex flex-wrap items-center gap-4 text-[12px]">
                <span className="inline-flex items-center gap-1.5 text-[var(--cw-text)]">
                  <GitBranch className="h-3.5 w-3.5 text-emerald-500" />
                  <span>
                    {diag.isGitRepo
                      ? `当前主分支：${diag.currentBranch || 'main'}`
                      : '当前工作区未启用 Git 分支'}
                  </span>
                </span>

                <span className="inline-flex items-center gap-1.5 text-[var(--cw-text-muted)]">
                  <CheckCircle2
                    className={`h-3.5 w-3.5 ${
                      diag.ghCliAuthed ? 'text-emerald-500' : 'text-[var(--cw-text-faint)]'
                    }`}
                  />
                  <span>
                    {diag.ghCliAuthed
                      ? 'GitHub 账号已就绪（支持自动提 PR）'
                      : '本地 Git 模式（合并改动无需登录 GitHub）'}
                  </span>
                </span>
              </div>

              {saving && (
                <span className="text-[11px] text-[var(--cw-text-faint)]">已自动保存</span>
              )}
            </div>
          )}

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
                    onClick={() => void handleSelectMode(mode)}
                    className={`group flex h-full flex-col justify-between rounded-2xl border p-4 text-left transition ${
                      active
                        ? 'border-[var(--cw-text)] bg-[var(--cw-surface)] shadow-sm'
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
                        <p className="pt-1 text-[11px] text-amber-600 dark:text-amber-400">
                          首次自动提 PR 前需先在本机登录 GitHub 授权
                        </p>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Zero-Input 1-Click Safety & Post-Merge Switches */}
          <div className="cw-glass overflow-hidden rounded-2xl">
            <button
              type="button"
              onClick={() => setGuardsOpen((v) => !v)}
              className="flex w-full items-center justify-between px-5 py-3.5 text-left transition hover:bg-[var(--cw-surface-hover)]/45"
            >
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="h-4 w-4 text-[var(--cw-text-muted)]" />
                <div>
                  <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                    自动保护与合并清理
                  </span>
                  <span className="ml-2 text-xs text-[var(--cw-text-faint)]">
                    一键开关，无需填写任何命令或地址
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
                      检测到删除数据表或字段时自动暂停，必须由你点确认才放行
                    </p>
                  </div>
                  <AppleSwitch
                    checked={Boolean(profile.blockDestructiveDb)}
                    disabled={saving}
                    onChange={(next) =>
                      void patchAndAutoSave(
                        { blockDestructiveDb: next },
                        next ? '已开启高危改动拦截' : '已关闭高危改动拦截'
                      )
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-4 py-3.5">
                  <div>
                    <div className="text-[12.5px] font-medium text-[var(--cw-text)]">
                      合并后自动清理临时分支
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                      代码合并完成后自动回收临时工作目录，不留多余历史分支
                    </p>
                  </div>
                  <AppleSwitch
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
                    <div className="text-[12.5px] font-medium text-[var(--cw-text)]">
                      合并后自动编译验证
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                      自动识别当前项目类型并运行一次编译检查，无需手写构建脚本
                    </p>
                  </div>
                  <AppleSwitch
                    checked={autoVerifyEnabled}
                    disabled={saving}
                    onChange={(next) =>
                      void patchAndAutoSave(
                        { deployCommand: next ? '@auto' : '' },
                        next ? '已开启合并后自动编译验证' : '已关闭合并后自动编译验证'
                      )
                    }
                  />
                </div>
              </div>
            )}
          </div>

          {/* Optional Folded Section: Mobile Notifications (Clean Switches, Zero Inputs When Off) */}
          <div className="cw-glass overflow-hidden rounded-2xl">
            <button
              type="button"
              onClick={() => setNotifyOpen((v) => !v)}
              className="flex w-full items-center justify-between px-5 py-3.5 text-left transition hover:bg-[var(--cw-surface-hover)]/45"
            >
              <div className="flex items-center gap-2.5">
                <BellRing className="h-4 w-4 text-[var(--cw-text-muted)]" />
                <div>
                  <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                    手机通知提醒（可选）
                  </span>
                  <span className="ml-2 text-xs text-[var(--cw-text-faint)]">
                    需要你确认时发消息到飞书或 Telegram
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
                      <div className="text-[12.5px] font-medium text-[var(--cw-text)]">
                        飞书群消息提醒
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                        开启后粘贴飞书群机器人地址即可推送提醒卡片
                      </p>
                    </div>
                    <AppleSwitch
                      checked={fsEnabled}
                      onChange={(next) => void toggleChannelSwitch('feishu', next)}
                    />
                  </div>

                  {fsEnabled && (
                    <div className="mt-3 flex items-center gap-2">
                      <input
                        value={fsWebhook}
                        onChange={(e) => setFsWebhook(e.target.value)}
                        placeholder="粘贴飞书群机器人地址"
                        className="min-w-0 flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-[12px] outline-none focus:border-[var(--cw-border-strong)]"
                      />
                      <button
                        type="button"
                        disabled={testingChannel === 'feishu' || !fsWebhook.trim()}
                        onClick={() => void connectAndTestChannel('feishu')}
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
                      <div className="text-[12.5px] font-medium text-[var(--cw-text)]">
                        Telegram 消息提醒
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                        开启后填入机器人凭证与会话编号即可接收提醒
                      </p>
                    </div>
                    <AppleSwitch
                      checked={tgEnabled}
                      onChange={(next) => void toggleChannelSwitch('telegram', next)}
                    />
                  </div>

                  {tgEnabled && (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <input
                        value={tgToken}
                        onChange={(e) => setTgToken(e.target.value)}
                        placeholder="粘贴机器人凭证"
                        className="min-w-[180px] flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-[12px] outline-none focus:border-[var(--cw-border-strong)]"
                      />
                      <input
                        value={tgChatId}
                        onChange={(e) => setTgChatId(e.target.value)}
                        placeholder="粘贴会话编号"
                        className="w-40 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-[12px] outline-none focus:border-[var(--cw-border-strong)]"
                      />
                      <button
                        type="button"
                        disabled={
                          testingChannel === 'telegram' || !tgToken.trim() || !tgChatId.trim()
                        }
                        onClick={() => void connectAndTestChannel('telegram')}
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

          {/* Self-Check History (Only Shown When Records Exist) */}
          {deliveryRuns.length > 0 && (
            <div className="cw-glass space-y-2.5 rounded-2xl p-5">
              <div className="text-[13px] font-semibold text-[var(--cw-text)]">近期自检记录</div>
              <div className="space-y-2">
                {deliveryRuns.slice(0, 5).map((run) => {
                  const meta = STAGE_LABEL[run.stage] || {
                    label: run.stage,
                    cls: 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]',
                  };
                  return (
                    <div
                      key={run.id}
                      className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium ${meta.cls}`}
                        >
                          {meta.label}
                        </span>
                        <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                          {new Date(run.createdAt).toLocaleString()}
                        </span>
                      </div>
                      {run.smokeStatus && (
                        <p className="mt-1.5 text-[11px] text-[var(--cw-text-muted)]">
                          {run.smokeStatus}
                        </p>
                      )}
                      {run.reviewSummary && (
                        <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
                          {run.reviewSummary}
                        </p>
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
