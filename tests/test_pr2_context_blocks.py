"""PR-2 Tasks 1.4 & 1.5: Stable context block ordering and fault_pause task transition."""
from __future__ import annotations

import json
import pytest

from auto_research.errors import ConflictError
from auto_research.native_store import NativeStore
from auto_research.service import NativeService

STABLE_BLOCKS = {
    "role_instructions",
    "control_instructions",
    "identity",
    "project",
    "task",
    "specialist_task",
    "frozen_context",
    "method_guidance",
    "index",
}


def _split_blocks(text: str) -> tuple[dict[str, str], dict[str, str]]:
    body = text[len("Research context:\n") :] if text.startswith("Research context:\n") else text
    stable: dict[str, str] = {}
    volatile: dict[str, str] = {}
    for chunk in body.split("\n\n"):
        if not chunk.startswith("## "):
            continue
        name, _, content = chunk.partition("\n")
        block = name[3:].strip()
        if block in STABLE_BLOCKS:
            stable[block] = content
        else:
            volatile[block] = content
    return stable, volatile


def test_stable_prefix_invariant_across_pause_reason_and_12k_pressure(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    store = NativeStore(root)
    store.initialize("Prove theorem under 12k budget pressure", "init")
    store.associate("host", "ses_main", "assoc")
    store.workflow("host", "ses_main", "register", {"role": "main", "cwd": str(root)}, "reg")
    store.workflow("host", "ses_main", "run", {"state": "running"}, "run")
    store.focus("host", "ses_main", None, "planner", "auto", "focus")

    # Add method guidance + heavy notes + heavy knowledge to exceed 12,000 chars.
    store.guidance_register(
        {"path": "guide.md", "version": "v1", "content": "# Method\nAlways verify lemmas.\n"},
        "guide-1",
    )
    (root / "proof.md").write_text("evidence body", encoding="utf-8")
    pub = store.publish_metadata(
        "host",
        "ses_main",
        "partial",
        "Initial evidence",
        [],
        [{"item_id": "proof", "kind": "report", "source_path": "proof.md"}],
        "pub-1",
    )
    for i in range(25):
        store.record_knowledge(
            {
                "kind": "observation",
                "statement": f"Detailed observation {i}: " + ("math derivation " * 30),
                "visibility": "project",
                "evidence_refs": [f"pub/{pub['publication_id']}#proof"],
            },
            f"k-{i}",
        )
        store.note("host", "ses_main", f"Progress note {i}: " + ("details " * 40), "progress", f"n-{i}")

    ctx_running = store.context_shadow("host", "ses_main", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"]
    stable_running, volatile_running = _split_blocks(ctx_running)

    # All core stable blocks must survive 12k pressure and never be evicted.
    for required in ("project", "role_instructions", "control_instructions", "identity", "index", "method_guidance"):
        assert required in stable_running, f"Stable block {required} was evicted under 12k pressure"
    assert "run_state" not in json.loads(stable_running["project"])
    assert "pause_reason" not in json.loads(stable_running["project"])
    assert json.loads(volatile_running["project_runtime"])["run_state"] == "running"
    assert json.loads(volatile_running["project_runtime"])["pause_reason"] is None

    # Flip pause_reason to 'wait' and back: stable prefix must remain byte-identical!
    store.workflow("host", "ses_main", "session", {"pause_reason": "wait"}, "pause-wait")
    shadow_wait = store.context_shadow("host", "ses_main", max_chars=12000, profile="opencode-auto")
    stable_wait, volatile_wait = _split_blocks(shadow_wait["memory-v2"]["text"])

    assert stable_wait == stable_running
    assert json.loads(volatile_wait["project_runtime"])["pause_reason"] == "wait"

    # Also verify memory-r1-v1 preserves project_runtime separately from project.
    stable_r1, volatile_r1 = _split_blocks(shadow_wait["memory-r1-v1"]["text"])
    assert "project" in stable_r1
    assert "run_state" not in json.loads(stable_r1["project"])
    assert json.loads(volatile_r1["project_runtime"])["pause_reason"] == "wait"


def test_fault_pause_task_transition_requires_explicit_flag(tmp_path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")

    def call(sid, method, op, **kwargs):
        resp = service.handle(
            {
                "transport_id": op,
                "operation_id": op,
                "host_id": "opencode",
                "session_id": sid,
                "method": method,
                **kwargs,
            }
        )
        assert resp["ok"], resp
        return resp["value"]

    call("ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Fault pause test")
    call("ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    node = call("ses_main", "propose", "prop-1", question="Q1", why_now="w", plan="p", root_reason="r")
    task = call("ses_main", "workflow", "enq-1", action="task", fields={"node_id": node["node_id"]})
    store = NativeStore(root)

    # Simulate a launched running task with a durable node_launch intent.
    with store._connection() as db:
        db.execute(
            "INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)",
            (
                f"launch:{task['task_id']}:1",
                "node_launch",
                "ses_node1",
                "submitted",
                json.dumps({"task_id": task["task_id"], "launch_no": 1, "reservation_id": "res-1"}),
                "2026-12-02T00:00:00+00:00",
            ),
        )
        db.execute(
            "UPDATE exploration_tasks SET state='running', session_id='ses_node1' WHERE task_id=?",
            (task["task_id"],),
        )

    # Without fault_pause=True, direct running -> failed must still be rejected.
    with pytest.raises(ConflictError):
        call(
            "ses_main",
            "workflow",
            "bad-fail",
            action="task_state",
            fields={"task_id": task["task_id"], "state": "failed", "error": "should fail"},
        )

    # With fault_pause=True, running -> failed succeeds cleanly, closes live child attempt, and releases the slot.
    store.associate("opencode", "ses_node1", "assoc-n1")
    store.focus("opencode", "ses_node1", node["node_id"], "node", "auto", "focus-n1")
    with store._read() as db:
        open_before = db.execute(
            "SELECT COUNT(*) FROM attempts a JOIN associations s USING(association_id) WHERE s.session_id='ses_node1' AND a.ended_at IS NULL"
        ).fetchone()[0]
    assert open_before == 1

    call(
        "ses_main",
        "workflow",
        "ok-fail",
        action="task_state",
        fields={
            "task_id": task["task_id"],
            "state": "failed",
            "error": "fault: output-limit",
            "fault_pause": True,
            "fault_reason": "fault",
            "notify_key": "failed:fault:1",
            "notify_summary": "output-limit",
        },
    )
    with store._read() as db:
        row = db.execute("SELECT state, error FROM exploration_tasks WHERE task_id=?", (task["task_id"],)).fetchone()
        open_after = db.execute(
            "SELECT COUNT(*) FROM attempts a JOIN associations s USING(association_id) WHERE s.session_id='ses_node1' AND a.ended_at IS NULL"
        ).fetchone()[0]
        notice = db.execute(
            "SELECT kind, state FROM workflow_notifications WHERE task_id=? ORDER BY rowid DESC LIMIT 1",
            (task["task_id"],),
        ).fetchone()
    assert row["state"] == "failed"
    assert "output-limit" in (row["error"] or "")
    assert open_after == 0
    assert notice is not None and notice["kind"] == "failed"


def test_small_context_preserves_review_challenges_across_all_budgets(tmp_path):
    """P2 #4: Tight coordinator contexts (1000..2800 chars) must retain concrete review_challenges targets."""
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")

    def call(sid, method, op, **kwargs):
        resp = service.handle(
            {
                "transport_id": op,
                "operation_id": op,
                "host_id": "opencode",
                "session_id": sid,
                "method": method,
                **kwargs,
            }
        )
        assert resp["ok"], resp
        return resp["value"]

    call("ses_main", "open", "open-1", root=str(root), cwd=str(root), goal="Preserve review challenges even under tight context caps")
    call("ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    call("ses_main", "focus", "focus-1", node_id=None, role="planner", mode="auto")

    (root / "target.md").write_text("# Target proof\nClaim 1.\n", encoding="utf-8")
    (root / "review.md").write_text("# Adversarial critique\nGap in Step 3.\n", encoding="utf-8")
    pub_target = call(
        "ses_main",
        "publish",
        "pub-target",
        status="complete",
        summary="Target publication",
        gaps=[],
        items=[{"item_id": "proof", "kind": "report", "source_path": "target.md"}],
    )
    pub_review = call(
        "ses_main",
        "publish",
        "pub-review",
        status="complete",
        summary="Adversarial review",
        gaps=[],
        items=[{"item_id": "critique", "kind": "report", "source_path": "review.md"}],
    )
    target_ref = f"pub/{pub_target['publication_id']}#proof"
    review_ref = f"pub/{pub_review['publication_id']}#critique"
    store = NativeStore(root)
    ob = store.review_promote(
        {"target_ref": target_ref, "reason": "Audit key theorem", "scope_owner": "project"},
        "rev-promote",
        {"host_id": "opencode", "session_id": "ses_main"},
    )
    store.review_link(
        {
            "obligation_id": ob["obligation_id"],
            "target_ref": target_ref,
            "source_ref": review_ref,
            "result": "challenges",
            "complete": True,
            "reason": "Step 3 uses unproved continuity bound",
        },
        "rev-link",
        {"host_id": "opencode", "session_id": "ses_main"},
    )

    for budget in (1000, 1500, 2000, 2800, 4000, 12000):
        ctx = store.context_shadow("opencode", "ses_main", max_chars=budget, profile="opencode-auto")["memory-v2"]["text"]
        assert "## review_challenges" in ctx, f"review_challenges dropped at max_chars={budget}"
        assert target_ref in ctx, f"target_ref {target_ref} missing at max_chars={budget}"
        assert review_ref in ctx, f"review_ref {review_ref} missing at max_chars={budget}"
        # Stable blocks that rendered must still appear BEFORE review_challenges.
        ch_idx = ctx.index("## review_challenges")
        for stable_name in ("project", "role_instructions", "control_instructions", "identity"):
            marker = f"## {stable_name}\n"
            if marker in ctx:
                assert ctx.index(marker) < ch_idx, f"{stable_name} rendered after review_challenges at budget={budget}"
