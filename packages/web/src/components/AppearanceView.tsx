import React, { useState } from 'react';
import { Check, Flame, Layers, Moon, Palette, Rocket, Sparkles, Sun } from 'lucide-react';
import { useCoveStore, type GenieTheme, type SurfaceStyle } from '../store/useCoveStore';
import { MascotAvatar } from './MascotAvatar';

interface SurfaceOption {
  id: SurfaceStyle;
  name: string;
  tag?: string;
  description: string;
}

const SURFACE_OPTIONS: SurfaceOption[] = [
  {
    id: 'starship',
    name: '银河战舰',
    tag: '白色机甲',
    description: '白色机甲陶瓷甲板、细密舰体接缝与星轨细节',
  },
  {
    id: 'glass',
    name: '玻璃拟态',
    description: '通透毛玻璃容器与柔和极光层次',
  },
  {
    id: 'minimal',
    name: '极简黑白灰',
    description: '高克制留白与无干扰中性单色面板',
  },
];

const GENIE_STYLE_OPTIONS: Array<{
  id: GenieTheme;
  name: string;
  description: string;
}> = [
  {
    id: 'astronaut',
    name: '宇航员',
    description: '陶瓷钛金航天服与曲面镀膜面罩，运行自带离子推进、面罩扫描与轨道动效',
  },
  {
    id: 'plush',
    name: '毛绒公仔',
    description: '手工羊毛毡肌理与柔软轻盈的悬浮呼吸动效',
  },
];

export const AppearanceView: React.FC = () => {
  const { theme, setTheme, surfaceStyle, setSurfaceStyle, genieTheme, setGenieTheme } =
    useCoveStore();
  const [previewRunning, setPreviewRunning] = useState(false);

  return (
    <div className="h-full overflow-y-auto px-7 py-6">
      <div className="mx-auto max-w-4xl space-y-7 pb-10">
        {/* Section 1: UI Surface Theme */}
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <Palette className="h-4 w-4 text-[var(--cw-accent)]" />
            <h2 className="text-[13.5px] font-semibold text-[var(--cw-text)]">界面主题</h2>
          </div>

          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
            {SURFACE_OPTIONS.map((opt) => {
              const selected = surfaceStyle === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSurfaceStyle(opt.id)}
                  className={`group flex flex-col overflow-hidden rounded-2xl border p-3 text-left transition ${
                    selected
                      ? 'border-[var(--cw-accent)] bg-[var(--cw-surface)] shadow-sm ring-1 ring-[var(--cw-accent)]/25'
                      : 'border-[var(--cw-border)] bg-[var(--cw-surface)]/70 hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface)]'
                  }`}
                >
                  {/* Mini Visual Theme Swatch Preview */}
                  <div className="relative mb-3 h-24 w-full overflow-hidden rounded-xl border border-[var(--cw-border)]">
                    {opt.id === 'starship' && (
                      <div
                        className="relative flex h-full w-full p-2.5"
                        style={{
                          background:
                            theme === 'light'
                              ? 'linear-gradient(155deg, #ffffff 0%, #f1f6fc 62%, #e6eef8 100%)'
                              : 'linear-gradient(155deg, #0e1626 0%, #09101d 100%)',
                        }}
                      >
                        {/* Subtle mecha plate grid */}
                        <div
                          className="pointer-events-none absolute inset-0"
                          style={{
                            backgroundImage:
                              theme === 'light'
                                ? 'linear-gradient(to right, rgba(15,42,82,0.05) 1px, transparent 1px), linear-gradient(to bottom, rgba(15,42,82,0.05) 1px, transparent 1px)'
                                : 'linear-gradient(to right, rgba(148,200,255,0.06) 1px, transparent 1px), linear-gradient(to bottom, rgba(148,200,255,0.06) 1px, transparent 1px)',
                            backgroundSize: '16px 16px',
                          }}
                        />
                        {/* Diagonal armor seam */}
                        <svg
                          className="pointer-events-none absolute inset-0 h-full w-full"
                          viewBox="0 0 200 96"
                          fill="none"
                        >
                          <path
                            d="M 132 0 L 154 22 L 200 22"
                            stroke={theme === 'light' ? 'rgba(2,132,199,0.28)' : 'rgba(56,189,248,0.34)'}
                            strokeWidth="1.2"
                          />
                        </svg>
                        {/* Mini ceramic sidebar + main deck */}
                        <div
                          className={`relative mr-2 h-full w-10 rounded-lg border ${
                            theme === 'light'
                              ? 'border-slate-900/10 bg-white/95'
                              : 'border-sky-200/15 bg-slate-900/80'
                          }`}
                        >
                          <div className="mx-auto mt-1.5 h-[2px] w-5 rounded-full bg-sky-500/70" />
                          <div className="mt-2 space-y-1.5 px-1.5">
                            <div className="h-1.5 rounded-full bg-sky-500/35" />
                            <div className="h-1.5 w-3/4 rounded-full bg-slate-400/25" />
                          </div>
                        </div>
                        <div className="relative flex flex-1 flex-col justify-between">
                          <div
                            className={`h-8 rounded-lg border p-1.5 ${
                              theme === 'light'
                                ? 'border-slate-900/10 bg-white/95'
                                : 'border-sky-200/15 bg-slate-900/75'
                            }`}
                          >
                            <div className="h-1.5 w-12 rounded-full bg-slate-500/35" />
                            <div className="mt-1.5 h-1.5 w-20 rounded-full bg-slate-400/20" />
                          </div>
                          <div
                            className={`relative h-6 rounded-lg border px-2 py-1 ${
                              theme === 'light'
                                ? 'border-sky-500/30 bg-white'
                                : 'border-sky-400/30 bg-slate-900/90'
                            }`}
                          >
                            <span className="absolute -top-[1px] left-1/2 h-[2px] w-7 -translate-x-1/2 rounded-full bg-sky-500/80" />
                            <div className="mt-1 h-1.5 w-10 rounded-full bg-sky-500/40" />
                          </div>
                        </div>
                      </div>
                    )}

                    {opt.id === 'glass' && (
                      <div
                        className="relative flex h-full w-full p-2.5"
                        style={{
                          background:
                            theme === 'light'
                              ? 'radial-gradient(circle at 75% 20%, rgba(56,189,248,0.22), transparent 62%), radial-gradient(circle at 20% 85%, rgba(167,139,250,0.14), transparent 60%), #f8fbff'
                              : 'radial-gradient(circle at 75% 20%, rgba(96,165,250,0.34), transparent 55%), radial-gradient(circle at 25% 85%, rgba(167,139,250,0.28), transparent 55%), #070a12',
                        }}
                      >
                        <div
                          className={`mr-2 h-full w-10 rounded-lg border backdrop-blur-sm ${
                            theme === 'light'
                              ? 'border-slate-900/10 bg-white/75 shadow-2xs'
                              : 'border-white/25 bg-white/15'
                          }`}
                        />
                        <div className="flex flex-1 flex-col justify-between">
                          <div
                            className={`h-8 rounded-lg border p-1.5 backdrop-blur-sm ${
                              theme === 'light'
                                ? 'border-slate-900/10 bg-white/75 shadow-2xs'
                                : 'border-white/25 bg-white/15'
                            }`}
                          >
                            <div className="h-1.5 w-12 rounded-full bg-blue-400/50" />
                          </div>
                          <div
                            className={`h-6 rounded-full border backdrop-blur-sm ${
                              theme === 'light'
                                ? 'border-slate-900/10 bg-white/80 shadow-2xs'
                                : 'border-white/25 bg-white/20'
                            }`}
                          />
                        </div>
                      </div>
                    )}

                    {opt.id === 'minimal' && (
                      <div
                        className="relative flex h-full w-full p-2.5"
                        style={{
                          background: theme === 'light' ? '#f5f5f7' : '#0b0c0e',
                        }}
                      >
                        <div
                          className={`mr-2 h-full w-10 rounded-lg border ${
                            theme === 'light'
                              ? 'border-zinc-900/10 bg-white'
                              : 'border-white/10 bg-zinc-900'
                          }`}
                        />
                        <div className="flex flex-1 flex-col justify-between">
                          <div
                            className={`h-8 rounded-lg border p-1.5 ${
                              theme === 'light'
                                ? 'border-zinc-900/10 bg-white'
                                : 'border-white/10 bg-zinc-900'
                            }`}
                          >
                            <div className="h-1.5 w-12 rounded-full bg-zinc-500/35" />
                          </div>
                          <div
                            className={`h-6 rounded-lg border ${
                              theme === 'light'
                                ? 'border-zinc-900/10 bg-white'
                                : 'border-white/10 bg-zinc-900'
                            }`}
                          />
                        </div>
                      </div>
                    )}

                    {selected && (
                      <span className="absolute top-2 right-2 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--cw-accent)] text-[var(--cw-bg)] shadow-sm">
                        <Check className="h-3 w-3" />
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                      {opt.name}
                    </span>
                    {opt.tag && (
                      <span className="rounded-md bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-medium text-sky-500">
                        {opt.tag}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                    {opt.description}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Section 2: Color Scheme (Light / Dark) */}
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-[var(--cw-accent)]" />
            <h2 className="text-[13.5px] font-semibold text-[var(--cw-text)]">色彩模式</h2>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {[
              {
                id: 'light' as const,
                label: '浅色模式',
                sub:
                  surfaceStyle === 'starship'
                    ? '白色机甲陶瓷甲板 · 通透明亮'
                    : '日间清爽明亮界面',
                icon: <Sun className="h-4 w-4 text-amber-500" />,
              },
              {
                id: 'dark' as const,
                label: '暗色模式',
                sub:
                  surfaceStyle === 'starship'
                    ? '深空舰桥钛黑装甲 · 夜间护眼'
                    : '低眩光暗色专注界面',
                icon: <Moon className="h-4 w-4 text-sky-400" />,
              },
            ].map((item) => {
              const active = theme === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTheme(item.id)}
                  className={`flex items-center justify-between rounded-2xl border px-4 py-3 text-left transition ${
                    active
                      ? 'border-[var(--cw-accent)] bg-[var(--cw-surface)] shadow-sm ring-1 ring-[var(--cw-accent)]/25'
                      : 'border-[var(--cw-border)] bg-[var(--cw-surface)]/70 hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface)]'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--cw-card-soft)]">
                      {item.icon}
                    </span>
                    <div>
                      <div className="text-[13px] font-semibold text-[var(--cw-text)]">
                        {item.label}
                      </div>
                      <div className="text-[11px] text-[var(--cw-text-muted)]">{item.sub}</div>
                    </div>
                  </div>
                  {active && (
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--cw-accent)] text-[var(--cw-bg)]">
                      <Check className="h-3 w-3" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </section>

        {/* Section 3: Genie Style (Astronaut / Plush) */}
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Rocket className="h-4 w-4 text-[var(--cw-accent)]" />
              <h2 className="text-[13.5px] font-semibold text-[var(--cw-text)]">Genie 形象风格</h2>
            </div>
            <button
              type="button"
              onClick={() => setPreviewRunning((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1 text-[11.5px] font-medium transition ${
                previewRunning
                  ? 'border-sky-400/50 bg-sky-500/15 text-sky-500'
                  : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]'
              }`}
            >
              <Flame className={`h-3.5 w-3.5 ${previewRunning ? 'animate-pulse' : ''}`} />
              <span>{previewRunning ? '停止动效预览' : '预览运行动效'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
            {GENIE_STYLE_OPTIONS.map((opt) => {
              const selected = genieTheme === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setGenieTheme(opt.id)}
                  className={`flex flex-col overflow-hidden rounded-2xl border p-3.5 text-left transition ${
                    selected
                      ? 'border-[var(--cw-accent)] bg-[var(--cw-surface)] shadow-sm ring-1 ring-[var(--cw-accent)]/25'
                      : 'border-[var(--cw-border)] bg-[var(--cw-surface)]/70 hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface)]'
                  }`}
                >
                  <div
                    className={`relative mb-3 flex h-28 w-full items-center justify-center gap-5 overflow-hidden rounded-xl border ${
                      opt.id === 'astronaut'
                        ? 'cw-astro-viewport border-white/10'
                        : 'border-[var(--cw-border)] bg-[var(--cw-card-soft)]'
                    }`}
                  >
                    <MascotAvatar
                      avatarKey="pmo"
                      accentColor="#f59e0b"
                      size={58}
                      working={previewRunning}
                      themeOverride={opt.id}
                      interactive
                    />
                    <MascotAvatar
                      avatarKey="frontend"
                      accentColor="#ec4899"
                      size={66}
                      working={previewRunning}
                      themeOverride={opt.id}
                      interactive
                    />
                    <MascotAvatar
                      avatarKey="backend"
                      accentColor="#6366f1"
                      size={58}
                      working={previewRunning}
                      themeOverride={opt.id}
                      interactive
                    />
                    {selected && (
                      <span className="absolute top-2.5 right-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--cw-accent)] text-[var(--cw-bg)] shadow-sm">
                        <Check className="h-3 w-3" />
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    {opt.id === 'astronaut' ? (
                      <Rocket className="h-3.5 w-3.5 text-sky-500" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5 text-amber-500" />
                    )}
                    <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                      {opt.name}
                    </span>
                  </div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                    {opt.description}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
};
