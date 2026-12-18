import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../src/db/database.js';
import {
  buildDomainMemoryPromptBlock,
  deleteProjectDomainMemory,
  isBlindReviewRole,
  listProjectDomainMemories,
  resolveMemoryDomainForRole,
  upsertProjectDomainMemory,
} from '../src/orchestrator/domainMemory.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Project Domain Memory Cards', () => {
  it('maps specialist roles to their domain and exempts coordinators and blind-review roles', () => {
    expect(resolveMemoryDomainForRole('frontend', false)).toBe('frontend');
    expect(resolveMemoryDomainForRole('backend', false)).toBe('backend');
    expect(resolveMemoryDomainForRole('tester', false)).toBe('qa');
    expect(resolveMemoryDomainForRole('devops', false)).toBe('infra');
    expect(resolveMemoryDomainForRole('researcher', false)).toBe('general');
    expect(resolveMemoryDomainForRole('pmo', true)).toBeNull();
    expect(resolveMemoryDomainForRole('frontend', true)).toBeNull();

    // Blind-review roles stay insulated from developer-authored domain cards
    expect(isBlindReviewRole('reviewer')).toBe(true);
    expect(isBlindReviewRole('idea-king')).toBe(true);
    expect(isBlindReviewRole('fact-checker')).toBe(true);
    expect(isBlindReviewRole('frontend')).toBe(false);
    expect(isBlindReviewRole('tester')).toBe(false);
    expect(resolveMemoryDomainForRole('reviewer', false)).toBeNull();
    expect(resolveMemoryDomainForRole('idea-king', false)).toBeNull();
    expect(resolveMemoryDomainForRole('fact-checker', false)).toBeNull();
  });

  it('enforces hard size caps and deduplication to prevent context bloat', () => {
    const dir = makeTempDir('cove-dom-mem-');
    const db = createDatabase(path.join(dir, 'test.db'));
    try {
      const now = Date.now();
      db.prepare(
        `INSERT INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
         VALUES ('proj-1', 'Test', ?, 'main', '', '{}', ?, ?)`
      ).run(dir, now, now);

      const saved = upsertProjectDomainMemory(db, 'proj-1', 'frontend', {
        architecture: 'A'.repeat(2500),
        keyFiles: Array.from({ length: 30 }, (_, i) => `src/file-${i % 25}.ts`),
        verifiedCommands: Array.from({ length: 15 }, (_, i) => `npm run cmd-${i}`),
        pitfalls: Array.from({ length: 20 }, (_, i) => `pitfall-${i}`),
      });

      expect(saved.architecture.length).toBeLessThanOrEqual(1200);
      expect(saved.keyFiles.length).toBe(20);
      expect(saved.verifiedCommands.length).toBe(8);
      expect(saved.pitfalls.length).toBe(12);
    } finally {
      db.close();
    }
  });

  it('auto-prunes deleted keyFiles against cwd on injection and gives PMO only a 1-line index', () => {
    const dir = makeTempDir('cove-dom-mem-cwd-');
    const repoDir = makeTempDir('cove-dom-mem-repo-');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src/alive.ts'), 'export const ok = true;\n');

    const db = createDatabase(path.join(dir, 'test.db'));
    try {
      const now = Date.now();
      db.prepare(
        `INSERT INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
         VALUES ('proj-1', 'Test', ?, 'main', '', '{}', ?, ?)`
      ).run(repoDir, now, now);

      // Empty project produces zero overhead
      expect(
        buildDomainMemoryPromptBlock(db, {
          projectId: 'proj-1',
          roleSlug: 'frontend',
          isCoordinator: false,
          cwd: repoDir,
        })
      ).toBe('');

      upsertProjectDomainMemory(db, 'proj-1', 'frontend', {
        architecture: 'React 19 + Zustand',
        keyFiles: ['src/alive.ts：活跃入口', 'src/deleted.ts：已删除旧文件'],
        verifiedCommands: ['npm run typecheck'],
        pitfalls: ['沙箱内 rg 不可用，请改用 grep'],
      });

      const fePrompt = buildDomainMemoryPromptBlock(db, {
        projectId: 'proj-1',
        roleSlug: 'frontend',
        isCoordinator: false,
        cwd: repoDir,
      });
      expect(fePrompt).toContain('src/alive.ts：活跃入口');
      expect(fePrompt).not.toContain('src/deleted.ts');
      expect(fePrompt).toContain('已自动过滤 1 条当前工作区不存在的旧路径');
      expect(fePrompt).toContain('沙箱内 rg 不可用');
      expect(fePrompt.length).toBeLessThanOrEqual(2800);

      // Backend specialist does NOT receive frontend map
      const bePrompt = buildDomainMemoryPromptBlock(db, {
        projectId: 'proj-1',
        roleSlug: 'backend',
        isCoordinator: false,
        cwd: repoDir,
      });
      expect(bePrompt).toBe('');

      // Coordinator (PMO) only receives a 1-line index, never the full card
      const pmoPrompt = buildDomainMemoryPromptBlock(db, {
        projectId: 'proj-1',
        roleSlug: 'pmo',
        isCoordinator: true,
        cwd: repoDir,
      });
      expect(pmoPrompt).toContain('已沉淀：frontend');
      expect(pmoPrompt).not.toContain('src/alive.ts');

      // Even when qa & general cards exist, blind-review roles receive zero domain memory
      upsertProjectDomainMemory(db, 'proj-1', 'qa', {
        architecture: 'QA setup',
        pitfalls: ['subjective note'],
      });
      upsertProjectDomainMemory(db, 'proj-1', 'general', {
        architecture: 'General overview',
      });
      for (const blindSlug of ['reviewer', 'idea-king', 'fact-checker']) {
        expect(
          buildDomainMemoryPromptBlock(db, {
            projectId: 'proj-1',
            roleSlug: blindSlug,
            isCoordinator: false,
            cwd: repoDir,
          })
        ).toBe('');
      }
      // Regular QA tester still receives qa card
      expect(
        buildDomainMemoryPromptBlock(db, {
          projectId: 'proj-1',
          roleSlug: 'tester',
          isCoordinator: false,
          cwd: repoDir,
        })
      ).toContain('QA setup');

      expect(listProjectDomainMemories(db, 'proj-1')).toHaveLength(3);
      expect(deleteProjectDomainMemory(db, 'proj-1', 'frontend')).toBe(true);
      expect(listProjectDomainMemories(db, 'proj-1')).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});
