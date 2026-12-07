import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exportObject, objectPathFor, readObjectSlice, resolveInside, storeBytes } from "../src/core/artifacts"
import { computeBudgetSnapshot } from "../src/core/budget"
import { ResearchLedger } from "../src/core/ledger"
import { SessionRegistry, findLegacyProjectRoot, findProjectRoot } from "../src/core/registry"
import { buildBoardNodes, buildBoardOutputs, buildBoardOverview, queryLedger, readSpecialistInput } from "../src/core/query"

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

      // Fix kBad with consistent check.
      const kBadFixed = ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kBad.id}@1`,
        statement: "Corrected: p95 < 50",
        checks: [{ ref: mRef, path: "/metrics/p95", op: "lt", value: 50 }],
        changeKind: "reword",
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

      // Resolve downstream challenged claims, yet concluding with boundPub (pinning retracted K-001@1) STILL blocks!
      ledger.reviseKnowledge("ses_main", {
        ref: `knowledge/${kGrounded.id}@1`,
        statement: "Re-grounded on clean run",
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

      // Publishing revised clean report unblocks answered conclude cleanly.
      const finalPub = ledger.publish("ses_main", {
        status: "complete",
        summary: "Final verified report",
        knowledgeRefs: [`knowledge/${kGrounded.id}@2`],
        items: [{ itemId: "report", content: "Final verified report after recompute fix" }],
      })
      const done = ledger.conclude("ses_main", {
        summary: "Verified conclusion",
        finalRef: finalPub.ref,
        outcome: "answered",
        gaps: [],
        review: { status: "reviewed", refs: [mRef], limitations: [] },
      })
      expect(done.conclusion.outcome).toBe("answered")
    } finally {
      ledger.close()
    }
  })
})
