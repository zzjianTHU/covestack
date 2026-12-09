import type { Role } from '@coveworker/shared';

export interface RoleVisual {
  avatarKey: string;
  accentColor: string;
  fallbackName: string;
}

const PRESET_ROLE_VISUALS: Record<string, RoleVisual> = {
  'role-pmo': { avatarKey: 'pmo', accentColor: '#64748b', fallbackName: '项目经理' },
  'role-idea-king': { avatarKey: 'idea', accentColor: '#f59e0b', fallbackName: '点子王' },
  'role-idea': { avatarKey: 'idea', accentColor: '#f59e0b', fallbackName: '点子王' },
  'role-frontend': { avatarKey: 'frontend', accentColor: '#ec4899', fallbackName: '前端设计师' },
  'role-backend': { avatarKey: 'backend', accentColor: '#6366f1', fallbackName: '后端大师' },
  'role-reviewer': { avatarKey: 'reviewer', accentColor: '#10b981', fallbackName: '审查官' },
  'role-tester': { avatarKey: 'tester', accentColor: '#14b8a6', fallbackName: '测试工程师' },
  'role-copywriter': { avatarKey: 'copywriter', accentColor: '#8b5cf6', fallbackName: '文案高手' },
  'role-researcher': { avatarKey: 'researcher', accentColor: '#06b6d4', fallbackName: '调研员' },
  'role-checker': { avatarKey: 'checker', accentColor: '#71717a', fallbackName: '核查员' },
};

export function resolveRoleVisual(
  roleId: string | null | undefined,
  roles?: Role[]
): RoleVisual {
  if (roleId && roles?.length) {
    const matched = roles.find((r) => r.id === roleId);
    if (matched) {
      return {
        avatarKey: matched.avatarKey,
        accentColor: matched.accentColor,
        fallbackName: matched.name,
      };
    }
  }
  if (roleId && PRESET_ROLE_VISUALS[roleId]) {
    return PRESET_ROLE_VISUALS[roleId];
  }
  return {
    avatarKey: 'backend',
    accentColor: '#6366f1',
    fallbackName: 'Genie',
  };
}
