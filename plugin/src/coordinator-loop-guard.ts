/**
 * Lightweight in-execution guardrail for the main coordinator.
 *
 * The main coordinator intentionally has no file write/edit tools
 * (`COORDINATOR_NATIVE_READS`). Some models still attempt to write deliverables
 * directly and fall back to repeating `read`, `research_checkpoint`, or
 * `research_note` calls inside a single OpenCode execution.
 *
 * Tracks one per-execution consecutive non-advancing step counter per session:
 *   1. `< SOFT_STEPS`: silent, zero impact on requests or KV-cache prefixes.
 *   2. `>= SOFT_STEPS`: advisory reminder appended to the volatile tail message.
 *   3. `>= BLOCK_STEPS`: selective `ToolError` on non-advancing tools only
 *      (`research_query` and advancing tools stay allowed; any succeeded
 *      advancing tool resets the counter).
 *   4. `>= INTERRUPT_BLOCKS` blocked steps: triggers a clean execution interrupt
 *      (retried on the next distinct blocked step if an attempt fails).
 */
import { COORDINATOR_NATIVE_READS } from "./coordinator-boundary"

export const COORDINATOR_NON_ADVANCING_TOOLS = new Set<string>([
  ...COORDINATOR_NATIVE_READS,
  "research_checkpoint",
  "research_note",
])

/**
 * Neutral tools neither increment nor reset the non-advancing streak:
 * multi-page `research_query` reads never trip the guard, and an incidental
 * query inside a read loop does not reset it.
 */
export const COORDINATOR_NEUTRAL_TOOLS = new Set<string>(["research_query"])

export const COORDINATOR_LOOP_SOFT_STEPS = 12
export const COORDINATOR_LOOP_BLOCK_STEPS = 20
export const COORDINATOR_LOOP_INTERRUPT_BLOCKS = 4

export interface CoordinatorLoopEntry {
  execution: string
  streak: number
  lastStepKey?: string
  interruptInFlight: boolean
}

export type CoordinatorLoopDecision =
  | { action: "allow"; streak: number; crossedSoft: boolean }
  | { action: "block"; streak: number; blockedSteps: number }
  | { action: "interrupt"; streak: number; blockedSteps: number }

const UNKNOWN_EXECUTION = "__active__"

export class CoordinatorLoopGuard {
  constructor(
    private readonly entries: Map<string, CoordinatorLoopEntry>,
    private readonly softSteps = COORDINATOR_LOOP_SOFT_STEPS,
    private readonly blockSteps = COORDINATOR_LOOP_BLOCK_STEPS,
    private readonly interruptBlocks = COORDINATOR_LOOP_INTERRUPT_BLOCKS,
  ) {}

  private keyFor(execution: string | undefined): string {
    return execution ?? UNKNOWN_EXECUTION
  }

  private getOrCreate(sessionID: string, execution: string | undefined): CoordinatorLoopEntry {
    const exec = this.keyFor(execution)
    const existing = this.entries.get(sessionID)
    if (existing && existing.execution === exec) return existing
    const fresh: CoordinatorLoopEntry = { execution: exec, streak: 0, interruptInFlight: false }
    this.entries.set(sessionID, fresh)
    return fresh
  }

  beforeTool(
    sessionID: string,
    execution: string | undefined,
    tool: string,
    messageID?: string,
    callID?: string,
  ): CoordinatorLoopDecision {
    if (!COORDINATOR_NON_ADVANCING_TOOLS.has(tool)) {
      const current = this.entries.get(sessionID)
      const streak = current && current.execution === this.keyFor(execution) ? current.streak : 0
      return { action: "allow", streak, crossedSoft: false }
    }
    const entry = this.getOrCreate(sessionID, execution)
    const stepKey = messageID || callID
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

  clearInterruptInFlight(sessionID: string, execution: string | undefined): void {
    const entry = this.entries.get(sessionID)
    if (entry && entry.execution === this.keyFor(execution)) {
      entry.interruptInFlight = false
    }
  }

  isBlocked(sessionID: string, execution: string | undefined): boolean {
    const entry = this.entries.get(sessionID)
    return !!entry && entry.execution === this.keyFor(execution) && entry.streak >= this.blockSteps
  }

  recordAdvancing(sessionID: string, execution: string | undefined, tool: string): void {
    if (COORDINATOR_NON_ADVANCING_TOOLS.has(tool) || COORDINATOR_NEUTRAL_TOOLS.has(tool)) return
    const existing = this.entries.get(sessionID)
    if (existing && existing.execution === this.keyFor(execution)) {
      this.entries.delete(sessionID)
    }
  }

  warningFor(sessionID: string, execution: string | undefined, canDispatch: boolean): string | null {
    const entry = this.entries.get(sessionID)
    if (!entry || entry.execution !== this.keyFor(execution) || entry.streak < this.softSteps) return null
    if (!canDispatch) {
      return (
        `Coordinator loop warning (${entry.streak} consecutive read/note/checkpoint steps without advancing): ` +
        "you have no file write/edit tools and cannot modify files directly; research execution is not active. " +
        "End this response in plain text without calling more tools."
      )
    }
    return (
      `Coordinator loop warning (${entry.streak} consecutive read/note/checkpoint steps without advancing): ` +
      "you have no file write/edit tools and cannot create or modify workspace files directly. " +
      "To create, merge, or edit a file, propose and dispatch a node_core via research_propose + research_dispatch, " +
      "or export an existing frozen file item via research_publish/research_conclude export_to; " +
      "otherwise end this response in plain text."
    )
  }

  blockMessage(streak: number): string {
    return (
      `Coordinator loop guard: blocked after ${streak} consecutive read/note/checkpoint steps without advancing. ` +
      "The main coordinator has no file write/edit tools and cannot create or modify files directly. " +
      "Follow the current coordinator instructions (dispatch a node_core via research_propose + research_dispatch " +
      "or export an existing frozen file via export_to when running), or end this response in plain text."
    )
  }

  clear(sessionID: string, execution?: string): void {
    const existing = this.entries.get(sessionID)
    if (!existing) return
    if (execution === undefined || existing.execution === execution || existing.execution === UNKNOWN_EXECUTION) {
      this.entries.delete(sessionID)
    }
  }
}
