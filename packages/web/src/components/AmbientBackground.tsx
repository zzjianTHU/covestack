import React, { useEffect, useState } from 'react';

interface AmbientBackgroundProps {
  theme: 'dark' | 'light';
  surfaceStyle?: 'glass' | 'minimal';
}

export const AmbientBackground: React.FC<AmbientBackgroundProps> = ({
  theme,
  surfaceStyle = 'glass',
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
