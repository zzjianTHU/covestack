import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  ClipboardCheck,
  FlaskConical,
  Layers,
  Loader2,
} from 'lucide-react';
import type { Goal } from '@coveworker/shared';

interface GoalStatusIconProps {
  goal: Goal;
  isWorking?: boolean;
  size?: 'sm' | 'md';
}

export const GoalStatusIcon: React.FC<GoalStatusIconProps> = ({
  goal,
  isWorking = false,
  size = 'sm',
}) => {
  const boxCls = size === 'md' ? 'h-7 w-7 rounded-xl' : 'h-[18px] w-[18px] rounded-md';
  const iconCls = size === 'md' ? 'h-3.5 w-3.5' : 'h-3 w-3';

  if (goal.status === 'done') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center bg-emerald-500/14 text-emerald-400 ${boxCls}`}
      >
        <CheckCircle2 className={iconCls} strokeWidth={2} />
      </span>
    );
  }

  if (goal.runtimeHealth === 'stalled' || goal.status === 'needs_decision') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center bg-amber-500/16 text-amber-400 ${boxCls}`}
      >
        <AlertTriangle className={iconCls} strokeWidth={2} />
      </span>
    );
  }

  if (isWorking || goal.runtimeHealth === 'active') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center bg-emerald-500/16 text-emerald-400 ${boxCls}`}
      >
        <Loader2 className={`${iconCls} animate-spin`} strokeWidth={2.2} />
      </span>
    );
  }

  if (goal.status === 'awaiting_acceptance') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center bg-violet-500/15 text-violet-400 ${boxCls}`}
      >
        <ClipboardCheck className={iconCls} strokeWidth={2} />
      </span>
    );
  }

  if (goal.status === 'testing' || goal.status === 'awaiting_test') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center bg-cyan-500/15 text-cyan-400 ${boxCls}`}
      >
        <FlaskConical className={iconCls} strokeWidth={2} />
      </span>
    );
  }

  if (goal.status === 'developing') {
    return (
      <span
        className={`inline-flex shrink-0 items-center justify-center bg-blue-500/15 text-blue-400 ${boxCls}`}
      >
        <Layers className={iconCls} strokeWidth={2} />
      </span>
    );
  }

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center bg-[var(--cw-surface-hover)] text-[var(--cw-text-faint)] ${boxCls}`}
    >
      <CircleDashed className={iconCls} strokeWidth={1.9} />
    </span>
  );
};
