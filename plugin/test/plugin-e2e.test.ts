/**
 * End-to-end tests exercising the real `plugin/index.ts` server plugin through a minimal
 * OpenCode V2 fake host context (no mocks of SQLite or ledger internals).
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../index"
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
  const locations = new Map<string, string>()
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
      wait: async () => {},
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
  return { dispose, tools, hooks, events, synthetics, created, locations, changed, rpc: rpcHandlers, flush }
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
})
