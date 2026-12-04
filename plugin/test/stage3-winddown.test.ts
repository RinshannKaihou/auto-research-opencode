import { describe, expect, test } from "bun:test"
import { splitResearchContext } from "../src/context-placement"
import { formatWindDownNote } from "../src/engine"

describe("Stage 3 PR-3.1 wind-down advisory messaging and volatile tail placement", () => {
  test("normal and exhausted phases append zero characters to continuation/wake prompts", () => {
    expect(formatWindDownNote({ runtime_budget: { phase: "normal", remaining_pct: 65 } }, "main")).toBe("")
    expect(formatWindDownNote({ runtime_budget: { phase: "normal", remaining_pct: 65 } }, "node_core")).toBe("")
    expect(formatWindDownNote({ runtime_budget: { phase: "exhausted", remaining_pct: 0 } }, "main")).toBe("")
    expect(formatWindDownNote({}, "main")).toBe("")
  })

  test("wind_down appends role-appropriate concise advice for main and node_core", () => {
    const mainNote = formatWindDownNote(
      { runtime_budget: { phase: "wind_down", remaining_pct: 14.6, wind_down_reasons: ["wall_clock"] } },
      "main",
    )
    expect(mainNote).toContain("收尾保留区（剩余约 15%）")
    expect(mainNote).toContain("export_to")

    const nodeNote = formatWindDownNote(
      { runtime_budget: { phase: "wind_down", remaining_pct: 14.6, wind_down_reasons: ["wall_clock"] } },
      "node_core",
    )
    expect(nodeNote).toContain("收尾保留区（剩余约 15%）")
    expect(nodeNote).toContain("research_finish")
  })

  test("node_core ignores wind_down caused solely by main's own session_turns counter", () => {
    const mainOnlyTurns = {
      runtime_budget: { phase: "wind_down", remaining_pct: 10, wind_down_reasons: ["session_turns"] },
    }
    expect(formatWindDownNote(mainOnlyTurns, "main")).toContain("收尾保留区")
    expect(formatWindDownNote(mainOnlyTurns, "node_core")).toBe("")

    const sharedPlusTurns = {
      runtime_budget: {
        phase: "wind_down",
        remaining_pct: 10,
        wind_down_reasons: ["session_turns", "tokens_observed"],
      },
    }
    expect(formatWindDownNote(sharedPlusTurns, "node_core")).toContain("收尾保留区")
  })

  test("node_core prefers session_runtime_budget over main's runtime_budget across mixed and main-exhausted states", () => {
    const mixed = {
      runtime_budget: { phase: "wind_down", remaining_pct: 5, wind_down_reasons: ["session_turns", "tokens_observed"] },
      session_runtime_budget: {
        available: true,
        phase: "wind_down",
        remaining_pct: 19,
        wind_down_reasons: ["tokens_observed", "session_turns"],
      },
    }
    expect(formatWindDownNote(mixed, "node_core")).toContain("剩余约 19%")
    expect(formatWindDownNote(mixed, "node_core")).not.toContain("5%")

    const mainExhausted = {
      runtime_budget: { phase: "exhausted", remaining_pct: 0, wind_down_reasons: ["session_turns"] },
      session_runtime_budget: {
        available: true,
        phase: "wind_down",
        remaining_pct: 19,
        wind_down_reasons: ["tokens_observed", "session_turns"],
      },
    }
    expect(formatWindDownNote(mainExhausted, "node_core")).toContain("剩余约 19%")

    const nodeOnlyTurns = {
      runtime_budget: { phase: "normal", remaining_pct: 100, wind_down_reasons: [] },
      session_runtime_budget: {
        available: true,
        phase: "wind_down",
        remaining_pct: 20,
        wind_down_reasons: ["session_turns"],
      },
    }
    expect(formatWindDownNote(nodeOnlyTurns, "node_core")).toContain("剩余约 20%")
  })

  test("budget_snapshot and node_specialists remain in volatile tail so static prefixes never invalidate", () => {
    const rendered = [
      "Research context:",
      "## project\n{\"goal\":\"Test\"}",
      "## role_instructions\n\"Coordinate\"",
      "## budget_snapshot\n{\"gen\":500,\"phase\":\"wind_down\",\"remaining_pct\":15.0}",
      "## node_specialists\n[{\"label\":\"audit\",\"mode\":\"blind\",\"ref\":\"spec/S-1\",\"state\":\"completed\"}]",
    ].join("\n\n")
    const parts = splitResearchContext(rendered)
    expect(parts.stable).toContain("## project")
    expect(parts.stable).toContain("## role_instructions")
    expect(parts.stable).not.toContain("budget_snapshot")
    expect(parts.stable).not.toContain("node_specialists")
    expect(parts.volatile).toContain("## budget_snapshot")
    expect(parts.volatile).toContain("## node_specialists")
  })

  test("project_runtime with deliverable_ref stays in volatile tail when budget_snapshot is omitted", () => {
    const rendered = [
      "Research context:",
      "## project\n{\"goal\":\"Test\"}",
      "## role_instructions\n\"Coordinate\"",
      "## project_runtime\n{\"run_state\":\"running\",\"pause_reason\":null,\"deliverable_ref\":\"pub/P-1#report\"}",
    ].join("\n\n")
    const parts = splitResearchContext(rendered)
    expect(parts.stable).toContain("## project")
    expect(parts.stable).toContain("## role_instructions")
    expect(parts.stable).not.toContain("project_runtime")
    expect(parts.stable).not.toContain("deliverable_ref")
    expect(parts.volatile).toContain("## project_runtime")
    expect(parts.volatile).toContain("\"deliverable_ref\":\"pub/P-1#report\"")
  })
})
