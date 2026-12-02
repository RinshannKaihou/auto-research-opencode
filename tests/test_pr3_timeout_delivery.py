"""PR-3 Task 1.7: Usage breakdown, compaction budget view, and honest timeout best-checkpoint delivery."""
from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta, timezone

from auto_research.native_store import NativeStore
from auto_research.service import NativeService


def _call(service: NativeService, session_id: str, method: str, op_id: str, **kwargs):
    resp = service.handle(
        {
            "transport_id": op_id,
            "operation_id": op_id,
            "host_id": "opencode",
            "session_id": session_id,
            "method": method,
            **kwargs,
        }
    )
    assert resp["ok"], resp
    return resp["value"]


def test_timeout_best_checkpoint_delivery_is_honest_and_never_forges_conclusion(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Timeout delivery test")
    _call(service, "ses_main", "runtime_budget_set", "bud-1", limits={"max_wall_seconds": 60}, reason="Wall cap")
    _call(service, "ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-m", node_id=None, role="planner", mode="auto")

    # Publish a complete deliverable and attach an unresolved challenge.
    answer_text = "# Complete Best Draft\nTheorem 1 holds under bounded variance.\n"
    (root / "draft_answer.md").write_text(answer_text, encoding="utf-8")
    pub = _call(
        service,
        "ses_main",
        "publish",
        "pub-1",
        status="complete",
        summary="Best deliverable so far",
        gaps=["Pending final cross-check"],
        items=[{"item_id": "final-report", "kind": "report", "source_path": "draft_answer.md"}],
    )
    target_ref = f"pub/{pub['publication_id']}#final-report"
    expected_sha = hashlib.sha256(answer_text.encode("utf-8")).hexdigest()

    (root / "critique.md").write_text("Gap in Lemma 3 constant.", encoding="utf-8")
    pub_crit = _call(
        service,
        "ses_main",
        "publish",
        "pub-crit",
        status="partial",
        summary="Critique",
        gaps=[],
        items=[{"item_id": "crit", "kind": "report", "source_path": "critique.md"}],
    )
    _call(service, "ses_main", "review_scope_set", "sc-1", refs=[target_ref], reason="Review draft")
    ob = next(o for o in _call(service, "ses_main", "query", "q-ob", collection="review_obligations")["items"] if o["target_ref"] == target_ref)
    _call(
        service,
        "ses_main",
        "relate",
        "rel-ch",
        contract_version="r2-v1",
        source_ref=f"pub/{pub_crit['publication_id']}#crit",
        target_ref=target_ref,
        label="reviews",
        note="Lemma 3 constant needs tightening",
        obligation_id=ob["obligation_id"],
        result="challenges",
        complete=True,
    )

    # Queue an unfinished task and record compaction + primary usage.
    node = _call(service, "ses_main", "propose", "prop-1", question="Follow-up", why_now="w", plan="p", root_reason="r")
    _call(service, "ses_main", "workflow", "task-1", action="task", fields={"node_id": node["node_id"]})
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "u-step-start",
        fields={"phase": "started", "source_key": "step:ses_main:m1", "model": {"id": "m", "providerID": "p"}},
    )
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "u-step",
        fields={
            "phase": "completed",
            "source_key": "step:ses_main:m1",
            "tokens": {"input": 1000, "output": 300, "reasoning": 200, "cache": {"read": 9000, "write": 0}},
            "cost": 0.05,
        },
    )
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "u-comp-start",
        fields={"phase": "started", "source_key": "aux:ses_main:compaction:1", "kind": "compaction", "model": {"id": "m", "providerID": "p"}},
    )
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "u-comp-end",
        fields={
            "phase": "completed",
            "source_key": "aux-agg:ev1",
            "request_key": "aux:ses_main:compaction:1",
            "kind": "compaction",
            "tokens": {"input": 4000, "output": 100, "reasoning": 0, "cache": {"read": 1000, "write": 0}},
            "cost": 0.02,
        },
    )

    # Verify usage breakdown and compact main budget_snapshot BEFORE expiration.
    status = _call(service, "ses_main", "runtime_budget_status", "bstat")
    ub = status["usage_breakdown"]
    assert ub["input_uncached"] == 5000
    assert ub["output_gen"] == 600
    assert ub["cache_read"] == 10000
    assert ub["compaction_tokens"] == 5100
    assert ub["unknown_aux_count"] == 0
    assert status["remaining_wall_seconds"] is not None

    store = NativeStore(root)
    ctx = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"]
    assert "## budget_snapshot" in ctx
    snap_line = ctx.split("## budget_snapshot\n", 1)[1].splitlines()[0]
    snap = json.loads(snap_line)
    assert snap["compaction"] == 5100
    assert snap["gen"] == 600
    assert snap["uncached_in"] == 5000
    assert snap["cache_hit_pct"] == 66.7

    # Explicitly register the project's deliverable ref; then publish a later "complete" checklist
    # to prove the later intermediate review checklist CANNOT hijack the explicit project deliverable.
    store = NativeStore(root)
    store.set_project_deliverable(target_ref, "set-deliv-1")
    (root / "checklist.md").write_text("Checklist only", encoding="utf-8")
    _call(
        service,
        "ses_main",
        "publish",
        "pub-checklist",
        status="complete",
        summary="Review checklist complete",
        gaps=[],
        items=[{"item_id": "checklist", "kind": "report", "source_path": "checklist.md"}],
    )

    # Configure safe timeout_export_path (non-clobbering) and expire deadline.
    with store._connection() as db:
        cfg = store._project(db)["config"]
        cfg["timeout_export_path"] = "answer.md"
        store._set_project_config(db, cfg)
        past = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
        db.execute("UPDATE runtime_budgets SET deadline_at=? WHERE generation=0", (past,))

    stopped = _call(service, "ses_main", "runtime_budget_stop", "bstop-1")
    assert stopped["stopped"] is True
    td = stopped["timeout_delivery"]
    assert td["status"] == "timeout"
    assert td["formal_concluded"] is False
    assert td["best_deliverable_ref"] == target_ref
    assert td["best_deliverable_sha256"] == expected_sha
    assert td["deliverable_source"] == "project_config"
    assert td["exported_path"] == "answer.md"
    assert len(td["candidate_materials"]) >= 2
    assert len(td["unresolved_challenges"]) == 1
    assert "Lemma 3 constant" in td["unresolved_challenges"][0]["reason"]
    assert len(td["incomplete_tasks"]) == 1

    # Exported file matches exact SHA-256 of the designated deliverable (NOT "Checklist only").
    assert (root / "answer.md").read_text("utf-8") == answer_text
    manifest = json.loads((root / ".research" / "timeout_delivery.json").read_text("utf-8"))
    assert manifest == td

    # Crucial honesty invariant: NEVER fake project_conclusions or complete state!
    with store._read() as db:
        run_state = db.execute("SELECT state FROM workflow_project WHERE id=1").fetchone()[0]
        assert run_state == "paused"
        conclusions = db.execute("SELECT COUNT(*) FROM project_conclusions").fetchone()[0]
        assert conclusions == 0


def test_timeout_delivery_never_clobbers_existing_workspace_file(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Non-clobber test")
    _call(service, "ses_main", "runtime_budget_set", "bud-1", limits={"max_wall_seconds": 60}, reason="Wall cap")
    _call(service, "ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-m", node_id=None, role="planner", mode="auto")

    (root / "v1.md").write_text("older published version", encoding="utf-8")
    pub = _call(service, "ses_main", "publish", "pub-1", status="complete", summary="v1", gaps=[], items=[{"item_id": "r", "kind": "report", "source_path": "v1.md"}])
    # Newer unsaved workspace answer already exists on disk!
    (root / "answer.md").write_text("newer local draft that must not be overwritten", encoding="utf-8")

    store = NativeStore(root)
    store.set_project_deliverable(f"pub/{pub['publication_id']}#r", "set-deliv-nc")
    with store._connection() as db:
        cfg = store._project(db)["config"]
        cfg["timeout_export_path"] = "answer.md"
        store._set_project_config(db, cfg)
        past = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
        db.execute("UPDATE runtime_budgets SET deadline_at=? WHERE generation=0", (past,))

    stopped = _call(service, "ses_main", "runtime_budget_stop", "bstop-nc")
    assert stopped["stopped"] is True
    assert stopped["timeout_delivery"]["exported_path"] is None
    assert "already exists" in stopped["timeout_delivery"]["export_error"]
    assert stopped["timeout_delivery"]["existing_target_workspace"]["path"] == "answer.md"
    assert (root / "answer.md").read_text("utf-8") == "newer local draft that must not be overwritten"


def test_timeout_without_explicit_deliverable_never_exports_intermediate_script_or_checklist(tmp_path):
    """PR-3 P1 #4: Without an explicit project deliverable, never guess or export a node script/checklist."""
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="No heuristic hijacking")
    _call(service, "ses_main", "runtime_budget_set", "bud-1", limits={"max_wall_seconds": 60}, reason="Wall cap")
    _call(service, "ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-m", node_id=None, role="planner", mode="auto")

    # Mirror challenging_10 + checklist repro: a complete data script + partial full answer + complete checklist.
    (root / "n3_checks.py").write_text("print('script')\n", encoding="utf-8")
    _call(
        service, "ses_main", "publish", "pub-script", status="complete", summary="Node 3 checks", gaps=[],
        items=[{"item_id": "data", "kind": "data", "source_path": "n3_checks.py"}],
    )
    (root / "full_draft.md").write_text("# Full 54KB Answer\n" + ("proof " * 200), encoding="utf-8")
    pub_ans = _call(
        service, "ses_main", "publish", "pub-ans", status="partial", summary="Draft full answer", gaps=["final check"],
        items=[{"item_id": "answer", "kind": "report", "source_path": "full_draft.md"}],
    )
    (root / "checklist.md").write_text("Checklist only", encoding="utf-8")
    _call(
        service, "ses_main", "publish", "pub-check", status="complete", summary="Checklist", gaps=[],
        items=[{"item_id": "checklist", "kind": "report", "source_path": "checklist.md"}],
    )

    store = NativeStore(root)
    with store._connection() as db:
        cfg = store._project(db)["config"]
        cfg["timeout_export_path"] = "answer.md"
        store._set_project_config(db, cfg)
        past = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
        db.execute("UPDATE runtime_budgets SET deadline_at=? WHERE generation=0", (past,))

    stopped = _call(service, "ses_main", "runtime_budget_stop", "bstop-no-exp")
    td = stopped["timeout_delivery"]
    assert td["best_deliverable_ref"] is None
    assert td["exported_path"] is None
    assert td["export_skipped_reason"] == "no_explicit_project_deliverable"
    assert not (root / "answer.md").exists()
    # Candidate materials still transparently list the frozen items, with answer ranked before scripts.
    assert td["candidate_materials"][0]["ref"] == f"pub/{pub_ans['publication_id']}#answer"


def test_exploration_memory_r1_v1_surfaces_budget_snapshot_and_challenge_details(tmp_path):
    """PR-3 P2 #5: Enabling exploration (memory-r1-v1) must expose the same budget snapshot and challenge reason/lineage as memory-v2."""
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Exploration context parity")
    _call(service, "ses_main", "runtime_budget_set", "bud-1", limits={"max_wall_seconds": 120}, reason="Wall cap")
    _call(service, "ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-m", node_id=None, role="planner", mode="auto")

    store = NativeStore(root)
    with store._connection() as db:
        cfg = store._project(db)["config"]
        cfg["exploration_policy"] = "exploration-v1"
        store._set_project_config(db, cfg)

    # Record primary + compaction usage (5100 compaction tokens).
    _call(service, "ses_main", "runtime_native_event", "s1", fields={"phase": "started", "source_key": "step:ses_main:m1", "model": {"id": "m", "providerID": "p"}})
    _call(
        service, "ses_main", "runtime_native_event", "s1e",
        fields={"phase": "completed", "source_key": "step:ses_main:m1", "tokens": {"input": 1000, "output": 200, "reasoning": 0, "cache": {"read": 0, "write": 0}}, "cost": 0.1},
    )
    _call(service, "ses_main", "runtime_native_event", "c1", fields={"phase": "started", "source_key": "aux:ses_main:compaction:1", "kind": "compaction", "model": {"id": "m", "providerID": "p"}})
    _call(
        service, "ses_main", "runtime_native_event", "c1e",
        fields={"phase": "completed", "source_key": "aux-agg:e1", "request_key": "aux:ses_main:compaction:1", "kind": "compaction",
                "aggregate_tokens": {"input": 6000, "output": 300, "reasoning": 0, "cache": {"read": 0, "write": 0}}, "aggregate_cost": 0.25},
    )

    # Create an unresolved review challenge with explicit reason.
    (root / "t.md").write_text("Claim text", encoding="utf-8")
    (root / "r.md").write_text("Counterexample text", encoding="utf-8")
    pt = _call(service, "ses_main", "publish", "pt", status="complete", summary="T", gaps=[], items=[{"item_id": "t", "kind": "report", "source_path": "t.md"}])
    pr = _call(service, "ses_main", "publish", "pr", status="complete", summary="R", gaps=[], items=[{"item_id": "r", "kind": "report", "source_path": "r.md"}])
    tref = f"pub/{pt['publication_id']}#t"
    _call(service, "ses_main", "review_scope_set", "sc", refs=[tref], reason="Audit")
    ob = next(o for o in _call(service, "ses_main", "query", "qo", collection="review_obligations")["items"] if o["target_ref"] == tref)
    _call(
        service, "ses_main", "relate", "rel", contract_version="r2-v1",
        source_ref=f"pub/{pr['publication_id']}#r", target_ref=tref, label="reviews",
        note="Continuity gap in Lemma 4", obligation_id=ob["obligation_id"], result="challenges", complete=True,
    )

    shadow = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")
    for policy_name in ("memory-r1-v1", "memory-v2"):
        txt = shadow[policy_name]["text"]
        assert "## budget_snapshot" in txt, f"budget_snapshot missing from {policy_name}"
        snap_line = txt.split("## budget_snapshot\n", 1)[1].splitlines()[0]
        snap = json.loads(snap_line)
        assert snap["compaction"] == 5100
        assert snap["remaining_wall_s"] is not None
        assert "Continuity gap in Lemma 4" in txt, f"challenge reason missing from {policy_name}"
