/**
 * Board data projection tests and structural invariants:
 * - Verifies OpenTUI value imports only appear inside `.tsx` files (OpenCode host requirement).
 * - Verifies 3-view board list flattening for nodes/specialists and publications/knowledge.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ResearchLedger } from "../src/core/ledger"
import { queryLedger } from "../src/core/query"
import { buildNodeDagView, displayRowForItem, flattenNodeItems, flattenOutputItems, loadMoreReader, loadReaderDocument } from "../src/ui/board/model"

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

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

  test("buildNodeDagView orders diamond DAG topologically, renders branch/merge rails, preserves specialist lanes, and computes upstream/downstream links", () => {
    const mkNode = (id: string, opts: { parentId?: string | null; dependsOn?: string[]; routeTag?: string | null; specs?: string[] } = {}) => ({
      id,
      generation: 1,
      question: `Question for ${id}`,
      parentId: opts.parentId ?? null,
      dependsOn: opts.dependsOn ?? [],
      routeTag: opts.routeTag ?? null,
      status: "done" as const,
      workspacePath: `/tmp/${id}`,
      checkpoint: null,
      checkpointVer: 0,
      summary: null,
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
      latestTask: null,
      publications: [],
      specialists: (opts.specs ?? []).map((sid) => ({
        id: sid,
        parentTaskId: null,
        parentSessionId: "ses_n",
        nodeId: id,
        sessionId: `ses_${sid}`,
        label: sid,
        prompt: "p",
        mode: "research" as const,
        assignedRefs: [],
        tools: ["read"],
        status: "completed" as const,
        exitVerified: true,
        error: null,
        reportSha256: null,
        reportPreview: null,
        createdAt: "2026-12-07T00:00:00Z",
        endedAt: null,
      })),
    })

    // Intentionally pass X-004 BEFORE its dependencies to verify topological sort; include transitive shortcut X-001 -> X-004.
    const dag = buildNodeDagView({
      mainSessionId: "ses_main",
      nodes: [
        mkNode("X-004", { dependsOn: ["X-001", "X-002", "X-003"] }),
        mkNode("X-001", { specs: ["S-001"] }),
        mkNode("X-002", { dependsOn: ["X-001"], routeTag: "A" }),
        mkNode("X-003", { parentId: "X-001", routeTag: "B" }),
      ],
    })

    // Selectable items are topologically ordered: main -> X-001 -> S-001 -> X-002 -> X-003 -> X-004.
    expect(dag.items.map((i) => `${i.kind}:${i.id}`)).toEqual([
      "main:main",
      "node:X-001",
      "specialist:S-001",
      "node:X-002",
      "node:X-003",
      "node:X-004",
    ])
    // Link rows capture the branch split (`╮`) after X-001/S-001 and merge join (`╯`) before X-004.
    const links = dag.rows.filter((r) => r.kind === "link").map((r) => r.rail.trimEnd())
    expect(links).toEqual(["├─╮", "├─╯"])
    expect(dag.railWidth).toBe(3)

    // Specialist S-001 continues X-001's active lane (`│`).
    const s1 = dag.items[2]!
    expect(s1.kind).toBe("specialist")
    if (s1.kind === "specialist") expect(s1.rail.trimEnd()).toBe("│")

    // Transitive reduction keeps rail compact while upstream/downstream retain all explicit links.
    const n1 = dag.items[1]!
    const n4 = dag.items[5]!
    if (n1.kind === "node") expect(n1.downstream.map((d) => d.id)).toEqual(["X-004", "X-002", "X-003"])
    if (n4.kind === "node") expect(n4.upstream.map((u) => u.id)).toEqual(["X-001", "X-002", "X-003"])

    // displayRowForItem accounts for decorative link rows above X-004 (item index 5 => display row index 7).
    expect(displayRowForItem(dag.rows, 5)).toBe(7)

    // Cycle fallback never drops nodes.
    const cyclic = buildNodeDagView({
      mainSessionId: null,
      nodes: [mkNode("X-010", { dependsOn: ["X-011"] }), mkNode("X-011", { dependsOn: ["X-010"] })],
    })
    expect(cyclic.items.map((i) => i.id)).toEqual(["X-010", "X-011"])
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
          knowledgeRefs: ["knowledge/K-001@2"],
          createdAt: "2026-12-07T00:00:00Z",
          items: [
            { pubId: "P-001", itemId: "report", relPath: "report.md", sha256: "b".repeat(64), bytes: 120, mime: "text/markdown", knowledgeRefs: [] },
            { pubId: "P-001", itemId: "data", relPath: "data.json", sha256: "c".repeat(64), bytes: 64, mime: "application/json", knowledgeRefs: [] },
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
          checks: [],
          changeKind: null,
          impactedBy: [],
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
    expect(boardSrc).toContain("loadMoreReader")
    expect(boardSrc).toContain("if (seq !== readerSeq) return")
    expect(boardSrc).toContain("closeReader()")
  })

  test("reader resolves whole-publication final_ref to primary item with siblings and paginates reports longer than 256 KB", async () => {
    const root = mkdtempSync(join(tmpdir(), "ari-v1-board-"))
    tempDirs.push(root)
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Board reader tests", "ses_main", root)
      ledger.startOrResume("ses_main")
      const longTail = "END_OF_LONG_REPORT_MARKER"
      const longBody = `${"A".repeat(306_000)}${longTail}`
      const pub = ledger.publish("ses_main", {
        status: "complete",
        title: "Long multi-item report",
        summary: "Main report + appendix",
        items: [
          { itemId: "report", content: longBody },
          { itemId: "data", content: "col1,col2\n1,2\n" },
        ],
        isDeliverable: true,
      })
      const fetcher = async (ref: string, offset: number, limit: number) => queryLedger(ledger, { ref, offset, limit })

      // P2-6: Opening whole-pub `pub/P-001` resolves to `pub/P-001#report` with real text & siblings list (never blank).
      const doc = await loadReaderDocument(fetcher, `pub/${pub.publication.id}`)
      expect(doc.ref).toBe(`pub/${pub.publication.id}#report`)
      expect(doc.siblings.map((s) => s.ref)).toEqual([
        `pub/${pub.publication.id}#report`,
        `pub/${pub.publication.id}#data`,
      ])
      expect(doc.text.length).toBeGreaterThan(200_000)

      // P2-7: Long report (>256 KB) preserves nextOffset and loads the remainder via loadMoreReader.
      expect(doc.totalBytes).toBe(Buffer.byteLength(longBody, "utf8"))
      expect(doc.nextOffset).not.toBeNull()
      expect(doc.text.endsWith(longTail)).toBe(false)

      const full = await loadMoreReader(fetcher, doc)
      expect(full.nextOffset).toBeNull()
      expect(full.loadedBytes).toBe(full.totalBytes)
      expect(full.text.endsWith(longTail)).toBe(true)
    } finally {
      ledger.close()
    }
  })
})
