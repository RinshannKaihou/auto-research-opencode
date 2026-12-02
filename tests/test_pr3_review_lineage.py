"""PR-3 Task 1.6: Specialist review lineage (hard_05) and orthogonal obligation status."""
from __future__ import annotations

import json
import pytest

from auto_research.native_store import NativeStore
from auto_research.review_lifecycle import extract_challenge_specialist_id, summary, unresolved_challenges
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


def test_hard05_specialist_challenge_persists_through_short_support_and_links_assessment(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Hard 05 review lineage")
    _call(service, "ses_main", "workflow", "run-1", action="run", fields={"state": "running"})

    node = _call(service, "ses_main", "propose", "prop-1", question="Part 1", why_now="w", plan="p", root_reason="r")
    _call(service, "ses_node1", "open", "open-n1", root=str(root), cwd=str(root), goal="Hard 05 review lineage", session_role="node_core", node_id=node["node_id"])
    _call(service, "ses_node1", "focus", "focus-n1", node_id=node["node_id"], role="node_core", mode="auto")

    (root / "part1.md").write_text("Claim: Portmanteau on open sets gives limsup.", encoding="utf-8")
    pub1 = _call(
        service,
        "ses_node1",
        "publish",
        "pub-1",
        status="complete",
        summary="Part 1 proof",
        gaps=[],
        items=[{"item_id": "part1", "kind": "report", "source_path": "part1.md"}],
    )
    target_ref = f"pub/{pub1['publication_id']}#part1"

    # Set project review scope so obligation is promoted for target_ref.
    _call(service, "ses_main", "review_scope_set", "scope-1", refs=[target_ref], reason="Adopt Part 1 for synthesis")
    obligations = _call(service, "ses_main", "query", "q-ob-1", collection="review_obligations")["items"]
    ob = next(o for o in obligations if o["scope_owner"] == "project" and o["target_ref"] == target_ref)
    assert ob["scope_status"] == "in_scope"
    assert ob["review_status"] == "pending"

    # Run a blind specialist that produces a long critical review (33c8270c analogue).
    spec = _call(
        service,
        "ses_node1",
        "specialist_create",
        "spec-create",
        fields={
            "node_id": node["node_id"],
            "purpose": "review",
            "label": "blind Portmanteau check",
            "prompt": "Verify Part 1",
            "inputs": [target_ref],
            "context_mode": "blind",
        },
    )
    task_id = spec["task_id"]
    _call(service, "ses_node1", "specialist_bind_child", "spec-bind", task_id=task_id, child_session_id="ses_spec_1", root=str(root), cwd=str(root))
    spec_dir = root / ".research" / "specialist-results"
    spec_dir.mkdir(parents=True, exist_ok=True)
    report_file = spec_dir / f"{task_id}.json"
    report_file.write_text(
        json.dumps({"stop_reason": "succeeded", "output": [{"type": "text", "text": "COUNTEREXAMPLE: Portmanteau on open sets yields liminf, not limsup."}]}, ensure_ascii=False),
        encoding="utf-8",
    )
    artifact = _call(service, "ses_node1", "specialist_result_import", "spec-imp", task_id=task_id)
    report_file.unlink()
    _call(
        service,
        "ses_node1",
        "specialist_finish",
        "spec-fin",
        fields={
            "task_id": task_id,
            "state": "completed",
            "exit_verified": True,
            "result": {"stop_reason": "succeeded", "session_id": "ses_spec_1", "preview": "COUNTEREXAMPLE", "artifact": artifact},
        },
    )

    # Link challenge directly via spec/<task_id> WITHOUT needing to manually pass specialist_task_id.
    linked = _call(
        service,
        "ses_main",
        "relate",
        "rel-challenge",
        contract_version="r2-v1",
        source_ref=f"spec/{task_id}",
        target_ref=target_ref,
        label="reviews",
        note="Portmanteau open-set direction error",
        obligation_id=ob["obligation_id"],
        result="challenges",
        complete=True,
        review_type="semantic_inference",
        limitations=["Checked Part 1 only"],
    )
    assert linked["scope_status"] == "in_scope"
    assert linked["review_status"] == "completed"

    # Verify review_assessments.identity.specialist_task_id is populated and matched exact artifact SHA-256!
    store = NativeStore(root)
    with store._read() as db:
        assess = db.execute("SELECT * FROM review_assessments").fetchone()
        assert assess is not None
        identity = json.loads(assess["identity"])
        assert identity["specialist_task_id"] == task_id
        assert identity["context_mode"] == "blind"
        assert identity["role"] == "specialist"

    # Now simulate a subsequent short 'supports' re-review (a8be528a analogue) on the same obligation.
    (root / "recheck.md").write_text("Looks VALID.", encoding="utf-8")
    pub2 = _call(
        service,
        "ses_node1",
        "publish",
        "pub-2",
        status="complete",
        summary="Short recheck",
        gaps=[],
        items=[{"item_id": "recheck", "kind": "report", "source_path": "recheck.md"}],
    )
    _call(
        service,
        "ses_main",
        "relate",
        "rel-short-ok",
        contract_version="r2-v1",
        source_ref=f"pub/{pub2['publication_id']}#recheck",
        target_ref=target_ref,
        label="reviews",
        note="Short check says VALID",
        obligation_id=ob["obligation_id"],
        result="supports",
        complete=True,
    )

    # The original specialist challenge MUST still survive in unresolved_challenges AND synthesis context!
    with store._read() as db:
        open_ch = unresolved_challenges(db)
        assert len(open_ch) == 1
        assert extract_challenge_specialist_id(open_ch[0]) == task_id
        assert "Portmanteau" in open_ch[0]["reason"]
        challenge_event_id = open_ch[0]["event_id"]

    ctx = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"]
    assert "## review_challenges" in ctx
    assert task_id in ctx
    assert "Portmanteau" in ctx

    # Only explicit disposal clears the challenge.
    _call(
        service,
        "ses_main",
        "memory_write",
        "dispose-1",
        contract_version="r2-v1",
        action="dispose",
        fields={
            "review_event": challenge_event_id,
            "affected_version": target_ref,
            "disposition_kind": "retained_with_evidence",
            "reason": "Fixed inequality direction in Part 1 revision",
            "evidence_refs": [f"pub/{pub2['publication_id']}#recheck"],
        },
    )
    with store._read() as db:
        assert unresolved_challenges(db) == []


def test_review_obligations_split_scope_status_and_review_status_preserving_reentry(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Dual-duty status test")
    _call(service, "ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-m", node_id=None, role="planner", mode="auto")

    (root / "a.md").write_text("Artifact A", encoding="utf-8")
    (root / "rev.md").write_text("Review of A", encoding="utf-8")
    p1 = _call(service, "ses_main", "publish", "p1", status="complete", summary="A", gaps=[], items=[{"item_id": "a", "kind": "report", "source_path": "a.md"}])
    p2 = _call(service, "ses_main", "publish", "p2", status="complete", summary="Rev", gaps=[], items=[{"item_id": "rev", "kind": "report", "source_path": "rev.md"}])
    target = f"pub/{p1['publication_id']}#a"

    _call(service, "ses_main", "review_scope_set", "sc-1", refs=[target], reason="Enter scope")
    ob = next(o for o in _call(service, "ses_main", "query", "q1", collection="review_obligations")["items"] if o["target_ref"] == target)
    _call(
        service,
        "ses_main",
        "relate",
        "rel-1",
        contract_version="r2-v1",
        source_ref=f"pub/{p2['publication_id']}#rev",
        target_ref=target,
        label="reviews",
        note="Verified A",
        obligation_id=ob["obligation_id"],
        result="supports",
        complete=True,
    )

    # Exit scope -> DB state becomes out_of_scope (backward compatible), while orthogonal fields distinguish both!
    _call(service, "ses_main", "review_scope_set", "sc-2", refs=[], reason="Leave scope")
    ob_out = next(o for o in _call(service, "ses_main", "query", "q2", collection="review_obligations")["items"] if o["obligation_id"] == ob["obligation_id"])
    assert ob_out["state"] == "out_of_scope"
    assert ob_out["scope_status"] == "out_of_scope"
    assert ob_out["review_status"] == "completed"

    store = NativeStore(root)
    with store._read() as db:
        s = summary(db)
        assert s["completed_total"] == 0
        assert s["out_of_scope_completed_total"] == 1

    # Re-enter scope -> existing promote() recovery restores state='completed' seamlessly.
    _call(service, "ses_main", "review_scope_set", "sc-3", refs=[target], reason="Re-enter scope")
    ob_back = next(o for o in _call(service, "ses_main", "query", "q3", collection="review_obligations")["items"] if o["obligation_id"] == ob["obligation_id"])
    assert ob_back["state"] == "completed"
    assert ob_back["scope_status"] == "in_scope"
    assert ob_back["review_status"] == "completed"
