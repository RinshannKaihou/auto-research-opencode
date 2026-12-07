/**
 * Manages cached ResearchLedger handles per project root alongside the global SessionRegistry.
 * Ensures single-owner SQLite access within one plugin process and clean disposal on unload.
 */
import { existsSync } from "node:fs"
import { ResearchLedger } from "../core/ledger"
import {
  SessionRegistry,
  canonicalPath,
  findLegacyProjectRoot,
  findProjectRoot,
  ledgerPathFor,
  legacyLedgerError,
  type RegistryEntry,
} from "../core/registry"
import { ResearchError, type Role } from "../core/types"

export class StoreHub {
  readonly scope: string
  readonly registry: SessionRegistry
  private readonly ledgers = new Map<string, ResearchLedger>()
  private readonly onChanged?: (root: string) => void

  constructor(scope: string, registryPath?: string, onChanged?: (root: string) => void) {
    this.scope = canonicalPath(scope)
    this.registry = new SessionRegistry(registryPath)
    this.onChanged = onChanged
  }

  inScope(root: string): boolean {
    return canonicalPath(root) === this.scope
  }

  entryOf(sessionId: string): RegistryEntry | null {
    return this.registry.get(sessionId)
  }

  isAssociated(sessionId: string): boolean {
    const entry = this.entryOf(sessionId)
    return !!entry && this.inScope(entry.root)
  }

  roleOf(sessionId: string): Role | undefined {
    const entry = this.entryOf(sessionId)
    if (!entry || !this.inScope(entry.root)) return undefined
    return entry.role
  }

  rootOf(sessionId: string): string | null {
    const entry = this.entryOf(sessionId)
    if (!entry || !this.inScope(entry.root)) return null
    return entry.root
  }

  registeredRootOf(sessionId: string): string | null {
    return this.entryOf(sessionId)?.root ?? null
  }

  register(sessionId: string, root: string, role: Role, nodeId: string | null = null, taskId: string | null = null): void {
    this.registry.register(sessionId, root, role, nodeId, taskId)
  }

  openLedger(root: string, create = false): ResearchLedger {
    const key = canonicalPath(root)
    const existing = this.ledgers.get(key)
    if (existing) return existing
    if (!create && !existsSync(ledgerPathFor(key))) {
      const legacyRoot = findLegacyProjectRoot(key)
      if (legacyRoot) throw legacyLedgerError(legacyRoot)
      throw new ResearchError("project_not_found", `目录 ${key} 尚未建立研究项目`)
    }
    const ledger = new ResearchLedger(key, { create })
    this.ledgers.set(key, ledger)
    return ledger
  }

  /** Locate and open an existing ledger for `directory` (or return null if none exists). */
  findLedger(directory: string): ResearchLedger | null {
    const root = findProjectRoot(directory)
    if (!root) return null
    return this.openLedger(root, false)
  }

  ledgerForSession(sessionId: string): { ledger: ResearchLedger; entry: RegistryEntry } {
    const entry = this.entryOf(sessionId)
    if (!entry) {
      throw new ResearchError("not_associated", "本会话没有关联研究项目。请使用 /research auto <目标> 开始。")
    }
    if (!this.inScope(entry.root)) {
      throw new ResearchError("out_of_scope", `该会话归属研究根目录 ${entry.root}，不在当前插件目录 ${this.scope} 内。`)
    }
    return { ledger: this.openLedger(entry.root, false), entry }
  }

  notifyChanged(root: string): void {
    this.onChanged?.(canonicalPath(root))
  }

  closeAll(): void {
    for (const ledger of this.ledgers.values()) {
      try {
        ledger.close()
      } catch {}
    }
    this.ledgers.clear()
    this.registry.close()
  }
}
