import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ResearchLedger } from "../src/core/ledger"
import { parseResearchCommand } from "../src/runtime/commands"
import { buildSessionContext, markHistoryCacheBoundary, researchStateMessage } from "../src/runtime/context"
import { CoordinatorLoopGuard, sessionTitle } from "../src/runtime/guards"
import { StoreHub } from "../src/runtime/store-hub"
import { TOOL_NAMES, TOOLS, keepsTool, validateArgs } from "../src/runtime/tools"

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ari-v1-rt-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("context, ten tools, guards, and commands", () => {
  test("context splits stable system prefix vs volatile tail and gates budget_snapshot", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Context test", "ses_main", root)
      ledger.startOrResume("ses_main")
      const ctx1 = buildSessionContext(ledger, "ses_main")!
      expect(ctx1.stable).toContain("## role_instructions")
      expect(ctx1.stable).toContain("## project")
      expect(ctx1.stable).not.toContain("...[truncated]")
      expect(ctx1.stable).toContain("Verification:")
      expect(ctx1.stable).toContain("Convergence:")
      expect(ctx1.stable).toContain("parent_id")
      expect(ctx1.stable).toContain("unverified proof shortcuts")
      expect(ctx1.volatile).toContain("## project_runtime")
      expect(ctx1.volatile).toContain('"blocked_nodes":[]')
      expect(ctx1.volatile).toContain('"total_specialists":0')
      expect(ctx1.volatile).not.toContain("## budget_snapshot")

      // Node parent_id appears in both node task block and main volatile nodes list, and blocked_nodes surfaces in project_runtime.
      const n1 = ledger.proposeNode("ses_main", { question: "Root wave 1" })
      const d1 = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(d1.task.id, "ses_n1", root)
      ledger.finishTask("ses_n1", { state: "blocked", summary: "Blocked lemma" })
      const n2 = ledger.proposeNode("ses_main", { question: "Repair child", parentId: n1.id })
      const d2 = ledger.dispatchNode("ses_main", n2.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(d2.task.id, "ses_n2", root)
      const mainWithNodes = buildSessionContext(ledger, "ses_main")!
      expect(mainWithNodes.volatile).toContain(`"blocked_nodes":["${n1.id}"]`)
      expect(mainWithNodes.volatile).toContain(`"parent":"${n1.id}"`)
      const childCtx = buildSessionContext(ledger, "ses_n2")!
      expect(childCtx.stable).toContain(`"parent_id":"${n1.id}"`)
      expect(childCtx.stable).toContain("Artifact staging:")
      expect(childCtx.stable).toContain("Delegation discipline:")
      expect(childCtx.stable).toContain("read-only verification/audit node")
      expect(childCtx.stable).not.toContain("...[truncated]")
      const sp = ledger.createSpecialist("ses_n2", {
        label: "check",
        prompt: "verify",
        mode: "research",
        inputs: [],
        tools: ["read"],
        fanoutLimit: 3,
      })
      ledger.finishSpecialist(sp.id, { status: "completed", exitVerified: true, reportText: "ok" })
      const childWithSpec = buildSessionContext(ledger, "ses_n2")!
      expect(childWithSpec.volatile).toContain('"total_in_node":1')

      ledger.setBudget("ses_main", { maxTurns: 10 }, "test cap")
      const ctx2 = buildSessionContext(ledger, "ses_main")!
      expect(ctx2.volatile).toContain("## budget_snapshot")
      expect(ctx2.volatile).toContain('"turns":10')

      // Cache boundary preserves host array immutability and marks last lowerable part.
      const original = [{ role: "user", content: [{ type: "text", text: "hi" }] }]
      const marked = markHistoryCacheBoundary({ messages: original })!
      expect(marked).not.toBe(original)
      expect((original[0]!.content[0] as any).cache).toBeUndefined()
      expect((marked[0]!.content[0] as any).cache).toEqual({ type: "ephemeral" })

      const tailMsg = researchStateMessage([ctx2.volatile])
      expect(tailMsg.role).toBe("user")
      expect(tailMsg.content[0]!.text).toContain("<research_state>")

      // Static system prefix stays byte-for-byte invariant across state, wind_down, pause, and generation transitions.
      const baselineStable = ctx1.stable
      expect(ctx2.stable).toBe(baselineStable)
      for (let i = 0; i < 8; i++) ledger.reserveTurn()
      const ctxWindDown = buildSessionContext(ledger, "ses_main")!
      expect(ctxWindDown.stable).toBe(baselineStable)
      expect(ctxWindDown.volatile).toContain("## wind_down")
      ledger.pauseProject("user_pause", "ses_main")
      const ctxPaused = buildSessionContext(ledger, "ses_main")!
      expect(ctxPaused.stable).toBe(baselineStable)
      expect(ctxPaused.volatile).toContain("## control_instructions")
      ledger.stopProject("ses_main")
      ledger.startOrResume("ses_main")
      const ctxGen2 = buildSessionContext(ledger, "ses_main")!
      expect(ctxGen2.stable).toBe(baselineStable)
      expect(ctxGen2.volatile).toContain('"generation":2')
    } finally {
      ledger.close()
    }

    // StoreHub.openLedger(..., false) surfaces legacy_ledger_detected before generic project_not_found.
    const legacyDir = makeRoot()
    mkdirSync(join(legacyDir, ".research"), { recursive: true })
    writeFileSync(join(legacyDir, ".research", "state.sqlite3"), "legacy")
    const hub = new StoreHub(legacyDir, join(legacyDir, "reg.sqlite3"))
    try {
      expect(() => hub.openLedger(legacyDir, false)).toThrow(/旧版 v0\.2\.x/)
    } finally {
      hub.closeAll()
    }
  })

  test("ten tools enforce strict role filtering and argument validation", () => {
    expect(TOOLS.length).toBe(10)
    expect(TOOL_NAMES.size).toBe(10)

    // Unassociated sessions never see research_* tools, keep native tools.
    expect(keepsTool("research_query", false, undefined)).toBe(false)
    expect(keepsTool("shell", false, undefined)).toBe(true)

    // Coordinator: read/glob/grep + main tools only; no write/shell/finish/delegate.
    expect(keepsTool("read", true, "main")).toBe(true)
    expect(keepsTool("write", true, "main")).toBe(false)
    expect(keepsTool("shell", true, "main")).toBe(false)
    expect(keepsTool("research_propose", true, "main")).toBe(true)
    expect(keepsTool("research_finish", true, "main")).toBe(false)
    expect(keepsTool("research_delegate", true, "main")).toBe(false)

    // Node: native write/shell allowed, subagent/question blocked, node tools allowed, main tools blocked.
    expect(keepsTool("shell", true, "node")).toBe(true)
    expect(keepsTool("subagent", true, "node")).toBe(false)
    expect(keepsTool("question", true, "node")).toBe(false)
    expect(keepsTool("research_finish", true, "node")).toBe(true)
    expect(keepsTool("research_propose", true, "node")).toBe(false)

    // Specialist: strictly granted tools only.
    expect(keepsTool("research_read_input", true, "specialist", ["research_read_input"])).toBe(true)
    expect(keepsTool("read", true, "specialist", ["research_read_input"])).toBe(false)

    // Validation catches missing required fields and rejects undeclared extra fields (additionalProperties: false).
    const dispatchSpec = TOOLS.find((t) => t.name === "research_dispatch")!.parameters
    expect(() => validateArgs({}, dispatchSpec)).toThrow(/node_id is required/)
    expect(() => validateArgs({ node_id: "X-001", extra: 1 }, dispatchSpec)).toThrow(/Unknown parameter: extra/)
    expect(validateArgs({ node_id: "X-001" }, dispatchSpec)).toEqual({ node_id: "X-001" })

    const concludeSpec = TOOLS.find((t) => t.name === "research_conclude")!.parameters
    expect(() =>
      validateArgs(
        {
          summary: "ok",
          final_ref: "pub/P-001#r",
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"], typo: true },
        },
        concludeSpec,
      ),
    ).toThrow(/review\.typo is not an allowed parameter/)

    // Tool schema forbids internal status='superseded' on research_record(action='revise').
    const recordSpec = TOOLS.find((t) => t.name === "research_record")!.parameters
    expect(() =>
      validateArgs({ action: "revise", ref: "knowledge/K-001@1", status: "superseded", reason: "bypass" }, recordSpec),
    ).toThrow(/status must be one of active, challenged, retracted/)

    const proposeSpec = TOOLS.find((t) => t.name === "research_propose")!.parameters
    expect(validateArgs({ question: "Branch", parent_id: "X-001", root: false }, proposeSpec)).toEqual({
      question: "Branch",
      parent_id: "X-001",
      root: false,
    })

    const querySpec = TOOLS.find((t) => t.name === "research_query")!.parameters
    expect(validateArgs({ ref: "pub/P-001#answer", copy_to: "answer.md" }, querySpec)).toEqual({
      ref: "pub/P-001#answer",
      copy_to: "answer.md",
    })
  })

  test("coordinator loop guard warns, blocks, interrupts, and resets on advancing tool", () => {
    const guard = new CoordinatorLoopGuard(3, 5, 2)
    expect(guard.beforeTool("s1", "e1", "read", undefined, "m1")).toEqual({ action: "allow", streak: 1, crossedSoft: false })
    expect(guard.beforeTool("s1", "e1", "grep", undefined, "m2")).toEqual({ action: "allow", streak: 2, crossedSoft: false })
    expect(guard.beforeTool("s1", "e1", "research_record", { action: "checkpoint" }, "m3")).toEqual({
      action: "allow",
      streak: 3,
      crossedSoft: true,
    })
    expect(guard.warningFor("s1", "e1", true)).toContain("3 consecutive")
    // research_query is neutral.
    expect(guard.beforeTool("s1", "e1", "research_query", undefined, "m3b").action).toBe("allow")
    guard.recordAdvancing("s1", "e1", "research_query")
    expect(guard.beforeTool("s1", "e1", "read", undefined, "m4").streak).toBe(4)
    expect(guard.beforeTool("s1", "e1", "read", undefined, "m5").action).toBe("block")
    expect(guard.beforeTool("s1", "e1", "read", undefined, "m6").action).toBe("interrupt")
    guard.recordAdvancing("s1", "e1", "research_dispatch")
    expect(guard.warningFor("s1", "e1", true)).toBeNull()
  })

  test("sessionTitle strips controls and commands parse cleanly", () => {
    expect(sessionTitle("Goal:\nline2\t\x00test")).toBe("Goal: line2 test")
    expect(sessionTitle("   \n\t  ")).toBe("Research")
    expect(parseResearchCommand("")).toEqual({ kind: "board" })
    expect(parseResearchCommand("auto --pause Test goal")).toEqual({ kind: "rpc", action: "init", args: { goal: "Test goal" } })
    expect(parseResearchCommand("budget turns 20 cap")).toEqual({
      kind: "rpc",
      action: "budget",
      args: { limit: "turns", value: "20", reason: "cap" },
    })
    expect(parseResearchCommand("retry X-001 flaky run").kind).toBe("rpc")
  })
})
