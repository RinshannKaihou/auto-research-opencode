import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ResearchEngine, type SessionHost } from "../src/runtime/engine"
import { CoordinatorLoopGuard } from "../src/runtime/guards"
import { handleBeforeTool, injectResearchContext, runResearchTool, type HookDeps } from "../src/runtime/hooks"
import { Specialists } from "../src/runtime/specialists"
import { StoreHub } from "../src/runtime/store-hub"
import { TOOLS } from "../src/runtime/tools"

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ari-v1-eng-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeFakeHost() {
  let seq = 0
  const created: { id: string; title: string; permissions?: any[] }[] = []
  const synthetics: { sessionID: string; text: string; resume: boolean; messageID?: string }[] = []
  const interrupted: string[] = []
  const transcripts = new Map<string, any[]>()
  const waiters = new Map<string, (() => void)[]>()
  const busySessions = new Set<string>()

  const host: SessionHost & {
    created: typeof created
    synthetics: typeof synthetics
    interrupted: typeof interrupted
    finishTurn(sessionID: string, text: string, outcome?: string): void
    setTranscript(sessionID: string, messages: any[]): void
    busySessions: Set<string>
  } = {
    created,
    synthetics,
    interrupted,
    busySessions,
    async create(title, _dir, _model, permissions, sessionID) {
      const id = sessionID ?? `ses_child_${++seq}`
      created.push({ id, title, permissions })
      transcripts.set(id, [])
      return id
    },
    async switchModel() {},
    async synthetic(sessionID, text, _label, resume, messageID) {
      synthetics.push({ sessionID, text, resume, messageID })
      transcripts.set(sessionID, [...(transcripts.get(sessionID) ?? []), { type: "synthetic", id: messageID, text }])
      if (resume) busySessions.add(sessionID)
    },
    async interrupt(sessionID) {
      interrupted.push(sessionID)
      return true
    },
    wait(sessionID) {
      if (!busySessions.has(sessionID)) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const list = waiters.get(sessionID) ?? []
        list.push(resolve)
        waiters.set(sessionID, list)
      })
    },
    async messages(sessionID) {
      return transcripts.get(sessionID) ?? []
    },
    async busy(sessionID) {
      return busySessions.has(sessionID)
    },
    finishTurn(sessionID, text, outcome = "succeeded") {
      const msgs = transcripts.get(sessionID) ?? []
      if (text) msgs.push({ type: "assistant", content: [{ type: "text", text }] })
      msgs.push({ type: "idle", outcome })
      transcripts.set(sessionID, msgs)
      busySessions.delete(sessionID)
      for (const resolve of waiters.get(sessionID) ?? []) resolve()
      waiters.delete(sessionID)
    },
    setTranscript(sessionID, messages) {
      transcripts.set(sessionID, messages)
    },
  }
  return host
}

describe("autonomous engine, hooks, and TLA-safe specialists", () => {
  test("full autonomous cycle: auto -> propose -> dispatch -> wait -> publish -> finish -> wake -> conclude", async () => {
    const root = makeRoot()
    const host = makeFakeHost()
    const hub = new StoreHub(root, join(root, "reg.sqlite3"))
    let specialists!: Specialists
    const engine = new ResearchEngine(hub, host, 1, (r) => specialists.interruptActive(r))
    specialists = new Specialists(hub, host, (r) => engine.modelFor(r), 2, 5_000, 1_000, 50, 50)
    const loopGuard = new CoordinatorLoopGuard()
    const deps: HookDeps = {
      hub,
      engine,
      specialists,
      loopGuard,
      getSessionDirectory: async () => root,
      listHostTools: async () => TOOLS.map((t) => t.name),
    }

    try {
      const autoRes = await engine.auto("ses_main", root, "Prove theorem T")
      expect(autoRes.sessionID).toBe("ses_main")
      expect(host.synthetics.length).toBe(1)

      // Coordinator turn starts -> proposes & dispatches node X-001 -> calls research_wait.
      engine.onExecutionStarted("ses_main", "exec_m1")
      const node: any = await runResearchTool(deps, "research_propose", "ses_main", { question: "Verify lemma L1" }, { messageID: "m1" })
      expect(node.id).toBe("X-001")

      const disp: any = await runResearchTool(deps, "research_dispatch", "ses_main", { node_id: "X-001" }, { messageID: "m1" })
      expect(disp.status).toBe("running")
      expect(host.created.length).toBe(1)
      const childSession = host.created[0]!.id

      const waitRes: any = await runResearchTool(deps, "research_wait", "ses_main", {}, { messageID: "m1" })
      expect(waitRes.waiting).toEqual([disp.task_id])

      // Finishing barrier blocks extra tools in same execution.
      await expect(handleBeforeTool(deps, { sessionID: "ses_main", tool: "read", id: "c1" })).rejects.toThrow(/finishing/)
      await engine.onExecutionEnded("ses_main", "succeeded")

      // Node runs, publishes complete deliverable, finishes, and automatically wakes main.
      engine.onExecutionStarted(childSession, "exec_n1")
      const pub: any = await runResearchTool(
        deps,
        "research_publish",
        childSession,
        { status: "complete", summary: "Lemma L1 proved", items: [{ item_id: "proof", content: "QED" }], is_deliverable: true },
        { messageID: "nm1" },
      )
      await runResearchTool(deps, "research_finish", childSession, { state: "done", summary: "L1 verified" }, { messageID: "nm2" })
      await engine.onExecutionEnded(childSession, "succeeded")

      // Main coordinator received node report with resume: true.
      const wakeMsg = host.synthetics.at(-1)!
      expect(wakeMsg.sessionID).toBe("ses_main")
      expect(wakeMsg.resume).toBe(true)
      expect(wakeMsg.text).toContain("L1 verified")
      expect(wakeMsg.text).toContain("pub/P-001")

      // Main concludes and exports.
      engine.onExecutionStarted("ses_main", "exec_m2")
      const conc: any = await runResearchTool(
        deps,
        "research_conclude",
        "ses_main",
        {
          summary: "Theorem T proved",
          final_ref: pub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["Self-checked only"] },
          export_to: "theorem.md",
        },
        { messageID: "m2" },
      )
      expect(conc.conclusion.outcome).toBe("answered")
      expect(conc.exported.targetPath).toBe("theorem.md")
    } finally {
      engine.dispose()
      hub.closeAll()
    }
  })

  test("specialist stall summarizes without archiving opening line, and blind mode strips host prompt", async () => {
    const root = makeRoot()
    const host = makeFakeHost()
    const hub = new StoreHub(root, join(root, "reg.sqlite3"))
    const engine = new ResearchEngine(hub, host, 1)
    const specialists = new Specialists(hub, host, () => undefined, 2, 5_000, 40, 200, 200)
    const deps: HookDeps = {
      hub,
      engine,
      specialists,
      loopGuard: new CoordinatorLoopGuard(),
      getSessionDirectory: async () => root,
      listHostTools: async () => TOOLS.map((t) => t.name),
    }

    try {
      await engine.auto("ses_main", root, "Specialist safety test")
      const ledger = hub.openLedger(root)
      const n1 = ledger.proposeNode("ses_main", { question: "Analyze" })
      const { task } = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(task.id, "ses_n1", root)
      hub.register("ses_n1", root, "node", n1.id, task.id)
      const pub = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Draft",
        items: [{ itemId: "doc", content: "Secret draft content" }],
      })

      // Start blind specialist; simulate opening progress line followed by stall and then summary answer.
      const runPromise = specialists.delegate("ses_n1", {
        label: "blind-audit",
        question: "Audit the draft",
        context_mode: "blind",
        inputs: [pub.ref],
      })

      // Wait until specialist session is created.
      await new Promise((r) => setTimeout(r, 15))
      const child = host.created[0]!.id
      // Blind context hook replaces system prompt and strips non-granted tools.
      const req: any = {
        sessionID: child,
        system: [{ type: "text", text: "HOST_SECRET_CWD_AND_AGENTS_MD" }],
        tools: { read: {}, shell: {}, research_query: {}, research_read_input: {} },
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      }
      await injectResearchContext(deps, req)
      expect(req.system[0].text).not.toContain("HOST_SECRET")
      expect(Object.keys(req.tools)).toEqual(["research_read_input"])

      // Write an opening progress line; wait for stall interrupt, then end initial turn interrupted.
      host.setTranscript(child, [
        { type: "synthetic", id: host.synthetics[0]!.messageID, text: "kickoff" },
        { type: "assistant", content: [{ type: "text", text: "Opening line: I will inspect input-1 now." }] },
      ])
      await new Promise((r) => setTimeout(r, 55))
      expect(host.interrupted).toContain(child)
      host.finishTurn(child, "", "interrupted")

      // Summary prompt arrives next; respond with actual summary text.
      await new Promise((r) => setTimeout(r, 15))
      host.finishTurn(child, "Actual partial findings after stall.", "succeeded")

      const result: any = await runPromise
      expect(result.status).toBe("incomplete")
      expect(result.exit_verified).toBe(true)
      expect(result.preview).toContain("【未完成·未核实】")
      expect(result.preview).toContain("Actual partial findings")
      expect(result.preview).not.toContain("Opening line")

      // Scenario B: child refuses to exit past stopGraceMs => MUST record exit_verified=false, status='unverified'.
      const strictSpec = new Specialists(hub, host, () => undefined, 2, 5_000, 25, 25, 40)
      const stuckRes: any = await strictSpec.delegate("ses_n1", {
        label: "stuck-child",
        question: "Never exits",
      })
      expect(stuckRes.status).toBe("unverified")
      expect(stuckRes.exit_verified).toBe(false)
    } finally {
      engine.dispose()
      hub.closeAll()
    }
  })

  test("background shell suppresses idle pause until shell notice arrives", async () => {
    const root = makeRoot()
    const host = makeFakeHost()
    const hub = new StoreHub(root, join(root, "reg.sqlite3"))
    const engine = new ResearchEngine(hub, host, 1)
    try {
      await engine.auto("ses_main", root, "Background shell test")
      const ledger = hub.openLedger(root)
      const n1 = ledger.proposeNode("ses_main", { question: "Run long job" })
      const { task } = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(task.id, "ses_n1", root)
      hub.register("ses_n1", root, "node", n1.id, task.id)

      const beforeCount = host.synthetics.length
      engine.onExecutionStarted("ses_n1", "exec_1")
      engine.onShellBefore("ses_n1", "call_1")
      engine.onShellAfter("ses_n1", "call_1", true, "sh_999")
      await engine.onExecutionEnded("ses_n1", "succeeded")

      // No continuation prod sent while shell is running, idle_turns stays 0.
      expect(host.synthetics.length).toBe(beforeCount)
      expect(ledger.getSession("ses_n1")?.idleTurns).toBe(0)

      // When background shell finishes, node is woken cleanly.
      await engine.onShellNotice("ses_n1", "sh_999")
      expect(host.synthetics.length).toBe(beforeCount + 1)
      expect(host.synthetics.at(-1)?.sessionID).toBe("ses_n1")
      expect(ledger.getTask(task.id)?.shellId).toBeNull()

      // Out-of-order: completion notice arrives BEFORE execute.after => execute.after must NOT stick stale shellId.
      engine.onExecutionStarted("ses_n1", "exec_2")
      engine.onShellBefore("ses_n1", "call_2")
      await engine.onShellNotice("ses_n1", "sh_fast")
      engine.onShellAfter("ses_n1", "call_2", true, "sh_fast")
      expect(ledger.getTask(task.id)?.shellId).toBeNull()
    } finally {
      engine.dispose()
      hub.closeAll()
    }
  })

  test("stop during in-flight host.create prevents launch; specialist end never triggers continuation; specialist respects turn cap", async () => {
    const root = makeRoot()
    const host = makeFakeHost()
    let releaseCreate!: () => void
    const origCreate = host.create.bind(host)
    let holdNextCreate = false
    host.create = async (...args) => {
      if (holdNextCreate) {
        holdNextCreate = false
        await new Promise<void>((r) => (releaseCreate = r))
      }
      return origCreate(...args)
    }

    const hub = new StoreHub(root, join(root, "reg.sqlite3"))
    const engine = new ResearchEngine(hub, host, 2)
    const specialists = new Specialists(hub, host, () => undefined, 2, 5_000, 500, 50, 50)
    try {
      await engine.auto("ses_main", root, "Concurrency & budget guards")
      const ledger = hub.openLedger(root)
      const n1 = ledger.proposeNode("ses_main", { question: "Delayed launch" })

      // Start dispatch while host.create is suspended; issue /research stop before create resolves.
      holdNextCreate = true
      const dispatchP = engine.dispatch("ses_main", n1.id)
      await new Promise((r) => setTimeout(r, 10))
      const syntheticsBeforeStop = host.synthetics.length
      await engine.stop("ses_main", root)
      releaseCreate()
      await dispatchP
      // No node launch synthetic message may have been sent after stop.
      expect(host.synthetics.length).toBe(syntheticsBeforeStop)

      // Reopen with tight turn budget (=2), run node, ensure specialist respects turn cap and is never auto-continued.
      await engine.auto("ses_main", root, "")
      ledger.setBudget("ses_main", { maxTurns: 2 }, "tight turns")
      const n2 = ledger.proposeNode("ses_main", { question: "Budgeted node" })
      await engine.dispatch("ses_main", n2.id) // uses turn 2
      const nodeSid = host.created.at(-1)!.id
      expect(ledger.getBudget().usedTurns).toBe(2)

      // Specialist delegation must NOT send a 3rd resume=true turn when turns cap is exhausted.
      const beforeSpec = host.synthetics.length
      const specRes: any = await specialists.delegate(nodeSid, { label: "blocked-spec", question: "Audit" })
      expect(specRes.status).toBe("incomplete")
      expect(specRes.error).toContain("预算已到限")
      expect(host.synthetics.length).toBe(beforeSpec)
      expect(ledger.getBudget().usedTurns).toBe(2)

      // Raise turns, verify specialist session execution.ended does NOT trigger engine continuation.
      ledger.setBudget("ses_main", { maxTurns: 10 }, "raise")
      const sp = ledger.createSpecialist(nodeSid, {
        label: "done-spec",
        prompt: "ok",
        mode: "research",
        inputs: [],
        tools: ["read"],
        fanoutLimit: 2,
      })
      ledger.bindSpecialistSession(sp.id, "ses_spec_done", root)
      hub.register("ses_spec_done", root, "specialist", n2.id, sp.id)
      ledger.finishSpecialist(sp.id, { status: "completed", exitVerified: true, reportText: "Done" })
      const beforeSpecEnd = host.synthetics.length
      await engine.onExecutionEnded("ses_spec_done", "succeeded")
      expect(host.synthetics.length).toBe(beforeSpecEnd)
    } finally {
      engine.dispose()
      hub.closeAll()
    }
  })

  test("targeted wait stays waiting on unrelated node finish; repeated auto skips live sessions", async () => {
    const root = makeRoot()
    const host = makeFakeHost()
    const hub = new StoreHub(root, join(root, "reg.sqlite3"))
    const engine = new ResearchEngine(hub, host, 2)
    try {
      await engine.auto("ses_main", root, "Parallel wait & idempotent auto")
      const ledger = hub.openLedger(root)
      engine.onExecutionStarted("ses_main", "exec_live_main")
      const n1 = ledger.proposeNode("ses_main", { question: "Node 1" })
      const n2 = ledger.proposeNode("ses_main", { question: "Node 2" })
      const d1: any = await engine.dispatch("ses_main", n1.id)
      const d2: any = await engine.dispatch("ses_main", n2.id)
      const node1Sid = host.created[0]!.id
      const node2Sid = host.created[1]!.id
      engine.onExecutionStarted(node1Sid, "exec_live_n1")
      engine.onExecutionStarted(node2Sid, "exec_live_n2")

      // Repeated no-arg /research auto while main and nodes are actively running must NOT re-kick them.
      const beforeAuto = host.synthetics.length
      const turnsBeforeAuto = ledger.getBudget().usedTurns
      await engine.auto("ses_main", root, "")
      expect(host.synthetics.length).toBe(beforeAuto)
      expect(ledger.getBudget().usedTurns).toBe(turnsBeforeAuto)

      // Coordinator explicitly waits only on T-001; T-002 finishing must NOT wake main or clear waiting.
      await engine.wait("ses_main", { taskIds: [d1.task_id] })
      await engine.onExecutionEnded("ses_main", "succeeded")
      await engine.finishNode(node2Sid, { state: "done", summary: "Node 2 done" })
      await engine.onExecutionEnded(node2Sid, "succeeded")
      expect(ledger.getSession("ses_main")?.pauseReason).toBe("wait")
      expect(ledger.getSession("ses_main")?.waiting).toEqual([d1.task_id])
      expect(host.synthetics.at(-1)?.resume).toBe(false)

      // When T-001 finishes, main IS woken with resume=true.
      await engine.finishNode(node1Sid, { state: "done", summary: "Node 1 done" })
      await engine.onExecutionEnded(node1Sid, "succeeded")
      expect(ledger.getSession("ses_main")?.pauseReason).toBeNull()
      expect(host.synthetics.at(-1)?.sessionID).toBe("ses_main")
      expect(host.synthetics.at(-1)?.resume).toBe(true)
    } finally {
      engine.dispose()
      hub.closeAll()
    }
  })

  test("specialist lifecycle safety invariants (replaces TLA+ regressions in make test): busy probe, textSince, failed, cancel, progress-before-tool", async () => {
    const root = makeRoot()
    const hub = new StoreHub(root, join(root, "reg.sqlite3"))
    const baseHost = makeFakeHost()
    const engine = new ResearchEngine(hub, baseHost, 1)
    try {
      await engine.auto("ses_main", root, "Specialist safety invariants")
      const ledger = hub.openLedger(root)
      const n1 = ledger.proposeNode("ses_main", { question: "Verify invariants" })
      const { task } = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(task.id, "ses_n1", root)
      hub.register("ses_n1", root, "node", n1.id, task.id)

      // 1. noBusyCheck invariant: pending summary send lands & child stays busy => MUST record exit_verified=false.
      {
        const h = makeFakeHost()
        let summaryCount = 0
        const origSynthetic = h.synthetic.bind(h)
        h.synthetic = async (sid, text, label, resume, msgID) => {
          summaryCount++
          if (summaryCount === 1) return origSynthetic(sid, text, label, resume, msgID)
          // Summary send hangs past summaryGraceMs, yet lands in transcript and marks child busy.
          h.setTranscript(sid, [
            ...(await h.messages(sid)),
            { type: "synthetic", id: msgID, text },
          ])
          h.busySessions.add(sid)
          return new Promise<void>(() => {})
        }
        const origInterrupt = h.interrupt.bind(h)
        h.interrupt = async (sid) => {
          await origInterrupt(sid)
          if (summaryCount === 1) h.finishTurn(sid, "", "interrupted")
          return true
        }
        const sp = new Specialists(hub, h, () => undefined, 2, 5_000, 20, 80, 30)
        const res: any = await sp.delegate("ses_n1", { label: "busy-summary", question: "Hang summary" })
        expect(res.status).toBe("unverified")
        expect(res.exit_verified).toBe(false)
      }

      // 2. textSinceAll invariant: interrupted summary turn adds no text => MUST NOT archive opening line.
      {
        const h = makeFakeHost()
        let calls = 0
        const origSynthetic = h.synthetic.bind(h)
        h.synthetic = async (sid, text, label, resume, msgID) => {
          calls++
          await origSynthetic(sid, text, label, resume, msgID)
          if (calls === 1) {
            h.setTranscript(sid, [
              { type: "synthetic", id: msgID, text },
              { type: "assistant", content: [{ type: "text", text: "OPENING_PROGRESS_LINE_NEVER_ARCHIVE" }] },
            ])
          } else {
            // Summary turn ends interrupted with zero new assistant text.
            setTimeout(() => h.finishTurn(sid, "", "interrupted"), 5)
          }
        }
        const origInterrupt = h.interrupt.bind(h)
        h.interrupt = async (sid) => {
          await origInterrupt(sid)
          if (calls === 1) h.finishTurn(sid, "", "interrupted")
          return true
        }
        const sp = new Specialists(hub, h, () => undefined, 2, 5_000, 20, 80, 80)
        const res: any = await sp.delegate("ses_n1", { label: "no-summary-text", question: "Stall with empty summary" })
        expect(res.status).toBe("incomplete")
        expect(res.exit_verified).toBe(true)
        expect(res.preview).toBe("")
        expect(res.report_ref).toBeUndefined()
      }

      // 3. failedArchivesOpening invariant: failed turn marks archived text unverified (never completed); parent cancel archives nothing.
      {
        const h = makeFakeHost()
        const origSynthetic = h.synthetic.bind(h)
        h.synthetic = async (sid, text, label, resume, msgID) => {
          await origSynthetic(sid, text, label, resume, msgID)
          setTimeout(() => h.finishTurn(sid, "Partial failed output", "failed"), 5)
        }
        const sp = new Specialists(hub, h, () => undefined, 2, 5_000, 500, 80, 80)
        const failedRes: any = await sp.delegate("ses_n1", { label: "failed-turn", question: "Fail" })
        expect(failedRes.status).toBe("incomplete")
        expect(failedRes.preview).toContain("【未完成·未核实】")

        const h2 = makeFakeHost()
        const ac = new AbortController()
        const origSyn2 = h2.synthetic.bind(h2)
        h2.synthetic = async (sid, text, label, resume, msgID) => {
          await origSyn2(sid, text, label, resume, msgID)
          h2.setTranscript(sid, [
            { type: "synthetic", id: msgID, text },
            { type: "assistant", content: [{ type: "text", text: "CANCELLED_OPENING_LINE" }] },
          ])
          setTimeout(() => ac.abort(), 5)
        }
        h2.interrupt = async (sid) => {
          h2.finishTurn(sid, "", "interrupted")
          return true
        }
        const sp2 = new Specialists(hub, h2, () => undefined, 2, 5_000, 500, 80, 80)
        const cancelRes: any = await sp2.delegate("ses_n1", { label: "cancel-turn", question: "Cancel" }, ac.signal)
        expect(cancelRes.status).toBe("cancelled")
        expect(cancelRes.preview).toBe("")
        expect(cancelRes.report_ref).toBeUndefined()
      }

      // 4. textPrecedesTool invariant: succeeded turn ending with tool call after text is marked progress-only, not completed.
      {
        const h = makeFakeHost()
        const origSynthetic = h.synthetic.bind(h)
        h.synthetic = async (sid, text, label, resume, msgID) => {
          await origSynthetic(sid, text, label, resume, msgID)
          setTimeout(() => {
            h.setTranscript(sid, [
              { type: "synthetic", id: msgID, text },
              { type: "assistant", content: [{ type: "text", text: "Checking file now..." }, { type: "tool", name: "read" }] },
              { type: "idle", outcome: "succeeded" },
            ])
            h.finishTurn(sid, "", "succeeded")
          }, 5)
        }
        const sp = new Specialists(hub, h, () => undefined, 2, 5_000, 500, 80, 80)
        const progRes: any = await sp.delegate("ses_n1", { label: "progress-only", question: "Check" })
        expect(progRes.status).toBe("incomplete")
        expect(progRes.preview).toContain("【可能只是进度说明】")
      }
    } finally {
      engine.dispose()
      hub.closeAll()
    }
  })

  test("round-2 runtime invariants: cold restart resumes main, pause during create reverts slot, send failure is retryable, wait satisfied during pause wakes main, unverified specialists hold fanout & stop", async () => {
    // P1-1: Cold restart clears main active_exec so subsequent /research auto actually dispatches a turn.
    {
      const root = makeRoot()
      const reg = join(root, "reg.sqlite3")
      const host1 = makeFakeHost()
      const hub1 = new StoreHub(root, reg)
      const engine1 = new ResearchEngine(hub1, host1, 1)
      await engine1.auto("ses_main", root, "Cold restart main exec")
      engine1.onExecutionStarted("ses_main", "exec_before_crash")
      engine1.dispose()
      hub1.closeAll()

      const host2 = makeFakeHost()
      const hub2 = new StoreHub(root, reg)
      const engine2 = new ResearchEngine(hub2, host2, 1)
      try {
        engine2.recoverColdStart()
        const ledger = hub2.openLedger(root)
        expect(ledger.getSession("ses_main")?.activeExec).toBeNull()
        expect(ledger.getSession("ses_main")?.pauseReason).toBe("host_restarted")
        await engine2.auto("ses_main", root, "")
        expect(ledger.getProject()?.state).toBe("running")
        expect(host2.synthetics.filter((s) => s.sessionID === "ses_main" && s.resume).length).toBe(1)
      } finally {
        engine2.dispose()
        hub2.closeAll()
      }
    }

    // P1-2: Soft pause while host.create is in flight reverts unbound task to queued so slot is not leaked.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1)
      try {
        await engine.auto("ses_main", root, "Pause during create")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Slow create node" })
        let releaseCreate!: () => void
        const origCreate = host.create.bind(host)
        let firstCreate = true
        host.create = async (title, dir, model, perms) => {
          if (firstCreate) {
            firstCreate = false
            await new Promise<void>((r) => (releaseCreate = r))
          }
          return origCreate(title, dir, model, perms)
        }
        const dispatchPromise = engine.dispatch("ses_main", n1.id)
        await new Promise((r) => setTimeout(r, 10))
        await engine.pause("ses_main", root)
        releaseCreate()
        await dispatchPromise

        // Task must be reverted back to queued (sessionId=null), NOT stuck running.
        expect(ledger.getTask("T-001")?.status).toBe("queued")
        expect(ledger.getTask("T-001")?.sessionId).toBeNull()

        // Resuming immediately claims and launches T-001 with a real session.
        await engine.auto("ses_main", root, "")
        expect(ledger.getTask("T-001")?.status).toBe("running")
        expect(ledger.getTask("T-001")?.sessionId).toBeTruthy()
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // P1-3: Kickoff synthetic failure reports explicit error, pauses as send_failed, and retries cleanly on next auto.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1)
      try {
        let failSend = true
        const origSyn = host.synthetic.bind(host)
        host.synthetic = async (sid, text, label, resume, msgID) => {
          if (failSend) throw new Error("host unreachable")
          return origSyn(sid, text, label, resume, msgID)
        }
        await expect(engine.auto("ses_main", root, "Retryable kickoff")).rejects.toThrow(/提交推进轮次失败/)
        const ledger = hub.openLedger(root)
        expect(ledger.getProject()?.state).toBe("paused")
        expect(ledger.getProject()?.pauseReason).toBe("send_failed")
        expect(ledger.getSession("ses_main")?.pauseReason).toBe("send_failed")
        expect(ledger.getBudget().usedTurns).toBe(0)

        failSend = false
        const res = await engine.auto("ses_main", root, "")
        expect(res.message).toContain("已恢复自主研究")
        expect(ledger.getProject()?.state).toBe("running")
        expect(host.synthetics.filter((s) => s.sessionID === "ses_main" && s.resume).length).toBe(1)
        expect(host.synthetics.at(-1)?.text).toContain("Retryable kickoff")
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // P1-4: Targeted wait target finishes during pause while another node stays running => resume wakes main.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 2)
      try {
        await engine.auto("ses_main", root, "Wait target finishes while paused")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Node 1" })
        const n2 = ledger.proposeNode("ses_main", { question: "Node 2" })
        const d1: any = await engine.dispatch("ses_main", n1.id)
        await engine.dispatch("ses_main", n2.id)
        const node1Sid = host.created[0]!.id
        const node2Sid = host.created[1]!.id
        engine.onExecutionStarted(node2Sid, "exec_n2_live")

        await engine.wait("ses_main", { taskIds: [d1.task_id] })
        await engine.pause("ses_main", root)
        await engine.finishNode(node1Sid, { state: "done", summary: "T-001 done during pause" })
        await engine.onExecutionEnded(node1Sid, "succeeded")
        expect(ledger.getSession("ses_main")?.pauseReason).toBe("wait")

        const beforeResume = host.synthetics.length
        await engine.auto("ses_main", root, "")
        expect(ledger.getSession("ses_main")?.pauseReason).toBeNull()
        expect(ledger.getSession("ses_main")?.waiting).toEqual([])
        const woken = host.synthetics.slice(beforeResume).find((s) => s.sessionID === "ses_main" && s.resume)
        expect(woken).toBeTruthy()
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // P1-6: Unverified specialist still counts toward fanout and stop interrupt until host confirms idle.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      let sp!: Specialists
      const engine = new ResearchEngine(hub, host, 1, (r) => sp.interruptActive(r))
      sp = new Specialists(hub, host, () => undefined, 1, 5_000, 20, 30, 30)
      try {
        await engine.auto("ses_main", root, "Unverified specialist fanout & stop")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Runaway specialist" })
        const { task } = ledger.dispatchNode("ses_main", n1.id)
        ledger.claimQueuedTasks(1)
        ledger.bindTaskSession(task.id, "ses_n1", root)
        hub.register("ses_n1", root, "node", n1.id, task.id)

        // First specialist hangs and ignores interrupt => unverified with child still busy.
        let child1 = ""
        const origCreate = host.create.bind(host)
        host.create = async (title, dir, model, perms) => {
          const id = await origCreate(title, dir, model, perms)
          if (!child1) {
            child1 = id
            host.busySessions.add(id)
          }
          return id
        }
        host.interrupt = async (sid) => {
          host.interrupted.push(sid)
          return false
        }
        const firstRes: any = await sp.delegate("ses_n1", { label: "runaway", question: "Hang forever" })
        expect(firstRes.status).toBe("unverified")
        expect(firstRes.exit_verified).toBe(false)

        // Fanout=1 must reject a second specialist while child1 is still busy.
        await expect(sp.delegate("ses_n1", { label: "second", question: "Should block" })).rejects.toThrow(/并发专家已达上限/)

        // /research stop must include unverified child1 in interrupt list.
        const beforeInterrupts = host.interrupted.length
        await engine.stop("ses_main", root)
        expect(host.interrupted.slice(beforeInterrupts)).toContain(child1)

        // Once host confirms child1 is no longer busy, reconciliation frees the slot.
        host.busySessions.delete(child1)
        await engine.auto("ses_main", root, "Reopen after child1 exited")
        const n2 = ledger.proposeNode("ses_main", { question: "New node" })
        const { task: t2 } = ledger.dispatchNode("ses_main", n2.id)
        ledger.claimQueuedTasks(1)
        ledger.bindTaskSession(t2.id, "ses_n2", root)
        hub.register("ses_n2", root, "node", n2.id, t2.id)
        await sp.reconcileUnverified(root, n1.id)
        expect(ledger.getSpecialist(firstRes.task_id)?.exitVerified).toBe(true)
        expect(ledger.listActiveSpecialists().length).toBe(0)
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }
  })

  test("round-3 runtime invariants: stop cancels in-flight auto, stale gen failure cannot touch new gen, crash during create keeps turn budget, hot reload without host.busy keeps unverified specialist busy", async () => {
    // 1. Stop while auto() awaits pumpQueue -> host.create MUST NOT send resume=true to main.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1)
      try {
        await engine.init("ses_main", root, "Stop during auto pumpQueue")
        const ledger = hub.openLedger(root)
        ledger.proposeNode("ses_main", { question: "Queued node" })
        ledger.dispatchNode("ses_main", "X-001")

        let releaseCreate!: () => void
        const origCreate = host.create.bind(host)
        host.create = async (title, dir, model, perms) => {
          await new Promise<void>((r) => (releaseCreate = r))
          return origCreate(title, dir, model, perms)
        }
        const autoPromise = engine.auto("ses_main", root, "")
        await new Promise((r) => setTimeout(r, 10))
        await engine.stop("ses_main", root)
        releaseCreate()
        const autoRes = await autoPromise
        expect(ledger.getProject()?.state).toBe("stopped")
        expect(host.synthetics.filter((s) => s.sessionID === "ses_main" && s.resume).length).toBe(0)
        expect(autoRes.message).toContain("已取消")
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // 2. Late Gen 1 synthetic rejection after Gen 2 started MUST NOT pause Gen 2 or refund Gen 2's turn.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1)
      try {
        let rejectGen1!: (err: Error) => void
        let callIdx = 0
        const origSyn = host.synthetic.bind(host)
        host.synthetic = async (sid, text, label, resume, msgID) => {
          callIdx++
          if (callIdx === 1) {
            return new Promise<void>((_res, rej) => {
              rejectGen1 = rej
            })
          }
          return origSyn(sid, text, label, resume, msgID)
        }
        const gen1Auto = engine.auto("ses_main", root, "Gen 1 hangs")
        await new Promise((r) => setTimeout(r, 10))
        await engine.stop("ses_main", root)
        await engine.auto("ses_main", root, "Start Gen 2")
        const ledger = hub.openLedger(root)
        expect(ledger.getProject()?.generation).toBe(2)
        expect(ledger.getProject()?.state).toBe("running")
        expect(ledger.getBudget().usedTurns).toBe(1)

        // Now Gen 1's hanging synthetic rejects late.
        rejectGen1(new Error("late gen1 network failure"))
        await expect(gen1Auto).rejects.toThrow(/提交推进轮次失败/)

        // Gen 2 MUST remain running with usedTurns=1 and unpaused main session.
        expect(ledger.getProject()?.generation).toBe(2)
        expect(ledger.getProject()?.state).toBe("running")
        expect(ledger.getBudget().usedTurns).toBe(1)
        expect(ledger.getSession("ses_main")?.pauseReason).toBeNull()
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // 3. Process crash while host.create is in flight does not consume a turn reservation.
    {
      const root = makeRoot()
      const reg = join(root, "reg.sqlite3")
      const host = makeFakeHost()
      const hub1 = new StoreHub(root, reg)
      const engine1 = new ResearchEngine(hub1, host, 1)
      await engine1.init("ses_main", root, "Crash during create budget")
      const ledger1 = hub1.openLedger(root)
      ledger1.setBudget("ses_main", { maxTurns: 2 }, "two turns total")
      await engine1.auto("ses_main", root, "")
      expect(ledger1.getBudget().usedTurns).toBe(1)
      const n1 = ledger1.proposeNode("ses_main", { question: "Crash node" })
      host.create = () => new Promise<string>(() => {}) // never resolves before crash
      void engine1.dispatch("ses_main", n1.id)
      await new Promise((r) => setTimeout(r, 10))
      expect(ledger1.getBudget().usedTurns).toBe(1)
      engine1.dispose()
      hub1.closeAll()

      const host2 = makeFakeHost()
      const hub2 = new StoreHub(root, reg)
      const engine2 = new ResearchEngine(hub2, host2, 1)
      try {
        engine2.recoverColdStart()
        const ledger2 = hub2.openLedger(root)
        expect(ledger2.getTask("T-001")?.status).toBe("queued")
        expect(ledger2.getBudget().usedTurns).toBe(1)
        // Resuming can launch T-001 using the remaining 2nd turn.
        await engine2.auto("ses_main", root, "")
        expect(ledger2.getTask("T-001")?.status).toBe("running")
      } finally {
        engine2.dispose()
        hub2.closeAll()
      }
    }

    // 4. Hot reload without host.busy keeps unverified specialist conservatively busy until explicit idle event.
    {
      const root = makeRoot()
      const reg = join(root, "reg.sqlite3")
      const hostNoBusy: SessionHost = (() => {
        const h = makeFakeHost()
        const { busy: _omit, ...rest } = h
        return rest
      })()
      const hub = new StoreHub(root, reg)
      const engine = new ResearchEngine(hub, hostNoBusy, 1)
      try {
        await engine.auto("ses_main", root, "Hot reload specialist busy")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Node" })
        const { task } = ledger.dispatchNode("ses_main", n1.id)
        ledger.claimQueuedTasks(1)
        ledger.bindTaskSession(task.id, "ses_n1", root)
        hub.register("ses_n1", root, "node", n1.id, task.id)
        const spRow = ledger.createSpecialist("ses_n1", {
          label: "old-sp",
          prompt: "work",
          mode: "research",
          inputs: [],
          tools: ["read"],
          fanoutLimit: 1,
        })
        ledger.bindSpecialistSession(spRow.id, "ses_sp_live", root)
        ledger.finishSpecialist(spRow.id, { status: "unverified", exitVerified: false, error: "stop timed out" })

        // Fresh Specialists instance after hot reload (empty in-memory state, no host.busy).
        const reloaded = new Specialists(hub, hostNoBusy, () => undefined, 1, 5_000, 100, 30, 30)
        await expect(reloaded.delegate("ses_n1", { label: "second", question: "Should block" })).rejects.toThrow(/并发专家已达上限/)
        expect(ledger.getSpecialist(spRow.id)?.exitVerified).toBe(false)

        // Only after an explicit idle observation does reconciliation verify exit and free fanout.
        reloaded.noteBusy("ses_sp_live", "idle")
        await reloaded.reconcileUnverified(root, n1.id)
        expect(ledger.getSpecialist(spRow.id)?.exitVerified).toBe(true)

        // When host.busy throws: still fail-closed for unobserved sessions, yet honors positive idle observation!
        const sp2 = ledger.createSpecialist("ses_n1", {
          label: "throw-busy-sp",
          prompt: "work",
          mode: "research",
          inputs: [],
          tools: ["read"],
          fanoutLimit: 1,
        })
        ledger.bindSpecialistSession(sp2.id, "ses_sp_throw", root)
        ledger.finishSpecialist(sp2.id, { status: "unverified", exitVerified: false, error: "stop timed out" })
        const throwingHost: SessionHost = {
          ...hostNoBusy,
          busy: async () => {
            throw new Error("host busy RPC hung")
          },
        }
        const spMgr = new Specialists(hub, throwingHost, () => undefined, 1, 5_000, 100, 30, 30)
        await spMgr.reconcileUnverified(root, n1.id)
        expect(ledger.getSpecialist(sp2.id)?.exitVerified).toBe(false)
        spMgr.noteBusy("ses_sp_throw", "idle")
        await spMgr.reconcileUnverified(root, n1.id)
        expect(ledger.getSpecialist(sp2.id)?.exitVerified).toBe(true)
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }
  })

  test("round-4 runtime invariants: expectedInterrupts does not leak, node interrupt pauses task for retry/conclude, shellId does not swallow interrupt, reopen skips old tasks, legacy pause/stop & coexistence notice", async () => {
    // 1. expectedInterrupts cleanup when stop() interrupts idle session or new execution starts.
    {
      const root = makeRoot()
      const reg = join(root, "reg.sqlite3")
      const host = makeFakeHost()
      host.interrupt = async () => false
      const hub = new StoreHub(root, reg)
      const engine = new ResearchEngine(hub, host, 1)
      try {
        await engine.auto("ses_main", root, "Expected interrupts test")
        await engine.stop("ses_main", root)
        await engine.auto("ses_main", root, "")
        engine.onExecutionStarted("ses_main", "exec_gen2")
        await engine.onExecutionEnded("ses_main", "interrupted")
        expect(hub.openLedger(root).getSession("ses_main")?.pauseReason).toBe("user_interrupt")
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // 2. Node user interrupt (even with active shellId) pauses task so retry works and conclude blocks; reopen gen 2 ignores old paused tasks.
    {
      const root = makeRoot()
      const reg = join(root, "reg.sqlite3")
      const host = makeFakeHost()
      const hub = new StoreHub(root, reg)
      const engine = new ResearchEngine(hub, host, 1)
      try {
        await engine.auto("ses_main", root, "Node interrupt test")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Run benchmark" })
        const d1 = await engine.dispatch("ses_main", n1.id)
        const task1 = ledger.getTask(String(d1.task_id))!
        const nodeSid = task1.sessionId!
        engine.onExecutionStarted(nodeSid, "exec_n1")
        engine.onShellBefore(nodeSid, "call_sh1")
        engine.onShellAfter(nodeSid, "call_sh1", true, "sh_1")

        // User interrupts the node turn while background shell was tracked: must NOT be swallowed!
        await engine.onExecutionEnded(nodeSid, "interrupted")
        expect(ledger.getTask(task1.id)?.status).toBe("paused")
        expect(ledger.getSession(nodeSid)?.pauseReason).toBe("user_interrupt")

        // Conclude must still be blocked by current-gen paused task.
        const p = ledger.publish("ses_main", { status: "complete", summary: "Premature", items: [{ itemId: "r", content: "ok" }] })
        expect(() =>
          ledger.conclude("ses_main", {
            summary: "Should fail",
            finalRef: p.ref,
            outcome: "answered",
            gaps: [],
            review: { status: "unreviewed", refs: [], limitations: ["none"] },
          }),
        ).toThrow(/未结束的节点任务/)

        // /research retry succeeds on the paused node task instead of failing with node_active!
        const retried = await engine.retry("ses_main", n1.id, "retry after user interrupt")
        expect(retried.message).toContain("T-002")
        expect(ledger.getTask(task1.id)?.status).toBe("failed")

        // Stop gen 1 (pausing T-002) and reopen gen 2: gen-1 paused task must NOT be resurrected!
        const synBeforeReopen = host.synthetics.length
        await engine.stop("ses_main", root)
        expect(ledger.getTask("T-002")?.status).toBe("paused")
        await engine.auto("ses_main", root, "")
        expect(ledger.getProject()?.generation).toBe(2)
        expect(ledger.getTask("T-002")?.status).toBe("paused")
        const reopenedSends = host.synthetics.slice(synBeforeReopen)
        expect(reopenedSends.some((s) => s.sessionID === "ses_main" && s.resume)).toBe(true)
        expect(reopenedSends.some((s) => s.sessionID !== "ses_main" && s.resume)).toBe(false)
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // 3. Legacy pause/stop surfaces legacy_ledger_detected; coexistence surfaces hint on auto.
    {
      const legacyDir = makeRoot()
      const { mkdirSync, writeFileSync } = await import("node:fs")
      mkdirSync(join(legacyDir, ".research"), { recursive: true })
      writeFileSync(join(legacyDir, ".research", "state.sqlite3"), "legacy")
      const host = makeFakeHost()
      const hub = new StoreHub(legacyDir, join(legacyDir, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1)
      try {
        await expect(engine.pause(null, legacyDir)).rejects.toThrow(/旧版 v0\.2\.x/)
        await expect(engine.stop(null, legacyDir)).rejects.toThrow(/旧版 v0\.2\.x/)
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }
    {
      const coexistDir = makeRoot()
      const { writeFileSync } = await import("node:fs")
      const host = makeFakeHost()
      const hub = new StoreHub(coexistDir, join(coexistDir, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1)
      try {
        await engine.init("ses_main", coexistDir, "Coexist goal")
        writeFileSync(join(coexistDir, ".research", "state.sqlite3"), "legacy")
        const res = await engine.auto("ses_main", coexistDir, "")
        expect(res.message).toContain("state.sqlite3")
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }
  })

  test("P0-1 wait+failed preserves wait and wakes cleanly; P0-2 backoff retries to ERROR_LIMIT=4 and cancels cleanly; P2-1 clears specialist active_exec; P2-2 retries empty failed specialist once", async () => {
    // 1. P0-1: Post-wait failed turn on main keeps pauseReason='wait', never increments errorStreak, and wakes when node finishes.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1, undefined, undefined, [10, 15, 20])
      try {
        await engine.auto("ses_main", root, "Wait + 429 regression")
        const ledger = hub.openLedger(root)
        engine.onExecutionStarted("ses_main", "exec_m1")
        const n1 = ledger.proposeNode("ses_main", { question: "Compute lemma" })
        const d1: any = await engine.dispatch("ses_main", n1.id)
        const nodeSid = host.created[0]!.id
        await engine.wait("ses_main", { taskIds: [d1.task_id] })

        // Simulate 429 failing main's post-wait closing step twice: MUST stay in wait, zero retries sent!
        const beforeFail = host.synthetics.length
        await engine.onExecutionEnded("ses_main", "failed")
        await engine.onExecutionEnded("ses_main", "failed")
        await new Promise((r) => setTimeout(r, 30))
        expect(ledger.getSession("ses_main")?.pauseReason).toBe("wait")
        expect(ledger.getSession("ses_main")?.errorStreak).toBe(0)
        expect(host.synthetics.length).toBe(beforeFail)

        // Node finishes => deliverNodeReport wakes main cleanly!
        await engine.finishNode(nodeSid, { state: "done", summary: "Lemma proved" })
        await engine.onExecutionEnded(nodeSid, "succeeded")
        expect(ledger.getSession("ses_main")?.pauseReason).toBeNull()
        expect(host.synthetics.at(-1)?.sessionID).toBe("ses_main")
        expect(host.synthetics.at(-1)?.resume).toBe(true)
        expect(host.synthetics.at(-1)?.text).toContain("Lemma proved")
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // 2. P0-1 edge case: awaited task finished before main's post-wait failed turn ended => clears wait and schedules resume.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1, undefined, undefined, [10, 15, 20])
      try {
        await engine.auto("ses_main", root, "Wait already satisfied before failed")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Fast node" })
        const d1: any = await engine.dispatch("ses_main", n1.id)
        const nodeSid = host.created[0]!.id
        await engine.wait("ses_main", { taskIds: [d1.task_id] })
        await engine.finishNode(nodeSid, { state: "done", summary: "Already done" })
        // Force pauseReason='wait' to simulate race where task finished before failed post-wait arrived.
        ledger.setSessionPause("ses_main", "wait", [d1.task_id])
        const before = host.synthetics.length
        await engine.onExecutionEnded("ses_main", "failed")
        expect(ledger.getSession("ses_main")?.pauseReason).toBeNull()
        await new Promise((r) => setTimeout(r, 30))
        expect(host.synthetics.length).toBe(before + 1)
        expect(host.synthetics.at(-1)?.sessionID).toBe("ses_main")
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // 3. P0-2: Exponential backoff retries 3 times (streak 1..3), pauses/fails at ERROR_LIMIT=4, and cancels cleanly on pause.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1, undefined, undefined, [15, 15, 15])
      try {
        await engine.auto("ses_main", root, "Backoff retry test")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Flaky node" })
        const d1: any = await engine.dispatch("ses_main", n1.id)
        const nodeSid = host.created[0]!.id

        // Fail 1..3 schedule delayed retries without failing the node task yet.
        for (let attempt = 1; attempt <= 3; attempt++) {
          const before = host.synthetics.length
          await engine.onExecutionEnded(nodeSid, "failed")
          // Not sent synchronously (0ms); fires after backoff delay.
          expect(host.synthetics.length).toBe(before)
          expect(ledger.getTask(d1.task_id)?.status).toBe("running")
          await new Promise((r) => setTimeout(r, 30))
          expect(host.synthetics.length).toBe(before + 1)
          expect(host.synthetics.at(-1)?.text).toContain(`第 ${attempt}/3 次`)
        }
        // 4th consecutive failure reaches ERROR_LIMIT=4 => task fails and reports to main.
        await engine.onExecutionEnded(nodeSid, "failed")
        expect(ledger.getTask(d1.task_id)?.status).toBe("failed")
        expect(host.synthetics.at(-1)?.sessionID).toBe("ses_main")

        // Pending backoff timer on main is cancelled cleanly by pause().
        const beforePauseFail = host.synthetics.length
        await engine.onExecutionEnded("ses_main", "failed")
        await engine.pause("ses_main", root)
        await new Promise((r) => setTimeout(r, 35))
        expect(host.synthetics.length).toBe(beforePauseFail)
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }

    // 4. P2-1 & P2-2: Specialist execution.ended clears active_exec; empty failed specialist retries once and completes.
    {
      const root = makeRoot()
      const host = makeFakeHost()
      const hub = new StoreHub(root, join(root, "reg.sqlite3"))
      const engine = new ResearchEngine(hub, host, 1)
      const sp = new Specialists(hub, host, () => undefined, 2, 5_000, 500, 50, 50, 10)
      try {
        await engine.auto("ses_main", root, "Specialist cleanup & retry")
        const ledger = hub.openLedger(root)
        const n1 = ledger.proposeNode("ses_main", { question: "Parent node" })
        const d1: any = await engine.dispatch("ses_main", n1.id)
        const nodeSid = host.created[0]!.id
        // Also verify kickoff prompt carries parent_id when a child node is launched.
        const nChild = ledger.proposeNode("ses_main", { question: "Child follow-up", parentId: n1.id })
        const childDisp: any = await engine.dispatch("ses_main", nChild.id)
        expect(childDisp.node_id).toBe(nChild.id)

        // P2-1: specialist active_exec cleared on onExecutionEnded without triggering continuation.
        const specRow = ledger.createSpecialist(nodeSid, {
          label: "exec-cleanup",
          prompt: "ok",
          mode: "research",
          inputs: [],
          tools: ["read"],
          fanoutLimit: 2,
        })
        ledger.bindSpecialistSession(specRow.id, "ses_sp_clean", root)
        hub.register("ses_sp_clean", root, "specialist", n1.id, specRow.id)
        engine.onExecutionStarted("ses_sp_clean", "exec_sp_1")
        expect(ledger.getSession("ses_sp_clean")?.activeExec).toBe("exec_sp_1")
        const synBefore = host.synthetics.length
        await engine.onExecutionEnded("ses_sp_clean", "succeeded")
        expect(ledger.getSession("ses_sp_clean")?.activeExec).toBeNull()
        expect(host.synthetics.length).toBe(synBefore)
        ledger.finishSpecialist(specRow.id, { status: "completed", exitVerified: true, reportText: "done" })

        // P2-2: Specialist turn fails with empty text once (e.g. ECONNRESET/429), retries once, and completes cleanly.
        let specTurns = 0
        const origSyn = host.synthetic.bind(host)
        host.synthetic = async (sid, text, label, resume, msgID) => {
          await origSyn(sid, text, label, resume, msgID)
          if (sid !== "ses_main" && sid !== nodeSid) {
            specTurns++
            if (specTurns === 1) {
              setTimeout(() => host.finishTurn(sid, "", "failed"), 5)
            } else {
              setTimeout(() => host.finishTurn(sid, "Recovered audit report after retry.", "succeeded"), 5)
            }
          }
        }
        const retryRes: any = await sp.delegate(nodeSid, { label: "retry-spec", question: "Verify proof" })
        expect(specTurns).toBe(2)
        expect(retryRes.status).toBe("completed")
        expect(retryRes.exit_verified).toBe(true)
        expect(retryRes.preview).toContain("Recovered audit report")
        expect(retryRes.delegation_hint).toBeUndefined()

        // Blind mode rejects empty inputs[] immediately without spawning a session.
        await expect(
          sp.delegate(nodeSid, { label: "empty-blind", question: "Audit nothing", context_mode: "blind", inputs: [] }),
        ).rejects.toThrow(/必须提供非空 inputs/)

        // Once a node reaches >= 3 specialists, formatResult appends a non-blocking delegation_hint brake.
        const thirdRes: any = await sp.delegate(nodeSid, { label: "third-spec", question: "Extra check" })
        expect(thirdRes.status).toBe("completed")
        expect(thirdRes.delegation_hint).toContain("本节点已委派 3 次专家")
      } finally {
        engine.dispose()
        hub.closeAll()
      }
    }
  })
})
