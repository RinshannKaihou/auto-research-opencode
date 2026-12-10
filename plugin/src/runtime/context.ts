/**
 * Single-track research context builder with tail placement and KV-cache boundary protection.
 * Stable identity/role/project blocks stay in `system`; mutable ledger state travels in
 * one ephemeral `<research_state>` user message after a lowered cache breakpoint.
 */
import { computeBudgetSnapshot } from "../core/budget"
import type { ResearchLedger } from "../core/ledger"
import type { Role, RunState } from "../core/types"

const MAX_CONTEXT_CHARS = 12_000
const CACHE_BREAKPOINT_LIMIT = 4
const LOWERED_CACHE_PARTS = new Set(["text", "tool-result"])
const COUNTED_CACHE_PARTS = new Set(["text", "media", "tool-call", "tool-result", "reasoning"])

export const BLIND_SYSTEM =
  "You review materials independently. You see only the inputs assigned to you; judge them on their own content."

export interface BuiltContext {
  stable: string
  volatile: string
}

export function controlInstructions(run: RunState | undefined, pause: string | null | undefined): string | null {
  if (pause === "finished") {
    return "This work segment has ended. Read existing evidence only; /research auto does not reopen it."
  }
  if (run === "running" && pause === "awaiting_user") {
    return "Research is waiting for the user's reply to your question. Present your pending question concisely in plain text and end this turn without calling write tools."
  }
  const sessionPaused = !!pause && pause !== "wait"
  if (run === "idle" || (run === "running" && !sessionPaused)) return null
  if (!run) return "Research control state is unavailable. Read existing information only."
  return `Research execution is ${run}${pause ? ` (session reason: ${pause})` : ""}. Read and synthesize existing evidence only; do not start new work. Explicit /research auto is required to resume.`
}

function roleInstructions(role: Role): string {
  if (role === "main") {
    return [
      "Role: main research coordinator.",
      "Boundary: you have ONLY read/glob/grep native tools and cannot create or edit workspace files directly. Delegate code/experiment/file-writing work to node sessions via research_propose + research_dispatch, or copy an existing frozen artifact via export_to.",
      "Workflow: propose well-scoped nodes (after wave 1, attach follow-ups via parent_id for non-blocking refine/review/revise/retry/branch lineage, or depends_on for assembly/review/synthesis nodes that consume earlier nodes; reserve root=true strictly for genuinely independent new branches; use route_tag for alternatives). State exact objectives, constraints, and upstream refs cleanly without pre-baking unverified proof shortcuts or relaxed assumptions into node questions. Dispatch nodes, call research_wait while nodes run, synthesize evidence, bind key claims via knowledge_refs on research_publish, use grounded_in (evidential basis) vs motivated_by (inspiration) and field checks[] where claims cite frozen JSON metrics, and finish with research_publish + research_conclude.",
      "Verification: before concluding as answered, ensure the final deliverable itself has independent verification/blind review (not merely an earlier draft); if a verification node ended blocked/failed or a specialist reported unresolved high-severity defects, dispatch a targeted follow-up node (parent_id) instead of concluding as answered.",
      "Budget & probing: do not skip independent final verification to save turns when no cap is active (tighten dispatch only in budget_snapshot.phase='wind_down'); probe uncertain high-risk lemmas or compare alternatives before heavy multi-node commitment.",
      "Convergence: once a complete deliverable passes independent blind review with no remaining substantive mathematical or logical gaps, conclude directly—do not spawn repeated formatting-only, wording-polish, or redundant re-check nodes, and do not split final assembly into many tiny sequential synthesis nodes (prefer one cohesive assembly node plus at most one targeted revision node if substantive gaps arise).",
      "Use research_wait(ask_user=...) only when goal ambiguity or major cost/scope tradeoffs truly require user input.",
    ].join("\n")
  }
  if (role === "node") {
    return [
      "Role: node execution session.",
      "Execute experiments and edits strictly inside your assigned workspace directory. Publish reproducible results via research_publish (bind supporting knowledge_refs), record verifiable findings/checks[]/revisions/retractions via research_record (distinguishing grounded_in vs motivated_by), delegate independent read-only or blind review via research_delegate when warranted, and end by calling research_finish with a concise evidence-backed summary.",
      "Artifact staging: to revise or assemble from an upstream frozen publication (such as a prior deliverable), NEVER edit project-root files directly or manually copy/transcribe text across workspaces—call research_query(ref='pub/P-xxx#item', copy_to='<file>') to copy it byte-for-byte into your workspace in one step, edit that workspace copy, and publish via research_publish.",
      "Delegation discipline: use research_delegate sparingly for high-leverage substantive verification (typically 1–2 focused reviews per node; do not run 3+ draft-revision micro-loops). When this node itself is a read-only verification/audit node, perform the audit directly rather than delegating nested sub-reviewers. After fixing localized defects or minor wording, verify your edit directly and call research_finish rather than re-auditing the whole document.",
      "Never spawn blind specialists for mechanical byte-slice transcription diffs, formatting/cross-reference sweeps, or reviewing unexecuted scripts; blind mode sees ONLY explicit inputs[], so always pass non-empty frozen refs.",
    ].join("\n")
  }
  return "Role: read-only specialist. Inspect only the materials and tools granted to you and return an evidence-backed report in your final reply."
}

function windDownInstruction(role: Role): string {
  return role === "main"
    ? "Budget wind_down active: prioritize synthesizing existing evidence and targeted verification of critical gaps over launching broad new branches."
    : "Budget wind_down active: wrap up current verification, publish completed outputs, and call research_finish cleanly."
}

function clampBlock(title: string, body: string, maxChars: number): string {
  const trimmed = body.trim()
  if (!trimmed || maxChars < 40) return ""
  const header = `## ${title}\n`
  const avail = maxChars - header.length
  const text = trimmed.length <= avail ? trimmed : `${trimmed.slice(0, Math.max(0, avail - 14))}\n...[truncated]`
  return `${header}${text}`
}

/** Build stable (system) and volatile (ephemeral tail) research context blocks for one session. */
export function buildSessionContext(ledger: ResearchLedger, sessionId: string): BuiltContext | null {
  const project = ledger.getProject()
  const sess = ledger.getSession(sessionId)
  if (!project || !sess) return null

  const budgetSnap = computeBudgetSnapshot(ledger.getBudget())
  const windDown = budgetSnap?.phase === "wind_down" || budgetSnap?.phase === "exhausted"

  if (sess.role === "specialist") {
    const spec = sess.taskId ? ledger.getSpecialist(sess.taskId) : null
    if (!spec) return null
    if (spec.mode === "blind") {
      return {
        stable: `Research context:\n${clampBlock("specialist_task", spec.prompt, 4000)}`,
        volatile: "",
      }
    }
    const stableParts = [
      clampBlock("role_instructions", roleInstructions("specialist"), 800),
      clampBlock("project", JSON.stringify({ goal: project.goal, node_id: spec.nodeId }), 800),
      clampBlock("specialist_task", spec.prompt, 3000),
    ].filter(Boolean)
    return { stable: `Research context:\n${stableParts.join("\n\n")}`, volatile: "" }
  }

  const ctrl = controlInstructions(project.state, sess.pauseReason ?? project.pauseReason)
  const node = sess.nodeId ? ledger.getNode(sess.nodeId) : null

  // Keep the system block strictly invariant across run-state, generation, and budget phase changes to preserve KV-cache hits.
  const stableParts: string[] = [
    clampBlock("role_instructions", roleInstructions(sess.role), 2400),
    clampBlock("identity", JSON.stringify({ role: sess.role, session_id: sessionId, node_id: sess.nodeId }), 400),
    clampBlock("project", JSON.stringify({ goal: project.goal, root: ledger.root }), 1200),
  ]
  if (node) {
    stableParts.push(
      clampBlock(
        "task",
        JSON.stringify({
          node_id: node.id,
          question: node.question,
          parent_id: node.parentId,
          depends_on: node.dependsOn,
          route_tag: node.routeTag,
          workspace_directory: node.workspacePath,
        }),
        1400,
      ),
    )
  }

  const stable = `Research context:\n${stableParts.filter(Boolean).join("\n\n")}`
  let remaining = Math.max(800, MAX_CONTEXT_CHARS - stable.length)
  const volatileParts: string[] = []
  const pushVolatile = (title: string, body: string, cap: number) => {
    const budget = Math.min(cap, remaining)
    const block = clampBlock(title, body, budget)
    if (!block) return
    volatileParts.push(block)
    remaining = Math.max(0, remaining - block.length - 2)
  }

  // Dynamic control & budget wind_down guidance travel in volatile tail so the static system prefix never churns.
  if (ctrl) pushVolatile("control_instructions", ctrl, 600)
  if (windDown) pushVolatile("wind_down", windDownInstruction(sess.role), 320)

  // Conditionally inject budget_snapshot ONLY when an execution cap is active (v0.2.11 rule).
  if (budgetSnap) {
    pushVolatile("budget_snapshot", JSON.stringify(budgetSnap), 520)
  }

  if (sess.role === "main") {
    const tasks = ledger.listTasks()
    const allNodes = ledger.listNodes()
    const runtimeInfo = {
      state: project.state,
      generation: project.generation,
      deliverable_ref: project.deliverableRef,
      pending_question: project.pendingQuestion,
      blocked_nodes: allNodes.filter((n) => n.status === "blocked").map((n) => n.id),
      failed_nodes: allNodes.filter((n) => n.status === "failed").map((n) => n.id),
      total_specialists: ledger.listSpecialists().length,
      tasks: {
        running: tasks.filter((t) => t.status === "running").map((t) => ({ id: t.id, node_id: t.nodeId })),
        queued: tasks.filter((t) => t.status === "queued").map((t) => ({ id: t.id, node_id: t.nodeId })),
      },
    }
    pushVolatile("project_runtime", JSON.stringify(runtimeInfo), 900)
    const cp = ledger.getProjectCheckpoint()
    if (cp.checkpoint) pushVolatile("checkpoint", `v${cp.version}: ${cp.checkpoint}`, 1400)

    const nodes = allNodes.map((n) => ({
      id: n.id,
      status: n.status,
      parent: n.parentId,
      route: n.routeTag,
      deps: n.dependsOn,
      q: n.question.slice(0, 120),
      summary: n.summary?.slice(0, 140) ?? null,
    }))
    if (nodes.length) pushVolatile("nodes", JSON.stringify(nodes), 2200)
  } else if (node) {
    if (node.checkpoint) pushVolatile("checkpoint", `v${node.checkpointVer}: ${node.checkpoint}`, 1600)
    const allSpecs = ledger.listSpecialists(node.id)
    if (allSpecs.length) {
      const recent = allSpecs.slice(-6).map((s) => ({
        id: s.id,
        label: s.label,
        mode: s.mode,
        status: s.status,
        report_ref: s.reportSha256 ? `spec/${s.id}` : null,
        error: s.error,
      }))
      pushVolatile("node_specialists", JSON.stringify({ total_in_node: allSpecs.length, recent }), 1050)
    }
  }

  const allKnowledge = ledger.listLatestKnowledge()
  const challenged = allKnowledge.filter((k) => k.status === "challenged")
  if (challenged.length) {
    pushVolatile(
      "unresolved_challenges",
      JSON.stringify(
        challenged.map((k) => ({
          ref: `knowledge/${k.id}@${k.rev}`,
          statement: k.statement.slice(0, 180),
          ...(k.impactedBy.length ? { impacted_by: k.impactedBy.slice(-2) } : {}),
        })),
      ),
      1200,
    )
  }
  const activeKnowledge = allKnowledge.filter((k) => k.status === "active").slice(0, 12)
  if (activeKnowledge.length) {
    pushVolatile(
      "knowledge",
      JSON.stringify(
        activeKnowledge.map((k) => {
          const failed = k.checks.filter((c) => c.result !== "consistent").length
          const inconsistent = k.checks.filter((c) => c.result === "inconsistent").length
          return {
            ref: `knowledge/${k.id}@${k.rev}`,
            kind: k.kind,
            statement: k.statement.slice(0, 180),
            evidence: k.evidenceRefs.slice(0, 3),
            ...(k.checks.length ? { checks: { total: k.checks.length, inconsistent, not_checkable: failed - inconsistent } } : {}),
          }
        }),
      ),
      1800,
    )
  }

  const pubs = ledger.listPublications(sess.role === "node" ? (sess.nodeId ?? undefined) : undefined).slice(0, 10)
  if (pubs.length) {
    pushVolatile(
      "publications",
      JSON.stringify(
        pubs.map((p) => ({
          ref: `pub/${p.id}`,
          node: p.nodeId,
          status: p.status,
          deliverable: p.isDeliverable,
          items: p.items.map((i) => i.itemId),
          ...(p.knowledgeRefs.length ? { knowledge_refs: p.knowledgeRefs.slice(0, 4) } : {}),
          summary: p.summary.slice(0, 120),
        })),
      ),
      1400,
    )
  }

  const guidance = ledger.listEvents(5, "user.guidance")
  if (guidance.length) {
    pushVolatile(
      "user_guidance",
      guidance
        .reverse()
        .map((e) => `- ${String(e.payload.text ?? "")}`)
        .join("\n"),
      800,
    )
  }

  return { stable, volatile: volatileParts.join("\n\n") }
}

/** Build the ephemeral `<research_state>` tail user message (never persisted to session history). */
export function researchStateMessage(parts: string[]): { role: "user"; content: { type: "text"; text: string }[] } {
  const body = parts.filter((p) => p.trim()).join("\n\n")
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: [
          "<research_state>",
          "Injected research state for this request, not user input. It reports ledger state and can change between requests.",
          "",
          body,
          "</research_state>",
        ].join("\n"),
      },
    ],
  }
}

interface CacheablePart {
  type?: string
  cache?: unknown
  text?: unknown
  [key: string]: unknown
}

function isLoweredCachePart(part: unknown): part is CacheablePart {
  if (typeof part !== "object" || part === null) return false
  const value = part as CacheablePart
  if (value.type === "text") return typeof value.text === "string" && value.text.trim().length > 0
  return LOWERED_CACHE_PARTS.has(String(value.type))
}

function hintCount(request: { system?: any[]; messages?: any[]; tools?: Record<string, any> }): number {
  let count = 0
  for (const tool of Object.values(request.tools ?? {})) if (tool?.cache !== undefined) count++
  for (const part of request.system ?? []) if (part?.cache !== undefined) count++
  for (const message of request.messages ?? []) {
    for (const part of Array.isArray(message?.content) ? message.content : []) {
      if (typeof part === "object" && part !== null && COUNTED_CACHE_PARTS.has(String(part.type)) && part.cache !== undefined) {
        count++
      }
    }
  }
  return count
}

/**
 * Mark the last lowerable persistent history content part with an ephemeral cache hint
 * without mutating the host's own message array. Returns `undefined` if no legal boundary
 * exists or the 4-breakpoint SDK budget is already full (caller falls back to system).
 */
export function markHistoryCacheBoundary(request: {
  system?: any[]
  messages?: any[]
  tools?: Record<string, any>
}): any[] | undefined {
  const messages = request.messages
  if (!Array.isArray(messages) || !messages.length) return undefined
  const messageIndex = messages.findLastIndex(
    (msg) => Array.isArray(msg?.content) && msg.content.some(isLoweredCachePart),
  )
  if (messageIndex < 0) return undefined
  const message = messages[messageIndex]
  const partIndex = message.content.findLastIndex(isLoweredCachePart)
  const part = message.content[partIndex] as CacheablePart
  if (part.cache !== undefined) return messages
  if (hintCount(request) >= CACHE_BREAKPOINT_LIMIT) return undefined
  const content = message.content.map((item: CacheablePart, idx: number) =>
    idx === partIndex ? { ...item, cache: { type: "ephemeral" } } : item,
  )
  const next = messages.slice()
  next[messageIndex] = { ...message, content }
  return next
}
