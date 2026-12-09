import React from 'react';

interface AmbientBackgroundProps {
  theme: 'dark' | 'light';
}

export const AmbientBackground: React.FC<AmbientBackgroundProps> = ({ theme }) => {
  if (theme === 'light') {
    return (
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 overflow-hidden"
        style={{
          background:
            'radial-gradient(ellipse 90% 55% at 50% 0%, #ffffff 0%, #f5f5f7 78%)',
        }}
      />
    );
  }

  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={{
        background:
          'radial-gradient(ellipse 85% 50% at 50% 0%, rgba(255, 255, 255, 0.035) 0%, #0b0c0e 72%)',
      }}
    />
  );
};
