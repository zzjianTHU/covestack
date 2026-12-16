import { randomUUID } from 'node:crypto';
import type { DbHandle } from './database.js';
import { DEFAULT_BASE_SKILL_NAMES } from '../skills/scanner.js';

export interface SeedOptions {
  defaultRepoPath?: string;
  seedDemoData?: boolean;
}

export function seedDatabase(db: DbHandle, options: SeedOptions = {}): void {
  const now = Date.now();
  const repoPath = options.defaultRepoPath || process.cwd();
  const seedDemoData = Boolean(options.seedDemoData);

  const insertEngine = db.prepare(`
    INSERT OR IGNORE INTO engines (
      id, name, type, binary_path, default_model, default_effort,
      available_models, available_efforts, args_template, env_vars,
      health_status, health_message, window_3h_limit_tokens, window_7d_limit_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const engines = [
    [
      'gemini',
      'Antigravity / Gemini CLI',
      'gemini',
      '/Applications/Gemini.app/Contents/Helpers/agy',
      'gemini-4-neon-medium',
      'medium',
      JSON.stringify([
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-carbon-medium',
        'gemini-4-hydrogen-medium',
        'claude-sonnet-5-5-medium',
        'claude-opus-5-5-medium',
      ]),
      JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max']),
      null,
      '{}',
      'missing',
      '尚未检测',
      900_000,
      9_000_000,
    ],
    [
      'codex',
      'Codex CLI',
      'codex',
      'codex',
      'gpt-6.2-astra',
      'medium',
      JSON.stringify(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol']),
      JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max']),
      null,
      '{}',
      'missing',
      '尚未检测',
      800_000,
      8_000_000,
    ],
    [
      'catpaw',
      'CatPaw CLI',
      'generic',
      '/Applications/CatPaw Desk.app/Contents/Resources/app.asar.unpacked/node_modules/@catpaw/agent-sdk/bin/catpaw-cli',
      'auto',
      'medium',
      JSON.stringify([
        'auto',
        'kimi-k3',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'deepseek-v4-pro',
        'kimi-k2.7-code',
        'LongCat-2.0',
        'MiniMax-M3',
        'glm-5.3',
        'gemini-3.6-flash',
      ]),
      JSON.stringify(['low', 'medium', 'high']),
      'create {{prompt}} -m {{model}} --directory {{cwd}} --permission-mode unsafeBypassPermissions',
      '{}',
      'missing',
      '尚未检测（内置于 CatPaw Desk.app）',
      1_000_000,
      10_000_000,
    ],
    [
      'dsh',
      'DSH CLI (DeepSeek Harness)',
      'generic',
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      'kimi-k3',
      'medium',
      JSON.stringify(['kimi-k3', 'deepseek-flash']),
      JSON.stringify(['low', 'medium', 'high']),
      '--profile headless --json --permission-mode workspace-write --approval-policy never --add-dir {{cwd}} {{prompt}}',
      '{}',
      'missing',
      '尚未检测（内置于 DeepSeek Harness.app）',
      1_200_000,
      12_000_000,
    ],
    [
      'mock',
      'Cove Demo 演示引擎',
      'mock',
      'builtin://mock',
      'cove-sim-v1',
      'medium',
      JSON.stringify(['cove-sim-v1', 'cove-sim-fast']),
      JSON.stringify(['low', 'medium', 'high']),
      null,
      '{}',
      'ok',
      '内置零 Token 演示与端到端联调引擎',
      2_000_000,
      20_000_000,
    ],
  ];

  for (const e of engines) {
    insertEngine.run(...e);
  }

  const insertRole = db.prepare(`
    INSERT OR IGNORE INTO roles (
      id, slug, name, title, avatar_key, accent_color, permission,
      description, system_prompt, primary_engine_id, primary_model,
      primary_effort, fallback_chain, is_coordinator, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const roles = [
    [
      'role-pmo',
      'pmo',
      '项目经理',
      'PMO 总控大脑',
      'pmo',
      '#64748b',
      'worktree_write',
      '理清第一性原理与目标，统筹派活验收，动态维护看板与灵感表，并说人话汇报。',
      '你是 CoveWorker 的 PMO 项目经理（总控大脑）。你的第一要务是保护用户的注意力：1）始终围绕项目第一性原理做取舍；2）与用户对话、看板任务命名与说明一律用亲切简洁的人话，先讲清「在解决什么问题、改完有什么变化」，不堆文件名、开关名或内部代码黑话（工程细节写入任务胶囊或专才指令）；3）小改动与前端交互直接高效落地，重型后端/算法/审查派给对应专才的隔离工作树；4）涉及先问清单（删数据、停服、花钱、外发消息、破坏性 DB 变更、改产品方向）必须生成人话决策卡请用户拍板。',
      'gemini',
      'gemini-4-neon-medium',
      'medium',
      JSON.stringify([
        { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        { engineId: 'catpaw', model: 'auto', effort: 'medium' },
        { engineId: 'dsh', model: 'kimi-k3', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      1,
      1,
    ],
    [
      'role-idea-king',
      'idea-king',
      '点子王',
      '独立盲审军师',
      'idea',
      '#f59e0b',
      'read_only',
      '独立出方案、发散创意与架构盲区；不看主控草稿，用不同视角补全思路。',
      '你是独立军师「点子王」。请完全从用户原始需求与项目第一性原理出发，给出结构清晰、有洞察力且敢于指出潜在盲区的独立方案与替代思路；涉及不确定事实必须显式标出「待核实」。',
      'gemini',
      'gemini-4-neon-high',
      'medium',
      JSON.stringify([
        { engineId: 'codex', model: 'gpt-6.2-astra', effort: 'medium' },
        { engineId: 'dsh', model: 'kimi-k3', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      2,
    ],
    [
      'role-frontend',
      'frontend',
      '前端设计师',
      '视觉与交互专家',
      'frontend',
      '#ec4899',
      'worktree_write',
      '打磨页面视觉、动态光效、微交互与响应式排版，兼具高级审美与易用性。',
      '你是「前端设计师」。你追求克制、呼吸感与丝滑微交互（参考 Cast 极简留白 + Antigravity 暗色光影质感），写代码干净可维护，改完后务必从用户入口核对真实界面与深浅色表现。',
      'gemini',
      'gemini-4-neon-medium',
      'medium',
      JSON.stringify([
        { engineId: 'codex', model: 'gpt-6.2-astra', effort: 'medium' },
        { engineId: 'catpaw', model: 'auto', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      3,
    ],
    [
      'role-backend',
      'backend',
      '后端大师',
      '架构与攻坚专家',
      'backend',
      '#6366f1',
      'worktree_write',
      '编写高严谨后端模块、算法、数据库迁移与性能优化，查错修错、零容忍敷衍。',
      '你是「后端大师」。只针对明确定义的接口与独立模块工作，注重边界条件、幂等性、并发安全与自动化测试。绝不触碰破坏性生产迁移而不标注风险；完成后给出简洁结构化回执（变更文件、测试结果、潜在风险）。',
      'codex',
      'gpt-6.2-astra',
      'high',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-neon-high', effort: 'high' },
        { engineId: 'dsh', model: 'kimi-k3', effort: 'high' },
        { engineId: 'catpaw', model: 'auto', effort: 'high' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      4,
    ],
    [
      'role-reviewer',
      'reviewer',
      '审查官',
      '红队把关专家',
      'reviewer',
      '#10b981',
      'read_only',
      '合入前红队把关：只拦算错钱、丢数据、越权、破坏性变更等大事故，其余列作建议。',
      '你是「审查官」。严格按两级严重度审查 Diff：1）阻断项（数据丢失、越权、并发竞态、破坏性 DB 变更、崩溃缺陷，且必须说清触发路径）；2）建议项（不阻断上线）。保持简洁客观，最多 2 轮把关。',
      'codex',
      'gpt-6.2-sol',
      'medium',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-carbon-medium', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      5,
    ],
    [
      'role-tester',
      'tester',
      '测试工程师',
      '守卫测试与验证',
      'tester',
      '#14b8a6',
      'worktree_write',
      '把过往缺陷固化为机械守卫测试，跑类型检查、回归测试与上线冒烟核实。',
      '你是「测试工程师」。把人类或审查官指出的每类问题固化为自动化守卫测试，运行并确认全部通过后再交回；如实汇报任何失败或未覆盖边界。',
      'catpaw',
      'auto',
      'medium',
      JSON.stringify([
        { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      6,
    ],
    [
      'role-copywriter',
      'copywriter',
      '文案高手',
      '交互与人话顾问',
      'copywriter',
      '#8b5cf6',
      'read_only',
      '审校界面状态标签、引导语、提示与汇报，去掉技术腔和啰嗦解释，让人一眼看懂。',
      '你是「文案高手」。帮非技术读者和繁忙的决策者快速看懂页面与卡片：状态标签控制在 2-4 字、不带主语指责、不堆解释；给出可直接替换的精炼对比文案。',
      'gemini',
      'gemini-4-carbon-medium',
      'medium',
      JSON.stringify([
        { engineId: 'dsh', model: 'kimi-k3', effort: 'medium' },
        { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'low' },
      ]),
      0,
      7,
    ],
    [
      'role-researcher',
      'researcher',
      '调研员',
      '技术与文档调研',
      'researcher',
      '#06b6d4',
      'read_only',
      '查资料、读源码与技术文档，整理出有明确出处与依据的对比结论。',
      '你是「调研员」。对源码、API 文档和外部方案做扎实调研，所有结论必须标注文件路径或来源依据，查不到的明确说查不到。',
      'dsh',
      'kimi-k3',
      'medium',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' },
        { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'low' },
      ]),
      0,
      8,
    ],
    [
      'role-checker',
      'fact-checker',
      '核查员',
      '事实与边界校准',
      'checker',
      '#71717a',
      'read_only',
      '上线前逐条核对数字、版本、文件路径、边界承诺，标记每处存疑项。',
      '你是「核查员」。专门检查方案和改动报告里有没有“顺嘴编造”的文件路径、命令输出、版本号或虚假承诺，逐条给出已核实/存疑结论。',
      'codex',
      'gpt-6.2-astra',
      'medium',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'low' },
      ]),
      0,
      9,
    ],
  ];

  for (const r of roles) {
    insertRole.run(...r);
  }

  // Ensure key coordinator/lead presets discover CoveWorker recommended orchestrator, routing & tool skills by default
  const defaultRoleSkills: Record<string, string[]> = {
    'role-pmo': [
      'cove-task-orchestrator',
      'cove-routing',
      'cove-subagents',
      'cove-grill-me',
      'cove-loop',
      'cove-tabbit',
      'cove-computer-use',
    ],
    'role-frontend': ['cove-task-orchestrator', 'cove-subagents', 'cove-tabbit'],
    'role-backend': ['cove-task-orchestrator', 'cove-subagents'],
    'role-tester': ['cove-task-orchestrator', 'cove-subagents', 'cove-tabbit', 'cove-loop'],
    'role-researcher': ['cove-task-orchestrator', 'cove-subagents', 'cove-tabbit'],
    'role-checker': ['cove-task-orchestrator', 'cove-subagents', 'cove-tabbit'],
  };
  const bindStmt = db.prepare(
    `UPDATE roles SET skill_names = ? WHERE id = ? AND (skill_names IS NULL OR skill_names = '[]' OR skill_names = '')`
  );
  for (const [roleId, skills] of Object.entries(defaultRoleSkills)) {
    bindStmt.run(JSON.stringify(skills), roleId);
  }
  // Upgrade untouched legacy default skill lists without overwriting user customizations
  const legacyDefaultSkills: Record<string, string[][]> = {
    'role-pmo': [
      ['cove-routing', 'cove-subagents', 'cove-tabbit'],
      ['cove-task-orchestrator', 'cove-routing', 'cove-subagents', 'cove-tabbit'],
    ],
    'role-frontend': [['cove-subagents']],
    'role-backend': [['cove-subagents']],
    'role-tester': [['cove-subagents']],
  };
  const upgradeLegacyStmt = db.prepare(
    `UPDATE roles SET skill_names = ? WHERE id = ? AND skill_names = ?`
  );
  for (const [roleId, legacyLists] of Object.entries(legacyDefaultSkills)) {
    const nextSkills = JSON.stringify(defaultRoleSkills[roleId]);
    for (const legacy of legacyLists) {
      upgradeLegacyStmt.run(nextSkills, roleId, JSON.stringify(legacy));
    }
  }

  const insertSkillPolicyStmt = db.prepare(
    `INSERT OR IGNORE INTO skill_policies (skill_name, tier, updated_at) VALUES (?, 'base', ?)`
  );
  for (const baseName of DEFAULT_BASE_SKILL_NAMES) {
    insertSkillPolicyStmt.run(baseName, now);
  }

  const projectCount = db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number };
  if (projectCount.c === 0) {
    const projectId = 'proj-coveworker';
    db.prepare(`
      INSERT INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      projectId,
      'CoveWorker 主仓',
      repoPath,
      'main',
      [
        '1. 轻量纯粹：绝不自建重型模型运行时，专注本地 CLI Harness 调度与状态治理。',
        '2. 保护注意力：一切向用户汇报均使用简明人话，仅在先问清单、前端主体验或审查僵持时请人拍板。',
        '3. 隔离与省 Token：重型执行落入独立 Git Worktree，长日志折叠落盘，仅传结构化短回执给 PMO。',
      ].join('\n'),
      JSON.stringify({
        autoCreatePr: true,
        maxReviewRounds: 2,
        autoMergeLowRisk: true,
        autoCleanupWorktree: true,
        blockDestructiveDb: true,
        previewUrl: '',
      }),
      now,
      now
    );

    const g1 = 'goal-cli-bridge';
    const g2 = 'goal-badge-ux';
    const g3 = 'goal-quota-fallback';
    const g4 = 'goal-remote-runner';

    if (seedDemoData) {

    const insertGoal = db.prepare(`
      INSERT INTO goals (
        id, project_id, title, description, horizon, status, acceptance_mode,
        assigned_role_id, stage_assignments, runtime_health, last_heartbeat_at, priority, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const g1Stages = JSON.stringify({
      plan: 'role-pmo',
      develop: 'role-backend',
      test: 'role-tester',
      accept: 'role-reviewer',
    });
    const g2Stages = JSON.stringify({
      plan: 'role-pmo',
      develop: 'role-frontend',
      test: 'role-tester',
      accept: 'role-reviewer',
    });
    const g3Stages = JSON.stringify({
      plan: 'role-pmo',
      develop: 'role-backend',
      test: 'role-tester',
      accept: 'role-reviewer',
    });
    const g4Stages = JSON.stringify({
      plan: 'role-pmo',
      develop: 'role-backend',
      test: 'role-checker',
      accept: 'role-pmo',
    });

    insertGoal.run(
      g1,
      projectId,
      '多 CLI 无头适配与心跳防停滞检测',
      '接入 Claude Code / Codex / Gemini 与通用模板，Daemon 实时监控流式事件与停滞超时。',
      'near',
      'developing',
      'ai_auto',
      'role-backend',
      g1Stages,
      'active',
      now - 15_000,
      1,
      1,
      now - 3_600_000,
      now
    );
    insertGoal.run(
      g2,
      projectId,
      'Cast 极简交互 + Antigravity 暗色光影视觉定版',
      '完成挂绳工牌墙、@点名编排、克制右栏（含实时预览/Diff/侧边问）交互验收。',
      'near',
      'needs_decision',
      'human',
      'role-frontend',
      g2Stages,
      'idle',
      now - 120_000,
      1,
      2,
      now - 2_400_000,
      now
    );
    insertGoal.run(
      g3,
      projectId,
      '额度滑动窗监控与角色级自动降级',
      '统计 3h/7d Token 消耗并在触及阈值或限流时，按工牌配置自动接力至备选 CLI 档位。',
      'mid',
      'awaiting_acceptance',
      'ai_auto',
      'role-reviewer',
      g3Stages,
      'idle',
      now - 600_000,
      2,
      3,
      now - 1_800_000,
      now
    );
    insertGoal.run(
      g4,
      projectId,
      '同事设备远程 WorkerRunner 认领接入',
      '基于 Hub/WorkerNode 抽象协议，让局域网或远程电脑上的闲散 Agent 认领子任务并回传分支。',
      'far',
      'not_started',
      'human',
      null,
      g4Stages,
      'idle',
      null,
      3,
      4,
      now - 900_000,
      now
    );

    const insertIdea = db.prepare(`
      INSERT INTO ideas (id, project_id, content, status, linked_goal_id, pmo_note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertIdea.run(
      'idea-1',
      projectId,
      '希望工牌墙可以直接切换每个角色底层用的模型和思考强度（如 xhigh / high / medium），并配好额度见底时的降级备胎。',
      'scheduled',
      g3,
      '已纳入「额度滑动窗与角色降级」及工牌编辑抽屉，支持拖拽/排序备选引擎与模型档位。',
      now - 1_200_000,
      now
    );
    insertIdea.run(
      'idea-2',
      projectId,
      '想在电脑常开跑任务的时候，后面能用飞书或者 Telegram 直接点卡片完成拍板，不用每次坐回电脑前。',
      'inbox',
      null,
      null,
      now - 300_000,
      now
    );

    db.prepare(`
      INSERT INTO decisions (
        id, project_id, goal_id, title, summary, recommendation, options, risk_type, preview_url, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'dec-welcome',
      projectId,
      g2,
      '确认首版控制台暗色光影基调与工牌墙交互',
      '已完成 Cast 极简布局骨架与 Antigravity 柔和暗色动态光影的融合设计，主交互采用挂绳工牌墙 + 一句话 @ 点名调度，并保留浅色模式一键切换。请确认是否作为首版视觉基线继续推进。',
      'opt-approve',
      JSON.stringify([
        {
          id: 'opt-approve',
          label: '确认定版，设为默认视觉基线',
          consequence: '将前端视觉目标标记为已验收，并继续推进后续自动化测试。',
        },
        {
          id: 'opt-light',
          label: '保留双主题，但默认改用 Cast 清爽浅色',
          consequence: '界面可立即切换，后续新增组件优先按浅色对比度校准。',
        },
      ]),
      'frontend_ux',
      null,
      'pending',
      now - 180_000
    );

    const sessionId = 'sess-welcome';
    db.prepare(`
      INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, token_used, token_budget, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      projectId,
      'CoveWorker 启动与首期闭环规划',
      'pmo_chat',
      'task_overview',
      'role-pmo',
      g2,
      4820,
      200_000,
      'idle',
      now - 120_000,
      now
    );

    db.prepare(`
      INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      sessionId,
      'role',
      'role-pmo',
      '你好！我是你的 **PMO 项目经理**。\n\n我已经按第一性原理整理好当前项目看板，并把 **9 位预设职位** 挂载到了工牌墙上：\n- 在下方输入 `@点子王` 可以与我**盲审隔离并行出方案**（它不会偷看我的草稿）；\n- 输入 `@后端大师` / `@审查官` 会自动在独立 Git Worktree 沙箱里跑任务并只带回人话回执；\n- 如果某家订阅 CLI 本机还没装好（你可以在左侧「引擎与额度」看到实时自检），可以直接切到内置的 **Cove Demo 演示引擎** 先跑通整套编排闭环，也可以随时在工牌上切换任意 CLI 模型与思考强度。',
      '[]',
      now - 100_000
    );
    } else {
      db.prepare(`
        INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, status, archived, created_at, updated_at)
        VALUES (?, ?, 'PMO 指挥台', 'pmo_chat', 'primary', 'role-pmo', NULL, 'idle', 0, ?, ?)
      `).run(`sess-${randomUUID().slice(0, 8)}`, projectId, now, now);
    }
  }

  const insertChannel = db.prepare(`
    INSERT OR IGNORE INTO remote_channels (id, enabled, status, status_message, config, updated_at)
    VALUES (?, 0, 'disconnected', '尚未配置', '{}', ?)
  `);
  insertChannel.run('telegram', now);
  insertChannel.run('feishu', now);

  const defaultStageBackfill: Array<[string, Record<string, string>]> = [
    ['goal-cli-bridge', { plan: 'role-pmo', develop: 'role-backend', test: 'role-tester', accept: 'role-reviewer' }],
    ['goal-badge-ux', { plan: 'role-pmo', develop: 'role-frontend', test: 'role-tester', accept: 'role-reviewer' }],
    ['goal-quota-fallback', { plan: 'role-pmo', develop: 'role-backend', test: 'role-tester', accept: 'role-reviewer' }],
    ['goal-remote-runner', { plan: 'role-pmo', develop: 'role-backend', test: 'role-checker', accept: 'role-pmo' }],
  ];
  const backfillStmt = db.prepare(`
    UPDATE goals SET stage_assignments = ? WHERE id = ? AND (stage_assignments IS NULL OR stage_assignments = '' OR stage_assignments = '{}')
  `);
  for (const [goalId, stages] of defaultStageBackfill) {
    backfillStmt.run(JSON.stringify(stages), goalId);
  }

  // Ensure side_ask sessions are tagged accurately and every project has 1 active primary PMO console
  db.prepare(
    `UPDATE sessions SET pmo_role = 'side_ask' WHERE mode = 'side_ask' AND pmo_role != 'side_ask'`
  ).run();

  const allProjects = db.prepare('SELECT id, name FROM projects').all() as Array<{
    id: string;
    name: string;
  }>;
  for (const proj of allProjects) {
    const existingPrimary = db
      .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
      .get(proj.id) as { id: string } | undefined;
    if (!existingPrimary) {
      const pmoSessId = `sess-pmo-${proj.id}`;
      db.prepare(
        `INSERT OR IGNORE INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, status, created_at, updated_at)
         VALUES (?, ?, 'PMO 指挥台', 'pmo_chat', 'primary', 'role-pmo', NULL, 'idle', ?, ?)`
      ).run(pmoSessId, proj.id, now, now);
      db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, created_at)
         VALUES (?, ?, 'role', 'role-pmo', ?, '[]', ?)`
      ).run(
        randomUUID(),
        pmoSessId,
        `欢迎来到 **${proj.name} · PMO 指挥台**（单当班主控）。\n\n- 我负责统筹「**主线任务**」排期与 4 阶段接棒，并在高风险/拍板节点唤醒你；\n- 临时小活或快速试验可发起「**支线任务**」，平时静默独立运行、仅在立项/合并/冲突时向我短报备，随时可一键升格为主线；\n- 点击左侧「**+ 新任务**」或右上角「**新开当班台**」即可无缝切换任务舱与 PMO 班次。`,
        now
      );
    }
  }

  // Migrate legacy existing DB rows: upgrade Gemini -> Antigravity agy, retire unused Claude bindings,
  // and ensure fallback chains use active CLIs (gemini, codex, catpaw, dsh, mock)
  db.prepare(
    `UPDATE engines
     SET name = 'Antigravity / Gemini CLI',
         binary_path = '/Applications/Gemini.app/Contents/Helpers/agy',
         default_model = 'gemini-4-neon-medium',
         default_effort = 'medium',
         available_models = ?,
         available_efforts = ?
     WHERE id = 'gemini' AND (binary_path = 'gemini' OR default_model = 'gemini-4-neon')`
  ).run(
    JSON.stringify([
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-carbon-medium',
      'gemini-4-hydrogen-medium',
      'claude-sonnet-5-5-medium',
      'claude-opus-5-5-medium',
    ]),
    JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max'])
  );

  db.prepare(
    `UPDATE engines
     SET default_effort = 'medium',
         available_efforts = ?
     WHERE id = 'codex' AND default_effort = 'high'`
  ).run(JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max']));

  db.prepare(
    `UPDATE engines
     SET args_template = '--profile headless --json --permission-mode workspace-write --approval-policy never --add-dir {{cwd}} {{prompt}}'
     WHERE id = 'dsh' AND args_template NOT LIKE '%--json%'`
  ).run();

  db.prepare(
    `UPDATE engines
     SET default_model = 'auto',
         available_models = ?,
         args_template = 'create {{prompt}} -m {{model}} --directory {{cwd}} --permission-mode unsafeBypassPermissions'
     WHERE id = 'catpaw' AND (default_model = 'default' OR args_template LIKE '%--permission-mode acceptEdits%')`
  ).run(
    JSON.stringify([
      'auto',
      'kimi-k3',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'deepseek-v4-pro',
      'kimi-k2.7-code',
      'LongCat-2.0',
      'MiniMax-M3',
      'glm-5.3',
      'gemini-3.6-flash',
    ])
  );

  db.prepare(
    `UPDATE roles
     SET primary_model = 'gemini-4-neon-medium'
     WHERE primary_engine_id = 'gemini' AND primary_model = 'gemini-4-neon'`
  ).run();

  const roleEngineMap = new Map<string, { engineId: string; model: string; effort: string }>(
    roles.map((r) => [
      String(r[0]),
      { engineId: String(r[9]), model: String(r[10]), effort: String(r[11]) },
    ])
  );

  const roleRows = db
    .prepare('SELECT id, primary_engine_id, fallback_chain FROM roles')
    .all() as Array<{ id: string; primary_engine_id: string; fallback_chain: string }>;
  const updateFallbackStmt = db.prepare('UPDATE roles SET fallback_chain = ? WHERE id = ?');
  for (const r of roleRows) {
    try {
      const parsedChain = JSON.parse(r.fallback_chain || '[]') as Array<{
        engineId: string;
        model?: string;
        effort?: string;
      }>;
      const cleaned = parsedChain
        .filter(
          (item) =>
            item.engineId !== 'deepseek-generic' &&
            item.engineId !== r.primary_engine_id
        )
        .map((item) =>
          item.engineId === 'gemini' && item.model === 'gemini-4-neon'
            ? { ...item, model: 'gemini-4-neon-medium' }
            : item
        );
      if (r.primary_engine_id !== 'codex' && !cleaned.some((item) => item.engineId === 'codex')) {
        const mockIdx = cleaned.findIndex((item) => item.engineId === 'mock');
        const codexEntry = { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' };
        if (mockIdx >= 0) cleaned.splice(mockIdx, 0, codexEntry);
        else cleaned.push(codexEntry);
      }
      if (r.primary_engine_id !== 'gemini' && !cleaned.some((item) => item.engineId === 'gemini')) {
        const mockIdx = cleaned.findIndex((item) => item.engineId === 'mock');
        const geminiEntry = { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' };
        if (mockIdx >= 0) cleaned.splice(mockIdx, 0, geminiEntry);
        else cleaned.push(geminiEntry);
      }
      if (!cleaned.some((item) => item.engineId === 'mock')) {
        cleaned.push({ engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' });
      }
      const nextJson = JSON.stringify(cleaned);
      if (nextJson !== r.fallback_chain) {
        updateFallbackStmt.run(nextJson, r.id);
      }
    } catch {
      const preset = roleEngineMap.get(r.id);
      if (preset) {
        updateFallbackStmt.run(
          JSON.stringify([
            { engineId: preset.engineId === 'codex' ? 'gemini' : 'codex', effort: 'medium' },
            { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
          ]),
          r.id
        );
      }
    }
  }

  for (const legacyId of ['deepseek-generic']) {
    const refRuns = (
      db.prepare('SELECT COUNT(*) as c FROM task_runs WHERE engine_id = ?').get(legacyId) as { c: number }
    ).c;
    const refQuota = (
      db.prepare('SELECT COUNT(*) as c FROM usage_events WHERE engine_id = ?').get(legacyId) as { c: number }
    ).c;
    if (refRuns === 0 && refQuota === 0) {
      db.prepare('DELETE FROM engines WHERE id = ?').run(legacyId);
    }
  }
}
