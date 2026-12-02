"""PR-1 Task 1.2: Authorized paged retrieval of archived specialist reports via spec/<task_id>."""
from __future__ import annotations

import json
import pytest

from auto_research import frozen_refs
from auto_research.artifacts import ArtifactStore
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


def _setup_specialist_fixture(tmp_path, report_text: str):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Spec ref test")

    # Propose two nodes and bind two separate node_core sessions.
    n1 = _call(
        service,
        "ses_main",
        "propose",
        "prop-1",
        question="Q1",
        why_now="w1",
        plan="p1",
        root_reason="r1",
    )
    n2 = _call(
        service,
        "ses_main",
        "propose",
        "prop-2",
        question="Q2",
        why_now="w2",
        plan="p2",
        root_reason="r2",
    )
    _call(service, "ses_node1", "open", "open-n1", root=str(root), cwd=str(root), goal="Spec ref test", session_role="node_core", node_id=n1["node_id"])
    _call(service, "ses_node2", "open", "open-n2", root=str(root), cwd=str(root), goal="Spec ref test", session_role="node_core", node_id=n2["node_id"])

    # Create a snapshot S-1 to verify zero syntax collision with spec/S-<20hex>.
    (root / "notes.md").write_text("snapshot payload", encoding="utf-8")
    _call(service, "ses_node1", "focus", "focus-n1", node_id=n1["node_id"], role="node_core", mode="auto")
    snap = _call(service, "ses_node1", "snapshot", "snap-1", paths=["notes.md"])

    # Create a specialist under ses_node1, bind child, archive JSON report, finish.
    spec = _call(
        service,
        "ses_node1",
        "specialist_create",
        "spec-create-1",
        fields={
            "node_id": n1["node_id"],
            "purpose": "review",
            "label": "check proof",
            "prompt": "Check lemma 1",
            "inputs": [f"{snap['snapshot_id']}#notes.md"],
            "context_mode": "research",
        },
    )
    task_id = spec["task_id"]
    _call(
        service,
        "ses_node1",
        "specialist_bind_child",
        "spec-bind-1",
        task_id=task_id,
        child_session_id="ses_spec_research",
        root=str(root),
        cwd=str(root),
    )

    # Also create a blind specialist to test blind-isolation denial.
    blind = _call(
        service,
        "ses_node1",
        "specialist_create",
        "spec-create-blind",
        fields={
            "node_id": n1["node_id"],
            "purpose": "review",
            "label": "blind check",
            "prompt": "Blind review",
            "inputs": [f"{snap['snapshot_id']}#notes.md"],
            "context_mode": "blind",
        },
    )
    _call(
        service,
        "ses_node1",
        "specialist_bind_child",
        "spec-bind-blind",
        task_id=blind["task_id"],
        child_session_id="ses_spec_blind",
        root=str(root),
        cwd=str(root),
    )

    # Import archived specialist report exactly like plugin/src/specialists.ts.
    spec_dir = root / ".research" / "specialist-results"
    spec_dir.mkdir(parents=True, exist_ok=True)
    report_file = spec_dir / f"{task_id}.json"
    report_file.write_text(
        json.dumps(
            {
                "stop_reason": "succeeded",
                "output": [{"type": "text", "text": report_text}],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    artifact = _call(service, "ses_node1", "specialist_result_import", "spec-imp-1", task_id=task_id)
    report_file.unlink()
    finished = _call(
        service,
        "ses_node1",
        "specialist_finish",
        "spec-fin-1",
        fields={
            "task_id": task_id,
            "state": "completed",
            "exit_verified": True,
            "result": {
                "stop_reason": "succeeded",
                "session_id": "ses_spec_research",
                "preview": report_text[:1600],
                "artifact": artifact,
                "report_path": str(root / artifact["path"]),
            },
        },
    )
    return service, root, task_id, snap["snapshot_id"], artifact, finished


def test_spec_ref_paging_and_authorization_matrix(tmp_path):
    long_report = "".join(f"[LINE-{i:04d}] Detailed verification note for step {i}.\n" for i in range(600))
    assert len(long_report) > 20000

    service, root, task_id, snap_id, artifact, finished = _setup_specialist_fixture(tmp_path, long_report)
    ref = f"spec/{task_id}"

    # 1. Finished task exposes report_ref and hides raw .research report_path.
    assert finished["result"]["report_ref"] == ref
    assert "report_path" not in finished["result"]
    assert "research_query" in finished["result"]["read_hint"]

    # Querying collection=specialists also strips report_path and keeps report_ref.
    listed = _call(service, "ses_node1", "query", "q-list", collection="specialists")
    row = next(item for item in listed["items"] if item["task_id"] == task_id)
    assert row["result"]["report_ref"] == ref
    assert "report_path" not in row["result"]

    # 2. Owning parent session can read full report via pagination.
    reconstructed = []
    offset = 0
    pages = 0
    while offset is not None:
        page = _call(service, "ses_node1", "query", f"q-parent-{pages}", ref=ref, offset=offset, limit=8192)
        assert page["kind"] == "specialist-report"
        assert page["task_id"] == task_id
        assert page["content_sha256"] == artifact["version"]
        assert page["total_chars"] == len(long_report)
        reconstructed.append(page["text"])
        offset = page["next_offset"]
        pages += 1
    assert pages >= 3
    assert "".join(reconstructed) == long_report

    # 3. Project main session can also read archived specialist report (including #report alias).
    main_page = _call(service, "ses_main", "query", "q-main-1", ref=f"{ref}#report", offset=0, limit=500)
    assert main_page["text"] == long_report[:500]
    assert main_page["next_offset"] == 500

    # 4. Unrelated sibling node_core session is denied.
    with pytest.raises(ValueError, match="Only the delegating parent session or project main"):
        service.handle(
            {
                "transport_id": "q-sib",
                "operation_id": "q-sib",
                "host_id": "opencode",
                "session_id": "ses_node2",
                "method": "query",
                "ref": ref,
            }
        )

    # 5. Research-mode specialist and blind specialist are both denied.
    for bad_session in ("ses_spec_research", "ses_spec_blind"):
        with pytest.raises(ValueError):
            service.handle(
                {
                    "transport_id": f"q-{bad_session}",
                    "operation_id": f"q-{bad_session}",
                    "host_id": "opencode",
                    "session_id": bad_session,
                    "method": "query",
                    "ref": ref,
                }
            )

    # 6. Cross-project session cannot resolve spec/<task_id>.
    other_root = tmp_path / "other_proj"
    other_root.mkdir()
    _call(service, "ses_other_main", "open", "open-other", root=str(other_root), cwd=str(other_root), goal="Other")
    with pytest.raises(Exception, match="specialist_missing"):
        service.handle(
            {
                "transport_id": "q-cross",
                "operation_id": "q-cross",
                "host_id": "opencode",
                "session_id": "ses_other_main",
                "method": "query",
                "ref": ref,
            }
        )

    # 7. Zero ambiguity between snapshot S-1 and spec/S-<20hex>.
    assert frozen_refs.parse(snap_id)["form"] == "snapshot"
    assert frozen_refs.parse(ref)["form"] == "specialist_report"
    snap_view = _call(service, "ses_main", "query", "q-snap", ref=snap_id)
    assert snap_view["kind"] == "snapshot"
