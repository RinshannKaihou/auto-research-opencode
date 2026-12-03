"""Atomic execution closure with an explicit, self-declared research outcome.

The receipt is not a correctness certificate. Scientific review scheduling and
claim coverage remain separate from this minimal delivery contract.
"""
import json

from . import frozen_refs
from .errors import ConflictError, EvidenceBasisChanged, ValidationError
from .workflow_store import now


def text(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f'{name} must be nonempty text')
    return value.strip()


def texts(value, name):
    if not isinstance(value, list):
        raise ValidationError(f'{name} must be a list of nonempty strings')
    return [text(item, name) for item in value]


class ConclusionStore:
    @staticmethod
    def _decode_conclusion(db, row):
        value = {**dict(row), 'gaps': json.loads(row['gaps']), 'review': json.loads(row['review'])}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='conclusion_evidence'").fetchone():
            evidence = db.execute('SELECT data FROM conclusion_evidence WHERE conclusion_id=?', (row['conclusion_id'],)).fetchone()
            if evidence:
                value['evidence'] = json.loads(evidence['data'])
        return value

    @staticmethod
    def conclusion_history(db):
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='project_conclusions'").fetchone():
            return []
        return [ConclusionStore._decode_conclusion(db, row)
                for row in db.execute('SELECT * FROM project_conclusions ORDER BY generation')]

    @staticmethod
    def conclusion_view(db):
        # Read-only browsing of schema-9 projects must not migrate their ledger.
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='project_conclusions'").fetchone():
            return None
        row = db.execute(
            'SELECT c.* FROM project_conclusions c JOIN workflow_project w '
            'ON w.generation=c.generation WHERE w.id=1'
        ).fetchone()
        if not row:
            return None
        return ConclusionStore._decode_conclusion(db, row)

    def _conclusion_reference(self, db, ref, *, final=False):
        """Resolve full refs and verify frozen bytes, including directory owners."""
        parsed = frozen_refs.parse(ref)
        if final and parsed.get('form') not in {'publication', 'publication_item'}:
            raise ValidationError('final_ref must identify a publication or publication item')
        resolution = frozen_refs.require(db, self.root, ref)
        if final:
            publication = db.execute('SELECT status FROM publications WHERE publication_id=?',
                                     (parsed['publication_id'],)).fetchone()
            if publication['status'] != 'complete':
                raise ValidationError('Final publication must be complete (delivery, not scientific verification)')
        if parsed.get('form') == 'publication':
            items = list(db.execute('SELECT item_id FROM publication_items WHERE publication_id=? ORDER BY item_id',
                                    (parsed['publication_id'],)))
            if not items:
                raise ValidationError(f'{ref}: publication has no items')
            for item in items:
                self._conclusion_reference(db, f"{ref}#{item['item_id']}")
            return
        if resolution['object']:
            verified, path = frozen_refs.open(db, self.root, ref)
            if verified['outcome'] != 'resolved':
                raise ValidationError(verified['message'])
            if path.is_file():
                with path.open('rb') as stream:
                    stream.read(1)
            elif final:
                raise ValidationError(f'{ref}: final item must be readable content, not a directory')
        elif parsed.get('form') == 'publication_item':
            row = db.execute('SELECT content FROM publication_items WHERE publication_id=? AND item_id=?',
                             (parsed['publication_id'], parsed['item_id'])).fetchone()
            content = json.loads(row['content'])
            if content is None or content == {} or content == '' or content == []:
                raise ValidationError(f'{ref}: publication item has no readable content')
        else:
            raise ValidationError(f'{ref}: review reference must identify frozen material')

    def conclude(self, host_id, session_id, fields, request_id, *, enforce_control=False,
                 delivery_receipts=None, plugin_instance_id=None):
        # Preserve the caller payload for idempotent retries; validate inside work.
        if isinstance(fields, dict):
            fields = dict(fields)
            if isinstance(fields.get('final_ref'), str):
                fields['final_ref'] = frozen_refs.canonicalize_ref(fields['final_ref'])
            if isinstance(fields.get('review'), dict) and isinstance(fields['review'].get('refs'), list):
                fields['review'] = {
                    **fields['review'],
                    'refs': [
                        frozen_refs.canonicalize_ref(r) if isinstance(r, str) else r
                        for r in fields['review']['refs']
                    ],
                }
        payload = {'host_id': host_id, 'session_id': session_id, 'fields': fields}
        if delivery_receipts is not None:
            payload.update(delivery_receipts=delivery_receipts, plugin_instance_id=plugin_instance_id)
        # Check frozen bytes outside the write transaction. Successful old
        # requests replay before needing the original file to remain present.
        if isinstance(fields, dict) and fields.get('draft_id'):
            with self._read() as db:
                previous = db.execute('SELECT 1 FROM requests WHERE request_id=?', (request_id,)).fetchone()
                if not previous:
                    self._conclusion_reference(db, text(fields.get('final_ref'), 'final_ref'), final=True)
                    draft = db.execute('SELECT data FROM conclusion_drafts WHERE draft_id=?', (fields['draft_id'],)).fetchone()
                    final = frozen_refs.parse(fields['final_ref'])
                    appendix = db.execute('SELECT appendix_item_id FROM conclusion_publications WHERE publication_id=? AND draft_id=?',
                                          (final.get('publication_id'), fields['draft_id'])).fetchone()
                    if appendix:
                        self._conclusion_reference(db, f"pub/{final['publication_id']}#{appendix['appendix_item_id']}", final=True)
                    if draft:
                        for material in json.loads(draft['data'])['view']['materials']:
                            if material.get('object') and material['outcome'] == 'resolved':
                                checked, _ = frozen_refs.open(db, self.root, material['ref'])
                                if checked['outcome'] != 'resolved':
                                    raise EvidenceBasisChanged('conclusion', {'changed_materials':[material['ref']],
                                                                              'reason':checked['reason']})

        def work(db):
            association = self._association(db, host_id, session_id)
            if enforce_control:
                from .runtime_budget import require_new_work
                require_new_work(db, host_id, session_id, manual=True, waiting=True, role='main')
            run = db.execute('SELECT * FROM workflow_project WHERE id=1').fetchone()
            role = db.execute('SELECT * FROM workflow_sessions WHERE session_id=? AND host_id=? AND detached=0',
                              (session_id, host_id)).fetchone()
            if not run or not role or role['role'] != 'main' or run['main_session_id'] != session_id:
                raise ValidationError('Only the current project main session may conclude')
            evidence_contract = self._project(db)['config'].get('conclusion_contract', 'legacy-v1') == 'evidence-v1'
            if run['state'] == 'complete' or self.conclusion_view(db):
                raise ConflictError('This run is already concluded; start a new generation before changing its conclusion')
            if db.execute("SELECT 1 FROM exploration_tasks WHERE state IN ('queued','starting','running','waiting','stopping','unverified') LIMIT 1").fetchone():
                raise ConflictError('Live node tasks must end before conclusion')
            if db.execute("SELECT 1 FROM specialist_tasks WHERE state IN ('starting','running','unverified') LIMIT 1").fetchone():
                raise ConflictError('Live specialist tasks must end before conclusion')
            # Also cover manual work and a queued focus transition, which finish
            # would otherwise open after we had declared the project complete.
            if db.execute('SELECT 1 FROM attempts WHERE ended_at IS NULL AND '
                          '(association_id<>? OR node_id IS NOT NULL) LIMIT 1',
                          (association['association_id'],)).fetchone():
                raise ConflictError('Live node or other-session work segments must end before conclusion')
            if db.execute('SELECT 1 FROM focus_queue LIMIT 1').fetchone():
                raise ConflictError('Queued work segments must be resolved before conclusion')
            if not isinstance(fields, dict):
                raise ValidationError("conclusion fields must be an object")
            evidence = None
            unresolved_summary = None
            unresolved_total = 0
            export_to = fields.get('export_to')
            if evidence_contract:
                if db.execute("SELECT 1 FROM workflow_intents WHERE kind='exploration_work' AND state IN ('pending','waiting_budget') "
                              "AND json_extract(details,'$.generation')=? LIMIT 1", (run['generation'],)).fetchone():
                    raise ConflictError('Pending exploration work must be explicitly superseded before conclusion')
                ev_fields = {k: v for k, v in fields.items() if k != 'export_to'}
                checked = self.evidence_conclusion_in_tx(db, host_id, session_id, ev_fields, delivery_receipts, plugin_instance_id)
                summary, final_ref, outcome, gaps, review = (checked[key] for key in ('summary','final_ref','outcome','gaps','review'))
                evidence = checked['evidence']
            else:
                summary = text(fields.get('summary'), 'summary')
                final_ref = text(fields.get('final_ref'), 'final_ref')
                outcome = fields.get('outcome')
                if outcome is None:
                    raise ValidationError('outcome is required')
                if not isinstance(outcome, str) or outcome not in {'answered', 'partial', 'unresolved'}:
                    raise ValidationError('outcome must be answered, partial, or unresolved')
                gaps = texts(fields.get('gaps'), 'gaps')
                if outcome != 'answered' and not gaps:
                    raise ValidationError('partial/unresolved outcomes require nonempty gaps')
                review = fields.get('review')
                if not isinstance(review, dict) or set(review) != {'status', 'refs', 'limitations'}:
                    raise ValidationError('review requires exactly status, refs, and limitations')
                status = review['status']
                if not isinstance(status, str) or status not in {'unreviewed', 'partial', 'reviewed'}:
                    raise ValidationError('review.status must be unreviewed, partial, or reviewed')
                review = {'status': status, 'refs': texts(review['refs'], 'review.refs'),
                          'limitations': texts(review['limitations'], 'review.limitations')}
                if status != 'unreviewed' and not review['refs']:
                    raise ValidationError('partial/reviewed review requires frozen review.refs')
                if status != 'reviewed' and not review['limitations']:
                    raise ValidationError('unreviewed/partial review requires limitations')
                self._conclusion_reference(db, final_ref, final=True)
                for ref in review['refs']:
                    self._conclusion_reference(db, ref)
                if db.execute('PRAGMA user_version').fetchone()[0] >= 11:
                    from .review_lifecycle import extract_challenge_specialist_id, unresolved_challenges
                    all_challenges = unresolved_challenges(db)
                    if all_challenges:
                        parsed_check = frozen_refs.parse(final_ref)
                        pub_id = parsed_check.get('publication_id')
                        item_id = parsed_check.get('item_id')
                        pub_prefix = f"pub/{pub_id}" if pub_id else None
                        is_whole_pub = parsed_check.get('form') == 'publication'

                        # Collect exact content identities (file/inline SHA-256 via frozen_refs.content_identity)
                        # and frozen container objects symmetrically so single-item whole publications, files
                        # extracted from frozen directories/snapshots, and identical inline items match cleanly.
                        from .publication_display import DISPLAY_KIND

                        def _ref_identities(ref: str, *, allow_multi_pub: bool):
                            cids: set[tuple[str, str]] = set()
                            objs: set[tuple[str, str | None]] = set()
                            cid = frozen_refs.content_identity(db, self.root, ref)
                            if cid is not None:
                                cids.add(cid)
                            res = frozen_refs.resolve(db, self.root, ref)
                            if res.get('object'):
                                objs.add((res['object']['version'], res.get('subpath')))
                            parsed = frozen_refs.parse(ref)
                            if parsed.get('form') == 'publication' and parsed.get('publication_id'):
                                items = list(
                                    db.execute(
                                        'SELECT item_id, object_version FROM publication_items '
                                        'WHERE publication_id=? AND kind<>?',
                                        (parsed['publication_id'], DISPLAY_KIND),
                                    )
                                )
                                if allow_multi_pub or len(items) == 1:
                                    for irow in items:
                                        item_ref = f"pub/{parsed['publication_id']}#{irow['item_id']}"
                                        icid = frozen_refs.content_identity(db, self.root, item_ref)
                                        if icid is not None:
                                            cids.add(icid)
                                        if irow['object_version'] is not None:
                                            objs.add((irow['object_version'], None))
                            return cids, objs

                        final_cids, final_objects = _ref_identities(final_ref, allow_multi_pub=True)

                        def _same_frozen_object(ch_objs: set[tuple[str, str | None]]) -> bool:
                            for ch_ver, ch_sub in ch_objs:
                                for f_ver, f_sub in final_objects:
                                    if ch_ver != f_ver:
                                        continue
                                    if not ch_sub or not f_sub:
                                        return True
                                    if ch_sub == f_sub or ch_sub.startswith(f_sub + '/') or f_sub.startswith(ch_sub + '/'):
                                        return True
                            return False

                        pinned_claims: set[str] = set()
                        if pub_id:
                            all_pub_claims = {
                                f"knowledge/{row['knowledge_id']}@{row['revision']}"
                                for row in db.execute(
                                    'SELECT knowledge_id, revision FROM publication_knowledge WHERE publication_id=?',
                                    (pub_id,),
                                )
                            }
                            if is_whole_pub or not item_id:
                                pinned_claims = all_pub_claims
                            else:
                                all_item_claims: set[str] = set()
                                final_item_claims: set[str] = set()
                                for irow in db.execute(
                                    'SELECT item_id, knowledge_refs FROM publication_items WHERE publication_id=?',
                                    (pub_id,),
                                ):
                                    refs = {
                                        frozen_refs.canonicalize_ref(ref)
                                        for ref in json.loads(irow['knowledge_refs'] or '[]')
                                        if isinstance(ref, str)
                                    }
                                    all_item_claims.update(refs)
                                    if irow['item_id'] == item_id:
                                        final_item_claims.update(refs)
                                top_level_claims: set[str] | None = None
                                pub_row = db.execute(
                                    'SELECT asserted_at FROM publications WHERE publication_id=?',
                                    (pub_id,),
                                ).fetchone()
                                if pub_row and pub_row['asserted_at']:
                                    try:
                                        op_id = json.loads(pub_row['asserted_at']).get('operation_id')
                                    except (ValueError, AttributeError):
                                        op_id = None
                                    if isinstance(op_id, str) and op_id:
                                        req_row = db.execute(
                                            'SELECT payload FROM requests WHERE request_id=?',
                                            (op_id,),
                                        ).fetchone()
                                        if req_row and req_row['payload']:
                                            try:
                                                raw_top = json.loads(req_row['payload']).get('knowledge_refs')
                                                if isinstance(raw_top, list):
                                                    top_level_claims = {
                                                        frozen_refs.canonicalize_ref(ref)
                                                        for ref in raw_top
                                                        if isinstance(ref, str)
                                                    }
                                            except (ValueError, AttributeError):
                                                top_level_claims = None
                                if top_level_claims is not None:
                                    pinned_claims = top_level_claims | final_item_claims
                                else:
                                    pinned_claims = (all_pub_claims - all_item_claims) | final_item_claims

                        direct_challenges = []
                        other_challenges = []
                        for ch in all_challenges:
                            target = ch['target_ref']
                            is_direct = (
                                target == final_ref
                                or target in pinned_claims
                                or (pub_prefix is not None and target == pub_prefix)
                                or (is_whole_pub and pub_prefix is not None and target.startswith(pub_prefix + '#'))
                            )
                            if not is_direct and (final_cids or final_objects) and frozen_refs.is_frozen(target):
                                ch_cids, ch_objs = _ref_identities(target, allow_multi_pub=False)
                                if (final_cids and ch_cids and (final_cids & ch_cids)) or (
                                    final_objects and ch_objs and _same_frozen_object(ch_objs)
                                ):
                                    is_direct = True
                            if is_direct:
                                direct_challenges.append(ch)
                            else:
                                other_challenges.append(ch)
                        if direct_challenges and outcome == 'answered' and status == 'reviewed':
                            sample = ', '.join(
                                f"{row['target_ref']} (review_event={row['event_id']})"
                                for row in direct_challenges[:3]
                            )
                            raise ValidationError(
                                f"Cannot conclude with outcome='answered' and review.status='reviewed' while "
                                f"unresolved review challenges directly target final_ref ({sample}). "
                                f"Dispose of each challenge with research_dispose, downgrade review.status='partial' "
                                f"with limitations, or downgrade outcome='partial' with gaps."
                            )
                        ordered_challenges = direct_challenges + other_challenges
                        unresolved_total = len(ordered_challenges)
                        unresolved_summary = []
                        for ch in ordered_challenges[:16]:
                            ev_refs = json.loads(ch['evidence_refs']) if ch['evidence_refs'] else []
                            entry = {
                                'target_ref': ch['target_ref'],
                                'obligation_id': ch['obligation_id'],
                                'review_event': ch['event_id'],
                                'review_ref': ev_refs[0] if ev_refs else None,
                            }
                            if ch['reason']:
                                entry['reason'] = ch['reason'][:180]
                            spec_id = extract_challenge_specialist_id(ch)
                            if spec_id:
                                entry['specialist_task_id'] = spec_id
                            unresolved_summary.append(entry)
            export_ref = final_ref
            parsed_final = frozen_refs.parse(final_ref)
            if parsed_final.get('form') == 'publication':
                if evidence_contract and fields.get('draft_id'):
                    bound = db.execute(
                        'SELECT report_item_id FROM conclusion_publications WHERE publication_id=? AND draft_id=?',
                        (parsed_final['publication_id'], fields['draft_id']),
                    ).fetchone()
                    if bound:
                        export_ref = f"pub/{parsed_final['publication_id']}#{bound['report_item_id']}"
                if frozen_refs.parse(export_ref).get('form') == 'publication':
                    from .publication_display import DISPLAY_KIND
                    file_items = list(db.execute(
                        "SELECT item_id FROM publication_items WHERE publication_id=? AND kind<>? AND object_kind='file' ORDER BY item_id",
                        (parsed_final['publication_id'], DISPLAY_KIND),
                    ))
                    if len(file_items) == 1:
                        export_ref = f"pub/{parsed_final['publication_id']}#{file_items[0]['item_id']}"
                    elif export_to is not None:
                        raise ValidationError(
                            f"export_to requires a publication item ref (e.g. pub/{parsed_final['publication_id']}#<item_id>) when multiple or zero file items exist"
                        )
            if export_to is not None:
                if not isinstance(export_to, str) or not export_to.strip():
                    raise ValidationError('export_to must be a relative workspace path')
                from . import artifact_ops
                from .artifacts import ArtifactError
                _, _, dst = artifact_ops._validate_target_path(self.root, export_to.strip())
                if dst.exists() and dst.is_dir():
                    raise ArtifactError(f"Target path is a directory: {export_to.strip()}")
                artifact_ops._read_frozen_file(db, self.root, export_ref)
                pending_export['ref'] = export_ref
                pending_export['target'] = export_to.strip()
            # Record explicit project deliverable in project config for consistent timeout/audit lineage.
            if frozen_refs.parse(export_ref).get('form') == 'publication_item':
                proj_row = db.execute('SELECT config FROM project LIMIT 1').fetchone()
                if proj_row is not None:
                    cfg = json.loads(proj_row['config'])
                    cfg['current_deliverable_ref'] = export_ref
                    cfg['current_deliverable_generation'] = run['generation']
                    db.execute('UPDATE project SET config=?', (json.dumps(cfg, ensure_ascii=False, sort_keys=True),))
            value = dict(conclusion_id=self._next(db, 'conclusion', 'C'), operation_id=request_id,
                         generation=run['generation'], host_id=host_id, session_id=session_id,
                         summary=summary, final_ref=final_ref, outcome=outcome, gaps=gaps,
                         review=review, created_at=now())
            db.execute('INSERT INTO project_conclusions VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                       tuple(json.dumps(value[key], ensure_ascii=False, sort_keys=True) if key in {'gaps', 'review'} else value[key]
                             for key in value))
            if evidence:
                db.execute('INSERT INTO conclusion_evidence VALUES(?,?,?,?)',
                           (value['conclusion_id'], evidence['draft_id'], evidence['basis_digest'],
                            json.dumps(evidence, ensure_ascii=False, sort_keys=True)))
                value['evidence'] = evidence
            if unresolved_summary:
                value['unresolved_challenges'] = unresolved_summary
                if unresolved_total > len(unresolved_summary):
                    value['unresolved_challenges_total'] = unresolved_total
            attempt = db.execute('SELECT * FROM attempts WHERE association_id=? AND ended_at IS NULL',
                                 (association['association_id'],)).fetchone()
            if attempt:
                self._finish_in_tx(db, host_id, session_id, 'finished',
                                   {'reason': 'project-concluded', 'conclusion_id': value['conclusion_id']})
            db.execute("UPDATE workflow_project SET state='complete',updated_at=? WHERE id=1", (value['created_at'],))
            db.execute("UPDATE project SET control='paused'")
            db.execute("UPDATE workflow_sessions SET pause_reason='complete',waiting='[]' WHERE session_id=?", (session_id,))
            self._event(db, 'project.concluded', value)
            return value

        pending_export: dict[str, str] = {}
        result = self._mutate('project.conclude', payload, request_id, work)
        if pending_export:
            from . import artifact_ops
            result = artifact_ops.run_post_commit_export(
                self, request_id, self.root, pending_export['ref'], pending_export['target'], result
            )
        return result
