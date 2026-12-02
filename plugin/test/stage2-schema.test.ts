import { describe, expect, test } from "bun:test"
import { TOOLS, keepsTool, narrowModeTools } from "../src/tools"
import { parameters } from "../src/schema"

function buildRoleMap(role: "main" | "node_core" | "specialist", opts: { explorationActive: boolean; evidenceContract: boolean }) {
  const specTools = ["read", "glob", "grep", "research_query", "research_read_input"]
  const active: Record<string, { description: string; input: any }> = {}
  for (const tool of TOOLS) {
    if (!keepsTool(tool.name, true, role, specTools)) continue
    active[tool.name] = { description: tool.description, input: parameters(tool.parameters) }
  }
  narrowModeTools(active, { role, ...opts })
  return active
}

function toolBytes(name: string, def: { description: string; input: unknown }): number {
  return JSON.stringify({ name, description: def.description, input_schema: def.input }).length
}

describe("Stage 2 PR-2.1 mode-scoped schema narrowing", () => {
  test("narrows research_query and research_publish in default mode across roles", () => {
    const mainDefault = buildRoleMap("main", { explorationActive: false, evidenceContract: false })
    const queryBytes = toolBytes("research_query", mainDefault.research_query)
    const publishBytes = toolBytes("research_publish", mainDefault.research_publish)

    expect(queryBytes).toBeLessThan(1000)
    expect(publishBytes).toBeLessThan(1200)
    expect(mainDefault.research_query.input.properties.scope_id).toBeUndefined()
    expect(mainDefault.research_query.input.properties.draft_id).toBeUndefined()
    expect(mainDefault.research_query.input.properties.decision_refs).toBeUndefined()
    expect(mainDefault.research_query.input.properties.obligation_id).toBeDefined()
    expect(mainDefault.research_publish.input.properties.draft_id).toBeUndefined()
    expect(mainDefault.research_publish.input.properties.report_item_id).toBeUndefined()

    const nodeCore = buildRoleMap("node_core", { explorationActive: false, evidenceContract: false })
    expect(toolBytes("research_query", nodeCore.research_query)).toBe(queryBytes)
    expect(toolBytes("research_publish", nodeCore.research_publish)).toBe(publishBytes)

    const specialist = buildRoleMap("specialist", { explorationActive: false, evidenceContract: false })
    const specTotal = Object.entries(specialist).reduce((sum, [n, d]) => sum + toolBytes(n, d), 0)
    expect(specTotal).toBeLessThan(1400)
  })

  test("preserves full research_query and research_publish schemas when exploration-v1 or evidence-v1 is active", () => {
    const mainFull = buildRoleMap("main", { explorationActive: true, evidenceContract: true })
    expect(mainFull.research_query.input.properties.scope_id).toBeDefined()
    expect(mainFull.research_query.input.properties.draft_id).toBeDefined()
    expect(mainFull.research_query.input.properties.decision_refs).toBeDefined()
    expect(mainFull.research_publish.input.properties.draft_id).toBeDefined()
    expect(mainFull.research_publish.input.properties.report_item_id).toBeDefined()

    const nodeFull = buildRoleMap("node_core", { explorationActive: true, evidenceContract: true })
    expect(nodeFull.research_query.input.properties.scope_id).toBeDefined()
    expect(nodeFull.research_query.input.properties.refs).toBeDefined()
  })

  test("PR-2.2 removes checkpoint.base, revise preset flags, and adds record status enum", () => {
    const mainDefault = buildRoleMap("main", { explorationActive: false, evidenceContract: false })
    expect(mainDefault.research_checkpoint.input.properties.base).toBeUndefined()
    expect(mainDefault.research_revise.input.properties.preset).toBeUndefined()
    expect(mainDefault.research_revise.input.properties.preserve_sources).toBeUndefined()
    expect(mainDefault.research_revise.input.properties.no_new_evidence).toBeUndefined()
    expect(mainDefault.research_revise.input.properties.invalidates).toBeDefined()
    expect(mainDefault.research_record.input.properties.status.enum).toEqual([
      "proposed", "working", "disputed", "superseded", "retracted",
    ])
    expect(mainDefault.research_relate.input.required).not.toContain("label")
    expect(toolBytes("research_revise", mainDefault.research_revise)).toBeLessThan(1100)
  })

  test("Stage 2 exit gate: per-role default exposed schemas meet byte caps", () => {
    const buildExposed = (role: "main" | "node_core" | "specialist") => {
      const active = buildRoleMap(role, { explorationActive: false, evidenceContract: false })
      if (role === "main") {
        delete active.research_scope
        delete active.research_route
        delete active.research_decide
        delete active.research_prepare_conclusion
        const spec = TOOLS.find((t) => t.name === "research_conclude")!.parameters
        active.research_conclude.input = parameters({
          summary: spec.summary,
          final_ref: spec.final_ref,
          outcome: { ...spec.outcome, required: true },
          gaps: { ...spec.gaps, required: true },
          review: { ...spec.review, required: true },
          export_to: spec.export_to,
        })
      }
      return Object.entries(active).reduce((sum, [n, d]) => sum + toolBytes(n, d), 0)
    }

    expect(buildExposed("main")).toBeLessThanOrEqual(10500)
    expect(buildExposed("node_core")).toBeLessThanOrEqual(10500)
    expect(buildExposed("specialist")).toBeLessThanOrEqual(1400)
  })
})
