import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface GlassSelectOption {
  value: string;
  label: string;
  hint?: string;
  group?: string;
  subLabel?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: string;
  dotColor?: string;
}

interface GlassSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: GlassSelectOption[];
  placeholder?: string;
  placement?: 'bottom' | 'top';
  size?: 'sm' | 'md';
  variant?: 'glass' | 'ghost';
  className?: string;
  menuMinWidth?: number;
  ariaLabel?: string;
}

export const GlassSelect: React.FC<GlassSelectProps> = ({
  value,
  onChange,
  options,
  placeholder = '请选择',
  placement = 'bottom',
  size = 'md',
  variant = 'glass',
  className = '',
  menuMinWidth,
  ariaLabel,
}) => {
  const [open, setOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [coords, setCoords] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
  } | null>(null);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value);

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.max(rect.width, menuMinWidth || 180);
    const left = Math.min(rect.left, window.innerWidth - width - 12);

    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const effectivePlacement =
      placement === 'top' || (spaceBelow < 220 && spaceAbove > spaceBelow) ? 'top' : 'bottom';

    if (effectivePlacement === 'top') {
      setCoords({
        left: Math.max(12, left),
        bottom: window.innerHeight - rect.top + 6,
        width,
      });
    } else {
      setCoords({
        left: Math.max(12, left),
        top: rect.bottom + 6,
        width,
      });
    }
  };

  useLayoutEffect(() => {
    if (open) {
      updatePosition();
      const idx = Math.max(
        0,
        options.findIndex((o) => o.value === value)
      );
      setHighlightIdx(idx);
    }
  }, [open, value, options.length]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const handleScrollOrResize = () => updatePosition();
    window.addEventListener('mousedown', handleOutside);
    window.addEventListener('resize', handleScrollOrResize);
    window.addEventListener('scroll', handleScrollOrResize, true);
    return () => {
      window.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [open]);

  const triggerBase =
    variant === 'ghost'
      ? 'hover:bg-[var(--cw-surface-hover)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)] rounded-lg'
      : 'border border-[var(--cw-border)] bg-[var(--cw-surface)] hover:border-[var(--cw-border-strong)] text-[var(--cw-text)] rounded-xl shadow-xs';

  const paddingCls = size === 'sm' ? 'px-2 py-1 text-[11px]' : 'px-3 py-2 text-xs';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            setOpen(true);
            return;
          }
          if (!open) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setHighlightIdx((i) => (i + 1) % Math.max(1, options.length));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHighlightIdx((i) => (i - 1 + options.length) % Math.max(1, options.length));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const pick = options[highlightIdx];
            if (pick) {
              onChange(pick.value);
              setOpen(false);
            }
          } else if (e.key === 'Escape') {
            e.preventDefault();
            setOpen(false);
          }
        }}
        className={`inline-flex items-center justify-between gap-1.5 outline-none transition ${triggerBase} ${paddingCls} ${className}`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {selected?.dotColor && (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: selected.dotColor }}
            />
          )}
          {selected?.icon && <span className="shrink-0">{selected.icon}</span>}
          <span className="truncate font-medium">
            {selected?.label ?? placeholder}
          </span>
        </span>
        <ChevronDown
          className={`h-3 w-3 shrink-0 text-[var(--cw-text-faint)] transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            className="cw-popover cw-modal-pop fixed z-[9999] max-h-72 overflow-y-auto rounded-xl p-1.5 shadow-2xl"
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              minWidth: coords.width,
              maxWidth: 'calc(100vw - 24px)',
            }}
          >
            {options.length === 0 ? (
              <div className="px-3 py-2 text-[11px] text-[var(--cw-text-faint)]">暂无可选项</div>
            ) : (
              options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isActive = idx === highlightIdx;
                const showGroupHeader =
                  Boolean(opt.group) && opt.group !== options[idx - 1]?.group;
                return (
                  <React.Fragment key={opt.value}>
                    {showGroupHeader && (
                      <div
                        className={`px-2.5 pb-1 text-[10.5px] font-medium text-[var(--cw-text-faint)] select-none ${
                          idx > 0 ? 'mt-1.5 border-t border-[var(--cw-border)] pt-2' : 'pt-1'
                        }`}
                      >
                        {opt.group}
                      </div>
                    )}
                    <button
                      type="button"
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onClick={() => {
                        onChange(opt.value);
                        setOpen(false);
                      }}
                      className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition ${
                        isSelected
                          ? 'bg-blue-500/12 text-[var(--cw-text)]'
                          : isActive
                            ? 'bg-[var(--cw-surface-hover)] text-[var(--cw-text)]'
                            : 'text-[var(--cw-text-muted)]'
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        {opt.dotColor && (
                          <span
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: opt.dotColor }}
                          />
                        )}
                        {opt.icon && <span className="shrink-0">{opt.icon}</span>}
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-baseline gap-1.5">
                            <span className="truncate font-medium text-[var(--cw-text)]">
                              {opt.label}
                            </span>
                            {opt.hint && (
                              <span className="truncate text-[10.5px] font-normal text-[var(--cw-text-faint)]">
                                {opt.hint}
                              </span>
                            )}
                          </div>
                          {opt.subLabel && (
                            <div className="mt-0.5 truncate text-[10px] text-[var(--cw-text-faint)]">
                              {opt.subLabel}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {opt.badge && (
                          <span className="rounded bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)]">
                            {opt.badge}
                          </span>
                        )}
                        {isSelected && <Check className="h-3.5 w-3.5 text-blue-500" />}
                      </div>
                    </button>
                  </React.Fragment>
                );
              })
            )}
          </div>,
          document.body
        )}
    </>
  );
};
