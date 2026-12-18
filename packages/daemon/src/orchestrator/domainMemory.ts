import fs from 'node:fs';
import path from 'node:path';
import type { MemoryDomain, ProjectDomainMemory } from '@coveworker/shared';
import type { DbHandle } from '../db/database.js';

export const MEMORY_DOMAINS: readonly MemoryDomain[] = [
  'frontend',
  'backend',
  'qa',
  'infra',
  'general',
] as const;

export const DOMAIN_MEMORY_LABELS: Record<MemoryDomain, string> = {
  frontend: '前端地图',
  backend: '后端地图',
  qa: '测试与验收地图',
  infra: '部署与基建地图',
  general: '项目通用地图',
};

// Hard server-side caps to prevent context bloat across long-running projects.
const MAX_ARCHITECTURE_CHARS = 1200;
const MAX_KEY_FILES = 20;
const MAX_KEY_FILE_CHARS = 160;
const MAX_VERIFIED_COMMANDS = 8;
const MAX_COMMAND_CHARS = 200;
const MAX_PITFALLS = 12;
const MAX_PITFALL_CHARS = 180;
const MAX_RENDERED_PROMPT_CHARS = 2800;

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string')
      : [];
  } catch {
    return [];
  }
}

function sanitizeStringList(items: string[], maxItems: number, maxItemChars: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const cleaned = String(raw || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxItemChars);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeArchitecture(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_ARCHITECTURE_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_ARCHITECTURE_CHARS - 1).trimEnd()}…`;
}

export function mapDomainMemoryRow(row: Record<string, unknown>): ProjectDomainMemory {
  return {
    projectId: String(row.project_id),
    domain: String(row.domain) as MemoryDomain,
    architecture: String(row.architecture ?? ''),
    keyFiles: parseStringArray(row.key_files),
    verifiedCommands: parseStringArray(row.verified_commands),
    pitfalls: parseStringArray(row.pitfalls),
    updatedBySessionId: (row.updated_by_session_id as string | null) ?? null,
    updatedByRole: (row.updated_by_role as string | null) ?? null,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function isDomainMemoryNonEmpty(mem: ProjectDomainMemory | null | undefined): boolean {
  if (!mem) return false;
  return Boolean(
    mem.architecture.trim() ||
      mem.keyFiles.length > 0 ||
      mem.verifiedCommands.length > 0 ||
      mem.pitfalls.length > 0
  );
}

export function listProjectDomainMemories(
  db: DbHandle,
  projectId: string
): ProjectDomainMemory[] {
  const rows = db
    .prepare(
      `SELECT * FROM project_domain_memories
       WHERE project_id = ?
       ORDER BY updated_at DESC`
    )
    .all(projectId) as Record<string, unknown>[];
  return rows.map(mapDomainMemoryRow);
}

export function getProjectDomainMemory(
  db: DbHandle,
  projectId: string,
  domain: MemoryDomain
): ProjectDomainMemory | null {
  const row = db
    .prepare(
      `SELECT * FROM project_domain_memories
       WHERE project_id = ? AND domain = ?`
    )
    .get(projectId, domain) as Record<string, unknown> | undefined;
  return row ? mapDomainMemoryRow(row) : null;
}

export interface UpsertDomainMemoryInput {
  architecture?: string;
  keyFiles?: string[];
  verifiedCommands?: string[];
  pitfalls?: string[];
  updatedBySessionId?: string | null;
  updatedByRole?: string | null;
}

export function upsertProjectDomainMemory(
  db: DbHandle,
  projectId: string,
  domain: MemoryDomain,
  input: UpsertDomainMemoryInput
): ProjectDomainMemory {
  const existing = getProjectDomainMemory(db, projectId, domain);
  const now = Date.now();

  const architecture =
    input.architecture !== undefined
      ? sanitizeArchitecture(input.architecture)
      : existing?.architecture ?? '';
  const keyFiles =
    input.keyFiles !== undefined
      ? sanitizeStringList(input.keyFiles, MAX_KEY_FILES, MAX_KEY_FILE_CHARS)
      : existing?.keyFiles ?? [];
  const verifiedCommands =
    input.verifiedCommands !== undefined
      ? sanitizeStringList(input.verifiedCommands, MAX_VERIFIED_COMMANDS, MAX_COMMAND_CHARS)
      : existing?.verifiedCommands ?? [];
  const pitfalls =
    input.pitfalls !== undefined
      ? sanitizeStringList(input.pitfalls, MAX_PITFALLS, MAX_PITFALL_CHARS)
      : existing?.pitfalls ?? [];

  db.prepare(
    `INSERT INTO project_domain_memories (
       project_id, domain, architecture, key_files, verified_commands, pitfalls,
       updated_by_session_id, updated_by_role, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, domain) DO UPDATE SET
       architecture = excluded.architecture,
       key_files = excluded.key_files,
       verified_commands = excluded.verified_commands,
       pitfalls = excluded.pitfalls,
       updated_by_session_id = excluded.updated_by_session_id,
       updated_by_role = excluded.updated_by_role,
       updated_at = excluded.updated_at`
  ).run(
    projectId,
    domain,
    architecture,
    JSON.stringify(keyFiles),
    JSON.stringify(verifiedCommands),
    JSON.stringify(pitfalls),
    input.updatedBySessionId ?? existing?.updatedBySessionId ?? null,
    input.updatedByRole ?? existing?.updatedByRole ?? null,
    now
  );

  return getProjectDomainMemory(db, projectId, domain)!;
}

export function deleteProjectDomainMemory(
  db: DbHandle,
  projectId: string,
  domain: MemoryDomain
): boolean {
  const res = db
    .prepare('DELETE FROM project_domain_memories WHERE project_id = ? AND domain = ?')
    .run(projectId, domain);
  return Number(res.changes) > 0;
}

/**
 * Blind-review / independent-audit roles must stay insulated from developer-authored
 * domain memory cards (architecture notes, pitfalls) so their judgment stays unbiased
 * even if invoked directly without explicit `contextMode: "isolated"`.
 */
export function isBlindReviewRole(roleSlug: string | null | undefined): boolean {
  const slug = (roleSlug || '').trim().toLowerCase();
  if (!slug) return false;
  return /^(?:reviewer|idea-king|fact-checker|checker|auditor)$|(?:^|[-_])(?:review|audit|blind|idea[-_]?king|fact[-_]?check)(?:$|[-_])/.test(
    slug
  );
}

/**
 * Map a specialist role slug to its primary project memory domain.
 * Returns `null` for coordinators (PMO) and blind-review roles (`reviewer`, `idea-king`, `fact-checker`).
 */
export function resolveMemoryDomainForRole(
  roleSlug: string | null | undefined,
  isCoordinator = false
): MemoryDomain | null {
  if (isCoordinator) return null;
  const slug = (roleSlug || '').trim().toLowerCase();
  if (!slug || slug === 'pmo' || slug === 'coordinator') return null;
  if (isBlindReviewRole(slug)) return null;
  if (/(?:front|ui|ux|design|web|css|react|vue)/.test(slug)) return 'frontend';
  if (/(?:back|server|api|db|data|daemon|node|rust|go|python)/.test(slug)) return 'backend';
  if (/(?:test|qa|verify)/.test(slug)) return 'qa';
  if (/(?:ops|devops|infra|deploy|ci|cd|sre|cloud)/.test(slug)) return 'infra';
  return 'general';
}

function isKeyFilePresentInWorkspace(cwd: string, entry: string): boolean {
  // Support entries formatted as "path/to/file.ts：说明" or bare "path/to/file.ts"
  const rawPath = entry.split(/[：:\s(（]/)[0]?.trim();
  if (!rawPath) return false;
  // Don't drop globs or directory shorthand descriptions that aren't literal file paths
  if (rawPath.includes('*') || rawPath.includes('{')) return true;
  try {
    const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    return fs.existsSync(resolved);
  } catch {
    return true;
  }
}

function formatMemoryAge(updatedAt: number): string {
  if (!updatedAt) return '刚建立';
  const diffMin = Math.max(0, Math.floor((Date.now() - updatedAt) / 60_000));
  if (diffMin < 60) return `${Math.max(1, diffMin)} 分钟前更新`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前更新`;
  return `${Math.floor(diffHr / 24)} 天前更新`;
}

/**
 * Build a compact, freshness-checked cold-start domain memory prompt block.
 * - For specialists: injects only their matched domain card (and auto-filters dead keyFiles against `cwd`).
 * - For coordinators (PMO): injects only a 1-line index of populated domains so PMO can inspect on demand.
 */
export function buildDomainMemoryPromptBlock(
  db: DbHandle,
  params: {
    projectId: string;
    roleSlug?: string | null;
    isCoordinator?: boolean;
    cwd?: string | null;
  }
): string {
  if (params.isCoordinator) {
    const populated = listProjectDomainMemories(db, params.projectId)
      .filter(isDomainMemoryNonEmpty)
      .map((m) => m.domain);
    if (populated.length === 0) return '';
    return `[项目领域记忆卡索引] 已沉淀：${populated.join(', ')}（专才首轮会自动按领域加载；如需查阅请按需调用 context_read(scope="domain", domain=...)）。`;
  }

  const domain = resolveMemoryDomainForRole(params.roleSlug, false);
  if (!domain) return '';

  const mem = getProjectDomainMemory(db, params.projectId, domain);
  if (!isDomainMemoryNonEmpty(mem) || !mem) return '';

  const liveKeyFiles =
    params.cwd && mem.keyFiles.length > 0
      ? mem.keyFiles.filter((f) => isKeyFilePresentInWorkspace(params.cwd!, f))
      : mem.keyFiles;
  const prunedCount = mem.keyFiles.length - liveKeyFiles.length;

  const lines: string[] = [
    `[项目领域记忆卡 · ${DOMAIN_MEMORY_LABELS[domain]} (${domain}) · ${formatMemoryAge(mem.updatedAt)}]`,
    '（仅作冷启动导航索引，动手前请以当前工作区实际代码为准；仅当新摸清跨任务复用的核心入口/验证命令/真实坑点，或发现卡片过时时，再顺手调 context_publish(scope="domain", domain="' +
      domain +
      '") 更新）',
  ];

  if (mem.architecture.trim()) {
    lines.push(`- 架构与目录：${mem.architecture.trim()}`);
  }
  if (liveKeyFiles.length > 0) {
    lines.push(`- 核心文件地图：\n${liveKeyFiles.map((f) => `  - ${f}`).join('\n')}`);
  }
  if (prunedCount > 0) {
    lines.push(`- 提示：已自动过滤 ${prunedCount} 条当前工作区不存在的旧路径，若结构已重构可顺手更新卡片。`);
  }
  if (mem.verifiedCommands.length > 0) {
    lines.push(`- 已验证命令：${mem.verifiedCommands.join(' ; ')}`);
  }
  if (mem.pitfalls.length > 0) {
    lines.push(`- 踩坑与约束：\n${mem.pitfalls.map((p) => `  - ${p}`).join('\n')}`);
  }

  const rendered = lines.join('\n');
  if (rendered.length <= MAX_RENDERED_PROMPT_CHARS) return rendered;
  return `${rendered.slice(0, MAX_RENDERED_PROMPT_CHARS - 1).trimEnd()}…`;
}
