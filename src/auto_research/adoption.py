"""Typed relation routing and adoption projection over existing immutable facts."""
import hashlib
import json
import re
from datetime import datetime, timezone

from . import frozen_refs
from .errors import ValidationError, ConflictError


class AdoptionStore:
    def _resolve_relate_ref(self, ref: str, *, bare_knowledge: bool = True) -> str:
        canon = frozen_refs.canonicalize_ref(ref)
        if bare_knowledge and isinstance(canon, str) and canon.startswith('knowledge/') and '@' not in canon:
            kid = canon[len('knowledge/'):]
            if re.fullmatch(r'K-\d+', kid):
                with self._read() as db:
                    latest = self._latest_revision(db, kid)
                return f"knowledge/{kid}@{latest['revision']}"
        return canon

    def relate_typed(self, fields, operation, actor):
        from .epistemic import canonical_relation_label
        is_v2 = fields.get('contract_version') == 'r2-v2'
        raw_label = fields.get('label')
        if (not isinstance(raw_label, str) or not raw_label.strip()) and {'obligation_id', 'result'}.issubset(fields):
            raw_label = 'reviews'
        label = canonical_relation_label(raw_label) if is_v2 else raw_label
        if not isinstance(label, str) or not label.strip():
            raise ValidationError('label must be nonempty text')
        canon_source = frozen_refs.canonicalize_ref(fields['source_ref']) if is_v2 else fields['source_ref']
        canon_target = frozen_refs.canonicalize_ref(fields['target_ref']) if is_v2 else fields['target_ref']
        if not isinstance(fields.get('note'), str) or not fields['note'].strip():
            raise ValidationError('Typed relation requires a rationale')
        if is_v2 and isinstance(canon_source, str) and canon_source.startswith('knowledge/') and label in {
            'grounded_in', 'motivated_by', 'answers', 'supersedes', 'complements', 'challenges'
        }:
            revision = fields.get('revision')
            allowed = {'change_kind', 'affected_scope_mode', 'affected_scope', 'execution_refs', 'preserve_sources', 'no_new_evidence'}
            if revision is None:
                if label == 'supersedes':
                    revision = {
                        'change_kind': 'correct',
                        'affected_scope_mode': 'versions',
                        'affected_scope': [],
                    }
                else:
                    revision = {
                        'change_kind': 'reword',
                        'affected_scope_mode': 'none',
                        'affected_scope': [],
                    }
                value = dict(ref=canon_source, changes={}, reason=fields['note'], **revision,
                             _contract_version='r2-v2', _allow_bare_ref=True)
            else:
                if not isinstance(revision, dict) or set(revision) - allowed:
                    raise ValidationError('Typed knowledge relation requires explicit revision fields')
                source = self._resolve_relate_ref(fields['source_ref'])
                value = dict(ref=source, changes={}, reason=fields['note'], preset='custom', **revision,
                             _contract_version='r2-v1')
            if label == 'motivated_by':
                value['_append_motivation'] = canon_target if value.get('_contract_version') == 'r2-v2' else self._resolve_relate_ref(fields['target_ref'])
            else:
                tgt = canon_target if value.get('_contract_version') == 'r2-v2' else self._resolve_relate_ref(fields['target_ref'])
                value['relations'] = [{'type': label, 'target': tgt}]
            return self.revise_knowledge(value, operation, asserted_at=actor)
        source = self._resolve_relate_ref(fields['source_ref']) if is_v2 else fields['source_ref']
        target = self._resolve_relate_ref(fields['target_ref']) if is_v2 else fields['target_ref']
        if label == 'reviews':
            if not {'obligation_id', 'result', 'complete'}.issubset(fields):
                raise ValidationError('reviews requires obligation_id, result and complete')
            if is_v2:
                parsed_src = frozen_refs.parse(source)
                if parsed_src.get('form') == 'publication':
                    from .publication_display import DISPLAY_KIND
                    with self._read() as db:
                        file_items = list(db.execute(
                            "SELECT item_id FROM publication_items WHERE publication_id=? AND kind<>? AND object_kind='file' ORDER BY item_id",
                            (parsed_src['publication_id'], DISPLAY_KIND),
                        ))
                    if len(file_items) == 1:
                        source = f"pub/{parsed_src['publication_id']}#{file_items[0]['item_id']}"
            review = {key: value for key, value in fields.items() if key not in {'label', 'contract_version', 'note', 'input_refs', 'revision'}}
            review['source_ref'] = source
            review['target_ref'] = target
            if is_v2 and isinstance(review.get('evidence_refs'), list):
                review['evidence_refs'] = [
                    self._resolve_relate_ref(r) if isinstance(r, str) else r
                    for r in review['evidence_refs']
                ]
            review['reason'] = fields['note']
            return self.review_link(review, operation, actor)
        if source.startswith('knowledge/') and label in {'grounded_in', 'motivated_by', 'answers', 'supersedes', 'complements', 'challenges'}:
            revision = fields.get('revision')
            allowed = {'change_kind', 'affected_scope_mode', 'affected_scope', 'execution_refs', 'preserve_sources', 'no_new_evidence'}
            if revision is None and is_v2:
                if label == 'supersedes':
                    revision = {
                        'change_kind': 'correct',
                        'affected_scope_mode': 'versions',
                        'affected_scope': [source],
                    }
                else:
                    revision = {
                        'change_kind': 'reword',
                        'affected_scope_mode': 'none',
                        'affected_scope': [],
                    }
                value = dict(ref=source, changes={}, reason=fields['note'], **revision,
                             _contract_version='r2-v2')
            else:
                if not isinstance(revision, dict) or set(revision) - allowed:
                    raise ValidationError('Typed knowledge relation requires explicit revision fields')
                value = dict(ref=source, changes={}, reason=fields['note'], preset='custom', **revision,
                             _contract_version='r2-v1')
            if label == 'motivated_by':
                value['_append_motivation'] = target
            else:
                value['relations'] = [{'type': label, 'target': target}]
            return self.revise_knowledge(value, operation, asserted_at=actor)
        if label not in {'depends_on', 'branches_from', 'revises'}:
            return self.relate(source, target, label, fields['note'], operation, asserted_at=actor, contract_version='r2-v1')
        def work(db):
            self._require_ref(db, source); self._require_ref(db, target)
            if not db.execute('SELECT 1 FROM nodes WHERE node_id=?', (source,)).fetchone():
                raise ValidationError('Typed predecessor source must be a successor node')
            predecessor = self._ref_node_id(db, target)
            if not predecessor or predecessor == source:
                raise ValidationError('Predecessor owner must be unambiguous and distinct')
            if db.execute('SELECT 1 FROM exploration_tasks WHERE node_id=?', (source,)).fetchone() or db.execute('SELECT 1 FROM attempts WHERE node_id=?', (source,)).fetchone():
                raise ConflictError('Cannot change predecessors after node dispatch/work starts')
            if db.execute("SELECT 1 FROM nodes WHERE node_id=? AND status='closed'", (source,)).fetchone():
                raise ConflictError('Cannot change a closed node')
            refs = fields.get('input_refs', [])
            if not isinstance(refs, list) or not all(isinstance(r, str) for r in refs):
                raise ValidationError('input_refs must be fixed material references')
            if is_v2:
                refs = [frozen_refs.canonicalize_ref(r) for r in refs]
            refs = sorted(set([*refs, *([target] if frozen_refs.parse(target).get('publication_id') else [])]))
            if label == 'depends_on' and not refs:
                raise ValidationError('depends_on requires material inputs')
            for ref in refs:
                self._require_ref(db, ref)
                if self._ref_node_id(db, ref) != predecessor:
                    raise ValidationError('Input material is not owned by predecessor')
            visited, queue = set(), [source]
            while queue:
                item = queue.pop()
                if item == predecessor:
                    raise ConflictError('Typed predecessor would create a cycle')
                if item not in visited:
                    visited.add(item)
                    queue.extend(r[0] for r in db.execute('SELECT successor_node_id FROM node_dependencies WHERE predecessor_node_id=?', (item,)))
            existing = db.execute('SELECT * FROM node_dependencies WHERE predecessor_node_id=? AND successor_node_id=? AND relation_type=?', (predecessor, source, label)).fetchone()
            if existing:
                if json.loads(existing['input_refs']) != refs or existing['rationale'] != fields['note']:
                    raise ConflictError('Existing predecessor declaration differs')
                return {**dict(existing), 'input_refs': refs, 'deduplicated': True}
            value = dict(dependency_id=self._next(db, 'dependency', 'D'), predecessor_node_id=predecessor,
                successor_node_id=source, relation_type=label, rationale=fields['note'], input_refs=refs,
                scheduling=label == 'depends_on', created_at=datetime.now(timezone.utc).isoformat())
            db.execute('INSERT INTO node_dependencies VALUES(?,?,?,?,?,?,?,?)',
                (*[value[k] for k in ('dependency_id', 'predecessor_node_id', 'successor_node_id', 'relation_type', 'rationale')], json.dumps(refs), int(value['scheduling']), value['created_at']))
            self._event(db, 'dependency.created', {**value, 'asserted_at': actor})
            return value
        return self._mutate('relate.typed', {**fields, 'source_ref': source, 'target_ref': target, 'label': label}, operation, work)

    def adoptions(self, *, node_id=None, cursor=None, limit=50):
        with self._read() as db:
            project = self._project(db)['project_id']
            if cursor:
                if cursor['project_id']!=project or (node_id is not None and node_id!=cursor['node_id']):
                    raise ValidationError('read_view_changed: adoption cursor scope differs')
                node_id = cursor['node_id']
            values = {}
            def add(node,attempt,ref,relation,purpose,origin):
                if node_id is not None and node!=node_id: return
                key=(node,attempt,ref,relation,purpose)
                values.setdefault(key,dict(node_id=node,attempt_id=attempt,source_ref=ref,relation_type=relation,
                                          purpose=purpose,origins=[]))['origins'].append(origin)
            for row in db.execute('SELECT * FROM nodes ORDER BY rowid'):
                for ref in json.loads(row['inputs']):
                    add(row['node_id'],None,ref,'adopts','proposal_input',{'kind':'proposal','ref':row['node_id']})
            for row in db.execute('SELECT * FROM material_consumptions ORDER BY rowid'):
                add(row['node_id'],row['attempt_id'],row['source_ref'],row['relation_type'],row['use_text'],{'kind':'explicit','ref':row['consumption_id']})
            for row in db.execute('SELECT * FROM node_dependencies ORDER BY rowid'):
                for ref in json.loads(row['input_refs']):
                    add(row['successor_node_id'],None,ref,'adopts','dependency_input',{'kind':'dependency','ref':row['dependency_id']})
            for row in db.execute('SELECT e.node_id,r.* FROM knowledge_revisions r JOIN knowledge_entries e USING(knowledge_id) ORDER BY r.rowid'):
                asserted = json.loads(row['asserted_at'] or '{}') or {}
                attempts = list(db.execute('''SELECT t.attempt_id FROM attempts t JOIN associations a USING(association_id)
                    WHERE a.host_id=? AND a.session_id=? AND t.node_id IS ? AND t.started_at<=?
                    AND (t.ended_at IS NULL OR t.ended_at>=?)''',
                    (asserted.get('host_id'),asserted.get('session_id'),row['node_id'],row['created_at'],row['created_at'])))
                attempt=attempts[0][0] if len(attempts)==1 else None
                for name,purpose in (('evidence_refs','evidence'),('dependencies','grounded_in')):
                    for ref in json.loads(row[name]):
                        add(row['node_id'],attempt,ref,'supports',purpose,{'kind':'derived','ref':f"knowledge/{row['knowledge_id']}@{row['revision']}"})
            items=sorted(values.values(),key=lambda value:json.dumps(value,sort_keys=True))
            fingerprint=hashlib.sha256(json.dumps(items,sort_keys=True).encode()).hexdigest()
            if cursor and cursor['fingerprint']!=fingerprint:
                raise ValidationError('read_view_changed: adoption projection changed')
            offset=cursor['offset'] if cursor else 0
            if type(offset) is not int or offset<0:
                raise ValidationError('Adoption cursor offset must be a nonnegative integer')
            limit=max(1,min(int(limit),200))
            return {'items':items[offset:offset+limit],'total':len(items),'cursor':
                dict(project_id=project,node_id=node_id,offset=offset+limit,fingerprint=fingerprint)
                if offset+limit<len(items) else None}
