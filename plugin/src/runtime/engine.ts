/**
 * Autonomous research loop engine.
 * Driven by OpenCode session execution events, backed synchronously by ResearchLedger.
 * Handles project lifecycle, node dispatch/queuing, continuation, idle/error guards,
 * native background shell waiting, and wall-clock budget enforcement.
 */
import { randomUUID } from "node:crypto"
import { appendObservation, checkBudgetExhausted, formatBudgetText } from "../core/budget"
import type { ConcludeInput, ResearchLedger } from "../core/ledger"
import { findLegacyProjectRoot, hasCoexistingLegacyLedger, legacyLedgerError } from "../core/registry"
import {
  ResearchError,
  type BudgetLimits,
  type CommandResult,
  type ModelRef,
  type PermissionRule,
  type SessionRow,
  type TaskRow,
} from "../core/types"
import { sessionTitle } from "./guards"
import type { StoreHub } from "./store-hub"

const IDLE_LIMIT = 3
const ERROR_LIMIT = 4
const RETRY_BACKOFF_MS: readonly number[] = [5_000, 15_000, 45_000]

export interface SessionHost {
  create(
    title: string,
    directory: string,
    model?: ModelRef,
    permissions?: PermissionRule[],
    sessionID?: string,
  ): Promise<string>
  switchModel(sessionID: string, model: ModelRef): Promise<void>
  synthetic(sessionID: string, text: string, label: string, resume: boolean, messageID?: string): Promise<void>
  interrupt(sessionID: string): Promise<boolean>
  wait(sessionID: string): Promise<void>
  messages(sessionID: string): Promise<any[]>
  busy?(sessionID: string): Promise<boolean>
}

export class ResearchEngine {
  private readonly wroteInTurn = new Set<string>()
  private readonly expectedInterrupts = new Set<string>()
  private readonly finishingMarks = new Map<string, { execId: string; kind: "wait" | "finish"; step?: string }>()
  private readonly deadlineTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly retryTimers = new Map<string, { root: string; generation: number; timer: ReturnType<typeof setTimeout> }>()
  private readonly completedShellIds = new Set<string>()

  constructor(
    private readonly hub: StoreHub,
    private readonly host: SessionHost,
    private readonly concurrency = 1,
    private readonly onStopSpecialists?: (root: string) => Promise<void>,
    private readonly onSessionAssociated?: (sessionId: string, root: string) => Promise<void>,
    private readonly retryDelaysMs: readonly number[] = RETRY_BACKOFF_MS,
  ) {}

  modelFor(root: string): ModelRef | undefined {
    try {
      return this.hub.openLedger(root).getProject()?.model ?? undefined
    } catch {
      return undefined
    }
  }

  markLedgerWrite(sessionId: string): void {
    this.wroteInTurn.add(sessionId)
  }

  markFinishing(sessionId: string, execId: string | undefined, kind: "wait" | "finish", step?: string): void {
    if (!execId) return
    this.finishingMarks.set(sessionId, { execId, kind, step })
  }

  getFinishing(sessionId: string, execId: string | undefined) {
    const mark = this.finishingMarks.get(sessionId)
    if (!mark) return undefined
    if (execId !== undefined && mark.execId !== execId) return undefined
    return mark
  }

  clearFinishing(sessionId: string, execId?: string): void {
    const mark = this.finishingMarks.get(sessionId)
    if (!mark) return
    if (execId === undefined || mark.execId === execId) this.finishingMarks.delete(sessionId)
  }

  executionOf(sessionId: string): string | undefined {
    const root = this.hub.rootOf(sessionId)
    if (!root) return undefined
    return this.hub.openLedger(root).getSession(sessionId)?.activeExec ?? undefined
  }

  // ---------- Slash Commands ----------

  async init(sessionId: string, directory: string, goal: string, model?: ModelRef): Promise<CommandResult> {
    if (!this.hub.inScope(directory)) {
      throw new ResearchError("out_of_scope", `请在研究根目录（${this.hub.scope}）建项`)
    }
    const legacyRoot = findLegacyProjectRoot(directory)
    if (legacyRoot) throw legacyLedgerError(legacyRoot)
    const ledger = this.hub.openLedger(directory, true)
    const project = ledger.initProject(goal, sessionId, directory, model ?? null)
    this.hub.register(sessionId, directory, "main")
    await this.onSessionAssociated?.(sessionId, ledger.root)
    this.hub.notifyChanged(directory)
    return {
      sessionID: sessionId,
      message: `已建立研究项目（暂未启动）：${project.goal}\n可先用 /research budget 配置预算，再执行 /research auto 开始。`,
    }
  }

  async auto(sessionId: string | null, directory: string, goal: string, model?: ModelRef): Promise<CommandResult> {
    const existing = this.hub.findLedger(directory)
    if (!existing) {
      const legacyRoot = findLegacyProjectRoot(directory)
      if (legacyRoot) throw legacyLedgerError(legacyRoot)
      if (!goal.trim()) throw new ResearchError("goal_required", "当前目录还没有研究项目。用法：/research auto <研究目标>")
      if (!sessionId) throw new ResearchError("session_required", "请先创建一个会话再启动研究")
      await this.init(sessionId, directory, goal, model)
      return this.auto(sessionId, directory, "", model)
    }
    if (!this.hub.inScope(existing.root)) {
      throw new ResearchError("out_of_scope", `请在项目根目录 ${existing.root} 控制研究`)
    }
    const main = existing.getMainSession()
    const targetSession = main?.sessionId ?? sessionId
    if (!targetSession) throw new ResearchError("session_required", "未找到项目主会话")
    if (!main) {
      existing.registerSession(targetSession, "main", null, null, existing.root)
      this.hub.register(targetSession, existing.root, "main")
    }
    await this.onSessionAssociated?.(targetSession, existing.root)

    const { project, mode, resumedSessions, mainNeedsTurn } = existing.startOrResume(targetSession, {
      guidance: goal.trim() || null,
      model: model ?? null,
    })
    const expectedGen = project.generation
    const stillActive = () => {
      const cur = existing.getProject()
      return Boolean(cur && cur.state === "running" && cur.generation === expectedGen)
    }
    this.clearRetriesForRoot(existing.root)
    this.hub.notifyChanged(existing.root)
    this.refreshDeadline(existing.root)

    if (model) await this.host.switchModel(targetSession, model).catch(() => {})
    if (!stillActive()) {
      return { sessionID: targetSession, message: "研究状态已变更，本次启动已取消。" }
    }

    // Launch any queued node tasks first.
    const launchedCount = await this.pumpQueue(existing.root)
    if (!stillActive()) {
      return { sessionID: targetSession, message: "研究状态已变更，本次启动已取消。" }
    }

    // Kick off main coordinator only if its wait condition is satisfied or it actually transitioned to active.
    let succeededSends = 0
    const sendErrors: { reason: "budget" | "send_failed" | "stale"; error: string }[] = []
    const mainSess = existing.getSession(targetSession)!
    const runningTasks = existing.listTasks({ status: ["running", "queued"] })
    const waitSatisfied =
      mainSess.pauseReason === "wait" &&
      (mainSess.waiting.length > 0
        ? mainSess.waiting.some((tid) => {
            const t = existing.getTask(tid)
            return !t || !["running", "queued"].includes(t.status)
          })
        : runningTasks.length === 0)
    if (waitSatisfied) {
      existing.setSessionPause(targetSession, null, [])
      const sent = await this.sendTurn(
        existing.root,
        targetSession,
        "【Research 自动推进】等待的节点已结束，继续推进。",
        "恢复推进",
        expectedGen,
      )
      if (sent.ok) succeededSends++
      else if (sent.reason !== "stale") sendErrors.push(sent)
    } else if (mainSess.pauseReason !== "wait" && mainNeedsTurn) {
      const isInitialKickoff = mode === "started" || (existing.listNodes().length === 0 && existing.getBudget().usedTurns === 0)
      const prompt = isInitialKickoff
        ? `【Research 自动推进】开始第 ${project.generation} 代自主研究。\n目标：${project.goal}\n请规划研究节点并派发执行。`
        : mode === "reopened"
          ? `【Research 自动推进】开启第 ${project.generation} 代自主研究。${goal.trim() ? `\n补充指令：${goal.trim()}` : ""}`
          : `【Research 自动推进】已恢复推进。${goal.trim() ? `\n用户回复：${goal.trim()}` : ""}`
      const sent = await this.sendTurn(existing.root, targetSession, prompt, "自动推进", expectedGen)
      if (sent.ok) succeededSends++
      else if (sent.reason !== "stale") sendErrors.push(sent)
    }

    // Resume only node sessions that actually recovered from a paused state.
    for (const sid of resumedSessions) {
      if (!stillActive()) break
      if (sid === targetSession) continue
      const sess = existing.getSession(sid)
      if (sess?.role === "node" && sess.taskId && !sess.activeExec) {
        const task = existing.getTask(sess.taskId)
        if (task?.status === "running" && !task.shellId) {
          const sent = await this.sendTurn(
            existing.root,
            sid,
            "【Research 自动推进】已恢复节点执行，请继续当前工作并在完成后调用 research_finish。",
            "恢复节点",
            expectedGen,
          )
          if (sent.ok) succeededSends++
          else if (sent.reason !== "stale") sendErrors.push(sent)
        }
      }
    }

    if (sendErrors.length > 0 && succeededSends === 0 && launchedCount === 0) {
      const allBudget = sendErrors.every((e) => e.reason === "budget")
      // Only pause the project if this exact generation is still the active running run.
      if (!allBudget && stillActive()) {
        const hasLiveWork = existing.listTasks({ status: ["running"] }).some((t) => {
          const s = t.sessionId ? existing.getSession(t.sessionId) : null
          return Boolean(s?.activeExec || t.shellId)
        })
        if (!hasLiveWork) {
          existing.pauseProject("send_failed", targetSession)
          this.clearDeadline(existing.root)
          this.hub.notifyChanged(existing.root)
        }
      }
      if (allBudget) {
        throw new ResearchError("budget_exhausted", `自主调度预算已到限（${sendErrors[0]!.error}）；请先调整额度再恢复。`)
      }
      throw new ResearchError("turn_send_failed", `提交推进轮次失败（${sendErrors[0]!.error}）；可用 /research auto 重试。`)
    }

    if (!stillActive() && succeededSends === 0 && launchedCount === 0) {
      return { sessionID: targetSession, message: "研究状态已变更，本次启动已取消。" }
    }

    const label = mode === "started" ? "已启动自主研究" : mode === "reopened" ? `已开启第 ${project.generation} 代研究` : "已恢复自主研究"
    const warn = sendErrors.length ? `（部分会话提交失败，已标记可重试：${sendErrors[0]!.error}）` : ""
    const legacyNote = hasCoexistingLegacyLedger(existing.root)
      ? "\n提示：目录同时存在旧版 .research/state.sqlite3（已忽略，当前读写 v1/v2 ledger.sqlite3）。"
      : ""
    return { sessionID: targetSession, message: `${label}：${project.goal}${warn}${legacyNote}` }
  }

  async pause(sessionId: string | null, directory: string): Promise<CommandResult> {
    const ledger = sessionId ? this.hub.ledgerForSession(sessionId).ledger : this.hub.findLedger(directory)
    if (!ledger) {
      const legacyRoot = findLegacyProjectRoot(directory)
      if (legacyRoot) throw legacyLedgerError(legacyRoot)
      throw new ResearchError("project_not_found", "当前目录没有研究项目")
    }
    ledger.pauseProject("user_pause", sessionId)
    this.clearRetriesForRoot(ledger.root)
    this.clearDeadline(ledger.root)
    this.hub.notifyChanged(ledger.root)
    return { message: "已软暂停自主研究：当前进行中的轮次可自然收尾，不会启动新轮次或新节点。用 /research auto 恢复。" }
  }

  async stop(sessionId: string | null, directory: string): Promise<CommandResult> {
    const ledger = sessionId ? this.hub.ledgerForSession(sessionId).ledger : this.hub.findLedger(directory)
    if (!ledger) {
      const legacyRoot = findLegacyProjectRoot(directory)
      if (legacyRoot) throw legacyLedgerError(legacyRoot)
      throw new ResearchError("project_not_found", "当前目录没有研究项目")
    }
    const { cancelledTasks, activeSessions } = ledger.stopProject(sessionId)
    this.clearRetriesForRoot(ledger.root)
    this.clearDeadline(ledger.root)
    for (const sid of activeSessions) this.expectedInterrupts.add(sid)
    await Promise.all([
      ...activeSessions.map((sid) =>
        this.host
          .interrupt(sid)
          .catch(() => false)
          .then((ok) => {
            if (!ok) this.expectedInterrupts.delete(sid)
          }),
      ),
      this.onStopSpecialists?.(ledger.root).catch(() => {}),
    ])
    this.hub.notifyChanged(ledger.root)
    return {
      message: `已停止自主研究（取消排队任务 ${cancelledTasks.length} 个，请求中断会话 ${activeSessions.length} 个）。已有记录均保留。`,
    }
  }

  async budget(sessionId: string, args: Record<string, string | null>): Promise<CommandResult> {
    const { ledger, entry } = this.hub.ledgerForSession(sessionId)
    if (args.limit) {
      if (entry.role !== "main") throw new ResearchError("role_violation", "只能在项目主会话修改预算")
      const val = args.value === "off" ? null : Number(args.value)
      const map: Record<string, keyof BudgetLimits> = {
        turns: "maxTurns",
        nodes: "maxNodes",
        seconds: "maxSeconds",
        cost: "maxCost",
      }
      const key = map[args.limit]
      if (!key) throw new ResearchError("invalid_budget", `未知预算维度：${args.limit}`)
      ledger.setBudget(sessionId, { [key]: val }, String(args.reason ?? ""))
      this.refreshDeadline(ledger.root)
      this.hub.notifyChanged(ledger.root)
    }
    return { message: formatBudgetText(ledger.getBudget()) }
  }

  async retry(sessionId: string, targetId: string, reason: string): Promise<CommandResult> {
    const { ledger, entry } = this.hub.ledgerForSession(sessionId)
    if (entry.role !== "main") throw new ResearchError("role_violation", "只能在项目主会话重试节点")
    const { task, node } = ledger.retryNodeOrTask(sessionId, targetId, reason)
    this.hub.notifyChanged(ledger.root)
    if (ledger.getProject()?.state === "running") {
      await this.pumpQueue(ledger.root)
    }
    return { message: `已为节点 ${node.id} 创建新排队任务 ${task.id}。` }
  }

  // ---------- Tool Actions Delegated to Engine ----------

  async dispatch(sessionId: string, nodeId: string): Promise<Record<string, unknown>> {
    const { ledger } = this.hub.ledgerForSession(sessionId)
    const { task, node } = ledger.dispatchNode(sessionId, nodeId)
    this.hub.notifyChanged(ledger.root)
    if (ledger.getProject()?.state === "running") {
      await this.pumpQueue(ledger.root)
    }
    return { task_id: task.id, node_id: node.id, status: ledger.getTask(task.id)?.status ?? task.status, workspace: node.workspacePath }
  }

  async wait(
    sessionId: string,
    input: { taskIds?: string[]; askUser?: string; options?: string[] },
  ): Promise<Record<string, unknown>> {
    const { ledger } = this.hub.ledgerForSession(sessionId)
    if (input.askUser) {
      const running = ledger.listTasks({ status: ["running", "queued"] })
      if (running.length) {
        throw new ResearchError("nodes_running", "当前有正在运行或排队的节点，请先等待节点结果后再决定是否询问用户")
      }
      const res = ledger.askUser(sessionId, input.askUser, input.options ?? [])
      this.hub.notifyChanged(ledger.root)
      return { status: res.waitingForUser ? "awaiting_user" : "recorded", question: res.question }
    }
    const active = ledger.listTasks({ status: ["running", "queued"] })
    const wanted = input.taskIds?.length ? active.filter((t) => input.taskIds!.includes(t.id)) : active
    const waiting = wanted.map((t) => t.id)
    if (waiting.length) {
      ledger.setSessionPause(sessionId, "wait", waiting)
      this.hub.notifyChanged(ledger.root)
      return { waiting, message: "主协调已进入等待，节点结束后会自动唤醒。" }
    }
    return { waiting: [], message: "当前没有活动节点任务，可继续综合或结项。" }
  }

  async finishNode(
    sessionId: string,
    input: { state: "done" | "blocked" | "failed"; summary: string },
  ): Promise<Record<string, unknown>> {
    const { ledger } = this.hub.ledgerForSession(sessionId)
    const res = ledger.finishTask(sessionId, input)
    this.hub.notifyChanged(ledger.root)
    return { task_id: res.task.id, node_id: res.node.id, status: res.node.status, publications: res.publications }
  }

  async conclude(sessionId: string, input: ConcludeInput): Promise<Record<string, unknown>> {
    const { ledger } = this.hub.ledgerForSession(sessionId)
    const res = ledger.conclude(sessionId, input)
    this.clearRetriesForRoot(ledger.root)
    this.clearDeadline(ledger.root)
    this.hub.notifyChanged(ledger.root)
    return {
      conclusion: res.conclusion,
      ...(res.exported ? { exported: res.exported } : {}),
      ...(res.exportError ? { export_error: res.exportError } : {}),
    }
  }

  async handleUserPrompt(sessionId: string, text: string): Promise<void> {
    if (!this.hub.isAssociated(sessionId)) return
    const { ledger } = this.hub.ledgerForSession(sessionId)
    const { autoResumed } = ledger.recordUserGuidance(sessionId, text)
    if (autoResumed) {
      this.clearRetry(sessionId)
      this.hub.notifyChanged(ledger.root)
      await this.sendTurn(ledger.root, sessionId, "【Research 自动推进】收到你的回复，已记录并恢复自主推进。", "恢复推进").catch(() => {})
    }
  }

  // ---------- Event Handlers ----------

  onExecutionStarted(sessionId: string, execId: string): void {
    this.clearRetry(sessionId)
    const root = this.hub.rootOf(sessionId)
    if (!root) return
    const ledger = this.hub.openLedger(root)
    ledger.setSessionExec(sessionId, execId)
    this.wroteInTurn.delete(sessionId)
    this.expectedInterrupts.delete(sessionId)
    this.clearFinishing(sessionId)
  }

  async onExecutionEnded(sessionId: string, outcome: "succeeded" | "failed" | "interrupted"): Promise<void> {
    const root = this.hub.rootOf(sessionId)
    if (!root) return
    const ledger = this.hub.openLedger(root)
    const sess = ledger.getSession(sessionId)
    const project = ledger.getProject()
    if (!sess || !project) return

    ledger.setSessionExec(sessionId, null)
    if (sess.role === "specialist") return
    this.clearFinishing(sessionId)
    const wrote = this.wroteInTurn.delete(sessionId)
    const expectedStop = this.expectedInterrupts.delete(sessionId)

    // Node session finished via research_finish during this turn: notify coordinator & pump queue.
    if (sess.role === "node" && sess.taskId) {
      const task = ledger.getTask(sess.taskId)
      if (task && ["done", "blocked", "failed"].includes(task.status)) {
        await this.deliverNodeReport(root, task)
        await this.pumpQueue(root)
        return
      }
      // If node launched a background shell and the turn ended normally, wait for shell completion without counting idle.
      if (outcome === "succeeded" && task && task.status === "running" && task.shellId) return
    }

    if (project.state !== "running") return
    if (sess.pauseReason && sess.pauseReason !== "wait") return

    if (outcome === "interrupted") {
      if (expectedStop) return
      if (sess.role === "node" && sess.taskId) {
        ledger.pauseTask(sess.taskId, sessionId, "user_interrupt")
      } else {
        ledger.setSessionPause(sessionId, "user_interrupt")
      }
      this.hub.notifyChanged(root)
      await this.host
        .synthetic(sessionId, "【Research 自动推进】你中断了本轮，已暂停该会话。用 /research auto 恢复。", "已暂停", false)
        .catch(() => {})
      return
    }

    if (outcome === "failed") {
      if (sess.role === "main" && sess.pauseReason === "wait") {
        if (this.hasPendingWait(ledger, sess)) {
          appendObservation(root, { phase: "wait_post_turn_failed", session_id: sessionId, waiting: sess.waiting })
          return
        }
        ledger.setSessionPause(sessionId, null, [])
      }
      const streak = sess.errorStreak + 1
      ledger.updateTurnCounters(sessionId, { errorStreak: streak })
      if (streak < ERROR_LIMIT) {
        const delay = this.retryDelaysMs[Math.min(streak - 1, Math.max(0, this.retryDelaysMs.length - 1))] ?? 0
        this.scheduleRetry(root, sessionId, project.generation, streak, delay)
        return
      }
      if (sess.role === "node" && sess.taskId) {
        const failed = ledger.failTaskByFault(sess.taskId, `节点连续 ${streak} 轮出错已暂停`)
        this.hub.notifyChanged(root)
        if (failed) {
          await this.deliverNodeReport(root, failed)
          await this.pumpQueue(root)
        }
        return
      }
      ledger.setSessionPause(sessionId, "error_limit")
      this.hub.notifyChanged(root)
      await this.host
        .synthetic(sessionId, `【Research 自动推进】连续 ${streak} 轮出错，已暂停。排查后用 /research auto 恢复。`, "出错暂停", false)
        .catch(() => {})
      return
    }

    // outcome === "succeeded"
    if (sess.role === "main") {
      const fresh = ledger.getSession(sessionId)!
      if (fresh.pauseReason === "wait" || fresh.pauseReason === "awaiting_user") return
      const activeTasks = ledger.listTasks({ status: ["running", "queued"] })
      if (!wrote && activeTasks.length > 0) {
        ledger.setSessionPause(sessionId, "wait", activeTasks.map((t) => t.id))
        this.hub.notifyChanged(root)
        return
      }
    }

    const nextIdle = wrote ? 0 : sess.idleTurns + 1
    ledger.updateTurnCounters(sessionId, { idleTurns: nextIdle, errorStreak: 0 })
    if (nextIdle >= IDLE_LIMIT) {
      if (sess.role === "node" && sess.taskId) {
        ledger.pauseTask(sess.taskId, sessionId, "no_progress")
      } else {
        ledger.setSessionPause(sessionId, "no_progress")
      }
      this.hub.notifyChanged(root)
      await this.host
        .synthetic(
          sessionId,
          `【Research 自动推进】连续 ${nextIdle} 轮未写入研究记录，已暂停。用 /research auto 继续。`,
          "无进展暂停",
          false,
        )
        .catch(() => {})
      return
    }

    await this.sendTurn(root, sessionId, "【Research 自动推进】继续推进当前研究任务。", "自动续轮")
  }

  // ---------- Native Background Shell & Loop Interrupt ----------

  onShellBefore(sessionId: string, callId: string): void {
    const root = this.hub.rootOf(sessionId)
    if (!root) return
    const ledger = this.hub.openLedger(root)
    if (ledger.getSession(sessionId)?.role === "node") {
      ledger.setTaskShell(sessionId, callId, null)
    }
  }

  onShellAfter(sessionId: string, callId: string, running: boolean, shellId: string | null): void {
    const root = this.hub.rootOf(sessionId)
    if (!root) return
    const ledger = this.hub.openLedger(root)
    const sess = ledger.getSession(sessionId)
    if (sess?.role !== "node") return
    if (running && shellId) {
      const key = `${sessionId}:${shellId}`
      if (this.completedShellIds.delete(key)) {
        // Completion notice arrived before execute.after: do not write back stale shellId.
        ledger.clearTaskShell(sessionId, callId ? { callId } : undefined)
        if (!sess.activeExec && ledger.getProject()?.state === "running" && !sess.pauseReason) {
          void this.sendTurn(root, sessionId, "【Research 自动推进】后台命令已完成，请检查结果并继续推进。", "后台命令完成")
        }
        return
      }
      ledger.setTaskShell(sessionId, callId, shellId)
    } else if (callId) {
      ledger.clearTaskShell(sessionId, { callId })
    }
  }

  async onShellNotice(sessionId: string, shellId: string | undefined): Promise<void> {
    const root = this.hub.rootOf(sessionId)
    if (!root) return
    const ledger = this.hub.openLedger(root)
    const cleared = ledger.clearTaskShell(sessionId, shellId !== undefined ? { shellId } : undefined)
    if (!cleared) {
      if (shellId) {
        this.completedShellIds.add(`${sessionId}:${shellId}`)
        if (this.completedShellIds.size > 256) this.completedShellIds.delete(this.completedShellIds.values().next().value!)
      }
      return
    }
    const project = ledger.getProject()
    const sess = ledger.getSession(sessionId)
    if (project?.state === "running" && sess && !sess.pauseReason) {
      this.clearRetry(sessionId)
      await this.sendTurn(root, sessionId, "【Research 自动推进】后台命令已完成，请检查结果并继续推进。", "后台命令完成")
    }
  }

  async interruptCoordinatorLoop(sessionId: string, stillBlocked: () => boolean): Promise<void> {
    if (!stillBlocked()) return
    this.expectedInterrupts.add(sessionId)
    const ok = await this.host.interrupt(sessionId).catch(() => false)
    if (!ok) {
      this.expectedInterrupts.delete(sessionId)
      return
    }
    const root = this.hub.rootOf(sessionId)
    if (!root) return
    const ledger = this.hub.openLedger(root)
    if (ledger.getProject()?.state === "running") {
      await this.sendTurn(
        root,
        sessionId,
        "【Research 自动推进】检测到主协调陷入连续只读循环已重置本轮。主协调没有写文件权限，请派发节点执行或直接总结。",
        "循环守卫恢复",
      ).catch(() => {})
    }
  }

  // ---------- Queue, Reports & Budget Enforcement ----------

  async pumpQueue(root: string): Promise<number> {
    const ledger = this.hub.openLedger(root)
    const claimed = ledger.claimQueuedTasks(this.concurrency)
    let launched = 0
    for (const task of claimed) {
      if (await this.launchTask(root, task)) launched++
    }
    return launched
  }

  private async launchTask(root: string, task: TaskRow): Promise<boolean> {
    const ledger = this.hub.openLedger(root)
    const node = ledger.getNode(task.nodeId)
    if (!node) return false
    // Fast read-only budget pre-check before creating a host session; reserve the turn only after host.create succeeds.
    const preExhausted = checkBudgetExhausted(ledger.getBudget())
    if (preExhausted) {
      ledger.revertUnstartedTask(task.id, `budget:${preExhausted}`)
      await this.handleBudgetExhausted(root, preExhausted)
      return false
    }
    let reservedGen: number | undefined
    try {
      const title = sessionTitle(`${node.id} · ${node.question}`)
      const childId = await this.host.create(title, root, this.modelFor(root))
      // Re-verify project, generation, and task remained running across the async host.create call.
      const curProj = ledger.getProject()
      if (!curProj || curProj.state !== "running" || curProj.generation !== task.generation || ledger.getTask(task.id)?.status !== "running") {
        // If soft-paused while host.create was in flight, return the unbound running task to the queue so its slot is not leaked.
        ledger.revertUnstartedTask(task.id, "launch_aborted")
        this.hub.notifyChanged(root)
        return false
      }
      const reservation = ledger.reserveTurn()
      if (!reservation.allowed) {
        ledger.revertUnstartedTask(task.id, `budget:${reservation.reason}`)
        await this.handleBudgetExhausted(root, reservation.reason ?? "budget")
        return false
      }
      reservedGen = reservation.generation
      ledger.bindTaskSession(task.id, childId, root)
      this.hub.register(childId, root, "node", node.id, task.id)
      this.hub.notifyChanged(root)
      const prompt = [
        `【Research 自动推进】开始执行节点 ${node.id}（任务 ${task.id}）。`,
        `研究问题：${node.question}`,
        node.parentId ? `父节点：${node.parentId}` : "",
        node.dependsOn.length ? `前置依赖节点：${node.dependsOn.join("、")}` : "",
        `工作目录：${node.workspacePath}`,
        "请在工作目录内开展实验（修订或整合上游产物时，先用 research_query(ref=..., copy_to=...) 字节级复制到本工作区再编辑），用 research_publish 发布成果、research_record 记录发现，完成后调用 research_finish。",
      ]
        .filter(Boolean)
        .join("\n")
      await this.host.synthetic(childId, prompt, `启动节点 ${node.id}`, true, `msg_launch_${randomUUID().replaceAll("-", "")}`)
      return true
    } catch (error) {
      if (reservedGen !== undefined) ledger.refundTurn(reservedGen)
      ledger.revertUnstartedTask(task.id, error instanceof Error ? error.message : String(error))
      appendObservation(root, { phase: "launch_failed", task_id: task.id, error: String(error) })
      return false
    }
  }

  private async deliverNodeReport(root: string, task: TaskRow): Promise<void> {
    const ledger = this.hub.openLedger(root)
    const main = ledger.getMainSession()
    if (!main) return
    const pubs = ledger.listPublications(task.nodeId).map((p) => `pub/${p.id}`)
    const report = [
      `【Research 节点回报】节点 ${task.nodeId}（任务 ${task.id}）已结束，状态：${task.status}。`,
      `摘要：${task.summary ?? "无"}`,
      pubs.length ? `已发布材料：${pubs.join("、")}` : "已发布材料：无",
    ].join("\n")

    const project = ledger.getProject()
    const waitingOtherActive =
      main.pauseReason === "wait" &&
      main.waiting.length > 0 &&
      !main.waiting.includes(task.id) &&
      main.waiting.some((tid) => {
        const t = ledger.getTask(tid)
        return Boolean(t && ["running", "queued"].includes(t.status))
      })
    const shouldWake = project?.state === "running" && !waitingOtherActive && (main.pauseReason === "wait" || !main.pauseReason)
    if (shouldWake) {
      this.clearRetry(main.sessionId)
      ledger.setSessionPause(main.sessionId, null, [])
      this.hub.notifyChanged(root)
      await this.sendTurn(root, main.sessionId, report, `节点 ${task.nodeId} 回报`)
    } else {
      await this.host.synthetic(main.sessionId, report, `节点 ${task.nodeId} 回报`, false).catch(() => {})
    }
  }

  private async sendTurn(
    root: string,
    sessionId: string,
    text: string,
    label: string,
    expectedGeneration?: number,
  ): Promise<{ ok: true } | { ok: false; reason: "budget" | "send_failed" | "stale"; error: string }> {
    const ledger = this.hub.openLedger(root)
    const curProj = ledger.getProject()
    if (!curProj || curProj.state !== "running" || (expectedGeneration !== undefined && curProj.generation !== expectedGeneration)) {
      return { ok: false, reason: "stale", error: "project_not_running" }
    }
    const reservation = ledger.reserveTurn()
    if (!reservation.allowed) {
      const reason = reservation.reason ?? "budget"
      await this.handleBudgetExhausted(root, reason)
      return { ok: false, reason: "budget", error: reason }
    }
    try {
      await this.host.synthetic(sessionId, text, label, true, `msg_turn_${randomUUID().replaceAll("-", "")}`)
      return { ok: true }
    } catch (error) {
      const err = error instanceof Error ? error.message : String(error)
      // Scope refund and failure pause strictly to the generation that made this reservation.
      ledger.refundTurn(reservation.generation)
      const after = ledger.getProject()
      if (after && after.generation === reservation.generation && after.state === "running") {
        ledger.setSessionPause(sessionId, "send_failed")
        this.hub.notifyChanged(root)
      }
      appendObservation(root, { phase: "turn_send_failed", session_id: sessionId, error: err })
      return { ok: false, reason: "send_failed", error: err }
    }
  }

  private async handleBudgetExhausted(root: string, reason: string): Promise<void> {
    const ledger = this.hub.openLedger(root)
    if (ledger.getProject()?.state !== "running") return
    ledger.pauseProject("budget_exhausted")
    this.clearRetriesForRoot(root)
    this.clearDeadline(root)
    this.hub.notifyChanged(root)
    const main = ledger.getMainSession()
    if (main) {
      await this.host
        .synthetic(
          main.sessionId,
          `【Research】自主调度预算已到限（${reason}），已暂停。请先用 /research budget 调整额度，再用 /research auto 恢复。`,
          "预算已到限",
          false,
        )
        .catch(() => {})
    }
  }

  refreshDeadline(root: string): void {
    this.clearDeadline(root)
    let ledger
    try {
      ledger = this.hub.openLedger(root)
    } catch {
      return
    }
    const project = ledger.getProject()
    const budget = ledger.getBudget()
    if (!project || project.state !== "running" || !budget.deadlineAt) return
    const delay = Math.max(0, Date.parse(budget.deadlineAt) - Date.now())
    const timer = setTimeout(() => {
      this.deadlineTimers.delete(root)
      if (delay > 2_147_483_647) {
        this.refreshDeadline(root)
        return
      }
      void this.handleBudgetExhausted(root, "seconds")
    }, Math.min(delay, 2_147_483_647))
    timer.unref?.()
    this.deadlineTimers.set(root, timer)
  }

  clearDeadline(root: string): void {
    const timer = this.deadlineTimers.get(root)
    if (timer) {
      clearTimeout(timer)
      this.deadlineTimers.delete(root)
    }
  }

  recoverColdStart(): void {
    for (const root of this.hub.registry.roots()) {
      if (!this.hub.inScope(root)) continue
      try {
        const ledger = this.hub.openLedger(root, false)
        const res = ledger.recoverColdRestart()
        if (res.pausedProject || res.pausedTasks.length || res.unverifiedSpecialists.length) {
          this.hub.notifyChanged(root)
        }
      } catch {}
    }
  }

  recordUsage(sessionId: string, tokens: number, cost: number): void {
    const root = this.hub.rootOf(sessionId)
    if (!root) return
    const ledger = this.hub.openLedger(root)
    const updated = ledger.recordUsage(tokens, cost)
    const exhausted = checkBudgetExhausted(updated)
    if (exhausted === "cost") {
      void this.handleBudgetExhausted(root, "cost")
    }
  }

  private hasPendingWait(ledger: ResearchLedger, sess: SessionRow): boolean {
    if (sess.role !== "main" || sess.pauseReason !== "wait") return false
    if (sess.waiting.length > 0) {
      return sess.waiting.every((tid) => {
        const t = ledger.getTask(tid)
        return Boolean(t && ["running", "queued"].includes(t.status))
      })
    }
    return ledger.listTasks({ status: ["running", "queued"] }).length > 0
  }

  private scheduleRetry(root: string, sessionId: string, expectedGen: number, streak: number, delayMs: number): void {
    this.clearRetry(sessionId)
    const maxRetries = ERROR_LIMIT - 1
    const fire = async () => {
      this.retryTimers.delete(sessionId)
      let ledger: ResearchLedger
      try {
        ledger = this.hub.openLedger(root)
      } catch {
        return
      }
      const project = ledger.getProject()
      const sess = ledger.getSession(sessionId)
      if (!project || project.state !== "running" || project.generation !== expectedGen) return
      if (!sess || sess.activeExec || sess.pauseReason) return
      if (sess.role === "node" && sess.taskId && ledger.getTask(sess.taskId)?.status !== "running") return
      const waitNote = delayMs >= 1000 ? `等待 ${Math.round(delayMs / 1000)} 秒后` : ""
      await this.sendTurn(
        root,
        sessionId,
        `【Research 自动推进】上一轮执行出错，已${waitNote}自动重试（第 ${streak}/${maxRetries} 次）。`,
        "错误重试",
        expectedGen,
      )
    }
    const timer = setTimeout(() => {
      void fire().catch(() => {})
    }, Math.max(0, delayMs))
    timer.unref?.()
    this.retryTimers.set(sessionId, { root, generation: expectedGen, timer })
  }

  private clearRetry(sessionId: string): void {
    const entry = this.retryTimers.get(sessionId)
    if (entry) {
      clearTimeout(entry.timer)
      this.retryTimers.delete(sessionId)
    }
  }

  private clearRetriesForRoot(root: string): void {
    for (const [sid, entry] of this.retryTimers) {
      if (entry.root === root) {
        clearTimeout(entry.timer)
        this.retryTimers.delete(sid)
      }
    }
  }

  dispose(): void {
    for (const timer of this.deadlineTimers.values()) clearTimeout(timer)
    this.deadlineTimers.clear()
    for (const entry of this.retryTimers.values()) clearTimeout(entry.timer)
    this.retryTimers.clear()
  }
}
