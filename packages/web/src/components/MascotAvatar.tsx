import React, { useId } from 'react';
import { useCoveStore, type GenieTheme } from '../store/useCoveStore';

interface MascotAvatarProps {
  avatarKey: string;
  accentColor?: string;
  size?: number;
  working?: boolean;
  interactive?: boolean;
  themeOverride?: GenieTheme;
  className?: string;
}

interface PlushPalette {
  top: string;
  mid: string;
  bottom: string;
  belly: string;
  rim: string;
  blush: string;
  seed: number;
}

export interface AstronautProfile {
  callsign: string;
  astroLabel: string;
  plushLabel: string;
  suitLight: string;
  suitMid: string;
  suitShade: string;
  helmetRim: string;
  visorTop: string;
  visorMid: string;
  visorBottom: string;
  visorGlow: string;
  trim: string;
  trimDark: string;
  hudEye: string;
  flameOuter: string;
  flameCore: string;
}

export const ASTRONAUT_PROFILES: Record<string, AstronautProfile> = {
  pmo: {
    callsign: 'CMD-01',
    astroLabel: '指挥官 · 鎏金面罩',
    plushLabel: 'PMO 领带宝宝',
    suitLight: '#f8fafc',
    suitMid: '#dce5f0',
    suitShade: '#8899ae',
    helmetRim: '#fff7e6',
    visorTop: '#fde68a',
    visorMid: '#c27803',
    visorBottom: '#2d1604',
    visorGlow: '#fbbf24',
    trim: '#d97706',
    trimDark: '#92400e',
    hudEye: '#fef3c7',
    flameOuter: '#38bdf8',
    flameCore: '#e0f2fe',
  },
  idea: {
    callsign: 'SOL-02',
    astroLabel: '领航员 · 星芒光环',
    plushLabel: '点子灯泡宝宝',
    suitLight: '#fffdf7',
    suitMid: '#e8e2d5',
    suitShade: '#9a8f7c',
    helmetRim: '#fef3c7',
    visorTop: '#fed7aa',
    visorMid: '#d97706',
    visorBottom: '#351705',
    visorGlow: '#f59e0b',
    trim: '#f59e0b',
    trimDark: '#b45309',
    hudEye: '#fef08a',
    flameOuter: '#fb923c',
    flameCore: '#fef9c3',
  },
  frontend: {
    callsign: 'AUR-03',
    astroLabel: '视觉官 · 极光面罩',
    plushLabel: '贝雷帽设计师',
    suitLight: '#fdf8fc',
    suitMid: '#e7dbe9',
    suitShade: '#97849e',
    helmetRim: '#fce7f3',
    visorTop: '#f9a8d4',
    visorMid: '#9d174d',
    visorBottom: '#230b24',
    visorGlow: '#f472b6',
    trim: '#ec4899',
    trimDark: '#9d174d',
    hudEye: '#fbcfe8',
    flameOuter: '#f472b6',
    flameCore: '#fdf2f8',
  },
  backend: {
    callsign: 'COR-04',
    astroLabel: '引擎师 · 探照头灯',
    plushLabel: '毛线帽工程师',
    suitLight: '#f3f6fc',
    suitMid: '#cfd8eb',
    suitShade: '#6f7fa1',
    helmetRim: '#e0e7ff',
    visorTop: '#93c5fd',
    visorMid: '#3730a3',
    visorBottom: '#0c1230',
    visorGlow: '#6366f1',
    trim: '#6366f1',
    trimDark: '#3730a3',
    hudEye: '#c7d2fe',
    flameOuter: '#60a5fa',
    flameCore: '#e0e7ff',
  },
  reviewer: {
    callsign: 'RED-05',
    astroLabel: '安全官 · 战术目镜',
    plushLabel: '眼镜审查官',
    suitLight: '#e6edf2',
    suitMid: '#b7c5d2',
    suitShade: '#5b6c7d',
    helmetRim: '#d1fae5',
    visorTop: '#6ee7b7',
    visorMid: '#047857',
    visorBottom: '#041d18',
    visorGlow: '#10b981',
    trim: '#10b981',
    trimDark: '#065f46',
    hudEye: '#a7f3d0',
    flameOuter: '#34d399',
    flameCore: '#ecfdf5',
  },
  tester: {
    callsign: 'DIA-06',
    astroLabel: '轨检员 · 诊断护镜',
    plushLabel: '护目镜测试员',
    suitLight: '#f2fbfa',
    suitMid: '#cfe6e5',
    suitShade: '#719597',
    helmetRim: '#ccfbf1',
    visorTop: '#5eead4',
    visorMid: '#0f766e',
    visorBottom: '#052226',
    visorGlow: '#14b8a6',
    trim: '#14b8a6',
    trimDark: '#115e59',
    hudEye: '#99f6e4',
    flameOuter: '#2dd4bf',
    flameCore: '#f0fdfa',
  },
  copywriter: {
    callsign: 'COM-07',
    astroLabel: '联络官 · 双频天线',
    plushLabel: '兔耳文案官',
    suitLight: '#faf8ff',
    suitMid: '#ded8ee',
    suitShade: '#887ea3',
    helmetRim: '#ede9fe',
    visorTop: '#c4b5fd',
    visorMid: '#6d28d9',
    visorBottom: '#1c0f38',
    visorGlow: '#8b5cf6',
    trim: '#8b5cf6',
    trimDark: '#5b21b6',
    hudEye: '#ddd6fe',
    flameOuter: '#a78bfa',
    flameCore: '#f5f3ff',
  },
  researcher: {
    callsign: 'SCN-08',
    astroLabel: '探测员 · 深空雷达',
    plushLabel: '耳机调研员',
    suitLight: '#f2f9fc',
    suitMid: '#cfe1ec',
    suitShade: '#6e8a9e',
    helmetRim: '#cffafe',
    visorTop: '#67e8f9',
    visorMid: '#0369a1',
    visorBottom: '#061a2e',
    visorGlow: '#06b6d4',
    trim: '#06b6d4',
    trimDark: '#0e7490',
    hudEye: '#a5f3fc',
    flameOuter: '#22d3ee',
    flameCore: '#ecfeff',
  },
  checker: {
    callsign: 'CAL-09',
    astroLabel: '校准官 · 精密测距',
    plushLabel: '小熊核查员',
    suitLight: '#f6f3ee',
    suitMid: '#d9d1c6',
    suitShade: '#847b6f',
    helmetRim: '#fef3c7',
    visorTop: '#e7c697',
    visorMid: '#785a3a',
    visorBottom: '#1c150e',
    visorGlow: '#d97706',
    trim: '#a16207',
    trimDark: '#713f12',
    hudEye: '#fde68a',
    flameOuter: '#fbbf24',
    flameCore: '#fffbeb',
  },
};

export const AVATAR_OPTION_KEYS = [
  'pmo',
  'idea',
  'frontend',
  'backend',
  'reviewer',
  'tester',
  'copywriter',
  'researcher',
  'checker',
] as const;

export function getAvatarMeta(avatarKey: string): AstronautProfile {
  return ASTRONAUT_PROFILES[avatarKey] || ASTRONAUT_PROFILES.pmo;
}

const PLUSH_PALETTES: Record<string, PlushPalette> = {
  pmo: {
    top: '#b8c8dc',
    mid: '#879cb6',
    bottom: '#52657d',
    belly: '#dce6f2',
    rim: '#f1f5f9',
    blush: '#f4a3b5',
    seed: 11,
  },
  idea: {
    top: '#fde68a',
    mid: '#f5b942',
    bottom: '#c97c10',
    belly: '#fef5c7',
    rim: '#fffbeb',
    blush: '#fb7185',
    seed: 22,
  },
  frontend: {
    top: '#fbcfe8',
    mid: '#f48fb8',
    bottom: '#c95686',
    belly: '#fdf2f8',
    rim: '#fff1f7',
    blush: '#fb7185',
    seed: 33,
  },
  backend: {
    top: '#a5b4fc',
    mid: '#6d7de8',
    bottom: '#3f49a8',
    belly: '#d8e0ff',
    rim: '#eef2ff',
    blush: '#fda4af',
    seed: 44,
  },
  reviewer: {
    top: '#a7f3d0',
    mid: '#45c897',
    bottom: '#13825c',
    belly: '#d9faeb',
    rim: '#ecfdf5',
    blush: '#fb923c',
    seed: 55,
  },
  tester: {
    top: '#99f6e4',
    mid: '#3ec7b8',
    bottom: '#0f7c74',
    belly: '#d4fbf4',
    rim: '#f0fdfa',
    blush: '#fda4af',
    seed: 66,
  },
  copywriter: {
    top: '#ddd6fe',
    mid: '#a68df5',
    bottom: '#6746ba',
    belly: '#f1ecfe',
    rim: '#f5f3ff',
    blush: '#f472b6',
    seed: 77,
  },
  researcher: {
    top: '#a5f3fc',
    mid: '#44c2e0',
    bottom: '#0c7c9a',
    belly: '#d8f9fe',
    rim: '#ecfeff',
    blush: '#fda4af',
    seed: 88,
  },
  checker: {
    top: '#f3e7d3',
    mid: '#d9c2a3',
    bottom: '#9f825e',
    belly: '#faf3e8',
    rim: '#fffaf0',
    blush: '#f4978e',
    seed: 99,
  },
};

const AstronautMascotSvg: React.FC<{
  avatarKey: string;
  accentColor?: string;
  size: number;
  working: boolean;
  interactive: boolean;
  className: string;
}> = ({ avatarKey, accentColor, size, working, interactive, className }) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const baseProfile = ASTRONAUT_PROFILES[avatarKey];
  const profile: AstronautProfile = baseProfile || {
    callsign: 'EVA-00',
    astroLabel: '宇航员',
    plushLabel: '协作 Genie',
    suitLight: '#f8fafc',
    suitMid: '#dce4ef',
    suitShade: '#8193a8',
    helmetRim: '#f1f5f9',
    visorTop: accentColor || '#93c5fd',
    visorMid: '#1e3a8a',
    visorBottom: '#0a1026',
    visorGlow: accentColor || '#38bdf8',
    trim: accentColor || '#38bdf8',
    trimDark: '#1e293b',
    hudEye: '#e0f2fe',
    flameOuter: accentColor || '#38bdf8',
    flameCore: '#f0f9ff',
  };

  const accent = accentColor || profile.trim;
  const isCompact = size < 24;
  const isDetailed = size >= 34;

  const helmetGradId = `cw-ah-${uid}`;
  const suitGradId = `cw-as-${uid}`;
  const visorGradId = `cw-av-${uid}`;
  const metalGradId = `cw-am-${uid}`;
  const packGradId = `cw-ap-${uid}`;
  const flameGradId = `cw-af-${uid}`;
  const scanGradId = `cw-asc-${uid}`;
  const visorClipId = `cw-ac-${uid}`;
  const auraGradId = `cw-aau-${uid}`;
  const bezelGradId = `cw-abz-${uid}`;
  const flameGlowId = `cw-afg-${uid}`;

  // Sculpted curved aerospace helmet visor path (tapered panoramic shield)
  const visorOuterPath =
    'M 27.2 29.2 C 27.2 20.6, 60.8 20.6, 60.8 29.2 C 61.4 37.8, 56.2 44.8, 44 44.8 C 31.8 44.8, 26.6 37.8, 27.2 29.2 Z';
  const visorInnerPath =
    'M 29.2 29.4 C 29.2 22.3, 58.8 22.3, 58.8 29.4 C 59.3 36.8, 54.8 43.0, 44 43.0 C 33.2 43.0, 28.7 36.8, 29.2 29.4 Z';

  return (
    <span
      className={`cw-astro-root relative inline-flex shrink-0 items-center justify-center select-none ${
        working ? 'cw-astro-working' : ''
      } ${interactive ? 'cw-astro-interactive' : ''} ${className}`}
      style={{ width: size, height: size }}
    >
      {/* Active Zero-G Aura Glow behind astronaut when running */}
      {working && (
        <span
          aria-hidden
          className="cw-astro-aura pointer-events-none absolute -inset-1 rounded-full"
          style={{
            background: `radial-gradient(circle, ${profile.visorGlow}55 0%, ${accent}22 48%, transparent 74%)`,
          }}
        />
      )}

      <svg
        width={size}
        height={size}
        viewBox="0 0 88 88"
        className="relative overflow-visible"
        fill="none"
      >
        <defs>
          {/* Multi-stop 3D Ceramic-Titanium Helmet Lighting */}
          <radialGradient id={helmetGradId} cx="34%" cy="24%" r="72%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="28%" stopColor={profile.suitLight} />
            <stop offset="68%" stopColor={profile.suitMid} />
            <stop offset="100%" stopColor={profile.suitShade} />
          </radialGradient>

          {/* Pressure Suit Torso 3D Ceramic Shading */}
          <linearGradient id={suitGradId} x1="18%" y1="10%" x2="86%" y2="95%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="32%" stopColor={profile.suitLight} />
            <stop offset="72%" stopColor={profile.suitMid} />
            <stop offset="100%" stopColor={profile.suitShade} />
          </linearGradient>

          {/* Curved Dichroic / Gold Mirror Polycarbonate Visor */}
          <radialGradient id={visorGradId} cx="32%" cy="22%" r="78%">
            <stop offset="0%" stopColor={profile.visorTop} />
            <stop offset="38%" stopColor={profile.visorMid} />
            <stop offset="86%" stopColor={profile.visorBottom} />
            <stop offset="100%" stopColor="#050814" />
          </radialGradient>

          {/* Machined Brushed Titanium / Anodized Gunmetal */}
          <linearGradient id={metalGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#1e293b" />
            <stop offset="28%" stopColor="#64748b" />
            <stop offset="52%" stopColor="#cbd5e1" />
            <stop offset="76%" stopColor="#475569" />
            <stop offset="100%" stopColor="#0f172a" />
          </linearGradient>

          {/* Life-Support Backpack Metallic Shell */}
          <linearGradient id={packGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#64748b" />
            <stop offset="45%" stopColor="#334155" />
            <stop offset="100%" stopColor="#0f172a" />
          </linearGradient>

          {/* Ion Plasma Thruster Plume Gradient */}
          <linearGradient id={flameGradId} x1="50%" y1="0%" x2="50%" y2="100%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.98" />
            <stop offset="28%" stopColor={profile.flameCore} stopOpacity="0.92" />
            <stop offset="68%" stopColor={profile.flameOuter} stopOpacity="0.65" />
            <stop offset="100%" stopColor={profile.flameOuter} stopOpacity="0" />
          </linearGradient>

          {/* Holographic Visor Scan Sweep */}
          <linearGradient id={scanGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor={profile.hudEye} stopOpacity="0" />
            <stop offset="42%" stopColor={profile.hudEye} stopOpacity="0.18" />
            <stop offset="50%" stopColor="#ffffff" stopOpacity="0.82" />
            <stop offset="58%" stopColor={profile.hudEye} stopOpacity="0.18" />
            <stop offset="100%" stopColor={profile.hudEye} stopOpacity="0" />
          </linearGradient>

          {/* Soft Backlight Halo */}
          <radialGradient id={auraGradId} cx="50%" cy="46%" r="50%">
            <stop offset="0%" stopColor={profile.visorGlow} stopOpacity="0.32" />
            <stop offset="65%" stopColor={accent} stopOpacity="0.08" />
            <stop offset="100%" stopColor={accent} stopOpacity="0" />
          </radialGradient>

          {/* CNC Brushed Titanium Visor Bezel Gradient */}
          <linearGradient id={bezelGradId} x1="15%" y1="0%" x2="85%" y2="100%">
            <stop offset="0%" stopColor="#475569" />
            <stop offset="45%" stopColor="#1e293b" />
            <stop offset="100%" stopColor="#090d16" />
          </linearGradient>

          {/* Soft Ion Plasma Nozzle Bloom */}
          <radialGradient id={flameGlowId} cx="50%" cy="25%" r="65%">
            <stop offset="0%" stopColor={profile.flameCore} stopOpacity="0.82" />
            <stop offset="52%" stopColor={profile.flameOuter} stopOpacity="0.38" />
            <stop offset="100%" stopColor={profile.flameOuter} stopOpacity="0" />
          </radialGradient>

          <clipPath id={visorClipId}>
            <path d={visorInnerPath} />
          </clipPath>
        </defs>

        {/* Subtle Studio Rim Aura */}
        {!isCompact && (
          <circle
            cx="44"
            cy="44"
            r="36"
            fill={`url(#${auraGradId})`}
            opacity={working ? 0.95 : 0.45}
          />
        )}

        {/* Back Half of Tilted 3D Orbital Ring (only while running at >=24px) */}
        {working && !isCompact && (
          <g transform="rotate(-17 44 46)" opacity="0.65">
            <path
              d="M 8 46 A 36 10.5 0 0 1 80 46"
              stroke={profile.visorGlow}
              strokeWidth="1.2"
              strokeDasharray="3.5 3"
              strokeLinecap="round"
            />
          </g>
        )}

        {/* Animated Zero-G Levitation Assembly */}
        <g className={working ? 'cw-astro-body-float' : 'cw-astro-body-idle'}>
          {/* PLSS Life-Support Backpack + Twin Thruster Nozzles */}
          <g>
            <rect
              x="21.5"
              y="46.5"
              width="45"
              height="21.5"
              rx="6.8"
              fill={`url(#${packGradId})`}
              stroke="rgba(255,255,255,0.18)"
              strokeWidth="0.8"
            />
            {isDetailed && (
              <>
                <line x1="25" y1="51.5" x2="29" y2="51.5" stroke={accent} strokeWidth="1.5" strokeLinecap="round" opacity="0.85" />
                <line x1="59" y1="51.5" x2="63" y2="51.5" stroke={accent} strokeWidth="1.5" strokeLinecap="round" opacity="0.85" />
              </>
            )}
            {/* Left & Right Flared Thruster Bells */}
            <path
              d="M 24.2 66.5 L 29.8 66.5 L 31.2 71.2 L 22.8 71.2 Z"
              fill={`url(#${metalGradId})`}
              stroke="#0f172a"
              strokeWidth="0.6"
            />
            <path
              d="M 58.2 66.5 L 63.8 66.5 L 65.2 71.2 L 56.8 71.2 Z"
              fill={`url(#${metalGradId})`}
              stroke="#0f172a"
              strokeWidth="0.6"
            />
            {/* Standby pilot-light glow inside nozzle throat */}
            <ellipse
              cx="27"
              cy="71.2"
              rx="3.2"
              ry="1.1"
              fill={working ? '#ffffff' : profile.flameOuter}
              opacity={working ? 0.95 : 0.35}
            />
            <ellipse
              cx="61"
              cy="71.2"
              rx="3.2"
              ry="1.1"
              fill={working ? '#ffffff' : profile.flameOuter}
              opacity={working ? 0.95 : 0.35}
            />
          </g>

          {/* Twin Ion Plasma Thruster Plumes (Active when working, or micro-ignition on hover) */}
          <g className={working ? 'cw-astro-thrusters-on' : 'cw-astro-thrusters-hover'}>
            {/* Soft Volumetric Nozzle Plasma Blooms */}
            <ellipse cx="27" cy="77.5" rx="7.2" ry="9.5" fill={`url(#${flameGlowId})`} />
            <ellipse cx="61" cy="77.5" rx="7.2" ry="9.5" fill={`url(#${flameGlowId})`} />
            {/* Left Thruster Plume */}
            <g className="cw-astro-flame-l" style={{ transformOrigin: '27px 71px' }}>
              <path
                d="M 22.8 71.2 Q 27 91.5 31.2 71.2 Z"
                fill={`url(#${flameGradId})`}
              />
              <path
                d="M 24.9 71.2 Q 27 84.2 29.1 71.2 Z"
                fill="#ffffff"
                opacity="0.94"
              />
            </g>
            {/* Right Thruster Plume */}
            <g className="cw-astro-flame-r" style={{ transformOrigin: '61px 71px' }}>
              <path
                d="M 56.8 71.2 Q 61 91.5 65.2 71.2 Z"
                fill={`url(#${flameGradId})`}
              />
              <path
                d="M 58.9 71.2 Q 61 84.2 63.1 71.2 Z"
                fill="#ffffff"
                opacity="0.94"
              />
            </g>
            {/* Drifting Plasma Micro-Sparks when working */}
            {working && (
              <>
                <circle cx="25.8" cy="79" r="1.2" fill={profile.flameCore} className="cw-astro-spark-1" />
                <circle cx="62.2" cy="80" r="1.15" fill={profile.flameCore} className="cw-astro-spark-2" />
                {!isCompact && (
                  <>
                    <circle cx="28.4" cy="83" r="0.9" fill={profile.flameOuter} className="cw-astro-spark-3" />
                    <circle cx="59.4" cy="84" r="0.9" fill={profile.flameOuter} className="cw-astro-spark-1" />
                  </>
                )}
              </>
            )}
          </g>

          {/* Role Back/Crown Hardware rendered behind helmet */}
          {avatarKey === 'pmo' && (
            <g>
              {/* High-gain Commander Telemetry Antenna */}
              <line x1="60.5" y1="22" x2="63.5" y2="7.5" stroke="#94a3b8" strokeWidth="2" strokeLinecap="round" />
              <circle
                cx="63.8"
                cy="6.8"
                r={working ? 2.8 : 2.3}
                fill={working ? '#34d399' : '#fbbf24'}
                className={working ? 'cw-astro-beacon' : ''}
              />
              {working && (
                <circle
                  cx="63.8"
                  cy="6.8"
                  r="5.6"
                  stroke="#34d399"
                  strokeWidth="1.1"
                  className="cw-astro-ping"
                />
              )}
            </g>
          )}

          {avatarKey === 'copywriter' && (
            <g>
              {/* Twin High-Sensitivity Comms Rabbit-Antenna Array */}
              <path d="M 34 16 L 29.5 6.2" stroke="#cbd5e1" strokeWidth="2.1" strokeLinecap="round" />
              <path d="M 54 16 L 58.5 6.2" stroke="#cbd5e1" strokeWidth="2.1" strokeLinecap="round" />
              <circle cx="29.2" cy="5.8" r="2.5" fill={accent} className={working ? 'cw-astro-beacon' : ''} />
              <circle cx="58.8" cy="5.8" r="2.5" fill={accent} className={working ? 'cw-astro-beacon' : ''} />
              {working && !isCompact && (
                <path
                  d="M 35 6.8 Q 44 2.5 53 6.8"
                  stroke={profile.hudEye}
                  strokeWidth="1.3"
                  strokeLinecap="round"
                  strokeDasharray="2.5 2.5"
                  className="cw-astro-beacon"
                />
              )}
            </g>
          )}

          {avatarKey === 'researcher' && (
            <g>
              {/* Parabolic Deep-Space Telemetry Dish on Upper Left */}
              <path d="M 28 19 L 23.5 13" stroke="#94a3b8" strokeWidth="1.9" strokeLinecap="round" />
              <path
                d="M 16.5 14.5 C 18 8.5, 25 7.5, 28.5 11.2 C 25.2 14.8, 20.5 16.2, 16.5 14.5 Z"
                fill={`url(#${metalGradId})`}
                stroke="#e2e8f0"
                strokeWidth="0.7"
              />
              <circle cx="21.5" cy="10.2" r="1.6" fill="#22d3ee" className={working ? 'cw-astro-beacon' : ''} />
            </g>
          )}

          {avatarKey === 'frontend' && (
            <g>
              {/* Sculpted Aerodynamic Aurora Fin Pods */}
              <path
                d="M 27.5 19.5 C 24 11.5, 30.5 8.5, 35.5 14.2 Z"
                fill={`url(#${helmetGradId})`}
                stroke={accent}
                strokeWidth="1.1"
              />
              <path
                d="M 60.5 19.5 C 64 11.5, 57.5 8.5, 52.5 14.2 Z"
                fill={`url(#${helmetGradId})`}
                stroke={accent}
                strokeWidth="1.1"
              />
              <path d="M 29.3 16.8 L 31.4 13.2" stroke={profile.visorGlow} strokeWidth="1.3" strokeLinecap="round" />
              <path d="M 58.7 16.8 L 56.6 13.2" stroke={profile.visorGlow} strokeWidth="1.3" strokeLinecap="round" />
            </g>
          )}

          {/* Sculpted EVA Arms & Gloves */}
          <g>
            {/* Left Arm */}
            <g className={working ? 'cw-astro-arm-l' : ''} style={{ transformOrigin: '29px 55px' }}>
              <path
                d="M 30 53 C 23.5 54.2, 19.5 59.5, 19.2 64.5 C 19 67.2, 22.8 68.4, 25.2 66.2 C 26.8 64.2, 28.5 61.5, 30.8 60 Z"
                fill={`url(#${suitGradId})`}
                stroke="rgba(15,23,42,0.16)"
                strokeWidth="0.7"
              />
              {/* Glove Cuff Ring */}
              <path d="M 20.6 62.6 L 25.8 64.6" stroke={accent} strokeWidth="1.7" strokeLinecap="round" />
              <circle cx="21.5" cy="66.2" r="2.6" fill="#334155" />
            </g>

            {/* Right Arm */}
            <g className={working ? 'cw-astro-arm-r' : ''} style={{ transformOrigin: '59px 55px' }}>
              <path
                d="M 58 53 C 64.5 54.2, 68.5 59.5, 68.8 64.5 C 69 67.2, 65.2 68.4, 62.8 66.2 C 61.2 64.2, 59.5 61.5, 57.2 60 Z"
                fill={`url(#${suitGradId})`}
                stroke="rgba(15,23,42,0.16)"
                strokeWidth="0.7"
              />
              {/* Glove Cuff Ring */}
              <path d="M 67.4 62.6 L 62.2 64.6" stroke={accent} strokeWidth="1.7" strokeLinecap="round" />
              <circle cx="66.5" cy="66.2" r="2.6" fill="#334155" />
            </g>
          </g>

          {/* Sculpted Moon Boots */}
          <g>
            {/* Left Boot */}
            <rect x="33.2" y="67.5" width="9.2" height="7.8" rx="4.2" fill={`url(#${suitGradId})`} />
            <path d="M 33.4 72.2 C 33.4 75.2, 42.2 75.2, 42.2 72.2 L 42.2 74.6 C 42.2 76.2, 33.4 76.2, 33.4 74.6 Z" fill="#1e293b" />
            <line x1="34.5" y1="70.8" x2="41.1" y2="70.8" stroke={accent} strokeWidth="1.3" strokeLinecap="round" opacity="0.85" />
            {/* Right Boot */}
            <rect x="45.6" y="67.5" width="9.2" height="7.8" rx="4.2" fill={`url(#${suitGradId})`} />
            <path d="M 45.8 72.2 C 45.8 75.2, 54.6 75.2, 54.6 72.2 L 54.6 74.6 C 54.6 76.2, 45.8 76.2, 45.8 74.6 Z" fill="#1e293b" />
            <line x1="46.9" y1="70.8" x2="53.5" y2="70.8" stroke={accent} strokeWidth="1.3" strokeLinecap="round" opacity="0.85" />
          </g>

          {/* Sculpted Pressure Suit Torso */}
          <path
            d="M 30.2 51.2 C 30.2 49.4, 57.8 49.4, 57.8 51.2 L 59.2 66.2 C 59.2 70.6, 54.2 72.0, 44 72.0 C 33.8 72.0, 28.8 70.6, 28.8 66.2 Z"
            fill={`url(#${suitGradId})`}
            stroke="rgba(15,23,42,0.16)"
            strokeWidth="0.75"
          />
          {/* Subtle Shoulder Seam Ribbing & Accent Straps */}
          {!isCompact && (
            <>
              <path d="M 32.5 52.8 L 34.5 67.5" stroke="rgba(15,23,42,0.12)" strokeWidth="1" strokeLinecap="round" />
              <path d="M 55.5 52.8 L 53.5 67.5" stroke="rgba(15,23,42,0.12)" strokeWidth="1" strokeLinecap="round" />
            </>
          )}

          {/* Chest Display & Control Module (DCM) */}
          <g>
            <rect
              x="36"
              y="55.6"
              width="16"
              height="10.4"
              rx="2.6"
              fill="#1e293b"
              stroke="rgba(255,255,255,0.22)"
              strokeWidth="0.75"
            />
            {/* Top accent telemetry bar */}
            <rect x="38.2" y="57.7" width="11.6" height="2.4" rx="1.2" fill={accent} opacity="0.92" />
            {/* 3 Micro Compute Telemetry LEDs */}
            <circle
              cx="39.5"
              cy="63"
              r="1.15"
              fill={working ? '#34d399' : '#64748b'}
              className={working ? 'cw-astro-led-1' : ''}
            />
            <circle
              cx="44"
              cy="63"
              r="1.15"
              fill={working ? profile.hudEye : '#94a3b8'}
              className={working ? 'cw-astro-led-2' : ''}
            />
            <circle
              cx="48.5"
              cy="63"
              r="1.15"
              fill={working ? profile.visorGlow : '#64748b'}
              className={working ? 'cw-astro-led-3' : ''}
            />
          </g>

          {/* Machined Brushed-Titanium Helmet Neck Locking Ring */}
          <rect
            x="30.5"
            y="48.2"
            width="27"
            height="5.2"
            rx="2.6"
            fill={`url(#${metalGradId})`}
            stroke="#0f172a"
            strokeWidth="0.65"
          />
          {/* Glowing Anodized Collar Seam */}
          <line
            x1="34.5"
            y1="50.8"
            x2="53.5"
            y2="50.8"
            stroke={accent}
            strokeWidth="1.2"
            strokeLinecap="round"
            opacity={working ? 0.98 : 0.72}
          />

          {/* Machined Side Ear Comm-Pods */}
          <g>
            {avatarKey === 'researcher' ? (
              <>
                {/* Oversized Deep-Space Radar Ear Domes */}
                <rect x="17.8" y="26.5" width="7" height="14.5" rx="3.5" fill={`url(#${metalGradId})`} stroke="#0f172a" strokeWidth="0.7" />
                <rect x="63.2" y="26.5" width="7" height="14.5" rx="3.5" fill={`url(#${metalGradId})`} stroke="#0f172a" strokeWidth="0.7" />
                <rect x="19.6" y="29.5" width="2.2" height="8.5" rx="1.1" fill="#22d3ee" opacity={working ? 1 : 0.75} />
                <rect x="66.2" y="29.5" width="2.2" height="8.5" rx="1.1" fill="#22d3ee" opacity={working ? 1 : 0.75} />
              </>
            ) : (
              <>
                <rect x="20.4" y="28.2" width="5.2" height="10.8" rx="2.6" fill={`url(#${metalGradId})`} stroke="#0f172a" strokeWidth="0.65" />
                <rect x="62.4" y="28.2" width="5.2" height="10.8" rx="2.6" fill={`url(#${metalGradId})`} stroke="#0f172a" strokeWidth="0.65" />
                <circle cx="22.8" cy="33.6" r="1.2" fill={accent} opacity="0.9" />
                <circle cx="65.2" cy="33.6" r="1.2" fill={accent} opacity="0.9" />
              </>
            )}
          </g>

          {/* Main 3D Sculpted Ceramic Pressure Helmet Shell */}
          <ellipse
            cx="44"
            cy="32.6"
            rx="20.8"
            ry="19.4"
            fill={`url(#${helmetGradId})`}
            stroke="rgba(15,23,42,0.18)"
            strokeWidth="0.85"
          />

          {/* Top-Left Studio Rim Highlight on Ceramic Helmet */}
          <path
            d="M 28.5 23.2 C 32 16.5, 42.5 14.2, 51.5 16.2"
            stroke="#ffffff"
            strokeWidth="2.1"
            strokeLinecap="round"
            opacity="0.75"
          />

          {/* Commander Crown Stripe (PMO) */}
          {avatarKey === 'pmo' && (
            <path
              d="M 41.2 13.5 C 43.2 13.1, 44.8 13.1, 46.8 13.5 L 46.2 19.6 C 44.7 19.3, 43.3 19.3, 41.8 19.6 Z"
              fill="#f59e0b"
              opacity="0.92"
            />
          )}

          {/* Outer Dark-Titanium Visor Bezel Gasket */}
          <path
            d={visorOuterPath}
            fill={`url(#${bezelGradId})`}
            stroke="rgba(255,255,255,0.28)"
            strokeWidth="0.85"
          />

          {/* Inner Curved Mirror Polycarbonate Visor */}
          <path d={visorInnerPath} fill={`url(#${visorGradId})`} />

          {/* Visor Interior Elements (clipped inside curved glass) */}
          <g clipPath={`url(#${visorClipId})`}>
            {/* Subtle interior depth gradient & starlight reflection specks */}
            {isDetailed && (
              <>
                <circle cx="52.5" cy="26.5" r="0.75" fill="#ffffff" opacity="0.55" />
                <circle cx="55.2" cy="29.2" r="0.5" fill="#ffffff" opacity="0.4" />
                <circle cx="34.5" cy="39.5" r="0.55" fill={profile.hudEye} opacity="0.35" />
              </>
            )}

            {/* Expressive Glowing Minimal HUD Eyes inside Visor */}
            <g className={working ? 'cw-astro-hud-active' : ''}>
              {/* Soft glow halo behind HUD eyes */}
              <ellipse cx="38.2" cy="33.4" rx="4.2" ry="3.2" fill={profile.hudEye} opacity={working ? 0.34 : 0.2} />
              <ellipse cx="49.8" cy="33.4" rx="4.2" ry="3.2" fill={profile.hudEye} opacity={working ? 0.34 : 0.2} />
              {/* Sleek Capsule / Arc Cyber-Eyes */}
              <rect
                x="35.9"
                y={working ? 31.9 : 31.6}
                width="4.6"
                height={working ? 3.0 : 3.6}
                rx="1.8"
                fill={profile.hudEye}
              />
              <rect
                x="47.5"
                y={working ? 31.9 : 31.6}
                width="4.6"
                height={working ? 3.0 : 3.6}
                rx="1.8"
                fill={profile.hudEye}
              />
              {/* Tiny white inner catchlight for crisp liveliness */}
              <circle cx="37.4" cy="32.7" r="0.8" fill="#ffffff" opacity="0.92" />
              <circle cx="49.0" cy="32.7" r="0.8" fill="#ffffff" opacity="0.92" />
            </g>

            {/* Role-specific interior HUD telemetry (Reviewer reticle / Researcher radar) */}
            {avatarKey === 'reviewer' && isDetailed && (
              <g stroke="#6ee7b7" strokeWidth="0.85" opacity={working ? 0.88 : 0.45}>
                <circle cx="49.8" cy="33.4" r="4.8" strokeDasharray="2 1.8" />
                <line x1="49.8" y1="27.4" x2="49.8" y2="29.2" />
                <line x1="49.8" y1="37.6" x2="49.8" y2="39.4" />
              </g>
            )}
            {avatarKey === 'researcher' && isDetailed && (
              <path
                d="M 33 38.5 A 12 12 0 0 1 55 38.5"
                stroke="#67e8f9"
                strokeWidth="0.9"
                strokeDasharray="2.5 2"
                opacity={working ? 0.85 : 0.38}
              />
            )}

            {/* Live Holographic Visor Scan Sweep when Running */}
            {working && (
              <rect
                x="18"
                y="18"
                width="18"
                height="30"
                transform="skewX(-18)"
                fill={`url(#${scanGradId})`}
                className="cw-astro-visor-scan"
              />
            )}

            {/* Primary Curved Glass Specular Crescent (Upper-Left Sky Reflection) */}
            <path
              d="M 31.0 29.2 C 32.0 24.4, 38.2 22.8, 44.2 23.6 C 38.5 25.0, 34.4 27.4, 32.4 31.4 Z"
              fill="#ffffff"
              opacity="0.62"
            />
            {/* Secondary Pin-point Optical Catchlight */}
            <ellipse
              cx="32.2"
              cy="33.5"
              rx="1.15"
              ry="1.8"
              transform="rotate(-12 32.2 33.5)"
              fill="#ffffff"
              opacity="0.42"
            />
            {/* Lower-Right Rim Bounce Arc (gives true curved glass thickness) */}
            <path
              d="M 46.5 41.6 C 52.5 41.2, 56.5 38.2, 57.5 33.5"
              stroke="#ffffff"
              strokeWidth="1.25"
              strokeLinecap="round"
              opacity="0.34"
            />
          </g>

          {/* Foreground Role-Specific Aerospace Helmet Gear */}
          {avatarKey === 'idea' && (
            <g>
              {/* Floating Mini Solar-Spark Halo above helmet */}
              <ellipse
                cx="44"
                cy="9.2"
                rx="11.5"
                ry="3.2"
                stroke="#fbbf24"
                strokeWidth="1.6"
                fill="none"
                opacity="0.9"
                className={working ? 'cw-astro-halo-pulse' : ''}
              />
              <circle
                cx="44"
                cy="9.2"
                r="2.9"
                fill="#fef08a"
                stroke="#f59e0b"
                strokeWidth="0.9"
                className={working ? 'cw-astro-beacon' : ''}
              />
            </g>
          )}

          {avatarKey === 'backend' && (
            <g>
              {/* Twin EVA Helmet Floodlamp Pods on Brow */}
              <rect x="33.5" y="13.5" width="7.2" height="5.2" rx="2.2" fill={`url(#${metalGradId})`} stroke="#0f172a" strokeWidth="0.6" />
              <rect x="47.3" y="13.5" width="7.2" height="5.2" rx="2.2" fill={`url(#${metalGradId})`} stroke="#0f172a" strokeWidth="0.6" />
              <circle cx="37.1" cy="16.1" r="1.7" fill={working ? '#e0f2fe' : '#93c5fd'} className={working ? 'cw-astro-beacon' : ''} />
              <circle cx="50.9" cy="16.1" r="1.7" fill={working ? '#e0f2fe' : '#93c5fd'} className={working ? 'cw-astro-beacon' : ''} />
            </g>
          )}

          {avatarKey === 'reviewer' && (
            <g>
              {/* Hinged Tactical HUD Targeting Monocle Arm */}
              <path
                d="M 64.5 32.5 L 57.5 33.4"
                stroke="#475569"
                strokeWidth="2.1"
                strokeLinecap="round"
              />
              <circle
                cx="51.2"
                cy="33.4"
                r="6.2"
                stroke="#34d399"
                strokeWidth="1.5"
                fill="rgba(16, 185, 129, 0.16)"
              />
            </g>
          )}

          {avatarKey === 'tester' && (
            <g>
              {/* Flip-up Twin Diagnostic Optical Lenses on Helmet Forehead */}
              <line x1="26.5" y1="18.2" x2="61.5" y2="18.2" stroke="#1e293b" strokeWidth="2.1" strokeLinecap="round" />
              <circle cx="37.5" cy="18.2" r="4.6" fill="#0f172a" stroke="#94a3b8" strokeWidth="1.3" />
              <circle cx="50.5" cy="18.2" r="4.6" fill="#0f172a" stroke="#94a3b8" strokeWidth="1.3" />
              <circle cx="37.5" cy="18.2" r="2.7" fill="#2dd4bf" opacity={working ? 0.95 : 0.65} />
              <circle cx="50.5" cy="18.2" r="2.7" fill="#2dd4bf" opacity={working ? 0.95 : 0.65} />
              <circle cx="36.5" cy="17.2" r="0.9" fill="#ffffff" opacity="0.85" />
              <circle cx="49.5" cy="17.2" r="0.9" fill="#ffffff" opacity="0.85" />
            </g>
          )}

          {avatarKey === 'checker' && (
            <g>
              {/* Precision Titanium-Bronze Optical Rangefinder mounted on side brow */}
              <rect
                x="53.5"
                y="14.2"
                width="9.5"
                height="5.6"
                rx="2.4"
                fill="#44403c"
                stroke="#d6d3d1"
                strokeWidth="0.7"
              />
              <circle cx="59.8" cy="17.0" r="1.8" fill="#fbbf24" className={working ? 'cw-astro-beacon' : ''} />
              <line x1="36" y1="16.4" x2="52" y2="16.4" stroke="#a8a29e" strokeWidth="1.3" strokeLinecap="round" />
            </g>
          )}
        </g>

        {/* Front Half of Tilted 3D Orbital Telemetry Arc + Racing Satellite Dot (when running >= 24px) */}
        {working && !isCompact && (
          <g transform="rotate(-17 44 46)">
            <path
              d="M 8 46 A 36 10.5 0 0 0 80 46"
              stroke={profile.visorGlow}
              strokeWidth="1.35"
              strokeLinecap="round"
              opacity="0.82"
            />
            <g className="cw-astro-sat-dot">
              <circle cx="0" cy="0" r="4.2" fill={profile.visorGlow} opacity="0.35" />
              <circle cx="0" cy="0" r="2.0" fill="#ffffff" />
              <animateMotion
                dur="2.6s"
                repeatCount="indefinite"
                path="M 8 46 A 36 10.5 0 1 0 80 46 A 36 10.5 0 1 0 8 46"
              />
            </g>
          </g>
        )}
      </svg>
    </span>
  );
};

export const MascotAvatar: React.FC<MascotAvatarProps> = ({
  avatarKey,
  accentColor,
  size = 44,
  working = false,
  interactive = false,
  themeOverride,
  className = '',
}) => {
  const storeTheme = useCoveStore((s) => s.genieTheme);
  const activeTheme = themeOverride ?? storeTheme;
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  if (activeTheme === 'astronaut') {
    return (
      <AstronautMascotSvg
        avatarKey={avatarKey}
        accentColor={accentColor}
        size={size}
        working={working}
        interactive={interactive}
        className={className}
      />
    );
  }

  const palette: PlushPalette = PLUSH_PALETTES[avatarKey] || {
    top: accentColor || '#93c5fd',
    mid: accentColor || '#60a5fa',
    bottom: '#334155',
    belly: '#f1f5f9',
    rim: '#ffffff',
    blush: '#fda4af',
    seed: 7,
  };

  const enableWoolFilter = size >= 24;
  const furFilterId = `cw-fur-${uid}`;
  const haloFilterId = `cw-halo-${uid}`;
  const bodyGradId = `cw-body-${uid}`;
  const bellyGradId = `cw-belly-${uid}`;

  // Overlapping puffy cloud silhouette used across the fluffy wool-felt body
  const fluffyCloudPath = `
    M 40 16
    C 47 16, 52 19, 55 23
    C 61 23, 66 28, 65 34
    C 69 38, 70 46, 66 52
    C 68 58, 63 66, 56 67
    C 52 72, 45 73, 40 72
    C 35 73, 28 72, 24 67
    C 17 66, 12 58, 14 52
    C 10 46, 11 38, 15 34
    C 14 28, 19 23, 25 23
    C 28 19, 33 16, 40 16 Z
  `;

  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center select-none ${
        working ? 'cw-fluffy-working' : ''
      } ${interactive ? 'cw-fluffy-plush' : ''} ${className}`}
      style={{ width: size, height: size }}
    >
      {working && (
        <span
          aria-hidden
          className="absolute -inset-1 rounded-full opacity-45 blur-sm"
          style={{ backgroundColor: accentColor || palette.mid }}
        />
      )}
      <svg
        width={size}
        height={size}
        viewBox="0 0 80 80"
        className="relative overflow-visible"
        fill="none"
      >
        <defs>
          <radialGradient id={bodyGradId} cx="36%" cy="28%" r="74%">
            <stop offset="0%" stopColor={palette.top} />
            <stop offset="48%" stopColor={palette.mid} />
            <stop offset="100%" stopColor={palette.bottom} />
          </radialGradient>
          <radialGradient id={bellyGradId} cx="50%" cy="38%" r="65%">
            <stop offset="0%" stopColor={palette.belly} stopOpacity="0.96" />
            <stop offset="100%" stopColor={palette.mid} stopOpacity="0.22" />
          </radialGradient>
          {enableWoolFilter && (
            <>
              <filter id={furFilterId} x="-15%" y="-15%" width="130%" height="130%">
                <feTurbulence
                  type="fractalNoise"
                  baseFrequency="0.24"
                  numOctaves="3"
                  seed={palette.seed}
                  result="noise"
                />
                <feDisplacementMap
                  in="SourceGraphic"
                  in2="noise"
                  scale="3.2"
                  xChannelSelector="R"
                  yChannelSelector="G"
                />
              </filter>
              <filter id={haloFilterId} x="-22%" y="-22%" width="144%" height="144%">
                <feTurbulence
                  type="fractalNoise"
                  baseFrequency="0.32"
                  numOctaves="2"
                  seed={palette.seed + 5}
                  result="fuzz"
                />
                <feDisplacementMap
                  in="SourceGraphic"
                  in2="fuzz"
                  scale="5.5"
                  xChannelSelector="R"
                  yChannelSelector="G"
                />
              </filter>
            </>
          )}
        </defs>

        {/* Soft sunlit backlit wool halo behind creature */}
        <path
          d={fluffyCloudPath}
          fill={palette.rim}
          opacity="0.34"
          transform="translate(40 44) scale(1.06) translate(-40 -44)"
          filter={enableWoolFilter ? `url(#${haloFilterId})` : undefined}
        />

        {/* Back ears / sprouts before head fluff */}
        {avatarKey === 'copywriter' && (
          <g filter={enableWoolFilter ? `url(#${furFilterId})` : undefined}>
            <ellipse
              cx="27"
              cy="17"
              rx="6.2"
              ry="13"
              transform="rotate(-12 27 17)"
              fill={`url(#${bodyGradId})`}
            />
            <ellipse
              cx="27"
              cy="18"
              rx="3"
              ry="8"
              transform="rotate(-12 27 18)"
              fill="#fbcfe8"
              opacity="0.78"
            />
            <ellipse
              cx="53"
              cy="17"
              rx="6.2"
              ry="13"
              transform="rotate(12 53 17)"
              fill={`url(#${bodyGradId})`}
            />
            <ellipse
              cx="53"
              cy="18"
              rx="3"
              ry="8"
              transform="rotate(12 53 18)"
              fill="#fbcfe8"
              opacity="0.78"
            />
          </g>
        )}

        {(avatarKey === 'checker' || avatarKey === 'backend') && (
          <g filter={enableWoolFilter ? `url(#${furFilterId})` : undefined}>
            <circle cx="23" cy="24" r="7.5" fill={palette.mid} />
            <circle cx="23" cy="24" r="3.8" fill={palette.belly} opacity="0.7" />
            <circle cx="57" cy="24" r="7.5" fill={palette.mid} />
            <circle cx="57" cy="24" r="3.8" fill={palette.belly} opacity="0.7" />
          </g>
        )}

        {avatarKey === 'frontend' && (
          <g filter={enableWoolFilter ? `url(#${furFilterId})` : undefined}>
            <ellipse cx="18" cy="31" rx="6" ry="3.8" transform="rotate(-18 18 31)" fill={palette.mid} />
            <ellipse cx="62" cy="31" rx="6" ry="3.8" transform="rotate(18 62 31)" fill={palette.mid} />
          </g>
        )}

        {avatarKey === 'idea' && (
          <g>
            <path d="M40 19 V12" stroke="#d97706" strokeWidth="2.8" strokeLinecap="round" />
            <circle cx="40" cy="8.5" r="5.5" fill="#fef08a" stroke="#f59e0b" strokeWidth="1.2" />
            <circle cx="38.5" cy="7" r="1.6" fill="#ffffff" opacity="0.85" />
          </g>
        )}

        {/* Main fluffy wool-felt body + scalloped fur tufts + chubby nubby arms & feet */}
        <g filter={enableWoolFilter ? `url(#${furFilterId})` : undefined}>
          {/* Tiny plush arms */}
          <ellipse
            cx="15.5"
            cy="50"
            rx="5.5"
            ry="8"
            transform="rotate(24 15.5 50)"
            fill={palette.bottom}
            opacity="0.92"
          />
          <ellipse
            cx="64.5"
            cy="50"
            rx="5.5"
            ry="8"
            transform="rotate(-24 64.5 50)"
            fill={palette.bottom}
            opacity="0.92"
          />

          {/* Main fluffy cloud-tuft torso */}
          <path d={fluffyCloudPath} fill={`url(#${bodyGradId})`} />

          {/* Tiny sitting plush feet */}
          <ellipse cx="30" cy="70" rx="6.2" ry="4.5" fill={palette.bottom} />
          <ellipse cx="50" cy="70" rx="6.2" ry="4.5" fill={palette.bottom} />
        </g>

        {/* Soft plush belly patch */}
        <ellipse cx="40" cy="57" rx="14.5" ry="11.5" fill={`url(#${bellyGradId})`} />

        {/* Delicate felt wool highlight sheen & fuzzy texture specks */}
        <ellipse cx="33" cy="27" rx="9" ry="4.2" fill="#ffffff" opacity="0.22" />
        <circle cx="25" cy="52" r="0.9" fill="#ffffff" opacity="0.28" />
        <circle cx="55" cy="49" r="0.9" fill="#ffffff" opacity="0.25" />
        <circle cx="46" cy="28" r="0.8" fill="#ffffff" opacity="0.26" />

        {/* Knitted / plush hats & headphones */}
        {avatarKey === 'frontend' && (
          <g filter={enableWoolFilter ? `url(#${furFilterId})` : undefined}>
            <ellipse cx="40" cy="20" rx="19.5" ry="8" transform="rotate(-6 40 20)" fill="#334155" />
            <ellipse cx="40" cy="18.5" rx="16.5" ry="5.5" transform="rotate(-6 40 18.5)" fill="#475569" opacity="0.7" />
            <circle cx="43" cy="11.5" r="2.6" fill="#334155" />
          </g>
        )}

        {avatarKey === 'backend' && (
          <g filter={enableWoolFilter ? `url(#${furFilterId})` : undefined}>
            <path d="M20 27 C21 13, 59 13, 60 27 Z" fill="#312e81" />
            <rect x="18" y="24" width="44" height="7" rx="3.5" fill="#4338ca" />
            <line x1="25" y1="24.5" x2="25" y2="30.5" stroke="#6366f1" strokeWidth="1.2" opacity="0.55" />
            <line x1="33" y1="24.5" x2="33" y2="30.5" stroke="#6366f1" strokeWidth="1.2" opacity="0.55" />
            <line x1="41" y1="24.5" x2="41" y2="30.5" stroke="#6366f1" strokeWidth="1.2" opacity="0.55" />
            <line x1="49" y1="24.5" x2="49" y2="30.5" stroke="#6366f1" strokeWidth="1.2" opacity="0.55" />
            <circle cx="40" cy="11.5" r="6.2" fill="#a5b4fc" />
          </g>
        )}

        {avatarKey === 'researcher' && (
          <g>
            <path
              d="M15 43 C15 21, 65 21, 65 43"
              stroke="#1e293b"
              strokeWidth="4"
              strokeLinecap="round"
            />
            <rect x="11.5" y="37" width="7.5" height="14.5" rx="3.75" fill="#1e293b" />
            <rect x="61" y="37" width="7.5" height="14.5" rx="3.75" fill="#1e293b" />
            <rect x="13" y="40" width="2" height="8.5" rx="1" fill="#38bdf8" opacity="0.7" />
            <rect x="65" y="40" width="2" height="8.5" rx="1" fill="#38bdf8" opacity="0.7" />
          </g>
        )}

        {/* Glossy dark bead eyes with dual specular catchlights */}
        <circle cx="32" cy="41.5" r="3.1" fill="#0f172a" />
        <circle cx="48" cy="41.5" r="3.1" fill="#0f172a" />
        <circle cx="30.9" cy="40.2" r="1.1" fill="#ffffff" />
        <circle cx="46.9" cy="40.2" r="1.1" fill="#ffffff" />
        <circle cx="32.9" cy="42.5" r="0.45" fill="#ffffff" opacity="0.75" />
        <circle cx="48.9" cy="42.5" r="0.45" fill="#ffffff" opacity="0.75" />

        {/* Cute round spectacles & forehead goggles */}
        {avatarKey === 'reviewer' && (
          <g stroke="#3f2e21" strokeWidth="1.9" fill="rgba(255,255,255,0.16)">
            <circle cx="32" cy="41.5" r="6.4" />
            <circle cx="48" cy="41.5" r="6.4" />
            <line x1="38.4" y1="41.5" x2="41.6" y2="41.5" />
          </g>
        )}

        {avatarKey === 'tester' && (
          <g>
            <line x1="20" y1="29" x2="60" y2="29" stroke="#0f172a" strokeWidth="2.4" />
            <circle cx="32" cy="29" r="6.2" stroke="#0f172a" strokeWidth="2" fill="rgba(255,255,255,0.28)" />
            <circle cx="48" cy="29" r="6.2" stroke="#0f172a" strokeWidth="2" fill="rgba(255,255,255,0.28)" />
            <circle cx="30" cy="27.5" r="1.4" fill="#ffffff" opacity="0.7" />
            <circle cx="46" cy="27.5" r="1.4" fill="#ffffff" opacity="0.7" />
          </g>
        )}

        {/* Warm rosy felt cheeks & stitched yarn smile */}
        <ellipse cx="25.5" cy="47.5" rx="3.8" ry="2.2" fill={palette.blush} opacity="0.52" />
        <ellipse cx="54.5" cy="47.5" rx="3.8" ry="2.2" fill={palette.blush} opacity="0.52" />
        <path
          d="M36 47 Q40 51.2 44 47"
          stroke="#1e293b"
          strokeWidth="2.1"
          strokeLinecap="round"
        />

        {/* Role signature knitted necktie / bear charm */}
        {avatarKey === 'pmo' && (
          <g filter={enableWoolFilter ? `url(#${furFilterId})` : undefined}>
            <path d="M26 53.5 Q40 56 54 53.5" stroke="#1e3a8a" strokeWidth="2.2" strokeLinecap="round" />
            <path d="M40 54.5 L36.8 64 L40 68 L43.2 64 Z" fill="#1e3a8a" />
          </g>
        )}

        {avatarKey === 'checker' && (
          <g>
            <ellipse cx="40" cy="45" rx="2.6" ry="1.8" fill="#5c4033" />
            <circle cx="40" cy="56" r="3" fill="#b45309" opacity="0.85" />
          </g>
        )}
      </svg>
    </span>
  );
};
