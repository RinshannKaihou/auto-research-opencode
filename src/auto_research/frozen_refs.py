"""R29–R34: frozen reference syntax, cheap resolution, verified object reads.

Only this module interprets publication/snapshot reference syntax. Resolution
never hashes an object or falls back to its original workspace source.
"""
from __future__ import annotations

import json
import hashlib
import os
from pathlib import Path
import re
import stat
from urllib.parse import unquote

from .artifacts import ArtifactError, ArtifactStore, _open_source
from .errors import NotFoundError, ValidationError


_BARE_PUB_RE = re.compile(r"^(P-\d+(?:#.*)?)$")
_SNAPSHOT_ALIAS_RE = re.compile(r"^snapshot[:/](S-\d+(?:#.*)?)$")
_SPEC_HEX_ALIAS_RE = re.compile(r"^(?:pub/)?(S-[0-9a-f]{20})(?:#(?:report|artifact|path))?$")
_SPEC_HEX_SUFFIX_RE = re.compile(r"^(?:pub/)?(S-[0-9a-f]{20})#(?:report|artifact|path)$")
_BARE_KNOWLEDGE_RE = re.compile(r"^(K-\d+(?:@\d+)?)$")
_NODE_ALIAS_RE = re.compile(r"^node:(X-\d+)$")


def canonicalize_ref(ref, *, for_material: bool = False):
    """Normalize harmless model shorthand aliases to canonical research refs.

    Security boundary: never rewrites `.research/objects/<sha>`, bare 64-hex
    digests, `obj/<sha>`, `sha256:<sha>`, or arbitrary file paths.
    """
    if not isinstance(ref, str):
        return ref
    text = ref.strip()
    if not text:
        return text
    if m := _SNAPSHOT_ALIAS_RE.match(text):
        return m.group(1)
    if for_material:
        if m := _SPEC_HEX_ALIAS_RE.match(text):
            return f"spec/{m.group(1)}"
    else:
        if m := _SPEC_HEX_SUFFIX_RE.match(text):
            return f"spec/{m.group(1)}"
    if m := _BARE_PUB_RE.match(text):
        return f"pub/{m.group(1)}"
    if m := _BARE_KNOWLEDGE_RE.match(text):
        return f"knowledge/{m.group(1)}"
    if m := _NODE_ALIAS_RE.match(text):
        return m.group(1)
    return text


def is_frozen(ref) -> bool:
    """Dispatch only; parsing and validation remain in parse/resolve."""
    return isinstance(ref, str) and ref.startswith(("pub/", "S-", "spec/"))


def _path(text):
    while text.startswith("./"):
        text = text[2:]
    if text.endswith("/"):
        text = text[:-1]
    if not text or any(part in ("", "..") for part in text.split("/")) or "\0" in text:
        raise ValueError("path_escape")
    return text


def parse(ref):
    bad = {"outcome": "unsupported", "reason": "bad_syntax"}
    if not isinstance(ref, str):
        return bad
    head, separator, tail = ref.partition("#")
    if separator and not tail:
        return bad
    try:
        if head.startswith("pub/"):
            pid = head[4:]
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", pid):
                return bad
            value = {"form": "publication", "publication_id": pid}
            if separator:
                tail = _path(tail)
                item, slash, subpath = tail.partition("/")
                value.update(form="publication_item", item_id=item)
                if slash:
                    value["subpath"] = subpath
            return value
        if head.startswith("spec/"):
            tid = head[5:]
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", tid):
                return bad
            if separator and _path(tail) != "report":
                return bad
            return {"form": "specialist_report", "specialist_task_id": tid}
        if re.fullmatch(r"S-\d+", head):
            value = {"form": "snapshot", "snapshot_id": head}
            if separator:
                value.update(form="snapshot_entry", path=_path(unquote(tail)))
            return value
    except ValueError as exc:
        return {"outcome": "unsupported", "reason": str(exc)}
    return bad


def _fail(result, outcome, reason, detail=None):
    result.update(outcome=outcome, reason=reason, integrity=None,
                  message=f"{result['ref']}: {reason}" + (f"\n{detail}" if detail else ""))
    return result


def resolve(db, root, ref):
    """Locate the ledger record and inspect types only (never read file bytes)."""
    result = dict(ref=ref, outcome="resolved", reason=None, kind=None, object=None,
                  integrity="unverified", message=f"{ref}: resolved")
    parsed = parse(ref)
    if "outcome" in parsed:
        return _fail(result, parsed["outcome"], parsed["reason"])
    result["kind"] = parsed["form"]
    subpath = parsed.get("subpath")
    if "publication_id" in parsed:
        pid = result["publication_id"] = parsed["publication_id"]
        row = db.execute("SELECT * FROM publications WHERE publication_id=?", (pid,)).fetchone()
        if row is None:
            return _fail(result, "not_found", "publication_missing")
        if parsed["form"] == "publication":
            return result
        item_id = result["item_id"] = parsed["item_id"]
        row = db.execute("SELECT * FROM publication_items WHERE publication_id=? AND item_id=?",
                         (pid, item_id)).fetchone()
        if row is None:
            return _fail(result, "not_found", "item_missing")
        item = dict(row)
        result["source_path"] = item.get("source_path")
        version, kind = item.get("object_version"), item.get("object_kind")
        if version is None:
            if subpath:
                return _fail(result, "not_found", "subpath_missing")
            return result
    elif "specialist_task_id" in parsed:
        tid = result["specialist_task_id"] = parsed["specialist_task_id"]
        row = db.execute("SELECT * FROM specialist_tasks WHERE task_id=?", (tid,)).fetchone()
        if row is None:
            return _fail(result, "not_found", "specialist_missing")
        raw_result = json.loads(row["result"] or "{}") if row["result"] else {}
        artifact = raw_result.get("artifact") if isinstance(raw_result, dict) else None
        if not isinstance(artifact, dict) or not artifact.get("version"):
            return _fail(result, "unavailable", "specialist_report_missing")
        version, kind = artifact.get("version"), artifact.get("kind", "file")
    else:
        sid = result["snapshot_id"] = parsed["snapshot_id"]
        row = db.execute("SELECT * FROM snapshots WHERE snapshot_id=?", (sid,)).fetchone()
        if row is None:
            return _fail(result, "not_found", "snapshot_missing")
        if parsed["form"] == "snapshot":
            return result
        requested = parsed["path"]
        entries = []
        for entry in json.loads(row["manifest"]):
            try:
                path = _path(entry["source_path"])
            except (ValueError, KeyError, TypeError):
                continue
            entries.append((path, entry))
        matching_paths = {
            path for path, entry in entries
            if requested == path or (
                entry.get("kind") == "directory" and requested.startswith(path + "/")
            )
        }
        # All rows for a selected path participate in ambiguity, including a
        # duplicate incomplete row; availability must not silently pick a winner.
        candidates = [(path, entry) for path, entry in entries if path in matching_paths]
        if not candidates:
            return _fail(result, "not_found", "entry_missing")
        longest = max(len(path) for path, _ in candidates)
        candidates = [(path, entry) for path, entry in candidates if len(path) == longest]
        if len(candidates) != 1:
            return _fail(result, "ambiguous", "duplicate_path")
        path, entry = candidates[0]
        result["entry"] = entry
        subpath = requested[len(path) + 1:] or None
        if entry.get("status") != "fixed":
            return _fail(result, "unavailable", "entry_incomplete", entry.get("error"))
        version, kind = entry.get("version"), entry.get("kind")
    if not isinstance(version, str) or not re.fullmatch(r"[0-9a-f]{64}", version):
        return _fail(result, "unavailable", "object_missing")
    result["object"] = {"version": version, "kind": kind}
    if subpath:
        result.update(kind="object_subpath", subpath=subpath)
    archive = Path(root) / ".research" / "objects" / version
    # Reject redirected object stores without traversing or reading their targets.
    for parent in (archive.parent.parent, archive.parent):
        if parent.is_symlink():
            return _fail(result, "unsupported", "path_escape")
    try:
        mode = archive.lstat().st_mode
    except FileNotFoundError:
        return _fail(result, "unavailable", "object_missing")
    actual = "file" if stat.S_ISREG(mode) else "directory" if stat.S_ISDIR(mode) else None
    if actual != kind or actual is None:
        return _fail(result, "unavailable", "object_kind_mismatch")
    if subpath:
        if kind != "directory":
            return _fail(result, "not_found", "subpath_missing")
        current = archive
        for part in subpath.split("/"):
            current = current / part
            if current.is_symlink():
                return _fail(result, "unsupported", "path_escape")
            if not current.exists():
                return _fail(result, "not_found", "subpath_missing")
    return result


def open(db, root, ref):
    """Return (Resolution, frozen Path or None); verify the entire owning object."""
    result = resolve(db, root, ref)
    if result["outcome"] != "resolved":
        return result, None
    if result["object"] is None:
        return _fail(result, "unavailable", "not_an_object"), None
    obj = result["object"]
    try:
        path = ArtifactStore(root).verify({**obj, "path": f".research/objects/{obj['version']}"})
    except (ArtifactError, OSError) as exc:
        return _fail(result, "unavailable", "object_corrupted", str(exc)), None
    result["integrity"] = "verified"
    return result, path / result["subpath"] if result.get("subpath") else path


def require(db, root, ref):
    """Registration policy: validate without hashing, preserving the original ref."""
    result = resolve(db, root, ref)
    if result["outcome"] == "not_found":
        raise NotFoundError(result["message"])
    if result["outcome"] != "resolved":
        raise ValidationError(result["message"])
    return result


def content_identity(db, root, ref):
    """Identify exact file bytes even when a file is inside a frozen directory."""
    result = resolve(db, root, ref)
    if result['outcome'] != 'resolved':
        return None
    obj = result.get('object')
    if obj:
        if obj['kind'] == 'file' and not result.get('subpath'):
            return ('file', obj['version'])
        if not result.get('subpath'):
            return None
        opened, path = open(db, root, ref)
        if opened['outcome'] != 'resolved' or not path or not path.is_file():
            return None
        digest = hashlib.sha256()
        with _open_source(path, root) as fd:
            while True:
                chunk = os.read(fd, 1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
        return ('file', digest.hexdigest())
    parsed = parse(ref)
    if parsed.get('publication_id') and parsed.get('item_id'):
        row = db.execute('SELECT content FROM publication_items WHERE publication_id=? AND item_id=?',
                         (parsed['publication_id'], parsed['item_id'])).fetchone()
        if row:
            body = json.dumps(json.loads(row[0]), ensure_ascii=False, sort_keys=True, allow_nan=False)
            return ('inline', hashlib.sha256(body.encode('utf-8')).hexdigest())
    return None
