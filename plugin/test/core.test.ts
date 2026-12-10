import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exportObject, objectPathFor, readObjectSlice, resolveInside, storeBytes } from "../src/core/artifacts"
import { computeBudgetSnapshot } from "../src/core/budget"
import { ResearchLedger } from "../src/core/ledger"
import { SessionRegistry, findLegacyProjectRoot, findProjectRoot, ledgerPathFor } from "../src/core/registry"
import { buildBoardNodes, buildBoardOutputs, buildBoardOverview, buildSessionStatus, queryLedger, readSpecialistInput } from "../src/core/query"

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "ari-v1-core-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("core ledger, artifacts, budget & query", () => {
  test("initializes project, registry, node lifecycle, dependencies, and cold restart", () => {
    const root = makeRoot()
    const reg = new SessionRegistry(join(root, "registry.sqlite3"))
    const ledger = new ResearchLedger(root)
    try {
      const proj = ledger.initProject("Verify A vs B latency", "ses_main", root, { providerID: "p", id: "m" })
      reg.register("ses_main", root, "main")
      expect(proj.state).toBe("idle")
      expect(findProjectRoot(root)).toBe(ledger.root)
      expect(reg.get("ses_main")?.role).toBe("main")

      const started = ledger.startOrResume("ses_main")
      expect(started.mode).toBe("started")
      expect(started.project.state).toBe("running")

      const n1 = ledger.proposeNode("ses_main", { question: "Measure baseline A", routeTag: "route-a" })
      const n2 = ledger.proposeNode("ses_main", { question: "Compare B against A", dependsOn: [n1.id] })
      expect(() => ledger.dispatchNode("ses_main", n2.id)).toThrow(/前置依赖/)

      const d1 = ledger.dispatchNode("ses_main", n1.id)
      expect(d1.task.status).toBe("queued")
      expect(existsSync(d1.node.workspacePath!)).toBe(true)

      const claimed = ledger.claimQueuedTasks(1)
      expect(claimed.map((t) => t.id)).toEqual([d1.task.id])
      ledger.bindTaskSession(d1.task.id, "ses_node_1", root)

      // Cold restart safely pauses running project and tasks without deleting state.
      const cold = ledger.recoverColdRestart()
      expect(cold.pausedProject).toBe(true)
      expect(cold.pausedTasks).toEqual([d1.task.id])
      expect(ledger.getProject()?.state).toBe("paused")

      // Resume restores project and task without resetting budget generation.
      const resumed = ledger.startOrResume("ses_main")
      expect(resumed.mode).toBe("resumed")
      expect(ledger.getTask(d1.task.id)?.status).toBe("running")

      const finished = ledger.finishTask("ses_node_1", { state: "done", summary: "Baseline measured: 12ms" })
      expect(finished.node.status).toBe("done")

      // Dependent node can now dispatch.
      const d2 = ledger.dispatchNode("ses_main", n2.id)
      expect(d2.task.status).toBe("queued")
    } finally {
      ledger.close()
      reg.close()
    }
  })

  test("freezes publications, verifies export_to, prevents path traversal, and slices UTF-8 safely", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Artifact test", "ses_main", root)
      ledger.startOrResume("ses_main")
      const node = ledger.proposeNode("ses_main", { question: "Write report" })
      const { task, node: dispatched } = ledger.dispatchNode("ses_main", node.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(task.id, "ses_n1", root)

      const reportFile = join(dispatched.workspacePath!, "report.md")
      const content = "# 结论\n" + "中文测试内容🎉".repeat(80)
      writeFileSync(reportFile, content, "utf8")

      // Traversal outside workspace must be blocked.
      expect(() => resolveInside(dispatched.workspacePath!, "../../etc/passwd")).toThrow(/escapes/)

      const pub = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Draft ready",
        title: "Report",
        items: [{ itemId: "report", path: "report.md" }],
        isDeliverable: true,
        exportTo: "deliverables/final.md",
      })
      expect(pub.ref).toBe("pub/P-001#report")
      expect(pub.exported?.targetPath).toBe("deliverables/final.md")
      expect(readFileSync(join(root, "deliverables/final.md"), "utf8")).toBe(content)
      expect(ledger.getProject()?.deliverableRef).toBe("pub/P-001#report")

      // Cannot export inside .research/.
      expect(() => exportObject(root, pub.ref, pub.publication.items[0]!.sha256, ".research/hack.md")).toThrow(/Cannot export inside/)

      // UTF-8 safe slicing reconstructs exact string with no broken multibyte chars.
      const sha = pub.publication.items[0]!.sha256
      let offset: number | null = 0
      let rebuilt = ""
      while (offset !== null) {
        const s = readObjectSlice(root, sha, offset, 300)
        rebuilt += s.text
        offset = s.nextOffset
      }
      expect(rebuilt).toBe(content)
    } finally {
      ledger.close()
    }
  })

  test("enforces challenge closure on conclude and blind specialist input isolation", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Epistemic test", "ses_main", root)
      ledger.startOrResume("ses_main")
      const n1 = ledger.proposeNode("ses_main", { question: "Run experiment" })
      const { task } = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(task.id, "ses_n1", root)

      const pub = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Main report",
        items: [{ itemId: "report", content: "Finding: X improves Y by 20%" }],
        isDeliverable: true,
      })
      const k1 = ledger.recordKnowledge("ses_n1", {
        kind: "claim",
        statement: "X improves Y by 20%",
        evidenceRefs: [pub.ref],
      })
      // Challenge marks K-001 as challenged.
      ledger.addRelation("ses_n1", {
        sourceRef: pub.ref,
        targetRef: `knowledge/${k1.id}@1`,
        label: "challenges",
        note: "Counterexample at 64k context",
      })
      expect(ledger.getKnowledge(k1.id)?.status).toBe("challenged")

      // Blind specialist reads input-1 without learning source ref.
      const spec = ledger.createSpecialist("ses_n1", {
        label: "blind-check",
        prompt: "Check report",
        mode: "blind",
        inputs: [pub.ref],
        tools: ["research_read_input"],
        fanoutLimit: 2,
      })
      ledger.bindSpecialistSession(spec.id, "ses_spec_1", root)
      const readRes = readSpecialistInput(ledger, "ses_spec_1", "input-1")
      expect(readRes.text).toContain("Finding: X improves Y")
      expect("ref" in readRes).toBe(false)
      expect("path" in readRes).toBe(false)
      expect("sha256" in readRes).toBe(false)

      ledger.finishSpecialist(spec.id, { status: "completed", exitVerified: true, reportText: "Verified counterexample." })
      ledger.finishTask("ses_n1", { state: "done", summary: "Experiment done" })

      // Conclude as answered must fail while challenge is unresolved.
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Done",
          finalRef: pub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "reviewed", refs: [`spec/${spec.id}`], limitations: [] },
        }),
      ).toThrow(/未处置的异议/)

      // Revising the knowledge clears challenged status, allowing answered conclusion.
      const k1v2 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${k1.id}@1`,
        statement: "X improves Y by 20% up to 32k context",
        reason: "Scoped by counterexample",
      })
      expect(k1v2.rev).toBe(2)
      expect(k1v2.status).toBe("active")

      const concluded = ledger.conclude("ses_main", {
        summary: "Scoped conclusion",
        finalRef: pub.ref,
        outcome: "answered",
        gaps: [],
        review: { status: "reviewed", refs: [`spec/${spec.id}`], limitations: [] },
        exportTo: "answer.md",
      })
      expect(concluded.conclusion.outcome).toBe("answered")
      expect(concluded.exported?.targetPath).toBe("answer.md")
      expect(ledger.getProject()?.state).toBe("concluded")

      // Query & board projections reflect state.
      const overview = buildBoardOverview(ledger)
      expect(overview.conclusion?.outcome).toBe("answered")
      expect(buildBoardNodes(ledger).nodes.length).toBe(1)
      expect(buildBoardOutputs(ledger).publications.length).toBe(1)
      const specRead = queryLedger(ledger, { ref: `spec/${spec.id}` })
      expect(specRead.text).toContain("Verified counterexample.")
    } finally {
      ledger.close()
    }
  })

  test("gates budget_snapshot on active execution limits (v0.2.11 rule) and supports askUser auto-resume", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Budget test", "ses_main", root)
      ledger.startOrResume("ses_main")

      // No execution limits => budget_snapshot must be null even if maxNodes is set.
      ledger.setBudget("ses_main", { maxNodes: 10 }, "node cap only")
      expect(computeBudgetSnapshot(ledger.getBudget())).toBeNull()

      // Active turns limit => snapshot appears and flips to wind_down at 80%.
      ledger.setBudget("ses_main", { maxTurns: 5 }, "turn cap")
      for (let i = 0; i < 4; i++) expect(ledger.reserveTurn().allowed).toBe(true)
      const snap = computeBudgetSnapshot(ledger.getBudget())
      expect(snap?.phase).toBe("wind_down")
      expect(snap?.remainingPct.turns).toBe(20)
      expect(ledger.reserveTurn().allowed).toBe(true)
      expect(ledger.reserveTurn().allowed).toBe(false)

      // Ask user pauses main as awaiting_user; normal reply auto-resumes when running.
      const asked = ledger.askUser("ses_main", "Choose dataset A or B?", ["A", "B"])
      expect(asked.waitingForUser).toBe(true)
      expect(ledger.getSession("ses_main")?.pauseReason).toBe("awaiting_user")
      expect(ledger.recordUserGuidance("ses_main", "Use dataset B").autoResumed).toBe(true)
      expect(ledger.getSession("ses_main")?.pauseReason).toBeNull()

      // Explicit pause must NOT auto-resume on normal user message.
      ledger.pauseProject("user_pause", "ses_main")
      expect(ledger.recordUserGuidance("ses_main", "Just a comment").autoResumed).toBe(false)
      expect(ledger.getProject()?.state).toBe("paused")
    } finally {
      ledger.close()
    }
  })

  test("maxNodes=1 allows executing the first node; seconds set while paused takes effect on resume", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Budget edge cases", "ses_main", root)
      ledger.setBudget("ses_main", { maxNodes: 1 }, "single node cap")
      ledger.startOrResume("ses_main")

      // Proposing 1st node succeeds, 2nd fails; 1st node can STILL reserve turns and run!
      const n1 = ledger.proposeNode("ses_main", { question: "Only node" })
      expect(() => ledger.proposeNode("ses_main", { question: "Second node" })).toThrow(/总节点数已达上限/)
      expect(ledger.reserveTurn().allowed).toBe(true)
      expect(ledger.dispatchNode("ses_main", n1.id).task.status).toBe("queued")

      // Setting seconds while paused must establish deadlineAt upon resume.
      ledger.pauseProject("user_pause", "ses_main")
      ledger.setBudget("ses_main", { maxSeconds: 30 }, "wall cap while paused")
      expect(ledger.getBudget().deadlineAt).toBeNull()
      ledger.startOrResume("ses_main")
      expect(ledger.getBudget().deadlineAt).not.toBeNull()
    } finally {
      ledger.close()
    }
  })

  test("multi-file publish preserves input order, blocks .git & symlinked export parents, and blocks whole-pub challenge bypass", () => {
    const root = makeRoot()
    const outside = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Publish & conclude invariants", "ses_main", root)
      ledger.startOrResume("ses_main")
      const n1 = ledger.proposeNode("ses_main", { question: "Produce report + appendix" })
      const { task } = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(task.id, "ses_n1", root)

      // Publish report BEFORE appendix (alphabetically appendix < report): primary ref & export must stay #report.
      const pub = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Report with appendix",
        items: [
          { itemId: "report", content: "MAIN_REPORT_BODY" },
          { itemId: "appendix", content: "APPENDIX_BODY" },
        ],
        isDeliverable: true,
        exportTo: "out/report.md",
      })
      expect(pub.ref).toBe("pub/P-001#report")
      expect(pub.publication.items.map((i) => i.itemId)).toEqual(["report", "appendix"])
      expect(readFileSync(join(root, "out/report.md"), "utf8")).toBe("MAIN_REPORT_BODY")

      // Export rejects .git and symlinked parent escaping root.
      const sha = pub.publication.items[0]!.sha256
      expect(() => exportObject(root, pub.ref, sha, ".git/hooks/pre-commit")).toThrow(/Cannot export inside/)
      symlinkSync(outside, join(root, "escape-link"))
      expect(() => exportObject(root, pub.ref, sha, "escape-link/nested/stolen.md")).toThrow(/escapes/)
      expect(existsSync(join(outside, "nested/stolen.md"))).toBe(false)

      // Challenging #report blocks answered even when finalRef is passed as whole-pub `pub/P-001`.
      ledger.addRelation("ses_n1", {
        sourceRef: "pub/P-001#appendix",
        targetRef: "pub/P-001#report",
        label: "challenges",
        note: "Flaw in theorem 2",
      })
      ledger.finishTask("ses_n1", { state: "done", summary: "Done" })
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Trying to bypass via pub/P-001",
          finalRef: "pub/P-001",
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/未处置的异议/)
    } finally {
      ledger.close()
    }
  })

  test("reopens existing ledger on Bun 1.3.10, blocks reserved-dir symlink exports, checks all pub items & SHA challenges, and scopes overview to current generation", () => {
    const root = makeRoot()
    mkdirSync(join(root, ".git"), { recursive: true })
    let ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Round 2 core invariants", "ses_main", root)
      ledger.startOrResume("ses_main")
      const n1 = ledger.proposeNode("ses_main", { question: "Gen 1 node" })
      const { task } = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(task.id, "ses_n1", root)

      const pub1 = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Gen 1 report + data",
        items: [
          { itemId: "report", content: "CHALLENGED_REPORT_V1" },
          { itemId: "data", content: "DATA_TABLE_V1" },
        ],
        isDeliverable: true,
      })

      // P1-7: symlink alias pointing to .git or .research MUST be blocked on export.
      const reportSha = pub1.publication.items[0]!.sha256
      symlinkSync(join(root, ".git"), join(root, "git-alias"))
      symlinkSync(join(root, ".research"), join(root, "res-alias"))
      expect(() => exportObject(root, pub1.ref, reportSha, "git-alias/hooks/pre-commit")).toThrow(/Cannot export inside \.git/)
      expect(() => exportObject(root, pub1.ref, reportSha, "res-alias/evil.txt")).toThrow(/Cannot export inside \.research/)
      expect(existsSync(join(root, ".git", "hooks", "pre-commit"))).toBe(false)
      expect(existsSync(join(root, ".research", "evil.txt"))).toBe(false)

      // P2-3: republishing identical challenged bytes under a new pub ID must still block answered conclude.
      ledger.addRelation("ses_n1", {
        sourceRef: "pub/P-001#data",
        targetRef: "pub/P-001#report",
        label: "challenges",
        note: "Needs revision",
      })
      const pub2 = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Identical republish",
        items: [{ itemId: "report", content: "CHALLENGED_REPORT_V1" }],
      })
      ledger.finishTask("ses_n1", { state: "done", summary: "Done" })
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Bypass with republished identical SHA",
          finalRef: pub2.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/未处置的异议/)
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Bypass with whole pub ID",
          finalRef: `pub/${pub2.publication.id}`,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/未处置的异议/)

      // P2-4: whole-pub conclude verifies integrity of EVERY item, not only items[0].
      const pub3 = ledger.publish("ses_main", {
        status: "complete",
        summary: "Revised report + table",
        items: [
          { itemId: "report", content: "REVISED_REPORT_V2" },
          { itemId: "table", content: "UNIQUE_TABLE_V2" },
        ],
      })
      const tablePath = objectPathFor(root, pub3.publication.items[1]!.sha256)
      unlinkSync(tablePath)
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Corrupted secondary item",
          finalRef: `pub/${pub3.publication.id}`,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/Stored object missing/)

      // Conclude Gen 1 cleanly with partial outcome & gap, then reopen Gen 2 and check P2-5 overview generation scoping.
      const pub4 = ledger.publish("ses_main", {
        status: "complete",
        summary: "Gen 1 final",
        items: [{ itemId: "report", content: "GEN1_FINAL" }],
        isDeliverable: true,
      })
      ledger.conclude("ses_main", {
        summary: "Gen 1 concluded",
        finalRef: pub4.ref,
        outcome: "partial",
        gaps: ["GEN1_OLD_GAP"],
        review: { status: "unreviewed", refs: [], limitations: ["none"] },
      })

      // P2-1: closing and reopening with { create: false } must work cleanly on Bun 1.3.10+.
      ledger.close()
      ledger = new ResearchLedger(root, { create: false })
      expect(ledger.getProject()?.state).toBe("concluded")

      // Reopen Gen 2: before any Gen 2 publication exists, overview deliverable must be null (never Gen 1 report).
      ledger.startOrResume("ses_main", { guidance: "Start generation 2" })
      const emptyGen2Ov = buildBoardOverview(ledger)
      expect(emptyGen2Ov.project?.generation).toBe(2)
      expect(emptyGen2Ov.conclusion).toBeNull()
      expect(emptyGen2Ov.deliverable).toBeNull()

      // Nested repo `.git` directory must be rejected by exportObject even below project root.
      mkdirSync(join(root, "workspaces", "X-001", "subrepo", ".git"), { recursive: true })
      expect(() => exportObject(root, pub4.ref, pub4.publication.items[0]!.sha256, "workspaces/X-001/subrepo/.git/config")).toThrow(
        /Cannot export inside \.git/,
      )

      // Active/unverified specialists must block conclude until exit is verified.
      const n2 = ledger.proposeNode("ses_main", { question: "Gen 2 specialist node" })
      const { task: t2 } = ledger.dispatchNode("ses_main", n2.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(t2.id, "ses_n2", root)
      const sp = ledger.createSpecialist("ses_n2", {
        label: "unverified-sp",
        prompt: "check",
        mode: "research",
        inputs: [],
        tools: ["read"],
        fanoutLimit: 2,
      })
      ledger.bindSpecialistSession(sp.id, "ses_sp_u", root)
      ledger.finishSpecialist(sp.id, { status: "unverified", exitVerified: false, error: "still busy" })
      ledger.finishTask("ses_n2", { state: "done", summary: "Node done" })

      const pubGen2 = ledger.publish("ses_main", {
        status: "complete",
        summary: "Gen 2 draft",
        items: [{ itemId: "report", content: "GEN2_REPORT" }],
        isDeliverable: true,
      })
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Trying to conclude while specialist unverified",
          finalRef: pubGen2.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/仍有未核实退出的活跃专家/)
      ledger.markSpecialistExitVerified(sp.id)
      const ov = buildBoardOverview(ledger)
      expect(ov.project?.generation).toBe(2)
      expect(ov.conclusion).toBeNull()
      expect(ov.openGaps).not.toContain("GEN1_OLD_GAP")
      expect(ov.deliverable?.id).toBe(pubGen2.publication.id)
      expect(ov.project?.deliverableRef).toBe(pubGen2.ref)
      expect(
        ledger.conclude("ses_main", {
          summary: "Conclude after specialist exit verified",
          finalRef: pubGen2.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }).conclusion.generation,
      ).toBe(2)
    } finally {
      ledger.close()
    }
  })

  test("S2 legacy ledger detection + A3 field checks + B1 grounded_in vs motivated_by + B2 knowledge_refs + A4 retraction impact propagation", () => {
    // S2: Directory containing v0.2.x `.research/state.sqlite3` must refuse silent v1 ledger creation.
    const legacyDir = makeRoot()
    mkdirSync(join(legacyDir, ".research"), { recursive: true })
    writeFileSync(join(legacyDir, ".research", "state.sqlite3"), "legacy")
    mkdirSync(join(legacyDir, "nested", "dir"), { recursive: true })
    expect(findLegacyProjectRoot(join(legacyDir, "nested", "dir"))).toBeTruthy()
    expect(() => new ResearchLedger(legacyDir)).toThrow(/legacy_ledger_detected|旧版 v0\.2\.x/)
    expect(existsSync(join(legacyDir, ".research", "ledger.sqlite3"))).toBe(false)

    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Verifiable claims v1", "ses_main", root)
      ledger.startOrResume("ses_main")

      // Freeze a JSON metrics artifact and a plain text artifact for A3 field checks.
      const metricsPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Benchmark JSON + notes",
        items: [
          {
            itemId: "metrics",
            content: JSON.stringify({ metrics: { p95: 42.3, ok: true }, "a/b": [10, 20] }),
            mime: "application/json",
          },
          { itemId: "notes", content: "plain text not json", mime: "text/plain" },
        ],
      })
      const mRef = `pub/${metricsPub.publication.id}#metrics`
      const nRef = `pub/${metricsPub.publication.id}#notes`

      // A3: validation rejects non-checkable kinds and invalid tolerance/pointer specs.
      expect(() =>
        ledger.recordKnowledge("ses_main", {
          kind: "hypothesis",
          statement: "Bad kind for checks",
          checks: [{ ref: mRef, path: "/metrics/p95", op: "eq", value: 42.3 }],
        }),
      ).toThrow(/仅 claim \/ observation 支持字段检查/)
      expect(() =>
        ledger.recordKnowledge("ses_main", {
          kind: "claim",
          statement: "Missing tolerance",
          checks: [{ ref: mRef, path: "/metrics/p95", op: "approx", value: 42 }],
        }),
      ).toThrow(/tolerance_required/)
      expect(() =>
        ledger.recordKnowledge("ses_main", {
          kind: "claim",
          statement: "Bad pointer",
          checks: [{ ref: mRef, path: "metrics/p95", op: "eq", value: 42.3 }],
        }),
      ).toThrow(/bad_pointer/)

      // A3: consistent, approx, escaped pointer (~1), inconsistent, and not_checkable verdicts.
      const k1 = ledger.recordKnowledge("ses_main", {
        kind: "claim",
        statement: "p95 latency is ~42ms and flag ok=true",
        evidenceRefs: [mRef],
        checks: [
          { ref: mRef, path: "/metrics/p95", op: "approx", value: 42.0, tolerance: 0.5 },
          { ref: mRef, path: "/metrics/ok", op: "eq", value: true },
          { ref: mRef, path: "/a~1b/1", op: "ge", value: 20 },
          { ref: nRef, path: "/x", op: "eq", value: 1 },
        ],
      })
      expect(k1.checks.map((c) => c.result)).toEqual(["consistent", "consistent", "consistent", "not_checkable"])

      const kBad = ledger.recordKnowledge("ses_main", {
        kind: "observation",
        statement: "Wrongly claims p95 < 10",
        evidenceRefs: [mRef],
        checks: [{ ref: mRef, path: "/metrics/p95", op: "lt", value: 10 }],
      })
      expect(kBad.checks[0]?.result).toBe("inconsistent")

      // Inconsistent active field check must block answered conclude.
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Try conclude with inconsistent check",
          finalRef: mRef,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/字段检查不一致/)

      // Fix kBad with consistent check (substantive correction, not editorial reword).
      const kBadFixed = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kBad.id}@1`,
        statement: "Corrected: p95 < 50",
        checks: [{ ref: mRef, path: "/metrics/p95", op: "lt", value: 50 }],
        changeKind: "correct",
        reason: "fixed typo",
      })
      expect(kBadFixed.checks[0]?.result).toBe("consistent")

      // B1 + A4: grounded_in propagates retraction transitively; motivated_by does NOT propagate!
      const kGrounded = ledger.recordKnowledge("ses_main", {
        kind: "claim",
        statement: "Derived conclusion grounded in K-001",
      })
      const kMotivated = ledger.recordKnowledge("ses_main", {
        kind: "claim",
        statement: "Separate experiment merely motivated by K-001",
      })
      const kHop2 = ledger.recordKnowledge("ses_main", {
        kind: "decision",
        statement: "Decision citing grounded K-003",
        evidenceRefs: [`knowledge/${kGrounded.id}@1`],
      })
      ledger.addRelation("ses_main", {
        sourceRef: `knowledge/${kGrounded.id}@1`,
        targetRef: `knowledge/${k1.id}@1`,
        label: "grounded_in",
      })
      ledger.addRelation("ses_main", {
        sourceRef: `knowledge/${kMotivated.id}@1`,
        targetRef: `knowledge/${k1.id}@1`,
        label: "motivated_by",
      })

      // B2: publish report binding knowledge_refs (unversioned normalized to exact @rev).
      const boundPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Draft bound to K-001 and K-003",
        knowledgeRefs: [`knowledge/${k1.id}`],
        items: [{ itemId: "report", content: "Bound report body", knowledgeRefs: [`knowledge/${kGrounded.id}@1`] }],
      })
      expect(boundPub.publication.knowledgeRefs).toEqual([`knowledge/${k1.id}@1`])
      expect(boundPub.publication.items[0]!.knowledgeRefs).toEqual([`knowledge/${kGrounded.id}@1`])

      // A4 R7 validation: retraction cannot declare affected_scope_mode='none' or non-retract changeKind.
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${k1.id}@1`,
          status: "retracted",
          affectedScopeMode: "none",
          reason: "invalid retract",
        }),
      ).toThrow(/affected_scope_mode='none'/)

      // Retract K-001@1 => K-003 (grounded_in) and K-005 (2-hop) become challenged; K-004 (motivated_by) stays active!
      const retracted = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${k1.id}@1`,
        changeKind: "retract",
        reason: "benchmark contaminated",
      })
      expect(retracted.status).toBe("retracted")
      expect(retracted.changeKind).toBe("retract")
      expect(retracted.affected.knowledge).toContain(`knowledge/${kGrounded.id}@1`)
      expect(retracted.affected.knowledge).toContain(`knowledge/${kHop2.id}@1`)
      expect(retracted.affected.knowledge).not.toContain(`knowledge/${kMotivated.id}@1`)
      expect(retracted.affected.publications).toContain(`pub/${boundPub.publication.id}`)
      expect(ledger.getKnowledge(kGrounded.id)?.status).toBe("challenged")
      expect(ledger.getKnowledge(kGrounded.id)?.impactedBy[0]?.via).toBe("grounded_in")
      expect(ledger.getKnowledge(kHop2.id)?.status).toBe("challenged")
      expect(ledger.getKnowledge(kMotivated.id)?.status).toBe("active")

      // Resolve downstream challenged claims with clean evidence, yet concluding with boundPub (pinning retracted K-001@1) STILL blocks!
      ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kGrounded.id}@1`,
        statement: "Re-grounded on clean run",
        evidenceRefs: [mRef],
        status: "active",
        reason: "re-evaluated",
      })
      ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kHop2.id}@1`,
        statement: "Updated decision",
        evidenceRefs: [`knowledge/${kGrounded.id}@2`],
        status: "active",
        reason: "updated",
      })
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Try conclude with pub pinning retracted K-001@1",
          finalRef: boundPub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/已撤回\/已变更\/受质疑主张/)

      // B1 structured review relation with reviewResult='challenges' also blocks answered conclude!
      const cleanPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Clean report bound to K-003@2",
        knowledgeRefs: [`knowledge/${kGrounded.id}@2`],
        items: [{ itemId: "report", content: "Clean revised report body" }],
      })
      const reviewRel = ledger.addRelation("ses_main", {
        sourceRef: mRef,
        targetRef: cleanPub.ref,
        label: "complements",
        reviewKind: "recompute",
        reviewResult: "challenges",
        limitations: ["single seed"],
        note: "Recompute disagreed",
      })
      expect(reviewRel.reviewKind).toBe("recompute")
      expect(reviewRel.reviewResult).toBe("challenges")
      expect(reviewRel.limitations).toEqual(["single seed"])
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Blocked by review_result=challenges",
          finalRef: cleanPub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "reviewed", refs: [mRef], limitations: [] },
        }),
      ).toThrow(/未处置的异议/)

      // Publishing revised clean report + independent review artifact unblocks answered conclude cleanly.
      const finalPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Final verified report",
        knowledgeRefs: [`knowledge/${kGrounded.id}@2`],
        items: [{ itemId: "report", content: "Final verified report after recompute fix" }],
      })
      const postReviewPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Post-fix verification log",
        items: [{ itemId: "review", content: "Recompute check confirmed clean" }],
      })
      const done = ledger.conclude("ses_main", {
        summary: "Verified conclusion",
        finalRef: finalPub.ref,
        outcome: "answered",
        gaps: [],
        review: { status: "reviewed", refs: [postReviewPub.ref], limitations: [] },
      })
      expect(done.conclusion.outcome).toBe("answered")
    } finally {
      ledger.close()
    }
  })

  test("round-4 core invariants: v1->v2 migration, resolveInside ..foo, correct/none rejection, reword anti-wash & relation roll-forward, not_checkable gate, recordUsage finite, coexistence warning", () => {
    // 1. Schema v1 -> v2 idempotent migration (pre-a2cf522 DB missing the 8 new columns).
    {
      const root = makeRoot()
      mkdirSync(join(root, ".research"), { recursive: true })
      const dbPath = ledgerPathFor(root)
      const legacyV1 = new Database(dbPath, { readwrite: true, create: true })
      legacyV1.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE project (id INTEGER PRIMARY KEY CHECK (id = 1), goal TEXT NOT NULL, state TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1, pause_reason TEXT, pending_question TEXT, pending_options_json TEXT NOT NULL DEFAULT '[]', deliverable_ref TEXT, model_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE sessions (session_id TEXT PRIMARY KEY, role TEXT NOT NULL, node_id TEXT, task_id TEXT, directory TEXT NOT NULL, pause_reason TEXT, waiting_json TEXT NOT NULL DEFAULT '[]', idle_turns INTEGER NOT NULL DEFAULT 0, error_streak INTEGER NOT NULL DEFAULT 0, active_exec TEXT, updated_at TEXT NOT NULL);
        CREATE TABLE nodes (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, question TEXT NOT NULL, parent_id TEXT, depends_on_json TEXT NOT NULL DEFAULT '[]', route_tag TEXT, status TEXT NOT NULL DEFAULT 'open', workspace_path TEXT, checkpoint TEXT, checkpoint_ver INTEGER NOT NULL DEFAULT 0, summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE tasks (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_id TEXT, generation INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT, shell_id TEXT, shell_call_id TEXT, started_at TEXT, ended_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE publications (id TEXT PRIMARY KEY, node_id TEXT, generation INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL, title TEXT, is_deliverable INTEGER NOT NULL DEFAULT 0, exported_to TEXT, created_at TEXT NOT NULL);
        CREATE TABLE publication_items (pub_id TEXT NOT NULL, item_id TEXT NOT NULL, rel_path TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, mime TEXT NOT NULL, PRIMARY KEY (pub_id, item_id));
        CREATE TABLE knowledge (id TEXT NOT NULL, rev INTEGER NOT NULL, kind TEXT NOT NULL, statement TEXT NOT NULL, conditions TEXT, evidence_refs_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', author_node_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (id, rev));
        CREATE TABLE relations (id INTEGER PRIMARY KEY AUTOINCREMENT, source_ref TEXT NOT NULL, target_ref TEXT NOT NULL, label TEXT NOT NULL, note TEXT, author_node_id TEXT, created_at TEXT NOT NULL);
        CREATE TABLE specialists (id TEXT PRIMARY KEY, parent_task_id TEXT, parent_session_id TEXT NOT NULL, node_id TEXT, session_id TEXT, label TEXT NOT NULL, prompt TEXT NOT NULL, mode TEXT NOT NULL, assigned_refs_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, exit_verified INTEGER NOT NULL DEFAULT 0, error TEXT, report_sha256 TEXT, report_preview TEXT, created_at TEXT NOT NULL, ended_at TEXT);
        CREATE TABLE conclusions (generation INTEGER PRIMARY KEY, summary TEXT NOT NULL, final_ref TEXT NOT NULL, outcome TEXT NOT NULL, gaps_json TEXT NOT NULL DEFAULT '[]', review_status TEXT NOT NULL, review_refs_json TEXT NOT NULL DEFAULT '[]', review_limitations_json TEXT NOT NULL DEFAULT '[]', exported_to TEXT, created_at TEXT NOT NULL);
        CREATE TABLE budgets (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL DEFAULT 1, max_turns INTEGER, max_nodes INTEGER, max_seconds INTEGER, max_cost REAL, used_turns INTEGER NOT NULL DEFAULT 0, used_nodes INTEGER NOT NULL DEFAULT 0, used_tokens INTEGER NOT NULL DEFAULT 0, used_cost REAL NOT NULL DEFAULT 0, deadline_at TEXT, updated_at TEXT NOT NULL);
        CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, generation INTEGER NOT NULL, session_id TEXT, node_id TEXT, kind TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
        CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
        INSERT INTO meta VALUES ('schema_version', '1');
        INSERT INTO project VALUES (1, 'Migrated goal', 'idle', 1, NULL, NULL, '[]', NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO budgets VALUES (1, 1, NULL, NULL, NULL, NULL, 0, 0, 0, 0, NULL, '2026-01-01T00:00:00Z');
        INSERT INTO sessions VALUES ('ses_main', 'main', NULL, NULL, '${root.replaceAll("'", "''")}', NULL, '[]', 0, 0, NULL, '2026-01-01T00:00:00Z');
      `)
      legacyV1.close()

      const migrated = new ResearchLedger(root)
      try {
        const ver = migrated.db.query("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }
        expect(ver.value).toBe("2")
        const m = migrated.publish("ses_main", {
          status: "complete",
          summary: "metrics",
          items: [{ itemId: "m", content: '{"x":1}' }],
        })
        const k = migrated.recordKnowledge("ses_main", {
          kind: "claim",
          statement: "x is 1",
          checks: [{ ref: m.ref, path: "/x", op: "eq", value: 1 }],
        })
        expect(k.checks[0]?.result).toBe("consistent")
        const bound = migrated.publish("ses_main", {
          status: "complete",
          summary: "bound",
          knowledgeRefs: [`knowledge/${k.id}@1`],
          items: [{ itemId: "r", content: "ok", knowledgeRefs: [`knowledge/${k.id}@1`] }],
        })
        expect(bound.publication.knowledgeRefs).toEqual([`knowledge/${k.id}@1`])
        const rel = migrated.addRelation("ses_main", {
          sourceRef: m.ref,
          targetRef: `knowledge/${k.id}@1`,
          label: "supports",
          reviewKind: "recompute",
          reviewResult: "supports",
          limitations: ["seed=0"],
        })
        expect(rel.reviewKind).toBe("recompute")
      } finally {
        migrated.close()
      }

      // Unknown schema version rejects cleanly and closes handle.
      const badDb = new Database(dbPath, { readwrite: true, create: false })
      badDb.query("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run()
      badDb.close()
      expect(() => new ResearchLedger(root)).toThrow(/Unsupported ledger schema v99/)
    }

    // 2. resolveInside accepts `..foo.md` inside root while still rejecting `..` and `../escape.md`.
    const root = makeRoot()
    expect(resolveInside(root, "..foo.md")).toContain("..foo.md")
    expect(() => resolveInside(root, "..")).toThrow(/escapes allowed directory/)
    expect(() => resolveInside(root, "../escape.md")).toThrow(/escapes allowed directory/)

    // 3. Gate hardening: correct/none rejected, reword anti-wash + relation roll-forward, not_checkable blocks, recordUsage finite, legacy coexistence warning.
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Gate hardening", "ses_main", root)
      ledger.startOrResume("ses_main")

      // Legacy coexistence warning surfaces in buildSessionStatus without blocking v2 ledger.
      writeFileSync(join(root, ".research", "state.sqlite3"), "legacy")
      expect(buildSessionStatus(ledger, "ses_main").warning).toContain("state.sqlite3")

      // Non-finite recordUsage is ignored safely.
      ledger.recordUsage(Number.NaN, Number.POSITIVE_INFINITY)
      expect(ledger.getBudget().usedTokens).toBe(0)
      expect(ledger.getBudget().usedCost).toBe(0)

      const mPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Metrics",
        items: [{ itemId: "metrics", content: JSON.stringify({ acc: 0.9 }) }],
      })
      const reportPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Final report",
        items: [{ itemId: "report", content: "Report body" }],
      })

      // not_checkable (missing JSON Pointer path) blocks answered conclusion!
      const kNotCheckable = ledger.recordKnowledge("ses_main", {
        kind: "claim",
        statement: "Acc is 0.9",
        checks: [{ ref: mPub.ref, path: "/nonexistent/acc", op: "eq", value: 0.9 }],
      })
      expect(kNotCheckable.checks[0]?.result).toBe("not_checkable")
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Should fail on not_checkable",
          finalRef: reportPub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/not_checkable/)

      // reword cannot modify/drop checks.
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kNotCheckable.id}@1`,
          changeKind: "reword",
          checks: [],
          reason: "try dropping checks via reword",
        }),
      ).toThrow(/reword 仅限措辞调整/)

      // Fixing via correct unblocks.
      ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kNotCheckable.id}@1`,
        statement: "Acc is 0.90",
        changeKind: "correct",
        checks: [{ ref: mPub.ref, path: "/acc", op: "eq", value: 0.9 }],
        reason: "fix pointer",
      })

      // correct / narrow reject affected_scope_mode='none'.
      const kA = ledger.recordKnowledge("ses_main", { kind: "claim", statement: "Base claim A" })
      const kB = ledger.recordKnowledge("ses_main", {
        kind: "claim",
        statement: "Derived B",
        evidenceRefs: [`knowledge/${kA.id}@1`],
      })
      const kC = ledger.recordKnowledge("ses_main", { kind: "claim", statement: "Grounded C" })
      ledger.addRelation("ses_main", {
        sourceRef: `knowledge/${kC.id}@1`,
        targetRef: `knowledge/${kA.id}@1`,
        label: "grounded_in",
      })
      // Reword kC while active BEFORE kA is retracted: grounded_in rolls forward to kC@2!
      const kCv2 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kC.id}@1`,
        statement: "Grounded C (reworded)",
        changeKind: "reword",
        reason: "polish wording",
      })
      expect(kCv2.status).toBe("active")

      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kA.id}@1`,
          statement: "Base claim A fixed",
          changeKind: "correct",
          affectedScopeMode: "none",
          reason: "illegal none on correct",
        }),
      ).toThrow(/affected_scope_mode='none'/)
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kA.id}@1`,
          statement: "Base claim A narrowed",
          changeKind: "narrow",
          affectedScopeMode: "none",
          reason: "illegal none on narrow",
        }),
      ).toThrow(/affected_scope_mode='none'/)

      // Retract kA => challenges BOTH kB@1 AND reworded kC@2!
      const kARetracted = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kA.id}@1`,
        changeKind: "retract",
        reason: "contaminated",
      })
      expect(kARetracted.affected.knowledge).toContain(`knowledge/${kB.id}@1`)
      expect(kARetracted.affected.knowledge).toContain(`knowledge/${kC.id}@2`)

      // Attempting reword on challenged kB@1 and kC@2 MUST NOT wash away challenged or impactedBy!
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kB.id}@1`,
          statement: "Derived B reworded",
          changeKind: "reword",
          status: "active",
          reason: "try wash",
        }),
      ).toThrow(/reword 不能解除 challenged/)
      const kBv2 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kB.id}@1`,
        statement: "Derived B reworded",
        changeKind: "reword",
        reason: "polish while challenged",
      })
      expect(kBv2.status).toBe("challenged")
      expect(kBv2.impactedBy.length).toBeGreaterThan(0)

      // No-op correct on challenged kC@2 is rejected.
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kC.id}@2`,
          changeKind: "correct",
          reason: "rubber stamp",
        }),
      ).toThrow(/必须包含实质性/)

      // Correcting kB@2 while STILL citing retracted kA@1 in evidenceRefs stays challenged!
      const kBv3 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kB.id}@2`,
        statement: "Derived B edited without replacing retracted evidence",
        changeKind: "correct",
        reason: "still cites kA@1",
      })
      expect(kBv3.status).toBe("challenged")
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Blocked while reworded/stale challenges remain",
          finalRef: reportPub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "unreviewed", refs: [], limitations: ["none"] },
        }),
      ).toThrow(/未处置的异议/)

      // Legitimate substantive correction replacing evidence resolves both => conclude succeeds (no deadlock!).
      const kBv4 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kB.id}@3`,
        statement: "Derived B re-verified on clean metrics",
        evidenceRefs: [mPub.ref],
        changeKind: "correct",
        reason: "re-verified independently",
      })
      expect(kBv4.status).toBe("active")
      const kCv3 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kC.id}@2`,
        statement: "Grounded C re-verified on clean metrics",
        evidenceRefs: [mPub.ref],
        changeKind: "correct",
        reason: "re-verified independently",
      })
      expect(kCv3.status).toBe("active")
      const ok = ledger.conclude("ses_main", {
        summary: "Clean after genuine fixes",
        finalRef: reportPub.ref,
        outcome: "answered",
        gaps: [],
        review: { status: "unreviewed", refs: [], limitations: ["none"] },
      })
      expect(ok.conclusion.outcome).toBe("answered")
    } finally {
      ledger.close()
    }
  })

  test("round-5 invariants: checks:[] / subset drop blocked, correct/narrow relation roll-forward, drop-evidence challenge launder blocked + impactedBy preserved, setBudget validation, >200 relations pagination, FULL/30000 pragmas", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      // PRAGMAs aligned with v0.2.11 conservative durability & contention tolerance.
      const timeoutRow = ledger.db.query("PRAGMA busy_timeout").get() as { timeout?: number; busy_timeout?: number }
      const syncRow = ledger.db.query("PRAGMA synchronous").get() as { synchronous: number }
      expect(timeoutRow.timeout ?? timeoutRow.busy_timeout).toBe(30000)
      expect(syncRow.synchronous).toBe(2) // FULL

      ledger.initProject("Round-5 gate invariants", "ses_main", root)
      ledger.startOrResume("ses_main")

      // setBudget rejects NaN, Infinity, non-positive, and fractional integer limits without clobbering existing cap.
      ledger.setBudget("ses_main", { maxTurns: 20, maxCost: 5.5 }, "valid baseline")
      expect(() => ledger.setBudget("ses_main", { maxTurns: Number.NaN }, "nan")).toThrow(/正有限数/)
      expect(() => ledger.setBudget("ses_main", { maxCost: Number.POSITIVE_INFINITY }, "inf")).toThrow(/正有限数/)
      expect(() => ledger.setBudget("ses_main", { maxSeconds: -1 }, "neg")).toThrow(/正有限数/)
      expect(() => ledger.setBudget("ses_main", { maxNodes: 1.5 }, "frac")).toThrow(/正整数/)
      expect(() => ledger.setBudget("ses_main", { maxTurns: 0 }, "zero")).toThrow(/正有限数/)
      expect(ledger.getBudget().maxTurns).toBe(20)
      expect(ledger.getBudget().maxCost).toBe(5.5)
      ledger.setBudget("ses_main", { maxTurns: null }, "clear turns")
      expect(ledger.getBudget().maxTurns).toBeNull()

      const mPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Metrics",
        items: [{ itemId: "metrics", content: JSON.stringify({ p50: 10, p95: 42 }) }],
      })
      const reportPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Final report",
        items: [{ itemId: "report", content: "Clean final report" }],
      })

      // 1. checks:[] and subset-dropping of failed checks are BOTH rejected; genuine check fix succeeds.
      const goodCheck = { ref: mPub.ref, path: "/p50", op: "eq" as const, value: 10 }
      const badCheck = { ref: mPub.ref, path: "/p95", op: "lt" as const, value: 20 }
      const kFail = ledger.recordKnowledge("ses_main", {
        kind: "claim",
        statement: "p50=10 and p95<20",
        evidenceRefs: [mPub.ref],
        checks: [goodCheck, badCheck],
      })
      expect(kFail.checks[1]?.result).toBe("inconsistent")
      // Caller cannot move a claim out of active/challenged scans by setting status='superseded' or an unknown status.
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kFail.id}@1`,
          status: "superseded",
          reason: "try laundering via superseded",
        }),
      ).toThrow(/superseded 是内部版本更替标记/)
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kFail.id}@1`,
          status: "archived" as any,
          reason: "bogus status",
        }),
      ).toThrow(/非法知识状态/)
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kFail.id}@1`,
          checks: [],
          reason: "try laundering via empty checks",
        }),
      ).toThrow(/不能传空 checks: \[\]/)
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kFail.id}@1`,
          changeKind: "correct",
          checks: [goodCheck],
          reason: "try laundering by dropping only the failing check",
        }),
      ).toThrow(/不能仅删除失败检查/)
      const kFailFixed = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kFail.id}@1`,
        statement: "p50=10 and p95<50",
        changeKind: "correct",
        checks: [goodCheck, { ref: mPub.ref, path: "/p95", op: "lt", value: 50 }],
        reason: "corrected p95 bound",
      })
      expect(kFailFixed.checks.every((c) => c.result === "consistent")).toBe(true)

      // 2. Default/correct revision rolls forward outgoing grounded_in so later retraction still propagates!
      const kBase = ledger.recordKnowledge("ses_main", { kind: "claim", statement: "Base finding" })
      const kDerived = ledger.recordKnowledge("ses_main", { kind: "claim", statement: "Derived claim" })
      ledger.addRelation("ses_main", {
        sourceRef: `knowledge/${kDerived.id}@1`,
        targetRef: `knowledge/${kBase.id}@1`,
        label: "grounded_in",
      })
      const kDerivedV2 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kDerived.id}@1`,
        statement: "Derived claim refined",
        changeKind: "correct",
        reason: "tighten phrasing & scope",
      })
      expect(kDerivedV2.rev).toBe(2)

      const kBaseRetracted = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kBase.id}@1`,
        changeKind: "retract",
        reason: "base invalidated",
      })
      expect(kBaseRetracted.affected.knowledge).toContain(`knowledge/${kDerived.id}@2`)
      expect(ledger.getKnowledge(kDerived.id)?.status).toBe("challenged")

      // 3. Challenged cannot be cleared by dropping evidenceRefs: [] or passing a fake ref; genuine replacement preserves impactedBy audit trail.
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kDerived.id}@2`,
          statement: "Derived restated without evidence",
          evidenceRefs: [],
          changeKind: "correct",
          reason: "drop evidence",
        }),
      ).toThrow(/至少一条有效的 evidence_refs/)
      expect(() =>
        ledger.reviseKnowledge("ses_main", {
          ref: `knowledge/${kDerived.id}@2`,
          statement: "Derived restated with fake evidence",
          evidenceRefs: ["pub/P-999#missing"],
          changeKind: "correct",
          reason: "fake ref",
        }),
      ).toThrow(/必须指向已存在的有效引用/)

      const kDerivedV3 = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kDerived.id}@2`,
        statement: "Derived re-verified on clean metrics",
        evidenceRefs: [mPub.ref],
        changeKind: "correct",
        reason: "re-verified independently",
      })
      expect(kDerivedV3.status).toBe("active")
      expect(kDerivedV3.impactedBy.some((t) => t.from === `knowledge/${kBase.id}@2`)).toBe(true)

      // 4. Relations query paginates cleanly past 200 items with accurate total.
      for (let i = 0; i < 210; i++) {
        ledger.addRelation("ses_main", {
          sourceRef: mPub.ref,
          targetRef: reportPub.ref,
          label: "complements",
          note: `rel-${i}`,
        })
      }
      const page2 = queryLedger(ledger, { collection: "relations", offset: 200, limit: 20 }) as any
      expect(page2.total).toBeGreaterThanOrEqual(212)
      expect(page2.items.length).toBeGreaterThanOrEqual(12)

      // Conclude succeeds cleanly once genuine fix is recorded.
      const done = ledger.conclude("ses_main", {
        summary: "Clean after round-5 fixes",
        finalRef: reportPub.ref,
        outcome: "answered",
        gaps: [],
        review: { status: "unreviewed", refs: [], limitations: ["none"] },
      })
      expect(done.conclusion.outcome).toBe("answered")
    } finally {
      ledger.close()
    }
  })

  test("P1-2 conclude review gate & P1-3 Plan A node lineage enforcement across waves and generations", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("Lineage & conclude review gates", "ses_main", root)
      ledger.startOrResume("ses_main")

      // Wave 1: parallel roots require no parent_id, depends_on, or root=true.
      const n1 = ledger.proposeNode("ses_main", { question: "Route A" })
      const n2 = ledger.proposeNode("ses_main", { question: "Route B" })
      expect(n1.parentId).toBeNull()
      expect(n2.parentId).toBeNull()

      const d1 = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(d1.task.id, "ses_n1", root)
      const nodePub = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Route A draft",
        items: [{ itemId: "answer", content: "NODE_AUTHORED_BODY" }],
      })
      const incSpec = ledger.createSpecialist("ses_n1", {
        label: "failed-spec",
        prompt: "check",
        mode: "blind",
        inputs: [nodePub.ref],
        tools: ["research_read_input"],
        fanoutLimit: 2,
      })
      ledger.finishSpecialist(incSpec.id, { status: "incomplete", exitVerified: true, error: "timed out", reportText: "partial" })
      const okSpec = ledger.createSpecialist("ses_n1", {
        label: "blind-audit",
        prompt: "audit",
        mode: "blind",
        inputs: [nodePub.ref],
        tools: ["research_read_input"],
        fanoutLimit: 2,
      })
      ledger.finishSpecialist(okSpec.id, { status: "completed", exitVerified: true, reportText: "Verified solid." })
      ledger.finishTask("ses_n1", { state: "blocked", summary: "Blocked on lemma 2" })

      // Once any node in current generation finishes (even blocked/failed), bare proposeNode is rejected.
      expect(() => ledger.proposeNode("ses_main", { question: "Unlinked follow-up" })).toThrow(/parent_id|depends_on|root=true/)

      // Attaching via parent_id to a blocked node succeeds AND dispatches without blocking!
      const nFix = ledger.proposeNode("ses_main", { question: "Repair blocked lemma 2", parentId: n1.id })
      expect(nFix.parentId).toBe(n1.id)
      const propEvent = ledger.listEvents(10, "node.proposed").find((e) => e.nodeId === nFix.id)
      expect(propEvent?.payload.parentId).toBe(n1.id)
      const dFix = ledger.dispatchNode("ses_main", nFix.id)
      expect(dFix.task.status).toBe("queued")
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(dFix.task.id, "ses_nfix", root)
      ledger.finishTask("ses_nfix", { state: "done", summary: "Fixed" })

      // Explicit root=true opens a new independent branch after wave 1.
      const nRoot2 = ledger.proposeNode("ses_main", { question: "Independent route C", root: true })
      expect(nRoot2.parentId).toBeNull()

      // P1-2: Main-authored novel inline synthesis citing earlier reviews cannot claim review.status='reviewed'.
      const mainInline = ledger.publish("ses_main", {
        status: "complete",
        summary: "Main inline synthesis",
        items: [{ itemId: "answer", content: "BRAND_NEW_MAIN_INLINE_TEXT" }],
      })
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Premature reviewed on main inline",
          finalRef: mainInline.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "reviewed", refs: [`spec/${okSpec.id}`], limitations: [] },
        }),
      ).toThrow(/主协调直接新写的未复核成稿/)

      // Self-referential pub or incomplete-only specialist cannot satisfy review.status='reviewed'.
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Self-ref review",
          finalRef: nodePub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "reviewed", refs: [nodePub.ref], limitations: [] },
        }),
      ).toThrow(/独立的审阅产物/)
      expect(() =>
        ledger.conclude("ses_main", {
          summary: "Incomplete specialist only",
          finalRef: nodePub.ref,
          outcome: "answered",
          gaps: [],
          review: { status: "reviewed", refs: [`spec/${incSpec.id}`], limitations: [] },
        }),
      ).toThrow(/独立的审阅产物/)

      // Honest partial conclusion on mainInline is allowed (test via transaction check or conclude with byte-identical main republish).
      const mainDup = ledger.publish("ses_main", {
        status: "complete",
        summary: "Byte-identical republish of node artifact",
        items: [{ itemId: "answer", content: "NODE_AUTHORED_BODY" }],
        isDeliverable: true,
      })
      const doneGen1 = ledger.conclude("ses_main", {
        summary: "Concluded with reviewed node bytes",
        finalRef: mainDup.ref,
        outcome: "answered",
        gaps: [],
        review: { status: "reviewed", refs: [`spec/${okSpec.id}`], limitations: [] },
      })
      expect(doneGen1.conclusion.outcome).toBe("answered")

      // Generation 2 starts a fresh wave 1: bare root proposeNode succeeds again!
      ledger.startOrResume("ses_main", { guidance: "Start gen 2" })
      const gen2Root = ledger.proposeNode("ses_main", { question: "Gen 2 wave 1 root" })
      expect(gen2Root.generation).toBe(2)
      expect(gen2Root.parentId).toBeNull()
    } finally {
      ledger.close()
    }
  })

  test("P3 node artifact staging (copy_to) and publish workspace-prefix normalization enforce strict isolation", () => {
    const root = makeRoot()
    const ledger = new ResearchLedger(root)
    try {
      ledger.initProject("P3 staging & publish paths", "ses_main", root)
      ledger.startOrResume("ses_main")

      const n1 = ledger.proposeNode("ses_main", { question: "Author initial deliverable" })
      const d1 = ledger.dispatchNode("ses_main", n1.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(d1.task.id, "ses_n1", root)
      const draftBody = "# Solution\n\nComplete UTF-8 proof body with 中文 and math $\\alpha + \\beta$.\n"
      writeFileSync(join(d1.node.workspacePath!, "answer.md"), draftBody, "utf8")
      // Node passes project-root-style `workspaces/X-001/answer.md` to publish -> normalized cleanly!
      const pub1 = ledger.publish("ses_n1", {
        status: "complete",
        summary: "Initial deliverable",
        items: [{ itemId: "answer", path: `workspaces/${n1.id}/answer.md` }],
        isDeliverable: true,
        exportTo: "answer.md",
      })
      expect(pub1.publication.items[0]?.relPath).toBe("answer.md")
      expect(readFileSync(join(root, "answer.md"), "utf8")).toBe(draftBody)
      // Specialist report can also be staged later.
      const spec = ledger.createSpecialist("ses_n1", {
        label: "audit",
        prompt: "Check proof",
        mode: "blind",
        inputs: [pub1.ref],
        tools: ["research_read_input"],
        fanoutLimit: 3,
      })
      ledger.finishSpecialist(spec.id, { status: "completed", exitVerified: true, reportText: "Referee report text" })
      ledger.finishTask("ses_n1", { state: "done", summary: "Published v1" })

      // Wave 2 revision node stages upstream deliverable byte-for-byte without manual transcription.
      const n2 = ledger.proposeNode("ses_main", { question: "Targeted revision", parentId: n1.id })
      const d2 = ledger.dispatchNode("ses_main", n2.id)
      ledger.claimQueuedTasks(1)
      ledger.bindTaskSession(d2.task.id, "ses_n2", root)

      const staged = ledger.stageToNodeWorkspace("ses_n2", pub1.ref, "answer.md")
      expect(staged.ref).toBe(pub1.ref)
      expect(staged.workspacePath).toBe("answer.md")
      expect(staged.path).toBe(`workspaces/${n2.id}/answer.md`)
      expect(staged.sha256).toBe(pub1.publication.items[0]!.sha256)
      expect(staged.bytes).toBe(Buffer.byteLength(draftBody, "utf8"))
      expect(readFileSync(join(root, staged.path), "utf8")).toBe(draftBody)

      // Leading own `workspaces/<nodeId>/` prefix on copy_to normalizes (never nests workspaces/X-002/workspaces/X-002).
      const stagedNested = ledger.stageToNodeWorkspace("ses_n2", `spec/${spec.id}`, `workspaces/${n2.id}/refs/audit.md`)
      expect(stagedNested.workspacePath).toBe("refs/audit.md")
      expect(stagedNested.path).toBe(`workspaces/${n2.id}/refs/audit.md`)
      expect(existsSync(join(d2.node.workspacePath!, "workspaces"))).toBe(false)
      expect(readFileSync(join(root, stagedNested.path), "utf8")).toBe("Referee report text")

      // Whole pub ref (without #item) resolves primary item.
      const stagedPrimary = ledger.stageToNodeWorkspace("ses_n2", `pub/${pub1.publication.id}`, "primary_copy.md")
      expect(stagedPrimary.ref).toBe(pub1.ref)
      expect(stagedPrimary.sha256).toBe(pub1.publication.items[0]!.sha256)

      // Security & role gates on copy_to:
      expect(() => ledger.stageToNodeWorkspace("ses_main", pub1.ref, "answer.md")).toThrow(/仅节点执行会话/)
      ledger.bindSpecialistSession(spec.id, "ses_spec_ro", root)
      expect(() => ledger.stageToNodeWorkspace("ses_spec_ro", pub1.ref, "answer.md")).toThrow(/仅节点执行会话/)
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, "../X-001/answer.md")).toThrow(/escapes allowed directory/)
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, `workspaces/${n1.id}/answer.md`)).toThrow(/must stay inside/)
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, join(root, "answer.md"))).toThrow(/must be a relative path/)
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, ".git/hook")).toThrow(/\.git/)
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, ".research/x")).toThrow(/\.research/)
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, "refs")).toThrow(/directory/)
      symlinkSync(join(root, "answer.md"), join(d2.node.workspacePath!, "link.md"))
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, "link.md")).toThrow(/symlink/i)
      symlinkSync(join(d2.node.workspacePath!, "missing_target.md"), join(d2.node.workspacePath!, "dangling.md"))
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, "dangling.md")).toThrow(/symlink/i)
      const k1 = ledger.recordKnowledge("ses_n2", { kind: "claim", statement: "test" })
      expect(() => ledger.stageToNodeWorkspace("ses_n2", `knowledge/${k1.id}@1`, "k.md")).toThrow(/不是文件对象/)

      // publish() security preserved + actionable copy_to hint on missing/escaping node paths:
      expect(() =>
        ledger.publish("ses_n2", {
          status: "complete",
          summary: "Escape via prefix + ..",
          items: [{ itemId: "a", path: `workspaces/${n2.id}/../../answer.md` }],
        }),
      ).toThrow(/research_query\(ref="pub\/P-xxx#item", copy_to="<file>"\)/)
      expect(() =>
        ledger.publish("ses_n2", {
          status: "complete",
          summary: "Other node workspace",
          items: [{ itemId: "a", path: `workspaces/${n1.id}/answer.md` }],
        }),
      ).toThrow(/copy_to="<file>"/)

      // Finished node or paused project cannot stage files.
      ledger.finishTask("ses_n2", { state: "done", summary: "Done" })
      expect(() => ledger.stageToNodeWorkspace("ses_n2", pub1.ref, "after_finish.md")).toThrow(/已结束/)
    } finally {
      ledger.close()
    }
  })
})
