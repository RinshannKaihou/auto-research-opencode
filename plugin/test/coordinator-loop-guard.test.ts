import { describe, expect, test } from "bun:test"
import {
  COORDINATOR_LOOP_BLOCK_STEPS,
  COORDINATOR_LOOP_INTERRUPT_BLOCKS,
  COORDINATOR_LOOP_SOFT_STEPS,
  CoordinatorLoopGuard,
  type CoordinatorLoopEntry,
} from "../src/coordinator-loop-guard"

describe("CoordinatorLoopGuard", () => {
  test("stays silent below soft threshold, warns at soft threshold, blocks at block threshold, and retries interrupt after in-flight clears", () => {
    const store = new Map<string, CoordinatorLoopEntry>()
    const guard = new CoordinatorLoopGuard(store)

    for (let step = 1; step < COORDINATOR_LOOP_SOFT_STEPS; step++) {
      const decision = guard.beforeTool("ses_main", "exec_1", "read", `msg_${step}`, `call_${step}`)
      expect(decision).toEqual({ action: "allow", streak: step, crossedSoft: false })
      expect(guard.warningFor("ses_main", "exec_1", true)).toBeNull()
    }

    const soft = guard.beforeTool(
      "ses_main",
      "exec_1",
      "read",
      `msg_${COORDINATOR_LOOP_SOFT_STEPS}`,
      `call_${COORDINATOR_LOOP_SOFT_STEPS}`,
    )
    expect(soft).toEqual({ action: "allow", streak: COORDINATOR_LOOP_SOFT_STEPS, crossedSoft: true })
    const warn = guard.warningFor("ses_main", "exec_1", true)
    expect(warn).toContain("no file write/edit tools")
    expect(warn).toContain("research_propose + research_dispatch")

    for (let step = COORDINATOR_LOOP_SOFT_STEPS + 1; step < COORDINATOR_LOOP_BLOCK_STEPS; step++) {
      const decision = guard.beforeTool("ses_main", "exec_1", "research_checkpoint", `msg_${step}`, `call_${step}`)
      expect(decision).toEqual({ action: "allow", streak: step, crossedSoft: false })
    }
    expect(guard.isBlocked("ses_main", "exec_1")).toBe(false)

    for (let b = 1; b < COORDINATOR_LOOP_INTERRUPT_BLOCKS; b++) {
      const step = COORDINATOR_LOOP_BLOCK_STEPS + b - 1
      const decision = guard.beforeTool("ses_main", "exec_1", "research_note", `msg_${step}`, `call_${step}`)
      expect(decision).toEqual({ action: "block", streak: step, blockedSteps: b })
    }
    expect(guard.isBlocked("ses_main", "exec_1")).toBe(true)

    const interruptStep = COORDINATOR_LOOP_BLOCK_STEPS + COORDINATOR_LOOP_INTERRUPT_BLOCKS - 1
    const trigger = guard.beforeTool("ses_main", "exec_1", "read", `msg_${interruptStep}`, `call_${interruptStep}`)
    expect(trigger).toEqual({
      action: "interrupt",
      streak: interruptStep,
      blockedSteps: COORDINATOR_LOOP_INTERRUPT_BLOCKS,
    })

    // While the interrupt request is still in flight, another blocked step does not double-fire.
    const whileInFlight = guard.beforeTool(
      "ses_main",
      "exec_1",
      "read",
      `msg_${interruptStep + 1}`,
      `call_${interruptStep + 1}`,
    )
    expect(whileInFlight).toEqual({
      action: "block",
      streak: interruptStep + 1,
      blockedSteps: COORDINATOR_LOOP_INTERRUPT_BLOCKS + 1,
    })

    // Once the failed/completed attempt clears interruptInFlight, the next distinct blocked step retries.
    guard.clearInterruptInFlight("ses_main", "exec_1")
    const retry = guard.beforeTool(
      "ses_main",
      "exec_1",
      "read",
      `msg_${interruptStep + 2}`,
      `call_${interruptStep + 2}`,
    )
    expect(retry).toEqual({
      action: "interrupt",
      streak: interruptStep + 2,
      blockedSteps: COORDINATOR_LOOP_INTERRUPT_BLOCKS + 2,
    })
  })

  test("deduplicates parallel tool calls within the same messageID", () => {
    const guard = new CoordinatorLoopGuard(new Map(), 3, 5, 2)

    for (let i = 0; i < 6; i++) {
      const d = guard.beforeTool("ses_main", "exec_1", "read", "msg_parallel_1", `call_${i}`)
      expect(d).toEqual({ action: "allow", streak: 1, crossedSoft: false })
    }

    guard.beforeTool("ses_main", "exec_1", "read", "msg_2", "c2")
    guard.beforeTool("ses_main", "exec_1", "read", "msg_3", "c3")
    guard.beforeTool("ses_main", "exec_1", "read", "msg_4", "c4")
    const firstBlock = guard.beforeTool("ses_main", "exec_1", "read", "msg_5", "c5a")
    const siblingBlock = guard.beforeTool("ses_main", "exec_1", "read", "msg_5", "c5b")
    expect(firstBlock).toEqual({ action: "block", streak: 5, blockedSteps: 1 })
    expect(siblingBlock).toEqual({ action: "block", streak: 5, blockedSteps: 1 })

    const secondBlockedStep = guard.beforeTool("ses_main", "exec_1", "read", "msg_6", "c6")
    expect(secondBlockedStep).toEqual({ action: "interrupt", streak: 6, blockedSteps: 2 })
  })

  test("treats research_query as neutral and isolates advancing resets by execution token", () => {
    const guard = new CoordinatorLoopGuard(new Map(), 2, 4, 2)

    for (let i = 1; i <= 25; i++) {
      expect(guard.beforeTool("ses_main", "exec_1", "research_query", `q_${i}`, `cq_${i}`)).toEqual({
        action: "allow",
        streak: 0,
        crossedSoft: false,
      })
      guard.recordAdvancing("ses_main", "exec_1", "research_query")
    }
    expect(guard.warningFor("ses_main", "exec_1", true)).toBeNull()

    // Interleaved research_query does not reset an active read loop.
    guard.beforeTool("ses_main", "exec_1", "read", "m1", "c1")
    guard.beforeTool("ses_main", "exec_1", "read", "m2", "c2")
    expect(guard.warningFor("ses_main", "exec_1", true)).not.toBeNull()
    guard.beforeTool("ses_main", "exec_1", "research_query", "m3", "c3")
    guard.recordAdvancing("ses_main", "exec_1", "research_query")
    expect(guard.warningFor("ses_main", "exec_1", true)).not.toBeNull()

    // Stale execution token cannot clear a newer execution's streak.
    guard.recordAdvancing("ses_main", "exec_0", "research_propose")
    guard.recordAdvancing("ses_main", undefined, "research_propose")
    expect(guard.warningFor("ses_main", "exec_1", true)).not.toBeNull()

    // Matching execution token clears cleanly.
    guard.recordAdvancing("ses_main", "exec_1", "research_propose")
    expect(guard.warningFor("ses_main", "exec_1", true)).toBeNull()

    // Execution token switch isolates state automatically.
    guard.beforeTool("ses_main", "exec_1", "read", "m4", "c4")
    guard.beforeTool("ses_main", "exec_1", "read", "m5", "c5")
    expect(guard.warningFor("ses_main", "exec_1", true)).not.toBeNull()
    expect(guard.warningFor("ses_main", "exec_2", true)).toBeNull()
    expect(guard.beforeTool("ses_main", "exec_2", "read", "m6", "c6")).toEqual({
      action: "allow",
      streak: 1,
      crossedSoft: false,
    })
  })

  test("tailors warning when research execution is inactive and keeps blockMessage concise", () => {
    const guard = new CoordinatorLoopGuard(new Map(), 1, 2, 2)
    guard.beforeTool("ses_main", "exec_1", "research_note", "m1", "c1")
    const inactiveWarn = guard.warningFor("ses_main", "exec_1", false)
    expect(inactiveWarn).toContain("research execution is not active")
    expect(inactiveWarn).not.toContain("research_propose")

    const msg = guard.blockMessage(2)
    expect(msg).toContain("no file write/edit tools")
    expect(msg).toContain("end this response in plain text")
  })
})
