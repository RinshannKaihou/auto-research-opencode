/**
 * Global session-to-project registry backed by bun:sqlite.
 * Maps OpenCode session IDs to their owning research project root and role,
 * without storing research content outside the project directory.
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { LEDGER_DIR, LEDGER_FILE, LEGACY_LEDGER_FILE, ResearchError, nowIso, type Role } from "./types"

export interface RegistryEntry {
  sessionId: string
  root: string
  role: Role
  nodeId: string | null
  taskId: string | null
  updatedAt: string
}

export function defaultRegistryPath(): string {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(base, "auto-research-opencode", "registry-v1.sqlite3")
}

export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

export function ledgerPathFor(root: string): string {
  return join(root, LEDGER_DIR, LEDGER_FILE)
}

export function legacyLedgerPathFor(root: string): string {
  return join(root, LEDGER_DIR, LEGACY_LEDGER_FILE)
}

/** Walk upward from `directory` to locate a legacy v0.2.x `.research/state.sqlite3` without a v1 ledger. */
export function findLegacyProjectRoot(directory: string): string | null {
  let current = canonicalPath(directory)
  while (true) {
    if (existsSync(ledgerPathFor(current))) return null
    if (existsSync(legacyLedgerPathFor(current))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export function hasCoexistingLegacyLedger(root: string): boolean {
  const key = canonicalPath(root)
  return existsSync(ledgerPathFor(key)) && existsSync(legacyLedgerPathFor(key))
}

export function legacyLedgerError(root: string): ResearchError {
  return new ResearchError(
    "legacy_ledger_detected",
    `检测到旧版 v0.2.x 研究账本（${legacyLedgerPathFor(root)}）。v1 使用全新 Schema（${LEDGER_DIR}/${LEDGER_FILE}），不再原地自动升级旧库；请切换新目录建项，或备份/迁移旧目录后再初始化。`,
    { root, legacyPath: legacyLedgerPathFor(root) },
  )
}

/** Walk upward from `directory` to locate an initialized `.research/ledger.sqlite3`. */
export function findProjectRoot(directory: string): string | null {
  let current = canonicalPath(directory)
  while (true) {
    if (existsSync(ledgerPathFor(current))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

export class SessionRegistry {
  readonly path: string
  private db: Database | null = null

  constructor(path: string = defaultRegistryPath()) {
    this.path = path
  }

  private open(create: boolean): Database | null {
    if (this.db) return this.db
    if (!create && !existsSync(this.path)) return null
    mkdirSync(dirname(this.path), { recursive: true })
    const db = new Database(this.path, { readwrite: true, create: true })
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS sessions (
          session_id TEXT PRIMARY KEY,
          root TEXT NOT NULL,
          role TEXT NOT NULL,
          node_id TEXT,
          task_id TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root);
      `)
    } catch (error) {
      try {
        db.close()
      } catch {}
      throw error
    }
    this.db = db
    return db
  }

  register(sessionId: string, root: string, role: Role, nodeId: string | null = null, taskId: string | null = null): void {
    const db = this.open(true)!
    db.query(
      `INSERT INTO sessions (session_id, root, role, node_id, task_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         root = excluded.root,
         role = excluded.role,
         node_id = excluded.node_id,
         task_id = excluded.task_id,
         updated_at = excluded.updated_at`,
    ).run(sessionId, canonicalPath(root), role, nodeId, taskId, nowIso())
  }

  get(sessionId: string): RegistryEntry | null {
    const db = this.open(false)
    if (!db) return null
    const row = db
      .query("SELECT session_id, root, role, node_id, task_id, updated_at FROM sessions WHERE session_id = ?")
      .get(sessionId) as
      | { session_id: string; root: string; role: Role; node_id: string | null; task_id: string | null; updated_at: string }
      | null
    if (!row) return null
    return {
      sessionId: row.session_id,
      root: row.root,
      role: row.role,
      nodeId: row.node_id,
      taskId: row.task_id,
      updatedAt: row.updated_at,
    }
  }

  listByRoot(root: string): RegistryEntry[] {
    const db = this.open(false)
    if (!db) return []
    const rows = db
      .query("SELECT session_id, root, role, node_id, task_id, updated_at FROM sessions WHERE root = ? ORDER BY updated_at ASC")
      .all(canonicalPath(root)) as {
      session_id: string
      root: string
      role: Role
      node_id: string | null
      task_id: string | null
      updated_at: string
    }[]
    return rows.map((row) => ({
      sessionId: row.session_id,
      root: row.root,
      role: row.role,
      nodeId: row.node_id,
      taskId: row.task_id,
      updatedAt: row.updated_at,
    }))
  }

  roots(): string[] {
    const db = this.open(false)
    if (!db) return []
    const rows = db.query("SELECT DISTINCT root FROM sessions").all() as { root: string }[]
    return rows.map((row) => row.root)
  }

  remove(sessionId: string): void {
    const db = this.open(false)
    if (!db) return
    db.query("DELETE FROM sessions WHERE session_id = ?").run(sessionId)
  }

  close(): void {
    this.db?.close()
    this.db = null
  }
}
