import React, { useEffect, useState } from 'react';
import type { SurfaceStyle } from '../store/useCoveStore';

interface AmbientBackgroundProps {
  theme: 'dark' | 'light';
  surfaceStyle?: SurfaceStyle;
}

export const AmbientBackground: React.FC<AmbientBackgroundProps> = ({
  theme,
  surfaceStyle = 'starship',
}) => {
  const [pointer, setPointer] = useState({ x: 50, y: 25 });

  useEffect(() => {
    if (theme === 'light' || surfaceStyle === 'minimal') return;
    let raf = 0;
    const onMove = (e: MouseEvent) => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setPointer({
          x: Math.round((e.clientX / Math.max(1, window.innerWidth)) * 100),
          y: Math.round((e.clientY / Math.max(1, window.innerHeight)) * 100),
        });
      });
    };
    window.addEventListener('mousemove', onMove, { passive: true });
    return () => {
      window.removeEventListener('mousemove', onMove);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [theme, surfaceStyle]);

  if (surfaceStyle === 'starship') {
    const isLight = theme === 'light';
    const seamStroke = isLight ? 'rgba(15, 42, 82, 0.075)' : 'rgba(148, 200, 255, 0.085)';
    const accentStroke = isLight ? 'rgba(2, 132, 199, 0.16)' : 'rgba(56, 189, 248, 0.18)';

    return (
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        {/* Base Ceramic-White Mecha Hull (Light) / Deep-Space Bridge (Dark) */}
        <div
          className="absolute inset-0"
          style={{
            background: isLight
              ? 'radial-gradient(ellipse 88% 58% at 52% 0%, #ffffff 0%, #f5f8fc 52%, #edf2f8 100%)'
              : 'radial-gradient(ellipse 80% 52% at 50% -4%, rgba(28, 48, 84, 0.56) 0%, #0a101d 58%, #070b14 100%)',
          }}
        />

        {/* Subtle Stratospheric / Bridge Directional Light Sheen */}
        <div
          className="absolute inset-0"
          style={{
            background: isLight
              ? 'radial-gradient(ellipse 52% 38% at 84% 8%, rgba(14, 165, 233, 0.065), transparent 70%), radial-gradient(ellipse 46% 36% at 14% 92%, rgba(99, 102, 241, 0.035), transparent 72%)'
              : `radial-gradient(620px circle at ${pointer.x}% ${pointer.y}%, rgba(56, 189, 248, 0.06), transparent 64%), radial-gradient(ellipse 50% 36% at 82% 10%, rgba(56, 189, 248, 0.075), transparent 68%)`,
          }}
        />

        {/* Ultra-fine White Mecha Armor Plate Micro-Grid */}
        <div
          className="absolute inset-0"
          style={{
            backgroundImage: isLight
              ? 'linear-gradient(to right, rgba(15, 42, 82, 0.026) 1px, transparent 1px), linear-gradient(to bottom, rgba(15, 42, 82, 0.026) 1px, transparent 1px)'
              : 'linear-gradient(to right, rgba(148, 200, 255, 0.03) 1px, transparent 1px), linear-gradient(to bottom, rgba(148, 200, 255, 0.03) 1px, transparent 1px)',
            backgroundSize: '56px 56px',
          }}
        />

        {/* Restrained Starship Hull Panel Seams & Orbital Horizon Geometry */}
        <svg
          className="absolute inset-0 h-full w-full"
          viewBox="0 0 1440 900"
          preserveAspectRatio="xMidYMid slice"
          fill="none"
        >
          {/* Upper-right angled mecha armor seam */}
          <path
            d="M 960 0 L 1068 108 L 1440 108"
            stroke={seamStroke}
            strokeWidth="1"
          />
          <path
            d="M 1076 108 L 1142 108"
            stroke={accentStroke}
            strokeWidth="1.5"
            strokeLinecap="round"
          />

          {/* Lower-left subtle diagonal bulkhead bevel */}
          <path
            d="M 0 760 L 240 760 L 336 856 L 336 900"
            stroke={seamStroke}
            strokeWidth="1"
          />

          {/* Whisper-soft orbital trajectory arc */}
          <path
            d="M -120 680 Q 680 420 1560 720"
            stroke={seamStroke}
            strokeWidth="1"
            strokeDasharray="6 8"
          />

          {/* Minimal technical alignment crosshairs */}
          <g stroke={accentStroke} strokeWidth="1">
            <line x1="1064" y1="108" x2="1072" y2="108" />
            <line x1="1068" y1="104" x2="1068" y2="112" />
            <line x1="236" y1="760" x2="244" y2="760" />
            <line x1="240" y1="756" x2="240" y2="764" />
          </g>

          {/* Subtle starlight dots in dark bridge mode */}
          {!isLight && (
            <g fill="#e2e8f0">
              <circle cx="190" cy="140" r="1" opacity="0.24" />
              <circle cx="480" cy="95" r="0.8" opacity="0.18" />
              <circle cx="840" cy="180" r="0.9" opacity="0.2" />
              <circle cx="1210" cy="210" r="1.1" opacity="0.24" />
              <circle cx="1320" cy="520" r="0.8" opacity="0.18" />
              <circle cx="620" cy="740" r="0.9" opacity="0.16" />
            </g>
          )}
        </svg>
      </div>
    );
  }

  if (surfaceStyle === 'minimal') {
    return (
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-hidden"
        style={{
          background:
            theme === 'light'
              ? 'radial-gradient(ellipse 90% 55% at 50% 0%, #ffffff 0%, #f5f5f7 78%)'
              : 'radial-gradient(ellipse 85% 50% at 50% 0%, rgba(255, 255, 255, 0.035) 0%, #0b0c0e 72%)',
        }}
      />
    );
  }

  if (theme === 'light') {
    return (
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-hidden"
        style={{
          background:
            'radial-gradient(ellipse 75% 48% at 54% 18%, rgba(56, 189, 248, 0.065), transparent 68%), radial-gradient(ellipse 60% 45% at 50% 72%, rgba(96, 165, 250, 0.045), transparent 72%), #ffffff',
        }}
      />
    );
  }

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      {/* Deep space ink canvas */}
      <div
        className="absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at 50% 0%, rgba(20, 32, 62, 0.62) 0%, #07090f 72%)',
        }}
      />

      {/* Subtle pointer-reactive Antigravity spotlight */}
      <div
        className="absolute inset-0 transition-opacity duration-500"
        style={{
          background: `radial-gradient(640px circle at ${pointer.x}% ${pointer.y}%, rgba(96, 165, 250, 0.075), transparent 65%)`,
        }}
      />

      {/* Volumetric diagonal light ray */}
      <div
        className="cw-aurora-beam absolute -top-48 left-1/4 h-[700px] w-[760px] rounded-full blur-[135px]"
        style={{
          background:
            'linear-gradient(125deg, rgba(96, 165, 250, 0.30) 0%, rgba(167, 139, 250, 0.24) 45%, rgba(34, 211, 238, 0.16) 100%)',
        }}
      />

      {/* Left cool sapphire glow */}
      <div
        className="cw-aurora-a absolute -bottom-32 -left-24 h-[540px] w-[540px] rounded-full blur-[125px]"
        style={{
          background:
            'radial-gradient(circle, rgba(59, 130, 246, 0.26) 0%, rgba(37, 99, 235, 0.07) 60%, transparent 75%)',
        }}
      />

      {/* Right violet-cyan aurora */}
      <div
        className="cw-aurora-b absolute top-1/3 -right-24 h-[520px] w-[520px] rounded-full blur-[130px]"
        style={{
          background:
            'radial-gradient(circle, rgba(139, 92, 246, 0.22) 0%, rgba(6, 182, 212, 0.14) 55%, transparent 75%)',
        }}
      />

      {/* Fine ambient starlight dot lattice */}
      <div
        className="absolute inset-0 opacity-[0.04]"
        style={{
          backgroundImage:
            'radial-gradient(rgba(255,255,255,0.92) 1px, transparent 1px)',
          backgroundSize: '26px 26px',
        }}
      />
    </div>
  );
};
