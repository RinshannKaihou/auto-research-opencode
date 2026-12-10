/**
 * Request/tool hook orchestration extracted from `plugin/index.ts`.
 * Keeps `plugin/index.ts` thin (~220 lines) while cleanly isolating context injection,
 * tool execution routing, role enforcement, and coordinator loop guarding.
 */
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import { appendObservation } from "../core/budget"
import type { ConcludeInput, PublishInput } from "../core/ledger"
import { queryLedger, readSpecialistInput } from "../core/query"
import type {
  AffectedScopeMode,
  ChangeKind,
  FieldCheckSpec,
  KnowledgeKind,
  KnowledgeStatus,
  RelationLabel,
  ReviewKind,
  ReviewVerdict,
} from "../core/types"
import { BLIND_SYSTEM, buildSessionContext, markHistoryCacheBoundary, researchStateMessage } from "./context"
import type { ResearchEngine } from "./engine"
import { CoordinatorLoopGuard, assertResearchToolsPresent, isSessionMove, locationDriftError, sameDirectory } from "./guards"
import type { Specialists, SpecialistTask } from "./specialists"
import type { StoreHub } from "./store-hub"
import { COORDINATOR_NATIVE_READS, TOOL_MAP, keepsTool, validateArgs } from "./tools"

export interface HookDeps {
  hub: StoreHub
  engine: ResearchEngine
  specialists: Specialists
  loopGuard: CoordinatorLoopGuard
  getSessionDirectory: (sessionId: string) => Promise<string>
  listHostTools: () => Promise<string[]>
}

export async function assertSessionLocation(deps: HookDeps, sessionId: string): Promise<void> {
  const registeredRoot = deps.hub.registeredRootOf(sessionId)
  if (!registeredRoot) return
  let dir: string
  try {
    dir = await deps.getSessionDirectory(sessionId)
  } catch {
    throw locationDriftError(registeredRoot, "unavailable", deps.hub.scope)
  }
  if (!deps.hub.inScope(registeredRoot) || !sameDirectory(registeredRoot, dir)) {
    throw locationDriftError(registeredRoot, dir, deps.hub.scope)
  }
}

export async function runResearchTool(
  deps: HookDeps,
  toolName: string,
  sessionId: string,
  rawArgs: unknown,
  call: { id?: string; messageID?: string; signal?: AbortSignal },
): Promise<unknown> {
  const def = TOOL_MAP.get(toolName)
  if (!def) throw new Error(`Unknown research tool: ${toolName}`)
  const args = validateArgs(rawArgs, def.parameters)
  await assertSessionLocation(deps, sessionId)
  const { ledger, entry } = deps.hub.ledgerForSession(sessionId)
  if (!def.roles.includes(entry.role)) {
    throw new Error(`${toolName} 不属于当前角色（${entry.role}）`)
  }

  // Reject main coordinator write proposals while project is paused/stopped/awaiting_user.
  if (entry.role === "main" && ["research_propose", "research_dispatch", "research_conclude"].includes(toolName)) {
    const project = ledger.requireProject()
    const sess = ledger.getSession(sessionId)
    const pause = sess?.pauseReason ?? project.pauseReason
    if ((project.state !== "running" && project.state !== "idle") || (pause && pause !== "wait")) {
      throw new Error("研究已暂停或等待用户回复；请显式恢复后再启动新工作。")
    }
  }

  const execId = deps.engine.executionOf(sessionId)
  let result: unknown

  switch (toolName) {
    case "research_propose": {
      if (args.action === "close") {
        if (!args.node_id) throw new Error("node_id is required when action='close'")
        result = ledger.closeNode(sessionId, String(args.node_id), String(args.reason ?? "closed"))
      } else {
        if (!args.question) throw new Error("question is required when proposing a node")
        result = ledger.proposeNode(sessionId, {
          question: String(args.question),
          parentId: args.parent_id ? String(args.parent_id) : null,
          dependsOn: Array.isArray(args.depends_on) ? args.depends_on.map(String) : [],
          routeTag: args.route_tag ? String(args.route_tag) : null,
          root: args.root === true,
        })
      }
      deps.hub.notifyChanged(entry.root)
      break
    }
    case "research_dispatch":
      result = await deps.engine.dispatch(sessionId, String(args.node_id))
      break
    case "research_wait": {
      result = await deps.engine.wait(sessionId, {
        taskIds: Array.isArray(args.task_ids) ? args.task_ids.map(String) : undefined,
        askUser: typeof args.ask_user === "string" ? args.ask_user : undefined,
        options: Array.isArray(args.options) ? args.options.map(String) : undefined,
      })
      if ((result as any)?.waiting?.length || (result as any)?.status === "awaiting_user") {
        deps.engine.markFinishing(sessionId, execId, "wait", call.messageID)
      }
      break
    }
    case "research_conclude":
      result = await deps.engine.conclude(sessionId, {
        summary: String(args.summary),
        finalRef: String(args.final_ref),
        outcome: args.outcome,
        gaps: (args.gaps ?? []).map(String),
        review: {
          status: args.review.status,
          refs: (args.review.refs ?? []).map(String),
          limitations: (args.review.limitations ?? []).map(String),
        },
        exportTo: typeof args.export_to === "string" ? args.export_to : undefined,
      } satisfies ConcludeInput)
      break
    case "research_finish": {
      result = await deps.engine.finishNode(sessionId, {
        state: args.state,
        summary: String(args.summary),
      })
      deps.engine.markFinishing(sessionId, execId, "finish", call.messageID)
      break
    }
    case "research_delegate":
      result = Array.isArray(args.tasks)
        ? await deps.specialists.delegateBatch(sessionId, args.tasks as SpecialistTask[], call.signal)
        : await deps.specialists.delegate(sessionId, args as unknown as SpecialistTask, call.signal)
      break
    case "research_publish": {
      const pubInput: PublishInput = {
        status: args.status,
        summary: String(args.summary),
        title: typeof args.title === "string" ? args.title : undefined,
        knowledgeRefs: Array.isArray(args.knowledge_refs) ? args.knowledge_refs.map(String) : undefined,
        items: (args.items ?? []).map((item: any) => ({
          itemId: String(item.item_id),
          path: typeof item.path === "string" ? item.path : undefined,
          content: typeof item.content === "string" ? item.content : undefined,
          mime: typeof item.mime === "string" ? item.mime : undefined,
          knowledgeRefs: Array.isArray(item.knowledge_refs) ? item.knowledge_refs.map(String) : undefined,
        })),
        isDeliverable: Boolean(args.is_deliverable),
        exportTo: typeof args.export_to === "string" ? args.export_to : undefined,
      }
      result = ledger.publish(sessionId, pubInput)
      deps.hub.notifyChanged(entry.root)
      break
    }
    case "research_record": {
      switch (args.action) {
        case "knowledge":
          result = ledger.recordKnowledge(sessionId, {
            kind: args.kind as KnowledgeKind,
            statement: String(args.statement ?? ""),
            conditions: typeof args.conditions === "string" ? args.conditions : null,
            evidenceRefs: Array.isArray(args.evidence_refs) ? args.evidence_refs.map(String) : [],
            checks: Array.isArray(args.checks) ? (args.checks as FieldCheckSpec[]) : undefined,
          })
          break
        case "revise":
          result = ledger.reviseKnowledge(sessionId, {
            ref: String(args.ref ?? ""),
            statement: typeof args.statement === "string" ? args.statement : undefined,
            conditions: args.conditions !== undefined ? (args.conditions ? String(args.conditions) : null) : undefined,
            evidenceRefs: Array.isArray(args.evidence_refs) ? args.evidence_refs.map(String) : undefined,
            checks: Array.isArray(args.checks) ? (args.checks as FieldCheckSpec[]) : undefined,
            status: args.status as KnowledgeStatus | undefined,
            changeKind: args.change_kind as ChangeKind | undefined,
            affectedScopeMode: args.affected_scope_mode as AffectedScopeMode | undefined,
            affectedScope: Array.isArray(args.affected_scope) ? args.affected_scope.map(String) : undefined,
            reason: String(args.reason ?? "revised"),
          })
          break
        case "relate":
          result = ledger.addRelation(sessionId, {
            sourceRef: String(args.source_ref ?? ""),
            targetRef: String(args.target_ref ?? ""),
            label: args.label as RelationLabel,
            reviewKind: typeof args.review_kind === "string" ? (args.review_kind as ReviewKind) : null,
            reviewResult: typeof args.result === "string" ? (args.result as ReviewVerdict) : null,
            limitations: Array.isArray(args.limitations) ? args.limitations.map(String) : undefined,
            note: typeof args.note === "string" ? args.note : null,
          })
          break
        case "checkpoint":
          result = ledger.updateCheckpoint(
            sessionId,
            String(args.state ?? ""),
            typeof args.expected_version === "number" ? args.expected_version : undefined,
          )
          break
        case "note":
          ledger.appendEvent(sessionId, entry.nodeId, "research.note", { text: String(args.text ?? "") })
          result = { recorded: true }
          break
        default:
          throw new Error(`Unknown research_record action: ${String(args.action)}`)
      }
      deps.hub.notifyChanged(entry.root)
      break
    }
    case "research_query":
      if (args.copy_to !== undefined) {
        if (typeof args.ref !== "string" || !args.ref.trim()) {
          throw new Error("copy_to requires ref (e.g. pub/P-001#answer)")
        }
        result = ledger.stageToNodeWorkspace(sessionId, args.ref, String(args.copy_to))
        deps.hub.notifyChanged(entry.root)
      } else {
        result = queryLedger(ledger, {
          ref: typeof args.ref === "string" ? args.ref : undefined,
          collection: args.collection,
          nodeId: typeof args.node_id === "string" ? args.node_id : undefined,
          kind: typeof args.kind === "string" ? args.kind : undefined,
          status: typeof args.status === "string" ? args.status : undefined,
          offset: typeof args.offset === "number" ? args.offset : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        })
      }
      break
    case "research_read_input":
      result = readSpecialistInput(
        ledger,
        sessionId,
        String(args.input),
        typeof args.offset === "number" ? args.offset : 0,
        typeof args.limit === "number" ? args.limit : 8192,
      )
      break
    default:
      throw new Error(`Unhandled tool: ${toolName}`)
  }

  if (entry.role === "main") {
    deps.loopGuard.recordAdvancing(sessionId, execId, toolName, args)
  }
  const countsAsProgress =
    def.writes && !(toolName === "research_record" && ["checkpoint", "note"].includes(String(args.action)))
  if (countsAsProgress) deps.engine.markLedgerWrite(sessionId)
  return result
}

export async function injectResearchContext(deps: HookDeps, request: any): Promise<void> {
  const sessionId = String(request.sessionID ?? "")
  const associated = deps.hub.isAssociated(sessionId)
  const role = deps.hub.roleOf(sessionId)
  const granted = deps.specialists.toolsOf(sessionId)

  // Always filter tools first; non-associated sessions look completely untouched.
  for (const name of Object.keys(request.tools ?? {})) {
    if (!keepsTool(name, associated, role, granted)) delete request.tools[name]
  }
  if (!associated || !role) {
    const registered = deps.hub.registeredRootOf(sessionId)
    if (registered && !deps.hub.inScope(registered)) {
      for (const name of Object.keys(request.tools ?? {})) delete request.tools[name]
      request.system.splice(0, request.system.length, {
        type: "text",
        text: locationDriftError(registered, "out_of_scope", deps.hub.scope).message,
      })
    }
    return
  }

  try {
    await assertSessionLocation(deps, sessionId)
  } catch (error) {
    for (const name of Object.keys(request.tools ?? {})) delete request.tools[name]
    request.system.splice(0, request.system.length, {
      type: "text",
      text: error instanceof Error ? error.message : String(error),
    })
    return
  }

  // Blind specialist isolation: replace host system prompt completely.
  if (role === "specialist" && deps.specialists.isBlind(sessionId)) {
    request.system.splice(0, request.system.length, { type: "text", text: BLIND_SYSTEM })
  }

  const { ledger, entry } = deps.hub.ledgerForSession(sessionId)
  const project = ledger.getProject()
  const sess = ledger.getSession(sessionId)
  const execId = deps.engine.executionOf(sessionId)
  const finishing = deps.engine.getFinishing(sessionId, execId)

  // If project is paused/stopped/concluded or awaiting user, hide coordinator write tools.
  const canAdvanceMain =
    role === "main" &&
    project &&
    (project.state === "running" || project.state === "idle") &&
    (!sess?.pauseReason || sess.pauseReason === "wait")
  if (role === "main" && !canAdvanceMain) {
    for (const name of ["research_propose", "research_dispatch", "research_conclude", "research_wait"]) {
      delete request.tools[name]
    }
  }

  const built = buildSessionContext(ledger, sessionId)
  if (!built) return

  const tailParts: string[] = []
  if (built.volatile) tailParts.push(built.volatile)

  if (role === "main" && !finishing) {
    const loopWarn = deps.loopGuard.warningFor(sessionId, execId, Boolean(canAdvanceMain))
    if (loopWarn) tailParts.push(loopWarn)
  }
  if (finishing) {
    tailParts.push(
      finishing.kind === "finish"
        ? "research_finish was accepted in this execution. End this response briefly in plain text without calling more tools."
        : "research_wait was accepted in this execution. Acknowledge briefly in plain text without calling more tools.",
    )
  }

  // Tail placement with cache breakpoint on persistent history; fallback to system if no legal boundary.
  if (tailParts.length) {
    const marked = markHistoryCacheBoundary(request)
    if (marked) {
      request.messages = [...marked, researchStateMessage(tailParts)]
      request.system.push({ type: "text", text: built.stable })
    } else {
      request.system.push({ type: "text", text: `${built.stable}\n\n${tailParts.join("\n\n")}` })
    }
  } else {
    request.system.push({ type: "text", text: built.stable })
  }

  if (!finishing && (canAdvanceMain || (role === "node" && project?.state === "running"))) {
    try {
      const hostToolNames = new Set(Object.keys(request.tools ?? {}))
      assertResearchToolsPresent(entry.root, role, hostToolNames)
    } catch {
      // Diagnostic only when host catalog omits plugin tools.
    }
  }
}

export async function handleBeforeTool(deps: HookDeps, request: any): Promise<void> {
  const sessionId = String(request.sessionID ?? "")
  const root = deps.hub.rootOf(sessionId)
  if (!root) return

  await assertSessionLocation(deps, sessionId)

  if (isSessionMove(request.tool)) {
    throw new ToolError({
      message: `research_session_move_unsupported: 研究会话固定在根目录 ${root}，请使用节点 workspace 路径。`,
      metadata: { code: "research_session_move_unsupported", retryable: false, allow_fallback: false },
    })
  }

  const role = deps.hub.roleOf(sessionId)
  const execId = deps.engine.executionOf(sessionId)

  if (deps.engine.getFinishing(sessionId, execId)) {
    throw new ToolError({
      message: "This execution is finishing after an accepted wait/finish; no further tool calls are allowed.",
      metadata: { code: "research_finishing_barrier", retryable: false, allow_fallback: false },
    })
  }

  if (!keepsTool(request.tool, true, role, deps.specialists.toolsOf(sessionId))) {
    throw new ToolError({
      message:
        role === "main"
          ? "主协调不能执行此工具；写文件或运行命令请派发节点会话。"
          : role === "specialist"
            ? "专家只能使用本任务明确授予的只读工具。"
            : "当前角色无权使用此工具。",
      metadata: { code: "research_role_violation", role: role ?? "unknown", retryable: false, allow_fallback: false },
    })
  }

  if (role === "main") {
    const decision = deps.loopGuard.beforeTool(
      sessionId,
      execId,
      request.tool,
      request.input as Record<string, unknown> | undefined,
      typeof request.messageID === "string" ? request.messageID : undefined,
      typeof request.id === "string" ? request.id : undefined,
    )
    if (decision.action === "allow" && decision.crossedSoft) {
      appendObservation(root, { phase: "coordinator_loop_guard", action: "soft_warn", session_id: sessionId, streak: decision.streak })
    } else if (decision.action === "block" || decision.action === "interrupt") {
      appendObservation(root, { phase: "coordinator_loop_guard", action: decision.action, session_id: sessionId, streak: decision.streak })
      if (decision.action === "interrupt") {
        void deps.engine
          .interruptCoordinatorLoop(sessionId, () => deps.loopGuard.isBlocked(sessionId, execId))
          .finally(() => deps.loopGuard.clearInterruptInFlight(sessionId, execId))
      }
      throw new ToolError({
        message: deps.loopGuard.blockMessage(decision.streak),
        metadata: { code: "research_coordinator_loop_guard", streak: decision.streak, retryable: false, allow_fallback: false },
      })
    }
  }

  if (role === "node" && request.tool === "shell") {
    deps.engine.onShellBefore(sessionId, String(request.id ?? ""))
  }
}

export function handleAfterTool(deps: HookDeps, request: any): void {
  const sessionId = String(request.sessionID ?? "")
  const root = deps.hub.rootOf(sessionId)
  if (!root) return
  if (request.tool === "shell" && deps.hub.roleOf(sessionId) === "node") {
    const meta = request.status === "completed" ? request.result?.metadata : undefined
    const running = meta?.status === "running"
    const shellId = typeof meta?.shellID === "string" ? meta.shellID : null
    deps.engine.onShellAfter(sessionId, String(request.id ?? ""), running, shellId)
  }
  if (!TOOL_MAP.has(request.tool) && request.status === "completed" && !COORDINATOR_NATIVE_READS.has(request.tool)) {
    deps.engine.markLedgerWrite(sessionId)
  }
}
