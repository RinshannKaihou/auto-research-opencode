"""Stage 2 PR-2.3 regression tests: normal-flow export_to delivery, explicit deliverable registration, and specialist input aliasing."""
from __future__ import annotations

import hashlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
import pytest

from auto_research.artifacts import ArtifactError
from auto_research.errors import ConflictError, ValidationError
from auto_research.service import NativeService


def _setup(tmp_path: Path):
    root = tmp_path / "proj"
    root.mkdir()
    svc = NativeService(tmp_path / "registry.sqlite3")
    counter = [0]

    def call(method: str, session_id: str = "ses_main", **fields):
        counter[0] += 1
        op = f"op-{method}-{counter[0]}"
        resp = svc.handle(
            {
                "transport_id": op,
                "operation_id": op,
                "method": method,
                "host_id": "opencode",
                "session_id": session_id,
                **fields,
            }
        )
        assert resp["ok"], resp
        return resp["value"]

    call("open", root=str(root), cwd=str(root), goal="stage2 pr3 delivery test")
    return svc, root, call


def test_normal_flow_conclude_export_to_delivers_large_frozen_proof_without_recopy(tmp_path: Path):
    """Acceptance test for hard_02 normal-flow delivery: >65 KB frozen pub exported byte-identically to answer.md."""
    svc, root, call = _setup(tmp_path)
    n1 = call("propose", question="Prove full theorem", why_now="start", plan="write proof", root_reason="root")
    call("open", session_id="ses_n1", root=str(root), cwd=str(root), goal="stage2 pr3 delivery test", session_role="node_core", node_id=n1["node_id"])
    call("focus", session_id="ses_n1", node_id=n1["node_id"], role="node_core", mode="auto")

    # Author a >65 KB frozen manuscript inside workspaces/X-001/draft.md
    ws_dir = root / "workspaces" / n1["node_id"]
    ws_dir.mkdir(parents=True, exist_ok=True)
    large_body = ("# Solution\n\n" + ("Theorem step with exact constants $C_k = (k-1)!$ and tail bound.\n" * 1050))
    assert len(large_body.encode("utf-8")) > 65_000
    expected_sha = hashlib.sha256(large_body.encode("utf-8")).hexdigest()
    (ws_dir / "draft.md").write_text(large_body, encoding="utf-8")

    pub = call(
        "publish",
        session_id="ses_n1",
        status="complete",
        summary="Full 65KB proof manuscript ready",
        items=[{"item_id": "answer", "kind": "report", "source_path": f"workspaces/{n1['node_id']}/draft.md"}],
    )
    pub_id = pub["publication_id"]
    pub_ref = f"pub/{pub_id}#answer"

    # Existing stale answer.md in project root
    root_answer = root / "answer.md"
    root_answer.write_text("stale draft placeholder\n", encoding="utf-8")

    # 1. Precondition guard: while node attempt is still open, conclude(export_to=...) fails AND does NOT overwrite answer.md
    with pytest.raises(ConflictError, match="Live node"):
        call(
            "conclude",
            fields={
                "summary": "Too early",
                "final_ref": pub_ref,
                "export_to": "answer.md",
                "outcome": "answered",
                "gaps": [],
                "review": {"status": "unreviewed", "refs": [], "limitations": ["not yet"]},
            },
        )
    assert root_answer.read_text(encoding="utf-8") == "stale draft placeholder\n"

    # End node attempt cleanly
    call("finish", session_id="ses_n1", state="finished", details={"reason": "done"})

    # 2. Path escape in export_to fails atomically AND rolls back conclusion (project stays unconcluded!)
    with pytest.raises((ValidationError, ArtifactError)):
        call(
            "conclude",
            fields={
                "summary": "Bad path",
                "final_ref": pub_ref,
                "export_to": ".research/escape.md",
                "outcome": "answered",
                "gaps": [],
                "review": {"status": "unreviewed", "refs": [], "limitations": ["none"]},
            },
        )
    store = svc.stores[str(root.resolve())]
    with store._read() as db:
        assert db.execute("SELECT COUNT(*) FROM project_conclusions").fetchone()[0] == 0

    # 3. Normal-flow conclude with shorthand final_ref ("P-001#answer") + export_to="answer.md" succeeds atomically!
    concluded = call(
        "conclude",
        fields={
            "summary": "Delivered complete proof via host export",
            "final_ref": f"{pub_id}#answer",
            "export_to": "answer.md",
            "outcome": "answered",
            "gaps": [],
            "review": {"status": "unreviewed", "refs": [], "limitations": ["self-checked"]},
        },
    )
    assert concluded["final_ref"] == pub_ref
    assert concluded["exported"]["exact_match"] is True
    assert concluded["exported"]["source_sha256"] == expected_sha
    assert concluded["exported"]["target_sha256"] == expected_sha
    assert concluded["exported"]["bytes"] == len(large_body.encode("utf-8"))
    assert hashlib.sha256(root_answer.read_bytes()).hexdigest() == expected_sha


def test_publish_is_deliverable_and_export_to_integrates_with_timeout_and_blind_alias(tmp_path: Path):
    svc, root, call = _setup(tmp_path)
    n1 = call("propose", question="Q1", why_now="now", plan="p", root_reason="root")
    call("open", session_id="ses_n1", root=str(root), cwd=str(root), goal="stage2 pr3 delivery test", session_role="node_core", node_id=n1["node_id"])
    call("focus", session_id="ses_n1", node_id=n1["node_id"], role="node_core", mode="auto")

    # Publish an intermediate check script first (NOT marked is_deliverable)
    (root / "check.py").write_text("assert 1 + 1 == 2\n", encoding="utf-8")
    call(
        "publish",
        session_id="ses_n1",
        status="complete",
        summary="Helper check script",
        items=[{"item_id": "script", "kind": "product", "source_path": "check.py"}],
    )

    # Publish the real manuscript with is_deliverable=True + export_to="answer.md"
    proof_text = "# Final Proof\nExact theorem proof.\n"
    (root / "proof.md").write_text(proof_text, encoding="utf-8")
    pub = call(
        "publish",
        session_id="ses_n1",
        status="partial",
        summary="Deliverable manuscript draft",
        items=[{"item_id": "answer", "kind": "report", "source_path": "proof.md"}],
        is_deliverable=True,
        export_to="answer.md",
    )
    expected_ref = f"pub/{pub['publication_id']}#answer"
    assert pub["deliverable_ref"] == expected_ref
    assert pub["exported"]["exact_match"] is True
    assert (root / "answer.md").read_text(encoding="utf-8") == proof_text

    # Blind specialist accepts bare shorthand input "P-002#answer" via canonicalize_ref
    spec = call(
        "specialist_create",
        session_id="ses_n1",
        fields={
            "node_id": n1["node_id"],
            "purpose": "review",
            "label": "blind check",
            "prompt": "Verify proof",
            "inputs": [f"{pub['publication_id']}#answer"],
            "context_mode": "blind",
        },
    )
    assert spec["inputs"] == [expected_ref]

    # Expire wall budget and stop: timeout selector picks the explicit project deliverable
    # (NOT check.py!) and still leaves project_conclusions empty.
    call("runtime_budget_set", limits={"max_wall_seconds": 60}, reason="Wall cap")
    call("workflow", action="run", fields={"state": "running"})
    store = svc.stores[str(root.resolve())]
    with store._connection() as db:
        past = (datetime.now(timezone.utc) - timedelta(seconds=5)).isoformat()
        db.execute("UPDATE runtime_budgets SET deadline_at=? WHERE generation=0", (past,))

    stopped = call("runtime_budget_stop")
    assert stopped["stopped"] is True
    assert stopped["timeout_delivery"]["best_deliverable_ref"] == expected_ref
    assert stopped["timeout_delivery"]["deliverable_source"] == "project_config"
    assert stopped["timeout_delivery"]["formal_concluded"] is False
    with store._read() as db:
        assert db.execute("SELECT COUNT(*) FROM project_conclusions").fetchone()[0] == 0

    # Partial export_to without is_deliverable selects display.primary_item_id and does NOT overwrite current_deliverable_ref,
    # while ambiguous multi-file export without primary_item_id/report_item_id raises ValidationError.
    (root / "extra.py").write_text("print(1)\n", encoding="utf-8")
    (root / "note.md").write_text("Detailed note body", encoding="utf-8")
    with pytest.raises(ValidationError, match="Ambiguous multi-file publication"):
        call(
            "publish",
            session_id="ses_n1",
            status="partial",
            summary="Ambiguous multi-file export",
            items=[
                {"item_id": "extra", "kind": "data", "source_path": "extra.py"},
                {"item_id": "note", "kind": "report", "source_path": "note.md"},
            ],
            export_to="side_copy.md",
        )
    partial_exp = call(
        "publish",
        session_id="ses_n1",
        status="partial",
        summary="Explicit primary_item_id export",
        items=[
            {"item_id": "extra", "kind": "data", "source_path": "extra.py"},
            {"item_id": "note", "kind": "report", "source_path": "note.md"},
        ],
        display={"title": "Note", "overview": "Note", "primary_item_id": "note"},
        export_to="side_copy.md",
    )
    assert "deliverable_ref" not in partial_exp
    assert (root / "side_copy.md").read_text(encoding="utf-8") == "Detailed note body"
    with store._read() as db:
        assert store._project(db)["config"]["current_deliverable_ref"] == expected_ref


def test_evidence_v1_conclude_export_to_and_rollback_safety(tmp_path: Path):
    """evidence-v1 conclude accepts export_to, and DB rollback never overwrites the existing target file."""
    from unittest.mock import patch
    from test_context_policy import completed
    from test_evidence_conclusion import deliver_draft, fields as ev_fields

    # 1. evidence-v1 conclude with export_to succeeds and exports the bound report byte-identically
    ev_dir = tmp_path / "ev"
    ev_dir.mkdir()
    host, _, _, _, claim, _ = completed.__wrapped__(ev_dir)
    host.call("conclusion_contract", contract="evidence-v1")
    page = host.call("query", collection="evidence", refs=[claim["ref"]])
    draft = host.call("conclusion_prepare", model_call=True, fields={**ev_fields([claim["ref"]]), "snapshot_id": page["snapshot_id"]})
    (host.root / "final_ms.md").write_text("Final evidence-v1 manuscript", encoding="utf-8")
    pub = host.call(
        "publish",
        model_call=True,
        status="complete",
        summary="Bound report",
        gaps=[],
        items=[{"item_id": "report", "kind": "report", "source_path": "final_ms.md"}],
        knowledge_refs=[claim["ref"]],
        draft_id=draft["draft_id"],
        report_item_id="report",
    )
    receipts = deliver_draft(host, draft["draft_id"])
    res = host.call(
        "conclude",
        fields={"summary": "Done", "final_ref": f"pub/{pub['publication_id']}#report", "draft_id": draft["draft_id"], "export_to": "answer.md"},
        delivery_receipts=receipts,
        plugin_instance_id="plugin-1",
    )
    assert res["outcome"] == "answered"
    assert res["exported"]["exact_match"] is True
    assert (host.root / "answer.md").read_text(encoding="utf-8") == "Final evidence-v1 manuscript"

    # 2. Simulated DB storage failure during commit leaves existing target file completely untouched
    rb_dir = tmp_path / "rb"
    rb_dir.mkdir()
    svc, root, call = _setup(rb_dir)
    call("focus", node_id=None, role="planner", mode="manual")
    (root / "new_ans.md").write_text("NEW DRAFT", encoding="utf-8")
    pub2 = call("publish", status="complete", summary="Done", items=[{"item_id": "report", "kind": "report", "source_path": "new_ans.md"}])
    (root / "answer.md").write_text("PREVIOUS VERIFIED", encoding="utf-8")
    store = svc.stores[str(root.resolve())]
    orig_event = store._event

    def _boom(db, kind, *args, **kwargs):
        if kind == "project.concluded":
            raise OSError("simulated storage failure")
        return orig_event(db, kind, *args, **kwargs)

    with patch.object(store, "_event", _boom):
        with pytest.raises(OSError, match="simulated storage failure"):
            call(
                "conclude",
                fields={
                    "summary": "Done",
                    "final_ref": f"pub/{pub2['publication_id']}#report",
                    "export_to": "answer.md",
                    "outcome": "answered",
                    "gaps": [],
                    "review": {"status": "unreviewed", "refs": [], "limitations": ["self"]},
                },
            )
    with store._read() as db:
        assert db.execute("SELECT COUNT(*) FROM project_conclusions").fetchone()[0] == 0
    assert (root / "answer.md").read_text(encoding="utf-8") == "PREVIOUS VERIFIED"

    # 3. Non-directory parent path is rejected BEFORE commit (rolls back cleanly so retry succeeds);
    #    transient post-commit OS write error records explicit exported.exact_match=False + committed=True
    #    in requests.response so same-operation replay never silently claims export succeeded.
    import os
    (root / "blocked_parent").write_text("regular file, not dir", encoding="utf-8")
    conclude_req = {
        "method": "conclude",
        "model_call": True,
        "operation_id": "op-conclude-parent-retry",
        "host_id": "opencode",
        "session_id": "ses_main",
        "fields": {
            "summary": "Done",
            "final_ref": f"pub/{pub2['publication_id']}#report",
            "export_to": "blocked_parent/answer.md",
            "outcome": "answered",
            "gaps": [],
            "review": {"status": "unreviewed", "refs": [], "limitations": ["self"]},
        },
    }
    with pytest.raises(ArtifactError, match="not a directory"):
        svc.handle({**conclude_req, "transport_id": "tr-blocked-1"})
    with store._read() as db:
        assert db.execute("SELECT COUNT(*) FROM project_conclusions").fetchone()[0] == 0
    (root / "blocked_parent").unlink()
    ok_res = svc.handle({**conclude_req, "transport_id": "tr-blocked-2"})["value"]
    assert ok_res["exported"]["exact_match"] is True
    assert (root / "blocked_parent" / "answer.md").read_text(encoding="utf-8") == "NEW DRAFT"
    # Replay of the committed export returns the cached exported metadata without overwriting newer files
    (root / "blocked_parent" / "answer.md").write_text("NEWER MANUAL EDIT", encoding="utf-8")
    replay_res = svc.handle({**conclude_req, "transport_id": "tr-blocked-3"})["value"]
    assert replay_res["exported"]["exact_match"] is True
    assert (root / "blocked_parent" / "answer.md").read_text(encoding="utf-8") == "NEWER MANUAL EDIT"

    # Transient post-commit os.replace error on publish returns explicit committed=True + exact_match=False on both initial call and replay
    tr_dir = tmp_path / "transient"
    tr_dir.mkdir()
    svc2, root2, call2 = _setup(tr_dir)
    call2("focus", node_id=None, role="planner", mode="manual")
    (root2 / "ms.md").write_text("MANUSCRIPT", encoding="utf-8")
    (root2 / "out.md").write_text("OLD", encoding="utf-8")
    orig_replace = os.replace
    target2 = (root2 / "out.md").resolve()

    def _deny_replace(src, dst):
        if Path(dst).resolve() == target2:
            raise PermissionError("simulated write deny")
        return orig_replace(src, dst)

    pub_req = {
        "method": "publish",
        "model_call": True,
        "operation_id": "op-pub-transient",
        "host_id": "opencode",
        "session_id": "ses_main",
        "status": "complete",
        "summary": "Final",
        "items": [{"item_id": "report", "kind": "report", "source_path": "ms.md"}],
        "export_to": "out.md",
    }
    with patch("os.replace", _deny_replace):
        first_pub = svc2.handle({**pub_req, "transport_id": "tr-p1"})["value"]
    assert first_pub["publication_id"]
    assert first_pub["exported"]["exact_match"] is False
    assert first_pub["exported"]["committed"] is True
    assert first_pub["exported"]["ref"] == f"pub/{first_pub['publication_id']}#report"
    assert "PermissionError" in first_pub["exported"]["error"]
    replay_pub = svc2.handle({**pub_req, "transport_id": "tr-p2"})["value"]
    assert replay_pub["exported"] == first_pub["exported"]
