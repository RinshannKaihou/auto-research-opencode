"""PR-1 Task 1.1: Non-blocking display sanitization and historical failure replay."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import pytest

from auto_research import workbench_read
from auto_research.errors import ValidationError
from auto_research.publication_display import DISPLAY_ID, normalize_display, sanitize_display
from test_workbench_read import initialized, service_call


REAL_TELEMETRY_DB = Path(
    "/Volumes/T7/work/agent-research/theoryBenchRuns/audit_autoresearch_20261201/data/opencode_telemetry.sqlite3"
)


@pytest.mark.parametrize(
    "bad_display,expected_warning_substr",
    [
        ({"title": "T" * 120, "overview": "ok"}, "display.title truncated"),
        ({"title": "ok", "overview": "O" * 650}, "display.overview truncated"),
        (
            {
                "title": "ok",
                "overview": "ok",
                "sections": [{"heading": f"S{i}", "items": [f"item {i}"]} for i in range(6)],
            },
            "display.sections truncated",
        ),
        (
            {
                "title": "ok",
                "overview": "ok",
                "sections": [{"heading": "Too many", "items": [f"p{i}" for i in range(7)]}],
            },
            "items truncated",
        ),
        (
            {
                "title": "ok",
                "overview": "ok",
                "sections": [{"heading": "Empty", "items": []}],
            },
            "dropped: no valid non-empty items",
        ),
        (
            {
                "title": "ok",
                "overview": "ok",
                "sections": [{"heading": "H" * 100, "items": ["I" * 300]}],
            },
            "truncated",
        ),
        (
            {
                "title": "ok",
                "overview": "ok",
                "primary_item_id": "nonexistent_item",
            },
            "display.primary_item_id invalid",
        ),
        (
            {
                "title": "ok",
                "overview": "ok",
                "sections": [{"heading": "Nums", "items": [123, True, "valid"]}],
            },
            "coerced to text",
        ),
        (
            {"overview": "only overview"},
            "display.title missing; derived from summary",
        ),
        (
            {"title": "only title"},
            "display.overview missing; derived from summary",
        ),
        (
            "not-an-object",
            "display ignored: expected an object",
        ),
    ],
)
def test_sanitize_display_handles_all_malformed_shapes_without_blocking(
    tmp_path, bad_display, expected_warning_substr
):
    root = tmp_path / "research"
    root.mkdir()
    report = root / "answer.md"
    report_body = "# Proof\nExact immutable bytes.\n"
    report.write_text(report_body, encoding="utf-8")

    service, store, _, _, _, _ = _bootstrap_service(tmp_path)
    args = dict(
        status="complete",
        summary="Fallback publication summary for display recovery",
        gaps=[],
        items=[{"item_id": "answer", "kind": "report", "source_path": "answer.md"}],
        display=bad_display,
    )
    first = service_call(service, "publish", "pub-sanitize-1", **args)
    # Idempotent retry returns identical payload including warnings.
    second = service_call(service, "publish", "pub-sanitize-1", **args)
    assert second == first
    assert any(expected_warning_substr in w for w in first.get("display_warnings", []))

    # Underlying research artifact is intact and readable.
    full = store.reference_query(f"pub/{first['publication_id']}", full=True)["value"]
    answer_item = next(i for i in full["items"] if i["item_id"] == "answer")
    assert answer_item["object_version"] is not None
    assert (root / ".research" / "objects" / answer_item["object_version"]).read_text("utf-8") == report_body

    # Workbench projection never crashes and always respects strict display schema when present.
    projected = workbench_read.page(store, "publications")["items"][0]
    if projected["display"] is not None:
        normalize_display(projected["display"], full["items"])


def test_sanitize_display_trims_over_16kib_payload():
    huge_sections = [
        {"heading": "标" * 80, "items": ["文" * 240 for _ in range(4)]}
        for _ in range(4)
    ]
    items = [{"item_id": "report", "kind": "report", "source_path": "report.md", "object_kind": "file"}]
    sanitized, warnings = sanitize_display(
        {"title": "标" * 80, "overview": "概" * 400, "sections": huge_sections, "primary_item_id": "bad"},
        items,
        fallback_summary="Summary",
    )
    assert sanitized is not None
    assert len(json.dumps(sanitized, ensure_ascii=False).encode("utf-8")) <= 16384
    assert sanitized["primary_item_id"] == "report"
    assert warnings
    normalize_display(sanitized, items)


def test_sanitize_display_omits_primary_when_no_files():
    sanitized, warnings = sanitize_display(
        {"title": "No files", "overview": "Pure note pub", "primary_item_id": "missing"},
        [{"item_id": "note", "kind": "note", "source_path": None, "object_kind": None}],
    )
    assert sanitized is not None
    assert "primary_item_id" not in sanitized
    assert any("omitted" in w for w in warnings)


def test_real_telemetry_display_error_classes_all_sanitized(tmp_path):
    """Replay every backend display rejection recorded in audit opencode_telemetry.sqlite3."""
    if not REAL_TELEMETRY_DB.exists():
        pytest.skip("Local audit telemetry DB not present")

    con = sqlite3.connect(f"file:{REAL_TELEMETRY_DB}?mode=ro", uri=True)
    rows = list(
        con.execute(
            """
            SELECT input_preview, error_text
            FROM tool_calls
            WHERE tool_name = 'research_publish'
              AND status != 'completed'
              AND error_text LIKE '%display%'
              AND error_text NOT LIKE '%Invalid arguments for tool%'
            """
        )
    )
    con.close()
    assert len(rows) >= 69

    items = [{"item_id": "report", "kind": "report", "source_path": "report.md", "object_kind": "file"}]
    replayed = 0
    for preview, err_text in rows:
        display_obj = None
        pub_items = items
        if preview:
            try:
                parsed = json.loads(preview)
                if isinstance(parsed, dict) and "display" in parsed:
                    display_obj = parsed["display"]
                    if isinstance(parsed.get("items"), list):
                        pub_items = [
                            {
                                "item_id": it.get("item_id", f"i{k}"),
                                "kind": it.get("kind", "product"),
                                "source_path": it.get("source_path"),
                                "object_kind": "file" if it.get("source_path") else None,
                            }
                            for k, it in enumerate(parsed["items"])
                            if isinstance(it, dict)
                        ]
            except ValueError:
                pass
        if display_obj is None:
            # Synthesize exact failing class from recorded error message when preview was truncated.
            if "overview" in err_text:
                display_obj = {"title": "Valid", "overview": "x" * 520}
            elif "title" in err_text:
                display_obj = {"title": "x" * 110, "overview": "Valid"}
            elif "section items must contain" in err_text:
                display_obj = {
                    "title": "Valid",
                    "overview": "Valid",
                    "sections": [{"heading": "Findings", "items": [f"i{k}" for k in range(6)]}],
                }
            elif "section item must be text" in err_text:
                display_obj = {
                    "title": "Valid",
                    "overview": "Valid",
                    "sections": [{"heading": "Findings", "items": ["z" * 310]}],
                }
            elif "primary_item_id" in err_text:
                display_obj = {"title": "Valid", "overview": "Valid", "primary_item_id": "wrong_id"}
            elif "at most 4 groups" in err_text:
                display_obj = {
                    "title": "Valid",
                    "overview": "Valid",
                    "sections": [{"heading": f"G{k}", "items": ["ok"]} for k in range(5)],
                }
            else:
                display_obj = {"title": "x" * 100, "overview": "y" * 500}
        sanitized, _warnings = sanitize_display(display_obj, pub_items, fallback_summary="Recovered summary")
        assert sanitized is not None
        normalize_display(sanitized, pub_items)
        replayed += 1

    assert replayed == len(rows)


def _bootstrap_service(tmp_path):
    from auto_research.native_store import NativeStore
    from auto_research.service import NativeService

    root = tmp_path / "research"
    root.mkdir(exist_ok=True)
    service = NativeService(tmp_path / "registry.sqlite3")
    opened = service_call(service, "open", "open-1", root=str(root), cwd=str(root), goal="Display test")
    service_call(service, "focus", "focus-1", node_id=None, role="planner", mode="manual")
    store = NativeStore(root)
    return service, store, root, opened, None, None
