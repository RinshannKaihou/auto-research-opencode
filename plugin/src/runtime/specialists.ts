/**
 * Node specialists: bounded read-only (or blind) child sessions delegated inside a node turn.
 * Preserves the TLA+-verified Safe invariant:
 * - A running child is never recorded with exitVerified = true.
 * - Stall or absolute cap triggers one tool-free summary turn and never archives opening progress lines.
 * - Failed turns mark archived text unverified; cancelled turns archive nothing.
 */
import { randomUUID } from "node:crypto"
import { checkBudgetExhausted } from "../core/budget"
import { ResearchError, type ModelRef, type PermissionRule, type SpecialistMode } from "../core/types"
import type { SessionHost } from "./engine"
import { sessionTitle } from "./guards"
import type { StoreHub } from "./store-hub"

export interface SpecialistTask {
  label: string
  question: string
  purpose?: string
  inputs?: string[]
  tool_scope?: string[]
  context_mode?: SpecialistMode
  deliverable?: string
  completion_criteria?: string
  report_requirements?: string
}

const TOOLS_BY_MODE: Record<SpecialistMode, readonly string[]> = {
  research: ["read", "glob", "grep", "research_query", "research_read_input"],
  blind: ["research_read_input"],
}

export const STOP_GRACE_MS = 60_000
export const SUMMARY_GRACE_MS = 60_000
const HOST_PROBE_MS = 2_000
export const SPECIALIST_STALL_MS = 300_000
export const SPECIALIST_TIMEOUT_MS = 3_600_000
export const SPECIALIST_RETRY_DELAY_MS = 5_000
export const specialistGraceForTest: { stopMs?: number; summaryMs?: number } = {}

const PROGRESS_EVENTS = new Set([
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.tool.input.started",
  "session.tool.input.delta",
  "session.tool.input.ended",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.step.started",
  "session.step.streamed",
  "session.message.content.updated",
])

export function specialistProgressEvent(type: unknown): boolean {
  return typeof type === "string" && PROGRESS_EVENTS.has(type)
}

type LimitKind = "stall" | "cap"
const UNVERIFIED_MARK = "【未完成·未核实】"
const SUMMARY_PROMPT = [
  "时间已到。不要使用任何工具。",
  "请只根据本会话里已经出现的文字、推理和工具结果，写一份报告：列出已看到的发现和依据，并写明仍不确定、尚未核实的地方。",
  "不要把开场的进度说明当作结论。",
].join("\n")

export function specialistTools(task: SpecialistTask): readonly string[] {
  const mode: SpecialistMode = task.context_mode ?? "research"
  const allowed = TOOLS_BY_MODE[mode]
  if (!task.tool_scope?.length) return allowed
  const outside = task.tool_scope.filter((name) => !allowed.includes(name))
  if (outside.length) {
    const inside = task.tool_scope.filter((name) => allowed.includes(name))
    if (mode === "blind" && inside.length) return [...new Set(inside)]
    throw new ResearchError("invalid_tool_scope", `tool_scope 仅允许：${allowed.join("、")}；不支持 ${outside.join("、")}`)
  }
  return [...new Set(task.tool_scope)]
}

export function permissionsFor(tools: readonly string[]): PermissionRule[] {
  const rules: PermissionRule[] = [{ action: "*", resource: "*", effect: "deny" }]
  for (const action of tools) rules.push({ action, resource: "*", effect: "allow" })
  if (tools.includes("read")) {
    for (const resource of ["*.env", "*.env.*"]) rules.push({ action: "read", resource, effect: "deny" })
  }
  return rules
}

export function taskText(task: SpecialistTask): string {
  const inputs = task.inputs ?? []
  const mode = task.context_mode ?? "research"
  const materials = !inputs.length
    ? "无"
    : mode === "blind"
      ? `${inputs.map((_, i) => `input-${i + 1}`).join("、")}（用 research_read_input 分段读取）`
      : inputs.map((ref, i) => `input-${i + 1}（${ref}，可用 research_read_input 或 research_query 读取）`).join("、")
  return [
    `问题：${task.question}`,
    `目的：${task.purpose?.trim() || "verify"}`,
    `材料：${materials}`,
    `交付物：${task.deliverable?.trim() || "Concise evidence-backed findings report"}`,
    `完成标准：${task.completion_criteria?.trim() || "Directly answer with exact citations and note uncertainties"}`,
    `回报要求：${task.report_requirements?.trim() || "Cite exact file paths or research refs for each finding"}`,
    "保留不确定性；证据不足时如实写明未完成。",
  ].join("\n")
}

function limitSpan(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`
  if (ms % 1_000 === 0) return `${ms / 1_000} 秒`
  return `${ms} 毫秒`
}

function kickoffPrompt(
  specId: string,
  nodeId: string | null,
  mode: SpecialistMode,
  prompt: string,
  workspace: string,
  tools: readonly string[],
  stallMs: number,
  capMs: number,
): string {
  const limits = `连续 ${limitSpan(stallMs)}没有新的推进会被停下；即使一直有推进，${limitSpan(capMs)}后也会停下。请边做边把发现写进回复。`
  const finalNote = "你的最后一条回复就是交回的报告：写明每条结论和依据，以及仍不确定的地方；证据不足时写明「未完成」和原因。"
  if (mode === "blind") {
    return [
      `你是一位盲评专家（任务 ${specId}）：只根据分配给你的材料独立作判断，不要推测材料来源或预期结论。`,
      prompt,
      `可用工具：${tools.join("、")}。`,
      limits,
      finalNote,
    ].join("\n")
  }
  return [
    `你是节点 ${nodeId ?? "项目"} 的专家（任务 ${specId}），只读：不能运行命令、改文件或再委派别人。`,
    prompt,
    `节点工作目录：${workspace}。可用工具：${tools.join("、")}。`,
    limits,
    finalNote,
  ].join("\n")
}

function assistantText(message: any): string {
  return (message?.content ?? [])
    .filter((part: any) => part?.type === "text")
    .map((part: any) => String(part.text ?? ""))
    .join("\n")
    .trim()
}

/** How a specialist session's turn ended and the last text it wrote. */
export function sessionResult(messages: any[]): { outcome: string | null; text: string } {
  const last = messages.at(-1)
  const outcome = last?.type === "idle" && last.outcome ? String(last.outcome) : null
  for (let index = messages.length - 1; index >= 0; index--) {
    const item = messages[index]
    if (item?.type !== "assistant") continue
    const text = assistantText(item)
    if (text) return { outcome, text }
  }
  return { outcome, text: "" }
}

function messageID(item: any): string {
  return String(item?.id ?? item?.info?.id ?? "")
}

function probeWithin<T>(work: Promise<T>, fallback: T | (() => T), ms = HOST_PROBE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    work,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(typeof fallback === "function" ? (fallback as () => T)() : fallback), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

function textSince(messages: any[], id: string): string {
  const start = messages.findIndex((item) => messageID(item) === id)
  if (start < 0) return ""
  return sessionResult(messages.slice(start + 1)).text
}

function textAfterKickoff(messages: any[]): string {
  const kickoff = messages.findIndex((item) => item?.type === "synthetic" || item?.type === "user")
  const slice = kickoff >= 0 ? messages.slice(kickoff + 1) : messages
  return slice
    .filter((item) => item?.type === "assistant")
    .map((item) => assistantText(item))
    .filter(Boolean)
    .join("\n")
}

export function textPrecedesTool(messages: any[]): boolean {
  let lastText = -1
  let lastTool = -1
  let cursor = 0
  for (const item of messages) {
    if (item?.type !== "assistant" || !Array.isArray(item.content)) {
      cursor += 1
      continue
    }
    for (const part of item.content) {
      if (part?.type === "text" && String(part.text ?? "").trim()) lastText = cursor
      if (part?.type === "tool") lastTool = cursor
      cursor += 1
    }
  }
  return lastText >= 0 && lastTool > lastText
}

function limitCopy(limit: LimitKind, usable: boolean): string {
  if (limit === "stall") return usable ? "专家一段时间没有新的推进，已收回部分报告" : "专家一段时间没有新的推进，没有可用报告"
  return usable ? "达到专家时间上限，已收回部分报告" : "达到专家时间上限，没有可用报告"
}

function verdict(exited: boolean, outcome: string | null, text: string, limit: LimitKind | null) {
  if (!exited) return { status: "unverified" as const, error: "专家会话被中断后没有按时停下，退出未核实" }
  if (outcome === "succeeded") {
    return text ? { status: "completed" as const, error: null } : { status: "incomplete" as const, error: "专家没有给出文字报告" }
  }
  if (outcome === "interrupted") {
    return limit
      ? { status: "incomplete" as const, error: limitCopy(limit, true) }
      : { status: "cancelled" as const, error: "专家这一轮被中断" }
  }
  return { status: "incomplete" as const, error: `专家会话以「${outcome ?? "未知"}」结束` }
}

function summaryRefusal(error: unknown): string | null {
  const code = typeof error === "object" && error && "code" in error ? String((error as any).code ?? "") : ""
  if (code === "budget_exhausted") return "自主调度预算已到限，超时补问未发出。"
  if (code === "research_paused") return "研究已暂停，超时补问未发出。"
  if (code === "research_stopped") return "研究已停止，超时补问未发出。"
  return null
}

export class Specialists {
  private readonly tools = new Map<string, readonly string[]>()
  private readonly researchMode = new Set<string>()
  private readonly progressAt = new Map<string, number>()
  private readonly sessionState = new Map<string, "busy" | "idle">()

  constructor(
    private readonly hub: StoreHub,
    private readonly host: SessionHost,
    private readonly modelFor: (root: string) => ModelRef | undefined,
    private readonly fanout = 2,
    private readonly timeoutMs = SPECIALIST_TIMEOUT_MS,
    private readonly stallMs = SPECIALIST_STALL_MS,
    private readonly stopGraceMs = STOP_GRACE_MS,
    private readonly summaryGraceMs = SUMMARY_GRACE_MS,
    private readonly retryDelayMs = SPECIALIST_RETRY_DELAY_MS,
  ) {}

  noteProgress(sessionID: string): void {
    if (sessionID && this.progressAt.has(sessionID)) this.progressAt.set(sessionID, Date.now())
  }

  noteBusy(sessionID: string, status: unknown): void {
    if (!sessionID) return
    if (status === "idle" || status === "deleted") {
      this.sessionState.set(sessionID, "idle")
    } else if (status === "busy" || status === "retry") {
      this.sessionState.set(sessionID, "busy")
    } else {
      return
    }
    if (this.sessionState.size > 512) {
      this.sessionState.delete(this.sessionState.keys().next().value!)
    }
  }

  /** Conservative without an explicit host busy probe: unobserved sessions stay busy until idle/deleted is observed. */
  appearsBusy(sessionID: string): boolean {
    return this.sessionState.get(sessionID) !== "idle"
  }

  private childBusy(child: string): Promise<boolean> {
    const fallback = () => this.appearsBusy(child)
    const probe = (async (): Promise<boolean> => {
      try {
        if (this.host.busy) return (await this.host.busy(child)) === true
        return fallback()
      } catch {
        return fallback()
      }
    })()
    return probeWithin(probe, fallback)
  }

  toolsOf(sessionID: string): readonly string[] {
    return this.tools.get(sessionID) ?? []
  }

  isBlind(sessionID: string): boolean {
    return !this.researchMode.has(sessionID)
  }

  private validateTask(task: SpecialistTask, prefix = ""): SpecialistTask {
    if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error(`${prefix}task must be an object`)
    if (typeof task.label !== "string" || !task.label.trim()) throw new Error(`${prefix}label is required`)
    if (typeof task.question !== "string" || !task.question.trim()) throw new Error(`${prefix}question is required`)
    if (task.context_mode !== undefined && task.context_mode !== "research" && task.context_mode !== "blind") {
      throw new Error(`${prefix}context_mode must be research or blind`)
    }
    if (task.context_mode === "blind" && (!Array.isArray(task.inputs) || task.inputs.length === 0)) {
      throw new ResearchError(
        "blind_inputs_required",
        `${prefix}blind 模式专家仅能读取分配材料，必须提供非空 inputs（pub/P-…#item 或 spec/S-…）`,
      )
    }
    return task
  }

  async reconcileUnverified(root: string, nodeId?: string): Promise<void> {
    const ledger = this.hub.openLedger(root)
    const unverified = ledger.listUnverifiedSpecialists(nodeId)
    let changed = false
    for (const spec of unverified) {
      if (!spec.sessionId) {
        if (ledger.markSpecialistExitVerified(spec.id)) changed = true
        continue
      }
      if (!(await this.childBusy(spec.sessionId)) && ledger.markSpecialistExitVerified(spec.id)) {
        changed = true
      }
    }
    if (changed) this.hub.notifyChanged(root)
  }

  async delegate(parent: string, task: SpecialistTask, signal?: AbortSignal): Promise<Record<string, unknown>> {
    this.validateTask(task)
    const { ledger, entry } = this.hub.ledgerForSession(parent)
    await this.reconcileUnverified(entry.root, entry.nodeId ?? undefined)
    const tools = specialistTools(task)
    const spec = ledger.createSpecialist(parent, {
      label: task.label,
      prompt: taskText(task),
      mode: task.context_mode ?? "research",
      inputs: task.inputs ?? [],
      tools: [...tools],
      fanoutLimit: this.fanout,
    })
    return this.run(entry.root, parent, spec.id, tools, signal)
  }

  async delegateBatch(parent: string, tasks: SpecialistTask[], signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!tasks.length || tasks.length > this.fanout) {
      throw new ResearchError("fanout_exceeded", `一批专家必须是 1 到 ${this.fanout} 个；没有启动任何专家。`)
    }
    tasks.forEach((t, i) => this.validateTask(t, `tasks[${i}].`))
    const { ledger, entry } = this.hub.ledgerForSession(parent)
    await this.reconcileUnverified(entry.root, entry.nodeId ?? undefined)
    const reserved: { id: string; tools: readonly string[] }[] = []
    try {
      for (const task of tasks) {
        const tools = specialistTools(task)
        const spec = ledger.createSpecialist(parent, {
          label: task.label,
          prompt: taskText(task),
          mode: task.context_mode ?? "research",
          inputs: task.inputs ?? [],
          tools: [...tools],
          fanoutLimit: this.fanout,
        })
        reserved.push({ id: spec.id, tools })
      }
    } catch (error) {
      for (const item of reserved) {
        ledger.finishSpecialist(item.id, { status: "cancelled", exitVerified: true, error: "批次预留失败已取消" })
      }
      throw error
    }
    const results = await Promise.allSettled(
      reserved.map((item) => this.run(entry.root, parent, item.id, item.tools, signal)),
    )
    return {
      tasks: results.map((res, idx) =>
        res.status === "fulfilled"
          ? res.value
          : { task_id: reserved[idx]!.id, error: res.reason instanceof Error ? res.reason.message : String(res.reason) },
      ),
    }
  }

  private async run(
    root: string,
    parent: string,
    specId: string,
    tools: readonly string[],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const ledger = this.hub.openLedger(root)
    const spec = ledger.getSpecialist(specId)!
    const controller = new AbortController()
    let limit: LimitKind | null = null
    const deadlineAt = Date.now() + this.timeoutMs
    let child: string | undefined
    let disarm = () => {}
    const cancel = () => controller.abort()
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) controller.abort()

    try {
      this.assertProjectRunnable(root)
      const node = spec.nodeId ? ledger.getNode(spec.nodeId) : null
      const workspace = node?.workspacePath ?? root
      const kind = spec.mode === "blind" ? "盲评" : "专家"
      const title = sessionTitle(`${spec.nodeId ?? "项目"} · ${kind} · ${spec.label}`)
      child = await this.host.create(title, root, this.modelFor(root), permissionsFor(tools))
      ledger.bindSpecialistSession(specId, child, root)
      this.hub.register(child, root, "specialist", spec.nodeId, specId)
      this.tools.set(child, tools)
      if (spec.mode !== "blind") this.researchMode.add(child)
      this.hub.notifyChanged(root)

      disarm = this.armLimits(child, deadlineAt, controller, (k) => {
        if (controller.signal.aborted || limit) return
        limit = k
      })

      const msgId = `msg_spec_${randomUUID().replaceAll("-", "")}`
      await this.sendBudgeted(
        root,
        child,
        kickoffPrompt(specId, spec.nodeId, spec.mode, spec.prompt, workspace, tools, this.stallMs, this.timeoutMs),
        `专家任务 ${specId}`,
        msgId,
      )

      let exited = await this.finished(child, controller.signal)
      let reason = limit
      disarm()

      // P2-2: Retry once after brief backoff if initial turn failed with zero output (e.g. transient ECONNRESET/429).
      if (exited && !reason && !signal?.aborted && Date.now() + this.retryDelayMs < deadlineAt) {
        const initRes = sessionResult(await this.host.messages(child).catch(() => []))
        if (initRes.outcome === "failed" && !initRes.text) {
          const waited = await this.sleepAbortable(this.retryDelayMs, signal)
          if (waited && !signal?.aborted) {
            let canRetry = true
            try {
              this.assertProjectRunnable(root)
            } catch {
              canRetry = false
            }
            if (canRetry) {
              const retryCtrl = new AbortController()
              const cancelRetry = () => retryCtrl.abort()
              signal?.addEventListener("abort", cancelRetry, { once: true })
              limit = null
              disarm = this.armLimits(child, deadlineAt, retryCtrl, (k) => {
                if (retryCtrl.signal.aborted || limit) return
                limit = k
              })
              try {
                const retryMsgId = `msg_spec_${randomUUID().replaceAll("-", "")}`
                await this.sendBudgeted(
                  root,
                  child,
                  "【Research 自动推进】上一轮专家执行因临时错误未产出内容，请重新完成原定检查并给出完整报告。",
                  `专家重试 ${specId}`,
                  retryMsgId,
                )
                exited = await this.finished(child, retryCtrl.signal)
                reason = limit
              } catch {
                // Preserve original failed verdict if retry cannot be sent (e.g. budget/pause/transport).
              } finally {
                disarm()
                signal?.removeEventListener("abort", cancelRetry)
              }
            }
          }
        }
      }

      return await this.finishChild(root, specId, child, exited, reason, signal)
    } catch (error) {
      const exited = child ? await this.stop(child).catch(() => false) : true
      const finished = ledger.finishSpecialist(specId, {
        status: exited ? "incomplete" : "unverified",
        exitVerified: exited,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 1800),
      })
      this.hub.notifyChanged(root)
      return this.formatResult(finished, finished.nodeId ? ledger.listSpecialists(finished.nodeId).length : 0)
    } finally {
      disarm()
      signal?.removeEventListener("abort", cancel)
    }
  }

  private sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false)
    if (ms <= 0) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve(false)
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort)
        resolve(true)
      }, ms)
      timer.unref?.()
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }

  private armLimits(
    sessionID: string,
    deadlineAt: number,
    controller: AbortController,
    mark: (kind: LimitKind) => void,
  ): () => void {
    this.progressAt.set(sessionID, Date.now())
    let armed = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = () => {
      if (!armed || controller.signal.aborted) return
      const now = Date.now()
      const quiet = now - (this.progressAt.get(sessionID) ?? now)
      if (!armed) return
      if (now >= deadlineAt) {
        mark("cap")
        controller.abort()
        return
      }
      if (quiet >= this.stallMs) {
        mark("stall")
        controller.abort()
        return
      }
      timer = setTimeout(tick, Math.max(0, Math.min(deadlineAt - now, this.stallMs - quiet)))
    }
    timer = setTimeout(tick, Math.max(0, Math.min(deadlineAt - Date.now(), this.stallMs)))
    return () => {
      armed = false
      clearTimeout(timer)
      this.progressAt.delete(sessionID)
    }
  }

  private async finished(child: string, signal: AbortSignal): Promise<boolean> {
    const idle = this.host.wait(child)
    if (!signal.aborted) {
      let aborted!: () => void
      const abort = new Promise<"abort">((resolve) => (aborted = () => resolve("abort")))
      signal.addEventListener("abort", aborted, { once: true })
      const first = await Promise.race([idle.then(() => "idle" as const), abort])
      signal.removeEventListener("abort", aborted)
      if (first === "idle") return true
    }
    return this.stop(child, idle)
  }

  private async stop(child: string, idle: Promise<void> = this.host.wait(child)): Promise<boolean> {
    const exited = idle.then(() => true, () => false)
    await this.host.interrupt(child).catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), this.stopGraceMs)))
    try {
      return await Promise.race([exited, late])
    } finally {
      clearTimeout(timer)
    }
  }

  private assertProjectRunnable(root: string): void {
    const ledger = this.hub.openLedger(root)
    const project = ledger.getProject()
    if (project && project.state !== "running") {
      if (project.state === "paused") throw new ResearchError("research_paused", "研究已暂停，无法启动专家轮次")
      throw new ResearchError("research_stopped", "研究已停止或结项，无法启动专家轮次")
    }
    const exhausted = checkBudgetExhausted(ledger.getBudget())
    if (exhausted) {
      throw new ResearchError("budget_exhausted", `自主调度预算已到限（${exhausted}），专家轮次未发出`)
    }
  }

  private async sendBudgeted(root: string, child: string, text: string, label: string, messageID: string): Promise<void> {
    this.assertProjectRunnable(root)
    const ledger = this.hub.openLedger(root)
    const reservation = ledger.reserveTurn()
    if (!reservation.allowed) {
      throw new ResearchError("budget_exhausted", `自主调度预算已到限（${reservation.reason ?? "turns"}），专家轮次未发出`)
    }
    try {
      await this.host.synthetic(child, text, label, true, messageID)
    } catch (error) {
      ledger.refundTurn(reservation.generation)
      throw error
    }
  }

  private async summarize(root: string, child: string, signal?: AbortSignal): Promise<{ text: string; exited: boolean; refusal?: string }> {
    if (signal?.aborted) return { text: "", exited: true }
    this.tools.set(child, [])
    const summaryMessageID = `msg_spec_${randomUUID().replaceAll("-", "")}`
    const controller = new AbortController()
    let resolveDeadline!: (value: "deadline") => void
    const deadline = new Promise<"deadline">((resolve) => {
      resolveDeadline = resolve
    })
    let fromAbort = false
    const onAbort = () => {
      controller.abort()
      resolveDeadline("deadline")
    }
    const onSignal = () => {
      fromAbort = true
      onAbort()
    }
    signal?.addEventListener("abort", onSignal, { once: true })
    const timer = setTimeout(onAbort, this.summaryGraceMs)
    const bounded = async <T>(work: Promise<T>): Promise<T | "deadline"> => {
      const settled = work.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      const winner = await Promise.race([settled, deadline])
      if (winner === "deadline") return "deadline"
      if (!winner.ok) throw winner.error
      return winner.value
    }
    const stopped = () => this.stop(child).catch(() => false)
    const stopLateSend = (send: Promise<unknown>) => {
      void send.then(() => this.stop(child).catch(() => {}), () => this.stop(child).catch(() => {}))
    }
    try {
      const send = this.sendBudgeted(root, child, SUMMARY_PROMPT, "专家超时后的未核实摘要", summaryMessageID)
      const sent = await bounded(send)
      if (sent === "deadline") {
        const aborted = fromAbort
        const reading = this.host.messages(child).catch(() => [] as any[])
        const exited = await stopped()
        const messages = await Promise.race([
          reading,
          new Promise<any[]>((resolve) => {
            const probe = setTimeout(() => resolve([]), aborted ? this.summaryGraceMs : 0)
            void reading.then(() => clearTimeout(probe), () => clearTimeout(probe))
          }),
        ])
        if (messages.some((item) => messageID(item) === summaryMessageID)) {
          if (exited && (await this.childBusy(child))) return { text: "", exited: false }
          return { text: "", exited }
        }
        stopLateSend(send)
        return { text: "", exited: false }
      }
      const exited = await this.finished(child, controller.signal)
      if (!exited) return { text: "", exited: false }
      if (controller.signal.aborted) {
        if (fromAbort) return { text: "", exited: true }
        const messages = await probeWithin(this.host.messages(child).catch(() => [] as any[]), [] as any[])
        return { text: textSince(messages, summaryMessageID), exited: true }
      }
      const messages = await bounded(this.host.messages(child).catch(() => []))
      if (messages === "deadline" || controller.signal.aborted) return { text: "", exited: true }
      return { text: textSince(messages, summaryMessageID), exited: true }
    } catch (error) {
      const refusal = summaryRefusal(error)
      return { text: "", exited: await stopped(), ...(refusal ? { refusal } : {}) }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onSignal)
    }
  }

  private async finishChild(
    root: string,
    specId: string,
    child: string,
    exited: boolean,
    limit: LimitKind | null,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const ledger = this.hub.openLedger(root)
    const messages = await this.host.messages(child).catch(() => [])
    const found = sessionResult(messages)

    if (limit && exited && found.outcome !== "succeeded") {
      const summary = signal?.aborted ? { text: "", exited: true } : await this.summarize(root, child, signal)
      if (!summary.exited) {
        const res = ledger.finishSpecialist(specId, {
          status: "unverified",
          exitVerified: false,
          error: "专家会话被中断后没有按时停下，退出未核实",
        })
        this.hub.notifyChanged(root)
        return this.formatResult(res, res.nodeId ? ledger.listSpecialists(res.nodeId).length : 0)
      }
      if (summary.text) {
        const res = ledger.finishSpecialist(specId, {
          status: "incomplete",
          exitVerified: true,
          error: limitCopy(limit, true),
          reportText: `${UNVERIFIED_MARK}\n${summary.text.trim()}`,
        })
        this.hub.notifyChanged(root)
        return this.formatResult(res, res.nodeId ? ledger.listSpecialists(res.nodeId).length : 0)
      }
      const res = ledger.finishSpecialist(specId, {
        status: "incomplete",
        exitVerified: true,
        error: summary.refusal ? `${limitCopy(limit, false)}\n${summary.refusal}` : limitCopy(limit, false),
      })
      this.hub.notifyChanged(root)
      return this.formatResult(res, res.nodeId ? ledger.listSpecialists(res.nodeId).length : 0)
    }

    if (exited && found.outcome === "succeeded" && found.text && textPrecedesTool(messages)) {
      const text = `【可能只是进度说明】\n${(textAfterKickoff(messages) || found.text).trim()}`
      const res = ledger.finishSpecialist(specId, {
        status: "incomplete",
        exitVerified: true,
        error: "专家最后的文字出现在后续工具调用之前，可能只是进度说明，未当作完整报告",
        reportText: text,
      })
      this.hub.notifyChanged(root)
      return this.formatResult(res, res.nodeId ? ledger.listSpecialists(res.nodeId).length : 0)
    }

    const v = verdict(exited, found.outcome, found.text, limit)
    const failedUnverified =
      exited && !limit && found.outcome === "failed" && found.text ? `${UNVERIFIED_MARK}\n${found.text.trim()}` : ""
    const reportText = exited && found.outcome === "succeeded" ? found.text : failedUnverified || null
    const res = ledger.finishSpecialist(specId, {
      status: v.status,
      exitVerified: exited,
      error: v.error,
      reportText,
    })
    this.hub.notifyChanged(root)
    return this.formatResult(res, res.nodeId ? ledger.listSpecialists(res.nodeId).length : 0)
  }

  private formatResult(spec: any, nodeSpecCount = 0): Record<string, unknown> {
    const reportRef = spec.reportSha256 ? `spec/${spec.id}` : null
    return {
      task_id: spec.id,
      label: spec.label,
      mode: spec.mode,
      status: spec.status,
      exit_verified: spec.exitVerified,
      error: spec.error,
      preview: spec.reportPreview ?? "",
      ...(reportRef
        ? {
            report_ref: reportRef,
            read_hint: `Full archived report: research_query(ref='${reportRef}', offset=0, limit=8192)`,
          }
        : {}),
      ...(nodeSpecCount >= 3
        ? {
            delegation_hint: `本节点已委派 ${nodeSpecCount} 次专家。如核心数学/逻辑已完成核验、仅剩局部修订或格式整理，请直接收尾并调用 research_finish，避免继续多轮重审。`,
          }
        : {}),
    }
  }

  async interruptActive(root: string): Promise<void> {
    const ledger = this.hub.openLedger(root)
    const active = ledger.listActiveSpecialists()
    await Promise.all(
      active.map(async (s) => {
        if (!s.sessionId) return
        await this.host.interrupt(s.sessionId).catch(() => {})
        if (s.status === "unverified" && !(await this.childBusy(s.sessionId))) {
          ledger.markSpecialistExitVerified(s.id)
        }
      }),
    )
  }
}
