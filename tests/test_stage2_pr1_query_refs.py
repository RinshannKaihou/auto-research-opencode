"""Stage 2 PR-2.1 regression tests: ref canonicalization, review filters, material cursor, and security invariants."""
from __future__ import annotations

import json
from pathlib import Path
import pytest

from auto_research import frozen_refs
from auto_research.artifacts import ArtifactStore
from auto_research.errors import ConflictError, ValidationError
from auto_research.service import NativeService


def _setup_service(tmp_path: Path):
    root = tmp_path / "proj"
    root.mkdir()
    reg = tmp_path / "registry.sqlite3"
    svc = NativeService(reg)
    counter = [0]

    def call_raw(method: str, session_id: str = "ses_main", **fields):
        counter[0] += 1
        op = f"op-{method}-{counter[0]}"
        return svc.handle(
            {
                "transport_id": op,
                "operation_id": op,
                "method": method,
                "host_id": "opencode",
                "session_id": session_id,
                **fields,
            }
        )

    def call(method: str, session_id: str = "ses_main", **fields):
        resp = call_raw(method, session_id=session_id, **fields)
        if not resp.get("ok"):
            err = resp.get("error") or {}
            raise RuntimeError(err.get("message") or str(err))
        return resp["value"]

    call("open", root=str(root), cwd=str(root), goal="test stage 2 pr1")
    return svc, root, call


def test_canonicalize_ref_aliases_and_security_boundaries():
    tid = "S-" + "a1b2c3d4e5" * 2
    assert frozen_refs.canonicalize_ref("P-001") == "pub/P-001"
    assert frozen_refs.canonicalize_ref("P-001#report") == "pub/P-001#report"
    assert frozen_refs.canonicalize_ref("snapshot:S-004") == "S-004"
    assert frozen_refs.canonicalize_ref("snapshot/S-004#answer.md") == "S-004#answer.md"
    assert frozen_refs.canonicalize_ref("K-007") == "knowledge/K-007"
    assert frozen_refs.canonicalize_ref("K-007@2") == "knowledge/K-007@2"
    assert frozen_refs.canonicalize_ref("node:X-002") == "X-002"
    assert frozen_refs.canonicalize_ref(f"{tid}#report") == f"spec/{tid}"
    assert frozen_refs.canonicalize_ref(f"pub/{tid}#report") == f"spec/{tid}"
    assert frozen_refs.canonicalize_ref(tid, for_material=False) == tid
    assert frozen_refs.canonicalize_ref(tid, for_material=True) == f"spec/{tid}"
    # Snapshots (numeric) never become spec/
    assert frozen_refs.canonicalize_ref("S-004", for_material=True) == "S-004"
    # Security boundaries remain untouched (must still fail frozen_refs.parse/resolve)
    sha = "0123456789abcdef" * 4
    for forbidden in (f".research/objects/{sha}", sha, f"obj/{sha}", f"sha256:{sha}", "../secret.md"):
        assert frozen_refs.canonicalize_ref(forbidden, for_material=True) == forbidden
        assert frozen_refs.parse(forbidden)["outcome"] == "unsupported"


def test_query_aliases_review_filters_material_cursor_and_specialist_auth(tmp_path: Path):
    svc, root, call = _setup_service(tmp_path)

    # Create node X-001, bind node_core session, publish file, record knowledge K-001@1, snapshot S-001
    prop = call(
        "propose",
        question="Q1",
        why_now="start",
        plan="write report",
        root_reason="root",
    )
    node_id = prop["node_id"]
    call("open", session_id="ses_node_a", root=str(root), cwd=str(root), goal="test stage 2 pr1", session_role="node_core", node_id=node_id)
    call("open", session_id="ses_node_other", root=str(root), cwd=str(root), goal="test stage 2 pr1", session_role="node_core", node_id=node_id)
    call("focus", session_id="ses_node_a", node_id=node_id, role="node_core", mode="auto")

    report_file = root / "report.md"
    report_body = "Alpha line of frozen evidence.\n" * 40
    report_file.write_text(report_body, encoding="utf-8")

    pub = call(
        "publish",
        session_id="ses_node_a",
        status="complete",
        summary="Report ready",
        items=[{"item_id": "report", "kind": "report", "source_path": "report.md"}],
    )
    pub_id = pub["publication_id"]
    pub_ref = f"pub/{pub_id}#report"

    rec = call(
        "memory_write",
        action="record",
        fields={
            "kind": "claim",
            "statement": "Claim 1",
            "visibility": "project",
            "evidence_refs": [pub_ref],
        },
    )
    kid = rec["knowledge_id"]

    snap = call("snapshot", session_id="ses_node_a", paths=["report.md"])
    snap_id = snap["snapshot_id"]

    # 1. Shorthand ref queries
    assert call("query", ref=pub_id)["kind"] == "publication"
    assert call("query", ref=f"{pub_id}#report")["kind"] == "publication-item"
    assert call("query", ref=f"snapshot:{snap_id}")["kind"] == "snapshot"
    assert call("query", ref=f"node:{node_id}")["kind"] == "node"
    k_res = call("query", ref=kid)
    assert k_res["kind"] == "knowledge"
    assert k_res["value"]["ref"] == f"knowledge/{kid}@1"

    # 2. Evidence view: scope_id="project" tolerated in default mode, bogus scope_id rejected
    ev = call("query", collection="evidence", refs=[pub_id], scope_id="project")
    assert ev["counts"]["materials"] >= 1
    with pytest.raises(ValidationError, match="Unknown exploration scope"):
        call("query", collection="evidence", refs=[pub_id], scope_id="nonexistent_scope")

    # 3. Material pagination: cursor={"offset": 64} and top-level offset=64 both succeed
    p0 = call("query", collection="evidence", material_ref=f"{pub_id}#report", limit=64)
    p1_short = call("query", collection="evidence", material_ref=pub_ref, cursor={"offset": p0["end"]}, limit=64)
    p1_top = call("query", collection="evidence", material_ref=pub_ref, offset=p0["end"], limit=64)
    assert p1_short["chunk"] == p1_top["chunk"]
    assert p1_short["offset"] == p0["end"]
    # Real mismatch / snapshot_id mismatch still fail closed
    with pytest.raises(ValidationError, match="Material cursor does not match reference"):
        call(
            "query",
            collection="evidence",
            material_ref=pub_ref,
            cursor={"material_ref": "pub/P-999#other", "offset": 64},
            limit=64,
        )
    with pytest.raises(ConflictError, match="material_changed"):
        call(
            "query",
            collection="evidence",
            material_ref=pub_ref,
            cursor={"material_ref": pub_ref, "snapshot_id": "material-wrong", "offset": 64},
            limit=64,
        )

    # 4. Review filters: collection="reviews" alias + obligation_id & node_id filters
    call("review_scope_set", refs=[pub_ref], reason="declare project scope")
    obligations = call("query", collection="reviews")
    assert obligations["available"] is True
    assert len(obligations["items"]) >= 1
    oid = obligations["items"][0]["obligation_id"]
    by_oid = call("query", collection="review_obligations", obligation_id=oid)
    assert [i["obligation_id"] for i in by_oid["items"]] == [oid]
    by_node = call("query", collection="review_obligations", node_id=node_id)
    assert by_node["available"] is True
    with pytest.raises(ValidationError, match="Unsupported review filters"):
        call("query", collection="review_obligations", node_id=node_id, scope_owner="project")
    by_target = call("query", collection="review_events", target_ref=f"{pub_id}#report", limit=1)
    assert by_target["available"] is True
    assert len(by_target["items"]) == 1
    # Adding a new filter onto an existing cursor resets to page 0 cleanly with cursor_reset=True
    unfiltered_ev = call("query", collection="review_events", limit=1)
    if unfiltered_ev["cursor"] is not None:
        reset_ev = call("query", collection="review_events", obligation_id="RO-nonexistent", limit=1, cursor=unfiltered_ev["cursor"])
        assert reset_ev["items"] == []
        assert reset_ev.get("cursor_reset") is True

    # 5. Helpful unsupported collection message
    with pytest.raises(ValidationError, match="Valid default collections"):
        call("query", collection="routes")

    # 6. Specialist material alias enforces strict parent/main auth & blind denial
    spec = call(
        "specialist_create",
        session_id="ses_node_a",
        fields={
            "node_id": node_id,
            "purpose": "review",
            "label": "audit",
            "prompt": "Check proof",
            "inputs": [pub_ref],
            "context_mode": "blind",
        },
    )
    tid = spec["task_id"]
    call(
        "specialist_bind_child",
        session_id="ses_node_a",
        task_id=tid,
        child_session_id="ses_blind_child",
        root=str(root),
        cwd=str(root),
    )
    spec_dir = root / ".research" / "specialist-results"
    spec_dir.mkdir(parents=True, exist_ok=True)
    spec_report_file = spec_dir / f"{tid}.json"
    spec_report_file.write_text(
        json.dumps({"stop_reason": "succeeded", "output": [{"type": "text", "text": "VERDICT: SOUND\nDetailed proof check."}]}),
        encoding="utf-8",
    )
    artifact = call("specialist_result_import", session_id="ses_node_a", task_id=tid)
    spec_report_file.unlink()
    call(
        "specialist_finish",
        session_id="ses_node_a",
        fields={
            "task_id": tid,
            "state": "completed",
            "exit_verified": True,
            "result": {
                "stop_reason": "succeeded",
                "session_id": "ses_blind_child",
                "preview": "VERDICT: SOUND",
                "artifact": artifact,
            },
        },
    )
    # Parent and main succeed via both ref="S-<hex>#report" and collection="evidence", material_ref="S-<hex>"
    r_parent = call("query", session_id="ses_node_a", ref=f"{tid}#report")
    assert r_parent["kind"] == "specialist-report"
    assert "VERDICT: SOUND" in r_parent["text"]
    r_main = call("query", session_id="ses_main", collection="evidence", material_ref=tid)
    assert r_main["part"] == "material"
    assert r_main["material_ref"] == f"spec/{tid}"
    assert "VERDICT: SOUND" in r_main["chunk"]
    assert r_main["end"] == r_main["total_bytes"]
    # Bare ref="S-<hex>" still returns specialist-task metadata for backward compatibility
    r_meta = call("query", session_id="ses_main", ref=tid)
    assert r_meta["kind"] == "specialist-task"
    # Unrelated node_core and blind specialist are strictly denied even through collection="evidence", material_ref alias!
    with pytest.raises(ValueError, match="Only the delegating parent session or project main"):
        call("query", session_id="ses_node_other", collection="evidence", material_ref=f"{tid}#report")
    with pytest.raises(ValueError, match="Blind reviewers|specialist"):
        call("query", session_id="ses_blind_child", collection="evidence", material_ref=f"{tid}#report")
