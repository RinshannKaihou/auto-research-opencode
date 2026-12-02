"""Stage 2 PR-2.2 regression tests: host-inferred propose/revise/relate/record/checkpoint & safety invariants."""
from __future__ import annotations

from pathlib import Path
import pytest

from auto_research.errors import CheckpointBaseRequired, CheckpointConflict, ConflictError, ValidationError
from auto_research.service import NativeService


def _setup(tmp_path: Path):
    root = tmp_path / "proj"
    root.mkdir()
    svc = NativeService(tmp_path / "registry.sqlite3")
    counter = [0]

    def call(method: str, session_id: str = "ses_main", **fields):
        counter[0] += 1
        op = f"op-{method}-{counter[0]}"
        resp = svc.handle(
            {
                "transport_id": op,
                "operation_id": op,
                "method": method,
                "host_id": "opencode",
                "session_id": session_id,
                **fields,
            }
        )
        assert resp["ok"], resp
        return resp["value"]

    call("open", root=str(root), cwd=str(root), goal="stage2 pr2 test")
    return svc, root, call


def test_propose_r2_v2_infers_root_strategy_and_inputs(tmp_path: Path):
    _svc, root, call = _setup(tmp_path)

    # 1. Omitting root_reason and predecessors infers independent root from why_now
    n1 = call(
        "propose",
        question="Prove Lemma 1",
        why_now="Needed as foundation",
        plan="Derive Lemma 1",
        strategy="anchor",  # missing anchor_ref -> normalized to continue + warning
        model_call=True,
        contract_version="r2-v2",
    )
    assert n1["origin_kind"] == "root"
    assert n1["root_reason"] == "Needed as foundation"
    assert n1["strategy"] == "continue"
    assert any("strategy_normalized" in w for w in n1.get("warnings", []))

    # Publish two items on n1 to test predecessor input inference
    call("open", session_id="ses_n1", root=str(root), cwd=str(root), goal="stage2 pr2 test", session_role="node_core", node_id=n1["node_id"])
    call("focus", session_id="ses_n1", node_id=n1["node_id"], role="node_core", mode="auto")
    (root / "a.md").write_text("lemma A", encoding="utf-8")
    (root / "b.md").write_text("lemma B", encoding="utf-8")
    pub = call(
        "publish",
        session_id="ses_n1",
        status="complete",
        summary="Two parts",
        items=[
            {"item_id": "a", "kind": "report", "source_path": "a.md"},
            {"item_id": "b", "kind": "report", "source_path": "b.md"},
        ],
    )
    pid = pub["publication_id"]

    # 2. Predecessors with reordered/shorthand inputs normalize cleanly
    n2 = call(
        "propose",
        question="Combine parts",
        why_now="Assemble",
        plan="Merge",
        inputs=[f"{pid}#b"],  # subset + shorthand
        predecessors=[
            {
                "node_id": f"node:{n1['node_id']}",
                "relation_type": "depends_on",
                "rationale": "Uses both parts",
                "input_refs": [f"{pid}#a", f"{pid}#b"],
            }
        ],
        model_call=True,
        contract_version="r2-v2",
    )
    assert n2["origin_kind"] == "derived"
    assert n2["inputs"] == [f"pub/{pid}#a", f"pub/{pid}#b"]

    # 3. Extra undeclared inputs not in predecessors still fail closed
    with pytest.raises(ValidationError, match="inputs must exactly match predecessor input_refs"):
        call(
            "propose",
            question="Bad extra input",
            why_now="now",
            plan="p",
            inputs=[f"pub/{pid}#a"],
            predecessors=[
                {
                    "node_id": n1["node_id"],
                    "relation_type": "branches_from",
                    "rationale": "lineage only",
                    "input_refs": [],
                }
            ],
            model_call=True,
            contract_version="r2-v2",
        )

    # 4. Non-empty root_reason + non-empty predecessors still rejected
    with pytest.raises(ValidationError, match="Choose exactly one of root_reason or predecessors"):
        call(
            "propose",
            question="Conflict",
            why_now="now",
            plan="p",
            root_reason="independent",
            predecessors=[
                {
                    "node_id": n1["node_id"],
                    "relation_type": "branches_from",
                    "rationale": "derived",
                    "input_refs": [],
                }
            ],
            model_call=True,
            contract_version="r2-v2",
        )


def test_revise_record_and_relate_r2_v2_inference_and_invariants(tmp_path: Path):
    svc, root, call = _setup(tmp_path)
    n1 = call("propose", question="Q1", why_now="start", plan="p", contract_version="r2-v2", model_call=True)
    call("open", session_id="ses_n1", root=str(root), cwd=str(root), goal="stage2 pr2 test", session_role="node_core", node_id=n1["node_id"])
    call("focus", session_id="ses_n1", node_id=n1["node_id"], role="node_core", mode="auto")
    (root / "proof.md").write_text("Main proof body", encoding="utf-8")
    pub1 = call(
        "publish",
        session_id="ses_n1",
        status="complete",
        summary="Proof 1",
        items=[{"item_id": "report", "kind": "report", "source_path": "proof.md"}],
    )
    (root / "review.md").write_text("Independent audit body", encoding="utf-8")
    pub2 = call(
        "publish",
        session_id="ses_n1",
        status="complete",
        summary="Audit 1",
        items=[{"item_id": "audit", "kind": "report", "source_path": "review.md"}],
    )
    p1_id = pub1["publication_id"]
    p2_id = pub2["publication_id"]

    # Record open_question and claim with project visibility + node_id (normalized with warning) + typo relation + bare ref
    q = call(
        "memory_write",
        action="record",
        contract_version="r2-v2",
        fields={"kind": "open_question", "statement": "Does bound hold?", "visibility": "project"},
    )
    c = call(
        "memory_write",
        action="record",
        contract_version="r2-v2",
        fields={
            "kind": "claim",
            "statement": "Bound holds for n>=1",
            "visibility": "project",
            "node_id": n1["node_id"],
            "evidence_refs": [f"{p1_id}#report"],
            "execution_refs": ["session:ses_n1"],
            "relations": [{"type": "answer", "target": q["knowledge_id"]}],
        },
    )
    assert c["node_id"] is None
    assert any("visibility_normalized" in w for w in c.get("warnings", []))

    # 1. Explicit change_kind='reword' with shorthand K-NNN@1 -> reword/none + preserves execution_refs;
    #    bare K-NNN without @rev is rejected to preserve optimistic concurrency across concurrent nodes.
    with pytest.raises(ValidationError):
        call(
            "memory_write",
            action="revise",
            contract_version="r2-v2",
            fields={"ref": c["knowledge_id"], "changes": {"statement": "stale bare overwrite"}, "reason": "must fail"},
        )
    r2 = call(
        "memory_write",
        action="revise",
        contract_version="r2-v2",
        fields={
            "ref": f"{c['knowledge_id']}@1",  # shorthand K-NNN@1
            "changes": {"statement": "Bound holds strictly for all n>=1", "relations": [{"type": "complement", "target": q["knowledge_id"]}]},
            "change_kind": "reword",
            "reason": "clarify wording",
        },
    )
    assert r2["revision"] == 2
    assert r2["applied"]["change_kind"] == "reword"
    assert r2["applied"]["affected_scope_mode"] == "none"
    assert r2["applied"]["sources"] == "preserved"
    assert len(r2["execution_refs"]) == 1

    # 1b. Unspecified statement change (e.g. sign flip) defaults to correct/versions + drops stale execution_refs + marks downstream impacts
    dep = call(
        "memory_write",
        action="record",
        contract_version="r2-v2",
        fields={"kind": "hypothesis", "statement": "Downstream corollary", "visibility": "project", "dependencies": [r2["ref"]]},
    )
    r_flip = call(
        "memory_write",
        action="revise",
        contract_version="r2-v2",
        fields={
            "ref": r2["ref"],
            "changes": {"statement": "Bound FAILS for n>=1"},
            "reason": "counterexample found",
        },
    )
    assert r_flip["applied"]["change_kind"] == "correct"
    assert r_flip["applied"]["affected_scope_mode"] == "versions"
    assert r_flip["applied"]["affected_scope"] == [r2["ref"]]
    assert r_flip["execution_refs"] == []
    store = svc.stores[str(root.resolve())]
    with store._read() as db:
        assert db.execute("SELECT COUNT(*) FROM knowledge_impacts WHERE affected_version=?", (dep["ref"],)).fetchone()[0] == 1

    # Restore execution_refs on r_flip's successor for step 2 scope narrowing check
    r_base = call(
        "memory_write",
        action="revise",
        contract_version="r2-v2",
        fields={"ref": r_flip["ref"], "changes": {"statement": "Bound holds for n>=1"}, "execution_refs": ["session:ses_n1"], "reason": "restore"},
    )

    # 2. Revise scope -> infers narrow/versions/[r_base] + preserves execution_refs
    r3 = call(
        "memory_write",
        action="revise",
        contract_version="r2-v2",
        fields={
            "ref": r_base["ref"],
            "changes": {"scope": {"regime": "n>=2"}},
            "reason": "restrict regime",
        },
    )
    assert r3["applied"]["change_kind"] == "narrow"
    assert r3["applied"]["affected_scope_mode"] == "versions"
    assert r3["applied"]["affected_scope"] == [r_base["ref"]]
    assert r3["applied"]["sources"] == "preserved"

    # 2b. Retrying relate with bare K-NNN and the same operation_id returns the idempotent cached response cleanly
    op_req = {
        "method": "relate",
        "session_id": "ses_main",
        "host_id": "opencode",
        "contract_version": "r2-v2",
        "operation_id": "op-relate-bare-idem",
        "transport_id": "tr-1",
        "source_ref": dep["knowledge_id"],
        "target_ref": c["knowledge_id"],
        "label": "complements",
        "note": "Idempotent retry check",
        "model_call": True,
    }
    first_rel = svc.handle(op_req)["value"]
    retry_rel = svc.handle({**op_req, "transport_id": "tr-2"})["value"]
    assert retry_rel["ref"] == first_rel["ref"]
    explicit_req = {
        **op_req,
        "operation_id": "op-relate-bare-explicit-idem",
        "transport_id": "tr-3",
        "revision": {"change_kind": "reword", "affected_scope_mode": "none", "affected_scope": []},
    }
    exp_first = svc.handle(explicit_req)["value"]
    exp_retry = svc.handle({**explicit_req, "transport_id": "tr-4"})["value"]
    assert exp_retry["ref"] == exp_first["ref"]

    # 3. Revise evidence_refs -> infers correct/versions/[K@3] + does NOT preserve stale execution_refs
    r4 = call(
        "memory_write",
        action="revise",
        contract_version="r2-v2",
        fields={
            "ref": r3["ref"],
            "changes": {"evidence_refs": [f"{p1_id}#report", f"{p2_id}#audit"]},
            "reason": "add audit evidence",
        },
    )
    assert r4["applied"]["change_kind"] == "correct"
    assert r4["applied"]["affected_scope_mode"] == "versions"
    assert r4["applied"]["sources"] == "omitted"
    assert r4["execution_refs"] == []

    # 4. Retract -> infers retract/versions/[K@4]
    r5 = call(
        "memory_write",
        action="revise",
        contract_version="r2-v2",
        fields={"ref": r4["ref"], "changes": {"status": "retracted"}, "reason": "counterexample found"},
    )
    assert r5["applied"]["change_kind"] == "retract"
    assert r5["applied"]["affected_scope_mode"] == "versions"
    assert r5["applied"]["affected_scope"] == [r4["ref"]]

    # 5. Stale revision still raises ConflictError
    with pytest.raises(ConflictError):
        call(
            "memory_write",
            action="revise",
            contract_version="r2-v2",
            fields={"ref": r2["ref"], "changes": {"statement": "stale"}, "reason": "conflict"},
        )

    # 6. research_relate knowledge link without revision succeeds (bare K-NNN + singular typo)
    c2 = call(
        "memory_write",
        action="record",
        contract_version="r2-v2",
        fields={
            "kind": "claim",
            "statement": "Corrected bound",
            "visibility": "project",
            "evidence_refs": [f"pub/{p1_id}#report"],
        },
    )
    rel_k = call(
        "relate",
        contract_version="r2-v2",
        source_ref=c2["knowledge_id"],
        target_ref=q["knowledge_id"],
        label="answer",
        note="answers question",
    )
    assert rel_k["revision"] == 2
    assert rel_k["applied"]["change_kind"] == "reword"

    # 7. research_relate reviews: omitted label + single-file bare pub/P-002 auto-resolves; self-review still blocked!
    call("review_scope_set", refs=[f"pub/{p1_id}#report"], reason="review proof")
    ob = call("query", collection="review_obligations")["items"][0]
    with pytest.raises(ValidationError, match="separate frozen report"):
        call(
            "relate",
            contract_version="r2-v2",
            source_ref=p1_id,
            target_ref=f"pub/{p1_id}#report",
            note="cannot self-review",
            obligation_id=ob["obligation_id"],
            result="supports",
            complete=True,
        )
    rev_ok = call(
        "relate",
        contract_version="r2-v2",
        source_ref=p2_id,  # bare single-file pub -> auto-resolves to pub/P-002#audit
        target_ref=f"pub/{p1_id}#report",
        note="independent check passed",
        obligation_id=ob["obligation_id"],
        result="supports",
        complete=True,
    )
    assert rev_ok["state"] == "completed"


def test_checkpoint_r2_v2_host_receipt_and_conflict_protection(tmp_path: Path):
    svc, root, call = _setup(tmp_path)
    store = svc.stores[str(root.resolve())]

    # 1. Missing receipt still requires reading checkpoint first
    with pytest.raises(CheckpointBaseRequired):
        call(
            "memory_write",
            action="checkpoint",
            contract_version="r2-v2",
            fields={"state": {"step": 1}},
            plugin_instance_id="inst-1",
        )

    # 2. Host observes revision 0 -> issues CB- receipt
    snap0 = call("query", collection="checkpoint")["snapshot"]
    obs1 = store.checkpoint_observed("opencode", "ses_main", snap0, "inst-1", "context", "obs-1")["base"]
    obs2 = store.checkpoint_observed("opencode", "ses_main", snap0, "inst-1", "context", "obs-2")["base"]

    # Model hallucinating base="0" is ignored when authoritative host receipt is present
    cp1 = call(
        "memory_write",
        action="checkpoint",
        contract_version="r2-v2",
        fields={"base": "0", "state": {"step": 1}},
        checkpoint_base=obs1,
        plugin_instance_id="inst-1",
    )
    assert cp1["revision"] == 1

    # 3. Concurrent stale receipt STILL triggers CheckpointConflict!
    with pytest.raises(CheckpointConflict):
        call(
            "memory_write",
            action="checkpoint",
            contract_version="r2-v2",
            fields={"state": {"step": 2}},
            checkpoint_base=obs2,
            plugin_instance_id="inst-1",
        )
