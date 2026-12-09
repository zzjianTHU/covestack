export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS engines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  binary_path TEXT NOT NULL,
  default_model TEXT NOT NULL,
  default_effort TEXT NOT NULL,
  available_models TEXT NOT NULL DEFAULT '[]',
  available_efforts TEXT NOT NULL DEFAULT '["low","medium","high"]',
  args_template TEXT,
  env_vars TEXT NOT NULL DEFAULT '{}',
  health_status TEXT NOT NULL DEFAULT 'missing',
  health_message TEXT NOT NULL DEFAULT '',
  fix_hint TEXT,
  version TEXT,
  window_3h_limit_tokens INTEGER NOT NULL DEFAULT 500000,
  window_7d_limit_tokens INTEGER NOT NULL DEFAULT 5000000,
  cooldown_until INTEGER,
  last_checked_at INTEGER
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  avatar_key TEXT NOT NULL,
  accent_color TEXT NOT NULL,
  permission TEXT NOT NULL,
  description TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  primary_engine_id TEXT NOT NULL,
  primary_model TEXT NOT NULL,
  primary_effort TEXT NOT NULL,
  fallback_chain TEXT NOT NULL DEFAULT '[]',
  skill_names TEXT NOT NULL DEFAULT '[]',
  is_coordinator INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  first_principles TEXT NOT NULL DEFAULT '',
  delivery_profile TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  horizon TEXT NOT NULL DEFAULT 'near',
  status TEXT NOT NULL DEFAULT 'not_started',
  track TEXT NOT NULL DEFAULT 'main',
  parent_goal_id TEXT,
  acceptance_mode TEXT NOT NULL DEFAULT 'ai_auto',
  assigned_role_id TEXT,
  stage_assignments TEXT NOT NULL DEFAULT '{}',
  stale_stages TEXT NOT NULL DEFAULT '[]',
  deliverables TEXT NOT NULL DEFAULT '[]',
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  checkpoints TEXT NOT NULL DEFAULT '[]',
  assessment TEXT,
  active_run_id TEXT,
  runtime_health TEXT NOT NULL DEFAULT 'idle',
  last_heartbeat_at INTEGER,
  worktree_id TEXT,
  pr_url TEXT,
  priority INTEGER NOT NULL DEFAULT 3,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'inbox',
  linked_goal_id TEXT,
  pmo_note TEXT,
  conflict_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  risk_type TEXT NOT NULL DEFAULT 'normal',
  diff_preview TEXT,
  preview_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  resolution_note TEXT,
  resolved_option_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS worktrees (
  head_commit_sha TEXT,
  base_commit_sha TEXT,
  exec_node_id TEXT,
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  branch_name TEXT NOT NULL,
  path TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  snapshot_path TEXT,
  created_at INTEGER NOT NULL,
  cleaned_at INTEGER,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sessions (
  head_commit_sha TEXT,
  base_commit_sha TEXT,
  exec_node_id TEXT,
  published_agent_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'private',
  initiator_name TEXT,
  initiator_member_id TEXT,
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'pmo_chat',
  pmo_role TEXT NOT NULL DEFAULT 'task_overview',
  role_id TEXT NOT NULL,
  goal_id TEXT,
  external_session_id TEXT,
  worktree_id TEXT,
  token_used INTEGER NOT NULL DEFAULT 0,
  token_budget INTEGER NOT NULL DEFAULT 200000,
  compaction_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle',
  archived INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT,
  spawn_depth INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_context_capsules (
  goal_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  facts_layer TEXT NOT NULL DEFAULT '',
  handoff_layer TEXT NOT NULL DEFAULT '',
  file_map TEXT NOT NULL DEFAULT '[]',
  verified_commands TEXT NOT NULL DEFAULT '[]',
  updated_by_session_id TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  role_id TEXT,
  content TEXT NOT NULL,
  collapsed_trace TEXT,
  mentions TEXT NOT NULL DEFAULT '[]',
  metadata TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_runs (
  parent_run_id TEXT,
  head_commit_sha TEXT,
  base_commit_sha TEXT,
  client_request_id TEXT,
  published_agent_id TEXT,
  initiator_member_id TEXT,
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  role_id TEXT NOT NULL,
  worker_node_id TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  model TEXT,
  worktree_id TEXT,
  status TEXT NOT NULL,
  origin_kind TEXT NOT NULL DEFAULT 'chat',
  recovery_status TEXT,
  recovery_attempt INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  last_heartbeat_at INTEGER NOT NULL,
  finished_at INTEGER,
  token_input INTEGER NOT NULL DEFAULT 0,
  token_output INTEGER NOT NULL DEFAULT 0,
  handoff_summary TEXT,
  error TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tool_artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  raw_output TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  run_id TEXT,
  role_id TEXT,
  model TEXT,
  token_input INTEGER NOT NULL DEFAULT 0,
  token_output INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  worktree_id TEXT,
  stage TEXT NOT NULL,
  review_round INTEGER NOT NULL DEFAULT 0,
  max_review_rounds INTEGER NOT NULL DEFAULT 2,
  pr_url TEXT,
  findings TEXT NOT NULL DEFAULT '[]',
  review_summary TEXT,
  smoke_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS remote_channels (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'disconnected',
  status_message TEXT NOT NULL DEFAULT '',
  config TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS loop_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  goal_id TEXT,
  prompt TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  max_runs INTEGER NOT NULL DEFAULT 10,
  run_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS goal_dependencies (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  from_goal_id TEXT NOT NULL,
  to_goal_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'blocks',
  created_at INTEGER NOT NULL,
  UNIQUE (from_goal_id, to_goal_id),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (from_goal_id) REFERENCES goals(id) ON DELETE CASCADE,
  FOREIGN KEY (to_goal_id) REFERENCES goals(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS skill_policies (
  skill_name TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'specialized',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pmo_incidents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  session_id TEXT,
  run_id TEXT,
  role_id TEXT,
  role_name TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'blocker',
  category TEXT NOT NULL DEFAULT 'runtime_error',
  summary TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  pmo_notified_at INTEGER,
  pmo_woken_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_goals_project ON goals(project_id);
CREATE INDEX IF NOT EXISTS idx_goal_deps_project ON goal_dependencies(project_id);
CREATE INDEX IF NOT EXISTS idx_ideas_project ON ideas(project_id);
CREATE INDEX IF NOT EXISTS idx_decisions_project ON decisions(project_id);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_status ON task_runs(status, last_heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_usage_engine_time ON usage_events(engine_id, created_at);
CREATE INDEX IF NOT EXISTS idx_delivery_project ON delivery_runs(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_pmo_incidents_project ON pmo_incidents(project_id, status, created_at);
`;

export const COLLAB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS exec_nodes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, kind TEXT NOT NULL, ssh_host TEXT NOT NULL DEFAULT '', repo_path TEXT NOT NULL,
  max_concurrency INTEGER NOT NULL DEFAULT 2, status TEXT NOT NULL DEFAULT 'online',
  last_probe_json TEXT, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS node_engines (
  node_id TEXT NOT NULL REFERENCES exec_nodes(id) ON DELETE CASCADE, engine_id TEXT NOT NULL,
  binary_path TEXT NOT NULL DEFAULT '', health_status TEXT NOT NULL DEFAULT 'missing',
  health_message TEXT NOT NULL DEFAULT '', version TEXT, cooldown_until INTEGER, last_checked_at INTEGER,
  PRIMARY KEY(node_id,engine_id)
);
CREATE TABLE IF NOT EXISTS workspace_members (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS published_agents (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(id), name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL DEFAULT 'read_only', allow_handoff INTEGER NOT NULL DEFAULT 1,
  daily_run_limit INTEGER NOT NULL DEFAULT 20, daily_token_limit INTEGER NOT NULL DEFAULT 600000,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS published_agent_nodes (
  published_agent_id TEXT NOT NULL REFERENCES published_agents(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES exec_nodes(id) ON DELETE CASCADE, PRIMARY KEY(published_agent_id,node_id)
);
CREATE TABLE IF NOT EXISTS published_agent_members (
  published_agent_id TEXT NOT NULL REFERENCES published_agents(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES workspace_members(id) ON DELETE CASCADE, PRIMARY KEY(published_agent_id,member_id)
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
  actor_key TEXT NOT NULL, client_request_id TEXT NOT NULL, method_path TEXT NOT NULL,
  response_status INTEGER NOT NULL, response_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(actor_key,client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_run_agent_usage ON task_runs(published_agent_id,initiator_member_id,started_at);
CREATE TRIGGER IF NOT EXISTS project_local_node AFTER INSERT ON projects BEGIN
  INSERT INTO exec_nodes(id,project_id,name,kind,repo_path,created_at,updated_at)
  VALUES ('local-' || NEW.id, NEW.id,'本机','local',NEW.repo_path,NEW.created_at,NEW.updated_at);
END;
CREATE TRIGGER IF NOT EXISTS sync_local_repo AFTER UPDATE OF repo_path ON projects BEGIN
  UPDATE exec_nodes SET repo_path=NEW.repo_path,updated_at=NEW.updated_at WHERE id='local-' || NEW.id;
END;
INSERT OR IGNORE INTO exec_nodes(id,project_id,name,kind,repo_path,created_at,updated_at)
SELECT 'local-' || id,id,'本机','local',repo_path,created_at,updated_at FROM projects;
`;
