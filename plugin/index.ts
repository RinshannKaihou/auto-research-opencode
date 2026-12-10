/**
 * Server half of Auto Research v1 (unified TypeScript/Bun + bun:sqlite plugin).
 * Thin wiring layer: connects OpenCode hooks, 10 research tools, execution events,
 * and the TUI RPC surface to `src/core/` and `src/runtime/`.
 */
import { Plugin } from "@opencode/plugin"
import { buildBoardNodes, buildBoardOutputs, buildBoardOverview, buildSessionStatus, queryLedger } from "./src/core/query"
import { findLegacyProjectRoot, legacyLedgerError } from "./src/core/registry"
import { ResearchError, type ModelRef } from "./src/core/types"
import { ResearchRpc } from "./rpc"
import { USAGE, errorText } from "./src/runtime/commands"
import { ResearchEngine, type SessionHost } from "./src/runtime/engine"
import { CoordinatorLoopGuard, sessionTitle } from "./src/runtime/guards"
import { handleAfterTool, handleBeforeTool, injectResearchContext, runResearchTool, type HookDeps } from "./src/runtime/hooks"
import {
  SPECIALIST_STALL_MS,
  SPECIALIST_TIMEOUT_MS,
  STOP_GRACE_MS,
  SUMMARY_GRACE_MS,
  Specialists,
  specialistGraceForTest,
  specialistProgressEvent,
} from "./src/runtime/specialists"
import { StoreHub } from "./src/runtime/store-hub"
import { TOOLS, parameters } from "./src/runtime/tools"

const BOOT_KEY = Symbol.for("auto-research.v1.booted")

async function within<T>(promise: Promise<T>, ms: number): Promise<T | void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function reported<T>(work: () => Promise<T> | T): Promise<T | { error: string }> {
  try {
    return await work()
  } catch (error) {
    return { error: errorText(error) }
  }
}

function modelArg(value: any): ModelRef | undefined {
  if (!value || typeof value.id !== "string" || typeof value.providerID !== "string") return undefined
  return {
    id: value.id,
    providerID: value.providerID,
    ...(typeof value.variant === "string" ? { variant: value.variant } : {}),
  }
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value ?? fallback))
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export default Plugin.define({
  id: "auto-research",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as {
      registryPath?: string
      concurrency?: number
      specialistFanout?: number
      specialistTimeoutMs?: number
      specialistStallMs?: number
    }

    let listening = true
    let emitChanged: (root: string) => void = () => {}
    const hub = new StoreHub(ctx.location.directory, options.registryPath, (root) => emitChanged(root))
    const loopGuard = new CoordinatorLoopGuard()
    const seenUsageKeys = new Set<string>()
    const observedSessionTotals = new Map<string, { tokens: number; cost: number }>()
    const eventChains = new Map<string, Promise<void>>()

    const parseTokenCount = (raw: any): number => {
      if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw
      if (!raw || typeof raw !== "object") return 0
      const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0)
      if (raw.totalTokens !== undefined) return num(raw.totalTokens)
      const cache = raw.cache && typeof raw.cache === "object" ? raw.cache : {}
      return num(raw.input) + num(raw.output) + num(raw.reasoning) + num(cache.read) + num(cache.write) + num(raw.inputTokens) + num(raw.outputTokens)
    }

    const parseCost = (raw: unknown): number =>
      typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0

    const readHostSessionUsage = async (sessionID: string): Promise<{ tokens: number; cost: number }> => {
      const observed = observedSessionTotals.get(sessionID) ?? { tokens: 0, cost: 0 }
      try {
        const info: any = await ctx.session.get({ sessionID })
        const tokens = parseTokenCount(info?.tokens ?? info?.usage)
        const cost = parseCost(info?.cost ?? info?.usage?.cost)
        return { tokens: Math.max(observed.tokens, tokens), cost: Math.max(observed.cost, cost) }
      } catch {
        return observed
      }
    }

    const ensureUsageWatermark = async (
      sessionID: string,
      root: string,
    ): Promise<{ tokens: number; cost: number; stepTokens: number; stepCost: number }> => {
      const ledger = hub.openLedger(root)
      const existing = ledger.getUsageWatermark(sessionID)
      if (existing) return existing
      const baseline = await readHostSessionUsage(sessionID)
      ledger.setUsageWatermark(sessionID, baseline.tokens, baseline.cost, baseline.tokens, baseline.cost)
      return { tokens: baseline.tokens, cost: baseline.cost, stepTokens: baseline.tokens, stepCost: baseline.cost }
    }

    let specialists!: Specialists

    const host: SessionHost = {
      create: async (title, _dir, model, permissions, sessionID) => {
        const res = await ctx.session.create({
          title: sessionTitle(title),
          ...(sessionID ? { id: sessionID } : {}),
          location: { directory: ctx.location.directory },
          ...(model ? { model } : {}),
          ...(permissions ? { permissions } : {}),
        })
        return res.id
      },
      switchModel: async (sessionID, model) => {
        await ctx.session.switchModel({ sessionID, model })
      },
      synthetic: async (sessionID, text, label, resume, messageID) => {
        await ctx.session.synthetic({
          sessionID,
          text,
          description: label,
          resume,
          ...(messageID ? { id: messageID } : {}),
        })
      },
      interrupt: async (sessionID) => {
        const res = (await ctx.session.interrupt({ sessionID })) as { interrupted?: boolean } | void
        return res?.interrupted !== false
      },
      wait: async (sessionID) => {
        await ctx.session.wait({ sessionID })
      },
      messages: async (sessionID) => {
        return (await ctx.session.context({ sessionID })) as any[]
      },
      busy: async (sessionID) => {
        const probe = (ctx.session as { busy?: (input: { sessionID: string }) => boolean | Promise<boolean> }).busy
        if (typeof probe !== "function") return specialists.appearsBusy(sessionID)
        try {
          const res = await within(Promise.resolve(probe({ sessionID })), 2_000)
          return res === undefined ? specialists.appearsBusy(sessionID) : Boolean(res)
        } catch {
          return specialists.appearsBusy(sessionID)
        }
      },
    }

    const engine = new ResearchEngine(
      hub,
      host,
      positiveInt(options.concurrency, 2),
      (root) => specialists.interruptActive(root),
      async (sessionID, root) => {
        await ensureUsageWatermark(sessionID, root)
      },
    )

    specialists = new Specialists(
      hub,
      host,
      (root) => engine.modelFor(root),
      positiveInt(options.specialistFanout, 3),
      positiveInt(options.specialistTimeoutMs, SPECIALIST_TIMEOUT_MS),
      positiveInt(options.specialistStallMs, SPECIALIST_STALL_MS),
      specialistGraceForTest.stopMs ?? STOP_GRACE_MS,
      specialistGraceForTest.summaryMs ?? SUMMARY_GRACE_MS,
    )

    const deps: HookDeps = {
      hub,
      engine,
      specialists,
      loopGuard,
      getSessionDirectory: async (sessionID) => (await ctx.session.get({ sessionID })).location.directory,
      listHostTools: async () => (await ctx.tool.list()).map((t) => t.name),
    }

    // Cold restart pauses previously running tasks once per host process boot (skipped on hot reload).
    const booted = ((globalThis as any)[BOOT_KEY] ??= new Set<string>()) as Set<string>
    if (!booted.has(hub.scope)) {
      booted.add(hub.scope)
      engine.recoverColdStart()
    }

    const observeSpecialist = (event: any) => {
      const sessionID = event?.data?.sessionID
      if (typeof sessionID !== "string" || !sessionID) return
      if (specialistProgressEvent(event.type)) specialists.noteProgress(sessionID)
      const type = event.type
      let verifiedIdle = false
      if (type === "session.deleted") {
        specialists.noteBusy(sessionID, "deleted")
        verifiedIdle = true
      } else if (type === "session.status") {
        const statusType = event.data?.status?.type
        specialists.noteBusy(sessionID, statusType)
        if (statusType === "retry") specialists.noteProgress(sessionID)
        if (statusType === "idle") verifiedIdle = true
      } else if (
        type === "session.idle" ||
        type === "session.execution.succeeded" ||
        type === "session.execution.failed" ||
        type === "session.execution.interrupted"
      ) {
        specialists.noteBusy(sessionID, "idle")
        verifiedIdle = true
      } else if (type === "session.execution.started") {
        specialists.noteBusy(sessionID, "busy")
      }
      if (verifiedIdle && hub.roleOf(sessionID) === "specialist") {
        try {
          const root = hub.rootOf(sessionID)
          if (root && hub.openLedger(root).markSpecialistExitVerifiedBySession(sessionID)) {
            hub.notifyChanged(root)
          }
        } catch (error) {
          // Isolate stale/missing project ledgers so one bad registry entry never kills the event loop.
          const expected = error instanceof ResearchError && ["project_not_found", "not_associated"].includes(error.code)
          if (!expected) {
            process.stderr.write(`auto-research observeSpecialist warning: ${error instanceof Error ? error.message : String(error)}\n`)
          }
        }
      }
    }

    const handleEvent = async (event: any) => {
      if (!listening) return
      const sessionID = event?.data?.sessionID
      if (typeof sessionID !== "string" || !sessionID) return
      const type = String(event.type ?? "")
      if (type === "session.usage.updated") {
        const data = event.data ?? {}
        const aggTokens = parseTokenCount(data.tokens ?? data.usage)
        const aggCost = parseCost(data.cost ?? data.usage?.cost)
        const prev = observedSessionTotals.get(sessionID)
        observedSessionTotals.set(sessionID, {
          tokens: Math.max(prev?.tokens ?? 0, aggTokens),
          cost: Math.max(prev?.cost ?? 0, aggCost),
        })
        if (observedSessionTotals.size > 512) {
          observedSessionTotals.delete(observedSessionTotals.keys().next().value!)
        }
      }
      const root = hub.rootOf(sessionID)
      if (!root) return
      if (type === "session.execution.started") {
        engine.onExecutionStarted(sessionID, String(event.id ?? Date.now()))
      } else if (
        type === "session.execution.succeeded" ||
        type === "session.execution.failed" ||
        type === "session.execution.interrupted"
      ) {
        const outcome = type.slice("session.execution.".length) as "succeeded" | "failed" | "interrupted"
        await engine.onExecutionEnded(sessionID, outcome)
        loopGuard.clear(sessionID)
      } else if (type === "session.inbox.enqueued") {
        const meta = event.data?.item?.payload?.metadata
        if (meta?.source === "shell") {
          await engine.onShellNotice(sessionID, typeof meta.shellID === "string" ? meta.shellID : undefined)
        }
      } else if (type === "session.tool.failed") {
        const callId = typeof event.data?.id === "string" ? event.data.id : ""
        if (callId) engine.onShellAfter(sessionID, callId, false, null)
      } else if (type === "session.step.ended" || type === "session.step.failed" || type === "session.usage.recorded") {
        const data = event.data ?? {}
        const dedupId = event.id ?? data.assistantMessageID ?? data.stepID
        const key = dedupId !== undefined && dedupId !== null && String(dedupId) ? `${type}:${sessionID}:${String(dedupId)}` : null
        if (!key || !seenUsageKeys.has(key)) {
          if (key) {
            seenUsageKeys.add(key)
            if (seenUsageKeys.size > 4096) seenUsageKeys.clear()
          }
          const tokens = parseTokenCount(data.tokens ?? data.usage)
          const cost = parseCost(data.cost ?? data.usage?.cost)
          if (tokens > 0 || cost > 0) {
            const wm = await ensureUsageWatermark(sessionID, root)
            const nextStepTokens = wm.stepTokens + tokens
            const nextStepCost = wm.stepCost + cost
            const deltaTokens = Math.max(0, nextStepTokens - wm.tokens)
            const deltaCost = Math.max(0, nextStepCost - wm.cost)
            hub.openLedger(root).setUsageWatermark(
              sessionID,
              wm.tokens + deltaTokens,
              wm.cost + deltaCost,
              nextStepTokens,
              nextStepCost,
            )
            if (deltaTokens > 0 || deltaCost > 0) engine.recordUsage(sessionID, deltaTokens, deltaCost)
          }
        }
      } else if (type === "session.usage.updated") {
        // Cumulative session total: subtract persisted billed watermark so pre-research chat cost, reloads, and step events never double-count.
        const data = event.data ?? {}
        const aggTokens = parseTokenCount(data.tokens ?? data.usage)
        const aggCost = parseCost(data.cost ?? data.usage?.cost)
        const wm = await ensureUsageWatermark(sessionID, root)
        const deltaTokens = Math.max(0, aggTokens - wm.tokens)
        const deltaCost = Math.max(0, aggCost - wm.cost)
        if (deltaTokens > 0 || deltaCost > 0) {
          hub.openLedger(root).setUsageWatermark(
            sessionID,
            wm.tokens + deltaTokens,
            wm.cost + deltaCost,
            wm.stepTokens,
            wm.stepCost,
          )
          engine.recordUsage(sessionID, deltaTokens, deltaCost)
        }
      }
    }

    const subAbort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: subAbort.signal })) {
          if (!listening || subAbort.signal.aborted) break
          observeSpecialist(event)
          const sid = (event?.data as { sessionID?: unknown } | undefined)?.sessionID
          if (typeof sid !== "string" || !sid) continue
          const prev = eventChains.get(sid) ?? Promise.resolve()
          const next = prev
            .then(() => handleEvent(event))
            .catch(() => {})
            .finally(() => {
              if (eventChains.get(sid) === next) eventChains.delete(sid)
            })
          eventChains.set(sid, next)
        }
      } catch {
        // Subscription closed on shutdown.
      }
    })()

    const disposers: (() => Promise<void> | void)[] = []

    const toolTx = await ctx.tool.transform((editor) => {
      for (const def of TOOLS) {
        editor.add({
          name: def.name,
          description: def.description,
          input: parameters(def.parameters),
          options: { codemode: false },
          async execute(input, call) {
            const value = await runResearchTool(deps, def.name, call.sessionID, input, call)
            return { content: JSON.stringify(value, null, 2) }
          },
        })
      }
    })
    disposers.push(() => toolTx.dispose())

    const hBefore = await ctx.tool.hook("execute.before", (req) => handleBeforeTool(deps, req))
    const hAfter = await ctx.tool.hook("execute.after", (req) => handleAfterTool(deps, req))
    const hCtx = await ctx.session.hook("context", (req) => injectResearchContext(deps, req))
    const hPrompt = await ctx.session.hook("prompt", async (input: any) => {
      const text = String(input?.prompt?.text ?? "").trim()
      if (!text.startsWith("/") && input?.sessionID) {
        await engine.handleUserPrompt(String(input.sessionID), text)
      }
    })
    disposers.push(() => hBefore.dispose(), () => hAfter.dispose(), () => hCtx.dispose(), () => hPrompt.dispose())

    const rpcHandle = await ctx.rpc.register(ResearchRpc, {
      command: (input: any) =>
        reported(async () => {
          const action = String(input.action ?? "help")
          const sid = input.sessionID ? String(input.sessionID) : null
          const dir = sid ? await deps.getSessionDirectory(sid) : String(input.directory ?? ctx.location.directory)
          const args = (input.args ?? {}) as Record<string, any>
          switch (action) {
            case "help":
              return { message: USAGE }
            case "init":
              if (!sid) throw new Error("请先进入一个会话再执行建项。")
              return engine.init(sid, dir, String(args.goal ?? ""), modelArg(args.model))
            case "auto":
              return engine.auto(sid, dir, String(args.goal ?? ""), modelArg(args.model))
            case "pause":
              return engine.pause(sid, dir)
            case "stop":
              return engine.stop(sid, dir)
            case "budget":
              if (!sid) throw new Error("请先进入一个研究会话再查看或修改预算。")
              return engine.budget(sid, args)
            case "retry":
              if (!sid) throw new Error("请先进入一个研究会话再重试节点。")
              return engine.retry(sid, String(args.target_id ?? ""), String(args.reason ?? ""))
            default:
              throw new Error(`未知子命令：${action}\n\n${USAGE}`)
          }
        }),
      session: (input: any) =>
        reported(() => {
          const sid = String(input.sessionID)
          const root = hub.rootOf(sid)
          if (!root) return { associated: false }
          return buildSessionStatus(hub.openLedger(root), sid)
        }),
      board: (input: any) =>
        reported(() => {
          const dir = String(input.directory ?? ctx.location.directory)
          const sid = input.sessionID ? String(input.sessionID) : null
          const root = (sid ? hub.rootOf(sid) : null) ?? hub.findLedger(dir)?.root ?? null
          if (!root) {
            const legacyRoot = findLegacyProjectRoot(dir)
            if (legacyRoot) throw legacyLedgerError(legacyRoot)
            return input.view === "overview"
              ? { project: null, conclusion: null, deliverable: null, challenged: [], openGaps: [], counts: { nodes: 0, running: 0, queued: 0, done: 0, specialists: 0, publications: 0, knowledge: 0 }, budget: null, budgetSnapshot: null }
              : input.view === "nodes"
                ? { nodes: [], mainSessionId: null }
                : { publications: [], knowledge: [] }
          }
          const ledger = hub.openLedger(root)
          if (input.view === "overview" || input.view === "summary") return buildBoardOverview(ledger)
          if (input.view === "nodes") return buildBoardNodes(ledger)
          if (input.view === "outputs") return buildBoardOutputs(ledger)
          if (input.view === "read") {
            const f = (input.fields ?? {}) as Record<string, any>
            return queryLedger(ledger, { ref: String(f.ref ?? ""), offset: Number(f.offset ?? 0), limit: Number(f.limit ?? 32_768) })
          }
          throw new Error(`未知看板视图：${String(input.view)}`)
        }),
    })
    emitChanged = (root) => {
      void rpcHandle.events.emit("changed", { root }).catch(() => {})
    }
    disposers.push(() => rpcHandle.dispose?.())

    return async () => {
      listening = false
      subAbort.abort()
      engine.dispose()
      for (const dispose of disposers) await Promise.resolve(dispose()).catch(() => {})
      hub.closeAll()
    }
  },
})
