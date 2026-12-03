"""Durable limits for mediated autonomous dispatch; external work stays unmetered."""
import json
import math
import hashlib
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

from .errors import ValidationError, BudgetError, ConflictError, ResearchControlError, ResearchExecutionUnverified

LIMITS = {'max_session_turns','max_total_nodes','max_wall_seconds','max_tokens','max_cost',
          'shared_work_budget', 'resource_capacities'}
SOURCE_ALGORITHM = 'source-worker-v1'
RESUMABLE_SESSION_PAUSES = {'project', 'project_wait', 'cold', 'native_stop', 'fault', 'no_progress', 'budget', 'awaiting_user'}


def shell_intent_id(host, session, call_id):
    return 'native-shell:' + hashlib.sha256(json.dumps([host, session, call_id]).encode()).hexdigest()


def pending_shells(db, host, session, generation):
    return list(db.execute("SELECT * FROM workflow_intents WHERE kind='native_shell' AND session_id=? "
                           "AND state IN ('starting','running','unverified') "
                           "AND json_extract(details,'$.host')=? AND json_extract(details,'$.generation')=? "
                           "ORDER BY rowid", (session, host, generation)))


def mark_shell_unverified(store, db, row):
    """Keep execution uncertainty and its operator recovery entry atomic."""
    details = json.loads(row['details'])
    db.execute("UPDATE workflow_intents SET state='unverified',updated_at=? WHERE intent_id=?",
               (timestamp(), row['intent_id']))
    db.execute("UPDATE exploration_tasks SET state='unverified',error=?,updated_at=? "
               "WHERE task_id=? AND state IN ('starting','running','waiting')",
               ('shell exit not verified', timestamp(), details['task_id']))
    store.notify_in_transaction(db, row['session_id'], {
        'task_id': details['task_id'], 'kind': 'paused', 'key': 'shell-unverified:' + details['call_id'],
        'summary': '执行退出待核实；检查外部进程后使用 /research recover task ' + details['task_id'] + ' <核实说明>。'})
    return details


def controller_phase(db):
    row = db.execute("SELECT state FROM workflow_intents WHERE intent_id='controller-owner:v1' AND kind='controller_owner'").fetchone()
    return row['state'] if row else 'unrecorded'


def require_new_work(db, host, session, *, manual=False, waiting=False, role=None):
    """Check authorization in the same transaction that creates new work."""
    run = db.execute('SELECT state,control_revision FROM workflow_project WHERE id=1').fetchone()
    actor = db.execute('SELECT role,pause_reason,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                       (host, session)).fetchone()
    if not actor or actor['detached'] or (role and actor['role'] != role):
        raise ValidationError('The current session is not authorized for this operation')
    allowed_states = {'running', 'manual'} if manual else {'running'}
    allowed_pauses = {None, 'wait'} if waiting else {None}
    if not run or run['state'] not in allowed_states or actor['pause_reason'] not in allowed_pauses:
        raise ResearchControlError(run['state'] if run else None, actor['pause_reason'],
                                   run['control_revision'] if run else None, controller_phase(db))
    return actor


def require_model_drain(db, host, session, execution_token):
    """Only an authenticated in-flight node turn may write during soft pause."""
    actor = db.execute('SELECT role,pause_reason,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                       (host, session)).fetchone()
    if not actor or actor['detached'] or actor['role'] != 'node_core':
        return
    run = db.execute('SELECT state,generation,control_revision FROM workflow_project WHERE id=1').fetchone()
    unknown = db.execute("SELECT task_id FROM exploration_tasks WHERE session_id=? AND state='unverified' LIMIT 1", (session,)).fetchone()
    if unknown:
        raise ResearchExecutionUnverified(run['state'], run['control_revision'], unknown['task_id'],
                                          actor['pause_reason'], controller_phase(db))
    if run['state'] == 'manual' or (run['state'] == 'running' and actor['pause_reason'] in {None, 'finished', 'segment_complete'}):
        return
    if run['state'] == 'paused' and actor['pause_reason'] in {None, 'project'} and execution_token:
        row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='execution_start' AND session_id=?",
                         ('execution-start:' + execution_token, session)).fetchone()
        details = json.loads(row['details']) if row else {}
        task = db.execute("SELECT 1 FROM exploration_tasks WHERE session_id=? AND generation=? AND state IN ('starting','running','waiting')", (session, run['generation'])).fetchone()
        if (row and row['state'] == 'open' and details.get('host') == host and details.get('generation') == run['generation']
                and not details.get('ambiguous') and details.get('reservation_id') and details.get('message_id') and task):
            return
    raise ResearchControlError(run['state'], actor['pause_reason'], run['control_revision'], controller_phase(db))


def source_owner(db,host,session):
    row=db.execute("""SELECT w.cwd,w.node_id,t.attempt_id,p.generation FROM workflow_sessions w
        JOIN workflow_project p ON p.id=1
        LEFT JOIN associations a ON a.host_id=w.host_id AND a.session_id=w.session_id AND a.ended_at IS NULL
        LEFT JOIN attempts t ON t.association_id=a.association_id AND t.ended_at IS NULL
        WHERE w.host_id=? AND w.session_id=? AND w.detached=0 AND w.role='node_core'""",(host,session)).fetchone()
    return dict(row) if row else None


def source_digest(db, host, session, snapshot):
    if snapshot is None:
        return None
    if not isinstance(snapshot,dict) or not isinstance(snapshot.get('owner'),dict):
        raise ValidationError('Invalid host source snapshot')
    digest=snapshot.get('digest')
    if digest is not None and (not isinstance(digest,str) or len(digest)!=64 or any(c not in '0123456789abcdef' for c in digest)):
        raise ValidationError('Invalid host source digest')
    return digest if snapshot.get('algorithm')==SOURCE_ALGORITHM and source_owner(db,host,session)==snapshot['owner'] else None


def source_identity(snapshot):
    return hashlib.sha256(json.dumps(snapshot['owner'],sort_keys=True).encode()).hexdigest()


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def owner(db, host, session):
    row = db.execute('SELECT * FROM workflow_sessions WHERE host_id=? AND session_id=? AND detached=0', (host,session)).fetchone()
    if not row:
        raise ValidationError('Runtime session is not associated')
    attempt = db.execute('''SELECT t.node_id FROM attempts t JOIN associations a USING(association_id)
        WHERE a.host_id=? AND a.session_id=? AND a.ended_at IS NULL AND t.ended_at IS NULL''', (host,session)).fetchone()
    node = attempt[0] if attempt and attempt[0] else row['node_id']
    return 'node:' + node if node else 'project'


def start(store, db, gen, at):
    limits = store._project(db)['config'].get('runtime_budget', {})
    seconds = limits.get('max_wall_seconds')
    deadline = (datetime.fromisoformat(at) + timedelta(seconds=seconds)).isoformat() if seconds else None
    db.execute('INSERT OR IGNORE INTO runtime_budgets VALUES(?,?,?,?,?)', (gen,json.dumps(limits),at,deadline,at))


def _budget_phase(
    limits,
    *,
    expired,
    reason,
    remaining_wall_seconds,
    turns,
    tokens_observed,
    cost_observed,
):
    """Derive advisory budget phase ('normal' | 'wind_down' | 'exhausted') from existing limits."""
    if expired or reason is not None:
        return 'exhausted', ([reason] if reason else ['wall_clock']), 0.0
    reasons: list[str] = []
    pcts: list[float] = []
    max_wall = limits.get('max_wall_seconds')
    if max_wall and remaining_wall_seconds is not None:
        pcts.append(max(0.0, min(100.0, round(100.0 * remaining_wall_seconds / max_wall, 1))))
        reserve_s = min(600, min(max(1, max_wall // 2), max(60, int(0.20 * max_wall))))
        if remaining_wall_seconds <= reserve_s:
            reasons.append('wall_clock')
    for key, used, label in (
        ('max_tokens', tokens_observed, 'tokens_observed'),
        ('max_cost', cost_observed, 'cost_observed'),
        ('max_session_turns', turns, 'session_turns'),
    ):
        cap = limits.get(key)
        if cap and used is not None:
            rem_pct = max(0.0, min(100.0, round(100.0 * (cap - used) / cap, 1)))
            pcts.append(rem_pct)
            if rem_pct <= 20.0:
                reasons.append(label)
    min_pct = min(pcts) if pcts else None
    return ('wind_down' if reasons else 'normal'), reasons, min_pct


def view(store, db, host, session):
    row = db.execute('SELECT generation,state FROM workflow_project WHERE id=1').fetchone()
    gen = row['generation'] if row else 0
    stored = db.execute('SELECT * FROM runtime_budgets WHERE generation=?', (gen,)).fetchone()
    limits = json.loads(stored['limits']) if stored else store._project(db)['config'].get('runtime_budget', {})
    scope_owner = owner(db,host,session)
    turns = db.execute("SELECT COUNT(*) FROM runtime_budget_reservations WHERE generation=? AND kind='turn' AND owner=? AND state!='not_sent'", (gen,scope_owner)).fetchone()[0]
    unconfirmed = db.execute("SELECT COUNT(*) FROM runtime_budget_reservations WHERE generation=? AND kind='turn' AND owner=? AND state='reserved'", (gen,scope_owner)).fetchone()[0]
    nodes = db.execute('SELECT COUNT(*) FROM nodes').fetchone()[0]
    usage = list(db.execute("SELECT purpose,amount,completeness,details FROM usage_observations WHERE json_extract(details,'$.generation')=?", (gen,)))
    tokens = [r['amount'] for r in usage if r['amount'] is not None]
    costs = [json.loads(r['details'])['cost'] for r in usage if json.loads(r['details']).get('cost') is not None]
    input_uncached = 0
    output_gen = 0
    cache_read = 0
    cache_write = 0
    compaction_tokens = 0
    unknown_aux_count = 0
    for r in usage:
        d = json.loads(r['details'])
        t = d.get('tokens')
        if isinstance(t, dict):
            u_in = int(t.get('input') or 0)
            u_out = int(t.get('output') or 0) + int(t.get('reasoning') or 0)
            c_obj = t.get('cache') if isinstance(t.get('cache'), dict) else {}
            u_cr = int(c_obj.get('read') or 0)
            u_cw = int(c_obj.get('write') or 0)
            input_uncached += u_in
            output_gen += u_out
            cache_read += u_cr
            cache_write += u_cw
            if r['purpose'] == 'compaction' or d.get('source_kind') == 'compaction':
                compaction_tokens += u_in + u_out + u_cr + u_cw
        elif r['amount'] is None and r['purpose'] not in {'conversation', 'tool_execution'}:
            unknown_aux_count += 1
    remaining_wall_seconds = None
    if stored and stored['deadline_at']:
        try:
            delta_s = (datetime.fromisoformat(stored['deadline_at']) - datetime.now(timezone.utc)).total_seconds()
            remaining_wall_seconds = max(0, int(delta_s))
        except ValueError:
            remaining_wall_seconds = None
    expired = bool(stored and stored['deadline_at'] and timestamp() >= stored['deadline_at'])
    tokens_total = sum(tokens) if tokens else None
    cost_total = sum(costs) if costs else None
    reason = ('wall_clock' if expired else
              'session_turns' if limits.get('max_session_turns') is not None and turns >= limits['max_session_turns'] else
              'tokens_observed' if tokens_total is not None and limits.get('max_tokens') is not None and tokens_total >= limits['max_tokens'] else
              'cost_observed' if cost_total is not None and limits.get('max_cost') is not None and cost_total >= limits['max_cost'] else None)
    phase, wind_down_reasons, remaining_pct = _budget_phase(
        limits,
        expired=expired,
        reason=reason,
        remaining_wall_seconds=remaining_wall_seconds,
        turns=turns,
        tokens_observed=tokens_total,
        cost_observed=cost_total,
    )
    return {'generation':gen,'scope_owner':scope_owner,'limits':limits,'turns':turns,'total_nodes':nodes,
            'turns_accounting':'reserved autonomous requests; uncertain dispatch is not refunded',
            'unconfirmed_reservations':unconfirmed,
            'deadline_at':stored['deadline_at'] if stored else None, 'remaining_wall_seconds':remaining_wall_seconds,
            'expired':expired,'reason':reason,
            'phase':phase,'wind_down_reasons':wind_down_reasons,'remaining_pct':remaining_pct,
            'tokens_observed':tokens_total,'cost_observed':cost_total,
            'usage_breakdown':{
                'input_uncached':input_uncached,'output_gen':output_gen,
                'cache_read':cache_read,'cache_write':cache_write,
                'compaction_tokens':compaction_tokens,'unknown_aux_count':unknown_aux_count,
            },
            'usage_coverage':'observed_subset','scope':'plugin autonomous dispatch; external processes unmetered',
            'exploration': exploration_budget_view(store, db),
            'run_state':row['state'] if row else None}


def check_node(store, db):
    limit = store._project(db)['config'].get('runtime_budget', {}).get('max_total_nodes')
    if limit is not None and db.execute('SELECT COUNT(*) FROM nodes').fetchone()[0] >= limit:
        raise BudgetError('Project total-node limit reached; explicit budget change required')


def publication_materials(db, publication):
    return [tuple(row) for row in db.execute('''SELECT kind,content,object_version,object_kind,source_path,knowledge_refs
        FROM publication_items WHERE publication_id=? ORDER BY kind,content,object_version,object_kind,source_path,knowledge_refs''',(publication,))]


def _resource_requirements(value):
    if not isinstance(value, dict) or any(
            not isinstance(name, str) or not name.strip() or len(name) > 200
            or type(amount) is not int or amount <= 0 for name, amount in value.items()):
        raise ValidationError('Resources must map nonempty names to positive integer units')
    return value


def _allocations_available(db):
    return db.execute('PRAGMA user_version').fetchone()[0] >= 16


def exploration_budget_view(store, db):
    """Planned work units and resource leases, never inferred actual expenditure."""
    if not _allocations_available(db):
        return {'available': False, 'semantics': 'legacy'}
    generation = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()[0]
    limits = store._project(db)['config'].get('runtime_budget', {})
    rows = list(db.execute('SELECT a.*,r.state,r.generation FROM exploration_allocations a '
                          'JOIN runtime_budget_reservations r USING(reservation_id) '
                          'WHERE r.generation=? ORDER BY a.rowid', (generation,)))
    allocations = []
    for row in rows:
        item = dict(row)
        item['resources'] = json.loads(item['resources'])
        item['actual_usage_status'] = 'unknown' if item['actual_usage'] is None else 'observed'
        allocations.append(item)
    by_scope = {}
    for item in allocations:
        totals = by_scope.setdefault(item['scope_id'], {'allocated': 0, 'reserved': 0, 'committed': 0,
                                                       'released': 0, 'work_items': 0, 'actual_usage': None})
        totals['work_items'] += 1
        if item['state'] != 'released':
            totals['allocated'] += item['amount']
        if item['state'] in {'reserved', 'committed', 'released'}:
            totals[item['state']] += item['amount']
    held = list(db.execute("SELECT a.intent_id,a.task_id,a.resources,a.resource_state,r.generation,t.state task_state "
        "FROM exploration_allocations a JOIN runtime_budget_reservations r USING(reservation_id) "
        "LEFT JOIN exploration_tasks t ON t.task_id=a.task_id WHERE a.resource_state IN ('held','uncertain') "
        "ORDER BY a.rowid"))
    resource_usage = {}
    leases = []
    for row in held:
        item = dict(row)
        item['resources'] = json.loads(item['resources'])
        if not item['resources']:
            continue  # Also hide empty leases written by an earlier E3 build.
        leases.append(item)
        for name, amount in item['resources'].items():
            resource_usage[name] = resource_usage.get(name, 0) + amount
    return {'available': True, 'unit': 'work_units', 'limit': limits.get('shared_work_budget'),
            'allocated': sum(item['amount'] for item in allocations if item['state'] != 'released'),
            'reserved': sum(item['amount'] for item in allocations if item['state'] == 'reserved'),
            'committed': sum(item['amount'] for item in allocations if item['state'] == 'committed'),
            'released': sum(item['amount'] for item in allocations if item['state'] == 'released'),
            'actual_usage': None, 'actual_usage_status': 'unknown',
            'accounting': 'planned work allocations; actual tokens/cost remain separate observations',
            'allocations': allocations, 'by_scope': by_scope,
            'resource_capacities': limits.get('resource_capacities') or {},
            'resources_held': resource_usage, 'resource_leases': leases,
            'resource_coverage': 'declared managed work; external exit requires operator verification'}


def reserve_exploration_work(store, db, intent_id, details):
    """Reserve one shared work item in the caller's decision transaction."""
    if not _allocations_available(db):
        return {'available': False, 'semantics': 'legacy'}
    work = details['next_work']
    amount = work.get('budget_amount', 1)
    if type(amount) not in {int, float} or not math.isfinite(amount) or amount <= 0:
        raise ValidationError('budget_amount must be a finite positive number of work units')
    resources = _resource_requirements(work.get('resources', {}))
    limits = store._project(db)['config'].get('runtime_budget', {})
    capacities = limits.get('resource_capacities') or {}
    for name, requested in resources.items():
        if name not in capacities or requested > capacities[name]:
            raise ValidationError(f'Resource {name} needs an explicit sufficient capacity')
    existing = db.execute('SELECT a.*,r.state,r.generation FROM exploration_allocations a '
                          'JOIN runtime_budget_reservations r USING(reservation_id) WHERE intent_id=?',
                          (intent_id,)).fetchone()
    if existing:
        if (existing['amount'] != amount or json.loads(existing['resources']) != resources
                or existing['generation'] != details['generation'] or existing['scope_id'] != details['scope_id']):
            raise ConflictError('Exploration work allocation identity changed')
        return dict(existing)
    used = db.execute("SELECT COALESCE(SUM(a.amount),0) FROM exploration_allocations a "
                      "JOIN runtime_budget_reservations r USING(reservation_id) "
                      "WHERE r.generation=? AND r.state!='released'", (details['generation'],)).fetchone()[0]
    limit = limits.get('shared_work_budget')
    if limit is not None and used + amount > limit:
        raise BudgetError(f'Shared exploration work budget exceeded: allocated={used}, requested={amount}, limit={limit}')
    reservation = 'exploration-budget:' + hashlib.sha256(intent_id.encode()).hexdigest()[:32]
    db.execute('INSERT INTO runtime_budget_reservations VALUES(?,?,?,?,?,?,?,?)',
               (reservation, details['generation'], 'exploration_work', None, 'project', intent_id,
                'reserved', timestamp()))
    db.execute('INSERT INTO exploration_allocations VALUES(?,?,?,?,?,?,?,?,?,?)',
               (reservation, intent_id, details['scope_id'], None, amount, 'work_units',
                json.dumps(resources, sort_keys=True), 'unclaimed', None, timestamp()))
    return {'reservation_id': reservation, 'intent_id': intent_id, 'amount': amount,
            'unit': 'work_units', 'state': 'reserved', 'actual_usage': None}


def materialize_exploration_work(store, db, intent_id, task_id):
    if not _allocations_available(db):
        return
    row = db.execute('SELECT reservation_id,task_id FROM exploration_allocations WHERE intent_id=?',
                     (intent_id,)).fetchone()
    if not row:
        return
    if row['task_id'] and row['task_id'] != task_id:
        raise ConflictError('Exploration allocation already belongs to another task')
    db.execute('UPDATE exploration_allocations SET task_id=?,updated_at=? WHERE intent_id=?',
               (task_id, timestamp(), intent_id))
    db.execute("UPDATE runtime_budget_reservations SET state='committed' WHERE reservation_id=? AND state='reserved'",
               (row['reservation_id'],))


def release_exploration_work(store, db, intent_id):
    """Release only work with no host submission, not completed/uncertain usage."""
    if not _allocations_available(db):
        return {'released': False, 'reason': 'legacy'}
    row = db.execute('SELECT * FROM exploration_allocations WHERE intent_id=?', (intent_id,)).fetchone()
    if not row:
        return {'released': False, 'reason': 'no_allocation'}
    if row['task_id']:
        task = db.execute('SELECT state FROM exploration_tasks WHERE task_id=?', (row['task_id'],)).fetchone()
        submitted = db.execute("SELECT 1 FROM workflow_intents WHERE kind='node_launch' "
            "AND json_extract(details,'$.task_id')=? AND state!='not_sent' LIMIT 1", (row['task_id'],)).fetchone()
        if not task or task['state'] not in {'queued', 'cancelled'} or submitted:
            return {'released': False, 'reason': 'work_may_have_started'}
    db.execute("UPDATE runtime_budget_reservations SET state='released' WHERE reservation_id=?", (row['reservation_id'],))
    db.execute("UPDATE exploration_allocations SET resource_state='released',updated_at=? WHERE intent_id=?",
               (timestamp(), intent_id))
    return {'released': True, 'reservation_id': row['reservation_id']}


def _release_task_resources(db, task_id):
    if _allocations_available(db):
        db.execute("UPDATE exploration_allocations SET resource_state='released',updated_at=? WHERE task_id=?",
                   (timestamp(), task_id))


def claim_exploration_resources(store, db, task_id):
    if not _allocations_available(db):
        return {'allowed': True, 'exploration': False}
    row = db.execute('SELECT * FROM exploration_allocations WHERE task_id=?', (task_id,)).fetchone()
    if not row:
        return {'allowed': True, 'exploration': False}
    requested = json.loads(row['resources'])
    if not requested:
        _release_task_resources(db, task_id)
        return {'allowed': True, 'exploration': True, 'resources': {}}
    if row['resource_state'] in {'held', 'uncertain'}:
        return {'allowed': True, 'exploration': True, 'resources': requested}
    capacities = store._project(db)['config'].get('runtime_budget', {}).get('resource_capacities') or {}
    occupied = {}
    for lease in db.execute("SELECT resources FROM exploration_allocations WHERE resource_state IN ('held','uncertain')"):
        for name, amount in json.loads(lease['resources']).items():
            occupied[name] = occupied.get(name, 0) + amount
    missing = {name: {'requested': amount, 'held': occupied.get(name, 0), 'capacity': capacities.get(name)}
               for name, amount in requested.items()
               if name not in capacities or occupied.get(name, 0) + amount > capacities[name]}
    if missing:
        blockers = []
        for lease in db.execute("SELECT a.task_id,a.resources,a.resource_state,t.state task_state "
                "FROM exploration_allocations a LEFT JOIN exploration_tasks t USING(task_id) "
                "WHERE a.resource_state IN ('held','uncertain') ORDER BY a.rowid"):
            shared = {name: amount for name, amount in json.loads(lease['resources']).items() if name in missing}
            if shared:
                blockers.append({'task_id': lease['task_id'], 'state': lease['resource_state'],
                                 'task_state': lease['task_state'], 'resources': shared})
        current_main = db.execute('SELECT main_session_id FROM workflow_project WHERE id=1').fetchone()[0]
        body = {'kind': 'resource_wait', 'task_id': task_id, 'resources': missing, 'blockers': blockers,
                'recovery_commands': [f"/research recover resource {item['task_id']} <外部进程退出核实原因>"
                    for item in blockers if item['task_state'] in {'finished', 'failed', 'cancelled'}]}
        notice = 'resource-wait:' + hashlib.sha256(json.dumps([current_main, body], sort_keys=True).encode()).hexdigest()[:24]
        # Reuse the existing durable delivery protocol. A repeated scheduler
        # claim (including after restart) must not produce another message.
        db.execute('INSERT OR IGNORE INTO workflow_notifications VALUES(?,?,?,?,?,?,?,?)',
                   (notice, task_id, current_main, 'resource_wait', None,
                    json.dumps(body, sort_keys=True), 'pending', timestamp()))
        return {'allowed': False, 'reason': 'waiting_resource', 'state': 'queued', 'resources': missing,
                'blockers': blockers, 'notification_id': notice}
    db.execute("UPDATE exploration_allocations SET resource_state='held',updated_at=? WHERE reservation_id=?",
               (timestamp(), row['reservation_id']))
    return {'allowed': True, 'exploration': True, 'resources': requested}


class RuntimeStore:
    def runtime_turn_not_sent(self, host, session, message_id, operation):
        """Revoke a standalone nudge only with the host's pre-API not-sent proof."""
        if not isinstance(message_id, str) or not message_id.startswith('msg_') or len(message_id) > 256:
            raise ValidationError('A bounded host message ID is required')

        def work(db):
            self._association(db, host, session)
            row = db.execute("SELECT * FROM workflow_intents WHERE kind='turn_authorization' AND session_id=? "
                             "AND json_extract(details,'$.host')=? AND json_extract(details,'$.message_id')=? ORDER BY rowid DESC LIMIT 1",
                             (session, host, message_id)).fetchone()
            if not row:
                return {'refunded': False, 'reason': 'no_reservation'}
            details = json.loads(row['details'])
            rid = details['reservation_id']
            reserved = db.execute('SELECT state FROM runtime_budget_reservations WHERE reservation_id=?', (rid,)).fetchone()
            if reserved and reserved['state'] == 'not_sent' and row['state'] == 'revoked':
                return {'refunded': True}
            if not reserved or reserved['state'] != 'reserved' or row['state'] != 'issued':
                raise ConflictError('Turn may have started; cannot declare it unsent')
            db.execute("UPDATE workflow_intents SET state='revoked',updated_at=? WHERE intent_id=?", (timestamp(), row['intent_id']))
            db.execute("UPDATE runtime_budget_reservations SET state='not_sent' WHERE reservation_id=?", (rid,))
            self._event(db, 'runtime.turn_not_sent', {'session': session, 'message_id': message_id, 'reservation_id': rid})
            return {'refunded': True}
        return self._mutate('runtime.turn_not_sent', dict(host=host, session=session, message_id=message_id), operation, work)

    def runtime_outbound_not_sent(self, host, session, intent_id, stage, reason, operation):
        """Host-only proof that its API was never invoked; never infer from an RPC error."""
        if stage not in {'create', 'synthetic'} or not isinstance(reason, str) or not reason.strip():
            raise ValidationError('A pre-submission stage and reason are required')
        payload = dict(host=host, session=session, intent_id=intent_id, stage=stage, reason=reason[:2000])

        def work(db):
            self._association(db, host, session)
            row = db.execute('SELECT * FROM workflow_intents WHERE intent_id=? AND session_id=?', (intent_id, session)).fetchone()
            if not row or row['kind'] not in {'node_launch', 'specialist_launch', 'notification_delivery', 'notification_wake'}:
                raise ConflictError('Outbound intent does not belong to this session')
            details = json.loads(row['details'])
            if (row['kind'] != 'specialist_launch' and details.get('host') != host
                    or row['kind'] == 'specialist_launch' and details.get('parent') != session):
                raise ConflictError('Outbound host does not match')
            allowed = {'claimed', 'creating', 'prepared'} if stage == 'create' else {'claimed', 'created', 'ready', 'bound', 'sending', 'submitting'}
            if row['state'] not in allowed:
                raise ConflictError('Outbound stage changed; cannot declare it unsent')
            if stage == 'synthetic' and row['state'] == 'claimed' and not details.get('reuse'):
                raise ConflictError('A new session has not been confirmed')
            if row['kind'] in {'notification_delivery', 'notification_wake'} and stage != 'synthetic':
                raise ConflictError('Notifications do not create sessions')
            rid = details.get('reservation_id')
            if row['kind'] == 'notification_wake':
                auth = db.execute("SELECT details FROM workflow_intents WHERE kind='turn_authorization' AND json_extract(details,'$.message_id')=? ORDER BY rowid DESC LIMIT 1",
                                  (details['message_id'],)).fetchone()
                rid = json.loads(auth['details'])['reservation_id'] if auth else None
            if rid:
                auth = db.execute('SELECT state FROM workflow_intents WHERE intent_id=?', ('turn-authorization:' + rid,)).fetchone()
                reservation = db.execute('SELECT state FROM runtime_budget_reservations WHERE reservation_id=?', (rid,)).fetchone()
                if not auth or auth['state'] != 'issued' or not reservation or reservation['state'] != 'reserved':
                    raise ConflictError('Execution may have started; cannot refund this submission')
            paused = False
            if row['kind'] == 'node_launch':
                task = db.execute('SELECT * FROM exploration_tasks WHERE task_id=?', (details['task_id'],)).fetchone()
                latest = db.execute("SELECT intent_id FROM workflow_intents WHERE kind='node_launch' AND json_extract(details,'$.task_id')=? ORDER BY rowid DESC LIMIT 1", (details['task_id'],)).fetchone()
                if not task or task['state'] != 'starting' or task['session_id'] != details['session_id'] or latest['intent_id'] != intent_id:
                    raise ConflictError('Task changed; preserve the current recovery state')
                db.execute("UPDATE exploration_tasks SET state='queued',error=?,updated_at=? WHERE task_id=?", (reason[:2000], timestamp(), details['task_id']))
                _release_task_resources(db, details['task_id'])
                recent = list(db.execute("SELECT state FROM workflow_intents WHERE kind='node_launch' AND json_extract(details,'$.task_id')=? AND intent_id!=? ORDER BY rowid DESC LIMIT 2",
                                         (details['task_id'], intent_id)))
                paused = len(recent) == 2 and all(item['state'] == 'not_sent' for item in recent)
                if paused:
                    db.execute("UPDATE workflow_sessions SET pause_reason='fault' WHERE host_id=? AND session_id=?", (host, session))
            elif row['kind'] == 'specialist_launch':
                task = db.execute('SELECT state FROM specialist_tasks WHERE task_id=?', (details['task_id'],)).fetchone()
                if not task or task['state'] not in {'starting', 'running'}:
                    raise ConflictError('Specialist changed; preserve its recovery state')
                db.execute("UPDATE specialist_tasks SET state='incomplete',exit_verified=1,error=?,updated_at=? WHERE task_id=?", (reason[:2000], timestamp(), details['task_id']))
            if rid:
                db.execute("UPDATE workflow_intents SET state='revoked',updated_at=? WHERE intent_id=?", (timestamp(), 'turn-authorization:' + rid))
                db.execute("UPDATE runtime_budget_reservations SET state='not_sent' WHERE reservation_id=?", (rid,))
            state = 'retryable' if row['kind'] in {'notification_delivery', 'notification_wake'} else 'not_sent'
            db.execute('UPDATE workflow_intents SET state=?,updated_at=? WHERE intent_id=?', (state, timestamp(), intent_id))
            self._event(db, 'runtime.outbound_not_sent', {**payload, 'reservation_id': rid})
            return {'rolled_back': True, 'state': state, 'paused': paused}
        return self._mutate('runtime.outbound_not_sent', payload, operation, work)

    def runtime_unverified(self, host, session):
        with self._read() as db:
            self._association(db, host, session)
            return {'tasks': db.execute("SELECT COUNT(*) FROM exploration_tasks WHERE state='unverified'").fetchone()[0],
                    'specialists': db.execute("SELECT COUNT(*) FROM specialist_tasks WHERE state='unverified'").fetchone()[0]}

    def runtime_execution_start(self, host, session, execution_token, operation, event_seq=None, ambiguous=False):
        if not isinstance(execution_token, str) or not execution_token:
            raise ValidationError('Execution token is required')
        if event_seq is not None and (not isinstance(event_seq, int) or isinstance(event_seq, bool) or event_seq < 0):
            raise ValidationError('Invalid native event sequence')
        payload = dict(host=host, session=session, execution_token=execution_token, event_seq=event_seq, ambiguous=bool(ambiguous))

        def work(db):
            self._association(db, host, session)
            run = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            db.execute("UPDATE workflow_intents SET state='superseded',updated_at=? WHERE kind='execution_start' AND session_id=? AND state='open'", (timestamp(), session))
            details = {**payload, 'generation': run['generation']}
            db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                       ('execution-start:' + execution_token, 'execution_start', session, 'open', json.dumps(details, sort_keys=True), timestamp()))
            return {'execution_token': execution_token, 'state': 'open'}
        return self._mutate('runtime.execution_start', payload, operation, work)

    def runtime_execution_bind(self, host, session, execution_token, message_id, operation, event_seq=None, transcript_witness=False):
        if event_seq is not None and (not isinstance(event_seq, int) or isinstance(event_seq, bool) or event_seq < 0):
            raise ValidationError('Invalid native event sequence')
        if not isinstance(transcript_witness, bool) or transcript_witness and event_seq is not None:
            raise ValidationError('Transcript binding must not supply a delivery event sequence')
        if transcript_witness:
            if not isinstance(message_id, str) or not message_id.startswith('msg_') or len(message_id) > 256:
                raise ValidationError('A valid transcript shell message ID is required')
            from .controller import CURRENT_MODEL_CALL
            if CURRENT_MODEL_CALL.get():
                raise ValidationError('Transcript binding is host-only')
        payload = dict(host=host, session=session, execution_token=execution_token, message_id=message_id, event_seq=event_seq)
        if transcript_witness:
            payload['transcript_witness'] = True

        def work(db):
            start = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='execution_start' AND session_id=? AND state='open'",
                               ('execution-start:' + execution_token, session)).fetchone()
            if not start:
                return {'matched': False}
            details = json.loads(start['details'])
            if details['host'] != host:
                return {'matched': False}
            if details.get('message_id') == message_id:
                return {'matched': True, 'execution_token': execution_token}
            previous_end = db.execute("SELECT MAX(CAST(json_extract(details,'$.event_seq') AS INTEGER)) FROM workflow_intents WHERE kind='execution_terminal' AND session_id=? AND json_extract(details,'$.host')=? AND json_extract(details,'$.event_seq') IS NOT NULL", (session, host)).fetchone()[0]
            if transcript_witness:
                run = db.execute('SELECT state,generation FROM workflow_project WHERE id=1').fetchone()
                actor = db.execute('SELECT role,pause_reason,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                                   (host, session)).fetchone()
                witness = db.execute("SELECT 1 FROM workflow_intents i JOIN exploration_tasks t "
                    "ON t.task_id=json_extract(i.details,'$.task_id') WHERE i.kind='native_shell' AND i.session_id=? "
                    "AND i.state IN ('completed','failed') AND json_extract(i.details,'$.host')=? "
                    "AND json_extract(i.details,'$.generation')=? AND json_extract(i.details,'$.message_id')=? "
                    "AND t.session_id=? AND t.generation=? AND t.state='running' LIMIT 1",
                    (session, host, details['generation'], message_id, session, details['generation'])).fetchone()
                sequence = details.get('event_seq')
                if (not run or run['state'] != 'running' or run['generation'] != details['generation']
                        or not actor or actor['role'] != 'node_core' or actor['detached'] or actor['pause_reason']
                        or details.get('ambiguous') or not isinstance(sequence, int) or isinstance(sequence, bool)
                        or previous_end is not None and sequence <= previous_end or not witness):
                    return {'matched': False, 'reason': 'transcript_binding_pending'}
            elif (details.get('ambiguous') or details.get('event_seq') is None or event_seq is None
                    or previous_end is not None and event_seq <= previous_end):
                run = db.execute('SELECT state FROM workflow_project WHERE id=1').fetchone()
                if run and run['state'] != 'running' and event_seq is None:
                    db.execute("UPDATE workflow_intents SET state='revoked',updated_at=? WHERE intent_id=?", (timestamp(), start['intent_id']))
                return {'matched': False}
            auth = db.execute("SELECT * FROM workflow_intents WHERE kind='turn_authorization' AND session_id=? AND state='issued' AND json_extract(details,'$.message_id')=? ORDER BY updated_at LIMIT 1",
                              (session, message_id)).fetchone()
            if not auth:
                run = db.execute('SELECT state FROM workflow_project WHERE id=1').fetchone()
                if run and run['state'] != 'running':
                    db.execute("UPDATE workflow_intents SET state='revoked',updated_at=? WHERE intent_id=?", (timestamp(), start['intent_id']))
                return {'matched': False}
            authorization = json.loads(auth['details'])
            if authorization['host'] != host or authorization['generation'] != details['generation']:
                return {'matched': False}
            details.update(reservation_id=authorization['reservation_id'], message_id=message_id)
            if transcript_witness:
                details['binding_source'] = 'transcript'
            db.execute('UPDATE workflow_intents SET details=?,updated_at=? WHERE intent_id=?',
                       (json.dumps(details, sort_keys=True), timestamp(), start['intent_id']))
            db.execute("UPDATE workflow_intents SET state='bound',updated_at=? WHERE intent_id=?", (timestamp(), auth['intent_id']))
            return {'matched': True, 'execution_token': execution_token}
        return self._mutate('runtime.execution_bind', payload, operation, work)

    def runtime_drain_check(self, host, session, execution_token):
        with self._read() as db:
            require_model_drain(db, host, session, execution_token)
            return {'allowed': True}

    def runtime_execution_view(self, host, session, execution_token=None):
        with self._read() as db:
            self._association(db, host, session)
            row = db.execute("SELECT rowid AS sequence,state,details FROM workflow_intents WHERE kind='execution_start' AND session_id=? "
                             "AND (? IS NULL OR intent_id=?) ORDER BY rowid DESC LIMIT 1",
                             (session, execution_token, 'execution-start:' + execution_token if execution_token else None)).fetchone()
            if not row:
                return None
            details = json.loads(row['details'])
            if details.get('host') != host:
                return None
            pending = db.execute("SELECT 1 FROM workflow_intents WHERE kind='turn_authorization' AND session_id=? AND state='issued' "
                                 "AND rowid>? AND json_extract(details,'$.host')=? AND json_extract(details,'$.generation')=? LIMIT 1",
                                 (session, row['sequence'], host, details['generation'])).fetchone()
            terminal = db.execute("SELECT details FROM workflow_intents WHERE kind='execution_terminal' AND session_id=? "
                                  "AND json_extract(details,'$.execution_token')=? LIMIT 1", (session, details['execution_token'])).fetchone()
            return {'state': row['state'], 'has_unbound_turn': bool(pending),
                    'terminal': json.loads(terminal['details']) if terminal else None, **details}

    def node_launch_get(self, host, session, task_id):
        with self._read() as db:
            self._association(db, host, session)
            row = db.execute("SELECT * FROM workflow_intents WHERE kind='node_launch' AND session_id=? AND json_extract(details,'$.task_id')=? ORDER BY CAST(json_extract(details,'$.launch_no') AS INTEGER) DESC LIMIT 1", (session, task_id)).fetchone()
            return {'intent_id': row['intent_id'], 'state': row['state'], **json.loads(row['details'])} if row else None

    def specialist_launch_get(self, host, session, task_id):
        with self._read() as db:
            self._association(db, host, session)
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='specialist_launch' AND session_id=?",
                             ('specialist-launch:' + task_id, session)).fetchone()
            return {'intent_id': row['intent_id'], 'state': row['state'], **json.loads(row['details'])} if row else None

    def specialist_launch_phase(self, host, session, intent_id, phase, operation):
        transitions = {'creating': {'prepared'}, 'created': {'creating'}, 'bound': {'created'}, 'submitted': {'sending'}}
        if phase not in transitions:
            raise ValidationError('Unknown specialist launch phase')
        payload = dict(host=host, session=session, intent_id=intent_id, phase=phase)

        def work(db):
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='specialist_launch' AND session_id=?",
                             (intent_id, session)).fetchone()
            if not row:
                raise ConflictError('Specialist launch does not belong to this parent')
            details = json.loads(row['details'])
            if row['state'] not in transitions[phase]:
                if phase == 'creating':
                    return {'claimed': False, 'state': row['state'], 'intent_id': intent_id, **details}
                raise ConflictError('Invalid specialist launch phase transition')
            task = db.execute('SELECT state FROM specialist_tasks WHERE task_id=? AND parent_session_id=?',
                              (details['task_id'], session)).fetchone()
            if not task or task['state'] not in {'starting', 'running'}:
                raise ConflictError('Specialist is no longer active')
            db.execute('UPDATE workflow_intents SET state=?,updated_at=? WHERE intent_id=?', (phase, timestamp(), intent_id))
            self._event(db, 'runtime.specialist_launch_phase', {'intent_id': intent_id, 'phase': phase})
            return {'claimed': True, 'state': phase, 'intent_id': intent_id, **details}
        return self._mutate('runtime.specialist_launch_phase', payload, operation, work)

    def specialist_cancel_unstarted(self, host, session, task_id, operation):
        """Cancel only a reservation that never acquired the create claim."""
        payload = dict(host=host, session=session, task_id=task_id)

        def work(db):
            self._association(db, host, session)
            task = db.execute('SELECT state FROM specialist_tasks WHERE task_id=? AND parent_session_id=?',
                              (task_id, session)).fetchone()
            intent = db.execute("SELECT state FROM workflow_intents WHERE intent_id=? AND kind='specialist_launch' AND session_id=?",
                                ('specialist-launch:' + task_id, session)).fetchone()
            if not task or not intent:
                raise ConflictError('Specialist reservation does not belong to this parent')
            if task['state'] != 'starting' or intent['state'] != 'prepared':
                return {'cancelled': False, 'state': task['state'], 'launch_state': intent['state']}
            db.execute("UPDATE specialist_tasks SET state='cancelled',result='{}',exit_verified=1,error=?,updated_at=? WHERE task_id=?",
                       ('batch reservation failed before launch', timestamp(), task_id))
            db.execute("UPDATE workflow_intents SET state='cancelled',updated_at=? WHERE intent_id=?",
                       (timestamp(), 'specialist-launch:' + task_id))
            self._event(db, 'runtime.specialist_reservation_cancelled', {'task_id': task_id})
            return {'cancelled': True, 'state': 'cancelled'}
        return self._mutate('runtime.specialist_cancel_unstarted', payload, operation, work)

    def recovery_confirm_exit(self, host, session, task_id, reason, operation):
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 2000:
            raise ValidationError('A reason for the operator exit check is required')
        payload = dict(host=host, session=session, task_id=task_id, reason=reason.strip())

        def work(db):
            actor = db.execute("SELECT role,detached FROM workflow_sessions WHERE host_id=? AND session_id=?", (host, session)).fetchone()
            task = db.execute('SELECT * FROM exploration_tasks WHERE task_id=? AND parent_session_id=?', (task_id, session)).fetchone()
            if not actor or actor['role'] != 'main' or actor['detached'] or not task or task['state'] != 'unverified':
                raise ConflictError('Only the main may verify an unverified task it owns')
            association = db.execute('SELECT * FROM associations WHERE host_id=? AND session_id=? AND ended_at IS NULL',
                                     (host, task['session_id'])).fetchone()
            if association:
                attempt = db.execute('SELECT * FROM attempts WHERE association_id=? AND ended_at IS NULL', (association['association_id'],)).fetchone()
                if attempt:
                    if attempt['node_id'] != task['node_id'] or db.execute('SELECT 1 FROM focus_queue WHERE association_id=?', (association['association_id'],)).fetchone():
                        raise ConflictError('The current work segment needs separate reconciliation')
                    self._finish_in_tx(db, host, task['session_id'], 'stopped',
                                       {'reason': 'operator verified exit', 'verification_reason': reason.strip()})
            launch = db.execute("SELECT intent_id FROM workflow_intents WHERE kind='node_launch' AND json_extract(details,'$.task_id')=? ORDER BY CAST(json_extract(details,'$.launch_no') AS INTEGER) DESC LIMIT 1", (task_id,)).fetchone()
            db.execute("UPDATE exploration_tasks SET state='failed',error=?,updated_at=? WHERE task_id=?",
                       ('operator verified exit: ' + reason.strip(), timestamp(), task_id))
            db.execute("UPDATE workflow_intents SET state='revoked',updated_at=? WHERE session_id=? AND kind IN ('execution_start','turn_authorization') AND state IN ('open','issued')",
                       (timestamp(), task['session_id']))
            db.execute("UPDATE workflow_intents SET state='verified_exit',updated_at=? WHERE session_id=? "
                       "AND kind='native_shell' AND state IN ('starting','running','unverified') "
                       "AND json_extract(details,'$.task_id')=?", (timestamp(), task['session_id'], task_id))
            details = {'task_id': task_id, 'launch_id': launch['intent_id'] if launch else None,
                       'session_id': task['session_id'], 'reason': reason.strip(), 'verified_by': 'user'}
            self._event(db, 'runtime.task_exit_confirmed', details)
            _release_task_resources(db, task_id)
            return {'task_id': task_id, 'state': 'failed', 'exit_verified_by': 'user'}
        return self._mutate('runtime.recovery_confirm_exit', payload, operation, work)

    def runtime_resources_release(self, host, session, task_id, reason, operation):
        """Host/operator attestation of external exit; never a model assertion."""
        from .controller import CURRENT_MODEL_CALL
        if CURRENT_MODEL_CALL.get():
            raise ValidationError('Resource exit verification is a host/operator-only action')
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 2000:
            raise ValidationError('An operator verification reason is required')
        payload = dict(host=host, session=session, task_id=task_id, reason=reason.strip())

        def work(db):
            actor = db.execute("SELECT role,detached FROM workflow_sessions WHERE host_id=? AND session_id=?", (host, session)).fetchone()
            task = db.execute('SELECT * FROM exploration_tasks WHERE task_id=?', (task_id,)).fetchone()
            run = db.execute('SELECT main_session_id FROM workflow_project WHERE id=1').fetchone()
            if (not actor or actor['role'] != 'main' or actor['detached'] or run['main_session_id'] != session
                    or not task or task['state'] not in {'finished', 'failed', 'cancelled'}):
                raise ConflictError('Only the current main may verify external exit of a terminal project task; reconcile unverified execution first')
            _release_task_resources(db, task_id)
            self._event(db, 'runtime.resources_exit_verified', payload)
            return {'task_id': task_id, 'resources_released': True, 'exit_verified_by': 'user',
                    'work_budget_released': False, 'actual_usage_status': 'unknown'}
        return self._mutate('runtime.resources_release', payload, operation, work)

    def recovery_retry_task(self, host, session, task_id, reason, operation):
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 2000:
            raise ValidationError('A retry reason is required')
        payload = dict(host=host, session=session, task_id=task_id, reason=reason.strip())

        def work(db):
            require_new_work(db, host, session, waiting=True, role='main')
            task = db.execute('SELECT * FROM exploration_tasks WHERE task_id=? AND parent_session_id=?', (task_id, session)).fetchone()
            if not task or task['state'] != 'failed':
                raise ConflictError('Only a verified failed task can be retried')
            launch = db.execute("SELECT intent_id FROM workflow_intents WHERE kind='node_launch' AND json_extract(details,'$.task_id')=? ORDER BY CAST(json_extract(details,'$.launch_no') AS INTEGER) DESC LIMIT 1", (task_id,)).fetchone()
            launch_id = launch['intent_id'] if launch else None
            verified = db.execute("SELECT 1 FROM events WHERE kind='runtime.task_exit_confirmed' AND json_extract(data,'$.task_id')=? AND json_extract(data,'$.launch_id') IS ? LIMIT 1", (task_id, launch_id)).fetchone()
            if not verified:
                raise ConflictError('The last launch exit has not been verified by the user')
            run = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            db.execute("UPDATE exploration_tasks SET state='queued',generation=?,error=NULL,updated_at=? WHERE task_id=?",
                       (run['generation'], timestamp(), task_id))
            self._event(db, 'runtime.task_retry_requested', {'task_id': task_id, 'reason': reason.strip(), 'verified_launch': launch_id})
            return {'task_id': task_id, 'state': 'queued', 'accepted': True}
        return self._mutate('runtime.recovery_retry_task', payload, operation, work)

    def recovery_confirm_specialist(self, host, session, task_id, reason, operation):
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 2000:
            raise ValidationError('A reason for the operator exit check is required')
        payload = dict(host=host, session=session, task_id=task_id, reason=reason.strip())

        def work(db):
            actor = db.execute('SELECT role,detached FROM workflow_sessions WHERE host_id=? AND session_id=?', (host, session)).fetchone()
            task = db.execute('SELECT * FROM specialist_tasks WHERE task_id=?', (task_id,)).fetchone()
            if not actor or actor['role'] != 'main' or actor['detached'] or not task or task['state'] != 'unverified':
                raise ConflictError('Only the main may verify an unverified specialist')
            db.execute("UPDATE specialist_tasks SET state='incomplete',exit_verified=1,error=?,updated_at=? WHERE task_id=?",
                       ('operator verified exit: ' + reason.strip(), timestamp(), task_id))
            if task['child_session_id']:
                db.execute("UPDATE workflow_intents SET state='revoked',updated_at=? WHERE session_id=? AND kind IN ('execution_start','turn_authorization') AND state IN ('open','issued')",
                           (timestamp(), task['child_session_id']))
            self._event(db, 'runtime.specialist_exit_confirmed', {'task_id': task_id, 'reason': reason.strip(), 'verified_by': 'user'})
            return {'task_id': task_id, 'state': 'incomplete', 'exit_verified_by': 'user'}
        return self._mutate('runtime.recovery_confirm_specialist', payload, operation, work)

    def node_launch_claim(self, host, session, task_id, concurrency, operation):
        if not isinstance(concurrency, int) or isinstance(concurrency, bool) or concurrency < 1:
            raise ValidationError('Concurrency must be a positive integer')
        payload = dict(host=host, session=session, task_id=task_id, concurrency=concurrency)

        def work(db):
            require_new_work(db, host, session, waiting=True, role='main')
            task = db.execute('SELECT * FROM exploration_tasks WHERE task_id=? AND parent_session_id=?',
                              (task_id, session)).fetchone()
            if not task:
                raise ValidationError('The task does not belong to this coordinator')
            if task['state'] != 'queued':
                return {'claimed': False, 'reason': 'already_claimed', 'state': task['state']}
            run = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            if task['generation'] != run['generation']:
                raise ConflictError('The task belongs to an earlier research generation')
            from .exploration_store import check_exploration_task
            check = check_exploration_task(self, db, task_id)
            if not check['allowed']:
                return {'claimed': False, 'reason': check['reason'], 'state': check['state']}
            active = db.execute("SELECT COUNT(*) FROM exploration_tasks WHERE state IN ('starting','running','stopping','unverified')").fetchone()[0]
            if active >= concurrency:
                return {'claimed': False, 'reason': 'capacity', 'state': 'queued'}
            resources = claim_exploration_resources(self, db, task_id)
            if not resources['allowed']:
                error = 'waiting_resource: ' + json.dumps(resources.get('resources', {}), sort_keys=True)
                if task['error'] != error:
                    db.execute('UPDATE exploration_tasks SET error=?,updated_at=? WHERE task_id=?',
                               (error, timestamp(), task_id))
                return {'claimed': False, **resources}
            launch_no = db.execute("SELECT COUNT(*) FROM workflow_intents WHERE kind='node_launch' AND json_extract(details,'$.task_id')=?",
                                   (task_id,)).fetchone()[0] + 1
            reuse = bool(db.execute("SELECT 1 FROM workflow_sessions WHERE session_id=? AND detached=0 AND role='node_core'",
                                    (task['session_id'],)).fetchone())
            child = task['session_id'] if reuse else 'ses_research_' + uuid4().hex
            intent_id = f'node-launch:{task_id}:{launch_no}'
            details = dict(host=host, parent=session, task_id=task_id, node_id=task['node_id'],
                           generation=task['generation'], launch_no=launch_no, session_id=child,
                           message_id='msg_research_' + uuid4().hex, reuse=reuse)
            db.execute("INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)",
                       (intent_id, 'node_launch', session, 'claimed', json.dumps(details, sort_keys=True), timestamp()))
            db.execute("UPDATE exploration_tasks SET state='starting',session_id=?,error=NULL,updated_at=? WHERE task_id=?",
                       (child, timestamp(), task_id))
            self._event(db, 'runtime.node_launch_claimed', {'intent_id': intent_id, 'task_id': task_id})
            return {'claimed': True, 'intent_id': intent_id, 'state': 'claimed', **details}
        return self._mutate('runtime.node_launch_claim', payload, operation, work)

    def node_launch_phase(self, host, session, intent_id, phase, operation):
        transitions = {'creating': {'claimed'}, 'created': {'claimed', 'creating'}, 'ready': {'created'}}
        if phase not in transitions:
            raise ValidationError('Unknown node launch phase')
        payload = dict(host=host, session=session, intent_id=intent_id, phase=phase)

        def work(db):
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='node_launch' AND session_id=?",
                             (intent_id, session)).fetchone()
            if not row:
                raise ConflictError('Node launch does not belong to this coordinator')
            details = json.loads(row['details'])
            if details['host'] != host or row['state'] not in transitions[phase]:
                raise ConflictError('Invalid node launch phase transition')
            if db.execute("SELECT state FROM exploration_tasks WHERE task_id=?", (details['task_id'],)).fetchone()[0] != 'starting':
                raise ConflictError('Node launch is no longer starting')
            db.execute('UPDATE workflow_intents SET state=?,updated_at=? WHERE intent_id=?', (phase, timestamp(), intent_id))
            self._event(db, 'runtime.node_launch_phase', {'intent_id': intent_id, 'phase': phase})
            return {'intent_id': intent_id, 'state': phase, **details}
        return self._mutate('runtime.node_launch_phase', payload, operation, work)

    def node_launch_submitted(self, host, session, intent_id, message_id, cwd, operation):
        payload = dict(host=host, session=session, intent_id=intent_id, message_id=message_id, cwd=cwd)

        def work(db):
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='node_launch' AND session_id=?",
                             (intent_id, session)).fetchone()
            if not row or row['state'] != 'sending':
                raise ConflictError('Node launch is not awaiting host confirmation')
            details = json.loads(row['details'])
            if details['host'] != host or details['message_id'] != message_id:
                raise ConflictError('Node launch confirmation does not match')
            task = db.execute("SELECT state,session_id FROM exploration_tasks WHERE task_id=?", (details['task_id'],)).fetchone()
            if not task or task['state'] != 'starting' or task['session_id'] != details['session_id']:
                raise ConflictError('Node launch no longer owns the starting task')
            db.execute("UPDATE exploration_tasks SET state='running',cwd=?,error=NULL,updated_at=? WHERE task_id=?",
                       (cwd, timestamp(), details['task_id']))
            db.execute("UPDATE workflow_intents SET state='submitted',updated_at=? WHERE intent_id=?", (timestamp(), intent_id))
            self._event(db, 'runtime.node_launch_submitted', {'intent_id': intent_id, 'task_id': details['task_id']})
            return {'intent_id': intent_id, 'state': 'submitted', **details}
        return self._mutate('runtime.node_launch_submitted', payload, operation, work)

    def notification_wake_begin(self, host, session, notification_id, operation):
        payload = dict(host=host, session=session, notification_id=notification_id)

        def work(db):
            actor = require_new_work(db, host, session, waiting=True, role='main')
            intent_id = 'notification-wake:' + notification_id
            previous = db.execute('SELECT * FROM workflow_intents WHERE intent_id=?', (intent_id,)).fetchone()
            if previous and previous['state'] != 'retryable':
                return {'intent_id': intent_id, 'state': previous['state'], 'send': False,
                        **json.loads(previous['details'])}
            current = db.execute('SELECT waiting FROM workflow_sessions WHERE host_id=? AND session_id=?',
                                 (host, session)).fetchone()
            notice = db.execute('SELECT * FROM workflow_notifications WHERE notification_id=? AND recipient=?',
                                (notification_id, session)).fetchone()
            exploration = notice and notice['kind'] == 'exploration_result'
            matched = notice and (notice['task_id'] in json.loads(current['waiting']) or exploration and notice['task_id'] is None)
            if (actor['pause_reason'] != 'wait' or not notice or notice['state'] != 'delivered'
                    or notice['kind'] not in {'finished', 'stopped', 'failed', 'unknown', 'exploration_result'}
                    or not matched or exploration and not self._exploration_notice_pending(db, notice)):
                raise ConflictError('The coordinator is not waiting for this delivered result')
            if previous:
                details = json.loads(previous['details'])
                db.execute("UPDATE workflow_intents SET state='submitting',updated_at=? WHERE intent_id=?", (timestamp(), intent_id))
                return {'intent_id': intent_id, 'state': 'submitting', 'send': True, **details}
            details = {**payload, 'message_id': 'msg_research_wake_' + hashlib.sha256(intent_id.encode()).hexdigest()[:24]}
            db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                       (intent_id, 'notification_wake', session, 'submitting', json.dumps(details, sort_keys=True), timestamp()))
            self._event(db, 'runtime.wake_submitting', {'intent_id': intent_id, 'notification_id': notification_id})
            return {'intent_id': intent_id, 'state': 'submitting', 'send': True, **details}
        return self._mutate('runtime.wake_begin', payload, operation, work)

    def notification_wake_confirm(self, host, session, intent_id, message_id, operation):
        payload = dict(host=host, session=session, intent_id=intent_id, message_id=message_id)

        def work(db):
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='notification_wake' AND session_id=?",
                             (intent_id, session)).fetchone()
            if not row or row['state'] != 'submitting':
                raise ConflictError('Coordinator wake is not awaiting confirmation')
            details = json.loads(row['details'])
            if details['host'] != host or details['message_id'] != message_id:
                raise ConflictError('Coordinator wake confirmation does not match')
            notice = db.execute('SELECT * FROM workflow_notifications WHERE notification_id=?', (details['notification_id'],)).fetchone()
            if notice and notice['kind'] == 'exploration_result' and not self._exploration_notice_pending(db, notice):
                raise ConflictError('Exploration result is no longer pending')
            db.execute("UPDATE workflow_sessions SET waiting='[]',pause_reason=NULL WHERE host_id=? AND session_id=? AND pause_reason='wait'",
                       (host, session))
            db.execute("UPDATE workflow_intents SET state='delivered',updated_at=? WHERE intent_id=?", (timestamp(), intent_id))
            self._event(db, 'runtime.wake_delivered', {'intent_id': intent_id})
            return {'intent_id': intent_id, 'state': 'delivered'}
        return self._mutate('runtime.wake_confirm', payload, operation, work)

    @staticmethod
    def _exploration_notice_pending(db, notice):
        return bool(db.execute('SELECT 1 FROM exploration_results r JOIN exploration_scopes s ON s.scope_id=r.scope_id '
            'JOIN workflow_project p ON p.generation=s.generation WHERE p.id=1 AND r.result_id=? '
            'AND r.handled_by_decision IS NULL AND p.main_session_id=?', (notice['reference'], notice['recipient'])).fetchone())

    def notification_begin(self, host, session, notification_id, operation, text=None):
        """Reserve a stable host message before attempting delivery once."""
        if not isinstance(text, str) or not text or len(text) > 32000:
            raise ValidationError('A bounded notification message is required')
        payload = dict(host=host, session=session, notification_id=notification_id, text=text)

        def work(db):
            role = db.execute("SELECT role,detached FROM workflow_sessions WHERE host_id=? AND session_id=?",
                              (host, session)).fetchone()
            notice = db.execute("SELECT * FROM workflow_notifications WHERE notification_id=? AND recipient=?",
                                (notification_id, session)).fetchone()
            if not role or role['role'] != 'main' or role['detached'] or not notice:
                raise ValidationError('Notification does not belong to the current coordinator')
            if notice['kind'] == 'resource_wait' and not db.execute(
                    "SELECT 1 FROM exploration_tasks WHERE task_id=? AND state='queued'",
                    (notice['task_id'],)).fetchone():
                db.execute("UPDATE workflow_notifications SET state='claimed' WHERE notification_id=?", (notification_id,))
                return {'notification_id': notification_id, 'state': 'claimed', 'send': False}
            if notice['kind'] == 'exploration_result' and not self._exploration_notice_pending(db, notice):
                db.execute("UPDATE workflow_notifications SET state='claimed' WHERE notification_id=?", (notification_id,))
                return {'notification_id': notification_id, 'state': 'claimed', 'send': False}
            intent_id = 'notification:' + notification_id
            previous = db.execute('SELECT * FROM workflow_intents WHERE intent_id=?', (intent_id,)).fetchone()
            if previous:
                if previous['state'] == 'retryable' and notice['state'] == 'pending':
                    db.execute("UPDATE workflow_intents SET state='submitting',updated_at=? WHERE intent_id=?", (timestamp(), intent_id))
                    return {'intent_id': intent_id, 'state': 'submitting', 'send': True, **json.loads(previous['details'])}
                return {'intent_id': intent_id, 'state': previous['state'], 'send': False,
                        **json.loads(previous['details'])}
            if notice['state'] != 'pending':
                return {'intent_id': intent_id, 'state': notice['state'], 'send': False}
            message_id = 'msg_research_' + hashlib.sha256(intent_id.encode()).hexdigest()[:32]
            details = {**payload, 'message_id': message_id, 'text': text}
            db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                       (intent_id, 'notification_delivery', session, 'submitting', json.dumps(details, sort_keys=True), timestamp()))
            self._event(db, 'runtime.notification_submitting', {'intent_id': intent_id, 'notification_id': notification_id})
            return {'intent_id': intent_id, 'state': 'submitting', 'send': True, **details}
        return self._mutate('runtime.notification_begin', payload, operation, work)

    def notification_confirm(self, host, session, intent_id, message_id, operation):
        payload = dict(host=host, session=session, intent_id=intent_id, message_id=message_id)

        def work(db):
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='notification_delivery' AND session_id=?",
                             (intent_id, session)).fetchone()
            if not row or row['state'] != 'submitting':
                raise ConflictError('Notification delivery is not awaiting confirmation')
            details = json.loads(row['details'])
            if details['host'] != host or details['message_id'] != message_id:
                raise ConflictError('Notification confirmation does not match the reserved message')
            db.execute("UPDATE workflow_notifications SET state='delivered' WHERE notification_id=? AND recipient=? AND state='pending'",
                       (details['notification_id'], session))
            db.execute("UPDATE workflow_intents SET state='delivered',updated_at=? WHERE intent_id=?", (timestamp(), intent_id))
            self._event(db, 'runtime.notification_delivered', {'intent_id': intent_id, 'notification_id': details['notification_id']})
            return {'intent_id': intent_id, 'state': 'delivered', 'notification_id': details['notification_id']}
        return self._mutate('runtime.notification_confirm', payload, operation, work)

    def recovery_resolve_delivery(self, host, session, notification_id, kind, disposition, reason, operation):
        if kind not in {'report', 'wake'} or disposition not in {'delivered', 'not_sent'}:
            raise ValidationError('Choose report or wake, and delivered or not_sent')
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 2000:
            raise ValidationError('A reason for the delivery check is required')
        payload = dict(host=host, session=session, notification_id=notification_id, kind=kind, disposition=disposition, reason=reason.strip())

        def work(db):
            actor = db.execute('SELECT role,detached FROM workflow_sessions WHERE host_id=? AND session_id=?', (host, session)).fetchone()
            intent_id = ('notification:' if kind == 'report' else 'notification-wake:') + notification_id
            row = db.execute('SELECT * FROM workflow_intents WHERE intent_id=? AND session_id=?', (intent_id, session)).fetchone()
            if not actor or actor['role'] != 'main' or actor['detached'] or not row or row['state'] != 'submitting':
                raise ConflictError('No unconfirmed delivery belongs to this coordinator')
            details = json.loads(row['details'])
            if details.get('host') != host or details.get('notification_id') != notification_id:
                raise ConflictError('Delivery identity does not match')
            if disposition == 'delivered':
                if kind == 'report':
                    db.execute("UPDATE workflow_notifications SET state='delivered' WHERE notification_id=? AND recipient=? AND state='pending'", (notification_id, session))
                else:
                    db.execute("UPDATE workflow_sessions SET waiting='[]',pause_reason=NULL WHERE host_id=? AND session_id=? AND pause_reason='wait'", (host, session))
            state = 'delivered' if disposition == 'delivered' else 'retryable'
            db.execute('UPDATE workflow_intents SET state=?,updated_at=? WHERE intent_id=?', (state, timestamp(), intent_id))
            self._event(db, 'runtime.delivery_reconciled', {**payload, 'verified_by': 'user', 'message_id': details['message_id']})
            return {'notification_id': notification_id, 'kind': kind, 'state': state, 'verified_by': 'user'}
        return self._mutate('runtime.recovery_resolve_delivery', payload, operation, work)

    def node_finish_request(self, host, session, state, summary, turn_token, operation):
        if state not in {'finished', 'stopped'} or not isinstance(summary, str) or not summary.strip():
            raise ValidationError('A terminal node state and summary are required')
        if not isinstance(turn_token, str) or not turn_token:
            raise ValidationError('The current node execution has not been verified')
        payload = dict(host=host, session=session, state=state, summary=summary, turn_token=turn_token)

        def work(db):
            role = db.execute("SELECT role,detached FROM workflow_sessions WHERE host_id=? AND session_id=?", (host, session)).fetchone()
            if not role or role['role'] != 'node_core' or role['detached']:
                raise ValidationError('Only the current node executor can finish a node')
            require_model_drain(db, host, session, turn_token)
            association = self._association(db, host, session)
            attempt = self._attempt(db, association['association_id'])
            task = db.execute("SELECT task_id,generation FROM exploration_tasks WHERE session_id=? AND state IN ('starting','running','waiting')", (session,)).fetchone()
            if not task or attempt['node_id'] is None:
                raise ConflictError('No active node task belongs to this execution')
            if pending_shells(db, host, session, task['generation']):
                raise ConflictError('Background shell execution is still running or unverified')
            intent_id = 'node-finish:' + attempt['attempt_id'] + ':' + hashlib.sha256(turn_token.encode()).hexdigest()[:24]
            details = {**payload, 'attempt_id': attempt['attempt_id'], 'node_id': attempt['node_id'],
                       'task_id': task['task_id'], 'generation': task['generation']}
            previous = db.execute("SELECT * FROM workflow_intents WHERE kind='node_finish' AND session_id=? "
                                  "AND state='pending' AND json_extract(details,'$.attempt_id')=? LIMIT 1",
                                  (session, attempt['attempt_id'])).fetchone()
            if previous:
                old = json.loads(previous['details'])
                failed = db.execute("SELECT 1 FROM workflow_intents WHERE kind='execution_terminal' AND session_id=? "
                                    "AND json_extract(details,'$.execution_token')=? AND json_extract(details,'$.outcome') IN ('failed','interrupted')",
                                    (session, old.get('turn_token'))).fetchone()
                if failed:
                    db.execute("UPDATE workflow_intents SET state='cancelled',updated_at=? WHERE intent_id=?", (timestamp(), previous['intent_id']))
                    previous = None
            if previous:
                if previous['kind'] != 'node_finish' or json.loads(previous['details']) != details:
                    raise ConflictError('This node already has a different pending finish request')
                return {'intent_id': previous['intent_id'], 'state': previous['state'], **details}
            if db.execute("SELECT 1 FROM workflow_intents WHERE kind='execution_terminal' AND session_id=? "
                          "AND json_extract(details,'$.execution_token')=?", (session, turn_token)).fetchone():
                raise ConflictError('The finish execution has already ended')
            db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                       (intent_id, 'node_finish', session, 'pending', json.dumps(details, sort_keys=True), timestamp()))
            self._event(db, 'runtime.node_finish_requested', {'intent_id': intent_id, 'task_id': task['task_id']})
            return {'intent_id': intent_id, 'state': 'pending', **details}
        return self._mutate('runtime.node_finish_request', payload, operation, work)

    def node_finish_pending(self, host, session):
        with self._read() as db:
            self._association(db, host, session)
            row = db.execute("SELECT intent_id,state,details FROM workflow_intents WHERE session_id=? AND kind='node_finish' AND state='pending' ORDER BY updated_at DESC LIMIT 1", (session,)).fetchone()
            return {'intent_id': row['intent_id'], 'state': row['state'], **json.loads(row['details'])} if row else None

    def node_finish_commit(self, host, session, intent_id, turn_token, terminal, operation):
        payload = dict(host=host, session=session, intent_id=intent_id, turn_token=turn_token, terminal=terminal)

        def work(db):
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='node_finish' AND session_id=?", (intent_id, session)).fetchone()
            if not row or row['state'] != 'pending':
                raise ConflictError('Node finish is not pending')
            details = json.loads(row['details'])
            if details['host'] != host or details['turn_token'] != turn_token:
                raise ConflictError('Node finish belongs to another execution')
            run = db.execute('SELECT state,generation FROM workflow_project WHERE id=1').fetchone()
            role = db.execute('SELECT pause_reason FROM workflow_sessions WHERE host_id=? AND session_id=? AND detached=0', (host, session)).fetchone()
            if not role or run['state'] not in {'running', 'paused'} or role['pause_reason'] in {'budget', 'native_stop', 'detached'}:
                raise ConflictError('Node completion cannot be confirmed in this control state')
            if run['generation'] != details['generation']:
                raise ConflictError('Node finish belongs to an earlier generation')
            if pending_shells(db, host, session, run['generation']):
                raise ConflictError('Background shell execution is still running or unverified')
            event = db.execute("SELECT payload FROM requests WHERE request_id=? AND operation='runtime.execution_end'", (f'end:{session}:{terminal}',)).fetchone()
            if not event:
                raise ConflictError('A native terminal event is required')
            witness = json.loads(event['payload'])
            if (witness.get('host') != host or witness.get('session') != session or witness.get('outcome') != 'succeeded'
                    or witness.get('execution_token') != turn_token):
                raise ConflictError('The native terminal event does not confirm success')
            association = self._association(db, host, session)
            attempt = self._attempt(db, association['association_id'])
            if attempt['attempt_id'] != details['attempt_id']:
                raise ConflictError('Node finish belongs to a different work segment')
            result = self._finish_in_tx(db, host, session, details['state'], {'reason': details['summary']})
            db.execute("UPDATE exploration_tasks SET state='finished',updated_at=? WHERE task_id=? AND session_id=?",
                       (timestamp(), details['task_id'], session))
            if _allocations_available(db):
                db.execute("UPDATE exploration_allocations SET resource_state=CASE WHEN resources='{}' "
                           "THEN 'released' ELSE 'uncertain' END,updated_at=? "
                           "WHERE task_id=? AND resource_state='held'",
                           (timestamp(), details['task_id']))
            db.execute("UPDATE workflow_sessions SET pause_reason='segment_complete' WHERE session_id=?", (session,))
            db.execute("UPDATE workflow_intents SET state='completed',updated_at=? WHERE intent_id=?", (timestamp(), intent_id))
            self._event(db, 'runtime.node_finish_committed', {'intent_id': intent_id, 'task_id': details['task_id']})
            return {**result, 'task_id': details['task_id'], 'summary': details['summary']}
        return self._mutate('runtime.node_finish_commit', payload, operation, work)

    def runtime_budget_summary(self, db):
        if db.execute('PRAGMA user_version').fetchone()[0]<11:
            return {'available':False,'reason':'requires_migration'}
        main = db.execute("SELECT host_id,session_id FROM workflow_sessions WHERE role='main' AND detached=0").fetchone()
        if not main:
            return {'available':False,'reason':'no_runtime_owner'}
        return {'available':True,**view(self,db,main['host_id'],main['session_id'])}

    def invocation_context(self, host, session):
        with self._read() as db:
            return self._invocation_context(db,host,session)

    def _invocation_context(self, db, host, session):
        association = self._association(db,host,session)
        return self._association_context(db,host,session,association)

    def _association_context(self, db, host, session, association):
        attempt = db.execute('SELECT attempt_id,node_id FROM attempts WHERE association_id=? AND ended_at IS NULL',(association['association_id'],)).fetchone()
        if not attempt:
            attempt = db.execute('SELECT attempt_id,node_id FROM specialist_bindings WHERE session_id=?',(session,)).fetchone()
        row = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
        return dict(association_id=association['association_id'],attempt_id=attempt['attempt_id'] if attempt else None,
                    node_id=attempt['node_id'] if attempt else None,generation=row[0] if row else 0,
                    source_sequence=db.execute('SELECT COALESCE(MAX(event_id),0) FROM events').fetchone()[0])

    def runtime_native_event(self, host, session, fields, operation):
        def _record_usage_gap(db, source_key, purpose, reason, details_obj):
            if db.execute('PRAGMA user_version').fetchone()[0] < 5:
                return
            exists = db.execute(
                'SELECT 1 FROM usage_coverage_gaps WHERE source_key=?', (source_key,)
            ).fetchone()
            if exists:
                return
            at = timestamp()
            gap_value = {
                'gap_id': str(uuid4()),
                'source_key': source_key,
                'session_id': session,
                'purpose': purpose,
                'reason': reason,
                'details': details_obj,
                'state': 'open',
                'created_at': at,
                'updated_at': at,
            }
            db.execute(
                'INSERT INTO usage_coverage_gaps VALUES (?,?,?,?,?,?,?,?,?)',
                (
                    gap_value['gap_id'],
                    gap_value['source_key'],
                    gap_value['session_id'],
                    gap_value['purpose'],
                    gap_value['reason'],
                    json.dumps(gap_value['details'], sort_keys=True),
                    gap_value['state'],
                    gap_value['created_at'],
                    gap_value['updated_at'],
                ),
            )
            self._event(db, 'usage.coverage-gap', gap_value)

        def _validate_tokens(raw_tokens):
            values = [
                raw_tokens['input'],
                raw_tokens['output'],
                raw_tokens['reasoning'],
                raw_tokens['cache']['read'],
                raw_tokens['cache']['write'],
            ]
            if any(type(n) not in {float, int} or not math.isfinite(n) or n < 0 for n in values):
                raise ValidationError('Invalid native token usage')
            return values

        def work(db):
            phase = fields['phase']
            key = fields['source_key']
            if phase not in {'started','completed','failed'}:
                raise ValidationError('Unknown native usage phase')
            row = db.execute('SELECT * FROM usage_observations WHERE source_key=?',(key,)).fetchone()
            matched_request_key = None
            if not row and fields.get('request_key'):
                row = db.execute('SELECT * FROM usage_observations WHERE source_key=?',(fields['request_key'],)).fetchone()
                if row:
                    matched_request_key = fields['request_key']
            if row and 'native_phase' not in json.loads(row['details']):
                raise ConflictError('Native source key belongs to an existing non-native observation')
            if not row:
                context = self._invocation_context(db,host,session) if phase=='started' else dict(
                    association_id=None,attempt_id=None,node_id=None,generation=None)
                if phase != 'started':
                    assoc = db.execute(
                        'SELECT association_id FROM associations WHERE host_id=? AND session_id=? ORDER BY rowid DESC LIMIT 1',
                        (host, session),
                    ).fetchone()
                    if assoc:
                        context['association_id'] = assoc['association_id']
                model = fields.get('model') or {}
                details = {'generation':context['generation'],'variant':model.get('variant'),'native_phase':'started',
                           'binding':'frozen' if phase=='started' else 'unknown','source_kind':fields.get('kind','primary'),
                           'session_id': session}
                db.execute('INSERT INTO usage_observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                           (str(uuid4()),key,context['association_id'],context['attempt_id'],context['node_id'],
                            'conversation' if fields.get('kind','primary')=='primary' else fields['kind'],
                            model.get('providerID'),model.get('id'),None,'unknown',json.dumps(details),timestamp()))
                row = db.execute('SELECT * FROM usage_observations WHERE source_key=?',(key,)).fetchone()
            if phase != 'started':
                details = json.loads(row['details'])
                details['session_id'] = session
                tokens = fields.get('tokens')
                cost = fields.get('cost')
                amount = None

                if 'aggregate_tokens' in fields and tokens is None:
                    agg_tokens = fields.get('aggregate_tokens')
                    agg_cost = fields.get('aggregate_cost')
                    if agg_tokens is None:
                        raise ValidationError('aggregate_tokens must be provided when reconciling aggregate usage')
                    agg_in, agg_out, agg_reas, agg_cr, agg_cw = _validate_tokens(agg_tokens)
                    if agg_cost is not None and (type(agg_cost) not in {float, int} or not math.isfinite(agg_cost) or agg_cost < 0):
                        raise ValidationError('Invalid native aggregate cost')

                    cur_rowid = db.execute(
                        'SELECT rowid FROM usage_observations WHERE observation_id=?',
                        (row['observation_id'],),
                    ).fetchone()[0]
                    prior_rows = list(db.execute(
                        """
                        SELECT u.rowid AS _rowid, u.observation_id, u.source_key, u.purpose, u.amount, u.completeness, u.details
                        FROM usage_observations u
                        LEFT JOIN associations a USING(association_id)
                        WHERE u.observation_id != ?
                          AND u.purpose != 'tool_execution'
                          AND NOT (
                            u.purpose != 'conversation'
                            AND json_extract(u.details, '$.native_phase') = 'started'
                            AND u.rowid > ?
                          )
                          AND (
                            a.session_id = ?
                            OR json_extract(u.details, '$.session_id') = ?
                            OR u.source_key LIKE ?
                            OR u.source_key LIKE ?
                          )
                        """,
                        (row['observation_id'], cur_rowid, session, session, f'step:{session}:%', f'aux:{session}:%'),
                    ))
                    has_open_gap = (
                        db.execute('PRAGMA user_version').fetchone()[0] >= 5
                        and db.execute(
                            "SELECT 1 FROM usage_coverage_gaps WHERE session_id=? AND state='open' LIMIT 1",
                            (session,),
                        ).fetchone() is not None
                    )
                    source_kind = fields.get('kind') or details.get('source_kind') or row['purpose']
                    incomplete_baseline = has_open_gap or (source_kind == 'compaction' and not prior_rows)
                    base_in = base_out = base_reas = base_cr = base_cw = 0.0
                    base_cost = 0.0
                    base_cost_complete = True
                    for prow in prior_rows:
                        if prow['completeness'] != 'actual':
                            incomplete_baseline = True
                            break
                        try:
                            pdet = json.loads(prow['details'] or '{}')
                        except ValueError:
                            incomplete_baseline = True
                            break
                        ptok = pdet.get('tokens')
                        if not isinstance(ptok, dict):
                            incomplete_baseline = True
                            break
                        pcache = ptok.get('cache') if isinstance(ptok.get('cache'), dict) else {}
                        base_in += float(ptok.get('input') or 0)
                        base_out += float(ptok.get('output') or 0)
                        base_reas += float(ptok.get('reasoning') or 0)
                        base_cr += float(pcache.get('read') or 0)
                        base_cw += float(pcache.get('write') or 0)
                        pcost = pdet.get('cost')
                        if isinstance(pcost, (int, float)) and math.isfinite(pcost) and pcost >= 0:
                            base_cost += float(pcost)
                        else:
                            base_cost_complete = False

                    if incomplete_baseline:
                        details['aggregate_reconcile'] = 'baseline_incomplete'
                        _record_usage_gap(
                            db,
                            f'agg-baseline:{key}',
                            str(source_kind),
                            'baseline_incomplete_for_aggregate_delta',
                            {'source_key': key, 'prior_rows': len(prior_rows), 'has_open_gap': has_open_gap},
                        )
                    elif (
                        agg_in < base_in
                        or agg_out < base_out
                        or agg_reas < base_reas
                        or agg_cr < base_cr
                        or agg_cw < base_cw
                        or (agg_cost is not None and base_cost_complete and agg_cost + 1e-9 < base_cost)
                    ):
                        details['aggregate_reconcile'] = 'baseline_diverged'
                        _record_usage_gap(
                            db,
                            f'agg-diverged:{key}',
                            str(source_kind),
                            'aggregate_below_persisted_baseline',
                            {'source_key': key, 'aggregate_tokens': agg_tokens, 'base_input': base_in},
                        )
                    else:
                        d_in = agg_in - base_in
                        d_out = agg_out - base_out
                        d_reas = agg_reas - base_reas
                        d_cr = agg_cr - base_cr
                        d_cw = agg_cw - base_cw
                        d_sum = d_in + d_out + d_reas + d_cr + d_cw
                        if d_sum > 0:
                            tokens = {
                                'input': int(d_in) if float(d_in).is_integer() else d_in,
                                'output': int(d_out) if float(d_out).is_integer() else d_out,
                                'reasoning': int(d_reas) if float(d_reas).is_integer() else d_reas,
                                'cache': {
                                    'read': int(d_cr) if float(d_cr).is_integer() else d_cr,
                                    'write': int(d_cw) if float(d_cw).is_integer() else d_cw,
                                },
                            }
                            amount = int(d_sum) if float(d_sum).is_integer() else d_sum
                            if agg_cost is not None and base_cost_complete:
                                cost = round(max(0.0, float(agg_cost) - base_cost), 9)
                            else:
                                cost = None
                            details['aggregate_reconcile'] = 'exact_from_ledger'
                        else:
                            # Zero delta against persisted baseline (e.g., aggregate matching the
                            # just-completed primary step): leave the open aux request_key untouched!
                            return {
                                'source_key': matched_request_key or key,
                                'binding': details['binding'],
                                'reconciled': False,
                                'aggregate_reconcile': 'zero_delta',
                            }
                else:
                    if tokens is not None:
                        values = _validate_tokens(tokens)
                        amount = sum(values)
                    if cost is not None and (type(cost) not in {float,int} or not math.isfinite(cost) or cost<0):
                        raise ValidationError('Invalid native cost')

                if matched_request_key is not None:
                    db.execute('UPDATE usage_observations SET source_key=? WHERE observation_id=?', (key, row['observation_id']))
                details.update(native_phase=phase,tokens=tokens,cost=cost)
                db.execute('INSERT INTO usage_adjustments VALUES(?,?,?,?,?,?,?)',
                    (str(uuid4()),row['observation_id'],row['amount'],amount,'actual' if amount is not None else 'unknown',json.dumps(details),timestamp()))
                db.execute('UPDATE usage_observations SET amount=?,completeness=?,details=? WHERE source_key=?',
                           (amount,'actual' if amount is not None else 'unknown',json.dumps(details),key))
            result_payload = {'source_key': key, 'binding': json.loads(row['details'])['binding']}
            if phase != 'started' and 'aggregate_tokens' in fields:
                result_payload['reconciled'] = amount is not None
                result_payload['aggregate_reconcile'] = details.get('aggregate_reconcile')
            return result_payload
        intent = {key:value for key,value in fields.items() if key!='request_key'}
        return self._mutate('runtime.native_event',dict(host=host,session=session,fields=intent),operation,work)

    def runtime_tool_observed(self, host, session, tool, call_id, operation):
        """Record only host-observed executable tool completion, without its input or output."""
        if tool not in {'bash', 'shell', 'python', 'terminal'} or not isinstance(call_id, str) or not call_id:
            raise ValidationError('An observed executable tool and call identity are required')
        payload = {'host':host, 'session':session, 'tool':tool, 'call_id':call_id}
        def work(db):
            role = db.execute('SELECT role FROM workflow_sessions WHERE host_id=? AND session_id=? AND detached=0',
                              (host, session)).fetchone()
            context = self._invocation_context(db, host, session)
            if not role or role['role'] != 'node_core' or not context['attempt_id']:
                return {'recorded':False}
            key = f'tool:{host}:{session}:{call_id}'
            details = {'tool':tool, 'status':'completed', 'generation':context['generation'], 'binding':'frozen'}
            db.execute('INSERT OR IGNORE INTO usage_observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                       (str(uuid4()), key, context['association_id'], context['attempt_id'], context['node_id'],
                        'tool_execution', None, None, None, 'unknown', json.dumps(details), timestamp()))
            return {'recorded':True, 'source_key':key}
        return self._mutate('runtime.tool_observed', payload, operation, work)

    def runtime_budget_set(self, host, session, limits, reason, operation):
        if not isinstance(limits, dict) or set(limits)-LIMITS or not isinstance(reason,str) or not reason.strip():
            raise ValidationError('Explicit runtime limits and reason required')
        if any(value is not None and (type(value) not in ({int,float} if key in {'max_cost','shared_work_budget'} else {int})
                or not math.isfinite(value) or value<=0) for key,value in limits.items() if key != 'resource_capacities'):
            raise ValidationError('Runtime limits must be positive integers (cost/shared work may be fractional) or null (disabled)')
        if 'resource_capacities' in limits and limits['resource_capacities'] is not None:
            _resource_requirements(limits['resource_capacities'])
        payload = dict(host=host,session=session,limits=limits,reason=reason)
        def work(db):
            config = self._project(db)['config']
            before = config.get('runtime_budget', {})
            updated = {**before, **limits}
            config['runtime_budget'] = updated
            self._set_project_config(db, config)
            run = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            if run:
                stored = db.execute('SELECT started_at FROM runtime_budgets WHERE generation=?', (run[0],)).fetchone()
                if stored:
                    seconds = updated.get('max_wall_seconds')
                    deadline = (datetime.fromisoformat(stored[0])+timedelta(seconds=seconds)).isoformat() if seconds else None
                    db.execute('UPDATE runtime_budgets SET limits=?,deadline_at=?,updated_at=? WHERE generation=?',
                               (json.dumps(updated),deadline,timestamp(),run[0]))
            self._event(db,'runtime.budget_changed', {**payload,'before':before,'limits':updated})
            return updated
        return self._mutate('runtime.budget_set',payload,operation,work)

    def runtime_budget_status(self, host, session):
        with self._read() as db:
            return view(self,db,host,session)

    def runtime_source_owner(self, host, session):
        with self._read() as db:
            return source_owner(db,host,session)

    def runtime_deadline(self):
        with self._read() as db:
            row=db.execute('''SELECT p.state,b.deadline_at FROM workflow_project p
                LEFT JOIN runtime_budgets b ON b.generation=p.generation WHERE p.id=1''').fetchone()
            return dict(row) if row else {'state':None,'deadline_at':None}

    def runtime_shell_begin(self, host, session, call_id, operation, execution_token=None):
        if not isinstance(call_id, str) or not call_id or len(call_id) > 256:
            raise ValidationError('A shell call ID is required')
        payload = dict(host=host, session=session, call_id=call_id, execution_token=execution_token)

        def work(db):
            self._association(db, host, session)
            actor = db.execute('SELECT role,node_id,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                               (host, session)).fetchone()
            if not actor or actor['role'] != 'node_core' or actor['detached']:
                raise ValidationError('Only an attached node may start a research shell')
            require_model_drain(db, host, session, execution_token)
            run = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            attempt = db.execute('SELECT t.attempt_id FROM attempts t JOIN associations a USING(association_id) '
                                 'WHERE a.host_id=? AND a.session_id=? AND a.ended_at IS NULL AND t.ended_at IS NULL',
                                 (host, session)).fetchone()
            if not attempt:
                raise ConflictError('A shell requires an open node attempt')
            intent_id = shell_intent_id(host, session, call_id)
            existing = db.execute('SELECT * FROM workflow_intents WHERE intent_id=?', (intent_id,)).fetchone()
            if existing:
                details = json.loads(existing['details'])
                if details['generation'] != run['generation'] or details['attempt_id'] != attempt['attempt_id']:
                    raise ConflictError('Shell call ID belongs to an earlier attempt')
                return {'state': existing['state'], **details}
            task = db.execute('SELECT task_id FROM exploration_tasks WHERE session_id=? AND generation=? '
                              "AND state IN ('starting','running','waiting') ORDER BY rowid DESC LIMIT 1",
                              (session, run['generation'])).fetchone()
            if not task:
                raise ConflictError('A shell requires an active node task')
            details = dict(host=host, session=session, generation=run['generation'], node_id=actor['node_id'],
                           attempt_id=attempt['attempt_id'], task_id=task['task_id'],
                           call_id=call_id, shell_id=None, execution_token=execution_token, started_at=timestamp())
            db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                       (intent_id, 'native_shell', session, 'starting', json.dumps(details, sort_keys=True), timestamp()))
            self._event(db, 'runtime.shell_started', {'session_id': session, 'call_id': call_id})
            return {'state': 'starting', **details}
        return self._mutate('runtime.shell_begin', payload, operation, work)

    def runtime_shell_result(self, host, session, call_id, state, shell_id, operation):
        if state not in {'running', 'finished', 'unverified'}:
            raise ValidationError('Invalid shell result state')
        if state == 'running' and (not isinstance(shell_id, str) or not shell_id.startswith('sh_') or len(shell_id) > 256):
            raise ValidationError('A background shell ID is required')
        payload = dict(host=host, session=session, call_id=call_id, state=state, shell_id=shell_id)

        def work(db):
            self._association(db, host, session)
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='native_shell'",
                             (shell_intent_id(host, session, call_id),)).fetchone()
            if not row:
                raise ConflictError('Shell call was not recorded before execution')
            details = json.loads(row['details'])
            if row['state'] != 'starting':
                if row['state'] == state and details.get('shell_id') == shell_id:
                    return {'state': state, **details}
                raise ConflictError('Shell result already settled')
            if state == 'running' and db.execute("SELECT 1 FROM workflow_intents WHERE kind='native_shell' "
                    "AND session_id=? AND intent_id!=? AND json_extract(details,'$.host')=? AND json_extract(details,'$.shell_id')=? LIMIT 1",
                    (session, row['intent_id'], host, shell_id)).fetchone():
                raise ConflictError('Shell ID belongs to a different call')
            details['shell_id'] = shell_id
            if state == 'finished':
                db.execute('DELETE FROM workflow_intents WHERE intent_id=?', (row['intent_id'],))
            else:
                db.execute('UPDATE workflow_intents SET state=?,details=?,updated_at=? WHERE intent_id=?',
                           (state, json.dumps(details, sort_keys=True), timestamp(), row['intent_id']))
                if state == 'unverified':
                    mark_shell_unverified(self, db, row)
            self._event(db, 'runtime.shell_result', {'session_id': session, 'call_id': call_id,
                                                    'shell_id': shell_id, 'state': state})
            return {'state': state, **details}
        return self._mutate('runtime.shell_result', payload, operation, work)

    def runtime_shell_notice(self, host, session, shell_id, message_id, outcome, exit_code, operation):
        if (not isinstance(shell_id, str) or not shell_id.startswith('sh_') or len(shell_id) > 256
                or not isinstance(message_id, str) or not message_id.startswith('msg_') or len(message_id) > 256
                or not isinstance(outcome, str) or not outcome or len(outcome) > 80
                or exit_code is not None and (not isinstance(exit_code, int) or isinstance(exit_code, bool))):
            raise ValidationError('Invalid shell terminal notice')
        raw_outcome = outcome
        outcome = outcome if outcome in {'completed', 'failed', 'timeout', 'killed', 'cancelled'} else 'failed'
        payload = dict(host=host, session=session, shell_id=shell_id, message_id=message_id,
                       outcome=outcome, raw_outcome=raw_outcome, exit_code=exit_code)

        def work(db):
            self._association(db, host, session)
            run = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            row = db.execute("SELECT * FROM workflow_intents WHERE kind='native_shell' AND session_id=? "
                             "AND json_extract(details,'$.host')=? AND json_extract(details,'$.generation')=? "
                             "AND json_extract(details,'$.shell_id')=? ORDER BY rowid DESC LIMIT 1",
                             (session, host, run['generation'], shell_id)).fetchone()
            if not row:
                return {'matched': False, 'first': False, 'ignored': True}
            details = json.loads(row['details'])
            if row['state'] == 'verified_exit':
                return {'matched': False, 'first': False, 'ignored': True, 'reason': 'verified_exit'}
            if row['state'] in {'completed', 'failed'}:
                if (details.get('message_id') != message_id or details.get('outcome') != outcome
                        or details.get('exit_code') != exit_code):
                    return {'matched': False, 'first': False, 'ignored': True, 'reason': 'terminal_conflict'}
                return {'matched': True, 'first': False, 'state': row['state']}
            if row['state'] not in {'running', 'unverified'}:
                raise ConflictError('Shell is not awaiting a terminal notice')
            state = 'completed' if outcome == 'completed' and exit_code in {None, 0} else 'failed'
            details.update(message_id=message_id, outcome=outcome, raw_outcome=raw_outcome, exit_code=exit_code)
            db.execute('UPDATE workflow_intents SET state=?,details=?,updated_at=? WHERE intent_id=?',
                       (state, json.dumps(details, sort_keys=True), timestamp(), row['intent_id']))
            self._event(db, 'runtime.shell_terminal', {'session_id': session, 'shell_id': shell_id,
                                                      'message_id': message_id, 'state': state})
            return {'matched': True, 'first': True, 'state': state, 'call_id': details['call_id']}
        return self._mutate('runtime.shell_notice', payload, operation, work)

    def runtime_shell_status(self, host, session):
        with self._read() as db:
            self._association(db, host, session)
            run = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            rows = pending_shells(db, host, session, run['generation'])
            return {'running': sum(row['state'] == 'running' for row in rows),
                    'starting': sum(row['state'] == 'starting' for row in rows),
                    'unverified': sum(row['state'] == 'unverified' for row in rows),
                    'jobs': [{'state': row['state'], **json.loads(row['details'])} for row in rows[:100]]}

    def runtime_shell_unverified(self, host, session, call_id, operation):
        payload = dict(host=host, session=session, call_id=call_id)

        def work(db):
            self._association(db, host, session)
            row = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='native_shell'",
                             (shell_intent_id(host, session, call_id),)).fetchone()
            if not row:
                raise ConflictError('Shell call was not recorded')
            if row['state'] not in {'starting', 'running', 'unverified'}:
                return {'state': row['state'], 'changed': False}
            changed = row['state'] != 'unverified'
            details = mark_shell_unverified(self, db, row)
            self._event(db, 'runtime.shell_unverified', {'session_id': session, 'call_id': call_id,
                                                        'task_id': details.get('task_id')})
            return {'state': 'unverified', 'changed': changed}
        return self._mutate('runtime.shell_unverified', payload, operation, work)

    def runtime_resume_session(self, host, session, target_session, expected_revision, operation):
        if not isinstance(expected_revision, int) or isinstance(expected_revision, bool):
            raise ValidationError('A control revision is required')
        payload = dict(host=host, session=session, target_session=target_session, expected_revision=expected_revision)

        def work(db):
            self._association(db, host, session)
            run = db.execute('SELECT * FROM workflow_project WHERE id=1').fetchone()
            actor = db.execute('SELECT role,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                               (host, session)).fetchone()
            target = db.execute('SELECT role,pause_reason,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                                (host, target_session)).fetchone()
            if not actor or actor['role'] != 'main' or actor['detached'] or run['main_session_id'] != session:
                raise ValidationError('Only the project main may resume sessions')
            if run['control_revision'] != expected_revision:
                raise ConflictError('Control revision changed during resume')
            if run['state'] != 'running' or not target or target['detached'] or target['role'] not in {'main', 'node_core'}:
                raise ConflictError('Session is not eligible to resume')
            if target['pause_reason'] is not None and target['pause_reason'] not in RESUMABLE_SESSION_PAUSES:
                return {'resumed': False, 'reason': 'not_paused'}
            if target['pause_reason'] == 'budget':
                budget = view(self, db, host, target_session)
                if budget['reason']:
                    raise BudgetError(f"自主调度预算已到限：{budget['reason']}；先用 /research budget 显式调整额度，再恢复。")
            unknown = db.execute("SELECT task_id FROM exploration_tasks WHERE session_id=? AND state='unverified'", (target_session,)).fetchone()
            if unknown:
                return {'resumed': False, 'reason': 'execution_unverified', 'task_id': unknown['task_id']}
            shells = pending_shells(db, host, target_session, run['generation'])
            uncertain = []
            for shell in shells:
                details = json.loads(shell['details'])
                live = db.execute("SELECT details FROM workflow_intents WHERE intent_id=? AND session_id=? "
                                  "AND kind='execution_start' AND state='open'",
                                  ('execution-start:' + (details.get('execution_token') or ''), target_session)).fetchone()
                execution = json.loads(live['details']) if live else {}
                if (shell['state'] == 'starting' and execution.get('host') == host
                        and execution.get('generation') == run['generation']):
                    if not execution.get('message_id') or not execution.get('reservation_id') or execution.get('ambiguous'):
                        return {'resumed': False, 'reason': 'execution_binding_pending', 'task_id': details['task_id']}
                    continue
                if shell['state'] != 'running':
                    uncertain.append(shell)
            for shell in uncertain:
                mark_shell_unverified(self, db, shell)
            if uncertain:
                return {'resumed': False, 'reason': 'execution_unverified', 'task_id': json.loads(uncertain[0]['details'])['task_id']}
            db.execute('UPDATE workflow_sessions SET pause_reason=NULL WHERE host_id=? AND session_id=?',
                       (host, target_session))
            db.execute('UPDATE runtime_progress SET idle_turns=0 WHERE generation=? AND host_id=? AND session_id=?',
                       (run['generation'], host, target_session))
            if target['pause_reason'] == 'awaiting_user':
                config = self._project(db)['config']
                if config.pop('pending_exploration_question', None) is not None:
                    self._set_project_config(db, config)
            self._event(db, 'runtime.session_resumed', {'session_id': target_session, 'prior_reason': target['pause_reason']})
            return {'resumed': True, 'waiting_external': bool(shells)}
        return self._mutate('runtime.resume_session', payload, operation, work)

    def runtime_resume_awaiting_user(self, host, session, operation):
        with self._read() as db:
            if not db.execute('SELECT 1 FROM requests WHERE request_id=?', (operation,)).fetchone():
                run = db.execute('SELECT state,main_session_id FROM workflow_project WHERE id=1').fetchone()
                actor = db.execute('SELECT role,pause_reason,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                                   (host, session)).fetchone()
                if (not run or run['state'] != 'running' or not actor or actor['detached']
                        or actor['role'] != 'main' or run['main_session_id'] != session
                        or actor['pause_reason'] != 'awaiting_user'):
                    return {'resumed': False, 'reason': 'not_awaiting_user'}
        payload = dict(host=host, session=session)

        def work(db):
            self._association(db, host, session)
            run = db.execute('SELECT * FROM workflow_project WHERE id=1').fetchone()
            actor = db.execute('SELECT role,pause_reason,detached FROM workflow_sessions WHERE host_id=? AND session_id=?',
                               (host, session)).fetchone()
            if (not run or run['state'] != 'running' or not actor or actor['detached']
                    or actor['role'] != 'main' or run['main_session_id'] != session
                    or actor['pause_reason'] != 'awaiting_user'):
                return {'resumed': False, 'reason': 'not_awaiting_user'}
            at = timestamp()
            db.execute('UPDATE workflow_sessions SET pause_reason=NULL WHERE host_id=? AND session_id=?',
                       (host, session))
            db.execute('UPDATE workflow_project SET control_revision=control_revision+1,updated_at=? WHERE id=1', (at,))
            db.execute('UPDATE runtime_progress SET idle_turns=0 WHERE generation=? AND host_id=? AND session_id=?',
                       (run['generation'], host, session))
            config = self._project(db)['config']
            prior_question = config.pop('pending_exploration_question', None)
            if prior_question is not None:
                self._set_project_config(db, config)
            self._event(db, 'runtime.session_resumed', {
                'session_id': session, 'prior_reason': 'awaiting_user', 'trigger': 'user_prompt'})
            return {'resumed': True, 'prior_question': prior_question}
        return self._mutate('runtime.resume_awaiting_user', payload, operation, work)

    def runtime_reserve(self, host, session, operation, source_snapshot=None, wake_intent_id=None, launch_intent_id=None, specialist_launch_id=None, message_id=None):
        if message_id is not None and (not isinstance(message_id, str) or not message_id.startswith('msg_')):
            raise ValidationError('A valid host message ID is required')
        def work(db):
            # This operation is host-only. A specialist may be delegated by a
            # manually controlled node; ordinary autonomous turns require running.
            actor = db.execute('SELECT role,pause_reason FROM workflow_sessions WHERE host_id=? AND session_id=? AND detached=0',
                               (host, session)).fetchone()
            if actor and actor['role'] == 'node_core':
                unknown = db.execute("SELECT task_id FROM exploration_tasks WHERE session_id=? AND state='unverified' LIMIT 1", (session,)).fetchone()
                if unknown:
                    run = db.execute('SELECT state,control_revision FROM workflow_project WHERE id=1').fetchone()
                    raise ResearchExecutionUnverified(run['state'], run['control_revision'], unknown['task_id'],
                                                      actor['pause_reason'], controller_phase(db))
            if wake_intent_id:
                intent = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='notification_wake' AND session_id=?",
                                    (wake_intent_id, session)).fetchone()
                if not intent or intent['state'] != 'submitting' or json.loads(intent['details'])['host'] != host:
                    raise ConflictError('Coordinator wake is not authorized')
                notice = db.execute('SELECT * FROM workflow_notifications WHERE notification_id=?',
                                    (json.loads(intent['details'])['notification_id'],)).fetchone()
                if notice and notice['kind'] == 'exploration_result' and not self._exploration_notice_pending(db, notice):
                    raise ConflictError('Exploration result is no longer pending')
            if launch_intent_id:
                launch = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='node_launch'",
                                    (launch_intent_id,)).fetchone()
                details = json.loads(launch['details']) if launch else {}
                if (not launch or launch['state'] != 'ready' or details.get('host') != host
                        or details.get('session_id') != session):
                    raise ConflictError('Node launch is not authorized for this session')
            if specialist_launch_id:
                specialist = db.execute("SELECT * FROM workflow_intents WHERE intent_id=? AND kind='specialist_launch'", (specialist_launch_id,)).fetchone()
                specialist_details = json.loads(specialist['details']) if specialist else {}
                if not specialist or specialist['state'] != 'bound' or specialist_details.get('session_id') != session:
                    raise ConflictError('Specialist launch is not authorized for this session')
                require_new_work(db, host, specialist_details['parent'], manual=True)
            require_new_work(db, host, session, manual=bool(actor and actor['role'] == 'specialist'),
                             waiting=bool(wake_intent_id))
            run = db.execute('SELECT generation,state,control_revision FROM workflow_project WHERE id=1').fetchone()
            # Specialists are mediated one-shot requests, including manual node work.
            start(self, db, run['generation'], timestamp())
            state = view(self,db,host,session)
            if state['reason']:
                db.execute("UPDATE workflow_sessions SET pause_reason='budget' WHERE session_id=?", (session,))
                return {'allowed':False, **state}
            rid = 'BR-' + uuid4().hex
            upper = db.execute('SELECT COALESCE(MAX(event_id),0) FROM events').fetchone()[0]
            db.execute('''INSERT INTO runtime_progress VALUES(?,?,?,?,0,NULL)
                ON CONFLICT(generation,host_id,session_id) DO UPDATE SET last_event_sequence=excluded.last_event_sequence''',
                (run['generation'],host,session,upper))
            db.execute('INSERT INTO runtime_budget_reservations VALUES(?,?,?,?,?,?,?,?)',
                       (rid,run['generation'],'turn',session,state['scope_owner'],operation,'reserved',timestamp()))
            if message_id:
                authorization = dict(host=host, session=session, reservation_id=rid, message_id=message_id,
                                     generation=run['generation'], control_revision=run['control_revision'])
                db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                           ('turn-authorization:' + rid, 'turn_authorization', session, 'issued', json.dumps(authorization, sort_keys=True), timestamp()))
            if launch_intent_id:
                details['reservation_id'] = rid
                db.execute("UPDATE workflow_intents SET state='sending',details=?,updated_at=? WHERE intent_id=?",
                           (json.dumps(details, sort_keys=True), timestamp(), launch_intent_id))
            if specialist_launch_id:
                specialist_details['reservation_id'] = rid
                db.execute("UPDATE workflow_intents SET state='sending',details=?,updated_at=? WHERE intent_id=?",
                           (json.dumps(specialist_details, sort_keys=True), timestamp(), specialist_launch_id))
            if state['scope_owner'].startswith('node:'):
                digest=source_digest(db,host,session,source_snapshot)
                self._event(db,'runtime.workspace_baseline',{'host_id':host,'session_id':session,'algorithm':SOURCE_ALGORITHM,
                    'digest':digest,'source_identity':source_identity(source_snapshot) if digest is not None else None})
            return {'allowed':True,'reservation_id':rid,**state}
        payload = dict(host=host, session=session)
        if wake_intent_id:
            payload['wake_intent_id'] = wake_intent_id
        if launch_intent_id:
            payload['launch_intent_id'] = launch_intent_id
        if specialist_launch_id:
            payload['specialist_launch_id'] = specialist_launch_id
        if message_id:
            payload['message_id'] = message_id
        return self._mutate('runtime.reserve',payload,operation,work)

    def set_project_deliverable(self, ref: str, operation: str):
        """Explicitly record the project's designated deliverable frozen ref in project.config."""
        from . import frozen_refs
        if not isinstance(ref, str) or not ref.strip() or not frozen_refs.is_frozen(ref.strip()):
            raise ValidationError('current_deliverable_ref must be a frozen file reference')
        ref = ref.strip()

        def work(db):
            resolution, path = frozen_refs.open(db, self.root, ref)
            if resolution['outcome'] != 'resolved' or path is None or not path.is_file():
                raise ValidationError(f'Deliverable reference does not resolve to a frozen file: {ref}')
            project = self._project(db)
            gen_row = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            cur_gen = gen_row['generation'] if gen_row else 0
            config = dict(project['config'])
            config['current_deliverable_ref'] = ref
            config['current_deliverable_generation'] = cur_gen
            db.execute('UPDATE project SET config=? WHERE project_id=?', (json.dumps(config, sort_keys=True), project['project_id']))
            self._event(db, 'project.deliverable_set', {'ref': ref, 'sha256': resolution['object']['version']})
            return {'current_deliverable_ref': ref, 'sha256': resolution['object']['version']}
        return self._mutate('project.deliverable_set', {'ref': ref}, operation, work)

    def _describe_frozen_deliverable(self, db, ref: str, source: str):
        from . import frozen_refs
        resolution, path = frozen_refs.open(db, self.root, ref)
        if resolution['outcome'] != 'resolved' or path is None or not path.is_file():
            return None
        parsed = frozen_refs.parse(ref)
        pub_id = parsed.get('publication_id')
        item_id = parsed.get('item_id')
        status = None
        node_id = None
        source_path = None
        created_at = None
        if pub_id:
            pub = db.execute(
                'SELECT status, node_id, created_at FROM publications WHERE publication_id=?',
                (pub_id,),
            ).fetchone()
            if pub:
                status, node_id, created_at = pub['status'], pub['node_id'], pub['created_at']
            if item_id:
                item = db.execute(
                    'SELECT source_path FROM publication_items WHERE publication_id=? AND item_id=?',
                    (pub_id, item_id),
                ).fetchone()
                if item:
                    source_path = item['source_path']
        return {
            'ref': ref,
            'source': source,
            'publication_id': pub_id,
            'item_id': item_id,
            'status': status,
            'node_id': node_id,
            'sha256': resolution['object']['version'],
            'bytes': path.stat().st_size,
            'source_path': source_path,
            'created_at': created_at,
        }

    def _explicit_project_deliverable(self, db, generation: int | None = None):
        """Return ONLY an explicitly designated project-level deliverable ref; never guess from node outputs."""
        if generation is None:
            row = db.execute('SELECT generation FROM workflow_project WHERE id=1').fetchone()
            generation = row['generation'] if row else 0
        config = self._project(db)['config']
        explicit_ref = config.get('current_deliverable_ref')
        explicit_gen = config.get('current_deliverable_generation')
        if (
            isinstance(explicit_ref, str)
            and explicit_ref.strip()
            and (explicit_gen is None or explicit_gen == generation)
        ):
            described = self._describe_frozen_deliverable(db, explicit_ref.strip(), 'project_config')
            if described is not None:
                return described
        # Check conclusion_publications bound to an explicit conclusion_draft for the current generation.
        has_cp = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conclusion_publications'"
        ).fetchone()
        if has_cp:
            bound = db.execute(
                """
                SELECT cp.publication_id, cp.report_item_id
                FROM conclusion_publications cp
                JOIN conclusion_drafts cd USING(draft_id)
                WHERE cd.generation=?
                ORDER BY cp.rowid DESC LIMIT 1
                """,
                (generation,),
            ).fetchone()
            if bound:
                ref = f"pub/{bound['publication_id']}#{bound['report_item_id']}"
                described = self._describe_frozen_deliverable(db, ref, 'conclusion_draft')
                if described is not None:
                    return described
        return None

    def _candidate_materials(self, db, limit: int = 10) -> list[dict]:
        """List recent frozen publication file items separately from explicit project deliverables."""
        from .publication_display import DISPLAY_ID, DISPLAY_KIND
        pubs = list(db.execute(
            "SELECT publication_id,status,node_id,summary,created_at FROM publications ORDER BY rowid DESC LIMIT 30"
        ))
        candidates: list[dict] = []
        for pub in pubs:
            items = list(db.execute(
                "SELECT item_id,kind,object_version,object_kind,source_path,content "
                "FROM publication_items WHERE publication_id=? ORDER BY rowid DESC",
                (pub['publication_id'],),
            ))
            primary_id = None
            for item in items:
                if item['item_id'] == DISPLAY_ID and item['kind'] == DISPLAY_KIND:
                    try:
                        primary_id = json.loads(item['content']).get('primary_item_id')
                    except ValueError:
                        primary_id = None
            for item in items:
                if (
                    item['item_id'] == DISPLAY_ID
                    or item['kind'] == DISPLAY_KIND
                    or item['object_kind'] != 'file'
                    or not item['object_version']
                ):
                    continue
                obj_path = Path(self.meta) / 'objects' / item['object_version']
                size_bytes = obj_path.stat().st_size if obj_path.is_file() else None
                candidates.append({
                    'ref': f"pub/{pub['publication_id']}#{item['item_id']}",
                    'publication_id': pub['publication_id'],
                    'item_id': item['item_id'],
                    'kind': item['kind'],
                    'status': pub['status'],
                    'node_id': pub['node_id'],
                    'source_path': item['source_path'],
                    'sha256': item['object_version'],
                    'bytes': size_bytes,
                    'is_primary_display': item['item_id'] == primary_id,
                    'created_at': pub['created_at'],
                })
        # Surface answer/report materials ahead of auxiliary code/data scripts without mislabeling them as final.
        def _rank(entry: dict):
            kind = str(entry.get('kind') or '').lower()
            item_id = str(entry.get('item_id') or '').lower()
            src = str(entry.get('source_path') or '').lower()
            is_answer = kind == 'answer' or item_id == 'answer' or src.endswith('/answer.md') or src == 'answer.md'
            is_report = kind == 'report' or bool(entry.get('is_primary_display'))
            is_aux = kind in {'data', 'code', 'script'}
            return (0 if is_answer else 1 if is_report and not is_aux else 2 if not is_aux else 3)
        candidates.sort(key=_rank)
        return candidates[:limit]

    def _best_deliverable(self, db):
        """Compatibility alias returning ONLY the explicitly designated project deliverable (never guessed)."""
        return self._explicit_project_deliverable(db)

    def runtime_budget_stop(self, host, session, operation):
        def work(db):
            state = view(self,db,host,session)
            if not state['expired'] or state['run_state'] != 'running':
                return {'stopped':False,**state}
            affected_tasks = list(db.execute("SELECT task_id,node_id,state FROM exploration_tasks "
                "WHERE state IN ('queued','starting','running','waiting','stopping')"))
            from .workflow_store import cancel_unstarted_exploration
            settled_tasks = cancel_unstarted_exploration(self, db, state['generation'], 'budget_exhausted')
            db.execute("UPDATE workflow_project SET state='paused' WHERE id=1")
            db.execute("UPDATE project SET control='paused'")
            db.execute("UPDATE exploration_tasks SET state='cancelled',error='wall_clock_budget: queued request cancelled',updated_at=? WHERE state='queued'",(timestamp(),))
            db.execute("UPDATE exploration_tasks SET state='unverified',error='wall_clock_budget: exit not yet verified',updated_at=? WHERE state IN ('starting','running','waiting','stopping')",(timestamp(),))
            db.execute("UPDATE specialist_tasks SET state='unverified',exit_verified=0 WHERE state IN ('starting','running')")
            db.execute("UPDATE workflow_intents SET state='revoked',updated_at=? WHERE kind IN ('execution_start','turn_authorization') AND state IN ('open','issued')", (timestamp(),))
            db.execute("UPDATE workflow_sessions SET pause_reason='budget' WHERE detached=0")
            for task in affected_tasks:
                if task['task_id'] in settled_tasks:
                    continue
                outcome = 'cancelled' if task['state'] == 'queued' else 'unverified'
                self.exploration_record_result(db, task['node_id'], f"task:{task['task_id']}:{outcome}",
                    outcome, None, {'task_id': task['task_id'], 'reason': 'budget_exhausted'})
            best = self._explicit_project_deliverable(db, generation=state['generation'])
            candidates = self._candidate_materials(db)
            unresolved = []
            if db.execute('PRAGMA user_version').fetchone()[0] >= 11:
                from .review_lifecycle import extract_challenge_specialist_id, unresolved_challenges
                for ch in unresolved_challenges(db):
                    refs = json.loads(ch['evidence_refs'])
                    entry = {
                        'target_ref': ch['target_ref'],
                        'obligation_id': ch['obligation_id'],
                        'review_event': ch['event_id'],
                        'review_ref': refs[0] if refs else None,
                        'reason': ch['reason'],
                    }
                    spec_id = extract_challenge_specialist_id(ch)
                    if spec_id:
                        entry['specialist_task_id'] = spec_id
                    unresolved.append(entry)
            exported_path = None
            export_error = None
            export_skipped_reason = None
            existing_target = None
            export_target = self._project(db)['config'].get('timeout_export_path')
            if isinstance(export_target, str) and export_target.strip():
                target_rel = export_target.strip()
                try:
                    from . import artifact_ops
                    ws_info = artifact_ops.hash_workspace_file(self.root, target_rel)
                    if ws_info.get('exists'):
                        existing_target = {
                            'path': ws_info['path'],
                            'sha256': ws_info['sha256'],
                            'bytes': ws_info['bytes'],
                        }
                except Exception:
                    pass
                if best is None:
                    export_skipped_reason = 'no_explicit_project_deliverable'
                else:
                    try:
                        from . import artifact_ops
                        exported = artifact_ops.export_frozen_file(
                            db, self.root, self.root, best['ref'], target_rel, overwrite=False
                        )
                        if exported.get('exact_match') is True and exported.get('target_sha256') == best['sha256']:
                            exported_path = exported['target_path']
                        else:
                            export_error = 'Exported file SHA-256 verification did not match frozen deliverable'
                    except Exception as exc:
                        export_error = str(exc)
            timeout_delivery = {
                'status': 'timeout' if (state.get('reason') or 'wall_clock') == 'wall_clock' else 'budget_exhausted',
                'formal_concluded': False,
                'stop_reason': state.get('reason') or 'wall_clock',
                'generation': state['generation'],
                'recorded_at': timestamp(),
                'best_deliverable_ref': best['ref'] if best else None,
                'best_deliverable_sha256': best['sha256'] if best else None,
                'best_deliverable_status': best['status'] if best else None,
                'deliverable_source': best['source'] if best else None,
                'candidate_materials': candidates,
                'exported_path': exported_path,
                **({'export_error': export_error} if export_error else {}),
                **({'export_skipped_reason': export_skipped_reason} if export_skipped_reason else {}),
                **({'existing_target_workspace': existing_target} if existing_target else {}),
                'unresolved_challenges': unresolved,
                'incomplete_tasks': [
                    {'task_id': t['task_id'], 'node_id': t['node_id'], 'prior_state': t['state']}
                    for t in affected_tasks
                ],
            }
            try:
                manifest_path = Path(self.meta) / 'timeout_delivery.json'
                tmp_path = Path(self.meta) / f'.timeout_delivery.{uuid4().hex}.tmp'
                tmp_path.write_text(json.dumps(timeout_delivery, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
                os.replace(tmp_path, manifest_path)
            except OSError:
                pass
            self._event(db,'runtime.budget_exhausted',{**state, 'timeout_delivery': timeout_delivery})
            return {'stopped':True,'timeout_delivery':timeout_delivery,**state}
        return self._mutate('runtime.budget_stop',dict(host=host,session=session),operation,work)

    def runtime_turn_finished(self, host, session, turn, operation, source_snapshot=None):
        def work(db):
            from .review_lifecycle import generation
            gen = generation(db)
            previous = db.execute('SELECT * FROM runtime_progress WHERE generation=? AND host_id=? AND session_id=?',(gen,host,session)).fetchone()
            shells = pending_shells(db, host, session, gen)
            waiting_external = any(row['state'] == 'running' for row in shells)
            external_unverified = any(row['state'] in {'starting', 'unverified'} for row in shells)
            if previous and previous['last_finished_turn']==turn:
                return {'idle_turns':previous['idle_turns'],'meaningful':False,'duplicate':True,
                        'waiting_external':waiting_external,'external_unverified':external_unverified}
            lower = previous['last_event_sequence'] if previous else 0
            upper = db.execute('SELECT COALESCE(MAX(event_id),0) FROM events').fetchone()[0]
            associated = db.execute('SELECT association_id FROM associations WHERE host_id=? AND session_id=? AND ended_at IS NULL',(host,session)).fetchone()
            mine = owner(db,host,session)
            meaningful = False
            started_shell = False
            baseline = None
            baseline_identity = None
            for row in db.execute('SELECT kind,data FROM events WHERE event_id>? AND event_id<=?',(lower,upper)):
                data = json.loads(row['data'])
                kind = row['kind']
                if kind == 'runtime.shell_started' and data.get('session_id') == session:
                    started_shell = True
                if kind=='runtime.workspace_baseline' and data['host_id']==host and data['session_id']==session:
                    baseline=data['digest'] if data.get('algorithm')==SOURCE_ALGORITHM else None
                    baseline_identity=data.get('source_identity')
                elif kind == 'knowledge.recorded' and (data.get('node_id') == (mine[5:] if mine.startswith('node:') else None)):
                    ref = data['ref']
                    k = db.execute('SELECT statement,scope,conditions,evidence_refs,dependencies FROM knowledge_revisions WHERE knowledge_id=? AND revision=?',
                                   (ref.split('/')[1].split('@')[0],int(ref.split('@')[1]))).fetchone()
                    duplicates = db.execute('''SELECT COUNT(*) FROM knowledge_revisions r JOIN knowledge_entries e USING(knowledge_id)
                        WHERE e.node_id IS ? AND r.statement=? AND r.scope=? AND r.conditions=? AND r.evidence_refs=? AND r.dependencies=?''',
                        ((mine[5:] if mine.startswith('node:') else None),*tuple(k))).fetchone()[0]
                    meaningful |= bool(json.loads(k['evidence_refs'])) and duplicates == 1
                elif kind == 'knowledge.revised':
                    ref = data['ref']; kid,revision=ref.split('/')[1].split('@'); revision=int(revision)
                    entry = db.execute('SELECT node_id FROM knowledge_entries WHERE knowledge_id=?',(kid,)).fetchone()
                    if entry[0] == (mine[5:] if mine.startswith('node:') else None):
                        values = list(db.execute('SELECT evidence_refs,scope,conditions,status FROM knowledge_revisions WHERE knowledge_id=? AND revision IN (?,?) ORDER BY revision',(kid,revision-1,revision)))
                        meaningful |= len(values)==2 and tuple(values[0])!=tuple(values[1])
                        change = db.execute('SELECT kind,affected_scope_mode FROM knowledge_changes WHERE change_id=?',(data['change_id'],)).fetchone()
                        meaningful |= change['kind'] != 'reword' and change['affected_scope_mode'] != 'none'
                elif kind == 'publication.created':
                    pub = db.execute('SELECT p.rowid,p.node_id,a.association_id FROM publications p JOIN attempts a USING(attempt_id) WHERE p.publication_id=?',(data['publication_id'],)).fetchone()
                    if pub and associated and pub['association_id']==associated[0]:
                        materials=publication_materials(db,data['publication_id'])
                        prior=db.execute('SELECT publication_id FROM publications WHERE node_id IS ? AND rowid<?',(pub['node_id'],pub['rowid']))
                        meaningful |= bool(materials) and not any(publication_materials(db,row[0])==materials for row in prior)
                elif mine=='project' and kind=='node.proposed':
                    duplicates = db.execute('SELECT COUNT(*) FROM nodes WHERE question=? AND plan=? AND inputs=?',
                        (data['question'],data['plan'],json.dumps(data['inputs'],ensure_ascii=False,sort_keys=True))).fetchone()[0]
                    meaningful |= duplicates==1
                elif mine=='project' and kind=='project.concluded':
                    meaningful = True
                elif mine=='project' and kind=='exploration.decided':
                    meaningful |= data.get('actor')=={'host_id':host,'session_id':session} and bool(data.get('result_ids'))
                elif mine=='project' and kind=='exploration.policy_changed':
                    meaningful |= data.get('actor')=={'host_id':host,'session_id':session}
                elif mine=='project' and kind in {'exploration.scope_saved', 'exploration.route_saved'}:
                    meaningful |= data.get('actor')=={'host_id':host,'session_id':session} and str(data.get('ref', '')).endswith('@1')
                elif mine=='project' and kind=='exploration.question_asked':
                    meaningful |= data.get('actor')=={'host_id':host,'session_id':session}
                elif kind=='review.scope_changed':
                    meaningful |= data['actor'].get('host_id')==host and data['actor'].get('session_id')==session and bool(data['added'])
                elif kind == 'review.completed':
                    meaningful |= data.get('node_id') == (mine[5:] if mine.startswith('node:') else None)
                elif kind=='review.challenge_disposed' and data['actor']=={'host_id':host,'session_id':session} and data['kind']!='unresolved':
                    duplicates=db.execute('SELECT COUNT(*) FROM events WHERE kind=? AND data=?',(kind,row['data'])).fetchone()[0]
                    meaningful |= duplicates==1
                elif kind == 'knowledge.disposed':
                    kid = data['affected_version'].split('/')[1].split('@')[0]
                    target_owner = db.execute('SELECT node_id FROM knowledge_entries WHERE knowledge_id=?',(kid,)).fetchone()[0]
                    current = db.execute('SELECT kind,evidence_refs,replacement_ref,source_sequence FROM knowledge_dispositions WHERE disposition_id=?',(data['disposition_id'],)).fetchone()
                    prior = db.execute('''SELECT kind,evidence_refs,replacement_ref FROM knowledge_dispositions
                        WHERE change_id=? AND affected_version=? AND source_sequence<? ORDER BY source_sequence DESC LIMIT 1''',
                        (data['change_id'],data['affected_version'],current['source_sequence'])).fetchone()
                    meaningful |= target_owner == (mine[5:] if mine.startswith('node:') else None) and (
                        prior is None or tuple(current)[:3] != tuple(prior))
            workspace=source_digest(db,host,session,source_snapshot)
            source_changed=baseline!=workspace if baseline is not None and workspace is not None and baseline_identity==source_identity(source_snapshot) else None
            meaningful |= source_changed is True
            idle = 0 if meaningful else (previous['idle_turns'] if previous else 0) + (0 if shells and not started_shell else 1)
            db.execute('INSERT INTO runtime_progress VALUES(?,?,?,?,?,?) ON CONFLICT(generation,host_id,session_id) DO UPDATE SET last_event_sequence=excluded.last_event_sequence,idle_turns=excluded.idle_turns,last_finished_turn=excluded.last_finished_turn',
                       (gen,host,session,upper,idle,turn))
            return {'idle_turns':idle,'meaningful':bool(meaningful),'source_workspace_changed':source_changed,
                    'waiting_external':waiting_external,'external_unverified':external_unverified}
        return self._mutate('runtime.turn_finished',dict(host=host,session=session,turn=turn),operation,work)

    def runtime_execution_end(self, host, session, turn, outcome, operation, execution_token=None, event_seq=None):
        def work(db):
            if execution_token:
                intent_id = 'execution-terminal:' + hashlib.sha256((host + ':' + session + ':' + execution_token).encode()).hexdigest()
                if db.execute('SELECT 1 FROM workflow_intents WHERE intent_id=?', (intent_id,)).fetchone():
                    return {'turn': turn, 'claimed': False}
                db.execute('INSERT INTO workflow_intents VALUES(?,?,?,?,?,?)',
                           (intent_id, 'execution_terminal', session, 'settled', json.dumps({'host': host, 'session': session,
                            'execution_token': execution_token, 'turn': turn, 'outcome': outcome, 'event_seq': event_seq}, sort_keys=True), timestamp()))
                db.execute("UPDATE workflow_intents SET state='ended',updated_at=? WHERE intent_id=? AND kind='execution_start' AND state='open'",
                           (timestamp(), 'execution-start:' + execution_token))
                if outcome != 'succeeded':
                    db.execute("UPDATE workflow_intents SET state='cancelled',updated_at=? WHERE kind='node_finish' "
                               "AND session_id=? AND state='pending' AND json_extract(details,'$.turn_token')=?",
                               (timestamp(), session, execution_token))
            return {'turn':turn, 'claimed':True}
        payload = dict(host=host,session=session,turn=turn,outcome=outcome)
        if execution_token:
            payload['execution_token'] = execution_token
        if event_seq is not None:
            payload['event_seq'] = event_seq
        return self._mutate('runtime.execution_end',payload,operation,work)

    def runtime_submitted(self, host, session, reservation, operation):
        def work(db):
            row=db.execute('SELECT session_id,state FROM runtime_budget_reservations WHERE reservation_id=?',(reservation,)).fetchone()
            if not row or row[0]!=session:
                raise ValidationError('Reservation belongs to another session')
            if row['state'] == 'not_sent':
                raise ConflictError('Reservation was proven unsent and revoked')
            db.execute("UPDATE runtime_budget_reservations SET state='submitted' WHERE reservation_id=?",(reservation,))
            return {'submitted':True}
        return self._mutate('runtime.submitted',dict(host=host,session=session,reservation=reservation),operation,work)
