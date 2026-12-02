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


def test_export_handles_short_writes_pre_replace_verify_and_atomic_no_overwrite(tmp_path, monkeypatch):
    import errno
    from concurrent.futures import ThreadPoolExecutor
    import threading
    from auto_research.native_store import NativeStore

    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-sw", root=str(root), cwd=str(root), goal="Short write & race")
    _call(service, "ses_main", "focus", "focus-sw", node_id=None, role="planner", mode="manual")

    payload = b"Proof body with exact 62 bytes of verified mathematical text!\n"
    assert len(payload) == 62
    (root / "proof.md").write_bytes(payload)
    pub = _call(
        service,
        "ses_main",
        "publish",
        "pub-sw",
        status="complete",
        summary="62-byte proof",
        gaps=[],
        items=[{"item_id": "proof", "kind": "report", "source_path": "proof.md"}],
    )
    ref = f"pub/{pub['publication_id']}#proof"
    store = NativeStore(root)

    # 1. Legal short writes (4 bytes per os.write call) must still write all 62 bytes cleanly.
    real_write = os.write
    short_calls = 0

    def short_write(fd, buf):
        nonlocal short_calls
        short_calls += 1
        return real_write(fd, bytes(buf)[:4])

    monkeypatch.setattr(os, "write", short_write)
    with store._read() as db:
        exported = artifact_ops.export_frozen_file(db, root, root, ref, "answer.md", overwrite=True)
    monkeypatch.setattr(os, "write", real_write)
    assert short_calls >= 16
    assert exported["exact_match"] is True
    assert (root / "answer.md").read_bytes() == payload

    # 2. Failed write / zero-byte write must raise BEFORE replacing existing intact target.
    existing = b"Existing intact answer that must not be clobbered.\n"
    (root / "intact.md").write_bytes(existing)
    monkeypatch.setattr(os, "write", lambda fd, buf: 0)
    with store._read() as db:
        with pytest.raises(ArtifactError, match="zero bytes"):
            artifact_ops.export_frozen_file(db, root, root, ref, "intact.md", overwrite=True)
    monkeypatch.setattr(os, "write", real_write)
    assert (root / "intact.md").read_bytes() == existing

    # 3. Concurrent overwrite=False exports: exactly ONE succeeds, all others fail with ValidationError.
    (root / "alt.md").write_bytes(b"Alternate competing deliverable content!\n")
    pub2 = _call(
        service,
        "ses_main",
        "publish",
        "pub-sw-2",
        status="complete",
        summary="Competing proof",
        gaps=[],
        items=[{"item_id": "alt", "kind": "report", "source_path": "alt.md"}],
    )
    ref2 = f"pub/{pub2['publication_id']}#alt"

    barrier = threading.Barrier(2)

    def racer(target_ref: str):
        barrier.wait()
        with store._read() as db:
            return artifact_ops.export_frozen_file(db, root, root, target_ref, "race_target.md", overwrite=False)

    with ThreadPoolExecutor(max_workers=2) as pool:
        futs = [pool.submit(racer, ref), pool.submit(racer, ref2)]
        successes = []
        errors = []
        for fut in futs:
            try:
                successes.append(fut.result())
            except ValidationError as exc:
                errors.append(exc)
    assert len(successes) == 1
    assert len(errors) == 1
    winner_bytes = payload if successes[0]["ref"] == ref else b"Alternate competing deliverable content!\n"
    assert (root / "race_target.md").read_bytes() == winner_bytes

    # 4. Fallback O_CREAT|O_EXCL path when os.link is unsupported (e.g. exFAT) still refuses clobber.
    def no_hardlink(src, dst):
        raise OSError(errno.EOPNOTSUPP, "hardlinks not supported")

    monkeypatch.setattr(os, "link", no_hardlink)
    with store._read() as db:
        ok_fallback = artifact_ops.export_frozen_file(db, root, root, ref, "exfat_target.md", overwrite=False)
        assert ok_fallback["exact_match"] is True
        assert (root / "exfat_target.md").read_bytes() == payload
        with pytest.raises(ValidationError, match="already exists"):
            artifact_ops.export_frozen_file(db, root, root, ref2, "exfat_target.md", overwrite=False)


def test_diff_reports_trailing_newline_and_line_ending_differences(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-nl", root=str(root), cwd=str(root), goal="EOF newline diff")
    _call(service, "ses_main", "focus", "focus-nl", node_id=None, role="planner", mode="manual")

    (root / "with_nl.md").write_bytes(b"line1\nline2\n")
    (root / "no_nl.md").write_bytes(b"line1\nline2")
    (root / "crlf.md").write_bytes(b"line1\r\nline2\r\n")
    pub = _call(
        service,
        "ses_main",
        "publish",
        "pub-nl",
        status="complete",
        summary="With trailing newline",
        gaps=[],
        items=[{"item_id": "doc", "kind": "report", "source_path": "with_nl.md"}],
    )
    ref = f"pub/{pub['publication_id']}#doc"

    eof_diff = _call(service, "ses_main", "artifact_diff", "diff-eof", left_ref=ref, right="no_nl.md")
    assert eof_diff["exact_match"] is False
    assert eof_diff["first_diff_line"] == 2
    assert eof_diff["first_diff_byte"] == 11
    assert eof_diff["hunks_total"] == 1
    assert "trailing newline" in eof_diff["diff_summary"]

    crlf_diff = _call(service, "ses_main", "artifact_diff", "diff-crlf", left_ref=ref, right="crlf.md")
    assert crlf_diff["exact_match"] is False
    assert crlf_diff["first_diff_line"] == 1
    assert crlf_diff["first_diff_byte"] == 5
    assert crlf_diff["hunks_total"] == 1
    assert crlf_diff["diff_summary"]
