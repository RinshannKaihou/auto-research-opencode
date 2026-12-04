"""Stage 3 PR-3.1: advisory budget phase / wind_down, shared node_core snapshot, and role text alignment."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

from auto_research.memory_store import (
    OPENCODE_AUTO_MAIN_CONCLUSIONS,
    OPENCODE_AUTO_MAIN_COORDINATION,
    OPENCODE_AUTO_ROLES,
    _main_role_text,
)
from auto_research.native_store import NativeStore
from auto_research.runtime_budget import _budget_phase
from auto_research.service import NativeService


def _call(service: NativeService, session: str, method: str, op: str, **payload):
    out = service.handle(
        {
            "host_id": "opencode",
            "session_id": session,
            "method": method,
            "request_id": op,
            "operation_id": op,
            **payload,
        }
    )
    assert out["ok"], f"{method} failed: {out}"
    return out["value"]


def _extract_block(text: str, heading: str) -> dict | None:
    marker = f"## {heading}\n"
    if marker not in text:
        return None
    line = text.split(marker, 1)[1].splitlines()[0]
    return json.loads(line)


def test_budget_phase_derivation_across_all_limit_types_and_clamps():
    # No limits configured -> always normal, remaining_pct is None.
    assert _budget_phase(
        {},
        expired=False,
        reason=None,
        remaining_wall_seconds=None,
        turns=5,
        tokens_observed=100_000,
        cost_observed=10.0,
    ) == ("normal", [], None)

    # Wall clock reserve clamps:
    # 10m (600s) -> 20% = 120s
    assert _budget_phase(
        {"max_wall_seconds": 600},
        expired=False,
        reason=None,
        remaining_wall_seconds=121,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    ) == ("normal", [], 20.2)
    assert _budget_phase(
        {"max_wall_seconds": 600},
        expired=False,
        reason=None,
        remaining_wall_seconds=120,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    ) == ("wind_down", ["wall_clock"], 20.0)

    # 45m (2700s) -> 20% = 540s (9m)
    assert _budget_phase(
        {"max_wall_seconds": 2700},
        expired=False,
        reason=None,
        remaining_wall_seconds=541,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    )[0] == "normal"
    assert _budget_phase(
        {"max_wall_seconds": 2700},
        expired=False,
        reason=None,
        remaining_wall_seconds=540,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    ) == ("wind_down", ["wall_clock"], 20.0)

    # 10h (36000s) -> capped at 600s (10m)
    assert _budget_phase(
        {"max_wall_seconds": 36000},
        expired=False,
        reason=None,
        remaining_wall_seconds=601,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    )[0] == "normal"
    assert _budget_phase(
        {"max_wall_seconds": 36000},
        expired=False,
        reason=None,
        remaining_wall_seconds=600,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    ) == ("wind_down", ["wall_clock"], 1.7)

    # Short 60s budget does NOT immediately start in wind_down at t=0 (reserve clamped to half=30s).
    assert _budget_phase(
        {"max_wall_seconds": 60},
        expired=False,
        reason=None,
        remaining_wall_seconds=59,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    )[0] == "normal"
    assert _budget_phase(
        {"max_wall_seconds": 60},
        expired=False,
        reason=None,
        remaining_wall_seconds=30,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    ) == ("wind_down", ["wall_clock"], 50.0)

    # Tokens, cost, and session_turns each trigger wind_down at <= 20% remaining.
    assert _budget_phase(
        {"max_tokens": 100_000},
        expired=False,
        reason=None,
        remaining_wall_seconds=None,
        turns=0,
        tokens_observed=79_000,
        cost_observed=None,
    ) == ("normal", [], 21.0)
    assert _budget_phase(
        {"max_tokens": 100_000},
        expired=False,
        reason=None,
        remaining_wall_seconds=None,
        turns=0,
        tokens_observed=80_000,
        cost_observed=None,
    ) == ("wind_down", ["tokens_observed"], 20.0)

    assert _budget_phase(
        {"max_cost": 10.0},
        expired=False,
        reason=None,
        remaining_wall_seconds=None,
        turns=0,
        tokens_observed=None,
        cost_observed=8.5,
    ) == ("wind_down", ["cost_observed"], 15.0)

    assert _budget_phase(
        {"max_session_turns": 10},
        expired=False,
        reason=None,
        remaining_wall_seconds=None,
        turns=8,
        tokens_observed=None,
        cost_observed=None,
    ) == ("wind_down", ["session_turns"], 20.0)

    # Multiple limits: remaining_pct reports the tightest configured limit.
    assert _budget_phase(
        {"max_wall_seconds": 2700, "max_tokens": 100_000, "max_cost": 10.0},
        expired=False,
        reason=None,
        remaining_wall_seconds=1350,  # 50%
        turns=0,
        tokens_observed=85_000,  # 15%
        cost_observed=9.0,  # 10%
    ) == ("wind_down", ["tokens_observed", "cost_observed"], 10.0)

    # Exhausted dominates everything.
    assert _budget_phase(
        {"max_wall_seconds": 600},
        expired=True,
        reason="wall_clock",
        remaining_wall_seconds=0,
        turns=0,
        tokens_observed=None,
        cost_observed=None,
    ) == ("exhausted", ["wall_clock"], 0.0)
    assert _budget_phase(
        {"max_tokens": 100},
        expired=False,
        reason="tokens_observed",
        remaining_wall_seconds=None,
        turns=0,
        tokens_observed=120,
        cost_observed=None,
    ) == ("exhausted", ["tokens_observed"], 0.0)


def test_budget_snapshot_shared_with_node_core_isolated_from_specialists_and_winddown_nonblocking(tmp_path: Path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")

    _call(service, "ses_main", "open", "open-main", root=str(root), cwd=str(root), goal="Evaluate adaptive scheduler")
    _call(
        service,
        "ses_main",
        "runtime_budget_set",
        "bud-1",
        limits={"max_wall_seconds": 2700, "max_tokens": 100_000},
        reason="45m + 100k cap",
    )
    _call(service, "ses_main", "workflow", "run-1", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-main", node_id=None, role="planner", mode="auto")

    # Propose & attach a node_core worker session.
    node = _call(
        service,
        "ses_main",
        "propose",
        "prop-1",
        question="Run baseline experiment",
        why_now="Establish baseline",
        plan="Run and publish metrics",
        root_reason="Initial node",
    )
    task = _call(service, "ses_main", "workflow", "disp-1", action="task", fields={"node_id": node["node_id"]})
    _call(
        service,
        "ses_main",
        "workflow",
        "ts-1",
        action="task_session",
        fields={"task_id": task["task_id"], "session_id": "ses_node1"},
    )
    _call(
        service,
        "ses_node1",
        "open",
        "open-n1",
        root=str(root),
        cwd=str(root),
        session_role="node_core",
        node_id=node["node_id"],
    )
    _call(service, "ses_node1", "focus", "focus-n1", node_id=node["node_id"], role="core", mode="auto")

    # Publish a frozen artifact and designate it as current project deliverable.
    (root / "report.md").write_text("# Deliverable Draft\n", encoding="utf-8")
    pub = _call(
        service,
        "ses_node1",
        "publish",
        "pub-1",
        status="complete",
        summary="Baseline complete",
        gaps=[],
        items=[{"item_id": "report", "kind": "report", "source_path": "report.md"}],
    )
    deliv_ref = f"pub/{pub['publication_id']}#report"
    store = NativeStore(root)
    store.set_project_deliverable(deliv_ref, "set-deliv-1")

    # Create BOTH a blind specialist AND a research specialist under ses_node1.
    blind = _call(
        service,
        "ses_node1",
        "specialist_create",
        "spec-blind",
        fields={
            "purpose": "review",
            "label": "Blind check",
            "prompt": "Audit input-1",
            "context_mode": "blind",
            "inputs": [deliv_ref],
        },
    )
    _call(
        service,
        "ses_node1",
        "specialist_bind_child",
        "bind-blind",
        task_id=blind["task_id"],
        child_session_id="ses_blind",
        root=str(root),
        cwd=str(root),
    )
    research_spec = _call(
        service,
        "ses_node1",
        "specialist_create",
        "spec-res",
        fields={
            "purpose": "domain",
            "label": "Method check",
            "prompt": "Review methodology",
            "context_mode": "research",
            "inputs": [deliv_ref],
        },
    )
    _call(
        service,
        "ses_node1",
        "specialist_bind_child",
        "bind-res",
        task_id=research_spec["task_id"],
        child_session_id="ses_res_spec",
        root=str(root),
        cwd=str(root),
    )

    # Normal phase: main sees budget_snapshot WITHOUT phase/wind_down_reasons, WITH deliverable_ref.
    # node_core sees budget_snapshot WITHOUT deliverable_ref; specialists NEVER see budget_snapshot.
    st_normal = _call(service, "ses_main", "runtime_budget_status", "bs-normal")
    assert st_normal["phase"] == "normal"
    assert st_normal["wind_down_reasons"] == []
    assert st_normal["remaining_pct"] is not None and st_normal["remaining_pct"] > 20.0

    for policy in ("memory-v2", "memory-r1-v1"):
        main_txt = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")[policy]["text"]
        main_snap = _extract_block(main_txt, "budget_snapshot")
        assert main_snap is not None
        assert "phase" not in main_snap
        assert "wind_down_reasons" not in main_snap
        assert main_snap["limits"] == {"max_wall_seconds": 2700, "max_tokens": 100_000}
        assert main_snap["remaining_pct"] > 20.0
        assert main_snap["deliverable_ref"] == deliv_ref
        main_rt = _extract_block(main_txt, "project_runtime")
        assert main_rt is not None and "deliverable_ref" not in main_rt

        node_txt = store.context_shadow("opencode", "ses_node1", max_chars=12000, profile="opencode-auto")[policy]["text"]
        node_snap = _extract_block(node_txt, "budget_snapshot")
        assert node_snap is not None
        assert "phase" not in node_snap
        assert "deliverable_ref" not in node_snap
        assert node_snap["limits"] == {"max_wall_seconds": 2700, "max_tokens": 100_000}
        assert node_snap["remaining_pct"] > 20.0
        assert node_snap["remaining_wall_s"] is not None

        blind_txt = store.context_shadow("opencode", "ses_blind", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "budget_snapshot" not in blind_txt
        res_spec_txt = store.context_shadow("opencode", "ses_res_spec", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "budget_snapshot" not in res_spec_txt

    # Push deadline into wind_down reserve (300s remaining out of 2700s -> ~11.1% <= 540s)
    # and observe 85k tokens out of 100k (15%).
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "u1-s",
        fields={"phase": "started", "source_key": "step:ses_main:m1", "model": {"id": "m", "providerID": "p"}},
    )
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "u1-e",
        fields={
            "phase": "completed",
            "source_key": "step:ses_main:m1",
            "tokens": {"input": 80_000, "output": 5_000, "reasoning": 0, "cache": {"read": 0, "write": 0}},
            "cost": 0.4,
        },
    )
    with store._connection() as db:
        near = (datetime.now(timezone.utc) + timedelta(seconds=300)).isoformat()
        db.execute(
            "UPDATE runtime_budgets SET deadline_at=? WHERE generation=(SELECT generation FROM workflow_project WHERE id=1)",
            (near,),
        )

    # Both runtime_budget_status and control status RPC report wind_down without setting hard reason.
    st_wd = _call(service, "ses_main", "runtime_budget_status", "bs-wd")
    assert st_wd["phase"] == "wind_down"
    assert st_wd["reason"] is None
    assert st_wd["expired"] is False
    assert set(st_wd["wind_down_reasons"]) == {"wall_clock", "tokens_observed"}
    assert st_wd["remaining_pct"] is not None and st_wd["remaining_pct"] <= 12.0

    ctrl = _call(service, "ses_main", "status", "ctrl-wd")
    assert ctrl["runtime_budget"]["phase"] == "wind_down"
    assert ctrl["runtime_budget"]["wind_down_reasons"] == st_wd["wind_down_reasons"]

    # Both main and node_core see phase="wind_down" in memory-v2 and memory-r1-v1; specialists still see nothing.
    for policy in ("memory-v2", "memory-r1-v1"):
        for sid, expect_deliv in (("ses_main", True), ("ses_node1", False)):
            snap = _extract_block(
                store.context_shadow("opencode", sid, max_chars=12000, profile="opencode-auto")[policy]["text"],
                "budget_snapshot",
            )
            assert snap is not None
            assert snap["phase"] == "wind_down"
            assert set(snap["wind_down_reasons"]) == {"wall_clock", "tokens_observed"}
            assert snap["remaining_pct"] <= 12.0
            if expect_deliv:
                assert snap["deliverable_ref"] == deliv_ref
            else:
                assert "deliverable_ref" not in snap

        assert "budget_snapshot" not in store.context_shadow("opencode", "ses_blind", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "budget_snapshot" not in store.context_shadow("opencode", "ses_res_spec", max_chars=12000, profile="opencode-auto")[policy]["text"]

    # Crucial guardrail: wind_down is advisory ONLY and NEVER hard-blocks targeted follow-up dispatch!
    followup = _call(
        service,
        "ses_main",
        "propose",
        "prop-2",
        question="Targeted gap verification",
        why_now="Verify critical boundary case before concluding",
        plan="Run single check",
        predecessors=[
            {
                "node_id": node["node_id"],
                "relation_type": "depends_on",
                "rationale": "Verify boundary case",
                "input_refs": [deliv_ref],
            }
        ],
        inputs=[deliv_ref],
    )
    dispatched = _call(service, "ses_main", "workflow", "disp-2", action="task", fields={"node_id": followup["node_id"]})
    assert dispatched["task_id"]
    assert dispatched["state"] == "queued"


def test_node_core_sees_its_own_session_turns_wind_down_independently_of_main(tmp_path: Path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-m", root=str(root), cwd=str(root), goal="Turn scope isolation")
    _call(service, "ses_main", "runtime_budget_set", "bud-t", limits={"max_session_turns": 10}, reason="10 turns per owner")
    _call(service, "ses_main", "workflow", "run-m", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-m", node_id=None, role="planner", mode="auto")

    node = _call(
        service,
        "ses_main",
        "propose",
        "p-1",
        question="Check turn budget",
        why_now="Test turn wind_down",
        plan="Run turns",
        root_reason="Root",
    )
    task = _call(service, "ses_main", "workflow", "t-1", action="task", fields={"node_id": node["node_id"]})
    _call(
        service,
        "ses_main",
        "workflow",
        "ts-1",
        action="task_session",
        fields={"task_id": task["task_id"], "session_id": "ses_n1"},
    )
    _call(
        service,
        "ses_n1",
        "open",
        "open-n1",
        root=str(root),
        cwd=str(root),
        session_role="node_core",
        node_id=node["node_id"],
    )
    _call(service, "ses_n1", "focus", "focus-n1", node_id=node["node_id"], role="core", mode="auto")

    store = NativeStore(root)
    with store._connection() as db:
        gen = db.execute("SELECT generation FROM workflow_project WHERE id=1").fetchone()[0]
        now = datetime.now(timezone.utc).isoformat()
        for idx in range(8):
            db.execute(
                "INSERT INTO runtime_budget_reservations VALUES(?,?,?,?,?,?,?,?)",
                (f"res-n1-{idx}", gen, "turn", "ses_n1", f"node:{node['node_id']}", f"i-{idx}", "submitted", now),
            )

    main_status = _call(service, "ses_main", "runtime_budget_status", "st-m")
    node_status = _call(service, "ses_n1", "runtime_budget_status", "st-n1")
    assert main_status["phase"] == "normal"
    assert node_status["phase"] == "wind_down"
    assert node_status["wind_down_reasons"] == ["session_turns"]
    assert node_status["remaining_pct"] == 20.0

    node_snap = _extract_block(
        store.context_shadow("opencode", "ses_n1", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"],
        "budget_snapshot",
    )
    assert node_snap is not None
    assert node_snap["phase"] == "wind_down"
    assert node_snap["wind_down_reasons"] == ["session_turns"]
    assert node_snap["remaining_pct"] == 20.0

    # status RPC exposes session_runtime_budget for node_core (consistent with budget_snapshot)
    # without altering main's runtime_budget contract.
    main_ctrl = _call(service, "ses_main", "status", "ctrl-m")
    assert "session_runtime_budget" not in main_ctrl
    assert main_ctrl["runtime_budget"]["phase"] == "normal"

    node_ctrl = _call(service, "ses_n1", "status", "ctrl-n1")
    assert node_ctrl["runtime_budget"]["phase"] == "normal"
    assert node_ctrl["session_runtime_budget"]["phase"] == "wind_down"
    assert node_ctrl["session_runtime_budget"]["remaining_pct"] == 20.0
    assert node_ctrl["session_runtime_budget"]["wind_down_reasons"] == ["session_turns"]


def test_unlimited_project_omits_budget_snapshot_and_preserves_deliverable_ref(tmp_path: Path):
    root = tmp_path / "proj"
    root.mkdir()
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-u", root=str(root), cwd=str(root), goal="Unlimited budget context check")
    _call(service, "ses_main", "workflow", "run-u", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-u", node_id=None, role="planner", mode="auto")

    node = _call(
        service,
        "ses_main",
        "propose",
        "prop-u1",
        question="Analyze system behavior",
        why_now="Initial pass",
        plan="Run experiment and publish",
        root_reason="Root",
    )
    task = _call(service, "ses_main", "workflow", "task-u1", action="task", fields={"node_id": node["node_id"]})
    _call(
        service,
        "ses_main",
        "workflow",
        "ts-u1",
        action="task_session",
        fields={"task_id": task["task_id"], "session_id": "ses_node1"},
    )
    _call(
        service,
        "ses_node1",
        "open",
        "open-un1",
        root=str(root),
        cwd=str(root),
        session_role="node_core",
        node_id=node["node_id"],
    )
    _call(service, "ses_node1", "focus", "focus-un1", node_id=node["node_id"], role="core", mode="auto")

    # Record heavy token usage on an unlimited project.
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "uu-s",
        fields={"phase": "started", "source_key": "step:ses_main:m1", "model": {"id": "m", "providerID": "p"}},
    )
    _call(
        service,
        "ses_main",
        "runtime_native_event",
        "uu-e",
        fields={
            "phase": "completed",
            "source_key": "step:ses_main:m1",
            "tokens": {"input": 200_000, "output": 500_000, "reasoning": 120_000, "cache": {"read": 1_000_000, "write": 0}},
            "cost": 3.5,
        },
    )

    # RPC still records full usage telemetry even though prompt context omits budget_snapshot.
    st_unlim = _call(service, "ses_main", "runtime_budget_status", "st-unlim")
    assert st_unlim["phase"] == "normal"
    assert st_unlim["usage_breakdown"]["output_gen"] == 620_000
    assert st_unlim["usage_breakdown"]["input_uncached"] == 200_000
    assert st_unlim["usage_breakdown"]["cache_read"] == 1_000_000

    store = NativeStore(root)
    before_v2 = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"]
    stable_prefix_before = before_v2.split("## project_runtime\n", 1)[0]

    # Publish a deliverable and spawn a blind specialist.
    (root / "final.md").write_text("# Deliverable\n", encoding="utf-8")
    pub = _call(
        service,
        "ses_node1",
        "publish",
        "pub-u1",
        status="complete",
        summary="Draft ready",
        gaps=[],
        items=[{"item_id": "final", "kind": "report", "source_path": "final.md"}],
        is_deliverable=True,
    )
    deliv_ref = f"pub/{pub['publication_id']}#final"
    blind = _call(
        service,
        "ses_node1",
        "specialist_create",
        "spec-ublind",
        fields={
            "purpose": "review",
            "label": "Blind check",
            "prompt": "Audit draft",
            "context_mode": "blind",
            "inputs": [deliv_ref],
        },
    )
    _call(
        service,
        "ses_node1",
        "specialist_bind_child",
        "bind-ublind",
        task_id=blind["task_id"],
        child_session_id="ses_blind",
        root=str(root),
        cwd=str(root),
    )

    for policy in ("memory-v2", "memory-r1-v1"):
        main_txt = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "## budget_snapshot" not in main_txt
        main_rt = _extract_block(main_txt, "project_runtime")
        assert main_rt is not None and main_rt["deliverable_ref"] == deliv_ref

        node_txt = store.context_shadow("opencode", "ses_node1", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "## budget_snapshot" not in node_txt
        node_rt = _extract_block(node_txt, "project_runtime")
        assert node_rt is not None and "deliverable_ref" not in node_rt

        blind_txt = store.context_shadow("opencode", "ses_blind", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "## budget_snapshot" not in blind_txt
        assert "deliverable_ref" not in blind_txt

    # Designating deliverable_ref in project_runtime keeps the stable prefix before project_runtime untouched.
    after_v2 = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"]
    assert after_v2.split("## project_runtime\n", 1)[0] == stable_prefix_before

    # Non-phase limits alone (e.g., max_total_nodes) still omit budget_snapshot.
    _call(service, "ses_main", "runtime_budget_set", "bud-nodes", limits={"max_total_nodes": 20}, reason="Node cap only")
    for policy in ("memory-v2", "memory-r1-v1"):
        main_txt = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "## budget_snapshot" not in main_txt
        assert _extract_block(main_txt, "project_runtime")["deliverable_ref"] == deliv_ref

    # Enabling an explicit execution cap surfaces budget_snapshot (with limits + remaining_pct + deliverable_ref).
    _call(service, "ses_main", "runtime_budget_set", "bud-tok-on", limits={"max_tokens": 5_000_000}, reason="Enable token cap")
    for policy in ("memory-v2", "memory-r1-v1"):
        main_txt = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")[policy]["text"]
        snap = _extract_block(main_txt, "budget_snapshot")
        assert snap is not None
        assert snap["limits"] == {"max_tokens": 5_000_000}
        assert snap["remaining_pct"] > 20.0
        assert snap["deliverable_ref"] == deliv_ref
        assert "deliverable_ref" not in _extract_block(main_txt, "project_runtime")

    # Disabling the execution cap (setting it to null/off) removes budget_snapshot again and restores project_runtime.deliverable_ref.
    _call(service, "ses_main", "runtime_budget_set", "bud-tok-off", limits={"max_tokens": None}, reason="Disable token cap")
    for policy in ("memory-v2", "memory-r1-v1"):
        main_txt = store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "## budget_snapshot" not in main_txt
        assert _extract_block(main_txt, "project_runtime")["deliverable_ref"] == deliv_ref


def test_role_instructions_aligned_with_stage2_and_preserve_existing_contracts():
    node_text = OPENCODE_AUTO_ROLES["node_core"]
    # Existing hard test contract in test_exploration_finish_merge.py MUST stay verbatim.
    assert "copy the last complete publication summary verbatim into research_finish.summary" in node_text
    assert "Publish new evidence" in node_text
    # Stale hidden tool name removed; unified research_delegate + wind_down + node_specialists guidance added.
    assert "research_delegate_batch" not in node_text
    assert "research_delegate" in node_text
    assert "node_specialists" in node_text
    assert "wind_down" in node_text
    assert "auditing an analysis or verifying nontrivial work" in node_text
    assert "Only if budget_snapshot.phase is wind_down" in node_text

    # Main role text (both contracts) stays compact, domain-neutral, and mentions Stage 2/3 primitives.
    for contract in ("legacy-v1", "evidence-v1"):
        main_text = _main_role_text({"conclusion_contract": contract})
        assert "Before opening new branches" not in main_text
        assert "Only when budget_snapshot.phase is wind_down" in main_text
        assert "no file write/edit tools" in main_text
        assert "creating or editing deliverable files belong to node executors" in main_text
        assert "frozen file item" in main_text
        assert "is_deliverable" in main_text
        assert "export_to" in main_text
        assert "wind_down" in main_text
        assert "review_challenges" in main_text
        assert "theorybench" not in main_text.lower()
        assert "theorem" not in main_text.lower()
        assert len(main_text) < 2000

    assert len(OPENCODE_AUTO_MAIN_COORDINATION) < 1100
    assert len(OPENCODE_AUTO_MAIN_CONCLUSIONS["legacy-v1"]) < 600
    assert len(OPENCODE_AUTO_MAIN_CONCLUSIONS["evidence-v1"]) < 600
    assert len(node_text) < 1400
