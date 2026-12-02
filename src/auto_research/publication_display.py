"""Optional, publication-local display metadata; no inference or model calls."""
from __future__ import annotations

import json
from typing import Any
from .errors import ValidationError

DISPLAY_ID = "__research_display"
DISPLAY_KIND = "research-display"
DISPLAY_SCHEMA = "publication-display/v1"


def _clip_display_text(
    raw: Any,
    maximum: int,
    name: str,
    warnings: list[str],
    *,
    fallback: str | None = None,
) -> str | None:
    text: str | None = None
    if isinstance(raw, str):
        text = " ".join(raw.split())
    elif isinstance(raw, (int, float, bool)):
        text = str(raw).strip()
        warnings.append(f"display.{name} coerced to text")
    elif raw is not None:
        warnings.append(f"display.{name} ignored: expected text")

    if not text:
        if fallback:
            text = " ".join(str(fallback).split())
            if text:
                warnings.append(f"display.{name} missing; derived from summary")
        if not text:
            warnings.append(f"display.{name} missing")
            return None

    if len(text) > maximum:
        orig_len = len(text)
        text = (text[: maximum - 1].rstrip() + "…") if maximum > 1 else text[:maximum]
        warnings.append(f"display.{name} truncated from {orig_len} to {maximum} chars")
    return text


def sanitize_display(
    value: Any,
    items: list[dict[str, Any]],
    *,
    fallback_summary: str | None = None,
) -> tuple[dict[str, Any] | None, list[str]]:
    """Non-blocking display sanitizer for research_publish; never raises ValidationError."""
    warnings: list[str] = []
    if not isinstance(value, dict):
        return None, ["display ignored: expected an object"]

    summary_clean = " ".join(fallback_summary.split()) if isinstance(fallback_summary, str) else ""
    first_clause = summary_clean.splitlines()[0] if summary_clean else ""
    title = _clip_display_text(value.get("title"), 80, "title", warnings, fallback=first_clause or None)
    overview = _clip_display_text(value.get("overview"), 400, "overview", warnings, fallback=summary_clean or None)
    if not title or not overview:
        warnings.append("display dropped: unable to determine non-empty title and overview")
        return None, warnings

    output: dict[str, Any] = {
        "schema": DISPLAY_SCHEMA,
        "title": title,
        "overview": overview,
        "sections": [],
    }

    raw_sections = value.get("sections", [])
    if raw_sections is None:
        raw_sections = []
    if not isinstance(raw_sections, list):
        warnings.append("display.sections ignored: expected a list")
        raw_sections = []
    if len(raw_sections) > 4:
        warnings.append(f"display.sections truncated from {len(raw_sections)} to 4 groups")
        raw_sections = raw_sections[:4]

    for idx, section in enumerate(raw_sections):
        if not isinstance(section, dict):
            warnings.append(f"display.sections[{idx}] skipped: expected an object")
            continue
        raw_entries = section.get("items")
        if isinstance(raw_entries, (str, int, float, bool)):
            warnings.append(f"display.sections[{idx}].items wrapped into a list")
            raw_entries = [raw_entries]
        if not isinstance(raw_entries, list):
            warnings.append(f"display.sections[{idx}] skipped: items must be a list")
            continue
        cleaned_entries: list[str] = []
        for entry_idx, entry in enumerate(raw_entries):
            clipped = _clip_display_text(entry, 240, f"sections[{idx}].items[{entry_idx}]", warnings)
            if clipped:
                cleaned_entries.append(clipped)
        if not cleaned_entries:
            warnings.append(f"display.sections[{idx}] dropped: no valid non-empty items")
            continue
        if len(cleaned_entries) > 4:
            warnings.append(
                f"display.sections[{idx}].items truncated from {len(cleaned_entries)} to 4 entries"
            )
            cleaned_entries = cleaned_entries[:4]
        heading = _clip_display_text(
            section.get("heading"),
            80,
            f"sections[{idx}].heading",
            warnings,
            fallback=f"Section {len(output['sections']) + 1}",
        )
        output["sections"].append({"heading": heading or f"Section {len(output['sections']) + 1}", "items": cleaned_entries})

    file_item_ids = [
        item["item_id"]
        for item in items
        if item.get("item_id")
        and item.get("item_id") != DISPLAY_ID
        and item.get("kind") != DISPLAY_KIND
        and item.get("source_path")
        and item.get("object_kind") != "directory"
    ]
    primary = value.get("primary_item_id")
    if primary is not None:
        primary_str = primary.strip() if isinstance(primary, str) else ""
        if primary_str and len(primary_str) <= 128 and primary_str in file_item_ids:
            output["primary_item_id"] = primary_str
        else:
            fallback_id = file_item_ids[0] if file_item_ids else None
            if fallback_id is not None:
                output["primary_item_id"] = fallback_id
                warnings.append(
                    f"display.primary_item_id invalid ({primary!r}); fell back to {fallback_id!r}"
                )
            else:
                warnings.append(
                    f"display.primary_item_id omitted ({primary!r}): no file attachments in publication"
                )

    def _encoded_size(obj: dict[str, Any]) -> int:
        return len(json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    if _encoded_size(output) > 16384:
        warnings.append("display trimmed to fit within 16 KiB")
        while output["sections"] and _encoded_size(output) > 16384:
            last = output["sections"][-1]
            if len(last["items"]) > 1:
                last["items"].pop()
            else:
                output["sections"].pop()
        while len(output["overview"]) > 16 and _encoded_size(output) > 16384:
            output["overview"] = output["overview"][: max(1, len(output["overview"]) // 2)].rstrip() + "…"
        while len(output["title"]) > 8 and _encoded_size(output) > 16384:
            output["title"] = output["title"][: max(1, len(output["title"]) // 2)].rstrip() + "…"
        if _encoded_size(output) > 16384:
            return None, warnings

    try:
        return normalize_display(output, items), warnings
    except ValidationError as exc:
        warnings.append(f"display dropped after sanitization: {exc}")
        return None, warnings


def normalize_display(value: dict, items: list[dict]) -> dict:
    if not isinstance(value, dict):
        raise ValidationError("display must be an object")

    def text(value, name, maximum, required=True):
        if not isinstance(value, str) or len(value) > maximum or (required and not value.strip()):
            raise ValidationError(f"display.{name} must be text of at most {maximum} characters")
        return value.strip()

    output = {"schema": DISPLAY_SCHEMA,
              "title": text(value.get("title"), "title", 80),
              "overview": text(value.get("overview"), "overview", 400)}
    sections = value.get("sections", [])
    if not isinstance(sections, list) or len(sections) > 4:
        raise ValidationError("display.sections must contain at most 4 groups")
    output["sections"] = []
    for section in sections:
        if not isinstance(section, dict):
            raise ValidationError("display.sections entries must be objects")
        entries = section.get("items")
        if not isinstance(entries, list) or not 1 <= len(entries) <= 4:
            raise ValidationError("display section items must contain 1 to 4 entries")
        output["sections"].append({"heading": text(section.get("heading"), "heading", 80),
                                  "items": [text(v, "section item", 240) for v in entries]})
    primary = value.get("primary_item_id")
    if primary is not None:
        primary = text(primary, "primary_item_id", 128)
        item = next((v for v in items if v.get("item_id") == primary), None)
        if not item or item.get("kind") == DISPLAY_KIND or not item.get("source_path") or item.get("object_kind") == "directory":
            raise ValidationError("display.primary_item_id must name a file attachment in this publication")
        output["primary_item_id"] = primary
    if len(json.dumps(output, ensure_ascii=False).encode("utf-8")) > 16384:
        raise ValidationError("display must fit within 16 KiB")
    return output


def project_publication(db, record: dict) -> dict:
    """Bounded metadata projection; malformed display must not hide a publication."""
    rows = list(db.execute(
        "SELECT item_id,kind,CASE WHEN item_id='__research_display' THEN content END AS content,source_path,object_kind FROM publication_items "
        "WHERE publication_id=? ORDER BY item_id", (record["publication_id"],)))
    files = [dict(row) for row in rows if row["kind"] != DISPLAY_KIND and row["item_id"] != DISPLAY_ID]
    record["items"] = [{key: item[key] for key in ("item_id", "kind", "source_path", "object_kind")}
                       | {"ref": f"pub/{record['publication_id']}#{item['item_id']}"} for item in files]
    record["display"] = None
    displays = [row for row in rows if row["item_id"] == DISPLAY_ID and row["kind"] == DISPLAY_KIND]
    if len(displays) == 1:
        try:
            raw = displays[0]["content"]
            if len(raw.encode("utf-8")) > 16384:
                return record
            value = json.loads(raw)
            if value.get("schema") == DISPLAY_SCHEMA:
                record["display"] = normalize_display(value, files)
        except (ValueError, TypeError, AttributeError, ValidationError):
            pass
    return record
