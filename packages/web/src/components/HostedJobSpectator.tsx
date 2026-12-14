import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Eye, Lock, Radio, ShieldCheck, Square, Terminal, X } from 'lucide-react';
import { useCoveStore } from '../store/useCoveStore';

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  stopped: '已终止',
};

const STATUS_STYLE: Record<string, string> = {
  running: 'bg-emerald-500/15 text-emerald-500',
  completed: 'bg-sky-500/15 text-sky-400',
  failed: 'bg-rose-500/15 text-rose-500',
  stopped: 'bg-amber-500/15 text-amber-500',
};

export const HostedJobSpectator: React.FC = () => {
  const {
    hostedJobs,
    hostedJobLogs,
    spectatingRunId,
    setSpectatingRunId,
    stopHostedJob,
  } = useCoveStore();

  const logEndRef = useRef<HTMLDivElement | null>(null);

  const runningJobs = hostedJobs.filter((j) => j.status === 'running');
  const activeJob =
    hostedJobs.find((j) => j.runId === spectatingRunId) ||
    (spectatingRunId ? runningJobs[0] : undefined);
  const leadRunning = runningJobs[0];

  const activeLog = activeJob ? hostedJobLogs[activeJob.runId] : undefined;

  useEffect(() => {
    if (!spectatingRunId) return;
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [spectatingRunId, activeLog?.text, activeLog?.steps.length]);

  if (runningJobs.length === 0 && !activeJob) {
    return null;
  }

  return (
    <>
      {leadRunning && (
        <div className="cw-floating-pill fixed top-[58px] right-5 z-40 flex items-center gap-2 rounded-full border border-[var(--cw-border-strong)] px-2.5 py-1 text-[11.5px] shadow-lg">
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-400" />
          <span className="max-w-[180px] truncate font-medium text-[var(--cw-text)]">
            {leadRunning.callerName} · {leadRunning.engineId}
          </span>
          {runningJobs.length > 1 && (
            <span className="rounded-full bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-muted)]">
              +{runningJobs.length - 1}
            </span>
          )}
          <button
            type="button"
            onClick={() => setSpectatingRunId(leadRunning.runId)}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--cw-surface)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <Eye className="h-3 w-3 text-sky-400" />
            <span>旁观</span>
          </button>
          <button
            type="button"
            onClick={() => void stopHostedJob(leadRunning.runId)}
            title="立即终止该远端任务"
            className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-500 transition hover:bg-rose-500/25"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
            <span>停止</span>
          </button>
        </div>
      )}

      {activeJob &&
        createPortal(
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setSpectatingRunId(null);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          >
            <div className="cw-popover cw-modal-pop flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl text-xs shadow-2xl">
              {/* Header */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--cw-border)] px-5 py-3.5">
                <div className="flex min-w-0 items-center gap-2">
                  <Radio
                    className={`h-4 w-4 shrink-0 ${
                      activeJob.status === 'running'
                        ? 'animate-pulse text-emerald-400'
                        : 'text-[var(--cw-text-muted)]'
                    }`}
                  />
                  <span className="truncate text-sm font-semibold text-[var(--cw-text)]">
                    {activeJob.callerName}
                  </span>
                  <span className="rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text-muted)]">
                    {activeJob.engineId}
                    {activeJob.model ? ` · ${activeJob.model}` : ''}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                      STATUS_STYLE[activeJob.status] || 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]'
                    }`}
                  >
                    {STATUS_LABEL[activeJob.status] || activeJob.status}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  {activeJob.status === 'running' && (
                    <button
                      type="button"
                      onClick={() => void stopHostedJob(activeJob.runId)}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-rose-500"
                    >
                      <Square className="h-3 w-3 fill-current" />
                      <span>立即停止</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSpectatingRunId(null)}
                    className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Multi-job pill selector when >1 hosted jobs */}
              {hostedJobs.length > 1 && (
                <div className="flex items-center gap-1.5 overflow-x-auto border-b border-[var(--cw-border)] px-5 py-2">
                  {hostedJobs.slice(0, 8).map((j) => (
                    <button
                      key={j.runId}
                      type="button"
                      onClick={() => setSpectatingRunId(j.runId)}
                      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] transition ${
                        j.runId === activeJob.runId
                          ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                          : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          j.status === 'running' ? 'animate-pulse bg-emerald-400' : 'bg-[var(--cw-text-faint)]'
                        }`}
                      />
                      <span>{j.callerName}</span>
                      <span className="font-mono text-[10px] opacity-75">{j.engineId}</span>
                    </button>
                  ))}
                </div>
              )}

              {/* Read-only trace steps + output */}
              <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
                {activeLog && activeLog.steps.length > 0 && (
                  <div className="space-y-1">
                    {activeLog.steps.slice(-12).map((step) => (
                      <div
                        key={step.id}
                        className="flex items-center gap-2 rounded-lg border border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)]/60 px-2.5 py-1.5 text-[11px]"
                      >
                        <Terminal className="h-3 w-3 shrink-0 text-sky-400" />
                        <span className="font-medium text-[var(--cw-text)]">{step.label}</span>
                        {step.detail && (
                          <span className="truncate font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                            {step.detail}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                <pre className="min-h-[180px] whitespace-pre-wrap break-words rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/75 p-3.5 font-mono text-[11.5px] leading-relaxed text-[var(--cw-text)]">
                  {activeLog?.text || (activeJob.status === 'running' ? '等待远端 CLI 输出...' : '暂无输出')}
                </pre>
                <div ref={logEndRef} />
              </div>

              {/* Concise Footer */}
              <div className="flex items-center justify-between border-t border-[var(--cw-border)] px-5 py-2.5 text-[11px] text-[var(--cw-text-muted)]">
                <span className="inline-flex items-center gap-1.5">
                  {activeJob.sandboxed ? (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                      <span>只读旁观 · Seatbelt 沙箱隔离</span>
                    </>
                  ) : (
                    <>
                      <Lock className="h-3.5 w-3.5 text-sky-400" />
                      <span>只读旁观 · {activeJob.trustTier === 'self_24x7' ? '24×7 信任通道' : '受限通道'}</span>
                    </>
                  )}
                </span>
                <span className="font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                  branch: {activeJob.branchName}
                </span>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
