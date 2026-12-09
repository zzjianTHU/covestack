import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, KeyRound, Laptop, ShieldCheck, X } from 'lucide-react';
import { accessToken } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { CoveStackLogo } from './ui/CoveStackLogo';

export const AuthGateModal: React.FC = () => {
  const {
    actor,
    authRequired,
    authModalOpen,
    setAuthModalOpen,
    applyAccessToken,
    showToast,
  } = useCoveStore();

  const [tokenInput, setTokenInput] = useState('');
  const [persistAcrossTabs, setPersistAcrossTabs] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const visible = authRequired || authModalOpen;
  if (!visible) return null;

  const hasStoredToken = Boolean(accessToken());
  const isLoopbackHost =
    typeof window !== 'undefined' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const ok = await applyAccessToken(trimmed, persistAcrossTabs);
      if (ok) {
        setTokenInput('');
        showToast('已切换访问身份');
      } else {
        setErrorMsg('访问凭证无效或已被撤销，请核对后重试');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '验证凭证失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRestoreLocalOwner = async () => {
    if (submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const ok = await applyAccessToken(null);
      if (ok) {
        setTokenInput('');
        showToast('已恢复本机管理员身份');
      } else {
        setErrorMsg('当前服务启用了强制凭证校验，请输入 owner.key');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      onClick={(e) => {
        if (!authRequired && e.target === e.currentTarget) {
          setAuthModalOpen(false);
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-md"
    >
      <div className="cw-popover cw-modal-pop relative w-full max-w-md overflow-hidden rounded-[26px] p-6">
        {!authRequired && (
          <button
            type="button"
            onClick={() => setAuthModalOpen(false)}
            aria-label="关闭身份切换窗口"
            className="absolute top-4 right-4 rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        )}

        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--cw-card-soft)] ring-1 ring-[var(--cw-border)]">
            <CoveStackLogo size={32} className="text-[var(--cw-text)]" />
          </div>
          <h2 className="text-[17px] font-semibold tracking-tight text-[var(--cw-text)]">
            {authRequired ? '输入访问凭证进入工作台' : '切换协作身份视角'}
          </h2>
          <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-[var(--cw-text-muted)]">
            {authRequired
              ? '粘贴管理员签发的成员访问凭证，或使用本机 owner.key 登录'
              : actor
                ? `当前身份：${actor.name}（${actor.kind === 'owner' ? '管理员' : '协作成员'}）`
                : '使用成员凭证可在当前标签页体验受控协作视角'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-3.5 text-xs">
          <div>
            <label className="mb-1.5 block font-medium text-[var(--cw-text-muted)]">
              访问凭证
            </label>
            <div className="relative flex items-center">
              <KeyRound className="pointer-events-none absolute left-3.5 h-3.5 w-3.5 text-[var(--cw-text-faint)]" />
              <input
                type="password"
                autoFocus
                value={tokenInput}
                onChange={(e) => {
                  setTokenInput(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                placeholder="粘贴成员访问凭证或 owner.key…"
                className="w-full rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/65 py-2.5 pr-3.5 pl-9 font-mono text-xs text-[var(--cw-text)] outline-none transition focus:border-[var(--cw-accent)]"
              />
            </div>
          </div>

          <label className="flex cursor-pointer items-center justify-between rounded-2xl bg-[var(--cw-card-soft)] px-3.5 py-2.5">
            <span className="text-[11.5px] text-[var(--cw-text-muted)]">
              跨浏览器标签页记住此凭证
            </span>
            <input
              type="checkbox"
              checked={persistAcrossTabs}
              onChange={(e) => setPersistAcrossTabs(e.target.checked)}
              className="h-3.5 w-3.5 accent-blue-600"
            />
          </label>

          {errorMsg && (
            <div className="rounded-2xl bg-rose-500/12 px-3.5 py-2.5 text-[11.5px] text-rose-400">
              {errorMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={!tokenInput.trim() || submitting}
            className="flex w-full items-center justify-center gap-1.5 rounded-full bg-blue-600 py-2.5 text-xs font-medium text-white shadow-sm transition hover:bg-blue-500 disabled:opacity-40"
          >
            <ShieldCheck className="h-3.5 w-3.5" />
            <span>{submitting ? '正在验证…' : '验证并进入工作台'}</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </form>

        {(hasStoredToken || (!authRequired && actor?.kind === 'member')) && isLoopbackHost && (
          <div className="mt-3.5 border-t border-[var(--cw-border)] pt-3.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleRestoreLocalOwner()}
              className="flex w-full items-center justify-center gap-1.5 rounded-full bg-[var(--cw-card-soft)] py-2 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-40"
            >
              <Laptop className="h-3.5 w-3.5 text-blue-400" />
              <span>恢复本机管理员直连</span>
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};
