"""Host-side deterministic artifact hashing, atomic export, and bounded diffing.

All workspace paths are validated without following symlinks and confined to the
allowed workspace root, rejecting ``.research`` and ``.git`` paths.
"""

from __future__ import annotations

import difflib
import errno
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile
from typing import Any

from . import frozen_refs
from .artifacts import ArtifactError, _open_source, _source_relative
from .errors import NotFoundError, ValidationError


def _validate_target_path(allowed_root: str | Path, rel_path: str | Path) -> tuple[Path, Path, Path]:
    if not isinstance(rel_path, (str, Path)) or not str(rel_path).strip():
        raise ValidationError("target_path must be a non-empty relative path")
    raw = Path(rel_path)
    if ".research" in raw.parts or ".git" in raw.parts or ".." in raw.parts:
        raise ArtifactError("Target path must not reference .research, .git, or parent traversal")
    boundary, relative = _source_relative(raw, allowed_root)
    if not relative.parts or ".research" in relative.parts or ".git" in relative.parts:
        raise ArtifactError("Target path must point to a regular file inside the workspace")
    current = boundary
    for part in relative.parts[:-1]:
        current = current / part
        if current.is_symlink():
            raise ArtifactError(f"Refusing to traverse symlink directory: {current}")
        if current.exists() and not current.is_dir():
            raise ArtifactError(f"Target parent path is not a directory: {current}")
    destination = boundary / relative
    if destination.is_symlink():
        raise ArtifactError(f"Refusing to access symlink target: {destination}")
    return boundary, relative, destination


def _read_workspace_bytes(allowed_root: str | Path, rel_path: str | Path) -> tuple[Path, bytes]:
    boundary, relative, destination = _validate_target_path(allowed_root, rel_path)
    if not destination.exists():
        raise NotFoundError(f"Workspace file not found: {relative.as_posix()}")
    with _open_source(destination, boundary) as fd:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ArtifactError(f"Expected a regular file: {relative.as_posix()}")
        chunks: list[bytes] = []
        while chunk := os.read(fd, 1024 * 1024):
            chunks.append(chunk)
    return relative, b"".join(chunks)


def hash_workspace_file(allowed_root: str | Path, rel_path: str | Path) -> dict[str, Any]:
    """Safely hash a regular file inside allowed_root without following symlinks."""
    boundary, relative, destination = _validate_target_path(allowed_root, rel_path)
    if not destination.exists():
        return {
            "exists": False,
            "path": relative.as_posix(),
            "sha256": None,
            "bytes": 0,
            "lines": 0,
        }
    _, data = _read_workspace_bytes(boundary, relative)
    return {
        "exists": True,
        "path": relative.as_posix(),
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "lines": len(data.splitlines()),
    }


def _read_frozen_file(db, root: str | Path, ref: str) -> tuple[str, bytes]:
    resolution, path = frozen_refs.open(db, root, ref)
    if resolution["outcome"] == "not_found":
        raise NotFoundError(resolution["message"])
    if resolution["outcome"] != "resolved" or path is None:
        raise ValidationError(resolution["message"])
    if not path.is_file():
        raise ValidationError(f"{ref}: frozen reference is not a regular file")
    data = path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    return digest, data


def _write_all(fd: int, data: bytes) -> None:
    """Write every byte in data, looping across legal POSIX short writes."""
    view = memoryview(data)
    written = 0
    while written < len(view):
        n = os.write(fd, view[written:])
        if n <= 0:
            raise ArtifactError("Short write returned zero bytes during export")
        written += n


def export_frozen_file(
    db,
    root: str | Path,
    allowed_root: str | Path,
    ref: str,
    target_path: str | Path,
    *,
    overwrite: bool = True,
) -> dict[str, Any]:
    """Atomically copy a verified frozen file to target_path and confirm SHA-256 parity."""
    boundary, relative, destination = _validate_target_path(allowed_root, target_path)
    if destination.exists():
        if not overwrite:
            raise ValidationError(f"Target file already exists: {relative.as_posix()}")
        if destination.is_dir():
            raise ArtifactError(f"Target path is a directory: {relative.as_posix()}")

    source_sha256, data = _read_frozen_file(db, root, ref)
    destination.parent.mkdir(parents=True, exist_ok=True)
    # Re-verify parent directories after mkdir to rule out symlink swaps.
    _validate_target_path(boundary, relative)

    fd, temp_name = tempfile.mkstemp(prefix=".ar-export-", dir=destination.parent)
    temp_path = Path(temp_name)
    replaced_temp = False
    try:
        try:
            _write_all(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)

        # Verify staged bytes on disk before touching destination.
        staged_sha256 = hashlib.sha256(temp_path.read_bytes()).hexdigest()
        if staged_sha256 != source_sha256:
            raise ArtifactError(
                f"Staged export verification failed for {relative.as_posix()}: "
                f"expected {source_sha256}, got {staged_sha256}"
            )

        if overwrite:
            os.replace(temp_path, destination)
            replaced_temp = True
        else:
            try:
                os.link(temp_path, destination)
            except FileExistsError as exc:
                raise ValidationError(f"Target file already exists: {relative.as_posix()}") from exc
            except OSError as exc:
                if exc.errno not in (errno.EOPNOTSUPP, errno.EXDEV, errno.ENOSYS, errno.EPERM):
                    raise
                # Fallback for filesystems without hardlink support (e.g. exFAT):
                # O_CREAT | O_EXCL prevents concurrent clobbering and cleans up on Python errors;
                # mid-write SIGKILL/power-loss atomicity is intentionally out of scope without OS atomic link/rename-noreplace.
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
                try:
                    dst_fd = os.open(destination, flags, 0o644)
                except FileExistsError as exist_exc:
                    raise ValidationError(f"Target file already exists: {relative.as_posix()}") from exist_exc
                created_dest = True
                try:
                    try:
                        _write_all(dst_fd, data)
                        os.fsync(dst_fd)
                    finally:
                        os.close(dst_fd)
                except Exception:
                    if created_dest:
                        try:
                            destination.unlink(missing_ok=True)
                        except OSError:
                            pass
                    raise
    finally:
        if not replaced_temp:
            try:
                temp_path.unlink(missing_ok=True)
            except OSError:
                pass

    verified = hash_workspace_file(boundary, relative)
    if verified["sha256"] != source_sha256:
        raise ArtifactError(
            f"Exported file SHA-256 mismatch for {relative.as_posix()}: "
            f"expected {source_sha256}, got {verified['sha256']}"
        )
    return {
        "ref": ref,
        "target_path": relative.as_posix(),
        "source_sha256": source_sha256,
        "target_sha256": verified["sha256"],
        "bytes": len(data),
        "exact_match": True,
    }


def run_post_commit_export(
    store,
    request_id: str,
    export_root: str | Path,
    ref: str,
    target_path: str,
    result: dict[str, Any],
) -> dict[str, Any]:
    """Run atomic file export after DB commit and record the exact outcome in requests.response."""
    try:
        with store._read() as db:
            exported = export_frozen_file(db, store.root, export_root, ref, target_path, overwrite=True)
        updated = {**result, "exported": exported}
    except (OSError, ArtifactError, ValidationError) as exc:
        updated = {
            **result,
            "exported": {
                "exact_match": False,
                "committed": True,
                "ref": ref,
                "target_path": target_path,
                "error": f"{type(exc).__name__}: {exc}",
            },
        }
    with store._connection() as db:
        db.execute(
            "UPDATE requests SET response=? WHERE request_id=?",
            (json.dumps(updated, ensure_ascii=False, sort_keys=True), request_id),
        )
        db.commit()
    return updated


def diff_frozen_and_target(
    db,
    root: str | Path,
    allowed_root: str | Path,
    left_ref: str,
    right_ref_or_path: str,
    *,
    max_hunks: int = 8,
    max_diff_chars: int = 4000,
    context_lines: int = 2,
) -> dict[str, Any]:
    """Deterministically compare a frozen ref against another frozen ref or workspace file."""
    left_sha, left_bytes = _read_frozen_file(db, root, left_ref)
    if frozen_refs.is_frozen(right_ref_or_path):
        right_kind = "frozen"
        right_label = right_ref_or_path
        right_sha, right_bytes = _read_frozen_file(db, root, right_ref_or_path)
    else:
        right_kind = "workspace"
        rel, right_bytes = _read_workspace_bytes(allowed_root, right_ref_or_path)
        right_label = rel.as_posix()
        right_sha = hashlib.sha256(right_bytes).hexdigest()

    left_text = left_bytes.decode("utf-8", errors="replace")
    right_text = right_bytes.decode("utf-8", errors="replace")
    left_lines = left_text.splitlines()
    right_lines = right_text.splitlines()
    result: dict[str, Any] = {
        "left": left_ref,
        "right": right_label,
        "right_kind": right_kind,
        "left_sha256": left_sha,
        "right_sha256": right_sha,
        "left_bytes": len(left_bytes),
        "right_bytes": len(right_bytes),
        "left_lines": len(left_lines),
        "right_lines": len(right_lines),
        "exact_match": left_sha == right_sha,
        "first_diff_line": None,
        "first_diff_byte": None,
        "added_lines": 0,
        "removed_lines": 0,
        "hunks_total": 0,
        "truncated": False,
        "diff_summary": "",
    }
    if left_sha == right_sha:
        return result

    first_byte = next(
        (idx for idx, (lb, rb) in enumerate(zip(left_bytes, right_bytes)) if lb != rb),
        min(len(left_bytes), len(right_bytes)),
    )
    result["first_diff_byte"] = first_byte

    first_diff = None
    for idx in range(min(len(left_lines), len(right_lines))):
        if left_lines[idx] != right_lines[idx]:
            first_diff = idx + 1
            break
    if first_diff is None and len(left_lines) != len(right_lines):
        first_diff = min(len(left_lines), len(right_lines)) + 1

    if first_diff is None:
        # Line contents match after splitlines(); difference is in line endings,
        # trailing newline at EOF, or raw byte encoding.
        left_keep = left_text.splitlines(keepends=True)
        right_keep = right_text.splitlines(keepends=True)
        for idx in range(min(len(left_keep), len(right_keep))):
            if left_keep[idx] != right_keep[idx]:
                first_diff = idx + 1
                break
        if first_diff is None:
            first_diff = max(1, min(len(left_lines), len(right_lines)))
        result["first_diff_line"] = first_diff
        line_idx = min(first_diff - 1, max(0, len(left_lines) - 1))
        sample_line = left_lines[line_idx] if left_lines else ""
        left_end = repr(left_keep[line_idx][len(sample_line):]) if line_idx < len(left_keep) else "''"
        right_end = repr(right_keep[line_idx][len(sample_line):]) if line_idx < len(right_keep) else "''"
        eof_note = (
            "trailing newline at EOF"
            if first_diff == max(1, len(left_lines)) and left_bytes.rstrip(b"\r\n") == right_bytes.rstrip(b"\r\n")
            else "line ending / raw byte encoding"
        )
        result["added_lines"] = 1
        result["removed_lines"] = 1
        result["hunks_total"] = 1
        summary_lines = [
            f"--- {left_ref}",
            f"+++ {right_label}",
            f"@@ -{first_diff},1 +{first_diff},1 @@",
            f"-{sample_line}  # line ending {left_end}",
            f"+{sample_line}  # line ending {right_end}",
            f"\\ Files differ in {eof_note} at byte offset {first_byte}",
        ]
        summary = "\n".join(summary_lines)
        limit = max(200, int(max_diff_chars))
        if len(summary) > limit:
            result["truncated"] = True
            summary = summary[:limit]
        result["diff_summary"] = summary
        return result

    result["first_diff_line"] = first_diff

    diff_lines = list(
        difflib.unified_diff(
            left_lines,
            right_lines,
            fromfile=left_ref,
            tofile=right_label,
            n=max(0, int(context_lines)),
            lineterm="",
        )
    )
    added = sum(1 for line in diff_lines if line.startswith("+") and not line.startswith("+++"))
    removed = sum(1 for line in diff_lines if line.startswith("-") and not line.startswith("---"))
    hunks_total = sum(1 for line in diff_lines if line.startswith("@@ "))
    result["added_lines"] = added
    result["removed_lines"] = removed
    result["hunks_total"] = hunks_total

    kept: list[str] = []
    hunks_seen = 0
    chars_used = 0
    truncated = False
    for line in diff_lines:
        if line.startswith("@@ "):
            hunks_seen += 1
            if hunks_seen > max(1, int(max_hunks)):
                truncated = True
                break
        if chars_used + len(line) + 1 > max(200, int(max_diff_chars)):
            truncated = True
            break
        kept.append(line)
        chars_used += len(line) + 1
    result["truncated"] = truncated
    result["diff_summary"] = "\n".join(kept)
    return result
