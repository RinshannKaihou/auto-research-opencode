/**
 * Safety guardrails consolidated into one cohesive module:
 * - Session title sanitization (prevents OpenTUI crash on control chars)
 * - Research root location drift guard + `opencode_session_move` blocking
 * - Main coordinator in-execution non-advancing loop guardrail (v0.2.10)
 */
import { canonicalPath } from "../core/registry"
import { ResearchError, type Role } from "../core/types"
import { COORDINATOR_NATIVE_READS } from "./tools"

export const COORDINATOR_LOOP_SOFT_STEPS = 12
export const COORDINATOR_LOOP_BLOCK_STEPS = 20
export const COORDINATOR_LOOP_INTERRUPT_BLOCKS = 4

/** Sanitize display titles before passing to OpenCode/OpenTUI (strips control chars, caps at 80 code points). */
export function sessionTitle(value: string): string {
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim()
  return Array.from(clean).slice(0, 80).join("") || "Research"
}

export function sameDirectory(left: string, right: string): boolean {
  return canonicalPath(left) === canonicalPath(right)
}

export function isSessionMove(toolName: string): boolean {
  return toolName === "opencode_session_move"
}

export function locationDriftError(root: string, sessionDir: string, pluginDir: string): ResearchError {
  return new ResearchError(
    "research_session_location",
    `研究会话固定在研究根目录 ${root}（当前会话目录：${sessionDir}，插件目录：${pluginDir}）。请将原会话移回根目录后再 /research auto；文件操作请使用节点 workspace 路径。`,
  )
}

export function assertResearchToolsPresent(root: string, role: Role | undefined, names: ReadonlySet<string>): void {
  const required =
    role === "node"
      ? ["research_query", "research_publish", "research_record", "research_finish"]
      : role === "main"
        ? ["research_query", "research_propose", "research_dispatch"]
        : []
  const missing = required.filter((name) => !names.has(name))
  if (missing.length) {
    throw new ResearchError(
      "research_tool_entry_unavailable",
      `研究根目录 ${root} 缺少必需工具入口：${missing.join(", ")}；请核对插件加载后再 /research auto。`,
    )
  }
}

interface LoopEntry {
  execution: string
  streak: number
  lastStepKey?: string
  interruptInFlight: boolean
}

export type LoopDecision =
  | { action: "allow"; streak: number; crossedSoft: boolean }
  | { action: "block"; streak: number; blockedSteps: number }
  | { action: "interrupt"; streak: number; blockedSteps: number }

const UNKNOWN_EXEC = "__active__"

function isNonAdvancingCoordinatorTool(tool: string, input?: Record<string, unknown>): boolean {
  if (COORDINATOR_NATIVE_READS.has(tool)) return true
  if (tool === "research_record") {
    const act = String(input?.action ?? "")
    return act === "checkpoint" || act === "note"
  }
  return false
}

/**
 * Tracks consecutive non-advancing steps inside a single main-coordinator execution.
 * `research_query` is neutral (neither increments nor resets the streak).
 */
export class CoordinatorLoopGuard {
  private readonly entries = new Map<string, LoopEntry>()

  constructor(
    private readonly softSteps = COORDINATOR_LOOP_SOFT_STEPS,
    private readonly blockSteps = COORDINATOR_LOOP_BLOCK_STEPS,
    private readonly interruptBlocks = COORDINATOR_LOOP_INTERRUPT_BLOCKS,
  ) {}

  beforeTool(
    sessionId: string,
    execution: string | undefined,
    tool: string,
    input?: Record<string, unknown>,
    messageId?: string,
    callId?: string,
  ): LoopDecision {
    const exec = execution ?? UNKNOWN_EXEC
    if (!isNonAdvancingCoordinatorTool(tool, input)) {
      const cur = this.entries.get(sessionId)
      return { action: "allow", streak: cur && cur.execution === exec ? cur.streak : 0, crossedSoft: false }
    }
    let entry = this.entries.get(sessionId)
    if (!entry || entry.execution !== exec) {
      entry = { execution: exec, streak: 0, interruptInFlight: false }
      this.entries.set(sessionId, entry)
    }
    const stepKey = messageId || callId
    const isNewStep = !stepKey || stepKey !== entry.lastStepKey
    if (isNewStep) {
      entry.streak += 1
      entry.lastStepKey = stepKey
    }
    if (entry.streak < this.blockSteps) {
      return { action: "allow", streak: entry.streak, crossedSoft: isNewStep && entry.streak === this.softSteps }
    }
    const blockedSteps = entry.streak - this.blockSteps + 1
    if (isNewStep && blockedSteps >= this.interruptBlocks && !entry.interruptInFlight) {
      entry.interruptInFlight = true
      return { action: "interrupt", streak: entry.streak, blockedSteps }
    }
    return { action: "block", streak: entry.streak, blockedSteps }
  }

  recordAdvancing(sessionId: string, execution: string | undefined, tool: string, input?: Record<string, unknown>): void {
    if (tool === "research_query" || isNonAdvancingCoordinatorTool(tool, input)) return
    const exec = execution ?? UNKNOWN_EXEC
    const cur = this.entries.get(sessionId)
    if (cur && cur.execution === exec) this.entries.delete(sessionId)
  }

  isBlocked(sessionId: string, execution: string | undefined): boolean {
    const cur = this.entries.get(sessionId)
    return !!cur && cur.execution === (execution ?? UNKNOWN_EXEC) && cur.streak >= this.blockSteps
  }

  clearInterruptInFlight(sessionId: string, execution: string | undefined): void {
    const cur = this.entries.get(sessionId)
    if (cur && cur.execution === (execution ?? UNKNOWN_EXEC)) cur.interruptInFlight = false
  }

  warningFor(sessionId: string, execution: string | undefined, canDispatch: boolean): string | null {
    const cur = this.entries.get(sessionId)
    if (!cur || cur.execution !== (execution ?? UNKNOWN_EXEC) || cur.streak < this.softSteps) return null
    return canDispatch
      ? `Coordinator loop warning (${cur.streak} consecutive read/note/checkpoint steps): you have no file write tools. Dispatch a node via research_propose + research_dispatch, export a frozen file via export_to, or end in plain text.`
      : `Coordinator loop warning (${cur.streak} consecutive read/note/checkpoint steps): research execution is not active. End this response in plain text without calling more tools.`
  }

  blockMessage(streak: number): string {
    return `Coordinator loop guard: blocked after ${streak} consecutive non-advancing steps. Main coordinator has no write tools; dispatch a node, export a frozen file, or end in plain text.`
  }

  clear(sessionId: string, execution?: string): void {
    const cur = this.entries.get(sessionId)
    if (!cur) return
    if (execution === undefined || cur.execution === execution || cur.execution === UNKNOWN_EXEC) {
      this.entries.delete(sessionId)
    }
  }
}
