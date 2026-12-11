import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Info } from 'lucide-react';

interface InfoTooltipProps {
  content: React.ReactNode;
  label?: string;
  className?: string;
}

export const InfoTooltip: React.FC<InfoTooltipProps> = ({
  content,
  label = '查看详情',
  className = '',
}) => {
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean } | null>(null);

  const show = () => {
    const el = triggerRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const above = rect.top > 120;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - 292));
    const top = above ? rect.top - 8 : rect.bottom + 8;
    setPos({ left, top, above });
  };

  const hide = () => setPos(null);

  return (
    <>
      <span
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={show}
        onMouseLeave={hide}
        onFocus={show}
        onBlur={hide}
        className={`inline-flex h-4 w-4 shrink-0 cursor-default items-center justify-center rounded-full text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] focus:outline-none ${className}`}
      >
        <Info className="h-3.5 w-3.5" />
      </span>

      {pos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="tooltip"
            style={{
              left: pos.left,
              top: pos.top,
              transform: pos.above ? 'translateY(-100%)' : undefined,
            }}
            className="cw-popover pointer-events-none fixed z-[80] w-max max-w-[280px] rounded-xl px-3 py-2 text-[11px] leading-relaxed text-[var(--cw-text-muted)] shadow-xl"
          >
            {content}
          </div>,
          document.body
        )}
    </>
  );
};
