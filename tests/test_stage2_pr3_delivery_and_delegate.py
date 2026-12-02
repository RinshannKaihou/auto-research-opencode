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
