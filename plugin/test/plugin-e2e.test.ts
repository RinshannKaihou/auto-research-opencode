/**
 * End-to-end tests exercising the real `plugin/index.ts` server plugin through a minimal
 * OpenCode V2 fake host context (no mocks of SQLite or ledger internals).
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index"
import { SessionRegistry } from "../src/core/registry"
import { TOOL_NAMES } from "../src/runtime/tools"

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ari-v1-e2e-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

class FakeEventStream implements AsyncIterable<any> {
  private queue: any[] = []
  private waiter: ((res: IteratorResult<any>) => void) | null = null
  push(event: any) {
    if (this.waiter) {
      const w = this.waiter
      this.waiter = null
      w({ value: event, done: false })
    } else this.queue.push(event)
  }
  end() {
    this.push(null)
  }
  [Symbol.asyncIterator](): AsyncIterator<any> {
    return {
      next: () => {
        if (this.queue.length) {
          const val = this.queue.shift()
          return Promise.resolve({ value: val, done: val === null })
        }
        return new Promise((resolve) => (this.waiter = resolve))
      },
    }
  }
}

async function mountPlugin(root: string, opts: Record<string, unknown> = {}) {
  const registryPath = join(root, "registry.sqlite3")
  const tools = new Map<string, any>()
  const hooks = new Map<string, (req: any) => any>()
  const events = new FakeEventStream()
  const synthetics: any[] = []
  const created: any[] = []
  const transcripts = new Map<string, any[]>()
  const waitHolders = new Map<string, () => void>()
  const locations = new Map<string, string>()
  const sessionUsage = new Map<string, { cost?: number; tokens?: any }>()
  const changed: string[] = []
  let rpcHandlers: any

  const ctx: any = {
    options: { registryPath, ...opts },
    location: { directory: root },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal }) => {
        signal?.addEventListener("abort", () => events.end(), { once: true })
        return events
      },
    },
    tool: {
      list: async () => [...tools.values()],
      transform: async (cb: any) => {
        cb({ add: (t: any) => tools.set(t.name, t) })
        return { dispose: () => {} }
      },
      hook: async (name: string, fn: any) => {
        hooks.set(`tool.${name}`, fn)
        return { dispose: () => {} }
      },
    },
    session: {
      hook: async (name: string, fn: any) => {
        hooks.set(`session.${name}`, fn)
        return { dispose: () => {} }
      },
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: locations.get(sessionID) ?? root },
        ...(sessionUsage.get(sessionID) ?? {}),
      }),
      create: async (input: any) => {
        const id = input.id ?? `ses_child_${created.length + 1}`
        created.push({ id, ...input })
        locations.set(id, input.location.directory)
        transcripts.set(id, [])
        return { id }
      },
      switchModel: async () => {},
      synthetic: async (input: any) => {
        synthetics.push(input)
        transcripts.set(input.sessionID, [...(transcripts.get(input.sessionID) ?? []), { type: "synthetic", id: input.id, text: input.text }])
        return { id: input.id ?? "msg_auto" }
      },
      interrupt: async () => ({ interrupted: true }),
      wait: async ({ sessionID }: { sessionID: string }) => {
        if (waitHolders.has(sessionID)) {
          await new Promise<void>((resolve) => {
            const prev = waitHolders.get(sessionID)!
            waitHolders.set(sessionID, () => {
              prev()
              resolve()
            })
          })
        }
      },
      context: async ({ sessionID }: { sessionID: string }) => transcripts.get(sessionID) ?? [],
    },
    rpc: {
      register: async (_def: any, handlers: any) => {
        rpcHandlers = handlers
        return {
          events: { emit: async (_event: string, payload: any) => void changed.push(payload.root) },
          dispose: () => {},
        }
      },
    },
  }

  const dispose = await plugin.setup(ctx)
  const flush = () => new Promise((r) => setTimeout(r, 25))
  return { dispose, tools, hooks, events, synthetics, created, transcripts, waitHolders, locations, sessionUsage, changed, rpc: rpcHandlers, flush }
}

describe("plugin/index.ts end-to-end", () => {
  test("unassociated sessions see zero research tools and untouched system prompt", async () => {
    const root = makeRoot()
    const host = await mountPlugin(root)
    try {
      expect(host.tools.size).toBe(TOOL_NAMES.size)
      const req: any = {
        sessionID: "ses_ordinary",
        system: [{ type: "text", text: "ordinary system" }],
        tools: { read: {}, write: {}, shell: {}, subagent: {}, research_propose: {}, research_query: {} },
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }
      await host.hooks.get("session.context")!(req)
      expect(Object.keys(req.tools).sort()).toEqual(["read", "shell", "subagent", "write"])
      expect(req.system).toEqual([{ type: "text", text: "ordinary system" }])
      expect(req.messages.length).toBe(1)
    } finally {
      await host.dispose?.()
    }
  })

  test("complete research run via RPC + tool execute + events + board views + export_to", async () => {
    const root = makeRoot()
    const host = await mountPlugin(root)
    try {
      const started = await host.rpc.command({
        action: "auto",
        sessionID: "ses_main",
        directory: root,
        args: { goal: "Evaluate cache hit rate" },
      })
      expect(started.error).toBeUndefined()
      expect(started.sessionID).toBe("ses_main")

      // Session status reports main role & running state.
      const status = await host.rpc.session({ sessionID: "ses_main" })
      expect(status.associated).toBe(true)
      expect(status.role).toBe("main")
      expect(status.runState).toBe("running")

      // Main context hook removes write/shell, injects stable system + ephemeral tail + cache breakpoint.
      const mainReq: any = {
        sessionID: "ses_main",
        system: [{ type: "text", text: "base" }],
        tools: Object.fromEntries([...host.tools.keys(), "read", "glob", "grep", "write", "shell"].map((k) => [k, {}])),
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      }
      await host.hooks.get("session.context")!(mainReq)
      expect(mainReq.tools.write).toBeUndefined()
      expect(mainReq.tools.shell).toBeUndefined()
      expect(mainReq.tools.read).toBeDefined()
      expect(mainReq.tools.research_propose).toBeDefined()
      expect(mainReq.messages.length).toBe(2)
      expect(mainReq.messages[0].content[0].cache).toEqual({ type: "ephemeral" })
      expect(mainReq.messages[1].content[0].text).toContain("<research_state>")

      // Coordinator executes propose -> dispatch -> wait.
      host.events.push({ type: "session.execution.started", id: "e1", data: { sessionID: "ses_main" } })
      await host.flush()

      const propOut = JSON.parse(
        (await host.tools.get("research_propose").execute({ question: "Run benchmark" }, { sessionID: "ses_main", messageID: "m1" })).content,
      )
      expect(propOut.id).toBe("X-001")

      const dispOut = JSON.parse(
        (await host.tools.get("research_dispatch").execute({ node_id: "X-001" }, { sessionID: "ses_main", messageID: "m1" })).content,
      )
      expect(dispOut.status).toBe("running")
      const nodeSid = host.created[0].id

      await host.tools.get("research_wait").execute({}, { sessionID: "ses_main", messageID: "m1" })
      host.events.push({ type: "session.execution.succeeded", id: "e1", data: { sessionID: "ses_main" } })
      await host.flush()

      // Node writes a workspace file, publishes with is_deliverable, records knowledge, finishes.
      host.events.push({ type: "session.execution.started", id: "e2", data: { sessionID: nodeSid } })
      await host.flush()
      writeFileSync(join(dispOut.workspace, "bench.md"), "# Benchmark\nHit rate: 94%\n", "utf8")

      const pubOut = JSON.parse(
        (
          await host.tools.get("research_publish").execute(
            {
              status: "complete",
              summary: "Benchmark completed",
              title: "Cache Benchmark",
              items: [{ item_id: "report", path: "bench.md" }],
              is_deliverable: true,
            },
            { sessionID: nodeSid, messageID: "nm1" },
          )
        ).content,
      )
      expect(pubOut.ref).toBe("pub/P-001#report")

      await host.tools.get("research_record").execute(
        { action: "knowledge", kind: "observation", statement: "Cache hit rate reached 94%", evidence_refs: [pubOut.ref] },
        { sessionID: nodeSid, messageID: "nm2" },
      )
      await host.tools.get("research_finish").execute(
        { state: "done", summary: "Measured 94% cache hit rate" },
        { sessionID: nodeSid, messageID: "nm3" },
      )
      host.events.push({ type: "session.execution.succeeded", id: "e2", data: { sessionID: nodeSid } })
      await host.flush()

      // Main coordinator woken up -> concludes & exports final report.
      expect(host.synthetics.at(-1).sessionID).toBe("ses_main")
      expect(host.synthetics.at(-1).resume).toBe(true)

      await host.tools.get("research_conclude").execute(
        {
          summary: "Cache hit rate verified at 94%",
          final_ref: pubOut.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["Single benchmark run"] },
          export_to: "final-report.md",
        },
        { sessionID: "ses_main", messageID: "m2" },
      )
      expect(existsSync(join(root, "final-report.md"))).toBe(true)
      expect(readFileSync(join(root, "final-report.md"), "utf8")).toContain("Hit rate: 94%")

      // Board RPC returns all 3 views cleanly + readable frozen content.
      const ov = await host.rpc.board({ view: "overview", directory: root })
      expect(ov.conclusion.outcome).toBe("answered")
      const nodes = await host.rpc.board({ view: "nodes", directory: root })
      expect(nodes.nodes.length).toBe(1)
      const outputs = await host.rpc.board({ view: "outputs", directory: root })
      expect(outputs.publications.length).toBe(1)
      expect(outputs.knowledge.length).toBe(1)
      const slice = await host.rpc.board({ view: "read", directory: root, fields: { ref: pubOut.ref } })
      expect(slice.text).toContain("Hit rate: 94%")
    } finally {
      await host.dispose?.()
    }
  })

  test("blocks session_move, detects directory drift, and pauses cleanly on stop/budget", async () => {
    const root = makeRoot()
    const host = await mountPlugin(root)
    try {
      await host.rpc.command({ action: "init", sessionID: "ses_main", directory: root, args: { goal: "Safety tests" } })
      await host.rpc.command({
        action: "budget",
        sessionID: "ses_main",
        directory: root,
        args: { limit: "turns", value: "2", reason: "small cap" },
      })
      await host.rpc.command({ action: "auto", sessionID: "ses_main", directory: root, args: {} })

      // opencode_session_move is rejected in execute.before.
      await expect(
        host.hooks.get("tool.execute.before")!({ sessionID: "ses_main", tool: "opencode_session_move", id: "c1" }),
      ).rejects.toThrow(/research_session_move_unsupported/)

      // Write tool blocked for coordinator.
      await expect(
        host.hooks.get("tool.execute.before")!({ sessionID: "ses_main", tool: "write", id: "c2" }),
      ).rejects.toThrow(/主协调不能执行此工具/)

      // Location drift strips tools and surfaces diagnostic in context hook.
      host.locations.set("ses_main", join(root, "elsewhere"))
      const driftReq: any = { sessionID: "ses_main", system: [], tools: { read: {}, research_query: {} }, messages: [] }
      await host.hooks.get("session.context")!(driftReq)
      expect(Object.keys(driftReq.tools)).toEqual([])
      expect(driftReq.system[0].text).toContain("研究会话固定在研究根目录")

      // Restore directory and stop cleanly.
      host.locations.set("ses_main", root)
      const stopped = await host.rpc.command({ action: "stop", sessionID: "ses_main", directory: root, args: {} })
      expect(stopped.message).toContain("已停止自主研究")
    } finally {
      await host.dispose?.()
    }
  })

  test("real OpenCode top-level cost/tokens events accrue without double-counting and pause on cost limit", async () => {
    const root = makeRoot()
    const host = await mountPlugin(root)
    try {
      await host.rpc.command({ action: "init", sessionID: "ses_main", directory: root, args: { goal: "Cost budget test" } })
      await host.rpc.command({
        action: "budget",
        sessionID: "ses_main",
        directory: root,
        args: { limit: "cost", value: "1", reason: "cost cap" },
      })
      await host.rpc.command({ action: "auto", sessionID: "ses_main", directory: root, args: {} })

      // Replay OpenCode 2.2.5 shape: tokens & cost directly on event.data (no data.usage wrapper).
      host.events.push({
        type: "session.step.ended",
        id: "ev_step_1",
        data: { sessionID: "ses_main", assistantMessageID: "msg_1", tokens: { input: 300, output: 100, reasoning: 50, cache: { read: 20, write: 10 } }, cost: 0.4 },
      })
      // Followed by cumulative session.usage.updated carrying the exact same total: must NOT double-count.
      host.events.push({
        type: "session.usage.updated",
        id: "ev_agg_1",
        data: { sessionID: "ses_main", tokens: { input: 300, output: 100, reasoning: 50, cache: { read: 20, write: 10 } }, cost: 0.4 },
      })
      await host.flush()

      let ov = await host.rpc.board({ view: "overview", directory: root })
      expect(ov.budget.usedCost).toBeCloseTo(0.4, 6)
      expect(ov.budget.usedTokens).toBe(480)
      expect(ov.project.state).toBe("running")

      // Next aggregate/step pushes cost to 2.0 (> limit 1.0) => accrues delta and pauses project.
      host.events.push({
        type: "session.usage.updated",
        id: "ev_agg_2",
        data: { sessionID: "ses_main", tokens: { input: 1000, output: 200 }, cost: 2.0 },
      })
      await host.flush()

      ov = await host.rpc.board({ view: "overview", directory: root })
      expect(ov.budget.usedCost).toBeCloseTo(2.0, 6)
      expect(ov.project.state).toBe("paused")
      expect(ov.project.pauseReason).toBe("budget_exhausted")
    } finally {
      await host.dispose?.()
    }
  })

  test("excludes pre-existing chat cost via persisted baseline across plugin reload and ignores unrelated tool.failed for background shell", async () => {
    const root = makeRoot()
    let host = await mountPlugin(root)
    try {
      // P1-5: Chat already accrued $2.00 before creating a research project.
      host.sessionUsage.set("ses_main", { cost: 2.0, tokens: { input: 2000, output: 500 } })
      host.events.push({
        type: "session.usage.updated",
        id: "ev_pre_chat",
        data: { sessionID: "ses_main", tokens: { input: 2000, output: 500 }, cost: 2.0 },
      })
      await host.flush()

      await host.rpc.command({ action: "init", sessionID: "ses_main", directory: root, args: { goal: "Existing chat baseline" } })
      await host.rpc.command({
        action: "budget",
        sessionID: "ses_main",
        directory: root,
        args: { limit: "cost", value: "1", reason: "one dollar research budget" },
      })
      await host.rpc.command({ action: "auto", sessionID: "ses_main", directory: root, args: {} })

      // Research turn adds $0.10 => cumulative host session total is $2.10, budget must only charge $0.10!
      host.sessionUsage.set("ses_main", { cost: 2.1, tokens: { input: 2100, output: 550 } })
      host.events.push({
        type: "session.usage.updated",
        id: "ev_post_1",
        data: { sessionID: "ses_main", tokens: { input: 2100, output: 550 }, cost: 2.1 },
      })
      await host.flush()

      let ov = await host.rpc.board({ view: "overview", directory: root })
      expect(ov.budget.usedCost).toBeCloseTo(0.1, 6)
      expect(ov.budget.usedTokens).toBe(150)
      expect(ov.project.state).toBe("running")

      // Reload plugin instance (also exercises P2-1 ledger reopen on Bun 1.3.10): persisted watermark prevents double counting!
      await host.dispose?.()
      host = await mountPlugin(root)
      host.sessionUsage.set("ses_main", { cost: 2.1, tokens: { input: 2100, output: 550 } })
      host.events.push({
        type: "session.usage.updated",
        id: "ev_reload_same",
        data: { sessionID: "ses_main", tokens: { input: 2100, output: 550 }, cost: 2.1 },
      })
      await host.flush()
      ov = await host.rpc.board({ view: "overview", directory: root })
      expect(ov.budget.usedCost).toBeCloseTo(0.1, 6)

      host.events.push({
        type: "session.usage.updated",
        id: "ev_reload_plus",
        data: { sessionID: "ses_main", tokens: { input: 2200, output: 600 }, cost: 2.35 },
      })
      await host.flush()
      ov = await host.rpc.board({ view: "overview", directory: root })
      expect(ov.budget.usedCost).toBeCloseTo(0.35, 6)
      expect(ov.project.state).toBe("running")

      // P2-2: Unrelated tool failure must NOT clear an active background shell tracked on the node task.
      await host.tools.get("research_propose").execute({ question: "Run bg shell" }, { sessionID: "ses_main", messageID: "m1" })
      await host.tools.get("research_dispatch").execute({ node_id: "X-001" }, { sessionID: "ses_main", messageID: "m2" })
      const nodeSid = host.created[0].id
      await host.hooks.get("tool.execute.before")!({ sessionID: nodeSid, tool: "shell", id: "call_sh_1" })
      host.hooks.get("tool.execute.after")!({
        sessionID: nodeSid,
        tool: "shell",
        id: "call_sh_1",
        status: "completed",
        result: { metadata: { status: "running", shellID: "sh_live_1" } },
      })
      // An unrelated `read` tool fails with a different call ID.
      host.events.push({ type: "session.tool.failed", id: "ev_read_fail", data: { sessionID: nodeSid, id: "call_read_unrelated" } })
      await host.flush()

      const beforeIdle = host.synthetics.length
      host.events.push({ type: "session.execution.succeeded", id: "ev_node_idle", data: { sessionID: nodeSid } })
      await host.flush()
      // Still waiting for sh_live_1 => must NOT auto-continue prematurely.
      expect(host.synthetics.length).toBe(beforeIdle)

      // Real shell completion wakes node.
      host.events.push({
        type: "session.inbox.enqueued",
        id: "ev_sh_done",
        data: { sessionID: nodeSid, item: { payload: { metadata: { source: "shell", shellID: "sh_live_1" } } } },
      })
      await host.flush()
      expect(host.synthetics.length).toBe(beforeIdle + 1)
      expect(host.synthetics.at(-1).sessionID).toBe(nodeSid)
    } finally {
      await host.dispose?.()
    }
  })

  test("cumulative usage before step.ended does not double-count, and stale specialist registry entry never kills event loop", async () => {
    const root = makeRoot()
    const registryPath = join(root, "registry.sqlite3")
    // Seed a stale specialist entry pointing to a nonexistent/deleted project directory.
    const reg = new SessionRegistry(registryPath)
    reg.register("ses_dead_spec", join(root, "deleted-project"), "specialist", "X-001", "S-001")
    reg.close()

    const host = await mountPlugin(root, { registryPath })
    try {
      // Emit completion event for the stale specialist first; must NOT kill the event subscription loop.
      host.events.push({ type: "session.execution.succeeded", id: "ev_stale_spec", data: { sessionID: "ses_dead_spec" } })
      await host.flush()

      await host.rpc.command({ action: "init", sessionID: "ses_main", directory: root, args: { goal: "Usage order + resilient loop" } })
      await host.rpc.command({
        action: "budget",
        sessionID: "ses_main",
        directory: root,
        args: { limit: "cost", value: "0.24", reason: "tight cap" },
      })
      await host.rpc.command({ action: "auto", sessionID: "ses_main", directory: root, args: {} })

      // Cumulative usage arrives FIRST ($0.22), followed by step.ended ($0.03 already inside $0.22).
      host.events.push({
        type: "session.usage.updated",
        id: "ev_cum_first",
        data: { sessionID: "ses_main", tokens: { input: 200, output: 20 }, cost: 0.22 },
      })
      host.events.push({
        type: "session.step.ended",
        id: "ev_step_after",
        data: { sessionID: "ses_main", assistantMessageID: "m1", tokens: { input: 25, output: 5 }, cost: 0.03 },
      })
      await host.flush()

      const ov = await host.rpc.board({ view: "overview", directory: root })
      expect(ov.budget.usedCost).toBeCloseTo(0.22, 6)
      expect(ov.project.state).toBe("running")

      // Event loop is still alive: execution ended still triggers continuation.
      const before = host.synthetics.length
      host.events.push({ type: "session.execution.succeeded", id: "ev_alive", data: { sessionID: "ses_main" } })
      await host.flush()
      expect(host.synthetics.length).toBe(before + 1)
    } finally {
      await host.dispose?.()
    }
  })

  test("S2 legacy state.sqlite3 blocks silent init/auto/board and tool layer wires checks[], knowledge_refs, grounded_in, and retraction", async () => {
    // S2: Legacy directory with `.research/state.sqlite3` surfaces explicit error on init, auto, and board.
    const legacyRoot = makeRoot()
    mkdirSync(join(legacyRoot, ".research"), { recursive: true })
    writeFileSync(join(legacyRoot, ".research", "state.sqlite3"), "legacy")
    const legacyHost = await mountPlugin(legacyRoot)
    try {
      const initRes = await legacyHost.rpc.command({ action: "init", sessionID: "ses_leg", directory: legacyRoot, args: { goal: "Should fail" } })
      expect(initRes.error).toContain("旧版 v0.2.x")
      const autoRes = await legacyHost.rpc.command({ action: "auto", sessionID: "ses_leg", directory: legacyRoot, args: { goal: "Should fail" } })
      expect(autoRes.error).toContain("旧版 v0.2.x")
      const boardRes = await legacyHost.rpc.board({ view: "overview", directory: legacyRoot })
      expect(boardRes.error).toContain("旧版 v0.2.x")
      expect(existsSync(join(legacyRoot, ".research", "ledger.sqlite3"))).toBe(false)
    } finally {
      await legacyHost.dispose?.()
    }

    // E2E tool wiring for A3 checks[], B2 knowledge_refs, B1 grounded_in, and A4 retract.
    const root = makeRoot()
    const host = await mountPlugin(root)
    try {
      await host.rpc.command({ action: "auto", sessionID: "ses_main", directory: root, args: { goal: "Tool-level verifiable claims" } })
      const pubRes = JSON.parse(
        (
          await host.tools.get("research_publish").execute(
            {
              status: "complete",
              summary: "JSON metrics",
              items: [{ item_id: "m", content: JSON.stringify({ score: 0.91 }), mime: "application/json" }],
            },
            { sessionID: "ses_main", messageID: "m1" },
          )
        ).content,
      )
      const k1 = JSON.parse(
        (
          await host.tools.get("research_record").execute(
            {
              action: "knowledge",
              kind: "claim",
              statement: "Score is ~0.91",
              evidence_refs: [pubRes.ref],
              checks: [{ ref: pubRes.ref, path: "/score", op: "approx", value: 0.9, tolerance: 0.02 }],
            },
            { sessionID: "ses_main", messageID: "m2" },
          )
        ).content,
      )
      expect(k1.checks[0].result).toBe("consistent")

      const k2 = JSON.parse(
        (
          await host.tools.get("research_record").execute(
            { action: "knowledge", kind: "claim", statement: "Follow-up grounded on K-001" },
            { sessionID: "ses_main", messageID: "m3" },
          )
        ).content,
      )
      await host.tools.get("research_record").execute(
        { action: "relate", source_ref: `knowledge/${k2.id}@1`, target_ref: `knowledge/${k1.id}@1`, label: "grounded_in" },
        { sessionID: "ses_main", messageID: "m4" },
      )
      const reportPub = JSON.parse(
        (
          await host.tools.get("research_publish").execute(
            {
              status: "complete",
              summary: "Bound report",
              knowledge_refs: [`knowledge/${k1.id}@1`],
              items: [{ item_id: "report", content: "Report text" }],
            },
            { sessionID: "ses_main", messageID: "m5" },
          )
        ).content,
      )
      expect(reportPub.publication.knowledgeRefs).toEqual([`knowledge/${k1.id}@1`])

      const retracted = JSON.parse(
        (
          await host.tools.get("research_record").execute(
            { action: "revise", ref: `knowledge/${k1.id}@1`, change_kind: "retract", reason: "bug in eval" },
            { sessionID: "ses_main", messageID: "m6" },
          )
        ).content,
      )
      expect(retracted.status).toBe("retracted")
      expect(retracted.affected.knowledge).toContain(`knowledge/${k2.id}@1`)
      expect(retracted.affected.publications).toContain(`pub/${reportPub.publication.id}`)

      // Step events without any event/message/step ID do not collide on an empty dedup key.
      host.events.push({ type: "session.step.ended", data: { sessionID: "ses_main", tokens: { input: 100, output: 50 }, cost: 0.05 } })
      host.events.push({ type: "session.step.ended", data: { sessionID: "ses_main", tokens: { input: 200, output: 50 }, cost: 0.07 } })
      await host.flush()
      const ov = await host.rpc.board({ view: "overview", directory: root, sessionID: "ses_main" })
      expect(ov.budget.usedTokens).toBe(400)
      expect(ov.budget.usedCost).toBeCloseTo(0.12, 6)

      // P1-3 tool layer: wave 1 root -> done -> unlinked wave 2 rejected; parent_id & root=true accepted and visible in board nodes.
      const x1 = JSON.parse(
        (await host.tools.get("research_propose").execute({ question: "Wave 1 probe" }, { sessionID: "ses_main", messageID: "m7" })).content,
      )
      await host.tools.get("research_dispatch").execute({ node_id: x1.id }, { sessionID: "ses_main", messageID: "m8" })
      const x1Sid = host.created[0].id
      await host.tools.get("research_finish").execute({ state: "done", summary: "Wave 1 done" }, { sessionID: x1Sid, messageID: "m9" })
      await expect(
        host.tools.get("research_propose").execute({ question: "Orphan wave 2" }, { sessionID: "ses_main", messageID: "m10" }),
      ).rejects.toThrow(/parent_id|depends_on|root=true/)
      const x2 = JSON.parse(
        (
          await host.tools.get("research_propose").execute(
            { question: "Audit wave 1", parent_id: x1.id },
            { sessionID: "ses_main", messageID: "m11" },
          )
        ).content,
      )
      expect(x2.parentId).toBe(x1.id)
      const x3 = JSON.parse(
        (
          await host.tools.get("research_propose").execute(
            { question: "Independent route", root: true },
            { sessionID: "ses_main", messageID: "m12" },
          )
        ).content,
      )
      expect(x3.parentId).toBeNull()
      const boardNodes = await host.rpc.board({ view: "nodes", directory: root, sessionID: "ses_main" })
      expect(boardNodes.nodes.find((n: any) => n.id === x2.id)?.parentId).toBe(x1.id)
    } finally {
      await host.dispose?.()
    }
  })

  test("P2-2 e2e: session.status retry refreshes specialist stall timer so upstream retries do not false-stall", async () => {
    const root = makeRoot()
    const host = await mountPlugin(root, { specialistStallMs: 60, specialistTimeoutMs: 5_000 })
    try {
      await host.rpc.command({ action: "auto", sessionID: "ses_main", directory: root, args: { goal: "Retry stall guard" } })
      const x1 = JSON.parse(
        (await host.tools.get("research_propose").execute({ question: "Node with retry specialist" }, { sessionID: "ses_main", messageID: "m1" })).content,
      )
      await host.tools.get("research_dispatch").execute({ node_id: x1.id }, { sessionID: "ses_main", messageID: "m2" })
      const nodeSid = host.created[0].id
      const expectedSpecSid = "ses_child_2"
      host.waitHolders.set(expectedSpecSid, () => {})

      const delegateP = host.tools.get("research_delegate").execute(
        { label: "retry-safe-audit", question: "Verify theorem" },
        { sessionID: nodeSid, messageID: "nm1" },
      )
      // Emit session.status retry heartbeats every 30ms past the 60ms stall window (~95ms total), then finish succeeded.
      await new Promise((r) => setTimeout(r, 25))
      host.events.push({ type: "session.status", id: "r1", data: { sessionID: expectedSpecSid, status: { type: "retry" } } })
      await new Promise((r) => setTimeout(r, 35))
      host.events.push({ type: "session.status", id: "r2", data: { sessionID: expectedSpecSid, status: { type: "retry" } } })
      await new Promise((r) => setTimeout(r, 35))
      host.transcripts.set(expectedSpecSid, [
        ...(host.transcripts.get(expectedSpecSid) ?? []),
        { type: "assistant", content: [{ type: "text", text: "Completed after retry heartbeats." }] },
        { type: "idle", outcome: "succeeded" },
      ])
      host.waitHolders.get(expectedSpecSid)?.()
      host.waitHolders.delete(expectedSpecSid)

      const res = JSON.parse((await delegateP).content)
      expect(res.status).toBe("completed")
      expect(res.preview).toContain("Completed after retry heartbeats.")
    } finally {
      await host.dispose?.()
    }
  })

  test("P3 e2e: node stages upstream publication via research_query(copy_to) and republishes with workspaces/<nodeId>/ prefix", async () => {
    const root = makeRoot()
    const host = await mountPlugin(root)
    try {
      await host.rpc.command({ action: "auto", sessionID: "ses_main", directory: root, args: { goal: "E2E P3 staging" } })
      const x1 = JSON.parse(
        (await host.tools.get("research_propose").execute({ question: "Author v1" }, { sessionID: "ses_main", messageID: "m1" })).content,
      )
      await host.tools.get("research_dispatch").execute({ node_id: x1.id }, { sessionID: "ses_main", messageID: "m2" })
      const x1Sid = host.created[0].id
      const v1Text = "# Proof\n\nOriginal 85KB-style body line 1.\n"
      writeFileSync(join(root, "workspaces", x1.id, "answer.md"), v1Text, "utf8")
      const p1 = JSON.parse(
        (
          await host.tools.get("research_publish").execute(
            {
              status: "complete",
              summary: "v1 deliverable",
              items: [{ item_id: "answer", path: `workspaces/${x1.id}/answer.md` }],
              is_deliverable: true,
              export_to: "answer.md",
            },
            { sessionID: x1Sid, messageID: "m3" },
          )
        ).content,
      )
      expect(p1.publication.items[0].relPath).toBe("answer.md")
      await host.tools.get("research_finish").execute({ state: "done", summary: "v1 done" }, { sessionID: x1Sid, messageID: "m4" })

      // Main cannot call research_query(copy_to) (read-only boundary).
      await expect(
        host.tools.get("research_query").execute({ ref: p1.ref, copy_to: "answer.md" }, { sessionID: "ses_main", messageID: "m5" }),
      ).rejects.toThrow(/仅节点执行会话/)

      // Wave 2 revision node stages via copy_to, edits 1 line, and republishes with workspaces/X-002/answer.md.
      const x2 = JSON.parse(
        (
          await host.tools.get("research_propose").execute(
            { question: "Revise 1 line", parent_id: x1.id },
            { sessionID: "ses_main", messageID: "m6" },
          )
        ).content,
      )
      await host.tools.get("research_dispatch").execute({ node_id: x2.id }, { sessionID: "ses_main", messageID: "m7" })
      const x2Sid = host.created[1].id

      await expect(
        host.tools.get("research_query").execute({ copy_to: "answer.md" }, { sessionID: x2Sid, messageID: "m8" }),
      ).rejects.toThrow(/copy_to requires ref/)

      const staged = JSON.parse(
        (
          await host.tools.get("research_query").execute(
            { ref: p1.ref, copy_to: "answer.md" },
            { sessionID: x2Sid, messageID: "m9" },
          )
        ).content,
      )
      expect(staged.path).toBe(`workspaces/${x2.id}/answer.md`)
      expect(readFileSync(join(root, staged.path), "utf8")).toBe(v1Text)

      const v2Text = v1Text.replace("line 1.", "line 1 (patched).")
      writeFileSync(join(root, staged.path), v2Text, "utf8")
      const p2 = JSON.parse(
        (
          await host.tools.get("research_publish").execute(
            {
              status: "complete",
              summary: "v2 patched",
              items: [{ item_id: "answer", path: `workspaces/${x2.id}/answer.md` }],
              is_deliverable: true,
              export_to: "answer.md",
            },
            { sessionID: x2Sid, messageID: "m10" },
          )
        ).content,
      )
      expect(p2.publication.items[0].relPath).toBe("answer.md")
      expect(readFileSync(join(root, "answer.md"), "utf8")).toBe(v2Text)
    } finally {
      await host.dispose?.()
    }
  })
})
