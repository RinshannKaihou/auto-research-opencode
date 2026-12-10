/**
 * Single-owner SQLite research ledger (Schema v2, 14 tables, WAL, immediate transactions).
 * Owns all durable research state inside `<root>/.research/ledger.sqlite3`.
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync } from "node:fs"
import { dirname, relative, sep } from "node:path"
import {
  ensureNodeWorkspace,
  exportObject,
  freezeFile,
  normalizeNodeWorkspacePath,
  parseRef,
  resolveInside,
  stageObjectToWorkspace,
  storeBytes,
  verifyObject,
  type ExportResult,
  type StageResult,
} from "./artifacts"
import { checkBudgetExhausted, computeBudgetSnapshot } from "./budget"
import { evaluateFieldChecks } from "./checks"
import { canonicalPath, ledgerPathFor, legacyLedgerError, legacyLedgerPathFor } from "./registry"
import {
  AFFECTED_SCOPE_MODES,
  CHANGE_KINDS,
  KNOWLEDGE_KINDS,
  RELATION_LABELS,
  REVIEW_KINDS,
  REVIEW_VERDICTS,
  ResearchError,
  SCHEMA_VERSION,
  nowIso,
  parseJson,
  type AffectedScopeMode,
  type BudgetLimits,
  type BudgetSnapshot,
  type BudgetState,
  type ChangeKind,
  type ConclusionOutcome,
  type ConclusionRow,
  type EventRow,
  type FieldCheckResult,
  type FieldCheckSpec,
  type ImpactTrace,
  type KnowledgeKind,
  type KnowledgeRow,
  type KnowledgeStatus,
  type ModelRef,
  type NodeRow,
  type NodeStatus,
  type ProjectRow,
  type PublicationItem,
  type PublicationRow,
  type PublicationStatus,
  type RelationLabel,
  type RelationRow,
  type ReviewKind,
  type ReviewStatus,
  type ReviewVerdict,
  type Role,
  type RunState,
  type SessionRow,
  type SpecialistMode,
  type SpecialistRow,
  type SpecialistStatus,
  type TaskRow,
  type TaskStatus,
} from "./types"

const SCHEMA_SQL = `
PRAGMA busy_timeout = 30000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  goal TEXT NOT NULL,
  state TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  pause_reason TEXT,
  pending_question TEXT,
  pending_options_json TEXT NOT NULL DEFAULT '[]',
  deliverable_ref TEXT,
  model_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  node_id TEXT,
  task_id TEXT,
  directory TEXT NOT NULL,
  pause_reason TEXT,
  waiting_json TEXT NOT NULL DEFAULT '[]',
  idle_turns INTEGER NOT NULL DEFAULT 0,
  error_streak INTEGER NOT NULL DEFAULT 0,
  active_exec TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  question TEXT NOT NULL,
  parent_id TEXT,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  route_tag TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  workspace_path TEXT,
  checkpoint TEXT,
  checkpoint_ver INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  session_id TEXT,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  shell_id TEXT,
  shell_call_id TEXT,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_node ON tasks(node_id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

CREATE TABLE IF NOT EXISTS publications (
  id TEXT PRIMARY KEY,
  node_id TEXT,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  title TEXT,
  is_deliverable INTEGER NOT NULL DEFAULT 0,
  exported_to TEXT,
  knowledge_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS publication_items (
  pub_id TEXT NOT NULL REFERENCES publications(id),
  item_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  mime TEXT NOT NULL,
  knowledge_refs_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (pub_id, item_id)
);

CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  kind TEXT NOT NULL,
  statement TEXT NOT NULL,
  conditions TEXT,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  checks_json TEXT NOT NULL DEFAULT '[]',
  change_kind TEXT,
  impacted_by_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  author_node_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (id, rev)
);

CREATE TABLE IF NOT EXISTS relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_ref TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  label TEXT NOT NULL,
  review_kind TEXT,
  review_result TEXT,
  limitations_json TEXT NOT NULL DEFAULT '[]',
  note TEXT,
  author_node_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relations_target ON relations(target_ref);

CREATE TABLE IF NOT EXISTS specialists (
  id TEXT PRIMARY KEY,
  parent_task_id TEXT,
  parent_session_id TEXT NOT NULL,
  node_id TEXT,
  session_id TEXT,
  label TEXT NOT NULL,
  prompt TEXT NOT NULL,
  mode TEXT NOT NULL,
  assigned_refs_json TEXT NOT NULL DEFAULT '[]',
  tools_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  exit_verified INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  report_sha256 TEXT,
  report_preview TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_specialists_node ON specialists(node_id, status);

CREATE TABLE IF NOT EXISTS conclusions (
  generation INTEGER PRIMARY KEY,
  summary TEXT NOT NULL,
  final_ref TEXT NOT NULL,
  outcome TEXT NOT NULL,
  gaps_json TEXT NOT NULL DEFAULT '[]',
  review_status TEXT NOT NULL,
  review_refs_json TEXT NOT NULL DEFAULT '[]',
  review_limitations_json TEXT NOT NULL DEFAULT '[]',
  exported_to TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL DEFAULT 1,
  max_turns INTEGER,
  max_nodes INTEGER,
  max_seconds INTEGER,
  max_cost REAL,
  used_turns INTEGER NOT NULL DEFAULT 0,
  used_nodes INTEGER NOT NULL DEFAULT 0,
  used_tokens INTEGER NOT NULL DEFAULT 0,
  used_cost REAL NOT NULL DEFAULT 0,
  deadline_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  generation INTEGER NOT NULL,
  session_id TEXT,
  node_id TEXT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_gen ON events(generation, id);

CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
`

export interface PublishItemInput {
  itemId: string
  path?: string
  content?: string
  mime?: string
  knowledgeRefs?: string[]
}

export interface PublishInput {
  status: PublicationStatus
  summary: string
  title?: string
  items: PublishItemInput[]
  knowledgeRefs?: string[]
  isDeliverable?: boolean
  exportTo?: string
}

export interface ConcludeInput {
  summary: string
  finalRef: string
  outcome: ConclusionOutcome
  gaps: string[]
  review: {
    status: ReviewStatus
    refs: string[]
    limitations: string[]
  }
  exportTo?: string
}

export class ResearchLedger {
  readonly root: string
  readonly dbPath: string
  readonly db: Database

  constructor(root: string, options: { create?: boolean } = {}) {
    this.root = canonicalPath(root)
    this.dbPath = ledgerPathFor(this.root)
    if (!existsSync(this.dbPath) && existsSync(legacyLedgerPathFor(this.root))) {
      throw legacyLedgerError(this.root)
    }
    if (options.create !== false) mkdirSync(dirname(this.dbPath), { recursive: true })
    this.db = new Database(this.dbPath, { readwrite: true, create: options.create !== false })
    try {
      this.db.exec(SCHEMA_SQL)
      this.tx(() => {
        const ver = this.db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | null
        if (!ver) {
          this.db.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION))
        } else if (Number(ver.value) === 1) {
          this.migrateV1ToV2InTx()
        } else if (Number(ver.value) !== SCHEMA_VERSION) {
          throw new ResearchError(
            "schema_mismatch",
            `Unsupported ledger schema v${ver.value} (expected v${SCHEMA_VERSION}); migrate legacy databases offline.`,
          )
        }
      })
    } catch (error) {
      try {
        this.db.close()
      } catch {}
      throw error
    }
  }

  private migrateV1ToV2InTx(): void {
    const additions: [string, string, string][] = [
      ["publications", "knowledge_refs_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["publication_items", "knowledge_refs_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["knowledge", "checks_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["knowledge", "change_kind", "TEXT"],
      ["knowledge", "impacted_by_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["relations", "review_kind", "TEXT"],
      ["relations", "review_result", "TEXT"],
      ["relations", "limitations_json", "TEXT NOT NULL DEFAULT '[]'"],
    ]
    for (const [table, col, ddl] of additions) {
      const cols = this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`)
      }
    }
    this.db.query("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION))
  }

  close(): void {
    this.db.close()
  }

  private tx<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  private nextId(prefix: string, name: string): string {
    const row = this.db.query("SELECT value FROM counters WHERE name = ?").get(name) as { value: number } | null
    const next = (row?.value ?? 0) + 1
    this.db
      .query("INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
      .run(name, next)
    return `${prefix}-${String(next).padStart(3, "0")}`
  }

  // ---------- Project & Run Lifecycle ----------

  getProject(): ProjectRow | null {
    const row = this.db.query("SELECT * FROM project WHERE id = 1").get() as any
    if (!row) return null
    return {
      goal: row.goal,
      state: row.state as RunState,
      generation: row.generation,
      pauseReason: row.pause_reason,
      pendingQuestion: row.pending_question,
      pendingOptions: parseJson<string[]>(row.pending_options_json, []),
      deliverableRef: row.deliverable_ref,
      model: parseJson<ModelRef | null>(row.model_json, null),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  requireProject(): ProjectRow {
    const project = this.getProject()
    if (!project) throw new ResearchError("project_not_found", "Research project is not initialized")
    return project
  }

  initProject(goal: string, mainSessionId: string, directory: string, model: ModelRef | null = null): ProjectRow {
    const trimmed = goal.trim()
    if (!trimmed) throw new ResearchError("invalid_goal", "研究目标不能为空")
    return this.tx(() => {
      if (this.getProject()) {
        throw new ResearchError("project_exists", `${this.root} 已有研究项目；请使用 /research auto 继续`)
      }
      const now = nowIso()
      this.db
        .query(
          `INSERT INTO project (id, goal, state, generation, pause_reason, pending_question, pending_options_json, deliverable_ref, model_json, created_at, updated_at)
           VALUES (1, ?, 'idle', 1, NULL, NULL, '[]', NULL, ?, ?, ?)`,
        )
        .run(trimmed, model ? JSON.stringify(model) : null, now, now)
      this.db
        .query(
          `INSERT INTO budgets (id, generation, used_turns, used_nodes, used_tokens, used_cost, updated_at)
           VALUES (1, 1, 0, 0, 0, 0, ?)`,
        )
        .run(now)
      this.registerSessionInTx(mainSessionId, "main", null, null, directory)
      this.appendEventInTx(1, mainSessionId, null, "project.init", { goal: trimmed })
      return this.requireProject()
    })
  }

  startOrResume(
    mainSessionId: string,
    options: { guidance?: string | null; model?: ModelRef | null } = {},
  ): { project: ProjectRow; mode: "started" | "resumed" | "reopened"; resumedSessions: string[]; mainNeedsTurn: boolean } {
    return this.tx(() => {
      const project = this.requireProject()
      const wasRunning = project.state === "running"
      const main = this.getSession(mainSessionId)
      if (!main || main.role !== "main") {
        throw new ResearchError("role_violation", "只能在项目主会话启动或恢复研究")
      }
      const guidance = options.guidance?.trim() || null
      if (guidance && guidance.length > 2000) {
        throw new ResearchError("guidance_too_long", "补充指令不能超过 2000 字")
      }
      const now = nowIso()
      const budget = this.getBudget()
      let mode: "started" | "resumed" | "reopened" = "resumed"
      let generation = project.generation

      if (project.state === "idle") {
        mode = "started"
      } else if (project.state === "stopped" || project.state === "concluded") {
        mode = "reopened"
        generation = project.generation + 1
        const deadlineAt = budget.maxSeconds !== null ? new Date(Date.now() + budget.maxSeconds * 1000).toISOString() : null
        this.db
          .query(
            `UPDATE budgets SET generation = ?, used_turns = 0, used_tokens = 0, used_cost = 0, deadline_at = ?, updated_at = ? WHERE id = 1`,
          )
          .run(generation, deadlineAt, now)
      } else {
        // Resuming a paused or running project: reject extra guidance unless awaiting_user.
        if (guidance && main.pauseReason !== "awaiting_user") {
          throw new ResearchError("guidance_not_allowed", "项目暂停或运行中请使用无参 /research auto 恢复；直接对话可追加指导")
        }
        const exhausted = checkBudgetExhausted(budget)
        if (exhausted) {
          throw new ResearchError(
            "budget_exhausted",
            `自主调度预算已到限（${exhausted}）；请先用 /research budget 调整额度，再恢复。`,
          )
        }
      }

      // Establish wall-clock deadline on both first start and resume after setting seconds while paused.
      if (mode !== "reopened" && budget.maxSeconds !== null && !budget.deadlineAt) {
        const deadlineAt = new Date(Date.now() + budget.maxSeconds * 1000).toISOString()
        this.db.query("UPDATE budgets SET deadline_at = ?, updated_at = ? WHERE id = 1").run(deadlineAt, now)
      }

      const nextModel = options.model ?? project.model
      const nextDeliverableRef = mode === "reopened" ? null : project.deliverableRef
      this.db
        .query(
          `UPDATE project SET state = 'running', generation = ?, pause_reason = NULL,
             pending_question = NULL, pending_options_json = '[]',
             deliverable_ref = ?, model_json = ?, updated_at = ? WHERE id = 1`,
        )
        .run(generation, nextDeliverableRef, nextModel ? JSON.stringify(nextModel) : null, now)

      const resumedSessions: string[] = []
      let mainNeedsTurn = mode !== "resumed"
      const allSessions = this.listSessions()
      for (const sess of allSessions) {
        if (sess.role === "specialist") continue
        if (sess.pauseReason === "finished") continue
        if (mode === "reopened" && sess.sessionId === mainSessionId) {
          this.db
            .query(
              "UPDATE sessions SET pause_reason = NULL, waiting_json = '[]', idle_turns = 0, error_streak = 0, updated_at = ? WHERE session_id = ?",
            )
            .run(now, sess.sessionId)
          resumedSessions.push(sess.sessionId)
          mainNeedsTurn = true
          continue
        }
        let taskWasPaused = false
        if (sess.role === "node" && sess.taskId) {
          const task = this.getTask(sess.taskId)
          if (!task || !["running", "paused"].includes(task.status)) continue
          if (mode === "reopened" && task.generation !== generation) continue
          if (task.status === "paused") {
            taskWasPaused = true
            this.db.query("UPDATE tasks SET status = 'running' WHERE id = ?").run(task.id)
            this.db.query("UPDATE nodes SET status = 'running', updated_at = ? WHERE id = ?").run(now, task.nodeId)
          }
        }
        if (sess.pauseReason !== "wait") {
          const wasSessionPaused = Boolean(sess.pauseReason) || taskWasPaused || (!wasRunning && !sess.activeExec)
          this.db
            .query("UPDATE sessions SET pause_reason = NULL, idle_turns = 0, error_streak = 0, updated_at = ? WHERE session_id = ?")
            .run(now, sess.sessionId)
          if (wasSessionPaused) {
            resumedSessions.push(sess.sessionId)
            if (sess.sessionId === mainSessionId) mainNeedsTurn = true
          }
        }
      }

      if (guidance) {
        this.appendEventInTx(generation, mainSessionId, null, "user.guidance", { text: guidance })
      }
      this.appendEventInTx(generation, mainSessionId, null, `project.${mode}`, { resumed: resumedSessions })
      return { project: this.requireProject(), mode, resumedSessions, mainNeedsTurn }
    })
  }

  pauseProject(reason = "user_pause", sessionId: string | null = null): ProjectRow {
    return this.tx(() => {
      const project = this.requireProject()
      if (project.state !== "running") return project
      const now = nowIso()
      this.db.query("UPDATE project SET state = 'paused', pause_reason = ?, updated_at = ? WHERE id = 1").run(reason, now)
      this.appendEventInTx(project.generation, sessionId, null, "project.paused", { reason })
      return this.requireProject()
    })
  }

  stopProject(sessionId: string | null = null): { project: ProjectRow; cancelledTasks: string[]; activeSessions: string[] } {
    return this.tx(() => {
      const project = this.requireProject()
      const now = nowIso()
      const queued = this.db.query("SELECT id, node_id FROM tasks WHERE status = 'queued'").all() as { id: string; node_id: string }[]
      const cancelledTasks: string[] = []
      for (const row of queued) {
        this.db.query("UPDATE tasks SET status = 'failed', summary = '项目已停止，排队任务取消', ended_at = ? WHERE id = ?").run(now, row.id)
        this.db.query("UPDATE nodes SET status = 'open', updated_at = ? WHERE id = ? AND status = 'queued'").run(now, row.node_id)
        cancelledTasks.push(row.id)
      }
      const runningTasks = this.db.query("SELECT id, node_id, session_id FROM tasks WHERE status = 'running'").all() as {
        id: string
        node_id: string
        session_id: string | null
      }[]
      const activeSessions: string[] = []
      for (const row of runningTasks) {
        this.db.query("UPDATE tasks SET status = 'paused', ended_at = ? WHERE id = ?").run(now, row.id)
        this.db.query("UPDATE nodes SET status = 'blocked', updated_at = ? WHERE id = ?").run(now, row.node_id)
        if (row.session_id) activeSessions.push(row.session_id)
      }
      const main = this.getMainSession()
      if (main) activeSessions.push(main.sessionId)
      this.db
        .query("UPDATE project SET state = 'stopped', pause_reason = 'user_stop', pending_question = NULL, pending_options_json = '[]', updated_at = ? WHERE id = 1")
        .run(now)
      this.appendEventInTx(project.generation, sessionId, null, "project.stopped", { cancelledTasks })
      return { project: this.requireProject(), cancelledTasks, activeSessions: [...new Set(activeSessions)] }
    })
  }

  /** Safe cold restart recovery: never auto-resumes running tasks or assumes specialist exit. */
  recoverColdRestart(): { pausedProject: boolean; pausedTasks: string[]; unverifiedSpecialists: string[] } {
    return this.tx(() => {
      const project = this.getProject()
      if (!project) return { pausedProject: false, pausedTasks: [], unverifiedSpecialists: [] }
      const now = nowIso()
      let pausedProject = false
      if (project.state === "running") {
        this.db.query("UPDATE project SET state = 'paused', pause_reason = 'host_restarted', updated_at = ? WHERE id = 1").run(now)
        pausedProject = true
      }
      const runningTasks = this.db.query("SELECT id, node_id, session_id FROM tasks WHERE status = 'running'").all() as {
        id: string
        node_id: string
        session_id: string | null
      }[]
      const pausedTasks: string[] = []
      for (const t of runningTasks) {
        if (t.session_id) {
          this.db.query("UPDATE tasks SET status = 'paused', shell_id = NULL, shell_call_id = NULL WHERE id = ?").run(t.id)
          this.db
            .query("UPDATE sessions SET pause_reason = 'host_restarted', active_exec = NULL, updated_at = ? WHERE session_id = ?")
            .run(now, t.session_id)
          pausedTasks.push(t.id)
        } else {
          // Process exited while host.create was still in flight: return unstarted task to queue.
          this.db
            .query("UPDATE tasks SET status = 'queued', started_at = NULL, shell_id = NULL, shell_call_id = NULL WHERE id = ?")
            .run(t.id)
          this.db.query("UPDATE nodes SET status = 'queued', updated_at = ? WHERE id = ?").run(now, t.node_id)
        }
      }
      // No execution from the previous host process can still be running after a cold restart.
      this.db.query("UPDATE sessions SET active_exec = NULL, updated_at = ? WHERE active_exec IS NOT NULL").run(now)
      if (pausedProject) {
        this.db
          .query("UPDATE sessions SET pause_reason = 'host_restarted', updated_at = ? WHERE role = 'main' AND pause_reason IS NULL")
          .run(now)
      }
      const activeSpecs = this.db
        .query("SELECT id FROM specialists WHERE status IN ('starting', 'running')")
        .all() as { id: string }[]
      const unverifiedSpecialists: string[] = []
      for (const s of activeSpecs) {
        this.db
          .query(
            "UPDATE specialists SET status = 'unverified', exit_verified = 0, error = 'OpenCode 重启后专家退出状态未核实', ended_at = ? WHERE id = ?",
          )
          .run(now, s.id)
        unverifiedSpecialists.push(s.id)
      }
      if (pausedProject || pausedTasks.length || unverifiedSpecialists.length) {
        this.appendEventInTx(project.generation, null, null, "project.cold_restart", {
          pausedTasks,
          unverifiedSpecialists,
        })
      }
      return { pausedProject, pausedTasks, unverifiedSpecialists }
    })
  }

  // ---------- Sessions & Guidance ----------

  private registerSessionInTx(
    sessionId: string,
    role: Role,
    nodeId: string | null,
    taskId: string | null,
    directory: string,
  ): void {
    const now = nowIso()
    this.db
      .query(
        `INSERT INTO sessions (session_id, role, node_id, task_id, directory, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           role = excluded.role,
           node_id = excluded.node_id,
           task_id = excluded.task_id,
           directory = excluded.directory,
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, role, nodeId, taskId, canonicalPath(directory), now)
  }

  registerSession(sessionId: string, role: Role, nodeId: string | null, taskId: string | null, directory: string): void {
    this.tx(() => this.registerSessionInTx(sessionId, role, nodeId, taskId, directory))
  }

  private mapSession(row: any): SessionRow {
    return {
      sessionId: row.session_id,
      role: row.role as Role,
      nodeId: row.node_id,
      taskId: row.task_id,
      directory: row.directory,
      pauseReason: row.pause_reason,
      waiting: parseJson<string[]>(row.waiting_json, []),
      idleTurns: row.idle_turns,
      errorStreak: row.error_streak,
      activeExec: row.active_exec,
      updatedAt: row.updated_at,
    }
  }

  getSession(sessionId: string): SessionRow | null {
    const row = this.db.query("SELECT * FROM sessions WHERE session_id = ?").get(sessionId)
    return row ? this.mapSession(row) : null
  }

  getMainSession(): SessionRow | null {
    const row = this.db.query("SELECT * FROM sessions WHERE role = 'main' ORDER BY updated_at DESC LIMIT 1").get()
    return row ? this.mapSession(row) : null
  }

  listSessions(): SessionRow[] {
    return (this.db.query("SELECT * FROM sessions ORDER BY updated_at ASC").all() as any[]).map((r) => this.mapSession(r))
  }

  setSessionExec(sessionId: string, execId: string | null): void {
    this.db.query("UPDATE sessions SET active_exec = ?, updated_at = ? WHERE session_id = ?").run(execId, nowIso(), sessionId)
  }

  setSessionPause(sessionId: string, pauseReason: string | null, waiting?: string[]): void {
    const now = nowIso()
    if (waiting !== undefined) {
      this.db
        .query("UPDATE sessions SET pause_reason = ?, waiting_json = ?, updated_at = ? WHERE session_id = ?")
        .run(pauseReason, JSON.stringify(waiting), now, sessionId)
    } else {
      this.db
        .query("UPDATE sessions SET pause_reason = ?, updated_at = ? WHERE session_id = ?")
        .run(pauseReason, now, sessionId)
    }
  }

  updateTurnCounters(sessionId: string, patch: { idleTurns?: number; errorStreak?: number }): void {
    const sess = this.getSession(sessionId)
    if (!sess) return
    this.db
      .query("UPDATE sessions SET idle_turns = ?, error_streak = ?, updated_at = ? WHERE session_id = ?")
      .run(patch.idleTurns ?? sess.idleTurns, patch.errorStreak ?? sess.errorStreak, nowIso(), sessionId)
  }

  askUser(sessionId: string, question: string, options: string[] = []): { waitingForUser: boolean; question: string } {
    const q = question.trim()
    if (!q) throw new ResearchError("invalid_question", "问题内容不能为空")
    return this.tx(() => {
      const project = this.requireProject()
      const sess = this.getSession(sessionId)
      if (!sess || sess.role !== "main") throw new ResearchError("role_violation", "仅主协调会话可向用户提问")
      const now = nowIso()
      const waiting = project.state === "running"
      this.db
        .query("UPDATE project SET pending_question = ?, pending_options_json = ?, updated_at = ? WHERE id = 1")
        .run(q, JSON.stringify(options), now)
      if (waiting) {
        this.db.query("UPDATE sessions SET pause_reason = 'awaiting_user', updated_at = ? WHERE session_id = ?").run(now, sessionId)
      }
      this.appendEventInTx(project.generation, sessionId, null, "coordinator.question", { question: q, options })
      return { waitingForUser: waiting, question: q }
    })
  }

  recordUserGuidance(sessionId: string, text: string): { autoResumed: boolean } {
    const trimmed = text.trim()
    return this.tx(() => {
      const project = this.getProject()
      if (!project || project.state === "idle" || project.state === "concluded") return { autoResumed: false }
      const sess = this.getSession(sessionId)
      if (!sess) return { autoResumed: false }
      if (trimmed) {
        this.appendEventInTx(project.generation, sessionId, sess.nodeId, "user.guidance", { text: trimmed })
      }
      if (sess.role === "main" && project.state === "running" && sess.pauseReason === "awaiting_user") {
        const now = nowIso()
        this.db
          .query("UPDATE project SET pending_question = NULL, pending_options_json = '[]', updated_at = ? WHERE id = 1")
          .run(now)
        this.db
          .query("UPDATE sessions SET pause_reason = NULL, idle_turns = 0, updated_at = ? WHERE session_id = ?")
          .run(now, sessionId)
        return { autoResumed: true }
      }
      return { autoResumed: false }
    })
  }

  // ---------- Nodes & Tasks ----------

  private mapNode(row: any): NodeRow {
    return {
      id: row.id,
      generation: row.generation,
      question: row.question,
      parentId: row.parent_id,
      dependsOn: parseJson<string[]>(row.depends_on_json, []),
      routeTag: row.route_tag,
      status: row.status as NodeStatus,
      workspacePath: row.workspace_path,
      checkpoint: row.checkpoint,
      checkpointVer: row.checkpoint_ver,
      summary: row.summary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  getNode(nodeId: string): NodeRow | null {
    const row = this.db.query("SELECT * FROM nodes WHERE id = ?").get(nodeId)
    return row ? this.mapNode(row) : null
  }

  listNodes(): NodeRow[] {
    return (this.db.query("SELECT * FROM nodes ORDER BY created_at ASC, id ASC").all() as any[]).map((r) => this.mapNode(r))
  }

  proposeNode(
    sessionId: string,
    input: { question: string; parentId?: string | null; dependsOn?: string[]; routeTag?: string | null; root?: boolean },
  ): NodeRow {
    const question = input.question.trim()
    if (!question) throw new ResearchError("invalid_question", "节点问题不能为空")
    const parentId = input.parentId?.trim() || null
    return this.tx(() => {
      const project = this.requireProject()
      const budget = this.getBudget()
      if (budget.maxNodes !== null && budget.usedNodes >= budget.maxNodes) {
        throw new ResearchError("budget_exhausted", `总节点数已达上限（${budget.maxNodes}）；请先用 /research budget 调整额度`)
      }
      const dependsOn = [...new Set((input.dependsOn ?? []).map((id) => id.trim()).filter(Boolean))]
      for (const dep of dependsOn) {
        if (!this.getNode(dep)) throw new ResearchError("node_not_found", `依赖节点不存在：${dep}`)
      }
      if (parentId && !this.getNode(parentId)) {
        throw new ResearchError("node_not_found", `父节点不存在：${parentId}`)
      }
      const hasFinishedInGen = Boolean(
        this.db
          .query("SELECT 1 FROM nodes WHERE generation = ? AND status IN ('done', 'blocked', 'failed') LIMIT 1")
          .get(project.generation),
      )
      if (hasFinishedInGen && !parentId && dependsOn.length === 0 && !input.root) {
        throw new ResearchError(
          "lineage_required",
          "当前代次已有已结束节点；提出后续节点必须指定 parent_id（细化/审查/修订/重试/分叉，非阻塞）或 depends_on（需前置全部 done 才可派发的汇聚依赖），或显式传 root=true 声明独立新支线。",
        )
      }
      const id = this.nextId("X", "node")
      const now = nowIso()
      this.db
        .query(
          `INSERT INTO nodes (id, generation, question, parent_id, depends_on_json, route_tag, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(id, project.generation, question, parentId, JSON.stringify(dependsOn), input.routeTag ?? null, now, now)
      this.db.query("UPDATE budgets SET used_nodes = used_nodes + 1, updated_at = ? WHERE id = 1").run(now)
      this.appendEventInTx(project.generation, sessionId, id, "node.proposed", {
        question,
        parentId,
        dependsOn,
        routeTag: input.routeTag ?? null,
        ...(input.root ? { root: true } : {}),
      })
      return this.getNode(id)!
    })
  }

  closeNode(sessionId: string, nodeId: string, reason: string): NodeRow {
    return this.tx(() => {
      const project = this.requireProject()
      const node = this.getNode(nodeId)
      if (!node) throw new ResearchError("node_not_found", `节点不存在：${nodeId}`)
      if (node.status === "running" || node.status === "queued") {
        throw new ResearchError("node_active", `节点 ${nodeId} 正在运行或排队，不能关闭`)
      }
      const now = nowIso()
      this.db.query("UPDATE nodes SET status = 'closed', summary = ?, updated_at = ? WHERE id = ?").run(reason, now, nodeId)
      this.appendEventInTx(project.generation, sessionId, nodeId, "node.closed", { reason })
      return this.getNode(nodeId)!
    })
  }

  private mapTask(row: any): TaskRow {
    return {
      id: row.id,
      nodeId: row.node_id,
      sessionId: row.session_id,
      generation: row.generation,
      status: row.status as TaskStatus,
      summary: row.summary,
      shellId: row.shell_id,
      shellCallId: row.shell_call_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      createdAt: row.created_at,
    }
  }

  getTask(taskId: string): TaskRow | null {
    const row = this.db.query("SELECT * FROM tasks WHERE id = ?").get(taskId)
    return row ? this.mapTask(row) : null
  }

  listTasks(filter?: { nodeId?: string; status?: TaskStatus[] }): TaskRow[] {
    let sql = "SELECT * FROM tasks"
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter?.nodeId) {
      clauses.push("node_id = ?")
      params.push(filter.nodeId)
    }
    if (filter?.status?.length) {
      clauses.push(`status IN (${filter.status.map(() => "?").join(",")})`)
      params.push(...filter.status)
    }
    if (clauses.length) sql += ` WHERE ${clauses.join(" AND ")}`
    sql += " ORDER BY created_at ASC, id ASC"
    return (this.db.query(sql).all(...(params as any[])) as any[]).map((r) => this.mapTask(r))
  }

  dispatchNode(sessionId: string, nodeId: string): { task: TaskRow; node: NodeRow } {
    return this.tx(() => {
      const project = this.requireProject()
      const node = this.getNode(nodeId)
      if (!node) throw new ResearchError("node_not_found", `节点不存在：${nodeId}`)
      if (["queued", "running", "done", "closed"].includes(node.status)) {
        throw new ResearchError("node_not_dispatchable", `节点 ${nodeId} 当前状态为 ${node.status}，无法重复派发`)
      }
      for (const depId of node.dependsOn) {
        const dep = this.getNode(depId)
        if (!dep || dep.status !== "done") {
          throw new ResearchError("dependency_incomplete", `前置依赖节点 ${depId} 尚未完成（当前：${dep?.status ?? "missing"}）`)
        }
      }
      const workspacePath = node.workspacePath ?? ensureNodeWorkspace(this.root, node.id)
      const taskId = this.nextId("T", "task")
      const now = nowIso()
      this.db
        .query("INSERT INTO tasks (id, node_id, generation, status, created_at) VALUES (?, ?, ?, 'queued', ?)")
        .run(taskId, node.id, project.generation, now)
      this.db
        .query("UPDATE nodes SET status = 'queued', workspace_path = ?, updated_at = ? WHERE id = ?")
        .run(workspacePath, now, node.id)
      this.appendEventInTx(project.generation, sessionId, node.id, "node.dispatched", { taskId })
      return { task: this.getTask(taskId)!, node: this.getNode(node.id)! }
    })
  }

  /** Atomically claim up to available concurrency slots from queued tasks. */
  claimQueuedTasks(concurrency: number): TaskRow[] {
    return this.tx(() => {
      const project = this.getProject()
      if (!project || project.state !== "running") return []
      const runningCount = (
        this.db.query("SELECT COUNT(*) as c FROM tasks WHERE status = 'running'").get() as { c: number }
      ).c
      const slots = Math.max(0, concurrency - runningCount)
      if (!slots) return []
      const queued = this.db
        .query("SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT ?")
        .all(slots) as any[]
      const now = nowIso()
      const claimed: TaskRow[] = []
      for (const row of queued) {
        this.db.query("UPDATE tasks SET status = 'running', started_at = ? WHERE id = ?").run(now, row.id)
        this.db.query("UPDATE nodes SET status = 'running', updated_at = ? WHERE id = ?").run(now, row.node_id)
        claimed.push(this.getTask(row.id)!)
      }
      return claimed
    })
  }

  bindTaskSession(taskId: string, sessionId: string, directory: string): TaskRow {
    return this.tx(() => {
      const task = this.getTask(taskId)
      if (!task) throw new ResearchError("task_not_found", `任务不存在：${taskId}`)
      this.db.query("UPDATE tasks SET session_id = ? WHERE id = ?").run(sessionId, taskId)
      this.registerSessionInTx(sessionId, "node", task.nodeId, taskId, directory)
      if (!this.getUsageWatermark(sessionId)) this.setUsageWatermark(sessionId, 0, 0)
      return this.getTask(taskId)!
    })
  }

  revertUnstartedTask(taskId: string, reason: string): void {
    this.tx(() => {
      const task = this.getTask(taskId)
      if (!task || task.status !== "running") return
      const now = nowIso()
      this.db.query("UPDATE tasks SET status = 'queued', started_at = NULL, session_id = NULL WHERE id = ?").run(taskId)
      this.db.query("UPDATE nodes SET status = 'queued', updated_at = ? WHERE id = ?").run(now, task.nodeId)
      this.appendEventInTx(task.generation, null, task.nodeId, "task.launch_reverted", { taskId, reason })
    })
  }

  finishTask(
    sessionId: string,
    input: { state: "done" | "blocked" | "failed"; summary: string },
  ): { task: TaskRow; node: NodeRow; publications: string[] } {
    const summary = input.summary.trim()
    if (!summary) throw new ResearchError("invalid_summary", "节点结束必须提供 summary")
    return this.tx(() => {
      const sess = this.getSession(sessionId)
      if (!sess || sess.role !== "node" || !sess.taskId || !sess.nodeId) {
        throw new ResearchError("role_violation", "仅节点执行会话可调用 research_finish")
      }
      const task = this.getTask(sess.taskId)
      if (!task) throw new ResearchError("task_not_found", `任务不存在：${sess.taskId}`)
      if (["done", "blocked", "failed"].includes(task.status)) {
        const pubs = this.listPublications(sess.nodeId).map((p) => `pub/${p.id}`)
        return { task, node: this.getNode(sess.nodeId)!, publications: pubs }
      }
      const now = nowIso()
      this.db
        .query("UPDATE tasks SET status = ?, summary = ?, shell_id = NULL, shell_call_id = NULL, ended_at = ? WHERE id = ?")
        .run(input.state, summary, now, task.id)
      this.db
        .query("UPDATE nodes SET status = ?, summary = ?, updated_at = ? WHERE id = ?")
        .run(input.state, summary, now, sess.nodeId)
      this.db.query("UPDATE sessions SET pause_reason = 'finished', updated_at = ? WHERE session_id = ?").run(now, sessionId)
      this.appendEventInTx(task.generation, sessionId, sess.nodeId, "node.finished", {
        taskId: task.id,
        state: input.state,
        summary,
      })
      const pubs = this.listPublications(sess.nodeId).map((p) => `pub/${p.id}`)
      return { task: this.getTask(task.id)!, node: this.getNode(sess.nodeId)!, publications: pubs }
    })
  }

  pauseTask(taskId: string, sessionId: string, pauseReason: string): void {
    this.tx(() => {
      const now = nowIso()
      const task = this.getTask(taskId)
      if (task && task.status === "running") {
        this.db.query("UPDATE tasks SET status = 'paused', shell_id = NULL, shell_call_id = NULL WHERE id = ?").run(taskId)
      }
      this.db
        .query("UPDATE sessions SET pause_reason = ?, waiting_json = '[]', updated_at = ? WHERE session_id = ?")
        .run(pauseReason, now, sessionId)
    })
  }

  failTaskByFault(taskId: string, reason: string): TaskRow | null {
    return this.tx(() => {
      const task = this.getTask(taskId)
      if (!task || !["running", "paused"].includes(task.status)) return null
      const now = nowIso()
      this.db
        .query("UPDATE tasks SET status = 'failed', summary = ?, shell_id = NULL, shell_call_id = NULL, ended_at = ? WHERE id = ?")
        .run(reason, now, taskId)
      this.db.query("UPDATE nodes SET status = 'failed', summary = ?, updated_at = ? WHERE id = ?").run(reason, now, task.nodeId)
      if (task.sessionId) {
        this.db.query("UPDATE sessions SET pause_reason = 'fault', updated_at = ? WHERE session_id = ?").run(now, task.sessionId)
      }
      this.appendEventInTx(task.generation, task.sessionId, task.nodeId, "node.fault_failed", { taskId, reason })
      return this.getTask(taskId)
    })
  }

  retryNodeOrTask(sessionId: string, targetId: string, reason: string): { task: TaskRow; node: NodeRow } {
    return this.tx(() => {
      const project = this.requireProject()
      const task = this.getTask(targetId)
      const node = task ? this.getNode(task.nodeId) : this.getNode(targetId)
      if (!node) throw new ResearchError("not_found", `未找到节点或任务：${targetId}`)
      const live = this.listTasks({ nodeId: node.id, status: ["running", "queued"] })
      if (live.length) {
        throw new ResearchError("node_active", `节点 ${node.id} 仍有活动任务 ${live[0]!.id}，请先停止或暂停`)
      }
      const now = nowIso()
      this.db.query("UPDATE tasks SET status = 'failed', ended_at = COALESCE(ended_at, ?) WHERE node_id = ? AND status = 'paused'").run(now, node.id)
      const workspacePath = node.workspacePath ?? ensureNodeWorkspace(this.root, node.id)
      const newTaskId = this.nextId("T", "task")
      this.db
        .query("INSERT INTO tasks (id, node_id, generation, status, created_at) VALUES (?, ?, ?, 'queued', ?)")
        .run(newTaskId, node.id, project.generation, now)
      this.db
        .query("UPDATE nodes SET status = 'queued', workspace_path = ?, updated_at = ? WHERE id = ?")
        .run(workspacePath, now, node.id)
      this.appendEventInTx(project.generation, sessionId, node.id, "node.retried", { previous: targetId, taskId: newTaskId, reason })
      return { task: this.getTask(newTaskId)!, node: this.getNode(node.id)! }
    })
  }

  setTaskShell(sessionId: string, callId: string, shellId: string | null): void {
    const sess = this.getSession(sessionId)
    if (!sess?.taskId) return
    const task = this.getTask(sess.taskId)
    if (!task) return
    // Do not clobber an active background shell when another shell tool starts.
    if (shellId === null && task.shellId) return
    this.db.query("UPDATE tasks SET shell_call_id = ?, shell_id = ? WHERE id = ?").run(callId, shellId, sess.taskId)
  }

  clearTaskShell(sessionId: string, match?: string | { shellId?: string; callId?: string }): boolean {
    const sess = this.getSession(sessionId)
    if (!sess?.taskId) return false
    const task = this.getTask(sess.taskId)
    if (!task) return false
    const opts = typeof match === "string" ? { shellId: match } : match
    if (opts?.shellId !== undefined) {
      if (!task.shellId || task.shellId !== opts.shellId) return false
    }
    if (opts?.callId !== undefined) {
      if (!opts.callId || !task.shellCallId || task.shellCallId !== opts.callId) return false
    }
    if (!task.shellId && !task.shellCallId) return false
    this.db.query("UPDATE tasks SET shell_id = NULL, shell_call_id = NULL WHERE id = ?").run(task.id)
    return true
  }

  // ---------- Publications ----------

  private normalizeKnowledgeRefs(refs: string[] | undefined): string[] {
    if (!refs?.length) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of refs) {
      const parsed = parseRef(raw)
      if (parsed.kind !== "knowledge") {
        throw new ResearchError("invalid_knowledge_ref", `knowledge_refs 必须指向 knowledge/K-xxx[@rev]：${raw}`)
      }
      const entry = this.getKnowledge(parsed.id, parsed.rev)
      if (!entry) throw new ResearchError("ref_not_found", `知识条目不存在：${raw}`)
      const pinned = `knowledge/${entry.id}@${entry.rev}`
      if (!seen.has(pinned)) {
        seen.add(pinned)
        out.push(pinned)
      }
    }
    return out
  }

  private loadPubItems(pubId: string): PublicationItem[] {
    return (
      this.db
        .query(
          "SELECT pub_id, item_id, rel_path, sha256, bytes, mime, knowledge_refs_json FROM publication_items WHERE pub_id = ? ORDER BY rowid ASC",
        )
        .all(pubId) as any[]
    ).map((r) => ({
      pubId: r.pub_id,
      itemId: r.item_id,
      relPath: r.rel_path,
      sha256: r.sha256,
      bytes: r.bytes,
      mime: r.mime,
      knowledgeRefs: parseJson<string[]>(r.knowledge_refs_json, []),
    }))
  }

  private mapPublication(row: any): PublicationRow {
    return {
      id: row.id,
      nodeId: row.node_id,
      generation: row.generation,
      status: row.status as PublicationStatus,
      summary: row.summary,
      title: row.title,
      isDeliverable: Boolean(row.is_deliverable),
      exportedTo: row.exported_to,
      knowledgeRefs: parseJson<string[]>(row.knowledge_refs_json, []),
      items: this.loadPubItems(row.id),
      createdAt: row.created_at,
    }
  }

  getPublication(pubId: string): PublicationRow | null {
    const row = this.db.query("SELECT * FROM publications WHERE id = ?").get(pubId)
    return row ? this.mapPublication(row) : null
  }

  listPublications(nodeId?: string): PublicationRow[] {
    const rows = nodeId
      ? (this.db.query("SELECT * FROM publications WHERE node_id = ? ORDER BY created_at ASC, id ASC").all(nodeId) as any[])
      : (this.db.query("SELECT * FROM publications ORDER BY created_at DESC, id DESC").all() as any[])
    return rows.map((r) => this.mapPublication(r))
  }

  publish(
    sessionId: string,
    input: PublishInput,
  ): { publication: PublicationRow; ref: string; exported?: ExportResult; exportError?: string } {
    if (!input.summary?.trim()) throw new ResearchError("invalid_summary", "发布必须提供 summary")
    if (!input.items?.length) throw new ResearchError("empty_items", "发布至少包含一个 item")
    const sess = this.getSession(sessionId)
    if (!sess || sess.role === "specialist") {
      throw new ResearchError("role_violation", "仅主协调或节点会话可发布材料")
    }
    const allowedBase =
      sess.role === "node" && sess.nodeId
        ? (this.getNode(sess.nodeId)?.workspacePath ?? this.root)
        : this.root

    const pubKnowledgeRefs = this.normalizeKnowledgeRefs(input.knowledgeRefs)
    // Freeze files before committing DB transaction.
    const frozen: { itemId: string; relPath: string; sha256: string; bytes: number; mime: string; knowledgeRefs: string[] }[] = []
    const seenIds = new Set<string>()
    for (const item of input.items) {
      const itemId = item.itemId.trim()
      if (!itemId || !/^[A-Za-z0-9._-]+$/.test(itemId)) {
        throw new ResearchError("invalid_item_id", `非法的 item_id：${item.itemId}`)
      }
      if (seenIds.has(itemId)) throw new ResearchError("duplicate_item_id", `重复的 item_id：${itemId}`)
      seenIds.add(itemId)
      const itemKnowledgeRefs = this.normalizeKnowledgeRefs(item.knowledgeRefs)
      if (item.path) {
        const isNode = sess.role === "node" && Boolean(sess.nodeId)
        const lookupPath = isNode ? normalizeNodeWorkspacePath(this.root, allowedBase, item.path) : item.path
        let obj
        try {
          obj = freezeFile(this.root, allowedBase, lookupPath)
        } catch (error) {
          if (isNode && error instanceof ResearchError && (error.code === "file_not_found" || error.code === "path_outside_root")) {
            const wsRel = relative(canonicalPath(this.root), canonicalPath(allowedBase)).split(sep).join("/")
            throw new ResearchError(
              error.code,
              `${error.message} (node publish paths must stay inside ${wsRel}/; to revise an upstream publication, first stage it via research_query(ref="pub/P-xxx#item", copy_to="<file>"))`,
            )
          }
          throw error
        }
        const storedRelPath = isNode
          ? relative(canonicalPath(allowedBase), resolveInside(allowedBase, lookupPath)).split(sep).join("/")
          : item.path
        frozen.push({
          itemId,
          relPath: storedRelPath,
          sha256: obj.sha256,
          bytes: obj.bytes,
          mime: item.mime ?? obj.mime,
          knowledgeRefs: itemKnowledgeRefs,
        })
      } else if (typeof item.content === "string") {
        const obj = storeBytes(this.root, Buffer.from(item.content, "utf8"), item.mime ?? "text/markdown")
        frozen.push({
          itemId,
          relPath: `${itemId}.md`,
          sha256: obj.sha256,
          bytes: obj.bytes,
          mime: obj.mime,
          knowledgeRefs: itemKnowledgeRefs,
        })
      } else {
        throw new ResearchError("invalid_item", `item ${itemId} 必须提供 path 或 content`)
      }
    }

    const publication = this.tx(() => {
      const project = this.requireProject()
      const pubId = this.nextId("P", "publication")
      const now = nowIso()
      const primaryRef = `pub/${pubId}#${frozen[0]!.itemId}`
      this.db
        .query(
          `INSERT INTO publications (id, node_id, generation, status, summary, title, is_deliverable, knowledge_refs_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          pubId,
          sess.nodeId,
          project.generation,
          input.status,
          input.summary.trim(),
          input.title?.trim() ?? null,
          input.isDeliverable ? 1 : 0,
          JSON.stringify(pubKnowledgeRefs),
          now,
        )
      for (const item of frozen) {
        this.db
          .query(
            `INSERT INTO publication_items (pub_id, item_id, rel_path, sha256, bytes, mime, knowledge_refs_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(pubId, item.itemId, item.relPath, item.sha256, item.bytes, item.mime, JSON.stringify(item.knowledgeRefs))
      }
      if (input.isDeliverable) {
        this.db.query("UPDATE project SET deliverable_ref = ?, updated_at = ? WHERE id = 1").run(primaryRef, now)
      }
      this.appendEventInTx(project.generation, sessionId, sess.nodeId, "publication.created", {
        pubId,
        status: input.status,
        isDeliverable: Boolean(input.isDeliverable),
        items: frozen.map((f) => f.itemId),
      })
      return this.getPublication(pubId)!
    })

    const primary = frozen[0]!
    const primaryRef = `pub/${publication.id}#${primary.itemId}`
    if (!input.exportTo) return { publication, ref: primaryRef }
    try {
      const exported = exportObject(this.root, primaryRef, primary.sha256, input.exportTo)
      this.db.query("UPDATE publications SET exported_to = ? WHERE id = ?").run(exported.targetPath, publication.id)
      return { publication: this.getPublication(publication.id)!, ref: primaryRef, exported }
    } catch (error) {
      return {
        publication,
        ref: primaryRef,
        exportError: error instanceof Error ? error.message : String(error),
      }
    }
  }

  // ---------- Knowledge, Checkpoint & Relations ----------

  private mapKnowledge(row: any): KnowledgeRow {
    return {
      id: row.id,
      rev: row.rev,
      kind: row.kind as KnowledgeKind,
      statement: row.statement,
      conditions: row.conditions,
      evidenceRefs: parseJson<string[]>(row.evidence_refs_json, []),
      checks: parseJson<FieldCheckResult[]>(row.checks_json, []),
      changeKind: (row.change_kind ?? null) as ChangeKind | null,
      impactedBy: parseJson<ImpactTrace[]>(row.impacted_by_json, []),
      status: row.status as KnowledgeStatus,
      authorNodeId: row.author_node_id,
      createdAt: row.created_at,
    }
  }

  private mapRelation(row: any): RelationRow {
    return {
      id: row.id,
      sourceRef: row.source_ref,
      targetRef: row.target_ref,
      label: row.label as RelationLabel,
      reviewKind: (row.review_kind ?? null) as ReviewKind | null,
      reviewResult: (row.review_result ?? null) as ReviewVerdict | null,
      limitations: parseJson<string[]>(row.limitations_json, []),
      note: row.note,
      authorNodeId: row.author_node_id,
      createdAt: row.created_at,
    }
  }

  getKnowledge(id: string, rev?: number): KnowledgeRow | null {
    const row =
      rev !== undefined
        ? this.db.query("SELECT * FROM knowledge WHERE id = ? AND rev = ?").get(id, rev)
        : this.db.query("SELECT * FROM knowledge WHERE id = ? ORDER BY rev DESC LIMIT 1").get(id)
    return row ? this.mapKnowledge(row) : null
  }

  listLatestKnowledge(filter?: { kind?: string; status?: string }): KnowledgeRow[] {
    const rows = this.db
      .query(
        `SELECT k.* FROM knowledge k
         INNER JOIN (SELECT id, MAX(rev) as max_rev FROM knowledge GROUP BY id) latest
         ON k.id = latest.id AND k.rev = latest.max_rev
         ORDER BY k.created_at DESC, k.id DESC`,
      )
      .all() as any[]
    return rows
      .map((r) => this.mapKnowledge(r))
      .filter((k) => (!filter?.kind || k.kind === filter.kind) && (!filter?.status || k.status === filter.status))
  }

  recordKnowledge(
    sessionId: string,
    input: {
      kind: KnowledgeKind
      statement: string
      conditions?: string | null
      evidenceRefs?: string[]
      checks?: FieldCheckSpec[]
    },
  ): KnowledgeRow {
    if (!KNOWLEDGE_KINDS.includes(input.kind)) {
      throw new ResearchError("invalid_kind", `未知知识类型：${input.kind}`)
    }
    if (!input.statement?.trim()) throw new ResearchError("invalid_statement", "知识内容 statement 不能为空")
    const evaluatedChecks = evaluateFieldChecks(this.root, input.kind, input.checks, (r) => this.resolveObjectSha(r))
    return this.tx(() => {
      const project = this.requireProject()
      const sess = this.getSession(sessionId)
      if (!sess || sess.role === "specialist") throw new ResearchError("role_violation", "专家不能写入知识")
      const id = this.nextId("K", "knowledge")
      const now = nowIso()
      this.db
        .query(
          `INSERT INTO knowledge (id, rev, kind, statement, conditions, evidence_refs_json, checks_json, status, author_node_id, created_at)
           VALUES (?, 1, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.statement.trim(),
          input.conditions?.trim() ?? null,
          JSON.stringify(input.evidenceRefs ?? []),
          JSON.stringify(evaluatedChecks),
          sess.nodeId,
          now,
        )
      this.appendEventInTx(project.generation, sessionId, sess.nodeId, "knowledge.recorded", {
        id,
        rev: 1,
        kind: input.kind,
        checks: evaluatedChecks.map((c) => ({ ref: c.ref, path: c.path, result: c.result })),
      })
      return this.getKnowledge(id, 1)!
    })
  }

  /**
   * Version-exact reverse BFS impact propagation across historical knowledge revisions.
   * Traverses evidential support (`evidence_refs`, `grounded_in`, `depends_on`), intentionally
   * excluding `motivated_by` (inspiration/motivation is not evidential grounding).
   */
  private propagateImpactInTx(
    originId: string,
    originVersionRef: string,
    rootRefs: string[],
    changeKind: ChangeKind,
  ): { knowledge: string[]; publications: string[] } {
    if (!rootRefs.length) return { knowledge: [], publications: [] }
    const allKnow = this.db
      .query("SELECT id, rev, evidence_refs_json, status, impacted_by_json FROM knowledge ORDER BY id ASC, rev ASC")
      .all() as { id: string; rev: number; evidence_refs_json: string; status: string; impacted_by_json: string }[]
    const latestById = new Map<string, { rev: number; status: string; impactedBy: ImpactTrace[] }>()
    const statusByRef = new Map<string, string>()
    const citers = new Map<string, { userRef: string; via: string }[]>()
    const addEdge = (usedKey: string, userRef: string, via: string) => {
      const list = citers.get(usedKey) ?? []
      list.push({ userRef, via })
      citers.set(usedKey, list)
    }

    for (const row of allKnow) {
      const ref = `knowledge/${row.id}@${row.rev}`
      statusByRef.set(ref, row.status)
      const prev = latestById.get(row.id)
      if (!prev || row.rev > prev.rev) {
        latestById.set(row.id, {
          rev: row.rev,
          status: row.status,
          impactedBy: parseJson<ImpactTrace[]>(row.impacted_by_json, []),
        })
      }
      for (const ev of parseJson<string[]>(row.evidence_refs_json, [])) {
        try {
          const parsed = parseRef(ev)
          if (parsed.kind !== "knowledge") continue
          const key = parsed.rev !== undefined ? `knowledge/${parsed.id}@${parsed.rev}` : `knowledge/${parsed.id}`
          addEdge(key, ref, "evidence_refs")
        } catch {}
      }
    }

    // Only evidential support edges propagate (`grounded_in` / `depends_on`); `motivated_by` does not.
    const supportRels = this.db
      .query("SELECT source_ref, target_ref, label FROM relations WHERE label IN ('grounded_in', 'depends_on')")
      .all() as { source_ref: string; target_ref: string; label: string }[]
    for (const rel of supportRels) {
      try {
        const src = parseRef(rel.source_ref)
        const tgt = parseRef(rel.target_ref)
        if (src.kind !== "knowledge" || tgt.kind !== "knowledge") continue
        const srcRev = src.rev ?? latestById.get(src.id)?.rev
        if (!srcRev) continue
        const srcRef = `knowledge/${src.id}@${srcRev}`
        const tgtKey = tgt.rev !== undefined ? `knowledge/${tgt.id}@${tgt.rev}` : `knowledge/${tgt.id}`
        addEdge(tgtKey, srcRef, rel.label)
      } catch {}
    }

    const affected = new Map<string, string>()
    const frontier: string[] = []
    for (const r of rootRefs) {
      if (!affected.has(r)) {
        affected.set(r, "root")
        frontier.push(r)
      }
    }
    while (frontier.length) {
      const usedRef = frontier.shift()!
      const keys = [usedRef]
      try {
        const p = parseRef(usedRef)
        if (p.kind === "knowledge") keys.push(`knowledge/${p.id}`)
      } catch {}
      for (const key of keys) {
        for (const edge of citers.get(key) ?? []) {
          if (affected.has(edge.userRef)) continue
          affected.set(edge.userRef, edge.via)
          if (statusByRef.get(edge.userRef) !== "retracted") {
            frontier.push(edge.userRef)
          }
        }
      }
    }

    const challengedKnowledge: string[] = []
    for (const [ref, via] of affected) {
      if (via === "root") continue
      let parsed
      try {
        parsed = parseRef(ref)
      } catch {
        continue
      }
      if (parsed.kind !== "knowledge" || parsed.id === originId || parsed.rev === undefined) continue
      const latest = latestById.get(parsed.id)
      if (!latest || latest.rev !== parsed.rev) continue
      if (latest.status !== "active" && latest.status !== "challenged") continue
      const trace: ImpactTrace = { from: originVersionRef, changeKind, via }
      const nextTraces = [...latest.impactedBy, trace]
      latest.impactedBy = nextTraces
      latest.status = "challenged"
      this.db
        .query("UPDATE knowledge SET status = 'challenged', impacted_by_json = ? WHERE id = ? AND rev = ?")
        .run(JSON.stringify(nextTraces), parsed.id, parsed.rev)
      challengedKnowledge.push(ref)
    }

    // Collect publications pinning any affected knowledge version (top-level or item-level).
    const affectedPubs = new Set<string>()
    const pubRows = this.db.query("SELECT id, knowledge_refs_json FROM publications").all() as {
      id: string
      knowledge_refs_json: string
    }[]
    for (const row of pubRows) {
      if (parseJson<string[]>(row.knowledge_refs_json, []).some((r) => affected.has(r))) {
        affectedPubs.add(`pub/${row.id}`)
      }
    }
    const itemRows = this.db.query("SELECT pub_id, item_id, knowledge_refs_json FROM publication_items").all() as {
      pub_id: string
      item_id: string
      knowledge_refs_json: string
    }[]
    for (const row of itemRows) {
      if (parseJson<string[]>(row.knowledge_refs_json, []).some((r) => affected.has(r))) {
        affectedPubs.add(`pub/${row.pub_id}#${row.item_id}`)
      }
    }

    return { knowledge: challengedKnowledge, publications: [...affectedPubs] }
  }

  private verifyEvidenceRefsExistInTx(refs: string[]): { invalid: string[]; stale: string[] } {
    const invalid: string[] = []
    const stale: string[] = []
    for (const raw of refs) {
      let kp
      try {
        kp = parseRef(raw)
      } catch {
        invalid.push(raw)
        continue
      }
      if (kp.kind === "pub") {
        const pub = this.getPublication(kp.id)
        if (!pub || (kp.itemId && !pub.items.some((i) => i.itemId === kp.itemId))) {
          invalid.push(raw)
        }
      } else if (kp.kind === "spec") {
        const spec = this.getSpecialist(kp.id)
        if (!spec || !spec.reportSha256) invalid.push(raw)
      } else if (kp.kind === "knowledge") {
        const entry = this.getKnowledge(kp.id, kp.rev)
        if (!entry) {
          invalid.push(raw)
          continue
        }
        const latest = this.getKnowledge(kp.id)!
        const invalidatedSincePin =
          kp.rev !== undefined &&
          latest.rev > kp.rev &&
          Boolean(
            this.db
              .query("SELECT 1 FROM knowledge WHERE id = ? AND rev > ? AND change_kind IN ('retract', 'correct', 'narrow') LIMIT 1")
              .get(kp.id, kp.rev),
          )
        if (latest.status === "retracted" || latest.status === "challenged" || invalidatedSincePin) {
          stale.push(raw)
        }
      }
    }
    return { invalid, stale }
  }

  private findInvalidatedKnowledgeRefsInTx(refs: string[]): string[] {
    return this.verifyEvidenceRefsExistInTx(refs).stale
  }

  reviseKnowledge(
    sessionId: string,
    input: {
      ref: string
      statement?: string
      conditions?: string | null
      evidenceRefs?: string[]
      checks?: FieldCheckSpec[]
      status?: KnowledgeStatus
      changeKind?: ChangeKind
      affectedScopeMode?: AffectedScopeMode
      affectedScope?: string[]
      reason: string
    },
  ): KnowledgeRow & { affected: { knowledge: string[]; publications: string[] } } {
    const parsed = parseRef(input.ref)
    if (parsed.kind !== "knowledge") throw new ResearchError("invalid_ref", `需要 knowledge/K-xxx[@rev] 引用：${input.ref}`)
    if (input.changeKind !== undefined && !CHANGE_KINDS.includes(input.changeKind)) {
      throw new ResearchError("invalid_change", `非法 change_kind：${input.changeKind}`)
    }
    if (input.affectedScopeMode !== undefined && !AFFECTED_SCOPE_MODES.includes(input.affectedScopeMode)) {
      throw new ResearchError("invalid_change", `非法 affected_scope_mode：${input.affectedScopeMode}`)
    }

    // Pre-evaluate field checks outside the SQLite write lock so file I/O + JSON parsing never stalls writers.
    let preEvaluatedChecks: FieldCheckResult[] | undefined
    if (input.checks !== undefined && input.changeKind !== "reword") {
      const preview = this.getKnowledge(parsed.id)
      if (!preview) throw new ResearchError("not_found", `知识条目不存在：${parsed.id}`)
      preEvaluatedChecks = evaluateFieldChecks(this.root, preview.kind, input.checks, (r) => this.resolveObjectSha(r))
    }

    return this.tx(() => {
      const project = this.requireProject()
      const sess = this.getSession(sessionId)
      if (!sess || sess.role === "specialist") throw new ResearchError("role_violation", "专家不能修订知识")
      const current = this.getKnowledge(parsed.id)
      if (!current) throw new ResearchError("not_found", `知识条目不存在：${parsed.id}`)
      if (parsed.rev !== undefined && parsed.rev !== current.rev) {
        throw new ResearchError("revision_conflict", `${parsed.id} 当前最新版本为 @${current.rev}，请基于最新版修订`)
      }

      if (input.status !== undefined) {
        if (input.status === "superseded") {
          throw new ResearchError("invalid_change", "superseded 是内部版本更替标记，不能由调用方设置")
        }
        if (!["active", "challenged", "retracted"].includes(input.status)) {
          throw new ResearchError("invalid_change", `非法知识状态：${String(input.status)}`)
        }
      }
      const retracts = input.status === "retracted" || input.changeKind === "retract"
      if (input.status === "retracted" && input.changeKind && input.changeKind !== "retract") {
        throw new ResearchError("invalid_change", "撤回知识必须使用 change_kind='retract'")
      }
      const nextStatement = (input.statement ?? current.statement).trim()
      if (!nextStatement) throw new ResearchError("invalid_statement", "知识内容 statement 不能为空")
      const nextConditions = input.conditions !== undefined ? input.conditions : current.conditions
      const nextEvidenceRefs = input.evidenceRefs ?? current.evidenceRefs
      const hasSubstantiveEdit =
        nextStatement !== current.statement ||
        nextConditions !== current.conditions ||
        JSON.stringify(nextEvidenceRefs) !== JSON.stringify(current.evidenceRefs) ||
        input.checks !== undefined

      // Default omitted changeKind to "correct" when substantive fields change, matching v0.2.11 semantics.
      const changeKind: ChangeKind = retracts
        ? "retract"
        : (input.changeKind ?? (hasSubstantiveEdit ? "correct" : "reword"))
      if (changeKind !== "reword" && input.affectedScopeMode === "none") {
        throw new ResearchError("invalid_change", `${changeKind} 修订不能声明 affected_scope_mode='none'`)
      }

      let nextStatus: KnowledgeStatus
      let nextImpactedBy: ImpactTrace[] = [...current.impactedBy]
      if (retracts) {
        nextStatus = "retracted"
      } else if (changeKind === "reword") {
        if (
          nextConditions !== current.conditions ||
          JSON.stringify(nextEvidenceRefs) !== JSON.stringify(current.evidenceRefs) ||
          input.checks !== undefined
        ) {
          throw new ResearchError("invalid_change", "reword 仅限措辞调整，不能修改 conditions / evidence_refs / checks；请改用 correct 或 narrow")
        }
        if (current.status === "challenged") {
          if (input.status === "active") {
            throw new ResearchError("invalid_change", "reword 不能解除 challenged 状态；请用 correct / narrow 实质修正或 retract 撤回")
          }
          nextStatus = input.status ?? "challenged"
        } else {
          nextStatus = input.status ?? "active"
        }
      } else {
        // correct / narrow
        const prevFailedChecks = current.checks.filter((c) => c.result !== "consistent")
        if (prevFailedChecks.length > 0 && preEvaluatedChecks !== undefined) {
          if (preEvaluatedChecks.length === 0) {
            throw new ResearchError(
              "invalid_change",
              "当前版本存在未通过字段检查，不能传空 checks: [] 清除；请修正检查使其通过，或使用 change_kind='retract' 撤回",
            )
          }
          const prevConsistentKeys = new Set(
            current.checks
              .filter((c) => c.result === "consistent")
              .map((c) => JSON.stringify([c.ref, c.path, c.op, c.value, c.tolerance ?? null])),
          )
          const hasReplacementCheck = preEvaluatedChecks.some(
            (c) => !prevConsistentKeys.has(JSON.stringify([c.ref, c.path, c.op, c.value, c.tolerance ?? null])),
          )
          if (!hasReplacementCheck) {
            throw new ResearchError(
              "invalid_change",
              "当前版本存在未通过字段检查，不能仅删除失败检查；请提供修正后的新检查项，或使用 change_kind='retract' 撤回",
            )
          }
        }
        nextStatus = input.status ?? "active"
        if (current.status === "challenged" && nextStatus === "active") {
          if (!hasSubstantiveEdit) {
            throw new ResearchError("invalid_change", `${changeKind} 解除 challenged 必须包含实质性的陈述、条件、依据或字段检查修订`)
          }
          if (!nextEvidenceRefs.length) {
            throw new ResearchError(
              "invalid_change",
              `${changeKind} 解除 challenged 必须提供至少一条有效的 evidence_refs 依据（不能通过清空依据解除质疑）`,
            )
          }
          const { invalid, stale } = this.verifyEvidenceRefsExistInTx(nextEvidenceRefs)
          if (invalid.length) {
            throw new ResearchError("invalid_ref", `解除 challenged 提供的 evidence_refs 必须指向已存在的有效引用：${invalid.join(", ")}`)
          }
          if (stale.length) {
            nextStatus = "challenged"
            if (!nextImpactedBy.length) {
              nextImpactedBy = stale.map((r) => ({ from: r, changeKind, via: "evidence_refs" }))
            }
          }
        }
      }

      let scopeMode: AffectedScopeMode =
        input.affectedScopeMode ??
        (changeKind === "retract" || changeKind === "correct"
          ? "unknown"
          : changeKind === "narrow"
            ? "versions"
            : "none")
      let scopeRefs: string[] = []
      if (scopeMode !== "versions") {
        if (input.affectedScope?.length) {
          throw new ResearchError("invalid_change", `affected_scope_mode='${scopeMode}' 时 affected_scope 必须为空`)
        }
      } else {
        const rawScope = input.affectedScope?.length
          ? input.affectedScope
          : input.affectedScopeMode === undefined && changeKind === "narrow"
            ? [`knowledge/${current.id}@${current.rev}`]
            : []
        if (!rawScope.length) {
          throw new ResearchError("invalid_change", "affected_scope_mode='versions' 时必须提供非空 affected_scope")
        }
        const seen = new Set<string>()
        for (const item of rawScope) {
          const p = parseRef(item)
          if (p.kind !== "knowledge" || p.id !== current.id || p.rev === undefined || p.rev > current.rev) {
            throw new ResearchError("invalid_change", `affected_scope 只能指定 ${current.id} 已存在的历史版本：${item}`)
          }
          if (!this.getKnowledge(p.id, p.rev)) {
            throw new ResearchError("invalid_change", `affected_scope 指定版本不存在：${item}`)
          }
          const exact = `knowledge/${p.id}@${p.rev}`
          if (!seen.has(exact)) {
            seen.add(exact)
            scopeRefs.push(exact)
          }
        }
      }

      const nextChecks: FieldCheckResult[] =
        preEvaluatedChecks !== undefined ? preEvaluatedChecks : nextStatus === "retracted" ? [] : current.checks

      const nextRev = current.rev + 1
      const oldRef = `knowledge/${current.id}@${current.rev}`
      const newRef = `knowledge/${current.id}@${nextRev}`
      const now = nowIso()
      this.db.query("UPDATE knowledge SET status = 'superseded' WHERE id = ? AND rev = ?").run(current.id, current.rev)
      this.db
        .query(
          `INSERT INTO knowledge (id, rev, kind, statement, conditions, evidence_refs_json, checks_json, change_kind, impacted_by_json, status, author_node_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          current.id,
          nextRev,
          current.kind,
          nextStatement,
          nextConditions,
          JSON.stringify(nextEvidenceRefs),
          JSON.stringify(nextChecks),
          changeKind,
          JSON.stringify(nextImpactedBy),
          nextStatus,
          sess.nodeId,
          now,
        )

      // Preserve outgoing evidential links on all non-retracted revisions (reword, correct, narrow) so later upstream retractions still propagate.
      if (!retracts) {
        const carryOut = this.db
          .query(
            "SELECT target_ref, label, review_kind, review_result, limitations_json, note, author_node_id FROM relations WHERE source_ref = ? AND label IN ('grounded_in', 'depends_on')",
          )
          .all(oldRef) as any[]
        for (const r of carryOut) {
          // When a substantive correct/narrow resolves a challenge on fresh evidence, skip copying edges targeting already-invalidated upstream items.
          if (changeKind !== "reword" && current.status === "challenged" && nextStatus === "active") {
            const targetCheck = this.verifyEvidenceRefsExistInTx([r.target_ref])
            if (targetCheck.stale.length || targetCheck.invalid.length) continue
          }
          this.db
            .query(
              `INSERT INTO relations (source_ref, target_ref, label, review_kind, review_result, limitations_json, note, author_node_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(newRef, r.target_ref, r.label, r.review_kind, r.review_result, r.limitations_json, r.note, r.author_node_id, now)
        }
      }
      if (changeKind === "reword" || nextStatus === "challenged") {
        const carryChallenges = this.db
          .query(
            "SELECT source_ref, label, review_kind, review_result, limitations_json, note, author_node_id FROM relations WHERE target_ref = ? AND (label = 'challenges' OR review_result = 'challenges')",
          )
          .all(oldRef) as any[]
        for (const r of carryChallenges) {
          this.db
            .query(
              `INSERT INTO relations (source_ref, target_ref, label, review_kind, review_result, limitations_json, note, author_node_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(r.source_ref, newRef, r.label, r.review_kind, r.review_result, r.limitations_json, r.note, r.author_node_id, now)
        }
      }

      let rootRefs: string[] = []
      if (scopeMode === "versions") {
        rootRefs = scopeRefs
      } else if (scopeMode === "unknown") {
        const priorRows = this.db
          .query("SELECT rev FROM knowledge WHERE id = ? AND rev < ? ORDER BY rev ASC")
          .all(current.id, nextRev) as { rev: number }[]
        rootRefs = priorRows.map((r) => `knowledge/${current.id}@${r.rev}`)
      }
      const affected = this.propagateImpactInTx(current.id, newRef, rootRefs, changeKind)

      this.appendEventInTx(project.generation, sessionId, sess.nodeId, "knowledge.revised", {
        id: current.id,
        fromRev: current.rev,
        toRev: nextRev,
        changeKind,
        affectedScopeMode: scopeMode,
        affected,
        reason: input.reason,
      })
      return { ...this.getKnowledge(current.id, nextRev)!, affected }
    })
  }

  addRelation(
    sessionId: string,
    input: {
      sourceRef: string
      targetRef: string
      label: RelationLabel
      reviewKind?: ReviewKind | null
      reviewResult?: ReviewVerdict | null
      limitations?: string[]
      note?: string | null
    },
  ): RelationRow {
    if (!RELATION_LABELS.includes(input.label)) {
      throw new ResearchError("invalid_label", `未知关系类型：${input.label}`)
    }
    if (input.reviewKind !== undefined && input.reviewKind !== null && !REVIEW_KINDS.includes(input.reviewKind)) {
      throw new ResearchError("invalid_review_kind", `未知审阅类型：${input.reviewKind}`)
    }
    if (input.reviewResult !== undefined && input.reviewResult !== null && !REVIEW_VERDICTS.includes(input.reviewResult)) {
      throw new ResearchError("invalid_review_result", `未知审阅结果：${input.reviewResult}`)
    }
    const limitations = (input.limitations ?? []).map((s) => s.trim()).filter(Boolean)
    return this.tx(() => {
      const project = this.requireProject()
      const sess = this.getSession(sessionId)
      if (!sess || sess.role === "specialist") throw new ResearchError("role_violation", "专家不能写入关系")
      const now = nowIso()
      const res = this.db
        .query(
          `INSERT INTO relations (source_ref, target_ref, label, review_kind, review_result, limitations_json, note, author_node_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.sourceRef.trim(),
          input.targetRef.trim(),
          input.label,
          input.reviewKind ?? null,
          input.reviewResult ?? null,
          JSON.stringify(limitations),
          input.note?.trim() ?? null,
          sess.nodeId,
          now,
        )
      if (input.label === "challenges" || input.reviewResult === "challenges") {
        try {
          const target = parseRef(input.targetRef)
          if (target.kind === "knowledge") {
            const latest = this.getKnowledge(target.id)
            if (latest && latest.status === "active") {
              this.db.query("UPDATE knowledge SET status = 'challenged' WHERE id = ? AND rev = ?").run(latest.id, latest.rev)
            }
          }
        } catch {
          // Non-knowledge target (e.g. pub/P-001#report) still blocks answered via relations table check.
        }
      }
      this.appendEventInTx(project.generation, sessionId, sess.nodeId, "relation.added", {
        sourceRef: input.sourceRef,
        targetRef: input.targetRef,
        label: input.label,
        ...(input.reviewKind ? { reviewKind: input.reviewKind, reviewResult: input.reviewResult ?? null } : {}),
      })
      const row = this.db.query("SELECT * FROM relations WHERE id = ?").get(Number(res.lastInsertRowid)) as any
      return this.mapRelation(row)
    })
  }

  updateCheckpoint(
    sessionId: string,
    state: string,
    expectedVer?: number,
    targetNodeId?: string,
  ): { target: string; version: number; checkpoint: string } {
    return this.tx(() => {
      const project = this.requireProject()
      const sess = this.getSession(sessionId)
      if (!sess || sess.role === "specialist") throw new ResearchError("role_violation", "专家不能写入 checkpoint")
      const nodeId = targetNodeId ?? sess.nodeId
      const now = nowIso()
      if (!nodeId) {
        // Project-level checkpoint stored as event + meta counter.
        const verRow = this.db.query("SELECT value FROM meta WHERE key = 'project_checkpoint_ver'").get() as { value: string } | null
        const curVer = verRow ? Number(verRow.value) : 0
        if (expectedVer !== undefined && expectedVer !== curVer) {
          throw new ResearchError("checkpoint_conflict", `项目 checkpoint 版本冲突：期望 ${expectedVer}，当前 ${curVer}`)
        }
        const nextVer = curVer + 1
        this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('project_checkpoint', ?)").run(state)
        this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('project_checkpoint_ver', ?)").run(String(nextVer))
        this.appendEventInTx(project.generation, sessionId, null, "checkpoint.updated", { version: nextVer })
        return { target: "project", version: nextVer, checkpoint: state }
      }
      const node = this.getNode(nodeId)
      if (!node) throw new ResearchError("node_not_found", `节点不存在：${nodeId}`)
      if (expectedVer !== undefined && expectedVer !== node.checkpointVer) {
        throw new ResearchError("checkpoint_conflict", `节点 ${nodeId} checkpoint 版本冲突：期望 ${expectedVer}，当前 ${node.checkpointVer}`)
      }
      const nextVer = node.checkpointVer + 1
      this.db
        .query("UPDATE nodes SET checkpoint = ?, checkpoint_ver = ?, updated_at = ? WHERE id = ?")
        .run(state, nextVer, now, nodeId)
      return { target: nodeId, version: nextVer, checkpoint: state }
    })
  }

  getProjectCheckpoint(): { checkpoint: string | null; version: number } {
    const text = this.db.query("SELECT value FROM meta WHERE key = 'project_checkpoint'").get() as { value: string } | null
    const ver = this.db.query("SELECT value FROM meta WHERE key = 'project_checkpoint_ver'").get() as { value: string } | null
    return { checkpoint: text?.value ?? null, version: ver ? Number(ver.value) : 0 }
  }

  // ---------- Specialists ----------

  private mapSpecialist(row: any): SpecialistRow {
    return {
      id: row.id,
      parentTaskId: row.parent_task_id,
      parentSessionId: row.parent_session_id,
      nodeId: row.node_id,
      sessionId: row.session_id,
      label: row.label,
      prompt: row.prompt,
      mode: row.mode as SpecialistMode,
      assignedRefs: parseJson<string[]>(row.assigned_refs_json, []),
      tools: parseJson<string[]>(row.tools_json, []),
      status: row.status as SpecialistStatus,
      exitVerified: Boolean(row.exit_verified),
      error: row.error,
      reportSha256: row.report_sha256,
      reportPreview: row.report_preview,
      createdAt: row.created_at,
      endedAt: row.ended_at,
    }
  }

  getSpecialist(id: string): SpecialistRow | null {
    const row = this.db.query("SELECT * FROM specialists WHERE id = ?").get(id)
    return row ? this.mapSpecialist(row) : null
  }

  listSpecialists(nodeId?: string): SpecialistRow[] {
    const rows = nodeId
      ? (this.db.query("SELECT * FROM specialists WHERE node_id = ? ORDER BY created_at ASC").all(nodeId) as any[])
      : (this.db.query("SELECT * FROM specialists ORDER BY created_at DESC").all() as any[])
    return rows.map((r) => this.mapSpecialist(r))
  }

  listActiveSpecialists(): SpecialistRow[] {
    return (
      this.db
        .query(
          "SELECT * FROM specialists WHERE status IN ('starting', 'running') OR (status = 'unverified' AND exit_verified = 0) ORDER BY created_at ASC",
        )
        .all() as any[]
    ).map((r) => this.mapSpecialist(r))
  }

  listUnverifiedSpecialists(nodeId?: string): SpecialistRow[] {
    const rows = nodeId
      ? (this.db
          .query("SELECT * FROM specialists WHERE node_id = ? AND status = 'unverified' AND exit_verified = 0 ORDER BY created_at ASC")
          .all(nodeId) as any[])
      : (this.db
          .query("SELECT * FROM specialists WHERE status = 'unverified' AND exit_verified = 0 ORDER BY created_at ASC")
          .all() as any[])
    return rows.map((r) => this.mapSpecialist(r))
  }

  markSpecialistExitVerified(specialistId: string): boolean {
    const res = this.db
      .query("UPDATE specialists SET exit_verified = 1 WHERE id = ? AND status = 'unverified' AND exit_verified = 0")
      .run(specialistId)
    return res.changes > 0
  }

  markSpecialistExitVerifiedBySession(sessionId: string): boolean {
    const res = this.db
      .query("UPDATE specialists SET exit_verified = 1 WHERE session_id = ? AND status = 'unverified' AND exit_verified = 0")
      .run(sessionId)
    return res.changes > 0
  }

  createSpecialist(
    parentSessionId: string,
    input: {
      label: string
      prompt: string
      mode: SpecialistMode
      inputs: string[]
      tools: string[]
      fanoutLimit: number
    },
  ): SpecialistRow {
    return this.tx(() => {
      const project = this.requireProject()
      const parent = this.getSession(parentSessionId)
      if (!parent || parent.role !== "node" || !parent.nodeId) {
        throw new ResearchError("role_violation", "仅节点执行会话可委派专家")
      }
      const activeCount = (
        this.db
          .query(
            "SELECT COUNT(*) as c FROM specialists WHERE node_id = ? AND (status IN ('starting', 'running') OR (status = 'unverified' AND exit_verified = 0))",
          )
          .get(parent.nodeId) as { c: number }
      ).c
      if (activeCount >= input.fanoutLimit) {
        throw new ResearchError("fanout_exceeded", `节点 ${parent.nodeId} 并发专家已达上限（${input.fanoutLimit}）`)
      }
      // Validate assigned references exist; blind specialists may only read frozen pub/spec inputs.
      for (const ref of input.inputs) {
        const parsed = parseRef(ref)
        if (input.mode === "blind" && parsed.kind === "knowledge") {
          throw new ResearchError("blind_input_invalid", `盲评专家仅接受已发布的固定材料（pub/P-…#item 或 spec/S-…）：${ref}`)
        }
        this.resolveObjectSha(ref)
      }
      const id = this.nextId("S", "specialist")
      const now = nowIso()
      this.db
        .query(
          `INSERT INTO specialists (id, parent_task_id, parent_session_id, node_id, label, prompt, mode, assigned_refs_json, tools_json, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?)`,
        )
        .run(
          id,
          parent.taskId,
          parentSessionId,
          parent.nodeId,
          input.label.trim(),
          input.prompt,
          input.mode,
          JSON.stringify(input.inputs),
          JSON.stringify(input.tools),
          now,
        )
      this.appendEventInTx(project.generation, parentSessionId, parent.nodeId, "specialist.created", {
        id,
        label: input.label,
        mode: input.mode,
      })
      return this.getSpecialist(id)!
    })
  }

  bindSpecialistSession(specialistId: string, childSessionId: string, directory: string): SpecialistRow {
    return this.tx(() => {
      const spec = this.getSpecialist(specialistId)
      if (!spec) throw new ResearchError("not_found", `专家任务不存在：${specialistId}`)
      this.db
        .query("UPDATE specialists SET session_id = ?, status = 'running' WHERE id = ?")
        .run(childSessionId, specialistId)
      this.registerSessionInTx(childSessionId, "specialist", spec.nodeId, specialistId, directory)
      if (!this.getUsageWatermark(childSessionId)) this.setUsageWatermark(childSessionId, 0, 0)
      return this.getSpecialist(specialistId)!
    })
  }

  finishSpecialist(
    specialistId: string,
    input: {
      status: SpecialistStatus
      exitVerified: boolean
      error?: string | null
      reportText?: string | null
    },
  ): SpecialistRow {
    let reportSha: string | null = null
    let preview: string | null = null
    if (input.reportText && input.reportText.trim()) {
      const stored = storeBytes(this.root, Buffer.from(input.reportText, "utf8"), "text/markdown")
      reportSha = stored.sha256
      preview = input.reportText.slice(0, 1600)
    }
    return this.tx(() => {
      const spec = this.getSpecialist(specialistId)
      if (!spec) throw new ResearchError("not_found", `专家任务不存在：${specialistId}`)
      const now = nowIso()
      this.db
        .query(
          `UPDATE specialists
           SET status = ?, exit_verified = ?, error = ?,
               report_sha256 = COALESCE(?, report_sha256),
               report_preview = COALESCE(?, report_preview),
               ended_at = ?
           WHERE id = ?`,
        )
        .run(input.status, input.exitVerified ? 1 : 0, input.error ?? null, reportSha, preview, now, specialistId)
      const project = this.getProject()
      if (project) {
        this.appendEventInTx(project.generation, spec.parentSessionId, spec.nodeId, "specialist.finished", {
          id: specialistId,
          status: input.status,
          exitVerified: input.exitVerified,
        })
      }
      return this.getSpecialist(specialistId)!
    })
  }

  /** Copy a frozen pub/spec artifact byte-for-byte into the calling node's own workspace directory. */
  stageToNodeWorkspace(sessionId: string, ref: string, copyTo: string): StageResult {
    const project = this.requireProject()
    const sess = this.getSession(sessionId)
    if (!sess || sess.role !== "node" || !sess.nodeId) {
      throw new ResearchError("role_violation", "仅节点执行会话可使用 research_query(copy_to) 将制品复制到节点工作区")
    }
    if (sess.pauseReason === "finished") {
      throw new ResearchError("session_finished", "当前节点会话已结束，不能写入节点工作区")
    }
    if (project.state !== "running") {
      throw new ResearchError("project_not_running", "研究未处于运行中状态，不能写入节点工作区")
    }
    const node = this.getNode(sess.nodeId)
    const workspacePath = node?.workspacePath ?? ensureNodeWorkspace(this.root, sess.nodeId)
    const resolved = this.resolveObjectSha(ref)
    const canonicalRef = resolved.pub && resolved.itemId ? `pub/${resolved.pub.id}#${resolved.itemId}` : ref.trim()
    const staged = stageObjectToWorkspace(this.root, workspacePath, canonicalRef, resolved.sha256, copyTo)
    this.appendEvent(sessionId, sess.nodeId, "artifact.staged", {
      ref: canonicalRef,
      path: staged.path,
      workspacePath: staged.workspacePath,
      sha256: staged.sha256,
      bytes: staged.bytes,
    })
    return staged
  }

  // ---------- Conclusion ----------

  /** Resolve a `pub/P-xxx[#item]` or `spec/S-xxx` ref to its verified SHA-256 hash. */
  resolveObjectSha(ref: string): { sha256: string; relPath: string; itemId?: string; pub?: PublicationRow } {
    const parsed = parseRef(ref)
    if (parsed.kind === "pub") {
      const pub = this.getPublication(parsed.id)
      if (!pub) throw new ResearchError("ref_not_found", `发布不存在：${ref}`)
      if (!pub.items.length) throw new ResearchError("ref_empty", `发布 ${parsed.id} 不包含任何文件条目`)
      if (parsed.itemId) {
        const item = pub.items.find((i) => i.itemId === parsed.itemId)
        if (!item) throw new ResearchError("ref_not_found", `发布条目不存在：${ref}`)
        verifyObject(this.root, item.sha256)
        return { sha256: item.sha256, relPath: item.relPath, itemId: item.itemId, pub }
      }
      for (const item of pub.items) verifyObject(this.root, item.sha256)
      const primary = pub.items[0]!
      return { sha256: primary.sha256, relPath: primary.relPath, itemId: primary.itemId, pub }
    }
    if (parsed.kind === "spec") {
      const spec = this.getSpecialist(parsed.id)
      if (!spec || !spec.reportSha256) throw new ResearchError("ref_not_found", `专家报告不存在：${ref}`)
      verifyObject(this.root, spec.reportSha256)
      return { sha256: spec.reportSha256, relPath: `${spec.id}.md` }
    }
    throw new ResearchError("invalid_ref", `该引用不是文件对象：${ref}`)
  }

  conclude(
    sessionId: string,
    input: ConcludeInput,
  ): { conclusion: ConclusionRow; exported?: ExportResult; exportError?: string } {
    if (!input.summary?.trim()) throw new ResearchError("invalid_summary", "结项必须填写 summary")
    if (!["answered", "partial", "unresolved"].includes(input.outcome)) {
      throw new ResearchError("invalid_outcome", `非法结项结果：${input.outcome}`)
    }
    if ((input.outcome === "partial" || input.outcome === "unresolved") && !input.gaps?.length) {
      throw new ResearchError("gaps_required", "outcome 为 partial 或 unresolved 时必须填写非空 gaps")
    }
    if (!["unreviewed", "partial", "reviewed"].includes(input.review?.status)) {
      throw new ResearchError("invalid_review", "review.status 必须为 unreviewed / partial / reviewed")
    }
    if (input.review.status !== "unreviewed" && !input.review.refs?.length) {
      throw new ResearchError("review_refs_required", `review.status=${input.review.status} 时必须提供 review.refs`)
    }
    if (input.review.status !== "reviewed" && !input.review.limitations?.length) {
      throw new ResearchError("review_limitations_required", `review.status=${input.review.status} 时必须提供 review.limitations`)
    }

    const resolvedFinal = this.resolveObjectSha(input.finalRef)
    if (!resolvedFinal.pub || resolvedFinal.pub.status !== "complete") {
      throw new ResearchError("final_ref_incomplete", "final_ref 必须指向 status='complete' 的已发布材料")
    }
    for (const ref of input.review.refs) this.resolveObjectSha(ref)

    const conclusion = this.tx(() => {
      const project = this.requireProject()
      const sess = this.getSession(sessionId)
      if (!sess || sess.role !== "main") throw new ResearchError("role_violation", "仅主协调会话可调用 research_conclude")
      const activeTasks = this.listTasks({ status: ["running", "queued", "paused"] }).filter(
        (t) => t.status !== "paused" || t.generation === project.generation,
      )
      if (activeTasks.length) {
        throw new ResearchError("active_tasks_exist", `仍有未结束的节点任务（${activeTasks.map((t) => t.id).join(", ")}），无法结项`)
      }
      const activeSpecs = this.listActiveSpecialists()
      if (activeSpecs.length) {
        throw new ResearchError(
          "active_specialists_exist",
          `仍有未核实退出的活跃专家（${activeSpecs.map((s) => s.id).join(", ")}），请待其退出核实后再结项`,
        )
      }
      if (input.outcome === "answered") {
        const challengedKnowledge = this.listLatestKnowledge({ status: "challenged" })
        const pub = resolvedFinal.pub!
        const parsedFinal = parseRef(input.finalRef)
        const finalItems = parsedFinal.itemId ? pub.items.filter((i) => i.itemId === parsedFinal.itemId) : pub.items
        const finalShas = [...new Set(finalItems.map((i) => i.sha256))]
        const challengeTargets = new Set<string>([input.finalRef.trim(), `pub/${pub.id}`])
        for (const item of finalItems) challengeTargets.add(`pub/${pub.id}#${item.itemId}`)
        if (finalShas.length) {
          const shaPlaceholders = finalShas.map(() => "?").join(",")
          const matchingItems = this.db
            .query(`SELECT pub_id, item_id, sha256 FROM publication_items WHERE sha256 IN (${shaPlaceholders})`)
            .all(...finalShas) as { pub_id: string; item_id: string; sha256: string }[]
          const candidatePubIds = new Set<string>()
          for (const row of matchingItems) {
            challengeTargets.add(`pub/${row.pub_id}#${row.item_id}`)
            candidatePubIds.add(row.pub_id)
          }
          // Inherit whole-pub challenges when a challenged publication's primary item SHA is republished unchanged.
          for (const pid of candidatePubIds) {
            const oldItems = this.loadPubItems(pid)
            if (oldItems.length && finalShas.includes(oldItems[0]!.sha256)) {
              challengeTargets.add(`pub/${pid}`)
            }
          }
        }
        const targetList = [...challengeTargets]
        const placeholders = targetList.map(() => "?").join(",")
        const directChallenge = this.db
          .query(
            `SELECT id FROM relations WHERE (label = 'challenges' OR review_result = 'challenges') AND target_ref IN (${placeholders}) LIMIT 1`,
          )
          .get(...targetList)
        const failedChecks = this.listLatestKnowledge({ status: "active" }).filter((k) =>
          k.checks.some((c) => c.result !== "consistent"),
        )
        if (failedChecks.length) {
          const detail = failedChecks
            .map((k) => {
              const verdicts = [...new Set(k.checks.filter((c) => c.result !== "consistent").map((c) => c.result))].join("/")
              return `knowledge/${k.id}@${k.rev}(${verdicts})`
            })
            .join(", ")
          throw new ResearchError(
            "inconsistent_field_checks",
            `存在字段检查不一致或无法核验的主张（${detail}）；请先核实并修订，或将 outcome 设为 partial。`,
          )
        }
        // Check pinned knowledge_refs bound to final_ref's publication/items for retracted or invalidated versions.
        const boundKnowRefs = new Set<string>(pub.knowledgeRefs)
        for (const item of finalItems) {
          for (const kr of item.knowledgeRefs) boundKnowRefs.add(kr)
        }
        const staleBound = this.findInvalidatedKnowledgeRefsInTx([...boundKnowRefs])
        if (challengedKnowledge.length || directChallenge || staleBound.length) {
          const detail = staleBound.length ? `（最终成稿绑定了已撤回/已变更/受质疑主张：${staleBound.join(", ")}）` : ""
          throw new ResearchError(
            "unresolved_challenges",
            `存在未处置的异议（challenged）${detail}；请先修订/回应异议，或将 outcome 设为 partial 并在 gaps 中记录。`,
          )
        }
      }
      if (input.review.status === "reviewed") {
        this.verifyReviewedRefsInTx(resolvedFinal.pub!, resolvedFinal.sha256, input.review.refs)
      }
      const now = nowIso()
      this.db
        .query(
          `INSERT OR REPLACE INTO conclusions
           (generation, summary, final_ref, outcome, gaps_json, review_status, review_refs_json, review_limitations_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          project.generation,
          input.summary.trim(),
          input.finalRef.trim(),
          input.outcome,
          JSON.stringify(input.gaps ?? []),
          input.review.status,
          JSON.stringify(input.review.refs ?? []),
          JSON.stringify(input.review.limitations ?? []),
          now,
        )
      this.db
        .query(
          `UPDATE project SET state = 'concluded', pause_reason = NULL,
             pending_question = NULL, pending_options_json = '[]',
             deliverable_ref = ?, updated_at = ? WHERE id = 1`,
        )
        .run(input.finalRef.trim(), now)
      this.appendEventInTx(project.generation, sessionId, null, "project.concluded", {
        finalRef: input.finalRef.trim(),
        outcome: input.outcome,
      })
      return this.getConclusion(project.generation)!
    })

    if (!input.exportTo) return { conclusion }
    try {
      const exported = exportObject(this.root, input.finalRef.trim(), resolvedFinal.sha256, input.exportTo)
      this.db.query("UPDATE conclusions SET exported_to = ? WHERE generation = ?").run(exported.targetPath, conclusion.generation)
      return { conclusion: this.getConclusion(conclusion.generation)!, exported }
    } catch (error) {
      return { conclusion, exportError: error instanceof Error ? error.message : String(error) }
    }
  }

  private verifyReviewedRefsInTx(finalPub: PublicationRow, finalSha: string, reviewRefs: string[]): void {
    const nodeAuthoredSameSha = Boolean(
      this.db
        .query(
          `SELECT 1 FROM publication_items pi
           JOIN publications p ON p.id = pi.pub_id
           WHERE pi.sha256 = ? AND p.node_id IS NOT NULL LIMIT 1`,
        )
        .get(finalSha),
    )
    const isMainNovelSynthesis = finalPub.nodeId === null && !nodeAuthoredSameSha
    const pubSeq = (pubId: string): number | null =>
      (
        this.db
          .query(
            "SELECT id FROM events WHERE kind = 'publication.created' AND json_extract(payload_json, '$.pubId') = ? ORDER BY id ASC LIMIT 1",
          )
          .get(pubId) as { id: number } | null
      )?.id ?? null
    const specSeq = (specId: string): number | null =>
      (
        this.db
          .query(
            "SELECT id FROM events WHERE kind = 'specialist.finished' AND json_extract(payload_json, '$.id') = ? ORDER BY id DESC LIMIT 1",
          )
          .get(specId) as { id: number } | null
      )?.id ?? null

    const earliest = this.db
      .query(
        `SELECT p.id, p.created_at FROM publications p
         JOIN publication_items pi ON pi.pub_id = p.id
         WHERE pi.sha256 = ? ORDER BY p.created_at ASC, p.id ASC LIMIT 1`,
      )
      .get(finalSha) as { id: string; created_at: string } | null
    const anchorPubId = earliest?.id ?? finalPub.id
    const anchorCreatedAt = earliest?.created_at ?? finalPub.createdAt
    const anchorSeq = pubSeq(anchorPubId)

    let hasIndependent = false
    let hasPostFinal = false
    for (const ref of reviewRefs) {
      const parsed = parseRef(ref)
      if (parsed.kind === "spec") {
        const spec = this.getSpecialist(parsed.id)
        if (!spec || spec.status !== "completed") continue
        hasIndependent = true
        const seq = specSeq(spec.id)
        if ((anchorSeq !== null && seq !== null && seq > anchorSeq) || (spec.endedAt ?? spec.createdAt) > anchorCreatedAt) {
          hasPostFinal = true
        }
      } else if (parsed.kind === "pub") {
        if (parsed.id === finalPub.id || parsed.id === anchorPubId) continue
        const rpub = this.getPublication(parsed.id)
        if (!rpub) continue
        hasIndependent = true
        const seq = pubSeq(rpub.id)
        if ((anchorSeq !== null && seq !== null && seq > anchorSeq) || rpub.createdAt > anchorCreatedAt) {
          hasPostFinal = true
        }
      }
    }
    if (!hasIndependent) {
      throw new ResearchError(
        "invalid_review_refs",
        "review.status='reviewed' 必须至少引用一条独立的审阅产物（已完成的 spec/S-xxx 或不同于 final_ref 的 pub/P-xxx）；请补充独立复核，或改用 partial / unreviewed。",
      )
    }
    if (isMainNovelSynthesis && !hasPostFinal) {
      throw new ResearchError(
        "unreviewed_main_synthesis",
        "final_ref 是主协调直接新写的未复核成稿，且所有 review.refs 均早于该成稿冻结；请先派发独立复核节点，或直接引用节点已复核的冻结成稿，或将 review.status 设为 'partial' 并在 limitations 中写明未复核范围。",
      )
    }
  }

  getConclusion(generation?: number): ConclusionRow | null {
    const row =
      generation !== undefined
        ? (this.db.query("SELECT * FROM conclusions WHERE generation = ?").get(generation) as any)
        : (this.db.query("SELECT * FROM conclusions ORDER BY generation DESC LIMIT 1").get() as any)
    if (!row) return null
    return {
      generation: row.generation,
      summary: row.summary,
      finalRef: row.final_ref,
      outcome: row.outcome as ConclusionOutcome,
      gaps: parseJson<string[]>(row.gaps_json, []),
      reviewStatus: row.review_status as ReviewStatus,
      reviewRefs: parseJson<string[]>(row.review_refs_json, []),
      reviewLimitations: parseJson<string[]>(row.review_limitations_json, []),
      exportedTo: row.exported_to,
      createdAt: row.created_at,
    }
  }

  // ---------- Budgets & Events ----------

  getUsageWatermark(sessionId: string): { tokens: number; cost: number; stepTokens: number; stepCost: number } | null {
    const row = this.db.query("SELECT value FROM meta WHERE key = ?").get(`usage_watermark:${sessionId}`) as { value: string } | null
    if (!row) return null
    const parsed = parseJson<{ tokens?: number; cost?: number; stepTokens?: number; stepCost?: number }>(row.value, {})
    const tokens = typeof parsed.tokens === "number" && Number.isFinite(parsed.tokens) ? parsed.tokens : 0
    const cost = typeof parsed.cost === "number" && Number.isFinite(parsed.cost) ? parsed.cost : 0
    const stepTokens = typeof parsed.stepTokens === "number" && Number.isFinite(parsed.stepTokens) ? parsed.stepTokens : tokens
    const stepCost = typeof parsed.stepCost === "number" && Number.isFinite(parsed.stepCost) ? parsed.stepCost : cost
    return { tokens, cost, stepTokens, stepCost }
  }

  setUsageWatermark(sessionId: string, tokens: number, cost: number, stepTokens = tokens, stepCost = cost): void {
    this.db
      .query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(`usage_watermark:${sessionId}`, JSON.stringify({ tokens, cost, stepTokens, stepCost }))
  }

  getBudget(): BudgetState {
    const row = this.db.query("SELECT * FROM budgets WHERE id = 1").get() as any
    if (!row) {
      return {
        generation: 1,
        maxTurns: null,
        maxNodes: null,
        maxSeconds: null,
        maxCost: null,
        usedTurns: 0,
        usedNodes: 0,
        usedTokens: 0,
        usedCost: 0,
        deadlineAt: null,
        updatedAt: nowIso(),
      }
    }
    return {
      generation: row.generation,
      maxTurns: row.max_turns,
      maxNodes: row.max_nodes,
      maxSeconds: row.max_seconds,
      maxCost: row.max_cost,
      usedTurns: row.used_turns,
      usedNodes: row.used_nodes,
      usedTokens: row.used_tokens,
      usedCost: row.used_cost,
      deadlineAt: row.deadline_at,
      updatedAt: row.updated_at,
    }
  }

  setBudget(sessionId: string, patch: Partial<BudgetLimits>, reason: string): BudgetState {
    const checkLimit = (name: string, val: number | null | undefined, integer: boolean) => {
      if (val === undefined || val === null) return
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
        throw new ResearchError("invalid_budget", `${name} 必须为正有限数或 null（收到：${String(val)}）`)
      }
      if (integer && !Number.isInteger(val)) {
        throw new ResearchError("invalid_budget", `${name} 必须为正整数或 null（收到：${String(val)}）`)
      }
    }
    checkLimit("maxTurns", patch.maxTurns, true)
    checkLimit("maxNodes", patch.maxNodes, true)
    checkLimit("maxSeconds", patch.maxSeconds, true)
    checkLimit("maxCost", patch.maxCost, false)
    return this.tx(() => {
      const project = this.requireProject()
      const current = this.getBudget()
      const next: BudgetLimits = {
        maxTurns: patch.maxTurns !== undefined ? patch.maxTurns : current.maxTurns,
        maxNodes: patch.maxNodes !== undefined ? patch.maxNodes : current.maxNodes,
        maxSeconds: patch.maxSeconds !== undefined ? patch.maxSeconds : current.maxSeconds,
        maxCost: patch.maxCost !== undefined ? patch.maxCost : current.maxCost,
      }
      let deadlineAt = current.deadlineAt
      if (patch.maxSeconds !== undefined) {
        deadlineAt =
          patch.maxSeconds === null
            ? null
            : project.state === "running"
              ? new Date(Date.now() + patch.maxSeconds * 1000).toISOString()
              : null
      }
      const now = nowIso()
      this.db
        .query(
          `UPDATE budgets SET max_turns = ?, max_nodes = ?, max_seconds = ?, max_cost = ?, deadline_at = ?, updated_at = ? WHERE id = 1`,
        )
        .run(next.maxTurns, next.maxNodes, next.maxSeconds, next.maxCost, deadlineAt, now)
      this.appendEventInTx(project.generation, sessionId, null, "budget.updated", { patch, reason })
      return this.getBudget()
    })
  }

  reserveTurn(): { allowed: boolean; generation: number; reason?: string; snapshot: BudgetSnapshot | null } {
    return this.tx(() => {
      const budget = this.getBudget()
      const exhausted = checkBudgetExhausted(budget)
      if (exhausted) {
        return { allowed: false, generation: budget.generation, reason: exhausted, snapshot: computeBudgetSnapshot(budget) }
      }
      const now = nowIso()
      this.db.query("UPDATE budgets SET used_turns = used_turns + 1, updated_at = ? WHERE id = 1").run(now)
      const updated = this.getBudget()
      return { allowed: true, generation: updated.generation, snapshot: computeBudgetSnapshot(updated) }
    })
  }

  refundTurn(expectedGeneration?: number): void {
    if (expectedGeneration !== undefined) {
      this.db
        .query("UPDATE budgets SET used_turns = MAX(0, used_turns - 1), updated_at = ? WHERE id = 1 AND generation = ?")
        .run(nowIso(), expectedGeneration)
      return
    }
    this.db.query("UPDATE budgets SET used_turns = MAX(0, used_turns - 1), updated_at = ? WHERE id = 1").run(nowIso())
  }

  recordUsage(tokens: number, cost: number): BudgetState {
    const safeTokens = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0
    const safeCost = Number.isFinite(cost) && cost > 0 ? cost : 0
    if (safeTokens <= 0 && safeCost <= 0) return this.getBudget()
    this.db
      .query("UPDATE budgets SET used_tokens = used_tokens + ?, used_cost = used_cost + ?, updated_at = ? WHERE id = 1")
      .run(safeTokens, safeCost, nowIso())
    return this.getBudget()
  }

  private appendEventInTx(
    generation: number,
    sessionId: string | null,
    nodeId: string | null,
    kind: string,
    payload: Record<string, unknown>,
  ): void {
    this.db
      .query("INSERT INTO events (generation, session_id, node_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(generation, sessionId, nodeId, kind, JSON.stringify(payload), nowIso())
  }

  appendEvent(sessionId: string | null, nodeId: string | null, kind: string, payload: Record<string, unknown>): void {
    const project = this.getProject()
    if (!project) return
    this.appendEventInTx(project.generation, sessionId, nodeId, kind, payload)
  }

  listEvents(limit: number | null = 50, kind?: string): EventRow[] {
    const rows =
      limit === null
        ? kind
          ? (this.db.query("SELECT * FROM events WHERE kind = ? ORDER BY id DESC").all(kind) as any[])
          : (this.db.query("SELECT * FROM events ORDER BY id DESC").all() as any[])
        : kind
          ? (this.db.query("SELECT * FROM events WHERE kind = ? ORDER BY id DESC LIMIT ?").all(kind, limit) as any[])
          : (this.db.query("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit) as any[])
    return rows.map((r) => ({
      id: r.id,
      generation: r.generation,
      sessionId: r.session_id,
      nodeId: r.node_id,
      kind: r.kind,
      payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
      createdAt: r.created_at,
    }))
  }

  listRelations(targetRef?: string): RelationRow[] {
    const rows = targetRef
      ? (this.db.query("SELECT * FROM relations WHERE target_ref = ? ORDER BY id DESC").all(targetRef) as any[])
      : (this.db.query("SELECT * FROM relations ORDER BY id DESC").all() as any[])
    return rows.map((r) => this.mapRelation(r))
  }
}
