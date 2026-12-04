"""Schema-4 knowledge, retrieval, context, and specialist ledgers.

The database is authoritative. Markdown files under ``.research/memory`` are
read-only projections and can always be rebuilt from these tables.
"""

from __future__ import annotations

from . import frozen_refs, field_checks, checkpoint_receipts, revision_presets

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import sqlite3
from typing import Any
from uuid import uuid4

from .errors import (ConflictError, NotFoundError, ValidationError,
                     CheckpointBaseRequired, CheckpointBaseMismatch, CheckpointConflict)


MEMORY_SCHEMA = """
CREATE TABLE IF NOT EXISTS knowledge_entries (
 knowledge_id TEXT PRIMARY KEY, kind TEXT NOT NULL, node_id TEXT,
 created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_revisions (
 knowledge_id TEXT NOT NULL REFERENCES knowledge_entries(knowledge_id),
 revision INTEGER NOT NULL, statement TEXT NOT NULL, scope TEXT NOT NULL,
 conditions TEXT NOT NULL, status TEXT NOT NULL, evidence_refs TEXT NOT NULL,
 source_identity TEXT NOT NULL, dependencies TEXT NOT NULL,
 supersedes TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL,
 source_sequence INTEGER,
 PRIMARY KEY(knowledge_id,revision)
);
CREATE TABLE IF NOT EXISTS node_questions (
 node_id TEXT PRIMARY KEY REFERENCES nodes(node_id), knowledge_id TEXT NOT NULL,
 revision INTEGER NOT NULL, created_at TEXT NOT NULL,
 FOREIGN KEY(knowledge_id,revision) REFERENCES knowledge_revisions(knowledge_id,revision)
);
CREATE TABLE IF NOT EXISTS node_checkpoints (
 checkpoint_id TEXT PRIMARY KEY, node_id TEXT REFERENCES nodes(node_id),
 revision INTEGER NOT NULL, state TEXT NOT NULL, source_identity TEXT NOT NULL,
 created_at TEXT NOT NULL, UNIQUE(node_id,revision)
);
CREATE TABLE IF NOT EXISTS publication_knowledge (
 publication_id TEXT NOT NULL REFERENCES publications(publication_id),
 knowledge_id TEXT NOT NULL, revision INTEGER NOT NULL,
 PRIMARY KEY(publication_id,knowledge_id,revision),
 FOREIGN KEY(knowledge_id,revision) REFERENCES knowledge_revisions(knowledge_id,revision)
);
CREATE TABLE IF NOT EXISTS knowledge_search (
 knowledge_ref TEXT PRIMARY KEY, original TEXT NOT NULL,
 zh_bigrams TEXT NOT NULL, zh_chars TEXT NOT NULL, terms TEXT NOT NULL,
 tokenizer_version TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_packs (
 pack_id TEXT PRIMARY KEY, body TEXT NOT NULL, dependencies TEXT NOT NULL,
 policy_version TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_requests (
 context_id INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT UNIQUE NOT NULL,
 host_id TEXT NOT NULL,
 session_id TEXT NOT NULL, turn INTEGER, step INTEGER, purpose TEXT,
 pack_id TEXT REFERENCES context_packs(pack_id), source_sequence INTEGER,
 selection TEXT NOT NULL, size_estimate INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS specialist_tasks (
 task_id TEXT PRIMARY KEY, operation_id TEXT UNIQUE NOT NULL,
 parent_session_id TEXT NOT NULL, child_session_id TEXT UNIQUE,
 node_id TEXT, attempt_id TEXT, purpose TEXT NOT NULL, label TEXT NOT NULL,
 prompt TEXT NOT NULL, inputs TEXT NOT NULL, state TEXT NOT NULL,
 result TEXT, error TEXT, exit_verified INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 context_mode TEXT NOT NULL DEFAULT 'research'
);
CREATE TABLE IF NOT EXISTS specialist_bindings (
 session_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES specialist_tasks(task_id),
 parent_session_id TEXT NOT NULL, node_id TEXT, attempt_id TEXT,
 permission TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS guidance_sources (
 guidance_id TEXT PRIMARY KEY, path TEXT NOT NULL, version TEXT NOT NULL,
 content_hash TEXT NOT NULL, section_index TEXT NOT NULL,
 active INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS review_todos (
 todo_id TEXT PRIMARY KEY, trigger_kind TEXT NOT NULL, trigger_ref TEXT NOT NULL,
 node_id TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(trigger_kind,trigger_ref)
);
"""

KINDS = {"observation", "hypothesis", "lesson", "decision", "open_question", "claim"}
STATUSES = {"proposed", "working", "disputed", "superseded", "retracted"}
# Hosts without autonomous dispatch replace the role and control blocks; the
# default (None) keeps the DSH wording byte for byte.
CONTEXT_PROFILES = {None, "opencode-manual", "opencode-auto"}
OPENCODE_AUTO_MAIN_COORDINATION = (
    "You coordinate this research project autonomously; the engine keeps you working turn "
    "after turn. Each turn read project state and act. Propose bounded nodes with "
    "research_propose (question, plan, acceptance criteria, typed predecessors), dispatch "
    "with research_dispatch, and call research_wait when waiting on active tasks. You have "
    "no file write/edit tools: coding, experiments, and creating or editing deliverable "
    "files belong to node executors. Synthesize arriving results: record sourced knowledge, "
    "revise or retract superseded claims, and propose follow-up nodes where evidence or "
    "verification is missing rather than opening duplicate branches. Use "
    "research_review_scope with exact refs and reason when adopting materials ([] clears "
    "it; no checkpoint needed). Read review_obligations, link reports via research_relate "
    "label=reviews, and dispose of or explicitly account for review_challenges. Only when "
    "budget_snapshot.phase is wind_down, prioritize delivering the best current work and "
    "dispatch only for critical gaps. "
)
OPENCODE_AUTO_MAIN_CONCLUSIONS = {
    "legacy-v1": (
        "When the goal is answered, or further work cannot change the conclusion, publish a final "
        "report with research_publish (status complete; set is_deliverable=true to designate the "
        "deliverable and optional export_to to copy an existing frozen file item to a target path) "
        "and call research_conclude with summary, final_ref, outcome (answered/partial/unresolved), "
        "gaps, review {status,refs,limitations}, and optional export_to. Review declares coverage, "
        "not correctness: unreviewed/partial needs limitations; partial/reviewed needs frozen review "
        "refs; partial/unresolved needs gaps. "
    ),
    "evidence-v1": (
        "When the goal is answered, or further work cannot change the conclusion, call "
        "research_prepare_conclusion with a current evidence snapshot; read every page of the "
        "returned draft in the same model request, publish the bound final report with "
        "research_publish (status complete; optional is_deliverable=true), then call "
        "research_conclude with summary, final_ref, draft_id, and optional export_to (to copy "
        "an existing frozen file item atomically). Outcome and review come from the draft. "
    ),
}
OPENCODE_AUTO_MAIN_EXPLORATION = {
    "auto_inactive": (
        "Exploration control is auto: run clear single-path delivery directly via "
        "research_propose and research_dispatch. For selection/discovery choices with competing "
        "routes, or when results falsify a key assumption before large effort, call "
        "research_exploration (action=enable). Call research_exploration (action=ask) only when "
        "goal ambiguity or a high-cost route tradeoff needs human judgment. "
    ),
    "active": (
        "Exploration is active: manage scopes, routes and choices via research_scope, "
        "research_route and research_decide; call research_exploration (action=ask) only when "
        "goal ambiguity or a high-cost route tradeoff needs human judgment. "
    ),
}
OPENCODE_AUTO_MAIN_SUFFIX = (
    "Messages starting with 【Research 自动推进】 come from the research engine; other user "
    "messages are guidance from the human lead: follow them and keep going."
)


def _main_role_text(config):
    from .exploration_store import _exploration_mode
    mode = _exploration_mode(config)
    active = config.get("exploration_policy") == "exploration-v1"
    exploration = (
        OPENCODE_AUTO_MAIN_EXPLORATION["active"]
        if active
        else OPENCODE_AUTO_MAIN_EXPLORATION["auto_inactive"]
        if mode == "auto"
        else ""
    )
    contract = config.get("conclusion_contract", "legacy-v1")
    passage = OPENCODE_AUTO_MAIN_CONCLUSIONS.get(contract, OPENCODE_AUTO_MAIN_CONCLUSIONS["legacy-v1"])
    return OPENCODE_AUTO_MAIN_COORDINATION + exploration + passage + OPENCODE_AUTO_MAIN_SUFFIX


OPENCODE_AUTO_ROLES = {
    "main": _main_role_text({}),
    "node_core": (
        "You execute one research node for the coordinator inside the task workspace directory; keep "
        "inputs unchanged. Plan briefly, run the experiments or analysis, and update checkpoints with "
        "research_checkpoint. Publish reports and data via research_publish; record observations and "
        "claims via research_record citing your publication; use research_consume only for uncited "
        "adoptions. When an independent check or second view would help (e.g., auditing an analysis "
        "or verifying nontrivial work), delegate read-only specialists via research_delegate (single "
        "task or tasks[] batch) with exact refs and questions, checking node_specialists to avoid "
        "duplicate reviews and judging reports on evidence; use context_mode blind with published "
        "files when the reviewer must not see your reasoning. Only if budget_snapshot.phase is "
        "wind_down, prioritize publishing your best results and calling research_finish. When "
        "answered or blocked, call research_finish (finished or stopped). Publish new evidence, "
        "limits and suggested next steps before finishing. For normal completion with no extra "
        "information, copy the last complete publication summary verbatim into research_finish.summary; "
        "a different summary remains valid and is treated as new information. Do not dispatch nodes. "
        "Messages starting with 【Research 自动推进】 come from the engine; other user messages are "
        "guidance: follow them."
    ),
    "specialist": (
        "You are a read-only specialist working for one research node. Answer only the assigned "
        "question from the assigned materials, the node workspace and the research records, using "
        "the read-only tools you have; you cannot run commands, change files or research records, "
        "or start other agents. Your final reply is the report returned to the node executor: give "
        "each finding with the evidence behind it (file paths or research references), state what "
        "remains uncertain, and say plainly that the task is incomplete when the evidence is "
        "insufficient."
    ),
}
OPENCODE_AUTO_CONTROL = (
    "Use research tools to change the ledger. Never edit .research or issue SQL repairs. Record "
    "acceptance criteria in plans and checkpoints. A complete publication is a finished "
    "deliverable, not scientific success; report evidence, gaps and stopping reasons. When "
    "publishing you may add display metadata (short title, overview, grouped plain-text points in "
    "the research goal language) and set primary_item_id only for an actual attached file; "
    "missing display never blocks publication. Do not ask the user for confirmation between steps; "
    "decide and continue."
)
OPENCODE_MANUAL_ROLE = (
    "You lead this research project with the user; this host has no autonomous dispatch or "
    "delegation. Plan, propose nodes with research_propose, record sourced "
    "knowledge with research_record, publish stage materials with research_publish and link "
    "materials with research_relate. When identity.node_id is set this session is working on "
    "that node: do the node's work here, keep its checkpoint current (research_checkpoint), "
    "publish its results and record adopted materials with research_consume only when not already cited. "
    "The user starts, switches and ends node work with /research work; suggest a switch when the "
    "work calls for it instead of assuming it. If the user requests plan confirmation, submit the "
    "complete plan and wait; clarification answers alone do not approve it."
)
OPENCODE_MANUAL_CONTROL = (
    "Use research tools to change the ledger. Never edit .research or issue SQL repairs. Record "
    "acceptance criteria in plans and checkpoints. A complete publication is a finished "
    "deliverable, not scientific success; report evidence, gaps and stopping reasons. When "
    "publishing you may add display metadata (short title, overview, grouped plain-text points in "
    "the research goal language) and set primary_item_id only for an actual attached file; "
    "missing display never blocks publication."
)
TOKENIZER_VERSION = "cjk-bigram-v1"
_CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]+")
_TERMS = re.compile(r"[A-Za-z][A-Za-z0-9_.:/#@+-]*|\d+(?:\.\d+)*")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _encoded(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False)


def bounded_value(value: Any, limit: int) -> Any:
    """Keep valid structured previews, preserving every mapping key at small limits."""
    if len(_encoded(value)) <= limit:
        return value

    def trim(item, width):
        if isinstance(item, str):
            return item if len(item) <= width else item[:width] + "… [expand source]"
        if isinstance(item, dict):
            return {key: trim(val, width) for key, val in item.items()}
        if isinstance(item, list):
            kept = [trim(val, width) for val in item[: max(1, width // 40)]]
            if len(kept) < len(item):
                kept.append({"omitted_count": len(item) - len(kept)})
            return kept
        return item

    for width in (1200, 600, 300, 150, 60, 20, 0):
        preview = trim(value, width)
        if len(_encoded(preview)) <= limit:
            return preview
    return {"preview": "Source exceeds this view; use research_query", "truncated": True}


def _require_text(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{label} must be nonempty text")
    return value.strip()


def _json_value(value: Any, label: str, default: Any) -> Any:
    if value is None:
        return default
    try:
        return json.loads(_encoded(value))
    except (TypeError, ValueError) as exc:
        raise ValidationError(f"{label} must be finite JSON") from exc


def tokenize(text: str) -> tuple[str, str, str]:
    bigrams: list[str] = []
    chars: list[str] = []
    for run in _CJK.findall(text):
        chars.extend(run)
        bigrams.extend(run[i : i + 2] for i in range(max(0, len(run) - 1)))
    terms = [item.casefold() for item in _TERMS.findall(text)]
    return " ".join(bigrams), " ".join(chars), " ".join(terms)


# Explicit column list. The historical statements were positional with
# thirteen placeholders, so schema 7's added ``motivated_by`` column broke
# them silently at write time; never reintroduce ``VALUES(?,?,...)`` here.
_LEGACY_REVISION_COLUMNS = (
    "knowledge_id,revision,statement,scope,conditions,status,evidence_refs,"
    "source_identity,dependencies,supersedes,author,created_at,source_sequence"
)
_REVISION_COLUMNS = _LEGACY_REVISION_COLUMNS + ",motivated_by,asserted_at,execution_refs,checks"
_REVISION_INSERT = (
    f"INSERT INTO knowledge_revisions ({_REVISION_COLUMNS})"
    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
)
_REVISION_INSERT_IGNORE = (
    f"INSERT OR IGNORE INTO knowledge_revisions ({_LEGACY_REVISION_COLUMNS})"
    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
)


def write_support_edge(
    db: sqlite3.Connection,
    user_ref: str,
    used_ref: str,
    flags: dict,
    created_at: str,
    sequence: int,
) -> None:
    """Insert or merge one edge.

    Must not be ``INSERT OR IGNORE``: the same pair of versions can be linked
    through ``dependencies`` and ``evidence_refs`` at once, and ignoring the
    second write would drop a source label that rule R2 requires be kept.
    """
    db.execute(
        "INSERT INTO knowledge_support_edges"
        " (user_ref,used_ref,from_dependencies,from_evidence,created_at,source_sequence)"
        " VALUES (?,?,?,?,?,?)"
        " ON CONFLICT(user_ref,used_ref) DO UPDATE SET"
        "  from_dependencies=MAX(from_dependencies,excluded.from_dependencies),"
        "  from_evidence=MAX(from_evidence,excluded.from_evidence)",
        (
            user_ref,
            used_ref,
            flags["from_dependencies"],
            flags["from_evidence"],
            created_at,
            sequence,
        ),
    )


def _knowledge_ref(knowledge_id: str, revision: int) -> str:
    return f"knowledge/{knowledge_id}@{revision}"


def parse_knowledge_ref(value: str) -> tuple[str, int]:
    match = re.fullmatch(r"knowledge/([A-Za-z0-9_-]+)@(\d+)", value or "")
    if not match:
        raise ValidationError(f"Invalid knowledge reference: {value}")
    return match.group(1), int(match.group(2))


def is_knowledge_ref(value: Any) -> bool:
    return isinstance(value, str) and bool(
        re.fullmatch(r"knowledge/([A-Za-z0-9_-]+)@(\d+)", value)
    )


def support_refs(dependencies: Any, evidence_refs: Any) -> dict[str, dict]:
    """The unified knowledge propagation basis of rule R2.

    ``dedup(K-typed dependencies ∪ K-typed evidence_refs)``, each entry
    carrying which field produced it. Propagation, impact queries and the
    publication check all consume this one view; reading ``dependencies``
    alone is the single most likely implementation error, because clearing
    that field does not detach a version whose ``evidence_refs`` still cites
    the same knowledge version.

    References to frozen material (snapshots, publication items) are terminal
    and never appear here.
    """

    def listed(value: Any) -> list:
        if isinstance(value, str):
            try:
                value = json.loads(value or "[]")
            except json.JSONDecodeError:
                return []
        return value if isinstance(value, list) else []

    edges: dict[str, dict] = {}
    for field, refs in (
        ("from_dependencies", listed(dependencies)),
        ("from_evidence", listed(evidence_refs)),
    ):
        for ref in refs:
            if not is_knowledge_ref(ref):
                continue
            flags = edges.setdefault(ref, {"from_dependencies": 0, "from_evidence": 0})
            flags[field] = 1
    return edges


def _execute_schema(db: sqlite3.Connection, schema: str = MEMORY_SCHEMA) -> None:
    """Execute the simple schema DDL without ``executescript``'s implicit commit."""
    for statement in schema.split(";"):
        statement = statement.strip()
        if statement:
            db.execute(statement)


def migrate_schema4(path: Path) -> None:
    with sqlite3.connect(path, isolation_level=None) as db:
        db.row_factory = sqlite3.Row
        version = int(db.execute("PRAGMA user_version").fetchone()[0])
        if version == 4:
            return
        if version != 3:
            raise ValidationError(f"Expected schema 3, found {version}")
        backup = path.parent / "schema-3-backup.sqlite3"
        if not backup.exists():
            temporary = backup.with_suffix(".tmp")
            with sqlite3.connect(temporary) as target:
                db.backup(target)
            temporary.replace(backup)
        db.execute("BEGIN IMMEDIATE")
        try:
            _execute_schema(db)
            node_columns = {row[1] for row in db.execute("PRAGMA table_info(nodes)")}
            if "question_ref" not in node_columns:
                db.execute("ALTER TABLE nodes ADD COLUMN question_ref TEXT")
            item_columns = {row[1] for row in db.execute("PRAGMA table_info(publication_items)")}
            if "knowledge_refs" not in item_columns:
                db.execute(
                    "ALTER TABLE publication_items ADD COLUMN knowledge_refs TEXT NOT NULL DEFAULT '[]'"
                )
            for node in db.execute("SELECT * FROM nodes WHERE question_ref IS NULL ORDER BY rowid"):
                kid = "K-legacy-" + hashlib.sha256(node["node_id"].encode()).hexdigest()[:16]
                created = node["created_at"] or _now()
                source = {"kind": "legacy-node", "node_id": node["node_id"]}
                db.execute(
                    "INSERT OR IGNORE INTO knowledge_entries VALUES(?,?,?,?)",
                    (kid, "open_question", node["node_id"], created),
                )
                db.execute(
                    _REVISION_INSERT_IGNORE,
                    (
                        kid,
                        1,
                        node["question"],
                        "{}",
                        "{}",
                        "working",
                        "[]",
                        _encoded(source),
                        "[]",
                        "[]",
                        "legacy-migration",
                        created,
                        None,
                    ),
                )
                ref = _knowledge_ref(kid, 1)
                db.execute(
                    "UPDATE nodes SET question_ref=? WHERE node_id=?", (ref, node["node_id"])
                )
                db.execute(
                    "INSERT OR IGNORE INTO node_questions VALUES(?,?,?,?)",
                    (node["node_id"], kid, 1, created),
                )
            db.execute("PRAGMA user_version=4")
            db.commit()
        except BaseException:
            db.rollback()
            raise


def _epistemic():
    """Imported lazily: :mod:`epistemic` depends on this module's helpers."""
    from . import epistemic

    return epistemic


class MemoryStore:
    @staticmethod
    def _create_memory_schema(db: sqlite3.Connection) -> None:
        _execute_schema(db)
        try:
            db.execute(
                "CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(knowledge_ref UNINDEXED,original,zh_bigrams,zh_chars,terms,tokenize='unicode61')"
            )
        except sqlite3.OperationalError:
            pass

    @staticmethod
    def _latest_revision(db: sqlite3.Connection, knowledge_id: str) -> sqlite3.Row:
        row = db.execute(
            "SELECT e.kind,e.node_id,r.* FROM knowledge_entries e JOIN knowledge_revisions r USING(knowledge_id) WHERE e.knowledge_id=? ORDER BY r.revision DESC LIMIT 1",
            (knowledge_id,),
        ).fetchone()
        if not row:
            raise NotFoundError(f"Unknown knowledge item: {knowledge_id}")
        return row

    @staticmethod
    def _decode_knowledge(row: sqlite3.Row, db=None) -> dict:
        value = dict(row)
        for key in (
            "scope",
            "conditions",
            "evidence_refs",
            "source_identity",
            "dependencies",
            "supersedes",
        ):
            value[key] = json.loads(value[key])
        # Added by schema 7; decode it too or it leaks as a raw JSON string.
        value["motivated_by"] = json.loads(value.get("motivated_by") or "[]")
        value["asserted_at"] = json.loads(value.get("asserted_at") or "null")
        value["execution_refs"] = json.loads(value.get("execution_refs") or "[]")
        value["checks"] = json.loads(value.get("checks") or "[]")
        value["ref"] = _knowledge_ref(value["knowledge_id"], value["revision"])
        if db is not None:
            value["field_checks"] = field_checks.read(db, value["ref"])
        return value

    def _validate_evidence(self, db: sqlite3.Connection, refs: list[str]) -> None:
        for ref in refs:
            if ref.startswith("knowledge/"):
                kid, revision = parse_knowledge_ref(ref)
                if not db.execute(
                    "SELECT 1 FROM knowledge_revisions WHERE knowledge_id=? AND revision=?",
                    (kid, revision),
                ).fetchone():
                    raise NotFoundError(f"Unknown research reference: {ref}")
            else:
                self._require_legacy_ref(db, ref)

    def _require_legacy_ref(self, db: sqlite3.Connection, ref: str) -> None:
        if frozen_refs.is_frozen(ref):
            frozen_refs.require(db, self.root, ref)
            return
        if db.execute("SELECT 1 FROM nodes WHERE node_id=?", (ref,)).fetchone():
            return
        if db.execute("SELECT 1 FROM legacy_refs WHERE ref=?", (ref,)).fetchone():
            return
        if db.execute("SELECT 1 FROM notes WHERE note_id=?", (ref,)).fetchone():
            return
        if db.execute("SELECT 1 FROM attempts WHERE attempt_id=?", (ref,)).fetchone():
            return
        if db.execute("SELECT 1 FROM snapshots WHERE snapshot_id=?", (ref,)).fetchone():
            return
        raise NotFoundError(f"Unknown research reference: {ref}")

    @staticmethod
    def _index_knowledge(db: sqlite3.Connection, value: dict) -> None:
        ref = value["ref"]
        original = "\n".join(
            [value["statement"], _encoded(value["scope"]), _encoded(value["conditions"])]
        )
        bigrams, chars, terms = tokenize(original)
        db.execute(
            "INSERT OR REPLACE INTO knowledge_search VALUES(?,?,?,?,?,?)",
            (ref, original, bigrams, chars, terms, TOKENIZER_VERSION),
        )
        try:
            db.execute("DELETE FROM knowledge_fts WHERE knowledge_ref=?", (ref,))
            db.execute(
                "INSERT INTO knowledge_fts VALUES(?,?,?,?,?)",
                (ref, original, bigrams, chars, terms),
            )
        except sqlite3.OperationalError:
            pass

    def _write_relations_in_tx(
        self, db: sqlite3.Connection, version_ref: str, relations: list, created_at: str, asserted_at: dict | None = None
    ) -> list:
        epistemic = _epistemic()
        checked = epistemic.normalise_relations(relations, version_ref)
        return epistemic.write_declared_relations(
            db,
            version_ref=version_ref,
            relations=checked,
            operation_id=asserted_at["operation_id"] if asserted_at else created_at,
            asserted_at=asserted_at,
            created_at=created_at,
            next_id=self._next,
        )

    @staticmethod
    def sync_support_edges(db: sqlite3.Connection, value: dict) -> None:
        """Materialise rule R2's basis view for one freshly written version.

        Edges belong to the version that declared them, so a revision only
        adds its own rows; earlier versions keep theirs and stay traceable
        (R3). ``motivated_by`` is deliberately not consulted: heuristic links
        do not propagate (R4).
        """
        for used_ref, flags in support_refs(
            value.get("dependencies"), value.get("evidence_refs")
        ).items():
            write_support_edge(
                db,
                value["ref"],
                used_ref,
                flags,
                value["created_at"],
                int(value.get("source_sequence") or 0),
            )

    @staticmethod
    def queue_review_in_tx(
        db: sqlite3.Connection, trigger_kind: str, trigger_ref: str, node_id: str | None
    ) -> None:
        at = _now()
        todo_id = "RV-" + hashlib.sha256(f"{trigger_kind}:{trigger_ref}".encode()).hexdigest()[:20]
        db.execute(
            "INSERT OR IGNORE INTO review_todos VALUES(?,?,?,?,?,?,?)",
            (todo_id, trigger_kind, trigger_ref, node_id, "pending", at, at),
        )
        from .review_lifecycle import candidate
        candidate(db, todo_id, trigger_kind, trigger_ref, node_id, at)

    @staticmethod
    def _offline_asserted_at(operation_id: str) -> dict:
        return dict(host_id="native_store", session_id="native_store", turn=None, operation_id=operation_id)

    @staticmethod
    def _reject_asserted_at(fields: dict) -> None:
        if "asserted_at" in fields or (isinstance(fields.get("changes"), dict) and "asserted_at" in fields["changes"]):
            raise ValidationError("asserted_at is server-managed")

    def _execution_refs(self, db: sqlite3.Connection, refs: list) -> list[dict]:
        if not isinstance(refs, list) or not all(isinstance(ref, str) for ref in refs):
            raise ValidationError("execution_refs must be a list of strings")
        checked = []
        for ref in refs:
            prefix, _, identifier = ref.partition(":")
            if prefix == "session":
                exists = db.execute("SELECT 1 FROM workflow_sessions WHERE session_id=? UNION ALL SELECT 1 FROM exploration_tasks WHERE session_id=? LIMIT 1", (identifier, identifier)).fetchone()
                reason = None if exists else "not_found"
            elif prefix in {"attempt", "event"}:
                table, column = ("attempts", "attempt_id") if prefix == "attempt" else ("events", "event_id")
                reason = None if db.execute(f"SELECT 1 FROM {table} WHERE {column}=?", (identifier,)).fetchone() else "not_found"
            elif frozen_refs.is_frozen(ref):
                resolution = frozen_refs.resolve(db, self.root, ref)
                reason = resolution["reason"] if resolution["outcome"] != "resolved" else (None if resolution["object"] else "not_an_object")
            else:
                reason = "unsupported_form"
            checked.append(dict(ref=ref, status="linked" if reason is None else "unlinked", reason=reason))
        return checked

    def record_knowledge(
        self, fields: dict, request_id: str, *, execution_identity: tuple[str, str] | None = None,
        asserted_at: dict | None = None
    ) -> dict:
        self._reject_asserted_at(fields)
        if {'preset', 'preserve_sources', 'no_new_evidence'} & fields.keys():
            raise ValidationError('preset and source preservation apply to revise, not record')
        asserted_at = asserted_at or self._offline_asserted_at(request_id)
        kind = fields.get("kind")
        if kind not in KINDS:
            raise ValidationError("Invalid knowledge kind")
        status = fields.get("status", "proposed")
        if status not in STATUSES:
            raise ValidationError("Invalid knowledge status")
        statement = _require_text(fields.get("statement"), "statement")
        evidence = _json_value(fields.get("evidence_refs"), "evidence_refs", [])
        dependencies = _json_value(fields.get("dependencies"), "dependencies", [])
        for parameter in ("affected_scope_mode", "affected_scope", "change_kind"):
            if fields.get(parameter):
                # Change-event parameters belong to a revision. Accepting them
                # here would silently drop a declaration the caller believed
                # they had made (A0_SCHEMA.md §7.1).
                raise ValidationError(f"{parameter} applies to revise, not record")
        raw_relations = fields.get("relations")
        is_v2 = fields.get("_contract_version") == "r2-v2"
        if is_v2:
            evidence = [frozen_refs.canonicalize_ref(x) if isinstance(x, str) else x for x in evidence]
            dependencies = [frozen_refs.canonicalize_ref(x) if isinstance(x, str) else x for x in dependencies]
        relations = [] if is_v2 else _epistemic().normalise_relations(raw_relations)
        for target in _epistemic().grounded_targets(relations):
            if target not in dependencies:
                dependencies.append(target)
        if not isinstance(evidence, list) or not all(isinstance(x, str) for x in evidence):
            raise ValidationError("evidence_refs must be strings")
        if not isinstance(dependencies, list) or not all(isinstance(x, str) for x in dependencies):
            raise ValidationError("dependencies must be strings")
        if kind in {"observation", "claim", "lesson"} and not evidence:
            raise ValidationError(f"{kind} requires at least one evidence reference")
        motivated_by = _json_value(fields.get("motivated_by"), "motivated_by", [])
        if is_v2 and isinstance(motivated_by, list):
            motivated_by = [frozen_refs.canonicalize_ref(x) if isinstance(x, str) else x for x in motivated_by]
        record_warnings: list[str] = []
        node_id_val = fields.get("node_id")
        if is_v2 and isinstance(node_id_val, str):
            node_id_val = frozen_refs.canonicalize_ref(node_id_val)
        payload = {
            "kind": kind,
            "statement": statement,
            "scope": _json_value(fields.get("scope"), "scope", {}),
            "conditions": _json_value(fields.get("conditions"), "conditions", {}),
            "status": status,
            "evidence_refs": evidence,
            "source_identity": _json_value(fields.get("source_identity"), "source_identity", {}),
            "dependencies": dependencies,
            "motivated_by": motivated_by,
            "relations": raw_relations if is_v2 else relations,
            "supersedes": [],
            "author": _require_text(fields.get("author", "research-agent"), "author"),
            "node_id": node_id_val,
            "source_sequence": fields.get("source_sequence"),
        }
        if "checks" in fields:
            payload["checks"] = fields["checks"]
        if "execution_refs" in fields:
            payload["execution_refs"] = fields["execution_refs"]
        if execution_identity is not None:
            visibility = fields.get("visibility", "node")
            if visibility not in {"node", "project"}:
                raise ValidationError("visibility must be node or project")
            if visibility == "project" and node_id_val is not None:
                if is_v2:
                    payload["node_id"] = None
                    record_warnings.append("visibility_normalized: ignored node_id because visibility='project'")
                else:
                    raise ValidationError("project visibility cannot also specify node_id")
            # Keep old request fingerprints valid: a pre-upgrade global record
            # replays its original receipt rather than changing placement.
            if "visibility" in fields:
                payload["visibility"] = visibility

        def _resolve_bare_kref(db: sqlite3.Connection, ref: str) -> str:
            canon = frozen_refs.canonicalize_ref(ref)
            if isinstance(canon, str) and canon.startswith("knowledge/") and "@" not in canon:
                kid_bare = canon[len("knowledge/"):]
                if re.fullmatch(r"K-\d+", kid_bare):
                    latest = self._latest_revision(db, kid_bare)
                    return f"knowledge/{kid_bare}@{latest['revision']}"
            return canon

        def work(db: sqlite3.Connection) -> dict:
            effective = dict(payload)
            if is_v2:
                effective["evidence_refs"] = [_resolve_bare_kref(db, r) for r in effective["evidence_refs"]]
                effective["dependencies"] = [_resolve_bare_kref(db, r) for r in effective["dependencies"]]
                effective["motivated_by"] = [
                    _resolve_bare_kref(db, r) if isinstance(r, str) else r
                    for r in effective["motivated_by"]
                ]
                rel_input = effective["relations"]
                if isinstance(rel_input, list):
                    rel_input = [
                        {**item, "target": _resolve_bare_kref(db, item["target"])}
                        if isinstance(item, dict) and isinstance(item.get("target"), str)
                        else item
                        for item in rel_input
                    ]
                norm_rels = _epistemic().normalise_relations(rel_input)
                effective["relations"] = norm_rels
                deps = list(effective["dependencies"])
                for target in _epistemic().grounded_targets(norm_rels):
                    if target not in deps:
                        deps.append(target)
                effective["dependencies"] = deps
            if execution_identity is not None and visibility == "node" and not effective["node_id"]:
                association = self._association(db, *execution_identity)
                attempt = db.execute(
                    "SELECT node_id FROM attempts WHERE association_id=? AND ended_at IS NULL",
                    (association["association_id"],),
                ).fetchone()
                if not attempt or not attempt["node_id"]:
                    raise ValidationError(
                        "No current node; specify node_id or visibility='project'"
                    )
                effective["node_id"] = attempt["node_id"]
            res = self._record_knowledge_in_tx(db, effective, asserted_at=asserted_at)
            if record_warnings:
                res["warnings"] = list(record_warnings)
            return res

        if '_contract_version' in fields:
            payload['contract_version'] = fields['_contract_version']
        return self._mutate("knowledge.record", payload, request_id, work)

    def _record_knowledge_in_tx(self, db: sqlite3.Connection, payload: dict, *, asserted_at: dict | None = None) -> dict:
        node_id = payload.get("node_id")
        if node_id and not db.execute("SELECT 1 FROM nodes WHERE node_id=?", (node_id,)).fetchone():
            raise NotFoundError(f"Unknown node: {node_id}")
        evidence = payload.get("evidence_refs", [])
        dependencies = payload.get("dependencies", [])
        self._validate_evidence(db, evidence)
        self._validate_evidence(db, dependencies)
        # Heuristic links must resolve too, but they never become support
        # edges: a motivation does not propagate invalidation (R4).
        self._validate_evidence(db, payload.get("motivated_by", []))
        checks = field_checks.declare(db, self.root, payload["kind"], payload.get("checks", []))
        kid = self._next(db, "knowledge", "K")
        at = _now()
        db.execute(
            "INSERT INTO knowledge_entries VALUES(?,?,?,?)", (kid, payload["kind"], node_id, at),
        )
        db.execute(
            _REVISION_INSERT,
            (
                kid,
                1,
                payload["statement"],
                _encoded(payload.get("scope", {})),
                _encoded(payload.get("conditions", {})),
                payload.get("status", "proposed"),
                _encoded(evidence),
                _encoded(payload.get("source_identity", {})),
                _encoded(dependencies),
                "[]",
                payload.get("author", "research-agent"),
                at,
                payload.get("source_sequence")
                if payload.get("source_sequence") is not None
                else int(
                    db.execute("SELECT COALESCE(MAX(event_id),0)+1 FROM events").fetchone()[0]
                ),
                _encoded(payload.get("motivated_by", [])),
                _encoded(asserted_at),
                _encoded(self._execution_refs(db, payload.get("execution_refs", []))),
                _encoded(checks),
            ),
        )
        value = self._decode_knowledge(self._latest_revision(db, kid))
        field_checks.evaluate(db, self.root, value["ref"], checks,
                              sequence=value["source_sequence"], created_at=at)
        self._index_knowledge(db, value)
        self.sync_support_edges(db, value)
        self._write_relations_in_tx(db, value["ref"], payload.get("relations", []), at, asserted_at)
        _epistemic().late_reference_impacts(
            db, value["ref"], value["created_at"], int(value.get("source_sequence") or 0)
        )
        self._event(db, "knowledge.recorded", {"ref": value["ref"], "node_id": node_id})
        return self._decode_knowledge(self._latest_revision(db, kid), db)

    def revise_knowledge(self, fields: dict, request_id: str, *, asserted_at: dict | None = None) -> dict:
        self._reject_asserted_at(fields)
        asserted_at = asserted_at or self._offline_asserted_at(request_id)
        is_v2 = fields.get("_contract_version") == "r2-v2"
        allow_bare_ref = bool(is_v2 and fields.get("_allow_bare_ref"))
        raw_ref = _require_text(fields.get("ref"), "ref")
        ref = frozen_refs.canonicalize_ref(raw_ref) if is_v2 else raw_ref
        bare_rev_ref = allow_bare_ref and isinstance(ref, str) and ref.startswith("knowledge/") and "@" not in ref
        if bare_rev_ref:
            kid = ref[len("knowledge/"):]
            if not re.fullmatch(r"K-\d+", kid):
                parse_knowledge_ref(ref)
            referenced_revision = None
        else:
            kid, referenced_revision = parse_knowledge_ref(ref)
        if 'preset' in fields and 'expected_revision' in fields and type(fields['expected_revision']) is not int:
            raise ValidationError('preset expected_revision must be an integer')
        expected = int(fields["expected_revision"]) if "expected_revision" in fields else referenced_revision
        raw_changes = _json_value(fields.get("changes"), "changes", {})
        raw_relations = fields.get("relations")
        if is_v2 and isinstance(raw_changes, dict) and "relations" in raw_changes:
            raw_changes = dict(raw_changes)
            lifted = raw_changes.pop("relations")
            if lifted:
                if raw_relations is None:
                    raw_relations = lifted
                elif isinstance(raw_relations, list) and isinstance(lifted, list):
                    raw_relations = [*raw_relations, *lifted]
        payload = {
            "ref": ref,
            "expected_revision": expected,
            "changes": raw_changes,
            "reason": _require_text(fields.get("reason"), "reason"),
            "source_identity": _json_value(fields.get("source_identity"), "source_identity", {}),
            "relations": raw_relations if is_v2 else _epistemic().normalise_relations(raw_relations),
            "affected_scope_mode": fields.get("affected_scope_mode"),
            "affected_scope": _json_value(fields.get("affected_scope"), "affected_scope", []),
            "change_kind": fields.get("change_kind"),
        }
        if "invalidates" in fields and fields["invalidates"] is not None:
            payload["invalidates"] = _json_value(fields["invalidates"], "invalidates", [])

        if "execution_refs" in fields:
            payload["execution_refs"] = fields["execution_refs"]

        for key in ('preset', 'preserve_sources', 'no_new_evidence'):
            if key in fields:
                payload[key] = fields[key]
        if 'preset' in payload:
            payload['preset_scope_input'] = {key: fields[key] for key in
                ('change_kind', 'affected_scope_mode', 'affected_scope') if key in fields}
        if '_append_motivation' in fields:
            payload['append_motivation'] = fields['_append_motivation']

        def _resolve_bare_kref(db: sqlite3.Connection, value: str) -> str:
            canon = frozen_refs.canonicalize_ref(value)
            if isinstance(canon, str) and canon.startswith("knowledge/") and "@" not in canon:
                kid_bare = canon[len("knowledge/"):]
                if re.fullmatch(r"K-\d+", kid_bare):
                    latest = self._latest_revision(db, kid_bare)
                    return f"knowledge/{kid_bare}@{latest['revision']}"
            return canon

        def work(db: sqlite3.Connection) -> dict:
            current = self._decode_knowledge(self._latest_revision(db, kid))
            eff_expected = current["revision"] if expected is None else expected
            if current["revision"] != eff_expected:
                raise ConflictError(
                    f"knowledge revision conflict: expected {eff_expected}, current {current['revision']}"
                )
            changes = dict(payload["changes"]) if isinstance(payload["changes"], dict) else payload["changes"]
            if 'append_motivation' in payload:
                app_mot = _resolve_bare_kref(db, payload['append_motivation']) if is_v2 else payload['append_motivation']
                changes = {**changes, 'motivated_by': sorted(set([*current['motivated_by'], app_mot]))}
            allowed = {
                "statement",
                "scope",
                "conditions",
                "status",
                "evidence_refs",
                "dependencies",
                "motivated_by",
                "checks",
                "author",
            }
            if not isinstance(changes, dict) or set(changes) - allowed:
                raise ValidationError("Unsupported knowledge revision fields")
            if is_v2:
                for ref_list_key in ("evidence_refs", "dependencies", "motivated_by"):
                    if ref_list_key in changes and isinstance(changes[ref_list_key], list):
                        changes[ref_list_key] = [
                            _resolve_bare_kref(db, r) if isinstance(r, str) else r
                            for r in changes[ref_list_key]
                        ]
                rel_input = payload["relations"]
                if isinstance(rel_input, list):
                    rel_input = [
                        {**item, "target": _resolve_bare_kref(db, item["target"])}
                        if isinstance(item, dict) and isinstance(item.get("target"), str)
                        else item
                        for item in rel_input
                    ]
                norm_relations = _epistemic().normalise_relations(rel_input)
            else:
                norm_relations = payload["relations"]
            value = {**current, **changes}
            if value["status"] not in STATUSES:
                raise ValidationError("Invalid knowledge status")
            value["statement"] = _require_text(value["statement"], "statement")
            for key in ("scope", "conditions"):
                value[key] = _json_value(value[key], key, {})
            for target in _epistemic().grounded_targets(norm_relations):
                listed = value.get("dependencies") or []
                if not isinstance(listed, list):
                    listed = []
                if target not in listed:
                    value["dependencies"] = [*listed, target]
            for key in ("evidence_refs", "dependencies", "motivated_by"):
                value[key] = _json_value(value[key], key, [])
                if not isinstance(value[key], list) or not all(
                    isinstance(x, str) for x in value[key]
                ):
                    raise ValidationError(f"{key} must be strings")
                self._validate_evidence(db, [ref for ref in value[key] if ref not in current[key]])
            value["checks"] = field_checks.declare(db, self.root, value["kind"], value["checks"],
                                                  current=current["checks"])
            auto_inferred = False
            if 'preset' in payload:
                if referenced_revision is not None and eff_expected != referenced_revision:
                    raise ValidationError('preset expected_revision must match the fixed ref')
                change_fields = revision_presets.expand(payload, current)
                preserve = revision_presets.sources(payload, current, value)
            elif is_v2:
                auto_inferred = True
                raw_inv = payload.get("invalidates")
                if raw_inv is not None:
                    if not isinstance(raw_inv, list) or not all(isinstance(x, str) for x in raw_inv):
                        raise ValidationError("invalidates must be a list of exact version references")
                    inv_list = [_resolve_bare_kref(db, x) for x in raw_inv]
                else:
                    inv_list = None
                inferred_kind = payload.get("change_kind")
                inferred_mode = payload.get("affected_scope_mode")
                inferred_scope = list(payload.get("affected_scope") or [])
                if inv_list is not None and not inferred_scope:
                    inferred_scope = list(inv_list)
                retracts_now = value["status"] == "retracted" and current["status"] != "retracted"
                if retracts_now:
                    inferred_kind = inferred_kind or "retract"
                    inferred_mode = inferred_mode or "versions"
                    if inferred_mode == "versions" and not inferred_scope:
                        inferred_scope = [current["ref"]]
                elif inferred_scope:
                    inferred_kind = inferred_kind or "correct"
                    inferred_mode = inferred_mode or "versions"
                elif inferred_kind in {"retract", "correct", "narrow"}:
                    inferred_mode = inferred_mode or "versions"
                    if inferred_mode == "versions" and not inferred_scope:
                        inferred_scope = [current["ref"]]
                elif inferred_kind == "reword":
                    inferred_mode = inferred_mode or "none"
                    if inferred_mode != "versions":
                        inferred_scope = []
                else:
                    # Pure deterministic diff inference when neither kind nor scope declared.
                    # Never silently assume a changed natural-language statement is a no-impact reword;
                    # authors doing pure wording edits declare change_kind='reword' explicitly.
                    substantive = any(value[k] != current[k] for k in ("evidence_refs", "dependencies", "checks"))
                    statement_changed = value["statement"] != current["statement"]
                    narrowed = any(value[k] != current[k] for k in ("scope", "conditions"))
                    if substantive or statement_changed:
                        inferred_kind = "correct"
                        inferred_mode = inferred_mode or "versions"
                        if inferred_mode == "versions" and not inferred_scope:
                            inferred_scope = [current["ref"]]
                    elif narrowed:
                        inferred_kind = "narrow"
                        inferred_mode = inferred_mode or "versions"
                        if inferred_mode == "versions" and not inferred_scope:
                            inferred_scope = [current["ref"]]
                    else:
                        inferred_kind = "reword"
                        inferred_mode = inferred_mode or "none"
                        if inferred_mode != "versions":
                            inferred_scope = []
                change_fields = {
                    "change_kind": inferred_kind,
                    "affected_scope_mode": inferred_mode,
                    "affected_scope": inferred_scope,
                }
                if "preserve_sources" in payload or "no_new_evidence" in payload:
                    preserve = revision_presets.sources(payload, current, value)
                else:
                    sources_unchanged = all(
                        value[k] == current[k]
                        for k in ("evidence_refs", "dependencies", "motivated_by", "checks")
                    )
                    preserve = (
                        inferred_kind in {"reword", "narrow"}
                        and ("execution_refs" not in payload)
                        and sources_unchanged
                        and bool(current.get("execution_refs"))
                    )
            else:
                change_fields = payload
                preserve = revision_presets.sources(payload, current, value)
            execution_refs = current['execution_refs'] if preserve else self._execution_refs(db, payload.get('execution_refs', []))
            revision = current["revision"] + 1
            at = _now()
            supersedes = [current["ref"]]
            db.execute(
                _REVISION_INSERT,
                (
                    kid,
                    revision,
                    value["statement"],
                    _encoded(value["scope"]),
                    _encoded(value["conditions"]),
                    value["status"],
                    _encoded(value["evidence_refs"]),
                    _encoded(payload["source_identity"]),
                    _encoded(value["dependencies"]),
                    _encoded(supersedes),
                    value.get("author", current["author"]),
                    at,
                    int(db.execute("SELECT COALESCE(MAX(event_id),0)+1 FROM events").fetchone()[0]),
                    _encoded(value["motivated_by"]),
                    _encoded(asserted_at),
                    # Omission stays empty; only explicit no-new-evidence preservation copies prior sources.
                    _encoded(execution_refs),
                    _encoded(value["checks"]),
                ),
            )
            fresh = self._decode_knowledge(self._latest_revision(db, kid))
            field_checks.evaluate(db, self.root, fresh["ref"], fresh["checks"],
                                  sequence=fresh["source_sequence"], created_at=at)
            self._index_knowledge(db, fresh)
            self.sync_support_edges(db, fresh)
            self._write_relations_in_tx(db, fresh["ref"], norm_relations, at, asserted_at)
            mode, resolved_scope, change_kind = _epistemic().validate_change(
                mode=change_fields["affected_scope_mode"],
                scope=change_fields["affected_scope"],
                kind=change_fields["change_kind"],
                knowledge_id=kid,
                new_revision=revision,
                retracts=(
                    value["status"] == "retracted" and current["status"] != "retracted"
                ),
            )
            sequence = int(fresh.get("source_sequence") or 0)
            change = _epistemic().apply_change(
                db,
                change_id=self._next(db, "knowledge_changes", "CH"),
                knowledge_id=kid,
                new_revision=revision,
                kind=change_kind,
                mode=mode,
                scope=resolved_scope,
                reason=payload["reason"],
                operation_id=request_id,
                created_at=at,
                sequence=sequence,
            )
            # A revision may itself cite a version that an earlier change
            # already invalidated; that is a late reference, not a new change.
            _epistemic().late_reference_impacts(db, fresh["ref"], at, sequence)
            self._event(
                db,
                "knowledge.revised",
                {
                    "ref": fresh["ref"],
                    "supersedes": current["ref"],
                    "reason": payload["reason"],
                    "change_id": change["change_id"],
                },
            )
            self.exploration_record_change(db, current['ref'], 'knowledge-change:' + change['change_id'],
                                           'knowledge_changed', fresh['ref'])
            self.queue_review_in_tx(db, "knowledge-revision", fresh["ref"], fresh["node_id"])
            fresh = self._decode_knowledge(self._latest_revision(db, kid), db)
            fresh["change"] = change
            if auto_inferred or 'preset' in payload or 'preserve_sources' in payload or 'no_new_evidence' in payload:
                applied = dict(preset=payload.get('preset'), change_kind=change_kind,
                    affected_scope_mode=mode, affected_scope=resolved_scope,
                    sources='preserved' if preserve else 'explicit' if 'execution_refs' in payload else 'omitted',
                    preserved_from=current['ref'] if preserve else None)
                fresh['applied'] = applied
                fresh['provenance'] = {
                    'status': 'unknown' if not execution_refs else
                              'linked' if all(item['status'] == 'linked' for item in execution_refs) else 'unlinked',
                    'preserved_from': applied['preserved_from'],
                    'execution_verified': False,
                }
                self._event(db, 'knowledge.revision_applied', {'ref': fresh['ref'], **applied})
            return fresh

        if '_contract_version' in fields:
            payload['contract_version'] = fields['_contract_version']
        return self._mutate("knowledge.revise", payload, request_id, work)

    def dispose_impact(self, fields: dict, request_id: str) -> dict:
        """Record an explicit disposition for one impact (R21)."""
        payload = {
            "change_id": _require_text(fields.get("change_id"), "change_id"),
            "affected_version": _require_text(fields.get("affected_version"), "affected_version"),
            "kind": _require_text(fields.get("disposition_kind"), "disposition_kind"),
            "reason": _require_text(fields.get("reason"), "reason"),
            "evidence_refs": _json_value(fields.get("evidence_refs"), "evidence_refs", []),
            "replacement_ref": fields.get("replacement_ref"),
            "author": fields.get("author", "research-agent"),
        }
        parse_knowledge_ref(payload["affected_version"])

        def work(db: sqlite3.Connection) -> dict:
            self._validate_evidence(db, payload["evidence_refs"])
            if payload["replacement_ref"]:
                self._validate_evidence(db, [payload["replacement_ref"]])
            at = _now()
            value = _epistemic().write_disposition(
                db,
                disposition_id=self._next(db, "knowledge_dispositions", "DP"),
                change_id=payload["change_id"],
                affected_version=payload["affected_version"],
                kind=payload["kind"],
                reason=payload["reason"],
                evidence_refs=payload["evidence_refs"],
                replacement_ref=payload["replacement_ref"],
                author=payload["author"],
                operation_id=request_id,
                created_at=at,
                sequence=_epistemic().next_sequence(db),
            )
            self._event(db, "knowledge.disposed", value)
            return value

        if '_contract_version' in fields:
            payload['contract_version'] = fields['_contract_version']
        return self._mutate("knowledge.dispose", payload, request_id, work)

    def impact_review_state(
        self, change_id: str, affected_version: str, state: str, request_id: str
    ) -> dict:
        """Review progress only. It never records a disposition and never
        clears a risk: a returned proposal means materials are ready (R24)."""
        if state not in {"pending", "running", "proposal_ready"}:
            raise ValidationError("Invalid impact review state")
        payload = {
            "change_id": change_id,
            "affected_version": affected_version,
            "state": state,
        }

        def work(db: sqlite3.Connection) -> dict:
            updated = db.execute(
                "UPDATE knowledge_impacts SET review_state=?"
                " WHERE change_id=? AND affected_version=?",
                (state, change_id, affected_version),
            ).rowcount
            if not updated:
                raise NotFoundError(f"Unknown impact: {change_id} {affected_version}")
            return dict(payload)

        return self._mutate("knowledge.impact_review", payload, request_id, work)

    def impact_next(self, node_id: str | None = None) -> dict | None:
        """Oldest valid, undisposed impact, optionally for one node.

        This replaces ``review_todos`` as consolidation's source: that table is
        keyed by the triggering revision and cannot address a
        ``(change_id, affected_version)`` pair at all.
        """
        with self._read() as db:
            epistemic = _epistemic()
            rows = epistemic.valid_impacts(db)
            for row in sorted(rows, key=lambda item: (item["detected_sequence"], item["impact_id"])):
                disposition = epistemic.current_disposition(
                    db, row["change_id"], row["affected_version"]
                )
                if (disposition["kind"] if disposition else None) not in (None, "unresolved"):
                    continue
                if row["review_state"] != "pending":
                    # A proposal already prepared waits for its owner to
                    # dispose of it; handing it out again starves everything
                    # behind it (R24, 2026-09-21).
                    continue
                if node_id is not None:
                    knowledge_id, _revision = parse_knowledge_ref(row["affected_version"])
                    owner = db.execute(
                        "SELECT node_id FROM knowledge_entries WHERE knowledge_id=?",
                        (knowledge_id,),
                    ).fetchone()
                    if not owner or owner[0] != node_id:
                        continue
                return dict(row)
            return None

    def knowledge_risk(self, versions: list[str], bound: int | None = None) -> dict:
        """The two predicates plus the separately displayed version notices."""
        with self._read() as db:
            epistemic = _epistemic()
            anchors = epistemic.anchor_set(db)
            limit = bound if bound is not None else epistemic.read_bound(db)
            return {
                "sequence_bound": limit,
                "versions": {
                    version: {
                        "needs_action": epistemic.needs_action(db, version, limit),
                        "residual_use_risk": epistemic.residual_use_risk(db, version, limit),
                        "version_notices": epistemic.version_notices(db, version, limit),
                        **epistemic.in_use(db, version, anchors=anchors),
                    }
                    for version in versions
                },
            }

    def narrow_impact_scope(self, fields: dict, request_id: str) -> dict:
        """Append an auditable narrowing of an unknown scope (R9)."""
        payload = {
            "change_id": _require_text(fields.get("change_id"), "change_id"),
            "affected_scope": _json_value(fields.get("affected_scope"), "affected_scope", []),
            "reason": _require_text(fields.get("reason"), "reason"),
        }

        def work(db: sqlite3.Connection) -> dict:
            epistemic = _epistemic()
            value = epistemic.narrow_scope(
                db,
                scope_revision_id=self._next(db, "knowledge_scope_revisions", "SR"),
                change_id=payload["change_id"],
                scope=payload["affected_scope"],
                reason=payload["reason"],
                operation_id=request_id,
                created_at=_now(),
                sequence=epistemic.next_sequence(db),
            )
            self._event(db, "knowledge.scope_narrowed", value)
            return value

        if '_contract_version' in fields:
            payload['contract_version'] = fields['_contract_version']
        return self._mutate("knowledge.narrow_scope", payload, request_id, work)

    def knowledge_impacts(
        self,
        *,
        version: str | None = None,
        change_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
        bound: int | None = None,
    ) -> dict:
        with self._read() as db:
            return _epistemic().impact_query(
                db,
                version=version,
                change_id=change_id,
                limit=limit,
                offset=offset,
                bound=bound,
            )

    def publication_check(self, publication_id: str, bound: int | None = None) -> dict:
        """Re-run the check, or replay a stored one by passing its bound."""
        with self._read() as db:
            return _epistemic().publication_check(db, publication_id, bound)

    def stored_publication_check(self, publication_id: str) -> dict | None:
        with self._read() as db:
            row = db.execute(
                "SELECT * FROM publication_checks WHERE publication_id=?"
                " ORDER BY sequence_bound DESC LIMIT 1",
                (publication_id,),
            ).fetchone()
            if row is None:
                return None
            value = dict(row)
            value["check_scope"] = json.loads(value["check_scope"])
            value["result"] = json.loads(value["result"])
            return value

    def checkpoint_read(self, host_id, session_id):
        with self._read() as db:
            caller = checkpoint_receipts.identity(self, db, host_id, session_id)
            return checkpoint_receipts.snapshot(self, db, caller)

    def checkpoint_observed(self, host_id, session_id, descriptor, instance_id, origin, request_id):
        payload = dict(snapshot=descriptor, plugin_instance_id=instance_id, origin=origin,
                       host_id=host_id, session_id=session_id)
        def work(db):
            caller = checkpoint_receipts.identity(self, db, host_id, session_id)
            checkpoint_receipts.validate_observation(self, db, caller, descriptor)
            base = checkpoint_receipts.issue(db, descriptor, instance_id, origin, _now())
            return {'base': base, 'head_revision': descriptor['head_revision']}
        return self._mutate('checkpoint.observed', payload, request_id, work)

    def checkpoint(self, fields: dict, request_id: str, *, execution_identity=None,
                   receipt=None, plugin_instance_id=None) -> dict:
        node_id = fields.get("node_id")
        payload = {
            "node_id": node_id,
            "state": _json_value(fields.get("state"), "state", {}),
            "expected_revision": fields.get("expected_revision"),
            "source_identity": _json_value(fields.get("source_identity"), "source_identity", {}),
        }

        if "visibility" in fields:
            payload["visibility"] = fields["visibility"]
        if 'base' in fields:
            payload['base'] = fields['base']
        for key in ('decision_refs','scope_reason'):
            if key in fields:
                payload[key] = fields[key]

        def work(db: sqlite3.Connection) -> dict:
            effective = dict(payload)
            if execution_identity is not None:
                host_id, session_id = execution_identity
                identity = {'host_id': host_id, 'session_id': session_id}
                if payload['source_identity'] not in ({}, identity):
                    raise ValidationError('checkpoint source_identity must match the calling session')
                caller = checkpoint_receipts.identity(self, db, host_id, session_id)
                owner = caller['node_id']
                if 'node_id' in fields and fields['node_id'] != owner:
                    raise ValidationError('checkpoint node_id must match the current work owner')
                if fields.get('visibility') == 'project' and owner is not None:
                    raise ValidationError('A node cannot write a project checkpoint')
                effective['node_id'] = owner
                effective['source_identity'] = {**identity, 'checkpoint_owner': {'version': 1, 'node_id': owner}}
            elif 'node_id' not in fields:
                raise ValidationError('Offline checkpoints require an explicit node_id (null for project)')
            node_id = effective['node_id']
            if (
                node_id
                and not db.execute("SELECT 1 FROM nodes WHERE node_id=?", (node_id,)).fetchone()
            ):
                raise NotFoundError(f"Unknown node: {node_id}")
            row = db.execute(
                "SELECT MAX(revision) revision FROM node_checkpoints WHERE node_id IS ?", (node_id,)
            ).fetchone()
            current = int(row["revision"] or 0)
            expected = payload['expected_revision']
            if expected is not None and (type(expected) is not int or expected < 0):
                raise ValidationError('checkpoint expected_revision must be a nonnegative integer')
            supplied_base = payload.get('base')
            if payload.get('contract_version') == 'r2-v2' and receipt is not None:
                if supplied_base is not None and (not isinstance(supplied_base, str) or not supplied_base.startswith('CB-')):
                    supplied_base = None
            base = supplied_base or receipt
            if base is not None:
                if execution_identity is None:
                    raise CheckpointBaseMismatch('Offline checkpoints require explicit expected_revision')
                observed = checkpoint_receipts.expected(db, caller, base, plugin_instance_id)
                if expected is not None and expected != observed:
                    raise CheckpointBaseMismatch('checkpoint expected_revision and base disagree')
                expected = observed
            if expected is None:
                raise CheckpointBaseRequired('Read research_query collection=checkpoint before writing; checkpoint base required')
            if payload.get('contract_version') in {'r2-v1', 'r2-v2'} and base is None:
                raise CheckpointBaseRequired('R2 checkpoint requires the delivered base; read collection=checkpoint')
            if type(expected) is not int or expected < 0:
                raise ValidationError('checkpoint expected_revision must be a nonnegative integer')
            if expected != current:
                raise CheckpointConflict(f'checkpoint revision conflict: expected {expected}, current {current}',
                                         current_revision=current)
            if 'decision_refs' in payload:
                if execution_identity is None or caller['node_id'] is not None:
                    raise ValidationError('Only the project owner can declare project decision_refs')
                from .review_lifecycle import set_scope
                set_scope(self, db, payload['decision_refs'], payload.get('scope_reason'), request_id,
                          {'host_id': host_id, 'session_id': session_id})
            effective['source_identity'] = {**effective['source_identity'],
                'checkpoint_base': {'head_revision': expected, 'base_id': base,
                                    'plugin_instance_id': plugin_instance_id}}
            revision = current + 1
            cid = (
                "CP-" + hashlib.sha256((request_id + ":" + str(revision)).encode()).hexdigest()[:20]
            )
            at = _now()
            db.execute(
                "INSERT INTO node_checkpoints VALUES(?,?,?,?,?,?)",
                (
                    cid,
                    node_id,
                    revision,
                    _encoded(payload["state"]),
                    _encoded(effective["source_identity"]),
                    at,
                ),
            )
            value = {
                "checkpoint_id": cid,
                "node_id": node_id,
                "revision": revision,
                "state": payload["state"],
                "source_identity": effective["source_identity"],
                "created_at": at,
            }
            self._event(
                db,
                "memory.checkpointed",
                {"checkpoint_id": cid, "node_id": node_id, "revision": revision},
            )
            if execution_identity is not None and plugin_instance_id:
                descriptor = checkpoint_receipts.snapshot(self, db, caller)['snapshot']
                value['next_base'] = checkpoint_receipts.issue(db, descriptor, plugin_instance_id, 'write_result', at)
                value['next_snapshot'] = descriptor
            return value

        if '_contract_version' in fields:
            payload['contract_version'] = fields['_contract_version']
        return self._mutate("memory.checkpoint", payload, request_id, work)

    def checkpoint_view(self, db, node_id):
        """Quarantine misattributed/ambiguous legacy globals without rewriting them."""
        rows = list(db.execute('SELECT * FROM node_checkpoints WHERE node_id IS ? ORDER BY revision DESC', (node_id,)))
        info = {'node_id': node_id, 'head_revision': rows[0]['revision'] if rows else 0,
                'excluded_count': 0, 'excluded': []}
        selected = None
        for row in rows:
            reason = None
            if node_id is None:
                identity = json.loads(row['source_identity'])
                owner = identity.get('checkpoint_owner', {})
                if owner.get('version') == 1 and 'node_id' in owner:
                    reason = 'node_origin' if owner['node_id'] is not None else None
                else:
                    attempts = list(db.execute(
                        'SELECT t.node_id FROM attempts t JOIN associations a USING(association_id) '
                        'WHERE a.host_id=? AND a.session_id=? AND t.started_at<=? '
                        'AND (t.ended_at IS NULL OR t.ended_at>=?)',
                        (identity.get('host_id'), identity.get('session_id'), row['created_at'], row['created_at']),
                    ))
                    session = db.execute('SELECT * FROM workflow_sessions WHERE host_id=? AND session_id=?',
                                         (identity.get('host_id'), identity.get('session_id'))).fetchone()
                    if any(item['node_id'] is not None for item in attempts):
                        reason = 'node_origin'
                    elif len(attempts) == 1 and session and session['role'] == 'main':
                        reason = None
                    else:
                        reason = 'ownership_unknown'
            if reason:
                info['excluded_count'] += 1
                if len(info['excluded']) < 8:
                    info['excluded'].append({'checkpoint_id': row['checkpoint_id'], 'reason': reason})
            elif selected is None:
                selected = row
        return selected, info

    def review_todo_next(self, node_id: str | None = None) -> dict | None:
        with self._read() as db:
            row = db.execute(
                "SELECT * FROM review_todos WHERE state='pending' AND (? IS NULL OR node_id IS ?) "
                "ORDER BY rowid LIMIT 1",
                (node_id, node_id),
            ).fetchone()
            return dict(row) if row else None

    def review_todo_state(self, todo_id: str, state: str, request_id: str) -> dict:
        # ``proposal_ready`` is additive (R24): consolidation now parks a todo
        # there instead of closing it, and ``review_todo_next`` still selects
        # only ``pending``, so the queue does not loop.
        if state not in {"pending", "running", "proposal_ready", "completed"}:
            raise ValidationError("Invalid review todo state")
        payload = {"todo_id": _require_text(todo_id, "todo_id"), "state": state}

        def work(db: sqlite3.Connection) -> dict:
            row = db.execute("SELECT * FROM review_todos WHERE todo_id=?", (todo_id,)).fetchone()
            if not row:
                raise NotFoundError("Unknown review todo")
            db.execute(
                "UPDATE review_todos SET state=?,updated_at=? WHERE todo_id=?",
                (state, _now(), todo_id),
            )
            value = dict(
                db.execute("SELECT * FROM review_todos WHERE todo_id=?", (todo_id,)).fetchone()
            )
            self._event(db, "review.todo", {"todo_id": todo_id, "state": state})
            return value

        return self._mutate("review.todo", payload, request_id, work)

    def knowledge_query(self, **fields):
        with self._read() as db:
            return self._knowledge_query(db, **fields)

    def _knowledge_query(
        self, db,
        *,
        query: str | None = None,
        node_id: str | None = None,
        kind: str | None = None,
        status: str | None = None,
        revision: int | None = None,
        conditions: dict | None = None,
        after: int = 0,
        limit: int = 50,
    ) -> dict:
        limit = max(1, min(int(limit), 200))
        after = max(0, int(after))
        if conditions is not None and not isinstance(conditions, dict):
            raise ValidationError("conditions filter must be an object")
        clauses = ["r.rowid>?"]
        args: list[Any] = [after]
        if revision is None:
            clauses.append(
                "r.revision=(SELECT MAX(r2.revision) FROM knowledge_revisions r2 WHERE r2.knowledge_id=r.knowledge_id)"
            )
        else:
            clauses.append("r.revision=?")
            args.append(int(revision))
        if node_id:
            clauses.append("e.node_id=?")
            args.append(node_id)
        if kind:
            clauses.append("e.kind=?")
            args.append(kind)
        if status:
            clauses.append("r.status=?")
            args.append(status)
        for key, expected in sorted((conditions or {}).items()):
            if not isinstance(key, str) or not re.fullmatch(r"[\w\u3400-\u9fff.-]+", key):
                raise ValidationError("condition filter keys contain unsupported characters")
            clauses.append("json_extract(r.conditions,?)=json_extract(?,'$')")
            args.extend((f'$."{key}"', _encoded(expected)))
        if query:
            bigrams, chars, terms = tokenize(query)
            candidates = []
            if bigrams:
                candidates.append(
                    ("s.zh_bigrams LIKE ?", "%" + "%".join(bigrams.split()) + "%")
                )
            if terms:
                candidates.append(("s.terms LIKE ?", "%" + terms.split()[0] + "%"))
            if chars and len(query.strip()) == 1:
                candidates.append(("s.zh_chars LIKE ?", f"%{query.strip()}%"))
            candidates.append(("s.original LIKE ?", f"%{query}%"))
            clauses.append("(" + " OR ".join(item[0] for item in candidates) + ")")
            args.extend(item[1] for item in candidates)
        rows = list(
            db.execute(
                "SELECT r.rowid cursor,e.kind,e.node_id,r.* FROM knowledge_entries e JOIN knowledge_revisions r USING(knowledge_id) JOIN knowledge_search s ON s.knowledge_ref=('knowledge/'||r.knowledge_id||'@'||r.revision) WHERE "
                + " AND ".join(clauses)
                + " ORDER BY r.rowid LIMIT ?",
                (*args, limit + 1),
            )
        )
        reasons = [
            name
            for name, enabled in (
                ("text", query),
                ("node", node_id),
                ("kind", kind),
                ("status", status),
                ("revision", revision),
                ("conditions", conditions),
            )
            if enabled is not None and enabled != {}
        ]
        items = [
            {**self._decode_knowledge(row, db), "match_reason": reasons or ["latest"]}
            for row in rows[:limit]
        ]
        return {
            "items": items,
            "next_cursor": rows[limit - 1]["cursor"] if len(rows) > limit else None,
            "has_more": len(rows) > limit,
        }


    def context_view(
        self, host_id: str, session_id: str, max_chars: int = 12_000,
        profile: str | None = None, *, policy=None, decision_refs=None, final_ref=None,
    ) -> dict:
        if profile not in CONTEXT_PROFILES:
            raise ValidationError(f"Unknown context profile: {profile}")
        from .context_policy import POLICIES
        with self._read() as db:
            selected = self._project(db)["config"].get("context_policy", "memory-v2") if policy is None else policy
            if selected not in POLICIES:
                raise ValidationError(f"Unknown context policy: {selected}")
            view = self._context_view(db, host_id, session_id, max_chars, profile,
                                      selected, decision_refs, final_ref)
            role = db.execute('SELECT role FROM workflow_sessions WHERE host_id=? AND session_id=? AND detached=0', (host_id,session_id)).fetchone()
            if role and role[0] in {'main','node_core','exploration'}:
                caller = checkpoint_receipts.identity(self,db,host_id,session_id)
                read = checkpoint_receipts.snapshot(self,db,caller)
                view['checkpoint_owner'] = read['snapshot']
                blocks = {}
                matches = list(re.finditer(r'(?m)^## ([^\n]+)\n',view['text']))
                for index, match in enumerate(matches):
                    end = matches[index+1].start() if index+1<len(matches) else len(view['text'])
                    blocks[match[1]] = json.loads(view['text'][match.end():end].strip())
                if blocks.get('checkpoint_recovery') == read['recovery'] and blocks.get('checkpoint') == read['checkpoint']:
                    view['checkpoint_snapshot'] = read['snapshot']
            return view

    def context_shadow(self, host_id, session_id, max_chars=12000, profile=None,
                       *, decision_refs=None, final_ref=None):
        if profile not in CONTEXT_PROFILES:
            raise ValidationError(f"Unknown context profile: {profile}")
        with self._read() as db:
            return {policy: self._context_view(db, host_id, session_id, max_chars, profile,
                                               policy, decision_refs, final_ref)
                    for policy in ("memory-v2", "memory-r1-v1")}

    def context_preview(self, session_id=None):
        """Host-only preview, comparison and last recorded injection; never writes."""
        from .context_policy import context_metrics
        with self._read() as db:
            sessions = [dict(row) for row in db.execute(
                "SELECT DISTINCT w.host_id,w.session_id,w.role,w.node_id FROM workflow_sessions w "
                "JOIN associations a ON a.host_id=w.host_id AND a.session_id=w.session_id "
                "WHERE a.ended_at IS NULL AND w.detached=0 "
                "ORDER BY CASE w.role WHEN 'main' THEN 0 WHEN 'node_core' THEN 1 ELSE 2 END,w.created_at"
            )]
            project = self._project(db)
            result = {"policy_version": project["config"].get("context_policy", "memory-v2"),
                      "sessions": sessions, "available": bool(sessions)}
            if not sessions:
                return {**result, "reason": "没有仍关联本项目的会话，无法构建该会话的模型上下文。"}
            selected = next((s for s in sessions if s["session_id"] == session_id), None)
            if session_id is not None and selected is None:
                raise ValidationError("Preview session is not associated with this project")
            selected = sessions[0] if selected is None else selected
            views = {policy: self._context_view(db, selected["host_id"], selected["session_id"],
                         12000, "opencode-auto", policy, None, None)
                     for policy in ("memory-v2", "memory-r1-v1")}
            last = db.execute(
                "SELECT r.source_sequence,r.created_at,r.selection,p.policy_version,p.body AS text "
                "FROM context_requests r JOIN context_packs p USING(pack_id) "
                "WHERE r.host_id=? AND r.session_id=? ORDER BY r.context_id DESC LIMIT 1",
                (selected["host_id"], selected["session_id"]),
            ).fetchone()
            return {**result, "session": selected, "views": views,
                    "metrics": {policy: context_metrics(view) for policy, view in views.items()},
                    "last_recorded": {**dict(last), "selection": json.loads(last["selection"])} if last else None}

    def _context_view(self, db, host_id, session_id, max_chars, profile,
                      policy, decision_refs, final_ref):
        from .review_lifecycle import summary as review_summary
        from .context_policy import CHECKPOINT_CONTEXT_CHARS
        project = self._project(db)
        association = db.execute(
            "SELECT * FROM associations WHERE host_id=? AND session_id=? AND ended_at IS NULL",
            (host_id, session_id),
        ).fetchone()
        if not association:
            raise NotFoundError("Session is not associated with this project")
        session = db.execute(
            "SELECT * FROM workflow_sessions WHERE session_id=?", (session_id,)
        ).fetchone()
        attempt = db.execute(
            "SELECT * FROM attempts WHERE association_id=? AND ended_at IS NULL",
            (association["association_id"],),
        ).fetchone()
        task = db.execute(
            "SELECT * FROM exploration_tasks WHERE session_id=? AND state IN ('queued','starting','running','waiting','stopping','unverified')",
            (session_id,),
        ).fetchone()
        specialist = db.execute(
            "SELECT t.* FROM specialist_tasks t JOIN specialist_bindings b USING(task_id) "
            "WHERE b.session_id=? ORDER BY t.created_at DESC LIMIT 1",
            (session_id,),
        ).fetchone()
        if specialist and specialist["context_mode"] == "blind":
            body = _encoded({"role": "blind reviewer", "instructions": "Evaluate only the assigned frozen inputs. Use research_read_input; do not infer hidden labels or seek project background.", "inputs": [{"input_id": f"input-{i + 1}"} for i, _ in enumerate(json.loads(specialist["inputs"]))]})
            return {"policy_version": policy, "context_mode": "blind", "text": body, "source_digest": hashlib.sha256(body.encode()).hexdigest(), "source_sequence": db.execute("SELECT COALESCE(MAX(event_id),0) FROM events").fetchone()[0], "dependencies": [f"specialist/{specialist['task_id']}"], "omitted": []}
        node_id = attempt["node_id"] if attempt else session["node_id"] if session else None
        node_row = (
            db.execute(
                "SELECT node_id,question,plan,question_ref,inputs FROM nodes WHERE node_id=?",
                (node_id,),
            ).fetchone()
            if node_id
            else None
        )
        checkpoint, checkpoint_info = self.checkpoint_view(db, node_id)
        review_rows = list(
            db.execute(
                "SELECT rowid AS cursor,* FROM review_todos WHERE state='pending' "
                "AND (? IS NULL OR node_id IS ? OR node_id IS NULL) ORDER BY rowid LIMIT 8",
                (node_id, node_id),
            )
        )
        pending_total = int(
            db.execute(
                "SELECT COUNT(*) FROM review_todos WHERE state='pending' "
                "AND (? IS NULL OR node_id IS ? OR node_id IS NULL)",
                (node_id, node_id),
            ).fetchone()[0]
        )
        review_todos = {
            "pending_total": pending_total,
            "shown_count": len(review_rows),
            "has_more": pending_total > len(review_rows),
            "cursor": review_rows[-1]["cursor"] if review_rows else None,
            "trigger_types": sorted({row["trigger_kind"] for row in review_rows}),
            "claim_owner": session_id if any(row["state"] == "running" for row in review_rows) else None,
            "items": [dict(row) for row in review_rows],
        }
        # The coordinator reads the same semantics the workbench and the
        # publication check do. Risks and version notices stay in separate
        # fields: a newer revision existing is a pointer, not a verdict.
        epistemic = _epistemic()
        # Select first, page second. Taking a page and then dropping the
        # settled rows reports a total nobody can reach: once the first
        # eight are disposed of, everything behind them disappears from the
        # default view (R18 supplement, CE-12v).
        bound = epistemic.read_bound(db)
        from .hints import structure_hints
        hints = structure_hints(db, bound)
        anchors = epistemic.anchor_set(db)
        def still_open(row: sqlite3.Row) -> bool:
            disposition = epistemic.current_disposition(
                db, row["change_id"], row["affected_version"], bound
            )
            return (disposition["kind"] if disposition else None) in (None, "unresolved")

        open_rows = [row for row in epistemic.valid_impacts(db, bound) if still_open(row)]
        open_rows.sort(key=lambda row: (row["detected_sequence"], row["impact_id"]))
        affected_items = []
        for row in open_rows[:8]:
            version = row["affected_version"]
            roots = epistemic.change_roots(db, row["change_id"], bound)
            affected_items.append(
                {
                    "change_id": row["change_id"],
                    "affected_version": version,
                    "hop": row["hop"],
                    "edge_source": row["edge_source"],
                    "review_state": row["review_state"],
                    "scope_unconfirmed": epistemic.effective_scope(
                        db, row["change_id"], bound
                    )["mode"]
                    == "unknown",
                    "uncovered_refs": epistemic.uncovered_refs(db, version),
                    "explanation": epistemic.explain_path(db, version, roots),
                    "in_use": epistemic.in_use(db, version, anchors=anchors)["in_use"],
                    "residual_use_risk": epistemic.residual_use_risk(db, version, bound),
                    "version_notices": epistemic.version_notices(db, version, bound),
                }
            )
        affected_knowledge = {
            "total": len(open_rows),
            "shown_count": len(affected_items),
            "not_in_use_count": sum(
                1 for item in affected_items if item["in_use"] is False
            ),
            "sequence_bound": bound,
            # On the whole open set, not on the eight shown: a ninth
            # pending row does not make the set undetermined (CE-12v-2).
            "targets_complete": epistemic.targets_are_complete(db, open_rows, bound),
            "targets_truncated": len(open_rows) > len(affected_items),
            "paths_truncated": any(
                epistemic.has_alternate_path(
                    db,
                    item["affected_version"],
                    epistemic.change_roots(db, item["change_id"], bound),
                )
                for item in affected_items
            ),
            "items": affected_items,
        }
        # A version can carry RR1 with no impact row at all: nothing put it
        # in a scope, it simply cites a retracted version (CE-10b). A citer
        # that has itself been retracted is not an action item -- retraction
        # appends a revision inheriting the old references, so listing it
        # would ask the reader to fix something already withdrawn (CE-10b-2).
        retracted_rows = db.execute(
            "SELECT DISTINCT e.user_ref, e.used_ref FROM knowledge_support_edges e"
            " JOIN knowledge_revisions r"
            "  ON ('knowledge/' || r.knowledge_id || '@' || r.revision) = e.used_ref"
            " JOIN knowledge_revisions u"
            "  ON ('knowledge/' || u.knowledge_id || '@' || u.revision) = e.user_ref"
            " WHERE r.status='retracted' AND u.status<>'retracted'"
            " ORDER BY e.user_ref",
        ).fetchall()
        # Not in use is still listed, never silently dropped, and counted
        # the same way the affected set counts it.
        retracted_items = [
            {
                "version": row["user_ref"],
                "retracted_ref": row["used_ref"],
                "in_use": epistemic.in_use(db, row["user_ref"], anchors=anchors)["in_use"],
            }
            for row in retracted_rows[:8]
        ]
        retracted_refs = {
            "total": len(retracted_rows),
            "shown_count": len(retracted_items),
            "not_in_use_count": sum(
                1 for item in retracted_items if item["in_use"] is False
            ),
            "items": retracted_items,
        }

        # Fixed inputs determine provenance. Global question recency must never
        # crowd out an input's early negative results or later corrections.
        related_nodes = {node_id} if node_id else set()
        pinned = []
        inputs = json.loads(node_row["inputs"]) if node_row else []
        if specialist:
            inputs += json.loads(specialist["inputs"])
        for ref in inputs:
            if ref.startswith("knowledge/"):
                pinned.append(ref)
            elif frozen_refs.parse(ref).get("publication_id"):
                pid = frozen_refs.parse(ref)["publication_id"]
                pub = db.execute(
                    "SELECT node_id FROM publications WHERE publication_id=?", (pid,)
                ).fetchone()
                if pub and pub["node_id"]:
                    related_nodes.add(pub["node_id"])
                pinned.extend(
                    _knowledge_ref(r["knowledge_id"], r["revision"])
                    for r in db.execute(
                        "SELECT knowledge_id,revision FROM publication_knowledge WHERE publication_id=? ORDER BY knowledge_id",
                        (pid,),
                    )
                )
            elif db.execute("SELECT 1 FROM nodes WHERE node_id=?", (ref,)).fetchone():
                related_nodes.add(ref)
        selected = {}
        for ref in pinned[:16]:
            kid, rev = parse_knowledge_ref(ref)
            row = db.execute(
                "SELECT e.kind,e.node_id,r.* FROM knowledge_entries e JOIN knowledge_revisions r USING(knowledge_id) WHERE r.knowledge_id=? AND r.revision=?",
                (kid, rev),
            ).fetchone()
            if row:
                selected[ref] = self._decode_knowledge(row)
                # Keep the fixed version and its later correction side by side.
                latest = self._decode_knowledge(self._latest_revision(db, kid))
                selected[latest["ref"]] = latest
                if row["node_id"]:
                    related_nodes.add(row["node_id"])
        related_json = _encoded(sorted(related_nodes))
        for row in db.execute(
            "SELECT e.kind,e.node_id,r.* FROM knowledge_entries e JOIN knowledge_revisions r USING(knowledge_id) "
            "WHERE r.revision=(SELECT MAX(r2.revision) FROM knowledge_revisions r2 WHERE r2.knowledge_id=r.knowledge_id) "
            "AND e.kind!='open_question' AND (e.node_id IS NULL OR e.node_id IN (SELECT value FROM json_each(?)) OR r.status='disputed') "
            "ORDER BY CASE WHEN r.status='disputed' THEN 0 WHEN r.revision>1 THEN 1 WHEN e.kind='lesson' THEN 2 ELSE 3 END,r.rowid DESC LIMIT 24",
            (related_json,),
        ):
            value = self._decode_knowledge(row)
            selected.setdefault(value["ref"], value)
        knowledge = list(selected.values())
        coordinator = session and session["role"] == "main" and node_id is None
        if coordinator:
            # Independent bounded selections prevent a busy agenda or a burst
            # of disputes from hiding the other coordination responsibilities.
            knowledge = {}
            for label, predicate, limit in (
                ("disputed", "r.status='disputed'", 3),
                ("revised", "r.revision>1 AND r.status!='disputed'", 3),
                ("lessons", "e.kind='lesson' AND r.status!='disputed'", 4),
                ("project", "e.node_id IS NULL AND r.status!='disputed'", 3),
            ):
                knowledge[label] = [
                    self._decode_knowledge(row)
                    for row in db.execute(
                        "SELECT e.kind,e.node_id,r.* FROM knowledge_entries e JOIN knowledge_revisions r USING(knowledge_id) "
                        "WHERE r.revision=(SELECT MAX(r2.revision) FROM knowledge_revisions r2 WHERE r2.knowledge_id=r.knowledge_id) "
                        f"AND e.kind!='open_question' AND ({predicate}) ORDER BY r.rowid DESC LIMIT ?",
                        (limit,),
                    )
                ]
        questions = [
            dict(r)
            for r in db.execute(
                "SELECT node_id,question,question_ref FROM nodes WHERE node_id IN (SELECT value FROM json_each(?)) ORDER BY CASE WHEN node_id=? THEN 0 ELSE 1 END,rowid LIMIT 6",
                (related_json, node_id),
            )
        ]
        if coordinator:
            questions = [
                dict(row)
                for row in db.execute(
                    "SELECT node_id,question,question_ref,status FROM nodes WHERE status IN ('proposed','open') ORDER BY rowid DESC LIMIT 8"
                )
            ]
        notes = []
        if attempt:
            notes = [
                dict(row)
                for row in db.execute(
                    "SELECT * FROM notes WHERE attempt_id=? ORDER BY rowid DESC LIMIT 8",
                    (attempt["attempt_id"],),
                )
            ]
        guidance = db.execute(
            "SELECT * FROM guidance_sources WHERE active=1 ORDER BY created_at DESC LIMIT 1"
        ).fetchone()
        guidance_cards = None
        if guidance:
            sections = json.loads(guidance["section_index"])
            task_text = " ".join(
                filter(
                    None,
                    [
                        project["goal"],
                        node_row["question"] if node_row else "",
                        node_row["plan"] if node_row else "",
                        task["context"] if task else "",
                        specialist["prompt"] if specialist else "",
                    ],
                )
            )
            task_bigrams, _, task_terms = tokenize(task_text)
            terms = set(f"{task_bigrams} {task_terms}".split())
            selected = []
            for section in sections:
                heading_bigrams, _, heading_words = tokenize(section.get("heading", ""))
                heading_terms = set(f"{heading_bigrams} {heading_words}".split())
                if not selected or heading_terms & terms:
                    selected.append(section)
                if sum(len(_encoded(item)) for item in selected) >= 4000:
                    break
            guidance_cards = {
                "guidance_id": guidance["guidance_id"],
                "version": guidance["version"],
                "content_hash": guidance["content_hash"],
                "sections": selected,
            }
        frozen_context = None
        if session and session["role"] in {"discussion", "handoff"}:
            frozen_context = json.loads(session["context"])
            if len(_encoded(frozen_context)) > 6000:
                frozen_context = {
                    key: frozen_context[key]
                    for key in (
                        "role",
                        "goal",
                        "node",
                        "record_path",
                        "publication_ids",
                        "instruction",
                        "source_snapshot",
                        "source_attempt",
                    )
                    if key in frozen_context
                }
                if isinstance(frozen_context.get("goal"), str):
                    frozen_context["goal"] = frozen_context["goal"][:1000]
        def without_checks(items):
            return [{k: v for k, v in item.items() if k not in {"checks", "field_checks"}}
                    for item in items]
        knowledge = ({key: without_checks(items) for key, items in knowledge.items()}
                     if isinstance(knowledge, dict) else without_checks(knowledge))
        run = db.execute("SELECT state FROM workflow_project WHERE id=1").fetchone()
        run_state = run["state"] if run else None
        pause_reason = session["pause_reason"] if session else None
        session_paused = bool(pause_reason and pause_reason != "wait")
        paused = run_state not in {"running", "manual"} or session_paused
        role_override = None
        control_override = None
        if profile == "opencode-auto" and paused:
            if session and session["role"] == "node_core":
                role_override = ("Research execution is paused. Only finish the currently authorized node turn; "
                                 "publish and checkpoint its existing work, then call research_finish. "
                                 "Do not start new work or delegate another specialist.")
                control_override = (f"Run state: {run_state}; session pause reason: {pause_reason or 'none'}. "
                                    "Ordinary user messages do not resume research. Preserve existing evidence and report the pause.")
            elif run_state == "running" and pause_reason == "awaiting_user" and session and session["role"] == "main":
                role_override = ("Research execution is waiting for the user's reply to your question. "
                                 "Present the pending question and options concisely in plain text and end this turn "
                                 "without proposing, dispatching or calling write tools.")
                control_override = ("Run state: running; session pause reason: awaiting_user. "
                                    "When the user replies in this session (or runs /research auto), autonomous research resumes automatically.")
            else:
                role_override = ("Research execution is paused. Read and synthesize existing results, "
                                 "but do not propose or dispatch new work or perform node experiments yourself. "
                                 "Only an explicit /research auto can resume autonomous research.")
                control_override = (f"Run state: {run_state}; session pause reason: {pause_reason or 'none'}. "
                                    "Ordinary user messages do not resume research. Preserve existing evidence and report the pause.")
        project_block = {"goal": project["goal"], "control": project["control"]}
        project_runtime = {"run_state": run_state, "pause_reason": pause_reason}
        if pause_reason == "awaiting_user" and project["config"].get("pending_exploration_question"):
            project_runtime["pending_question"] = project["config"]["pending_exploration_question"]
        blocks = [
            # Render all STABLE_CONTEXT_BLOCKS first so max_chars=12000 truncation
            # never evicts stable blocks (e.g. ## index, ## frozen_context) and
            # mutates request.system prefixes.
            ("project", project_block),
            ("role_instructions", OPENCODE_MANUAL_ROLE if profile == "opencode-manual" else (role_override or (_main_role_text(project["config"]) if session and session["role"] == "main" else OPENCODE_AUTO_ROLES.get(session["role"] if session else "", "Follow the assigned research role."))) if profile == "opencode-auto" else {
                "main": "Coordinate inventory, planning, dispatch, synthesis and continuation. Propose then dispatch node work; full coding and experiments belong to node_core. Do not use research_finish. In manual mode prepare the plan; /research auto enables node execution. If the user requests plan confirmation, submit the complete plan and wait; clarification answers alone do not approve it. Record acceptance criteria in plans/checkpoints and report evidence, gaps and stopping reasons. A successor must declare its actual predecessors and fixed inputs; a handoff failure does not make it a root. Already authorized execution needs no extra confirmation.",
                "node_core": "Own this node's planning, coding, experiments and analysis. Delegate bounded read-only specialists, publish node findings and use research_finish to end the work segment. Put explicit evidence references, scope and known applicability limits into structured knowledge fields; do not invent missing conditions.",
                "specialist": "Read only the assigned question and materials; return evidence and uncertainty. Do not change research records or delegate.",
            }.get(session["role"] if session else "", "Follow the assigned research role.")),
            ("control_instructions", OPENCODE_MANUAL_CONTROL if profile == "opencode-manual" else (control_override or OPENCODE_AUTO_CONTROL) if profile == "opencode-auto" else "Use research tools to change the ledger. Never edit .research or issue SQL repairs. For stuck specialists use research_verify_specialist; for uncertain exploration creation use research_verify_task. Publication complete means a completed deliverable, not scientific success; pending reviews are not approval gates."),
            (
                "identity",
                {
                    "role": session["role"] if session else "legacy",
                    "node_id": node_id,
                    "permissions": "research-read-only"
                    if session and session["role"] in {"discussion", "handoff", "specialist"}
                    else "research-read-write",
                },
            ),
            (
                "index",
                {
                    "query": "Use research_query with query/kind/node_id/cursor to expand project memory."
                },
            ),
            (
                "task",
                json.loads(task["context"])
                if task
                else (
                    {k: node_row[k] for k in ("node_id", "question", "plan", "question_ref")}
                    if node_row
                    else None
                ),
            ),
            ("specialist_task", self._decode_specialist(specialist) if specialist else None),
            ("frozen_context", frozen_context),
            ("method_guidance", guidance_cards),
            # Volatile blocks follow (routed to the temporary <research_state> tail in tail mode).
            ("project_runtime", project_runtime),
            ("conclusion", self.conclusion_view(db) or (
                {"contract_status": "not_recorded"} if db.execute(
                    "SELECT 1 FROM workflow_project WHERE state='complete'"
                ).fetchone() else None
            )),
            ("checkpoint_recovery", checkpoint_info),
            (
                "attempt",
                {k: attempt[k] for k in ("attempt_id", "node_id", "role", "mode", "state")}
                if attempt
                else None,
            ),
            # Queue pressure is control-plane state, not optional background
            # memory.  Put it ahead of the potentially large knowledge blocks
            # so the total and its bounded sample survive context pressure.
            ("pending_review", review_summary(db,node_id)
             if db.execute('PRAGMA user_version').fetchone()[0]>=11 else review_todos),
            ("affected_knowledge", affected_knowledge),
            ("structure_hints", hints),
            ("retracted_refs", retracted_refs),
            ("knowledge", knowledge),
            ("questions", questions),
            (
                "checkpoint",
                {
                    **dict(checkpoint),
                    "state": json.loads(checkpoint["state"]),
                    "source_identity": json.loads(checkpoint["source_identity"]),
                }
                if checkpoint
                else None,
            ),
            ("recent_node_notes", list(reversed(notes))),
        ]
        budget_snapshot = None
        is_node_core = bool(session and session["role"] == "node_core")
        if (coordinator or is_node_core) and db.execute('PRAGMA user_version').fetchone()[0] >= 11:
            if is_node_core and not session["detached"]:
                from .runtime_budget import view as budget_view
                budget = {'available': True, **budget_view(self, db, host_id, session_id)}
            else:
                budget = self.runtime_budget_summary(db)
            if budget.get('available'):
                ub = budget.get('usage_breakdown') or {}
                total_in = int(ub.get('input_uncached') or 0) + int(ub.get('cache_read') or 0)
                phase = budget.get('phase') or 'normal'
                raw_limits = budget.get('limits') or {}
                active_limits = {
                    k: raw_limits[k]
                    for k in ('max_wall_seconds', 'max_tokens', 'max_cost', 'max_session_turns')
                    if raw_limits.get(k) is not None
                }
                has_active_budget = bool(
                    active_limits
                    or budget.get('remaining_wall_seconds') is not None
                    or phase != 'normal'
                )
                deliverable_ref = None
                if coordinator:
                    explicit_ref = project['config'].get('current_deliverable_ref')
                    explicit_gen = project['config'].get('current_deliverable_generation')
                    if (
                        isinstance(explicit_ref, str)
                        and explicit_ref.strip()
                        and (explicit_gen is None or explicit_gen == budget.get('generation'))
                    ):
                        deliverable_ref = explicit_ref.strip()
                if has_active_budget:
                    budget_snapshot = {
                        'gen': int(ub.get('output_gen') or 0),
                        'uncached_in': int(ub.get('input_uncached') or 0),
                        'cache_hit_pct': round(100.0 * int(ub.get('cache_read') or 0) / total_in, 1) if total_in > 0 else 0.0,
                        'compaction': int(ub.get('compaction_tokens') or 0),
                    }
                    if active_limits:
                        budget_snapshot['limits'] = active_limits
                    if budget.get('remaining_wall_seconds') is not None:
                        budget_snapshot['remaining_wall_s'] = budget['remaining_wall_seconds']
                    if budget.get('remaining_pct') is not None:
                        budget_snapshot['remaining_pct'] = budget['remaining_pct']
                    if phase != 'normal':
                        budget_snapshot['phase'] = phase
                        if phase == 'wind_down' and budget.get('wind_down_reasons'):
                            budget_snapshot['wind_down_reasons'] = budget['wind_down_reasons']
                    if deliverable_ref is not None:
                        budget_snapshot['deliverable_ref'] = deliverable_ref
                elif deliverable_ref is not None:
                    project_runtime['deliverable_ref'] = deliverable_ref
        if budget_snapshot is not None:
            blocks.append(('budget_snapshot', budget_snapshot))
        node_specialists = None
        if is_node_core and node_id and db.execute('PRAGMA user_version').fetchone()[0] >= 11:
            spec_rows = list(
                db.execute(
                    "SELECT task_id, label, context_mode, state, inputs, parent_session_id, result FROM specialist_tasks "
                    "WHERE node_id=? AND state IN ('completed','incomplete','failed','cancelled') "
                    "ORDER BY updated_at DESC, rowid DESC LIMIT 6",
                    (node_id,),
                )
            )
            if spec_rows:
                entries = []
                for srow in spec_rows:
                    try:
                        raw_inputs = json.loads(srow["inputs"] or "[]")
                    except ValueError:
                        raw_inputs = []
                    try:
                        result_obj = json.loads(srow["result"] or "{}")
                    except ValueError:
                        result_obj = {}
                    has_artifact = bool(isinstance(result_obj, dict) and result_obj.get("artifact"))
                    can_read = has_artifact and srow["parent_session_id"] == session_id
                    cleaned_inputs = [str(item).strip() for item in raw_inputs if str(item).strip()]
                    kept_inputs: list[str] = []
                    inputs_used = 0
                    for item_str in cleaned_inputs:
                        if len(kept_inputs) >= 3:
                            break
                        if kept_inputs and inputs_used + len(item_str) > 240:
                            break
                        if not kept_inputs and len(item_str) > 320:
                            break
                        kept_inputs.append(item_str)
                        inputs_used += len(item_str)
                    entry = (
                        {"ref": f"spec/{srow['task_id']}"}
                        if can_read
                        else {
                            "task_id": srow["task_id"],
                            "report": "parent_only" if has_artifact else "none",
                        }
                    )
                    entry.update(
                        {
                            "label": (srow["label"] or "")[:64],
                            "mode": srow["context_mode"] or "research",
                            "state": srow["state"],
                            "inputs": kept_inputs,
                        }
                    )
                    if len(cleaned_inputs) > len(kept_inputs):
                        entry["inputs_omitted"] = len(cleaned_inputs) - len(kept_inputs)
                    if entries and len(_encoded(entries + [entry])) > 800:
                        break
                    entries.append(entry)
                if entries:
                    node_specialists = entries
        if node_specialists is not None:
            blocks.append(("node_specialists", node_specialists))
        if policy == "memory-r1-v1":
            from .context_policy import render_context
            if decision_refs is not None and not isinstance(decision_refs, list):
                raise ValidationError("decision_refs must be a list of nonempty references")
            read_refs = list(dict.fromkeys((decision_refs if decision_refs is not None else []) + inputs))
            if decision_refs is None and node_id is None:
                declared = project['config'].get('r2_review_scope')
                generation = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
                if declared and generation and declared['generation'] == generation[0]:
                    read_refs = list(dict.fromkeys([*read_refs, *declared['refs']]))
            if frozen_context:
                for pid in frozen_context.get("publication_ids", []):
                    ref = pid if pid.startswith("pub/") else f"pub/{pid}"
                    if ref not in read_refs:
                        read_refs.append(ref)
            from .exploration_store import _exploration_mode
            view = render_context(self, db, blocks, node_id, max_chars,
                                  decision_refs=read_refs, final_ref=final_ref)
            view['exploration_mode'] = _exploration_mode(project['config'])
            view['exploration_policy'] = project['config'].get('exploration_policy', 'off')
            view['conclusion_contract'] = project['config'].get('conclusion_contract', 'legacy-v1')
            return view
        from .review_lifecycle import extract_challenge_specialist_id, unresolved_challenges
        challenges=unresolved_challenges(db) if db.execute('PRAGMA user_version').fetchone()[0]>=11 else []
        challenge_payload = None
        if challenges:
            challenge_items = []
            for r in challenges[:4]:
                item = {
                    'target': r['target_ref'],
                    'review_event': r['event_id'],
                    'review_ref': json.loads(r['evidence_refs'])[0],
                }
                if r['reason']:
                    item['reason'] = r['reason'][:180]
                spec_id = extract_challenge_specialist_id(r)
                if spec_id:
                    item['specialist_task_id'] = spec_id
                challenge_items.append(item)
            challenge_payload = {
                'total': len(challenges),
                'items': challenge_items,
                'expand': {'collection': 'critical_now', 'kind': 'review_challenge'},
            }
            volatile_pos = next(
                (i for i, (name, _) in enumerate(blocks) if name == "project_runtime"),
                len(blocks),
            )
            blocks.insert(volatile_pos, ('review_challenges', challenge_payload))
        rendered: list[str] = []
        omitted: list[str] = []
        used = 0
        included_refs = []
        max_chars = max(500, min(max_chars, 12000))
        challenge_reserve = 0
        if challenge_payload:
            full_ch_len = len(f"## review_challenges\n{_encoded(challenge_payload)}") + 4
            min_ch_payload = {
                'total': challenge_payload['total'],
                'items': challenge_payload['items'][:1],
                'expand': challenge_payload['expand'],
            }
            min_ch_len = len(f"## review_challenges\n{_encoded(min_ch_payload)}") + 4
            desired = min(full_ch_len, 1600)
            challenge_reserve = min(desired, max(min_ch_len + 40, max_chars // 3))
            challenge_reserve = min(challenge_reserve, max(0, max_chars - 240))
        reserve_active = challenge_reserve > 0
        checkpoint_blocks=[(name,value) for name,value in blocks if name in {'checkpoint_recovery','checkpoint'}]
        priority_volatile=[(name,value) for name,value in blocks if name in {'budget_snapshot','node_specialists'}]
        blocks=[(name,value) for name,value in blocks if name not in {'checkpoint_recovery','checkpoint','budget_snapshot','node_specialists'}]
        # Keep budget_snapshot and node_specialists right after project_runtime (still volatile tail,
        # zero cache-prefix mutation) so long nodes at the 12k char cap never silently drop wind_down
        # signals or ended-specialist history behind knowledge/checkpoint/notes prose.
        runtime_pos=next((i + 1 for i,(name,_) in enumerate(blocks) if name=='project_runtime'), len(blocks))
        blocks[runtime_pos:runtime_pos]=priority_volatile
        position=next(i for i,(name,_) in enumerate(blocks) if name=='knowledge')
        blocks[position:position]=checkpoint_blocks
        for name, value in blocks:
            if name == 'review_challenges':
                reserve_active = False
            if (
                value is None
                or value == []
                or (name == "pending_review" and not value["pending_total"] and not value.get('candidate_total',0))
                or (name == "affected_knowledge" and not value["total"])
                or (name == "retracted_refs" and not value["total"])
                or (name == "structure_hints" and not value["total"])
            ):
                continue
            effective_cap = max_chars - (challenge_reserve if reserve_active else 0)
            tail_margin = 60 if name == "review_challenges" else 150
            allowance = min(
                effective_cap - used - tail_margin,
                {
                    "project": 1000,
                    "identity": 400,
                    "task": 2200,
                    "specialist_task": 1400,
                    "role_instructions": 2200,
                    "control_instructions": 800,
                    "attempt": 400,
                    "pending_review": 2200,
                    # Ahead of the large knowledge blocks on purpose: an
                    # invalidated basis is what the coordinator must not
                    # lose to context pressure.
                    "affected_knowledge": 2400,
                    "structure_hints": 2400,
                    "retracted_refs": 800,
                    "knowledge": 4000,
                    "questions": 1600 if coordinator else 800,
                    "frozen_context": 1600,
                    "checkpoint": CHECKPOINT_CONTEXT_CHARS,
                    "review_challenges": 1600,
                    "budget_snapshot": 520,
                    "node_specialists": 850 if max_chars >= 6000 else min(850, max(320, max_chars // 10)),
                }.get(name, 1000),
            )
            if allowance < 100:
                omitted.append(name)
                continue
            if name == "node_specialists" and isinstance(value, list) and len(_encoded(value)) > allowance:
                shrunk = []
                for entry in value:
                    if shrunk and len(_encoded(shrunk + [entry])) > allowance:
                        break
                    if not shrunk and len(_encoded([entry])) > allowance:
                        break
                    shrunk.append(entry)
                if not shrunk:
                    omitted.append(name)
                    continue
                value = shrunk
            if name == "knowledge" and coordinator:
                groups = {}
                for label, share in (
                    ("disputed", 0.23),
                    ("revised", 0.23),
                    ("lessons", 0.33),
                    ("project", 0.17),
                ):
                    rows = value[label]
                    entries = []
                    budget = int(allowance * share)
                    for item in rows:
                        compact = {
                            key: item[key]
                            for key in (
                                "ref",
                                "node_id",
                                "kind",
                                "statement",
                                "conditions",
                                "status",
                                "evidence_refs",
                                "supersedes",
                            )
                        }
                        entry = bounded_value(
                            compact, min(420, budget - len(_encoded(entries)) - 80)
                        )
                        if len(_encoded(entries + [entry])) > budget - 60:
                            break
                        entries.append(entry)
                        included_refs.append(item["ref"])
                        if budget - len(_encoded(entries)) < 250:
                            break
                    groups[label] = {
                        "items": entries,
                        "omitted_from_selection": len(rows) - len(entries),
                    }
                value = groups
            elif name == "knowledge":
                entries = []
                for item in value:
                    compact = {
                        key: item[key]
                        for key in (
                            "ref",
                            "kind",
                            "statement",
                            "scope",
                            "conditions",
                            "status",
                            "evidence_refs",
                            "dependencies",
                            "supersedes",
                        )
                    }
                    entry = bounded_value(
                        compact, min(1000, allowance - len(_encoded(entries)) - 100)
                    )
                    if len(_encoded(entries + [entry])) > allowance - 80:
                        break
                    entries.append(entry)
                    included_refs.append(item["ref"])
                    if allowance - len(_encoded(entries)) < 500:
                        break
                value = {"items": entries, "omitted_count": len(knowledge) - len(entries)}
            elif name=='review_challenges':
                while len(_encoded(value))>allowance and value['items']:
                    value['items'].pop()
            elif name in {'checkpoint','checkpoint_recovery'}:
                if len(_encoded(value))>allowance:
                    omitted.append(name)
                    continue
            else:
                value = bounded_value(value, allowance)
            text = f"## {name}\n{_encoded(value)}"
            if used + len(text) + 2 <= effective_cap:
                rendered.append(text)
                used += len(text) + 2
            else:
                omitted.append(name)
        if omitted:
            rendered.append("## omitted_index\n" + _encoded(omitted))
        body = "\n\n".join(rendered)
        digest = hashlib.sha256(body.encode()).hexdigest()
        upper = int(db.execute("SELECT COALESCE(MAX(event_id),0) FROM events").fetchone()[0])
        dependencies = included_refs
        if coordinator:
            dependencies.extend(q["question_ref"] for q in questions if q["question_ref"])
        if node_row and node_row["question_ref"]:
            dependencies.append(node_row["question_ref"])
        if checkpoint:
            dependencies.append(
                f"checkpoint/{checkpoint['checkpoint_id']}@{checkpoint['revision']}"
            )
        if guidance:
            dependencies.append(
                f"guidance/{guidance['guidance_id']}@{guidance['content_hash']}"
            )
        if task:
            dependencies.append(f"exploration/{task['task_id']}")
        if specialist:
            dependencies.append(f"specialist/{specialist['task_id']}")
        if frozen_context:
            dependencies.append(
                "frozen/" + hashlib.sha256(_encoded(frozen_context).encode()).hexdigest()
            )
        from .exploration_store import _exploration_mode
        return {
            "policy_version": "memory-v2",
            "exploration_mode": _exploration_mode(project['config']),
            "exploration_policy": project['config'].get('exploration_policy', 'off'),
            "conclusion_contract": project['config'].get('conclusion_contract', 'legacy-v1'),
            "text": body,
            "context_mode": specialist["context_mode"] if specialist else None,
            "source_digest": digest,
            "dependencies": sorted(set(dependencies)),
            "truncated": bool(omitted),
            "omitted": omitted,
            "source_sequence": upper,
        }


    def record_context_request(self, fields: dict, request_id: str) -> dict:
        body = fields["body"]
        pack_id = hashlib.sha256(
            (fields.get("policy_version", "memory-v2") + "\0" + body).encode()
        ).hexdigest()
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                previous = db.execute(
                    "SELECT context_id,pack_id FROM context_requests WHERE operation_id=?",
                    (request_id,),
                ).fetchone()
                if previous:
                    db.commit()
                    return dict(previous)
                db.execute(
                    "INSERT OR IGNORE INTO context_packs VALUES(?,?,?,?,?)",
                    (
                        pack_id,
                        body,
                        _encoded(fields.get("dependencies", [])),
                        fields.get("policy_version", "memory-v2"),
                        _now(),
                    ),
                )
                db.execute(
                    "INSERT INTO context_requests(operation_id,host_id,session_id,turn,step,purpose,pack_id,source_sequence,selection,size_estimate,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        request_id,
                        fields["host_id"],
                        fields["session_id"],
                        fields.get("turn"),
                        fields.get("step"),
                        fields.get("purpose"),
                        pack_id,
                        fields.get("source_sequence"),
                        _encoded(fields.get("selection", {})),
                        len(body),
                        _now(),
                    ),
                )
                context_id = db.execute("SELECT last_insert_rowid()").fetchone()[0]
                db.commit()
                return {"context_id": context_id, "pack_id": pack_id}
            except BaseException:
                db.rollback()
                raise

    def rebuild_memory_projection(self) -> None:
        root = self.meta / "memory"
        root.mkdir(parents=True, exist_ok=True)
        with self._read() as db:
            project = self._project(db)
            knowledge = [
                self._decode_knowledge(row)
                for row in db.execute(
                    "SELECT e.kind,e.node_id,r.* FROM knowledge_entries e JOIN knowledge_revisions r USING(knowledge_id) WHERE r.revision=(SELECT MAX(revision) FROM knowledge_revisions WHERE knowledge_id=e.knowledge_id) ORDER BY e.rowid"
                )
            ]
            sequence = int(db.execute("SELECT COALESCE(MAX(event_id),0) FROM events").fetchone()[0])
        lines = [
            "# Project memory",
            "",
            f"Goal: {project['goal']}",
            "",
            f"Source sequence: {sequence}",
            "",
            "## Knowledge",
        ]
        for item in knowledge:
            lines.extend(
                [
                    "",
                    f"- {item['ref']} · {item['kind']} · {item['status']}",
                    f"  {item['statement']}",
                ]
            )
        body = "\n".join(lines) + "\n"
        digest = hashlib.sha256(body.encode()).hexdigest()
        body = f"<!-- projection-sha256: {digest} -->\n" + body
        # Each writer gets its own temp name. os.replace renames that name away,
        # so a shared PROJECT.md.tmp disappears under the other writer.
        temporary = root / f"PROJECT.md.{uuid4().hex}.tmp"
        try:
            temporary.write_text(body, encoding="utf-8")
            temporary.chmod(0o444)
            target = root / "PROJECT.md"
            if target.exists():
                previous = target.read_text(encoding="utf-8")
                first, _, remainder = previous.partition("\n")
                recorded = first.removeprefix("<!-- projection-sha256: ").removesuffix(" -->")
                actual = hashlib.sha256(remainder.encode()).hexdigest()
                if recorded != actual:
                    drafts = root / "drafts"
                    drafts.mkdir(exist_ok=True)
                    draft = drafts / f"PROJECT-{hashlib.sha256(previous.encode()).hexdigest()[:20]}.md"
                    if not draft.exists():
                        draft.write_text(previous, encoding="utf-8")
                        draft.chmod(0o444)
                target.chmod(0o644)
            temporary.replace(target)
        finally:
            if temporary.exists():
                temporary.chmod(0o644)
                temporary.unlink()

    def specialist_create(self, fields: dict, request_id: str, *, control_actor=None) -> dict:
        payload = {
            "parent_session_id": _require_text(
                fields.get("parent_session_id"), "parent_session_id"
            ),
            "node_id": fields.get("node_id"),
            "attempt_id": fields.get("attempt_id"),
            "purpose": _require_text(fields.get("purpose"), "purpose"),
            "label": _require_text(fields.get("label"), "label"),
            "prompt": _require_text(fields.get("prompt"), "prompt"),
            "inputs": _json_value(fields.get("inputs"), "inputs", []),
            "fanout_limit": int(fields.get("fanout_limit", 2)),
            "context_mode": fields.get("context_mode", "research"),
        }
        launch = fields.get('launch')
        if launch is not None:
            if not isinstance(launch, dict) or not isinstance(launch.get('tools'), list):
                raise ValidationError('Invalid specialist launch metadata')
            tools = launch['tools']
            allowed = {'research_read_input'} if payload['context_mode'] == 'blind' else {'read', 'glob', 'grep', 'research_query', 'research_read_input'}
            if not tools or not all(isinstance(item, str) and item in allowed for item in tools) or len(tools) != len(set(tools)):
                raise ValidationError('Invalid specialist effective tool scope')
            if not isinstance(launch.get('deadline_at'), int) or not isinstance(launch.get('session_id'), str) or not launch['session_id'].startswith('ses_') or not isinstance(launch.get('message_id'), str) or not launch['message_id'].startswith('msg_'):
                raise ValidationError('Invalid specialist launch identity or deadline')
            payload['effective_tools'] = tools

        def work(db: sqlite3.Connection) -> dict:
            if control_actor:
                from .runtime_budget import require_new_work
                require_new_work(db, *control_actor, manual=True)
            if payload["context_mode"] not in {"research", "blind"}:
                raise ValidationError("context_mode must be research or blind")
            if payload["purpose"] not in {"review", "domain"}:
                raise ValidationError("Specialist purpose must be review or domain")
            if (
                payload["node_id"]
                and not db.execute(
                    "SELECT 1 FROM nodes WHERE node_id=?", (payload["node_id"],)
                ).fetchone()
            ):
                raise NotFoundError("Unknown specialist node")
            if not isinstance(payload["inputs"], list) or not all(
                isinstance(ref, str) for ref in payload["inputs"]
            ):
                raise ValidationError("Specialist inputs must be research references")
            self._validate_evidence(db, payload["inputs"])
            existing = db.execute(
                "SELECT * FROM specialist_tasks WHERE operation_id=?", (request_id,)
            ).fetchone()
            if existing:
                return self._decode_specialist(existing)
            if not 1 <= payload["fanout_limit"] <= 8:
                raise ValidationError("Specialist fan-out limit must be between 1 and 8")
            active = db.execute(
                "SELECT COUNT(*) FROM specialist_tasks WHERE node_id IS ? AND state IN ('starting','running','unverified')",
                (payload["node_id"],),
            ).fetchone()[0]
            if active >= payload["fanout_limit"]:
                raise ConflictError(
                    f"The node specialist fan-out limit ({payload['fanout_limit']}) is reached"
                )
            task_id = "S-" + hashlib.sha256(request_id.encode()).hexdigest()[:20]
            at = _now()
            db.execute(
                "INSERT INTO specialist_tasks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    task_id,
                    request_id,
                    payload["parent_session_id"],
                    None,
                    payload["node_id"],
                    payload["attempt_id"],
                    payload["purpose"],
                    payload["label"],
                    payload["prompt"],
                    _encoded(payload["inputs"]),
                    "starting",
                    None,
                    None,
                    0,
                    at,
                    at,
                    payload["context_mode"],
                ),
            )
            value = self._decode_specialist(
                db.execute("SELECT * FROM specialist_tasks WHERE task_id=?", (task_id,)).fetchone()
            )
            if launch is not None:
                generation = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()[0]
                details = {'task_id': task_id, 'parent': payload['parent_session_id'], 'context_mode': payload['context_mode'],
                           'generation': generation, 'tools': payload['effective_tools'], 'deadline_at': launch['deadline_at'],
                           'session_id': launch['session_id'], 'message_id': launch['message_id']}
                intent_id = 'specialist-launch:' + task_id
                db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                           (intent_id, 'specialist_launch', payload['parent_session_id'], 'prepared', _encoded(details), at))
                value['launch'] = {'intent_id': intent_id, 'state': 'prepared', **details}
            return value

        return self._mutate("specialist.create", payload, request_id, work)

    @staticmethod
    def _decorate_specialist_result(task_id: str | None, result: Any) -> Any:
        if not isinstance(result, dict):
            return result
        decorated = dict(result)
        decorated.pop("report_path", None)
        artifact = decorated.get("artifact")
        if task_id and isinstance(artifact, dict) and artifact.get("version"):
            report_ref = f"spec/{task_id}"
            decorated["report_ref"] = report_ref
            decorated.setdefault(
                "read_hint",
                f"Archived full report: call research_query(ref='{report_ref}', offset=0, limit=8192); do not read .research/ directly.",
            )
        return decorated

    @staticmethod
    def _decode_specialist(row: sqlite3.Row) -> dict:
        value = dict(row)
        value["inputs"] = json.loads(value["inputs"])
        raw_result = json.loads(value["result"]) if value["result"] else None
        value["result"] = MemoryStore._decorate_specialist_result(value.get("task_id"), raw_result)
        value["exit_verified"] = bool(value["exit_verified"])
        return value

    def specialist_bind(self, fields: dict, request_id: str) -> dict:
        payload = {
            "task_id": _require_text(fields.get("task_id"), "task_id"),
            "session_id": _require_text(fields.get("session_id"), "session_id"),
            "parent_session_id": _require_text(
                fields.get("parent_session_id"), "parent_session_id"
            ),
        }

        def work(db: sqlite3.Connection) -> dict:
            task = db.execute(
                "SELECT * FROM specialist_tasks WHERE task_id=?", (payload["task_id"],)
            ).fetchone()
            if not task or task["parent_session_id"] != payload["parent_session_id"]:
                raise ConflictError("Specialist lineage does not match the durable intent")
            if task['state'] != 'starting':
                raise ConflictError('Specialist is no longer awaiting a child binding')
            launch = db.execute("SELECT state,details FROM workflow_intents WHERE intent_id=? AND kind='specialist_launch'",
                                ('specialist-launch:' + payload['task_id'],)).fetchone()
            if launch and (launch['state'] != 'created' or json.loads(launch['details']).get('session_id') != payload['session_id']):
                raise ConflictError('Specialist child does not match its created launch')
            existing = db.execute(
                "SELECT * FROM specialist_bindings WHERE session_id=?", (payload["session_id"],)
            ).fetchone()
            if existing and existing["task_id"] != payload["task_id"]:
                raise ConflictError("Specialist session is already bound")
            at = _now()
            db.execute(
                "INSERT OR IGNORE INTO specialist_bindings VALUES(?,?,?,?,?,?,?)",
                (
                    payload["session_id"],
                    payload["task_id"],
                    payload["parent_session_id"],
                    task["node_id"],
                    task["attempt_id"],
                    "read-only",
                    at,
                ),
            )
            db.execute(
                "UPDATE specialist_tasks SET child_session_id=?,state='running',updated_at=? WHERE task_id=?",
                (payload["session_id"], at, payload["task_id"]),
            )
            return {
                "task_id": payload["task_id"],
                "session_id": payload["session_id"],
                "permission": "read-only",
            }

        return self._mutate("specialist.bind", payload, request_id, work)

    def specialist_get(self, task_id: str) -> dict:
        with self._read() as db:
            row = db.execute(
                "SELECT * FROM specialist_tasks WHERE task_id=?", (task_id,)
            ).fetchone()
            if not row:
                raise NotFoundError("Unknown specialist task")
            return self._decode_specialist(row)

    def specialist_finish(self, fields: dict, request_id: str) -> dict:
        payload = {
            "task_id": _require_text(fields.get("task_id"), "task_id"),
            "parent_session_id": fields.get("parent_session_id"),
            "state": fields.get("state", "completed"),
            "result": _json_value(fields.get("result"), "result", {}),
            "error": fields.get("error"),
            "exit_verified": bool(fields.get("exit_verified")),
            "preserve_result": bool(fields.get("preserve_result")),
        }
        if payload["state"] not in {"completed", "incomplete", "cancelled", "unverified"}:
            raise ValidationError("Invalid specialist terminal state")

        def work(db: sqlite3.Connection) -> dict:
            task = db.execute(
                "SELECT * FROM specialist_tasks WHERE task_id=?", (payload["task_id"],)
            ).fetchone()
            if not task:
                raise NotFoundError("Unknown specialist task")
            if (
                payload["parent_session_id"]
                and task["parent_session_id"] != payload["parent_session_id"]
            ):
                raise ConflictError("Only the recorded parent can settle this specialist task")
            if task['state'] not in {'starting', 'running', 'unverified'}:
                raise ConflictError('Specialist task is already settled')
            at = _now()
            db.execute(
                "UPDATE specialist_tasks SET state=?,result=?,error=?,exit_verified=?,updated_at=? WHERE task_id=?",
                (
                    payload["state"],
                    task["result"] if payload["preserve_result"] else _encoded(payload["result"]),
                    payload["error"],
                    int(payload["exit_verified"]),
                    at,
                    payload["task_id"],
                ),
            )
            value = self._decode_specialist(
                db.execute(
                    "SELECT * FROM specialist_tasks WHERE task_id=?", (payload["task_id"],)
                ).fetchone()
            )
            self._event(
                db,
                "specialist.finished",
                {
                    "task_id": value["task_id"],
                    "state": value["state"],
                    "exit_verified": value["exit_verified"],
                },
            )
            return value

        return self._mutate("specialist.finish", payload, request_id, work)

    def guidance_register(self, fields: dict, request_id: str) -> dict:
        content = _require_text(fields.get("content"), "content")
        path = _require_text(fields.get("path"), "path")
        version = _require_text(fields.get("version"), "version")
        payload = {
            "path": path,
            "version": version,
            "content_hash": hashlib.sha256(content.encode()).hexdigest(),
        }

        def work(db: sqlite3.Connection) -> dict:
            sections, heading, body = [], "Common principles", []
            for line in content.splitlines():
                if line.startswith("#"):
                    if body:
                        sections.append({"heading": heading, "body": "\n".join(body).strip()})
                    heading, body = line.lstrip("#").strip() or heading, []
                else:
                    body.append(line)
            if body or not sections:
                sections.append({"heading": heading, "body": "\n".join(body).strip()})
            guidance_id = "G-" + payload["content_hash"][:20]
            at = _now()
            db.execute("UPDATE guidance_sources SET active=0")
            db.execute(
                "INSERT INTO guidance_sources VALUES(?,?,?,?,?,?,?) "
                "ON CONFLICT(guidance_id) DO UPDATE SET path=excluded.path,"
                "version=excluded.version,section_index=excluded.section_index,active=1",
                (guidance_id, path, version, payload["content_hash"], _encoded(sections), 1, at),
            )
            value = {
                "guidance_id": guidance_id,
                **payload,
                "sections": len(sections),
                "active": True,
            }
            self._event(db, "guidance.registered", value)
            return value

        return self._mutate("guidance.register", payload, request_id, work)

    def guidance_status(self) -> dict | None:
        with self._read() as db:
            row = db.execute(
                "SELECT * FROM guidance_sources WHERE active=1 ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            if not row:
                return None
            value = dict(row)
            value["section_index"] = json.loads(value["section_index"])
            value["active"] = bool(value["active"])
            return value
