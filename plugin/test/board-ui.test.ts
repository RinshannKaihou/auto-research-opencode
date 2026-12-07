/**
 * Board data projection tests and structural invariants:
 * - Verifies OpenTUI value imports only appear inside `.tsx` files (OpenCode host requirement).
 * - Verifies 3-view board list flattening for nodes/specialists and publications/knowledge.
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { flattenNodeItems, flattenOutputItems } from "../src/ui/board/model"

function walkTs(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walkTs(full))
    else if (full.endsWith(".ts")) out.push(full)
  }
  return out
}

describe("board views & OpenTUI host safety", () => {
  test("OpenTUI values are never imported from plain .ts files", () => {
    const srcRoot = join(import.meta.dir, "..", "src")
    for (const file of walkTs(srcRoot)) {
      const text = readFileSync(file, "utf8")
      // Allow `import type ... from "@opentui/..."` only; value imports must live in `.tsx`.
      const bad = /^import\s+(?!type\s).*from\s+["']@opentui\//m.test(text)
      expect(bad).toBe(false)
    }
  })

  test("flattenNodeItems nests specialists under their owning node after main", () => {
    const items = flattenNodeItems({
      mainSessionId: "ses_main",
      nodes: [
        {
          id: "X-001",
          generation: 1,
          question: "Test hypothesis",
          parentId: null,
          dependsOn: [],
          routeTag: "r1",
          status: "done",
          workspacePath: "/tmp/w",
          checkpoint: null,
          checkpointVer: 0,
          summary: "ok",
          createdAt: "2026-12-07T00:00:00Z",
          updatedAt: "2026-12-07T00:00:00Z",
          latestTask: {
            id: "T-001",
            nodeId: "X-001",
            sessionId: "ses_n1",
            generation: 1,
            status: "done",
            summary: "ok",
            shellId: null,
            shellCallId: null,
            startedAt: null,
            endedAt: null,
            createdAt: "2026-12-07T00:00:00Z",
          },
          publications: ["pub/P-001"],
          specialists: [
            {
              id: "S-001",
              parentTaskId: "T-001",
              parentSessionId: "ses_n1",
              nodeId: "X-001",
              sessionId: "ses_s1",
              label: "blind-check",
              prompt: "check",
              mode: "blind",
              assignedRefs: ["pub/P-001#report"],
              tools: ["research_read_input"],
              status: "completed",
              exitVerified: true,
              error: null,
              reportSha256: "a".repeat(64),
              reportPreview: "looks solid",
              createdAt: "2026-12-07T00:00:00Z",
              endedAt: "2026-12-07T00:01:00Z",
            },
          ],
        },
      ],
    })
    expect(items.map((i) => `${i.kind}:${i.id}`)).toEqual(["main:main", "node:X-001", "specialist:S-001"])
    expect(items[1]!.sessionId).toBe("ses_n1")
    expect(items[2]!.sessionId).toBe("ses_s1")
  })

  test("flattenOutputItems switches cleanly between publication items and knowledge", () => {
    const view = {
      publications: [
        {
          id: "P-001",
          nodeId: "X-001",
          generation: 1,
          status: "complete" as const,
          summary: "Report",
          title: "Final",
          isDeliverable: true,
          exportedTo: null,
          createdAt: "2026-12-07T00:00:00Z",
          items: [
            { pubId: "P-001", itemId: "report", relPath: "report.md", sha256: "b".repeat(64), bytes: 120, mime: "text/markdown" },
            { pubId: "P-001", itemId: "data", relPath: "data.json", sha256: "c".repeat(64), bytes: 64, mime: "application/json" },
          ],
        },
      ],
      knowledge: [
        {
          id: "K-001",
          rev: 2,
          kind: "claim" as const,
          statement: "B beats A by 20%",
          conditions: "ctx <= 32k",
          evidenceRefs: ["pub/P-001#report"],
          status: "active" as const,
          authorNodeId: "X-001",
          createdAt: "2026-12-07T00:00:00Z",
        },
      ],
    }
    const mats = flattenOutputItems(view, "materials")
    expect(mats.map((m) => m.ref)).toEqual(["pub/P-001#report", "pub/P-001#data"])
    const knows = flattenOutputItems(view, "knowledge")
    expect(knows.map((k) => k.ref)).toEqual(["knowledge/K-001@2"])
  })

  test("detail panes use keyed <Show> and overview opens conclusion.finalRef first", () => {
    const boardDir = join(import.meta.dir, "..", "src", "ui", "board")
    expect(readFileSync(join(boardDir, "Nodes.tsx"), "utf8")).toContain("<Show when={current()} keyed")
    expect(readFileSync(join(boardDir, "Outputs.tsx"), "utf8")).toContain("<Show when={current()} keyed")
    const boardSrc = readFileSync(join(boardDir, "Board.tsx"), "utf8")
    expect(boardSrc).toContain("ov?.conclusion?.finalRef")
    expect(boardSrc).toContain("ov?.project?.deliverableRef")
  })
})
