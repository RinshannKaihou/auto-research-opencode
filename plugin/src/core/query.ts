/**
 * Read-only query and board projection layer over ResearchLedger.
 * Serves both model tools (`research_query` / `research_read_input`) and the 3-view TUI board.
 */
import { parseRef, readObjectSlice } from "./artifacts"
import { computeBudgetSnapshot } from "./budget"
import type { ResearchLedger } from "./ledger"
import { hasCoexistingLegacyLedger } from "./registry"
import {
  ResearchError,
  type BoardNodesView,
  type BoardOutputsView,
  type BoardOverview,
  type SessionStatusView,
} from "./types"

export interface QueryInput {
  ref?: string
  collection?: "summary" | "nodes" | "tasks" | "publications" | "knowledge" | "specialists" | "relations" | "events"
  nodeId?: string
  kind?: string
  status?: string
  offset?: number
  limit?: number
}

export function queryLedger(ledger: ResearchLedger, input: QueryInput): Record<string, unknown> {
  if (input.ref) {
    const parsed = parseRef(input.ref)
    if (parsed.kind === "knowledge") {
      const entry = ledger.getKnowledge(parsed.id, parsed.rev)
      if (!entry) throw new ResearchError("ref_not_found", `知识条目不存在：${input.ref}`)
      const relations = ledger.listRelations(`knowledge/${entry.id}@${entry.rev}`)
      return { ref: `knowledge/${entry.id}@${entry.rev}`, entry, relations }
    }
    if (parsed.kind === "pub" && !parsed.itemId) {
      const pub = ledger.getPublication(parsed.id)
      if (!pub) throw new ResearchError("ref_not_found", `发布不存在：${input.ref}`)
      return { ref: `pub/${pub.id}`, publication: pub }
    }
    const resolved = ledger.resolveObjectSha(input.ref)
    const slice = readObjectSlice(ledger.root, resolved.sha256, input.offset ?? 0, input.limit ?? 8192)
    return { ref: input.ref, path: resolved.relPath, ...slice }
  }

  const collection = input.collection ?? "summary"
  const offset = Math.max(0, Math.floor(input.offset ?? 0))
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 20)))

  const paginate = <T>(all: T[]) => ({
    collection,
    total: all.length,
    offset,
    next_offset: offset + limit < all.length ? offset + limit : null,
    items: all.slice(offset, offset + limit),
  })

  switch (collection) {
    case "summary":
      return { collection: "summary", ...buildBoardOverview(ledger) }
    case "nodes": {
      const items = ledger.listNodes().filter((n) => !input.status || n.status === input.status)
      return paginate(items)
    }
    case "tasks": {
      const items = ledger
        .listTasks({ nodeId: input.nodeId })
        .filter((t) => !input.status || t.status === input.status)
      return paginate(items)
    }
    case "publications":
      return paginate(ledger.listPublications(input.nodeId))
    case "knowledge":
      return paginate(ledger.listLatestKnowledge({ kind: input.kind, status: input.status }))
    case "specialists": {
      const items = ledger.listSpecialists(input.nodeId).map(({ prompt: _p, ...rest }) => rest)
      return paginate(items)
    }
    case "relations":
      return paginate(ledger.listRelations())
    case "events":
      return paginate(ledger.listEvents(null, input.kind))
    default:
      throw new ResearchError("invalid_collection", `未知查询集合：${String(collection)}`)
  }
}

/** Read one assigned input for a specialist by index (`input-1`, `input-2`, ...) without leaking its source ref in blind mode. */
export function readSpecialistInput(
  ledger: ResearchLedger,
  sessionId: string,
  inputName: string,
  offset = 0,
  limit = 8192,
): Record<string, unknown> {
  const sess = ledger.getSession(sessionId)
  if (!sess || sess.role !== "specialist" || !sess.taskId) {
    throw new ResearchError("role_violation", "仅专家会话可调用 research_read_input")
  }
  const spec = ledger.getSpecialist(sess.taskId)
  if (!spec) throw new ResearchError("not_found", `专家任务不存在：${sess.taskId}`)
  const match = /^input-(\d+)$/.exec(inputName.trim())
  if (!match) throw new ResearchError("invalid_input", `input 必须形如 input-1（收到：${inputName}）`)
  const index = Number(match[1]) - 1
  const targetRef = spec.assignedRefs[index]
  if (!targetRef) {
    throw new ResearchError("input_out_of_range", `输入 ${inputName} 不存在；已分配 ${spec.assignedRefs.length} 份材料`)
  }
  const resolved = ledger.resolveObjectSha(targetRef)
  const slice = readObjectSlice(ledger.root, resolved.sha256, offset, limit)
  if (spec.mode === "blind") {
    const { sha256: _redacted, ...blindSlice } = slice
    return { input: inputName, ...blindSlice }
  }
  return {
    input: inputName,
    ref: targetRef,
    path: resolved.relPath,
    ...slice,
  }
}

export function buildSessionStatus(ledger: ResearchLedger, sessionId: string, warning?: string): SessionStatusView {
  const project = ledger.getProject()
  const sess = ledger.getSession(sessionId)
  if (!project || !sess) return { associated: false }
  const nodes = ledger.listNodes()
  const tasks = ledger.listTasks()
  const pubs = ledger.listPublications()
  const knowledge = ledger.listLatestKnowledge()
  const budget = computeBudgetSnapshot(ledger.getBudget())
  const effectiveWarning =
    warning ??
    (hasCoexistingLegacyLedger(ledger.root)
      ? "检测到旧版 .research/state.sqlite3 并存（已忽略，当前读写 v1/v2 ledger.sqlite3）"
      : undefined)
  return {
    associated: true,
    root: ledger.root,
    role: sess.role,
    nodeId: sess.nodeId,
    taskId: sess.taskId,
    runState: project.state,
    pauseReason: sess.pauseReason ?? project.pauseReason,
    pendingQuestion: project.pendingQuestion,
    counts: {
      nodes: nodes.length,
      publications: pubs.length,
      knowledge: knowledge.length,
      challenged: knowledge.filter((k) => k.status === "challenged").length,
    },
    tasks: {
      queued: tasks.filter((t) => t.status === "queued").length,
      running: tasks.filter((t) => t.status === "running").length,
      finished: tasks.filter((t) => ["done", "blocked", "failed"].includes(t.status)).length,
    },
    budget,
    ...(effectiveWarning ? { warning: effectiveWarning } : {}),
  }
}

export function buildBoardOverview(ledger: ResearchLedger): BoardOverview {
  const project = ledger.getProject()
  if (!project) {
    return {
      project: null,
      conclusion: null,
      deliverable: null,
      challenged: [],
      openGaps: [],
      counts: { nodes: 0, running: 0, queued: 0, done: 0, specialists: 0, publications: 0, knowledge: 0 },
      budget: null,
      budgetSnapshot: null,
    }
  }
  const conclusion = ledger.getConclusion(project.generation)
  const pubs = ledger.listPublications()
  const genPubs = pubs.filter((p) => p.generation === project.generation)
  let deliverable = genPubs.find((p) => p.isDeliverable) ?? null
  if (project.deliverableRef) {
    try {
      const parsed = parseRef(project.deliverableRef)
      if (parsed.kind === "pub") deliverable = ledger.getPublication(parsed.id) ?? deliverable
    } catch {}
  }
  if (!deliverable && genPubs.length) deliverable = genPubs[0]!
  const nodes = ledger.listNodes()
  const tasks = ledger.listTasks()
  const knowledge = ledger.listLatestKnowledge()
  const challenged = knowledge.filter((k) => k.status === "challenged")
  const specialists = ledger.listSpecialists()
  const budget = ledger.getBudget()
  const openGaps = conclusion?.gaps ?? knowledge.filter((k) => k.kind === "open_question" && k.status === "active").map((k) => k.statement)
  return {
    project,
    conclusion,
    deliverable,
    challenged,
    openGaps,
    counts: {
      nodes: nodes.length,
      running: tasks.filter((t) => t.status === "running").length,
      queued: tasks.filter((t) => t.status === "queued").length,
      done: nodes.filter((n) => n.status === "done").length,
      specialists: specialists.length,
      publications: pubs.length,
      knowledge: knowledge.length,
    },
    budget,
    budgetSnapshot: computeBudgetSnapshot(budget),
  }
}

export function buildBoardNodes(ledger: ResearchLedger): BoardNodesView {
  const nodes = ledger.listNodes()
  const allTasks = ledger.listTasks()
  const allPubs = ledger.listPublications()
  const allSpecs = ledger.listSpecialists()
  const main = ledger.getMainSession()
  return {
    mainSessionId: main?.sessionId ?? null,
    nodes: nodes.map((node) => {
      const nodeTasks = allTasks.filter((t) => t.nodeId === node.id)
      const latestTask = nodeTasks.at(-1) ?? null
      return {
        ...node,
        latestTask,
        publications: allPubs.filter((p) => p.nodeId === node.id).map((p) => `pub/${p.id}`),
        specialists: allSpecs.filter((s) => s.nodeId === node.id),
      }
    }),
  }
}

export function buildBoardOutputs(ledger: ResearchLedger): BoardOutputsView {
  return {
    publications: ledger.listPublications(),
    knowledge: ledger.listLatestKnowledge(),
  }
}
