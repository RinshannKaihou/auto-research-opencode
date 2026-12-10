/**
 * Durable 4-dimension budget evaluation (`turns`, `nodes`, `seconds`, `cost`),
 * conditional `budget_snapshot` projection (v0.2.11 rule: omit when no execution
 * limit is active so models never misread unbounded counts as implicit quotas),
 * and non-blocking JSONL observations.
 */
import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { LEDGER_DIR, nowIso, type BudgetSnapshot, type BudgetState } from "./types"

const WIND_DOWN_RATIO = 0.8

/** Check whether any active execution budget limit (`turns`, `seconds`, `cost`) has been exceeded.
 *  `maxNodes` constrains proposing new nodes in `proposeNode()`, never executing already-proposed nodes. */
export function checkBudgetExhausted(budget: BudgetState, nowMs = Date.now()): string | null {
  if (budget.maxTurns !== null && budget.usedTurns >= budget.maxTurns) return "turns"
  if (budget.maxSeconds !== null && budget.deadlineAt) {
    const deadlineMs = Date.parse(budget.deadlineAt)
    if (!Number.isNaN(deadlineMs) && nowMs >= deadlineMs) return "seconds"
  }
  if (budget.maxCost !== null && budget.usedCost >= budget.maxCost) return "cost"
  return null
}

/**
 * Compute an advisory `budget_snapshot` for model context.
 * Returns `null` when no execution cap (`turns`, `seconds`, `cost`) is configured
 * and nothing is exhausted — preserving the v0.2.11 anti-early-stop contract.
 */
export function computeBudgetSnapshot(budget: BudgetState, nowMs = Date.now()): BudgetSnapshot | null {
  const hasExecLimit =
    budget.maxTurns !== null ||
    budget.maxSeconds !== null ||
    budget.maxCost !== null
  const exhaustedBy = checkBudgetExhausted(budget, nowMs)
  if (!hasExecLimit && !exhaustedBy) return null

  const elapsedSeconds =
    budget.maxSeconds !== null && budget.deadlineAt
      ? Math.max(0, Math.round(budget.maxSeconds - (Date.parse(budget.deadlineAt) - nowMs) / 1000))
      : 0

  const limits: BudgetSnapshot["limits"] = {}
  const remainingPct: BudgetSnapshot["remainingPct"] = {}
  let windDown = false

  if (budget.maxTurns !== null) {
    limits.turns = budget.maxTurns
    const ratio = budget.usedTurns / budget.maxTurns
    remainingPct.turns = Math.max(0, Math.round((1 - ratio) * 100))
    if (ratio >= WIND_DOWN_RATIO) windDown = true
  }
  if (budget.maxNodes !== null) {
    limits.nodes = budget.maxNodes
  }
  if (budget.maxSeconds !== null && budget.deadlineAt) {
    limits.seconds = budget.maxSeconds
    const remainSec = Math.max(0, (Date.parse(budget.deadlineAt) - nowMs) / 1000)
    const ratio = 1 - remainSec / budget.maxSeconds
    remainingPct.seconds = Math.max(0, Math.round((1 - ratio) * 100))
    if (ratio >= WIND_DOWN_RATIO) windDown = true
  }
  if (budget.maxCost !== null) {
    limits.cost = budget.maxCost
    const ratio = budget.usedCost / budget.maxCost
    remainingPct.cost = Math.max(0, Math.round((1 - ratio) * 100))
    if (ratio >= WIND_DOWN_RATIO) windDown = true
  }

  const phase: BudgetSnapshot["phase"] = exhaustedBy ? "exhausted" : windDown ? "wind_down" : "normal"
  return {
    phase,
    limits,
    used: {
      turns: budget.usedTurns,
      nodes: budget.usedNodes,
      seconds: elapsedSeconds,
      tokens: budget.usedTokens,
      cost: Number(budget.usedCost.toFixed(6)),
    },
    remainingPct,
    ...(exhaustedBy ? { exhaustedBy } : {}),
  }
}

export function formatBudgetText(budget: BudgetState, nowMs = Date.now()): string {
  const remainSec =
    budget.maxSeconds !== null && budget.deadlineAt
      ? Math.max(0, Math.round((Date.parse(budget.deadlineAt) - nowMs) / 1000))
      : null
  const fmt = (used: number | string, limit: number | null, suffix = "") =>
    limit === null ? `${used}${suffix} / 未设限` : `${used}${suffix} / ${limit}${suffix}`
  return [
    `自主调度预算（第 ${budget.generation} 代）：`,
    `- 轮次 (turns): ${fmt(budget.usedTurns, budget.maxTurns)}`,
    `- 总节点 (nodes): ${fmt(budget.usedNodes, budget.maxNodes)}`,
    `- 墙钟时限 (seconds): ${budget.maxSeconds === null ? "未设限" : `剩余 ${remainSec ?? 0}s / ${budget.maxSeconds}s`}`,
    `- 观测费用 (cost): ${fmt(`$${budget.usedCost.toFixed(4)}`, budget.maxCost)}（已观测 token: ${budget.usedTokens}）`,
  ].join("\n")
}

/** Lightweight best-effort JSONL telemetry log. Never throws or blocks mutations. */
export function appendObservation(root: string, event: Record<string, unknown>): void {
  try {
    const file = join(root, LEDGER_DIR, "observations.jsonl")
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ ts: nowIso(), ...event })}\n`)
  } catch {
    // Observation I/O failures must never affect committed research state.
  }
}
