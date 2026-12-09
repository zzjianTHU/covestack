import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpCircle,
  Check,
  Loader2,
  RefreshCw,
  WifiOff,
  X,
} from 'lucide-react';
import type { AppUpdateStep } from '@coveworker/shared';
import { useCoveStore } from '../store/useCoveStore';
import { CoveStackLogo } from './ui/CoveStackLogo';

const PIPELINE_STEPS: { key: AppUpdateStep; label: string }[] = [
  { key: 'fetching', label: '获取更新包' },
  { key: 'stashing', label: '保护本地未提交文件' },
  { key: 'pulling', label: '同步最新代码' },
  { key: 'installing', label: '同步依赖环境' },
  { key: 'building', label: '编译应用组件' },
  { key: 'unstashing', label: '恢复本地文件' },
  { key: 'restarting', label: '重启并完成升级' },
];

function formatRelativeTime(input: number | string | null | undefined): string {
  if (!input) return '尚未检查';
  const ts = typeof input === 'number' ? input : Date.parse(input);
  if (!Number.isFinite(ts)) return '刚刚';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

function humanizeUpdateError(raw: string | null | undefined): string {
  if (!raw) return '暂时无法连接更新服务，请稍后重试';
  if (/503|502|504|timed out|timeout|CONNECT tunnel|unable to access|Could not resolve|network/i.test(raw)) {
    return '连接 GitHub 超时或网络代理波动，稍后会自动重试，也可手动点击「检查更新」';
  }
  if (/Authentication failed|Permission denied|401|403/i.test(raw)) {
    return 'GitHub 访问凭证未授权或已过期，请先在本机完成 Git 登录授权';
  }
  if (/conflict|merge/i.test(raw)) {
    return '本地存在未合并的代码改动，请先保存或提交本地修改后再升级';
  }
  return '本次检查未完成，请稍后点击「检查更新」重试';
}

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

export const AutoUpdateControl: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const {
    appUpdate,
    daemonOnline,
    checkForUpdates,
    applyAppUpdate,
    updateAutoCheckConfig,
  } = useCoveStore();

  const [modalOpen, setModalOpen] = useState(false);
  const [autoStash, setAutoStash] = useState(true);

  const phase = appUpdate?.phase ?? 'idle';
  const isChecking = phase === 'checking';
  const isUpdating = phase === 'updating' || phase === 'restarting';
  const hasUpdate = Boolean(appUpdate?.hasUpdate);
  const isError = phase === 'error';
  const isSupported = appUpdate ? appUpdate.supported : true;
  const dirtyWorkingTree = Boolean(appUpdate?.dirtyWorkingTree);
  const aheadCount = appUpdate?.aheadCount ?? 0;

  const canOneClickApply =
    Boolean(appUpdate?.supported) &&
    hasUpdate &&
    !isUpdating &&
    aheadCount === 0 &&
    (!dirtyWorkingTree || autoStash);

  const handleQuickApply = (e: React.MouseEvent) => {
    e.stopPropagation();
    setModalOpen(true);
    if (!dirtyWorkingTree && aheadCount === 0 && !isUpdating) {
      void applyAppUpdate(true);
    }
  };

  const activeStepIndex = appUpdate?.step
    ? PIPELINE_STEPS.findIndex((s) => s.key === appUpdate.step)
    : -1;

  const versionText = `v${appUpdate?.currentVersion || '0.1.0'}`;

  return (
    <>
      {compact ? (
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          title={
            isUpdating
              ? appUpdate?.stepLabel || '正在更新版本…'
              : hasUpdate
                ? `发现新版本，点击升级 (${versionText})`
                : `软件更新 (${daemonOnline ? versionText : '离线'})`
          }
          className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition ${
            hasUpdate
              ? 'bg-emerald-500/12 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400'
              : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
          }`}
        >
          {isUpdating || isChecking ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : hasUpdate ? (
            <ArrowUpCircle className="h-4 w-4" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
        </button>
      ) : (
        <div className="mx-2.5 mb-1">
          {isUpdating ? (
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="flex w-full items-center justify-between rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-2 text-xs text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
            >
              <span className="flex min-w-0 items-center gap-2">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--cw-text-muted)]" />
                <span className="truncate font-medium">
                  {appUpdate?.stepLabel || '正在更新版本…'}
                </span>
              </span>
              <span className="ml-2 shrink-0 text-[10.5px] text-[var(--cw-text-muted)]">查看</span>
            </button>
          ) : hasUpdate ? (
            <div
              onClick={() => setModalOpen(true)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setModalOpen(true);
                }
              }}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-2 text-xs transition hover:bg-[var(--cw-surface-hover)]"
            >
              <span className="flex min-w-0 items-center gap-2 font-medium text-[var(--cw-text)]">
                <ArrowUpCircle className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span className="truncate">发现新版本</span>
              </span>
              <button
                type="button"
                onClick={handleQuickApply}
                className="shrink-0 rounded-lg bg-[var(--cw-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90"
              >
                更新
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              title="查看当前版本与自动更新设置"
              className="flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-xs text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <span className="flex items-center gap-2">
                <RefreshCw
                  className={`h-3.5 w-3.5 text-[var(--cw-text-muted)] ${isChecking ? 'animate-spin' : ''}`}
                />
                <span>{isChecking ? '检查更新中' : '软件更新'}</span>
              </span>
              <span className="text-[11px] text-[var(--cw-text-faint)]">
                {daemonOnline ? versionText : '离线'}
              </span>
            </button>
          )}
        </div>
      )}

      {modalOpen &&
        createPortal(
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setModalOpen(false);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
          >
            <div className="cw-popover cw-modal-pop flex w-full max-w-md flex-col overflow-hidden rounded-2xl">
              {/* Minimalist Apple Header */}
              <div className="flex items-center justify-between border-b border-[var(--cw-border)] px-5 py-3.5">
                <h3 className="text-[14px] font-semibold tracking-tight text-[var(--cw-text)]">
                  软件更新
                </h3>
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-full p-1 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Clean macOS System Settings Body */}
              <div className="space-y-3.5 px-5 py-4 text-xs">
                {/* Hero App Version Card */}
                <div className="flex items-center justify-between gap-3.5 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-4">
                  <div className="flex min-w-0 items-center gap-3.5">
                    <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] shadow-xs">
                      <CoveStackLogo size={26} className="text-[var(--cw-text)]" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[14px] font-semibold tracking-tight text-[var(--cw-text)]">
                          CoveStack
                        </span>
                        <span className="rounded-md bg-[var(--cw-surface)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--cw-text-muted)] ring-1 ring-[var(--cw-border)]">
                          {versionText}
                        </span>
                      </div>
                      <p className="mt-1 text-[12px] text-[var(--cw-text-muted)]">
                        {isUpdating
                          ? appUpdate?.stepLabel || '正在升级至最新版本…'
                          : isChecking
                            ? '正在连接服务器检查新版本…'
                            : hasUpdate
                              ? `发现新版本（共 ${appUpdate?.behindCount ?? 1} 项更新可安装）`
                              : !isSupported
                                ? '当前运行模式暂不支持在线更新'
                                : 'CoveStack 当前已是最新版本'}
                      </p>
                      {!isUpdating && !isChecking && appUpdate?.lastCheckedAt && (
                        <p className="mt-0.5 text-[11px] text-[var(--cw-text-faint)]">
                          上次检查：{formatRelativeTime(appUpdate.lastCheckedAt)}
                        </p>
                      )}
                    </div>
                  </div>

                  {!isUpdating && (
                    hasUpdate ? (
                      <button
                        type="button"
                        disabled={!canOneClickApply}
                        onClick={() => void applyAppUpdate(autoStash)}
                        className="shrink-0 rounded-xl bg-[var(--cw-text)] px-3.5 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        立即更新
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isChecking || !isSupported}
                        onClick={() => void checkForUpdates(false)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-2 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:cursor-wait disabled:text-[var(--cw-text-muted)]"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 text-[var(--cw-text-muted)] ${isChecking ? 'animate-spin' : ''}`}
                        />
                        <span>{isChecking ? '检查中' : '检查更新'}</span>
                      </button>
                    )
                  )}
                </div>

                {/* Updating Step Progress */}
                {isUpdating && (
                  <div className="space-y-2 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-4">
                    {PIPELINE_STEPS.filter((s) => {
                      if (s.key === 'stashing' || s.key === 'unstashing') {
                        return dirtyWorkingTree || appUpdate?.step === s.key;
                      }
                      if (s.key === 'installing') {
                        return appUpdate?.needsInstall || appUpdate?.step === 'installing';
                      }
                      return true;
                    }).map((s) => {
                      const idx = PIPELINE_STEPS.findIndex((x) => x.key === s.key);
                      const isDone = activeStepIndex > idx;
                      const isActive = activeStepIndex === idx;
                      return (
                        <div
                          key={s.key}
                          className={`flex items-center justify-between text-[12px] ${
                            isActive
                              ? 'font-medium text-[var(--cw-text)]'
                              : isDone
                                ? 'text-[var(--cw-text-muted)]'
                                : 'text-[var(--cw-text-faint)]'
                          }`}
                        >
                          <span>{s.label}</span>
                          {isDone ? (
                            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          ) : isActive ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--cw-text)]" />
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Incoming Update Highlights (Only When Update Exists) */}
                {hasUpdate && appUpdate && appUpdate.pendingCommits.length > 0 && (
                  <div className="rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3.5">
                    <div className="mb-2 text-[11.5px] font-semibold text-[var(--cw-text)]">
                      本次更新内容
                    </div>
                    <div className="max-h-36 space-y-1.5 overflow-y-auto">
                      {appUpdate.pendingCommits.map((c) => (
                        <div
                          key={c.sha}
                          className="flex items-baseline justify-between gap-2 text-[12px]"
                        >
                          <span className="min-w-0 flex-1 truncate text-[var(--cw-text)]">
                            {c.subject}
                          </span>
                          <span className="shrink-0 text-[10.5px] text-[var(--cw-text-faint)]">
                            {formatRelativeTime(c.date)}
                          </span>
                        </div>
                      ))}
                    </div>

                    {dirtyWorkingTree && (
                      <label className="mt-3 flex cursor-pointer items-center gap-2 border-t border-[var(--cw-border)] pt-2.5 text-[11.5px] text-[var(--cw-text-muted)]">
                        <input
                          type="checkbox"
                          checked={autoStash}
                          onChange={(e) => setAutoStash(e.target.checked)}
                          className="h-3.5 w-3.5 rounded accent-zinc-900 dark:accent-zinc-100"
                        />
                        <span>升级期间自动保留我本地尚未提交的修改</span>
                      </label>
                    )}
                  </div>
                )}

                {/* Calm High-Contrast Human Network Notice (Replaces Low-Contrast Raw Git Error) */}
                {isError && appUpdate?.lastError && (
                  <div className="flex items-start gap-2.5 rounded-2xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-3 text-[12px] leading-relaxed text-amber-900 dark:text-amber-200">
                    <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    <span>{humanizeUpdateError(appUpdate.lastError)}</span>
                  </div>
                )}

                {aheadCount > 0 && hasUpdate && (
                  <div className="rounded-2xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-3 text-[12px] leading-relaxed text-amber-900 dark:text-amber-200">
                    当前本地包含尚未同步的开发提交，为保护本地代码，请先合并或推送后再执行自动更新
                  </div>
                )}

                {/* Single Clean Apple Switch Row (No Geeky Interval Pills) */}
                <div className="flex items-center justify-between gap-4 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-4 py-3.5">
                  <div>
                    <div className="text-[12.5px] font-medium text-[var(--cw-text)]">
                      自动检查更新
                    </div>
                    <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
                      有新版本时自动在左下角提醒
                    </p>
                  </div>
                  <AppleSwitch
                    checked={Boolean(appUpdate?.autoCheckEnabled ?? true)}
                    disabled={!isSupported}
                    onChange={(next) =>
                      void updateAutoCheckConfig({
                        autoCheckEnabled: next,
                      })
                    }
                  />
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
