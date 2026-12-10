/**
 * Core domain types and errors for Auto Research v1 (unified TypeScript/Bun ledger).
 * Single source of truth shared by ledger, runtime engine, model tools, and TUI board.
 */

export type Role = "main" | "node" | "specialist"
export type RunState = "idle" | "running" | "paused" | "stopped" | "concluded"
export type NodeStatus = "open" | "queued" | "running" | "done" | "blocked" | "failed" | "closed"
export type TaskStatus = "queued" | "running" | "done" | "blocked" | "failed" | "paused"
export type SpecialistMode = "research" | "blind"
export type SpecialistStatus = "starting" | "running" | "completed" | "incomplete" | "cancelled" | "unverified"
export type KnowledgeKind = "observation" | "claim" | "lesson" | "hypothesis" | "decision" | "open_question"
export type KnowledgeStatus = "active" | "challenged" | "superseded" | "retracted"
export type ChangeKind = "retract" | "correct" | "narrow" | "reword"
export type AffectedScopeMode = "versions" | "none" | "unknown"
export type FieldCheckOp = "eq" | "approx" | "lt" | "le" | "gt" | "ge"
export type FieldCheckVerdict = "consistent" | "inconsistent" | "not_checkable"
export type RelationLabel =
  | "grounded_in"
  | "motivated_by"
  | "answers"
  | "complements"
  | "supports"
  | "challenges"
  | "supersedes"
  | "depends_on"
export type ReviewKind = "citation_scope" | "semantic_inference" | "recompute" | "reimplementation" | "adversarial_test"
export type ReviewVerdict = "supports" | "challenges" | "inconclusive"
export type ConclusionOutcome = "answered" | "partial" | "unresolved"
export type ReviewStatus = "unreviewed" | "partial" | "reviewed"
export type PublicationStatus = "complete" | "partial"

export const SCHEMA_VERSION = 2
export const LEDGER_DIR = ".research"
export const LEDGER_FILE = "ledger.sqlite3"
export const LEGACY_LEDGER_FILE = "state.sqlite3"

export const KNOWLEDGE_KINDS: readonly KnowledgeKind[] = [
  "observation",
  "claim",
  "lesson",
  "hypothesis",
  "decision",
  "open_question",
]

export const RELATION_LABELS: readonly RelationLabel[] = [
  "grounded_in",
  "motivated_by",
  "answers",
  "complements",
  "supports",
  "challenges",
  "supersedes",
  "depends_on",
]

export const REVIEW_KINDS: readonly ReviewKind[] = [
  "citation_scope",
  "semantic_inference",
  "recompute",
  "reimplementation",
  "adversarial_test",
]

export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ["supports", "challenges", "inconclusive"]
export const CHANGE_KINDS: readonly ChangeKind[] = ["retract", "correct", "narrow", "reword"]
export const AFFECTED_SCOPE_MODES: readonly AffectedScopeMode[] = ["versions", "none", "unknown"]

export class ResearchError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = "ResearchError"
    this.code = code
    this.details = details
  }
}

export interface ModelRef {
  id: string
  providerID: string
  variant?: string
}

export interface PermissionRule {
  action: string
  resource: string
  effect: "allow" | "deny" | "ask"
}

export interface ProjectRow {
  goal: string
  state: RunState
  generation: number
  pauseReason: string | null
  pendingQuestion: string | null
  pendingOptions: string[]
  deliverableRef: string | null
  model: ModelRef | null
  createdAt: string
  updatedAt: string
}

export interface SessionRow {
  sessionId: string
  role: Role
  nodeId: string | null
  taskId: string | null
  directory: string
  pauseReason: string | null
  waiting: string[]
  idleTurns: number
  errorStreak: number
  activeExec: string | null
  updatedAt: string
}

export interface NodeRow {
  id: string
  generation: number
  question: string
  parentId: string | null
  dependsOn: string[]
  routeTag: string | null
  status: NodeStatus
  workspacePath: string | null
  checkpoint: string | null
  checkpointVer: number
  summary: string | null
  createdAt: string
  updatedAt: string
}

export interface TaskRow {
  id: string
  nodeId: string
  sessionId: string | null
  generation: number
  status: TaskStatus
  summary: string | null
  shellId: string | null
  shellCallId: string | null
  startedAt: string | null
  endedAt: string | null
  createdAt: string
}

export interface FieldCheckSpec {
  ref: string
  path: string
  op: FieldCheckOp
  value: string | number | boolean | null
  tolerance?: number
}

export interface FieldCheckResult extends FieldCheckSpec {
  result: FieldCheckVerdict
  reason: string | null
  observed: string | null
  sha256: string | null
}

export interface ImpactTrace {
  from: string
  changeKind: ChangeKind
  via: string
}

export interface PublicationItem {
  pubId: string
  itemId: string
  relPath: string
  sha256: string
  bytes: number
  mime: string
  knowledgeRefs: string[]
}

export interface PublicationRow {
  id: string
  nodeId: string | null
  generation: number
  status: PublicationStatus
  summary: string
  title: string | null
  isDeliverable: boolean
  exportedTo: string | null
  knowledgeRefs: string[]
  items: PublicationItem[]
  createdAt: string
}

export interface KnowledgeRow {
  id: string
  rev: number
  kind: KnowledgeKind
  statement: string
  conditions: string | null
  evidenceRefs: string[]
  checks: FieldCheckResult[]
  changeKind: ChangeKind | null
  impactedBy: ImpactTrace[]
  status: KnowledgeStatus
  authorNodeId: string | null
  createdAt: string
}

export interface RelationRow {
  id: number
  sourceRef: string
  targetRef: string
  label: RelationLabel
  reviewKind: ReviewKind | null
  reviewResult: ReviewVerdict | null
  limitations: string[]
  note: string | null
  authorNodeId: string | null
  createdAt: string
}

export interface SpecialistRow {
  id: string
  parentTaskId: string | null
  parentSessionId: string
  nodeId: string | null
  sessionId: string | null
  label: string
  prompt: string
  mode: SpecialistMode
  assignedRefs: string[]
  tools: string[]
  status: SpecialistStatus
  exitVerified: boolean
  error: string | null
  reportSha256: string | null
  reportPreview: string | null
  createdAt: string
  endedAt: string | null
}

export interface ConclusionRow {
  generation: number
  summary: string
  finalRef: string
  outcome: ConclusionOutcome
  gaps: string[]
  reviewStatus: ReviewStatus
  reviewRefs: string[]
  reviewLimitations: string[]
  exportedTo: string | null
  createdAt: string
}

export interface BudgetLimits {
  maxTurns: number | null
  maxNodes: number | null
  maxSeconds: number | null
  maxCost: number | null
}

export interface BudgetState extends BudgetLimits {
  generation: number
  usedTurns: number
  usedNodes: number
  usedTokens: number
  usedCost: number
  deadlineAt: string | null
  updatedAt: string
}

export interface BudgetSnapshot {
  phase: "normal" | "wind_down" | "exhausted"
  limits: Partial<Record<"turns" | "nodes" | "seconds" | "cost", number>>
  used: { turns: number; nodes: number; seconds: number; tokens: number; cost: number }
  remainingPct: Partial<Record<"turns" | "seconds" | "cost", number>>
  exhaustedBy?: string
}

export interface EventRow {
  id: number
  generation: number
  sessionId: string | null
  nodeId: string | null
  kind: string
  payload: Record<string, unknown>
  createdAt: string
}

export interface SessionStatusView {
  associated: boolean
  root?: string
  role?: Role
  nodeId?: string | null
  taskId?: string | null
  runState?: RunState
  pauseReason?: string | null
  pendingQuestion?: string | null
  counts?: { nodes: number; publications: number; knowledge: number; challenged: number }
  tasks?: { queued: number; running: number; finished: number }
  budget?: BudgetSnapshot | null
  warning?: string
}

export interface BoardOverview {
  project: ProjectRow | null
  conclusion: ConclusionRow | null
  deliverable: PublicationRow | null
  challenged: KnowledgeRow[]
  openGaps: string[]
  counts: { nodes: number; running: number; queued: number; done: number; specialists: number; publications: number; knowledge: number }
  budget: BudgetState | null
  budgetSnapshot: BudgetSnapshot | null
}

export interface BoardNodesView {
  nodes: (NodeRow & {
    latestTask: TaskRow | null
    publications: string[]
    specialists: SpecialistRow[]
  })[]
  mainSessionId: string | null
}

export interface BoardOutputsView {
  publications: PublicationRow[]
  knowledge: KnowledgeRow[]
}

export interface CommandResult {
  message: string
  sessionID?: string
  note?: string
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}
