"""PR-1 Task 1.3: Deterministic host-side artifact hashing, export, and diffing (Option A)."""
from __future__ import annotations

import hashlib
import os
import pytest

from auto_research import artifact_ops
from auto_research.artifacts import ArtifactError
from auto_research.errors import ValidationError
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


def test_export_and_diff_frozen_large_report_past_truncation_line(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Artifact ops test")
    _call(service, "ses_main", "focus", "focus-1", node_id=None, role="planner", mode="manual")

    # Build a 3,000-line proof mirroring hard_02 (>2,000 lines, past read truncation).
    base_lines = [f"Step {i:04d}: bound holds by Cauchy-Schwarz." for i in range(1, 3001)]
    src = root / "draft.md"
    src.write_text("\n".join(base_lines) + "\n", encoding="utf-8")

    pub = _call(
        service,
        "ses_main",
        "publish",
        "pub-1",
        status="complete",
        summary="Full draft",
        gaps=[],
        items=[{"item_id": "report", "kind": "report", "source_path": "draft.md"}],
    )
    ref = f"pub/{pub['publication_id']}#report"

    # 1. Atomic export reproduces exact SHA-256 bytes.
    exported = _call(
        service,
        "ses_main",
        "artifact_export",
        "exp-1",
        ref=ref,
        target_path="answer.md",
    )
    assert exported["exact_match"] is True
    assert exported["target_path"] == "answer.md"
    expected_sha = hashlib.sha256((root / "draft.md").read_bytes()).hexdigest()
    assert exported["source_sha256"] == expected_sha
    assert exported["target_sha256"] == expected_sha

    # 2. Diff reports exact match when unchanged.
    same = _call(service, "ses_main", "artifact_diff", "diff-same", left_ref=ref, right="answer.md")
    assert same["exact_match"] is True
    assert same["first_diff_line"] is None
    assert same["diff_summary"] == ""

    # 3. Mutate line 2450 (past typical read truncation limit) and verify exact deterministic diff.
    mutated = list(base_lines)
    mutated[2449] = "Step 2450: inequality sign REVERSED to equality."
    (root / "answer.md").write_text("\n".join(mutated) + "\n", encoding="utf-8")

    diff = _call(
        service,
        "ses_main",
        "artifact_diff",
        "diff-mut",
        left_ref=ref,
        right="answer.md",
        max_diff_chars=2000,
    )
    assert diff["exact_match"] is False
    assert diff["first_diff_line"] == 2450
    assert diff["added_lines"] == 1
    assert diff["removed_lines"] == 1
    assert len(diff["diff_summary"]) <= 2000
    assert "REVERSED to equality" in diff["diff_summary"]

    # 4. Option A invariant: artifact_export and artifact_diff are strictly host-only (blocked for model_call).
    for method, extra in (
        ("artifact_export", {"ref": ref, "target_path": "x.md"}),
        ("artifact_diff", {"left_ref": ref, "right": "answer.md"}),
    ):
        with pytest.raises(ValueError, match="host controller"):
            service.handle(
                {
                    "transport_id": f"mc-{method}",
                    "operation_id": f"mc-{method}",
                    "host_id": "opencode",
                    "session_id": "ses_main",
                    "method": method,
                    "model_call": True,
                    **extra,
                }
            )


def test_artifact_ops_security_boundaries(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("secret", encoding="utf-8")
    os.symlink(outside, root / "escape_link.txt")

    for forbidden in (".research/state.sqlite3", ".git/config", "../outside.txt", "escape_link.txt"):
        with pytest.raises((ArtifactError, ValidationError)):
            artifact_ops.hash_workspace_file(root, forbidden)

    # overwrite=False refuses clobbering an existing file.
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-sec", root=str(root), cwd=str(root), goal="Sec test")
    _call(service, "ses_main", "focus", "focus-sec", node_id=None, role="planner", mode="manual")
    (root / "a.md").write_text("hello\n", encoding="utf-8")
    pub = _call(
        service,
        "ses_main",
        "publish",
        "pub-sec",
        status="complete",
        summary="A",
        gaps=[],
        items=[{"item_id": "a", "kind": "report", "source_path": "a.md"}],
    )
    ref = f"pub/{pub['publication_id']}#a"
    from auto_research.native_store import NativeStore
    store = NativeStore(root)
    with store._read() as db:
        with pytest.raises(ValidationError, match="already exists"):
            artifact_ops.export_frozen_file(db, root, root, ref, "a.md", overwrite=False)
        with pytest.raises(ArtifactError):
            artifact_ops.export_frozen_file(db, root, root, ref, ".research/pwn.md", overwrite=True)
        with pytest.raises(ArtifactError):
            artifact_ops.export_frozen_file(db, root, root, ref, "escape_link.txt", overwrite=True)
