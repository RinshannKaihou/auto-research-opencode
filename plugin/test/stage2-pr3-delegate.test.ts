import { describe, expect, test } from "bun:test"
import { TOOLS, keepsTool, narrowModeTools } from "../src/tools"
import { parameters } from "../src/schema"
import { specialistTools, taskText } from "../src/specialists"

describe("Stage 2 PR-2.3 delegate unification & host export_to", () => {
  test("clamps blind tool_scope when research_read_input is present, while rejecting pure forbidden tool_scope", () => {
    expect(
      specialistTools({
        label: "audit",
        question: "Check lemma 1",
        context_mode: "blind",
        tool_scope: ["read", "research_read_input"],
      }),
    ).toEqual(["research_read_input"])

    expect(() =>
      specialistTools({
        label: "escape",
        question: "Try reading workspace",
        context_mode: "blind",
        tool_scope: ["read"],
      }),
    ).toThrow("tool_scope")
  })

  test("taskText fills sensible defaults when optional boilerplate fields are omitted", () => {
    const rendered = taskText({ label: "verify", question: "Check inequality (3)" })
    expect(rendered).toContain("问题：Check inequality (3)")
    expect(rendered).toContain("目的：verify")
    expect(rendered).toContain("交付物：")
    expect(rendered).toContain("完成标准：")
    expect(rendered).toContain("回报要求：")

    // Shorthand S-<hex>#report alias gets research_read_input hint matching backend spec/ canonicalization
    const aliasText = taskText({
      label: "followup",
      question: "Read prior specialist",
      context_mode: "research",
      inputs: ["S-a1b2c3d4e5f67890abcd#report"],
    })
    expect(aliasText).toContain("input-1（S-a1b2c3d4e5f67890abcd#report，用 research_read_input 按编号分段读取）")
  })

  test("hides duplicate research_delegate_batch from node_core schema and exposes export_to on publish/conclude", () => {
    const nodeTools: Record<string, { description: string; input: any }> = {}
    for (const tool of TOOLS) {
      if (!keepsTool(tool.name, true, "node_core", [])) continue
      nodeTools[tool.name] = { description: tool.description, input: parameters(tool.parameters) }
    }
    narrowModeTools(nodeTools, { role: "node_core", explorationActive: false, evidenceContract: false })

    expect(nodeTools.research_delegate_batch).toBeUndefined()
    expect(nodeTools.research_delegate).toBeDefined()
    expect(nodeTools.research_delegate.input.properties.tasks).toBeDefined()
    const delegateBytes = JSON.stringify({
      name: "research_delegate",
      description: nodeTools.research_delegate.description,
      input_schema: nodeTools.research_delegate.input,
    }).length
    expect(delegateBytes).toBeLessThan(1500)

    expect(nodeTools.research_publish.input.properties.export_to).toBeDefined()
    expect(nodeTools.research_publish.input.properties.is_deliverable).toBeDefined()

    const conclude = TOOLS.find((t) => t.name === "research_conclude")!
    expect(conclude.parameters.export_to).toBeDefined()
  })
})
