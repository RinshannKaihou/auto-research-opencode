"""Stage 3 PR-3.2: legacy-v1 challenge closure, node_specialists memory, and cross-domain general science regression."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

from auto_research.native_store import NativeStore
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


def _call_error(service: NativeService, session: str, method: str, op: str, **payload):
    try:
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
    except Exception as exc:
        return {"message": str(exc), "type": type(exc).__name__}
    assert not out["ok"], f"Expected {method} to fail, got: {out}"
    return out["error"]


def _extract_block(text: str, heading: str):
    marker = f"## {heading}\n"
    if marker not in text:
        return None
    line = text.split(marker, 1)[1].splitlines()[0]
    return json.loads(line)


def _setup_project(tmp_path: Path, goal: str, *, limits: dict | None = None):
    root = tmp_path / "proj"
    root.mkdir(parents=True, exist_ok=True)
    service = NativeService(tmp_path / "registry.sqlite3")
    _call(service, "ses_main", "open", "open-main", root=str(root), cwd=str(root), goal=goal)
    if limits:
        _call(service, "ses_main", "runtime_budget_set", "bud-init", limits=limits, reason="Test cap")
    _call(service, "ses_main", "workflow", "run-init", action="run", fields={"state": "running"})
    _call(service, "ses_main", "focus", "focus-main", node_id=None, role="planner", mode="auto")
    return root, service


def _spawn_node(service: NativeService, root: Path, op_prefix: str, session: str, *, question: str, plan: str, predecessors=None, inputs=None):
    kwargs = {"question": question, "why_now": f"Why {op_prefix}", "plan": plan}
    if predecessors:
        kwargs["predecessors"] = predecessors
        kwargs["inputs"] = inputs or []
    else:
        kwargs["root_reason"] = f"Root {op_prefix}"
    node = _call(service, "ses_main", "propose", f"{op_prefix}-prop", **kwargs)
    task = _call(service, "ses_main", "workflow", f"{op_prefix}-task", action="task", fields={"node_id": node["node_id"]})
    _call(
        service,
        "ses_main",
        "workflow",
        f"{op_prefix}-ts",
        action="task_session",
        fields={"task_id": task["task_id"], "session_id": session},
    )
    _call(
        service,
        session,
        "open",
        f"{op_prefix}-open",
        root=str(root),
        cwd=str(root),
        session_role="node_core",
        node_id=node["node_id"],
    )
    _call(service, session, "focus", f"{op_prefix}-focus", node_id=node["node_id"], role="core", mode="auto")
    return node, task


def _finish_node(service: NativeService, session: str, task_id: str, op_prefix: str, *, state="finished", summary="Done"):
    _call(service, session, "finish", f"{op_prefix}-fin", state=state, details={"reason": summary})
    _call(
        service,
        "ses_main",
        "workflow",
        f"{op_prefix}-tw",
        action="task_state",
        fields={"task_id": task_id, "state": "finished" if state == "finished" else "failed", "summary": summary},
    )


def _complete_specialist(
    service: NativeService,
    root: Path,
    parent_session: str,
    child_session: str,
    op_prefix: str,
    *,
    label: str,
    context_mode: str,
    inputs: list[str],
    report_text: str,
    state: str = "completed",
):
    spec = _call(
        service,
        parent_session,
        "specialist_create",
        f"{op_prefix}-create",
        fields={
            "purpose": "review" if context_mode == "blind" else "domain",
            "label": label,
            "prompt": f"Audit {label}",
            "context_mode": context_mode,
            "inputs": inputs,
        },
    )
    _call(
        service,
        parent_session,
        "specialist_bind_child",
        f"{op_prefix}-bind",
        task_id=spec["task_id"],
        child_session_id=child_session,
        root=str(root),
        cwd=str(root),
    )
    spec_dir = root / ".research" / "specialist-results"
    spec_dir.mkdir(parents=True, exist_ok=True)
    report_file = spec_dir / f"{spec['task_id']}.json"
    report_file.write_text(
        json.dumps(
            {
                "stop_reason": "succeeded" if state == "completed" else state,
                "incomplete": state != "completed",
                "output": [{"type": "text", "text": report_text}],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    artifact = _call(service, parent_session, "specialist_result_import", f"{op_prefix}-imp", task_id=spec["task_id"])
    report_file.unlink()
    result = _call(
        service,
        parent_session,
        "specialist_finish",
        f"{op_prefix}-comp",
        fields={
            "task_id": spec["task_id"],
            "state": state,
            "exit_verified": (state == "completed"),
            "error": None if state == "completed" else f"{state} error",
            "result": {
                "stop_reason": "succeeded" if state == "completed" else state,
                "session_id": child_session,
                "preview": report_text[:120],
                "artifact": artifact,
            },
        },
    )
    return spec, result


# ---------------------------------------------------------------------------
# Suite 1: hard_05 challenge closure in default legacy-v1 conclude
# ---------------------------------------------------------------------------


def test_legacy_v1_conclude_blocks_answered_reviewed_over_direct_challenge_and_allows_honest_paths(tmp_path: Path):
    # Path A: honest downgrade to review.status="partial" after hard_05-style counterexample + short support.
    root_a, svc_a = _setup_project(tmp_path / "a", "Verify boundary convergence")
    node, task = _spawn_node(svc_a, root_a, "n1", "ses_n1", question="Derive main claim", plan="Write and publish")
    (root_a / "manuscript.md").write_text("# Manuscript\nMain result body.\n", encoding="utf-8")
    pub = _call(
        svc_a,
        "ses_n1",
        "publish",
        "pub-main",
        status="complete",
        summary="Manuscript published",
        gaps=[],
        items=[{"item_id": "report", "kind": "report", "source_path": "manuscript.md"}],
    )
    target_ref = f"pub/{pub['publication_id']}#report"

    # Long blind specialist raises a concrete challenge on target_ref.
    spec, spec_done = _complete_specialist(
        svc_a,
        root_a,
        "ses_n1",
        "ses_blind1",
        "sp1",
        label="Boundary audit",
        context_mode="blind",
        inputs=[target_ref],
        report_text="Counterexample at n=3 violates monotonicity assumption in Step 2.",
    )
    spec_ref = f"spec/{spec['task_id']}"
    _finish_node(svc_a, "ses_n1", task["task_id"], "n1", summary="Manuscript published")

    # Main adopts target_ref, links the blind specialist as 'challenges', AND also links a shorter 'supports' review.
    _call(svc_a, "ses_main", "review_scope_set", "sc-1", refs=[target_ref], reason="Audit before concluding")
    ob = next(
        o
        for o in _call(svc_a, "ses_main", "query", "q-ob", collection="review_obligations")["items"]
        if o["target_ref"] == target_ref
    )
    _call(
        svc_a,
        "ses_main",
        "relate",
        "rel-ch",
        contract_version="r2-v1",
        source_ref=spec_ref,
        target_ref=target_ref,
        label="reviews",
        note="Counterexample at n=3 invalidates Step 2",
        obligation_id=ob["obligation_id"],
        result="challenges",
        complete=True,
    )
    (root_a / "short_ok.md").write_text("Looks plausible overall.\n", encoding="utf-8")
    pub_ok = _call(
        svc_a,
        "ses_main",
        "publish",
        "pub-ok",
        status="complete",
        summary="Short second glance",
        gaps=[],
        items=[{"item_id": "ok", "kind": "report", "source_path": "short_ok.md"}],
    )
    ok_ref = f"pub/{pub_ok['publication_id']}#ok"
    _call(
        svc_a,
        "ses_main",
        "relate",
        "rel-sup",
        contract_version="r2-v1",
        source_ref=ok_ref,
        target_ref=target_ref,
        label="reviews",
        note="Superficial pass",
        obligation_id=ob["obligation_id"],
        result="supports",
        complete=True,
    )

    # Attempting answered + reviewed MUST fail despite the later 'supports' review, and export_to must NOT write.
    err = _call_error(
        svc_a,
        "ses_main",
        "conclude",
        "conc-bad",
        fields={
            "summary": "Claimed fully verified",
            "final_ref": target_ref,
            "outcome": "answered",
            "gaps": [],
            "review": {"status": "reviewed", "refs": [ok_ref], "limitations": []},
            "export_to": "answer.md",
        },
    )
    assert "unresolved review challenges" in err["message"].lower()
    assert "research_dispose" in err["message"]
    assert not (root_a / "answer.md").exists()

    # Honest downgrade: review.status="partial" with explicit limitations SUCCEEDS and surfaces unresolved_challenges.
    concluded = _call(
        svc_a,
        "ses_main",
        "conclude",
        "conc-partial-rev",
        fields={
            "summary": "Delivered with open boundary caveat",
            "final_ref": target_ref,
            "outcome": "answered",
            "gaps": [],
            "review": {
                "status": "partial",
                "refs": [spec_ref, ok_ref],
                "limitations": ["Open counterexample at n=3 from blind audit"],
            },
            "export_to": "answer.md",
        },
    )
    assert (root_a / "answer.md").read_text(encoding="utf-8") == "# Manuscript\nMain result body.\n"
    assert len(concluded["unresolved_challenges"]) == 1
    ch_entry = concluded["unresolved_challenges"][0]
    assert ch_entry["target_ref"] == target_ref
    assert ch_entry["specialist_task_id"] == spec["task_id"]
    assert "Counterexample at n=3" in ch_entry["reason"]

    # Durable project.concluded event carries the exact unresolved_challenges metadata with zero schema change.
    store_a = NativeStore(root_a)
    with store_a._read() as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 16
        ev = db.execute("SELECT data FROM events WHERE kind='project.concluded' ORDER BY event_id DESC LIMIT 1").fetchone()
        ev_data = json.loads(ev["data"])
        assert ev_data["unresolved_challenges"] == concluded["unresolved_challenges"]

    # Path B: challenge targeting a pinned knowledge claim bound into final_ref + explicit research_dispose recovery.
    root_b, svc_b = _setup_project(tmp_path / "b", "Verify pinned claim disposition")
    node_b, task_b = _spawn_node(svc_b, root_b, "nb", "ses_nb", question="Prove lemma", plan="Publish claim")
    (root_b / "draft.md").write_text("# Draft\nLemma 1 holds.\n", encoding="utf-8")
    pub_ev = _call(
        svc_b,
        "ses_nb",
        "publish",
        "pub-ev",
        status="complete",
        summary="Raw derivation",
        gaps=[],
        items=[{"item_id": "draft", "kind": "report", "source_path": "draft.md"}],
    )
    claim = _call(
        svc_b,
        "ses_nb",
        "memory_write",
        "rec-k1",
        action="record",
        fields={
            "kind": "claim",
            "statement": "Lemma 1 holds for all k >= 1",
            "evidence_refs": [f"pub/{pub_ev['publication_id']}#draft"],
            "node_id": node_b["node_id"],
        },
    )
    pub_final = _call(
        svc_b,
        "ses_nb",
        "publish",
        "pub-fin",
        status="complete",
        summary="Final report binding K-001@1",
        gaps=[],
        knowledge_refs=[claim["ref"]],
        items=[{"item_id": "final", "kind": "report", "source_path": "draft.md"}],
    )
    final_b = f"pub/{pub_final['publication_id']}#final"
    _finish_node(svc_b, "ses_nb", task_b["task_id"], "nb", summary="Final report binding K-001@1")

    (root_b / "audit.md").write_text("Edge case k=1 needs verification.\n", encoding="utf-8")
    pub_aud = _call(
        svc_b,
        "ses_main",
        "publish",
        "pub-aud",
        status="complete",
        summary="Audit note",
        gaps=[],
        items=[{"item_id": "aud", "kind": "report", "source_path": "audit.md"}],
    )
    aud_ref = f"pub/{pub_aud['publication_id']}#aud"
    _call(svc_b, "ses_main", "review_scope_set", "sc-b", refs=[claim["ref"]], reason="Check pinned claim")
    ob_b = next(
        o
        for o in _call(svc_b, "ses_main", "query", "qb-ob", collection="review_obligations")["items"]
        if o["target_ref"] == claim["ref"]
    )
    rel_b = _call(
        svc_b,
        "ses_main",
        "relate",
        "rel-b",
        contract_version="r2-v1",
        source_ref=aud_ref,
        target_ref=claim["ref"],
        label="reviews",
        note="k=1 edge case unverified",
        obligation_id=ob_b["obligation_id"],
        result="challenges",
        complete=True,
    )

    # Blocked because final_b pins claim["ref"] in publication_knowledge.
    err_b = _call_error(
        svc_b,
        "ses_main",
        "conclude",
        "conc-b-bad",
        fields={
            "summary": "Claim verified",
            "final_ref": final_b,
            "outcome": "answered",
            "gaps": [],
            "review": {"status": "reviewed", "refs": [aud_ref], "limitations": []},
        },
    )
    assert claim["ref"] in err_b["message"]

    # Explicit disposition via research_dispose clears the challenge so answered+reviewed succeeds cleanly!
    (root_b / "fix.md").write_text("Direct check for k=1 confirms Lemma 1.\n", encoding="utf-8")
    pub_fix = _call(
        svc_b,
        "ses_main",
        "publish",
        "pub-fix",
        status="complete",
        summary="k=1 check",
        gaps=[],
        items=[{"item_id": "fix", "kind": "report", "source_path": "fix.md"}],
    )
    fix_ref = f"pub/{pub_fix['publication_id']}#fix"
    from auto_research.review_lifecycle import unresolved_challenges
    store_b = NativeStore(root_b)
    with store_b._read() as db:
        ch_rows = unresolved_challenges(db)
        assert len(ch_rows) == 1
        ch_event_id = ch_rows[0]["event_id"]
    _call(
        svc_b,
        "ses_main",
        "memory_write",
        "disp-b",
        contract_version="r2-v1",
        action="dispose",
        fields={
            "review_event": ch_event_id,
            "affected_version": claim["ref"],
            "disposition_kind": "retained_with_evidence",
            "reason": "Direct computation confirmed k=1 case",
            "evidence_refs": [fix_ref],
        },
    )
    ok_b = _call(
        svc_b,
        "ses_main",
        "conclude",
        "conc-b-ok",
        fields={
            "summary": "Claim verified after k=1 revalidation",
            "final_ref": final_b,
            "outcome": "answered",
            "gaps": [],
            "review": {"status": "reviewed", "refs": [aud_ref, fix_ref], "limitations": []},
        },
    )
    assert "unresolved_challenges" not in ok_b

    # Path C: unrelated challenge on an older superseded publication does NOT block answered+reviewed
    # on a clean new final_ref, while still surfacing in unresolved_challenges for auditability.
    root_c, svc_c = _setup_project(tmp_path / "c", "Supersede challenged draft with clean publication")
    (root_c / "v1.md").write_text("Draft v1\n", encoding="utf-8")
    (root_c / "v2.md").write_text("Clean v2\n", encoding="utf-8")
    (root_c / "rev1.md").write_text("v1 has bug\n", encoding="utf-8")
    (root_c / "rev2.md").write_text("v2 is verified\n", encoding="utf-8")
    p_v1 = _call(svc_c, "ses_main", "publish", "p-v1", status="complete", summary="v1", gaps=[], items=[{"item_id": "v1", "kind": "report", "source_path": "v1.md"}])
    p_v2 = _call(svc_c, "ses_main", "publish", "p-v2", status="complete", summary="v2", gaps=[], items=[{"item_id": "v2", "kind": "report", "source_path": "v2.md"}])
    p_r1 = _call(svc_c, "ses_main", "publish", "p-r1", status="complete", summary="r1", gaps=[], items=[{"item_id": "r1", "kind": "report", "source_path": "rev1.md"}])
    p_r2 = _call(svc_c, "ses_main", "publish", "p-r2", status="complete", summary="r2", gaps=[], items=[{"item_id": "r2", "kind": "report", "source_path": "rev2.md"}])
    v1_ref = f"pub/{p_v1['publication_id']}#v1"
    v2_ref = f"pub/{p_v2['publication_id']}#v2"
    r1_ref = f"pub/{p_r1['publication_id']}#r1"
    r2_ref = f"pub/{p_r2['publication_id']}#r2"
    _call(svc_c, "ses_main", "review_scope_set", "sc-c", refs=[v1_ref], reason="Audit v1")
    ob_c = next(o for o in _call(svc_c, "ses_main", "query", "qc-ob", collection="review_obligations")["items"] if o["target_ref"] == v1_ref)
    _call(
        svc_c, "ses_main", "relate", "rel-c", contract_version="r2-v1",
        source_ref=r1_ref, target_ref=v1_ref, label="reviews",
        note="Old v1 draft flawed", obligation_id=ob_c["obligation_id"], result="challenges", complete=True,
    )
    ok_c = _call(
        svc_c, "ses_main", "conclude", "conc-c-ok",
        fields={
            "summary": "Delivered clean v2 after superseding v1",
            "final_ref": v2_ref,
            "outcome": "answered",
            "gaps": [],
            "review": {"status": "reviewed", "refs": [r2_ref], "limitations": []},
        },
    )
    assert ok_c["outcome"] == "answered"
    assert len(ok_c["unresolved_challenges"]) == 1
    assert ok_c["unresolved_challenges"][0]["target_ref"] == v1_ref


# ---------------------------------------------------------------------------
# Suite 2: node_specialists post-compaction memory + prefix stability + isolation
# ---------------------------------------------------------------------------


def test_node_specialists_volatile_block_prevents_duplicate_delegation_with_strict_isolation(tmp_path: Path):
    root, svc = _setup_project(tmp_path, "Prevent post-compaction duplicate specialist calls")
    n1, _ = _spawn_node(svc, root, "n1", "ses_n1", question="Node 1 analysis", plan="Analyze and audit")
    n2, _ = _spawn_node(svc, root, "n2", "ses_n2", question="Node 2 analysis", plan="Separate branch")

    (root / "a.md").write_text("Artifact A\n", encoding="utf-8")
    pub = _call(
        svc,
        "ses_n1",
        "publish",
        "pub-a",
        status="complete",
        summary="Artifact A",
        gaps=[],
        items=[{"item_id": "a", "kind": "report", "source_path": "a.md"}],
    )
    ref_a = f"pub/{pub['publication_id']}#a"
    store = NativeStore(root)

    # Before any specialist ends: node_specialists is omitted (zero overhead) and capture stable prefix.
    before_v2 = store.context_shadow("opencode", "ses_n1", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"]
    assert "## node_specialists" not in before_v2
    stable_prefix_before = before_v2.split("## project_runtime\n", 1)[0]

    # Run 2 ended specialists (1 completed blind, 1 incomplete research) + 1 still-running specialist on n1.
    sp_ok, _ = _complete_specialist(
        svc, root, "ses_n1", "ses_sp_ok", "sp-ok",
        label="Numerical audit", context_mode="blind", inputs=[ref_a], report_text="Verified.", state="completed",
    )
    sp_inc, _ = _complete_specialist(
        svc, root, "ses_n1", "ses_sp_inc", "sp-inc",
        label="Literature check", context_mode="research", inputs=[ref_a], report_text="Partial notes.", state="incomplete",
    )
    _call(
        svc,
        "ses_n1",
        "specialist_create",
        "sp-running",
        fields={
            "purpose": "review",
            "label": "Still running",
            "prompt": "Wait",
            "context_mode": "blind",
            "inputs": [ref_a],
        },
    )

    # Check BOTH memory-v2 and memory-r1-v1 on ses_n1: sees ONLY ended specialists, capped <= 800 chars.
    for policy in ("memory-v2", "memory-r1-v1"):
        txt_n1 = store.context_shadow("opencode", "ses_n1", max_chars=12000, profile="opencode-auto")[policy]["text"]
        entries = _extract_block(txt_n1, "node_specialists")
        assert entries is not None
        assert len(entries) == 2
        refs = {item["ref"] for item in entries}
        assert refs == {f"spec/{sp_ok['task_id']}", f"spec/{sp_inc['task_id']}"}
        by_ref = {item["ref"]: item for item in entries}
        assert by_ref[f"spec/{sp_ok['task_id']}"] == {
            "ref": f"spec/{sp_ok['task_id']}",
            "label": "Numerical audit",
            "mode": "blind",
            "state": "completed",
            "inputs": [ref_a],
        }
        assert by_ref[f"spec/{sp_inc['task_id']}"]["state"] == "incomplete"
        assert len(json.dumps(entries, ensure_ascii=False, sort_keys=True)) <= 800

        # Strict isolation: main, other node n2 (no ended specialists), and both specialists NEVER see n1's node_specialists.
        assert "## node_specialists" not in store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "## node_specialists" not in store.context_shadow("opencode", "ses_n2", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "node_specialists" not in store.context_shadow("opencode", "ses_sp_ok", max_chars=12000, profile="opencode-auto")[policy]["text"]
        assert "## node_specialists" not in store.context_shadow("opencode", "ses_sp_inc", max_chars=12000, profile="opencode-auto")[policy]["text"]

    # Zero static prefix mutation on ses_n1!
    after_v2 = store.context_shadow("opencode", "ses_n1", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"]
    assert after_v2.split("## project_runtime\n", 1)[0] == stable_prefix_before


# ---------------------------------------------------------------------------
# Suite 3 (Cross-domain 1): Definite negative result with falsification lineage
# ---------------------------------------------------------------------------


def test_cross_domain_definite_negative_result_preserves_falsification_lineage_and_exports(tmp_path: Path):
    root, svc = _setup_project(tmp_path, "Determine whether Catalyst X increases batch reaction yield by >= 15%")

    # Node 1 forms initial positive hypothesis + downstream scale-up claim.
    n1, t1 = _spawn_node(svc, root, "n1", "ses_n1", question="Pilot trial of Catalyst X", plan="Run pilot batch")
    (root / "pilot.md").write_text("Pilot unblinded batch showed +17% apparent yield.\n", encoding="utf-8")
    p1 = _call(
        svc, "ses_n1", "publish", "p1", status="complete", summary="Pilot trial", gaps=[],
        items=[{"item_id": "pilot", "kind": "report", "source_path": "pilot.md"}],
    )
    k1 = _call(
        svc, "ses_n1", "memory_write", "k1", action="record",
        fields={
            "kind": "claim",
            "statement": "Catalyst X increases reaction yield by >= 15%",
            "evidence_refs": [f"pub/{p1['publication_id']}#pilot"],
            "node_id": n1["node_id"],
        },
    )
    k2 = _call(
        svc, "ses_n1", "memory_write", "k2", action="record",
        fields={
            "kind": "decision",
            "statement": "Recommend Catalyst X for scale-up reactor design",
            "evidence_refs": [k1["ref"], f"pub/{p1['publication_id']}#pilot"],
            "relations": [{"type": "grounded_in", "target": k1["ref"]}],
            "node_id": n1["node_id"],
        },
    )
    _finish_node(svc, "ses_n1", t1["task_id"], "n1", summary="Pilot trial")

    # Node 2 runs randomized temperature-controlled replication: falsifies K-001@1!
    n2, t2 = _spawn_node(
        svc, root, "n2", "ses_n2",
        question="Controlled blinded replication of Catalyst X",
        plan="Hold jacket temperature constant and compare against blank control",
        predecessors=[{
            "node_id": n1["node_id"],
            "relation_type": "revises",
            "rationale": "Control for exothermic drift seen in pilot",
            "input_refs": [f"pub/{p1['publication_id']}#pilot"],
        }],
        inputs=[f"pub/{p1['publication_id']}#pilot"],
    )
    neg_body = "# Negative Result Report\nUnder blinded temperature control, Catalyst X yield delta is +0.4% (95% CI [-1.1%, +1.9%]); hypothesis falsified.\n"
    (root / "negative_report.md").write_text(neg_body, encoding="utf-8")
    p2 = _call(
        svc, "ses_n2", "publish", "p2", status="complete", summary="Controlled replication falsifies +15% gain", gaps=[],
        items=[{"item_id": "report", "kind": "report", "source_path": "negative_report.md"}],
        is_deliverable=True,
    )
    p2_ref = f"pub/{p2['publication_id']}#report"

    # Revising K-001@1 with falsifying evidence triggers downstream impact on K-002@1 (scale-up decision).
    rev = _call(
        svc, "ses_n2", "memory_write", "rev-k1", contract_version="r2-v1", action="revise",
        fields={
            "ref": k1["ref"],
            "statement": "Catalyst X does NOT increase yield (+0.4% vs control; pilot gain was temperature artifact)",
            "reason": "Blinded controlled trial falsified pilot claim",
            "evidence_refs": [p2_ref],
            "affected_scope_mode": "unknown",
            "change_kind": "correct",
        },
    )
    assert rev["revision"] == 2
    assert rev["change"]["impact_count"] >= 1
    _finish_node(svc, "ses_n2", t2["task_id"], "n2", summary="Controlled replication falsifies +15% gain")

    # Coordinator honestly concludes with outcome="answered" (negative result is a complete scientific answer) + export_to.
    concluded = _call(
        svc, "ses_main", "conclude", "conc-neg",
        fields={
            "summary": "Hypothesis falsified: Catalyst X gives no significant yield gain under temperature control.",
            "final_ref": p2_ref,
            "outcome": "answered",
            "gaps": [],
            "review": {
                "status": "unreviewed",
                "refs": [],
                "limitations": ["Single lab replication; no external third-party synthesis check"],
            },
            "export_to": "final_report.md",
        },
    )
    assert concluded["outcome"] == "answered"
    assert (root / "final_report.md").read_text(encoding="utf-8") == neg_body


# ---------------------------------------------------------------------------
# Suite 4 (Cross-domain 2): Temporarily unhandable measurement artifact + wind_down
# ---------------------------------------------------------------------------


def test_cross_domain_unhandable_measurement_artifact_yields_honest_partial_under_winddown(tmp_path: Path):
    root, svc = _setup_project(
        tmp_path,
        "Characterize sensor drift across 30-day thermal chamber logs",
        limits={"max_wall_seconds": 2700},
    )
    n1, t1 = _spawn_node(svc, root, "n1", "ses_n1", question="Ingest and analyze chamber logs", plan="Parse raw HDF5 logs")
    (root / "partial_notes.md").write_text(
        "# Partial Measurement Note\nDays 1-10 calibrated cleanly (+0.02 C/day drift); Days 11-30 HDF5 archive is corrupted/locked on instrument NAS.\n",
        encoding="utf-8",
    )
    p1 = _call(
        svc, "ses_n1", "publish", "p1", status="partial",
        summary="Days 1-10 analyzed; Days 11-30 raw file unreadable",
        gaps=["Days 11-30 instrument HDF5 archive unavailable from lab NAS"],
        items=[{"item_id": "notes", "kind": "report", "source_path": "partial_notes.md"}],
    )
    p1_ref = f"pub/{p1['publication_id']}#notes"
    # Node honestly reports stopped (blocked on external artifact, NOT a falsified hypothesis).
    _finish_node(
        svc, "ses_n1", t1["task_id"], "n1", state="stopped",
        summary="Blocked: Days 11-30 HDF5 log unavailable on instrument NAS",
    )

    # Shift wall clock into wind_down reserve (300s remaining out of 2700s).
    store = NativeStore(root)
    with store._connection() as db:
        near = (datetime.now(timezone.utc) + timedelta(seconds=300)).isoformat()
        db.execute(
            "UPDATE runtime_budgets SET deadline_at=? WHERE generation=(SELECT generation FROM workflow_project WHERE id=1)",
            (near,),
        )
    main_snap = _extract_block(
        store.context_shadow("opencode", "ses_main", max_chars=12000, profile="opencode-auto")["memory-v2"]["text"],
        "budget_snapshot",
    )
    assert main_snap is not None and main_snap["phase"] == "wind_down"

    # Coordinator publishes complete handoff summary of partial evidence and concludes with honest outcome="partial".
    p_handoff = _call(
        svc, "ses_main", "publish", "p-handoff", status="complete",
        summary="Partial drift characterization (Days 1-10) with explicit missing-artifact gap",
        gaps=["Days 11-30 HDF5 archive unreadable on NAS"],
        items=[{"item_id": "handoff", "kind": "report", "source_path": "partial_notes.md"}],
        is_deliverable=True,
    )
    handoff_ref = f"pub/{p_handoff['publication_id']}#handoff"
    concluded = _call(
        svc, "ses_main", "conclude", "conc-partial",
        fields={
            "summary": "Days 1-10 drift measured; remaining 20 days blocked by unavailable instrument archive.",
            "final_ref": handoff_ref,
            "outcome": "partial",
            "gaps": ["Days 11-30 HDF5 archive locked/corrupted on NAS; re-export needed before full-month fit"],
            "review": {
                "status": "unreviewed",
                "refs": [],
                "limitations": ["Delivered under wind_down before missing raw logs could be recovered"],
            },
            "export_to": "partial_report.md",
        },
    )
    assert concluded["outcome"] == "partial"
    assert len(concluded["gaps"]) == 1
    assert (root / "partial_report.md").read_text(encoding="utf-8") == (root / "partial_notes.md").read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# Suite 5 (Cross-domain 3): Independent reimplementation on shared frozen data
# ---------------------------------------------------------------------------


def test_cross_domain_independent_reimplementation_preserves_conflicting_reviews_on_shared_frozen_data(tmp_path: Path):
    root, svc = _setup_project(tmp_path, "Validate survival estimator on frozen clinical benchmark dataset")

    # Node 1 publishes shared frozen dataset + primary implementation analysis.
    n1, t1 = _spawn_node(svc, root, "n1", "ses_n1", question="Primary estimator run", plan="Freeze data and run estimator")
    (root / "dataset.csv").write_text("patient_id,time,event\n1,12,1\n2,18,0\n3,24,1\n", encoding="utf-8")
    (root / "analysis.md").write_text("# Primary Estimator\nMedian survival = 19.2 months (bootstrap SE 1.4).\n", encoding="utf-8")
    p1 = _call(
        svc, "ses_n1", "publish", "p1", status="complete", summary="Frozen dataset and primary analysis", gaps=[],
        items=[
            {"item_id": "data", "kind": "data", "source_path": "dataset.csv"},
            {"item_id": "analysis", "kind": "report", "source_path": "analysis.md"},
        ],
    )
    data_ref = f"pub/{p1['publication_id']}#data"
    analysis_ref = f"pub/{p1['publication_id']}#analysis"

    # Independent blind specialist audits analysis_ref using frozen data_ref -> finds tie-handling divergence ('challenges').
    sp_blind, _ = _complete_specialist(
        svc, root, "ses_n1", "ses_blind_reimpl", "sp-reimpl",
        label="Blind reimplementation audit",
        context_mode="blind",
        inputs=[data_ref, analysis_ref],
        report_text="Independent Python reimplementation matches median on uncensored rows but diverges by 1.8m under tied censoring.",
    )
    blind_ref = f"spec/{sp_blind['task_id']}"
    _finish_node(svc, "ses_n1", t1["task_id"], "n1", summary="Frozen dataset and primary analysis")

    # Separate node_core independently reimplements on the SAME frozen dataset -> confirms uncensored main regime ('supports').
    n2, t2 = _spawn_node(
        svc, root, "n2", "ses_n2",
        question="Independent R/Julia reimplementation on frozen dataset",
        plan="Re-run survival fit from pub/P-001#data",
        predecessors=[{
            "node_id": n1["node_id"],
            "relation_type": "depends_on",
            "rationale": "Reimplement from shared frozen dataset",
            "input_refs": [data_ref],
        }],
        inputs=[data_ref],
    )
    (root / "reimpl.md").write_text("Independent implementation reproduces 19.2m median on primary uncensored split.\n", encoding="utf-8")
    p2 = _call(
        svc, "ses_n2", "publish", "p2", status="complete", summary="Independent reimplementation supports main split", gaps=[],
        items=[{"item_id": "reimpl", "kind": "report", "source_path": "reimpl.md"}],
    )
    reimpl_ref = f"pub/{p2['publication_id']}#reimpl"
    _finish_node(svc, "ses_n2", t2["task_id"], "n2", summary="Independent reimplementation supports main split")

    # Link BOTH conflicting reviews against analysis_ref.
    _call(svc, "ses_main", "review_scope_set", "sc-1", refs=[analysis_ref], reason="Cross-check independent reimplementations")
    ob = next(
        o
        for o in _call(svc, "ses_main", "query", "q-ob", collection="review_obligations")["items"]
        if o["target_ref"] == analysis_ref
    )
    _call(
        svc, "ses_main", "relate", "rel-ch", contract_version="r2-v1",
        source_ref=blind_ref, target_ref=analysis_ref, label="reviews",
        note="1.8m divergence under tied censoring",
        obligation_id=ob["obligation_id"], result="challenges", complete=True,
    )
    _call(
        svc, "ses_main", "relate", "rel-sup", contract_version="r2-v1",
        source_ref=reimpl_ref, target_ref=analysis_ref, label="reviews",
        note="Reproduces 19.2m on uncensored primary split",
        obligation_id=ob["obligation_id"], result="supports", complete=True,
    )

    # Claiming full answered+reviewed is rejected because the tied-censoring challenge is still unresolved.
    err = _call_error(
        svc, "ses_main", "conclude", "conc-bad",
        fields={
            "summary": "Estimator fully verified",
            "final_ref": analysis_ref,
            "outcome": "answered",
            "gaps": [],
            "review": {"status": "reviewed", "refs": [reimpl_ref], "limitations": []},
        },
    )
    assert "unresolved review challenges" in err["message"].lower()

    # Honest conclusion with review.status="partial" cites BOTH independent reviews and preserves the conflict!
    concluded = _call(
        svc, "ses_main", "conclude", "conc-honest",
        fields={
            "summary": "Main uncensored split reproduced (19.2m), but tied-censoring tie-break remains disputed.",
            "final_ref": analysis_ref,
            "outcome": "partial",
            "gaps": ["Resolve 1.8m tied-censoring divergence between primary and blind reimplementation"],
            "review": {
                "status": "partial",
                "refs": [blind_ref, reimpl_ref],
                "limitations": ["Conflicting tied-censoring edge case remains open"],
            },
            "export_to": "validated_analysis.md",
        },
    )
    assert concluded["outcome"] == "partial"
    assert len(concluded["unresolved_challenges"]) == 1
    assert concluded["unresolved_challenges"][0]["specialist_task_id"] == sp_blind["task_id"]
    assert (root / "validated_analysis.md").read_text(encoding="utf-8") == (root / "analysis.md").read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# Suite 6: PR #49 review regressions (republish identity, sibling isolation,
#          direct-first cap, unreadable/long specialist refs, 12k visibility)
# ---------------------------------------------------------------------------


def test_pr49_republished_identical_bytes_blocked_sibling_appendix_allowed_and_direct_prioritized(tmp_path: Path):
    # 1) Republishing identical file bytes under a new publication ID must NOT bypass an unresolved challenge.
    root_r, svc_r = _setup_project(tmp_path / "repub", "Block identical-bytes republish bypass")
    (root_r / "v1.md").write_text("Claim A holds for all positive n.\n", encoding="utf-8")
    (root_r / "v2.md").write_text("Claim A holds for all positive n.\n", encoding="utf-8")
    (root_r / "aud.md").write_text("Counterexample at n=1.\n", encoding="utf-8")
    (root_r / "ok.md").write_text("Formatting looks tidy.\n", encoding="utf-8")
    p1 = _call(svc_r, "ses_main", "publish", "p1", status="complete", summary="v1", gaps=[], items=[{"item_id": "report", "kind": "report", "source_path": "v1.md"}])
    p_aud = _call(svc_r, "ses_main", "publish", "pa", status="complete", summary="aud", gaps=[], items=[{"item_id": "report", "kind": "report", "source_path": "aud.md"}])
    p_ok = _call(svc_r, "ses_main", "publish", "po", status="complete", summary="ok", gaps=[], items=[{"item_id": "report", "kind": "report", "source_path": "ok.md"}])
    r1 = f"pub/{p1['publication_id']}#report"
    ra = f"pub/{p_aud['publication_id']}#report"
    ro = f"pub/{p_ok['publication_id']}#report"
    _call(svc_r, "ses_main", "review_scope_set", "sc1", refs=[r1], reason="Audit v1")
    ob1 = next(o for o in _call(svc_r, "ses_main", "query", "q1", collection="review_obligations")["items"] if o["target_ref"] == r1)
    _call(svc_r, "ses_main", "relate", "rel1", contract_version="r2-v2", source_ref=ra, target_ref=r1, label="reviews", note="Counterexample at n=1", obligation_id=ob1["obligation_id"], result="challenges", complete=True)
    p2 = _call(svc_r, "ses_main", "publish", "p2", status="complete", summary="republished identical bytes", gaps=[], items=[{"item_id": "report", "kind": "report", "source_path": "v2.md"}])
    r2 = f"pub/{p2['publication_id']}#report"
    err = _call_error(
        svc_r, "ses_main", "conclude", "conc-repub",
        fields={"final_ref": r2, "summary": "Republished result", "outcome": "answered", "gaps": [], "review": {"status": "reviewed", "refs": [ro], "limitations": []}},
    )
    assert "unresolved review challenges" in err["message"].lower()

    # 2) Sibling item (appendix) challenge + appendix-only claim challenge must NOT falsely block main item.
    root_s, svc_s = _setup_project(tmp_path / "sibling", "Distinguish main report from independent appendix")
    (root_s / "main.md").write_text("Main estimate = 0.42.\n", encoding="utf-8")
    (root_s / "app.md").write_text("Unrelated exploratory appendix.\n", encoding="utf-8")
    (root_s / "pass.md").write_text("Main verified.\n", encoding="utf-8")
    (root_s / "fail.md").write_text("Appendix flaw.\n", encoding="utf-8")
    p_base = _call(svc_s, "ses_main", "publish", "p-base", status="complete", summary="Base", gaps=[], items=[{"item_id": "app", "kind": "report", "source_path": "app.md"}])
    k_app = _call(svc_s, "ses_main", "memory_write", "k-app", action="record", fields={"kind": "claim", "statement": "Appendix-only side note", "evidence_refs": [f"pub/{p_base['publication_id']}#app"], "visibility": "project"})
    p_bundle = _call(
        svc_s, "ses_main", "publish", "p-bundle", status="complete", summary="Bundle", gaps=[],
        items=[
            {"item_id": "main", "kind": "report", "source_path": "main.md", "knowledge_refs": []},
            {"item_id": "appendix", "kind": "report", "source_path": "app.md", "knowledge_refs": [k_app["ref"]]},
        ],
    )
    p_rev = _call(
        svc_s, "ses_main", "publish", "p-rev", status="complete", summary="Reviews", gaps=[],
        items=[{"item_id": "pass", "kind": "report", "source_path": "pass.md"}, {"item_id": "fail", "kind": "report", "source_path": "fail.md"}],
    )
    main_ref = f"pub/{p_bundle['publication_id']}#main"
    app_ref = f"pub/{p_bundle['publication_id']}#appendix"
    pass_ref = f"pub/{p_rev['publication_id']}#pass"
    fail_ref = f"pub/{p_rev['publication_id']}#fail"
    _call(svc_s, "ses_main", "review_scope_set", "sc-s", refs=[app_ref, k_app["ref"]], reason="Audit appendix")
    obs_s = {o["target_ref"]: o["obligation_id"] for o in _call(svc_s, "ses_main", "query", "qs", collection="review_obligations")["items"]}
    _call(svc_s, "ses_main", "relate", "rel-app", contract_version="r2-v1", source_ref=fail_ref, target_ref=app_ref, label="reviews", note="Appendix flaw", obligation_id=obs_s[app_ref], result="challenges", complete=True)
    _call(svc_s, "ses_main", "relate", "rel-kapp", contract_version="r2-v1", source_ref=fail_ref, target_ref=k_app["ref"], label="reviews", note="Appendix claim flaw", obligation_id=obs_s[k_app["ref"]], result="challenges", complete=True)
    ok_s = _call(
        svc_s, "ses_main", "conclude", "conc-s",
        fields={"final_ref": main_ref, "summary": "Main verified", "outcome": "answered", "gaps": [], "review": {"status": "reviewed", "refs": [pass_ref], "limitations": []}},
    )
    assert ok_s["outcome"] == "answered"
    assert len(ok_s["unresolved_challenges"]) == 2

    # 3) >16 unresolved challenges: earliest direct challenge MUST be retained first and total reported.
    root_c, svc_c = _setup_project(tmp_path / "capped", "Prioritize direct challenge when >16 unresolved")
    (root_c / "target.md").write_text("Primary final estimate.\n", encoding="utf-8")
    (root_c / "aud.md").write_text("Challenge report.\n", encoding="utf-8")
    pt = _call(svc_c, "ses_main", "publish", "pt", status="complete", summary="Final", gaps=[], items=[{"item_id": "main", "kind": "report", "source_path": "target.md"}])
    pa = _call(svc_c, "ses_main", "publish", "pa", status="complete", summary="Aud", gaps=[], items=[{"item_id": "aud", "kind": "report", "source_path": "aud.md"}])
    tref = f"pub/{pt['publication_id']}#main"
    aref = f"pub/{pa['publication_id']}#aud"
    _call(svc_c, "ses_main", "review_scope_set", "sc0", refs=[tref], reason="Audit final")
    ob0 = next(o for o in _call(svc_c, "ses_main", "query", "q0", collection="review_obligations")["items"] if o["target_ref"] == tref)
    _call(svc_c, "ses_main", "relate", "r0", contract_version="r2-v1", source_ref=aref, target_ref=tref, label="reviews", note="DIRECT objection", obligation_id=ob0["obligation_id"], result="challenges", complete=True)
    for k in range(16):
        (root_c / f"n{k}.md").write_text(f"Side note {k}\n", encoding="utf-8")
        pk = _call(svc_c, "ses_main", "publish", f"pk{k}", status="complete", summary=f"Side {k}", gaps=[], items=[{"item_id": "n", "kind": "report", "source_path": f"n{k}.md"}])
        nk = f"pub/{pk['publication_id']}#n"
        _call(svc_c, "ses_main", "review_scope_set", f"sck{k}", refs=[nk], reason=f"Side {k}")
        obk = next(o for o in _call(svc_c, "ses_main", "query", f"qk{k}", collection="review_obligations")["items"] if o["target_ref"] == nk)
        _call(svc_c, "ses_main", "relate", f"rk{k}", contract_version="r2-v1", source_ref=aref, target_ref=nk, label="reviews", note=f"Side {k}", obligation_id=obk["obligation_id"], result="challenges", complete=True)
    res_c = _call(
        svc_c, "ses_main", "conclude", "conc-cap",
        fields={"final_ref": tref, "summary": "Partial", "outcome": "partial", "gaps": ["Open direct issue"], "review": {"status": "partial", "refs": [aref], "limitations": ["Open direct issue"]}},
    )
    assert len(res_c["unresolved_challenges"]) == 16
    assert res_c["unresolved_challenges_total"] == 17
    assert res_c["unresolved_challenges"][0]["target_ref"] == tref


def test_pr49_round2_overlapping_top_level_claims_and_symmetric_content_identities(tmp_path: Path):
    # 1) Top-level publication knowledge_refs MUST still constrain final_ref even when a sibling appendix
    #    also lists the exact same claim in its own item.knowledge_refs.
    root_o, svc_o = _setup_project(tmp_path / "overlap", "Preserve top-level claim when repeated in appendix")
    (root_o / "src.md").write_text("Raw measurement.\n", encoding="utf-8")
    (root_o / "main.md").write_text("Main paper.\n", encoding="utf-8")
    (root_o / "app.md").write_text("Appendix details.\n", encoding="utf-8")
    (root_o / "cnt.md").write_text("Counterexample.\n", encoding="utf-8")
    (root_o / "chk.md").write_text("Layout ok.\n", encoding="utf-8")
    p_src = _call(svc_o, "ses_main", "publish", "p-src", status="complete", summary="src", gaps=[], items=[{"item_id": "src", "kind": "report", "source_path": "src.md"}])
    k_top = _call(svc_o, "ses_main", "memory_write", "k-top", action="record", fields={"kind": "claim", "statement": "Increase by 42%", "visibility": "project", "evidence_refs": [f"pub/{p_src['publication_id']}#src"]})["ref"]
    p_bun = _call(
        svc_o, "ses_main", "publish", "p-bun", status="complete", summary="Bundle", gaps=[],
        knowledge_refs=[k_top],
        items=[
            {"item_id": "main", "kind": "report", "source_path": "main.md"},
            {"item_id": "app", "kind": "report", "source_path": "app.md", "knowledge_refs": [k_top]},
        ],
    )
    p_rev = _call(svc_o, "ses_main", "publish", "p-rev", status="complete", summary="Reviews", gaps=[], items=[{"item_id": "cnt", "kind": "report", "source_path": "cnt.md"}, {"item_id": "chk", "kind": "report", "source_path": "chk.md"}])
    _call(svc_o, "ses_main", "review_scope_set", "sc-o", refs=[k_top], reason="Audit claim")
    ob_o = next(o["obligation_id"] for o in _call(svc_o, "ses_main", "query", "qo", collection="review_obligations")["items"] if o["target_ref"] == k_top)
    _call(svc_o, "ses_main", "relate", "rel-o", contract_version="r2-v2", source_ref=f"pub/{p_rev['publication_id']}#cnt", target_ref=k_top, label="reviews", note="Counterexample", obligation_id=ob_o, result="challenges", complete=True)
    err_o = _call_error(
        svc_o, "ses_main", "conclude", "conc-o",
        fields={"final_ref": f"pub/{p_bun['publication_id']}#main", "summary": "Verified", "outcome": "answered", "gaps": [], "review": {"status": "reviewed", "refs": [f"pub/{p_rev['publication_id']}#chk"], "limitations": []}},
    )
    assert "unresolved review challenges" in err_o["message"].lower()

    # 2) Symmetric single-item whole publication, directory-subpath file, snapshot file, and inline-repeat challenges.
    for mode in ("whole_pub", "dir_to_file", "snapshot_dir", "inline_repeat"):
        root_m, svc_m = _setup_project(tmp_path / mode, f"Match content identity for {mode}")
        body = "Exact challenged body.\n"
        (root_m / "draft.md").write_text(body, encoding="utf-8")
        (root_m / "copy.md").write_text(body, encoding="utf-8")
        (root_m / "rev.md").write_text("Counterexample.\n", encoding="utf-8")
        p_rev_m = _call(svc_m, "ses_main", "publish", "pr", status="complete", summary="rev", gaps=[], items=[{"item_id": "rev", "kind": "report", "source_path": "rev.md"}])
        rev_ref_m = f"pub/{p_rev_m['publication_id']}#rev"
        if mode == "whole_pub":
            p_src_m = _call(svc_m, "ses_main", "publish", "ps", status="complete", summary="src", gaps=[], items=[{"item_id": "draft", "kind": "report", "source_path": "draft.md"}])
            p_fin_m = _call(svc_m, "ses_main", "publish", "pf", status="complete", summary="fin", gaps=[], items=[{"item_id": "copy", "kind": "report", "source_path": "copy.md"}])
            challenged_m = f"pub/{p_src_m['publication_id']}"
            final_m = f"pub/{p_fin_m['publication_id']}#copy"
        elif mode == "dir_to_file":
            (root_m / "bundle").mkdir()
            (root_m / "bundle" / "copy.md").write_text(body, encoding="utf-8")
            p_box = _call(svc_m, "ses_main", "publish", "pb", status="complete", summary="box", gaps=[], items=[{"item_id": "files", "kind": "report", "source_path": "bundle"}])
            p_fin_m = _call(svc_m, "ses_main", "publish", "pf", status="complete", summary="fin", gaps=[], items=[{"item_id": "copy", "kind": "report", "source_path": "copy.md"}])
            challenged_m = f"pub/{p_box['publication_id']}#files/copy.md"
            final_m = f"pub/{p_fin_m['publication_id']}#copy"
        elif mode == "snapshot_dir":
            (root_m / "bundle").mkdir()
            (root_m / "bundle" / "copy.md").write_text(body, encoding="utf-8")
            snap_m = _call(svc_m, "ses_main", "snapshot", "sn", paths=["bundle"])
            p_fin_m = _call(svc_m, "ses_main", "publish", "pf", status="complete", summary="fin", gaps=[], items=[{"item_id": "copy", "kind": "report", "source_path": "copy.md"}])
            challenged_m = f"{snap_m['snapshot_id']}#bundle/copy.md"
            final_m = f"pub/{p_fin_m['publication_id']}#copy"
        else:
            p_in1 = _call(svc_m, "ses_main", "publish", "pi1", status="complete", summary="i1", gaps=[], items=[{"item_id": "a", "kind": "report", "content": {"summary": "same exact claim"}}])
            p_in2 = _call(svc_m, "ses_main", "publish", "pi2", status="complete", summary="i2", gaps=[], items=[{"item_id": "b", "kind": "report", "content": {"summary": "same exact claim"}}])
            challenged_m = f"pub/{p_in1['publication_id']}#a"
            final_m = f"pub/{p_in2['publication_id']}#b"
        _call(svc_m, "ses_main", "review_scope_set", "scm", refs=[challenged_m], reason=f"Audit {mode}")
        ob_m = next(o["obligation_id"] for o in _call(svc_m, "ses_main", "query", "qm", collection="review_obligations")["items"] if o["target_ref"] == challenged_m)
        _call(svc_m, "ses_main", "relate", "relm", contract_version="r2-v2", source_ref=rev_ref_m, target_ref=challenged_m, label="reviews", note="Counterexample", obligation_id=ob_m, result="challenges", complete=True)
        err_m = _call_error(
            svc_m, "ses_main", "conclude", "concm",
            fields={"final_ref": final_m, "summary": "Verified", "outcome": "answered", "gaps": [], "review": {"status": "reviewed", "refs": [rev_ref_m], "limitations": []}},
        )
        assert "unresolved review challenges" in err_m["message"].lower(), f"{mode} was not rejected"


def test_pr49_node_specialists_readability_intact_long_refs_and_12k_visibility(tmp_path: Path):
    root, svc = _setup_project(tmp_path, "Specialist handoff readability and 12k visibility", limits={"max_tokens": 1000})
    node, task = _spawn_node(svc, root, "n1", "ses_first", question="Analyze large experimental table", plan="Run analysis")
    long_item = "model_comparison_" + ("very_long_experiment_subgroup_name_" * 2) + "new_results"
    (root / "res.md").write_text("Result body\n", encoding="utf-8")
    pub = _call(svc, "ses_first", "publish", "pub-long", status="complete", summary="Long ref pub", gaps=[], items=[{"item_id": long_item, "kind": "report", "source_path": "res.md"}])
    long_ref = f"pub/{pub['publication_id']}#{long_item}"
    assert len(long_ref) > 100

    # 1) Completed specialist with long frozen input ref + cancelled specialist with NO artifact.
    sp_ok, _ = _complete_specialist(svc, root, "ses_first", "ses_sp1", "sp1", label="Independent check", context_mode="research", inputs=[long_ref], report_text="Verified.")
    sp_cancel = _call(svc, "ses_first", "specialist_create", "sp-can-c", fields={"purpose": "review", "label": "Cancelled early", "prompt": "Check", "context_mode": "research", "inputs": [long_ref]})
    _call(svc, "ses_first", "specialist_finish", "sp-can-f", fields={"task_id": sp_cancel["task_id"], "state": "cancelled", "exit_verified": True})

    # 2) Fill node with bulky knowledge + checkpoint + notes so total context pushes right up to the 12,000 char cap,
    #    and push token usage to 90% (wind_down).
    _call(svc, "ses_main", "runtime_native_event", "u-s", fields={"phase": "started", "source_key": "step:ses_main:m1", "model": {"id": "m", "providerID": "p"}})
    _call(svc, "ses_main", "runtime_native_event", "u-e", fields={"phase": "completed", "source_key": "step:ses_main:m1", "tokens": {"input": 900, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}}, "cost": 0.1})
    for idx in range(12):
        _call(
            svc, "ses_first", "memory_write", f"k-{idx}", action="record",
            fields={"kind": "observation", "statement": f"Detailed experimental observation {idx}: " + ("x" * 350), "evidence_refs": [long_ref], "node_id": node["node_id"]},
        )
    _call(
        svc, "ses_first", "memory_write", "cp-big", action="checkpoint",
        fields={"node_id": node["node_id"], "expected_revision": 0, "state": {"summary": "Long node state " + ("y" * 2000), "next_steps": ["finish"]}},
    )

    store = NativeStore(root)
    shadow = store.context_shadow("opencode", "ses_first", max_chars=12000, profile="opencode-auto")
    for policy in ("memory-v2", "memory-r1-v1"):
        txt = shadow[policy]["text"]
        snap = _extract_block(txt, "budget_snapshot")
        assert snap is not None and snap["phase"] == "wind_down" and snap["remaining_pct"] == 10.0
        specs = _extract_block(txt, "node_specialists")
        assert specs is not None and len(specs) == 2
        by_label = {item["label"]: item for item in specs}
        # Completed specialist keeps readable ref AND intact 108-char input ref (never mid-string sliced).
        assert by_label["Independent check"]["ref"] == f"spec/{sp_ok['task_id']}"
        assert by_label["Independent check"]["inputs"] == [long_ref]
        assert _call(svc, "ses_first", "query", f"q-long-{policy}", ref=by_label["Independent check"]["inputs"][0])["kind"] == "publication-item"
        # Cancelled specialist with no artifact omits 'ref' and marks report="none".
        assert "ref" not in by_label["Cancelled early"]
        assert by_label["Cancelled early"]["task_id"] == sp_cancel["task_id"]
        assert by_label["Cancelled early"]["report"] == "none"

    # 3) Takeover node_core session on the same node sees history with report="parent_only" (no auth-failing 'ref').
    _finish_node(svc, "ses_first", task["task_id"], "r1")
    _call(svc, "ses_second", "open", "open-2", root=str(root), cwd=str(root), session_role="node_core", node_id=node["node_id"])
    _call(svc, "ses_second", "focus", "focus-2", node_id=node["node_id"], role="core", mode="auto")
    shadow2 = store.context_shadow("opencode", "ses_second", max_chars=12000, profile="opencode-auto")
    for policy in ("memory-v2", "memory-r1-v1"):
        specs2 = _extract_block(shadow2[policy]["text"], "node_specialists")
        assert specs2 is not None
        by_label2 = {item["label"]: item for item in specs2}
        assert "ref" not in by_label2["Independent check"]
        assert by_label2["Independent check"]["task_id"] == sp_ok["task_id"]
        assert by_label2["Independent check"]["report"] == "parent_only"

