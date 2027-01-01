"""Read-only metadata projection of the authorized Matrix directory and routes."""

import argparse
from contextlib import closing, contextmanager
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
import sys
import time
import unicodedata

CHAT = '-1003793107358'
PREFIX = f'agent:main:telegram:group:{CHAT}:'
LOCAL_PREFIX = 'gateway.local_policy.v1:'
STOCK_ID = re.compile(r'[0-9]{8}_[0-9]{6}_[a-f0-9]{8}')
LOCAL_ID = re.compile(r'local-[a-f0-9]{64}')
MAX_DIRECTORY_BYTES = 2 << 20
MAX_THREADS = 512
MAX_ROUTES = 4096
MAX_LOCAL = 2048  # bound the complete index (local IDs, pins and recency) below 1 MiB
MAX_MEDIA_CANDIDATES = 512


def _media_candidates(db, profile):
    # Retain at most 512 proofs from the latest 8192 admissions. Only scalar
    # identities leave SQLite; result bodies, messages and admission payloads do not.
    rows = db.execute('''
        WITH tail AS (
            SELECT seq,admission_id,target_session_id,status,outcome FROM session_admissions
            WHERE seq>(SELECT coalesce(max(seq),0)-8192 FROM session_admissions)
            ORDER BY seq DESC LIMIT 8192
        ), retained AS (
            SELECT a.seq,a.admission_id,a.target_session_id AS sid,
                CASE WHEN json_valid(m.value) THEN m.value ELSE '{}' END AS v
            FROM tail a JOIN state_meta m
                ON m.key='gateway.admission.result.v1.' || a.admission_id
            WHERE a.status='terminal' AND a.outcome='completed'
        ), proofs AS (
            SELECT *,json_extract(v,'$.result.persisted_turn.user_row_id') AS u,
                json_extract(v,'$.result.persisted_turn.final_assistant_row_id') AS f
            FROM retained
        )
        SELECT p.sid,p.admission_id,p.u,p.f FROM proofs p
        JOIN messages u ON u.id=p.u AND u.session_id=p.sid
        JOIN messages f ON f.id=p.f AND f.session_id=p.sid
        WHERE json_extract(v,'$.result.session_id')=p.sid
            AND coalesce(json_extract(v,'$.result.profile_id'),:profile)=:profile
            AND json_type(v,'$.result.completed')='true'
            AND json_type(v,'$.result.persisted_turn.complete')='true'
            AND json_type(v,'$.result.persisted_turn.user_row_id')='integer'
            AND json_type(v,'$.result.persisted_turn.final_assistant_row_id')='integer'
            AND p.u>0 AND p.u<p.f AND p.f<9007199254740992
            AND json_type(v,'$.result.persisted_turn.row_ids')='array'
            AND json_type(v,'$.result.persisted_turn.row_ids[0]')='integer'
            AND json_type(v,'$.result.persisted_turn.row_ids[#-1]')='integer'
            AND json_extract(v,'$.result.persisted_turn.row_ids[0]')=p.u
            AND json_extract(v,'$.result.persisted_turn.row_ids[#-1]')=p.f
            AND u.role='user' AND u.display_kind='async_delegation_complete'
            AND f.role='assistant' AND u.active=1 AND f.active=1
            AND NOT EXISTS (SELECT 1 FROM json_tree(v) WHERE key IS NOT NULL
                            GROUP BY parent,key HAVING count(*)>1)
        ORDER BY p.seq DESC LIMIT :limit
    ''', {'profile': str(profile), 'limit': MAX_MEDIA_CANDIDATES})
    return [
        (sid, admission, user, final) for sid, admission, user, final in rows
        if isinstance(sid, str) and LOCAL_ID.fullmatch(sid)
        and isinstance(admission, str) and re.fullmatch(r'[a-f0-9]{32}', admission)
    ]


def _thread(value):
    if isinstance(value, str) and re.fullmatch(r'[1-9][0-9]{0,9}', value):
        n = int(value)
        if n < 2**31:
            return n
    return None


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate JSON field')
    return result


def _directory(profile):
    with (profile / 'channel_directory.json').open('rb') as source:
        data = source.read(MAX_DIRECTORY_BYTES + 1)
    if len(data) > MAX_DIRECTORY_BYTES:
        raise ValueError('directory exceeds limit')
    rows = json.loads(data.decode('utf-8'), object_pairs_hook=_unique_object)[
        'platforms'
    ]['telegram']
    if not isinstance(rows, list) or len(rows) > 16384:
        raise ValueError('invalid directory')
    names = {}
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError('invalid directory entry')
        key = row.get('id')
        if not isinstance(key, str) or not key.startswith(CHAT + ':'):
            continue
        thread = _thread(key[len(CHAT) + 1 :])
        declared = _thread(row.get('thread_id'))
        if thread is None or declared != thread:
            # A malformed pair cannot bless either thread via another record.
            for n in (thread, declared):
                if n is not None:
                    names[n] = None
            continue
        name = row.get('name')
        if (
            row.get('type') != 'group'
            or not isinstance(name, str)
            or not name.strip()
            or len(name) > 256
            or any(
                unicodedata.category(c) in ('Cc', 'Cs')
                or unicodedata.bidirectional(c)
                in ('RLE', 'LRE', 'RLO', 'LRO', 'PDF', 'RLI', 'LRI', 'FSI', 'PDI')
                for c in name
            )
            or len(name.encode('utf-8')) > 512
        ):
            name = None
        names[thread] = name if names.get(thread, name) == name else None
    if len(names) > MAX_THREADS:
        raise ValueError('too many directory threads')
    return names


# Fetch only a thread slot, a per-user flag, and (when proven) a canonical target.
# An unthreaded group participant can have a numeric key suffix too: test the
# actual origin on BOTH sides of the route. Never use prev_session_id, search
# other transcripts, or substitute the latest session with the same peer stamp.
_ROUTES = '''
WITH scoped AS (
    SELECT session_key, substr(session_key, length(:prefix)+1) AS tail, entry_json AS e
    FROM gateway_routing WHERE scope=:scope AND session_key GLOB :pattern
), lanes AS (
    SELECT *, instr(tail, ':') AS split FROM scoped
)
SELECT CASE WHEN split THEN substr(tail, 1, split-1) ELSE tail END, split != 0,
    CASE WHEN split=0
        AND json_extract(e,'$.session_key')=lanes.session_key
        AND json_extract(e,'$.platform')='telegram' AND json_extract(e,'$.chat_type')='group'
        AND json_extract(e,'$.origin.platform')='telegram' AND json_extract(e,'$.origin.chat_type')='group'
        AND json_extract(e,'$.origin.chat_id')=:chat AND json_extract(e,'$.origin.thread_id')=tail
        AND json_extract(e,'$.transport_profile')='default'
        AND coalesce(json_extract(e,'$.origin.profile'),'default')='default'
        AND s.session_key=lanes.session_key AND s.source='telegram' AND s.chat_type='group'
        AND s.chat_id=:chat AND s.thread_id=tail AND s.profile_name='default' AND s.transport_profile='default'
        AND s.hidden=0 AND s.archived=0 AND s.ended_at IS NULL AND s.end_reason IS NULL
        AND json_extract(s.origin_json,'$.platform')='telegram' AND json_extract(s.origin_json,'$.chat_type')='group'
        AND coalesce(json_extract(s.origin_json,'$.profile'),'default')='default'
        AND json_extract(s.origin_json,'$.chat_id')=:chat AND json_extract(s.origin_json,'$.thread_id')=tail
        AND NOT EXISTS (SELECT 1 FROM json_tree(e) WHERE key IS NOT NULL
                        GROUP BY parent,key HAVING count(*)>1)
        AND NOT EXISTS (SELECT 1 FROM json_tree(s.origin_json) WHERE key IS NOT NULL
                        GROUP BY parent,key HAVING count(*)>1)
        AND NOT EXISTS (SELECT 1 FROM gateway_routing other
            WHERE (other.scope IS NOT :scope OR other.session_key IS NOT lanes.session_key)
            AND EXISTS (SELECT 1 FROM json_each(other.entry_json)
                        WHERE key='session_id' AND value=s.id))
    THEN s.id END
FROM lanes LEFT JOIN sessions s ON s.id=json_extract(e,'$.session_id') LIMIT :limit
'''


# A local-* shape alone includes cron. The immutable create receipt proves the
# creation surface even when peer refresh rewrites sessions.source to 'local'.
# Select identity fields only; the policy also stores the original launch request
# and potentially sensitive configuration, neither of which may leave SQLite.
_LOCAL = '''
WITH receipts AS (
    SELECT key, json_extract(value,'$.session_id') AS root,
        json_extract(value,'$.entry.session_id') AS target, json_extract(value,'$.route') AS route,
        json_extract(value,'$.request_id') AS request, json_extract(value,'$.principal_id') AS principal
    FROM state_meta WHERE key GLOB :pattern AND json_extract(value,'$.profile_id')=:profile
        AND json_extract(value,'$.policy.source') IN ('gui','desktop')
        AND json_extract(value,'$.entry.session_key')=json_extract(value,'$.route')
        AND json_extract(value,'$.entry.origin.platform')='local' AND json_extract(value,'$.entry.origin.chat_type')='dm'
        AND json_extract(value,'$.entry.origin.chat_id')=json_extract(value,'$.session_id')
        AND json_extract(value,'$.entry.origin.user_id')=json_extract(value,'$.principal_id')
)
SELECT r.root,r.principal,r.request,s.pinned,coalesce(s.last_activity_at,s.started_at) FROM receipts r
JOIN gateway_routing g ON g.scope='' AND g.session_key=r.route
JOIN sessions s ON s.id=r.target
WHERE r.key=:receipt || r.root AND r.route='agent:main:local:dm:' || r.root
    AND length(r.principal) BETWEEN 1 AND 256 AND r.principal!='cron-owner'
    AND length(r.request) BETWEEN 1 AND 256 AND r.request NOT GLOB 'cron:*' AND r.request NOT GLOB 'channels-fresh:*'
    AND json_extract(g.entry_json,'$.session_id')=r.target AND json_extract(g.entry_json,'$.session_key')=r.route
    AND json_extract(g.entry_json,'$.origin.platform')='local' AND json_extract(g.entry_json,'$.origin.chat_type')='dm'
    AND json_extract(g.entry_json,'$.origin.chat_id')=r.root AND json_extract(g.entry_json,'$.origin.user_id')=r.principal
    AND s.session_key=r.route AND s.chat_id=r.root AND s.chat_type='dm' AND s.user_id=r.principal
    AND s.profile_name='default' AND s.source IN ('gui','desktop','local') AND s.created_source='desktop'
    AND s.hidden=0 AND s.archived=0 AND s.thread_id IS NULL
LIMIT :limit
'''


@contextmanager
def _snapshot(profile):
    state = profile / 'state.db'
    # Do not create missing WAL sidecars. The production reader additionally
    # mounts all inputs read-only. immutable=1 would silently miss committed WAL.
    with state.open('rb') as header:
        if header.read(20)[18:20] == b'\x02\x02' and not all(
            state.with_name(state.name + suffix).is_file()
            for suffix in ('-shm', '-wal')
        ):
            raise ValueError('WAL sidecars unavailable')
    with closing(
        sqlite3.connect(state.as_uri() + '?mode=ro', uri=True, timeout=2)
    ) as db:
        db.execute('PRAGMA query_only=ON')
        db.execute('PRAGMA trusted_schema=OFF')
        db.execute('PRAGMA temp_store=MEMORY')
        deadline = time.monotonic() + 5
        db.set_progress_handler(lambda: time.monotonic() >= deadline, 8192)
        db.execute('BEGIN')
        yield db


def _routes(db, profile, names):
    routes = {}
    for i, (slot, per_user, sid) in enumerate(
        db.execute(
            _ROUTES,
            {
                'scope': str(profile / 'sessions'),
                'prefix': PREFIX,
                'pattern': PREFIX + '*',
                'chat': CHAT,
                'limit': MAX_ROUTES + 1,
            },
        )
    ):
        if i >= MAX_ROUTES:
            raise ValueError('too many routes')
        n = _thread(slot)
        if n in names:
            routes[n] = (
                sid
                if n not in routes
                and not per_user
                and isinstance(sid, str)
                and STOCK_ID.fullmatch(sid)
                else None
            )
    return routes


def _cron_notes(db):
    # ponytail: bounded tail scan, use per-session indexed cursors if the profile exceeds it between polls.
    # Never select content. The admission identity survives transcript compaction.
    rows = db.execute('''
        SELECT session_id,timestamp,display_metadata
        FROM messages WHERE id>(SELECT coalesce(max(id),0)-8192 FROM messages)
        AND display_kind='internal_notification' AND length(display_metadata)<=4096
        ORDER BY id DESC
    ''')
    notes = []
    for sid, stamp, raw in rows:
        if not isinstance(sid, str) or not LOCAL_ID.fullmatch(sid):
            continue
        try:
            metadata = json.loads(raw)
            if any(
                isinstance(identity, str) and identity.startswith('["cron",')
                for identity in metadata['completion_note']
            ):
                admission = metadata['completion_admission']
                if isinstance(admission, str) and re.fullmatch(
                    r'[a-f0-9]{32}', admission
                ):
                    notes.append((sid, admission, stamp))
                    if len(notes) == 512:
                        break
        except (ValueError, TypeError, KeyError, RecursionError):
            continue
    return notes


def _reply_activity(db, since):
    # Same bounded tail as cron notes; only reply identity and timing leave Hermes.
    return [
        (sid, f'reply:{rowid}', stamp)
        for sid, rowid, stamp in db.execute(
            '''
        SELECT session_id,id,timestamp FROM messages
        WHERE id>(SELECT coalesce(max(id),0)-8192 FROM messages)
          AND session_id GLOB 'local-*' AND role='assistant' AND active=1
          AND display_kind IS NULL AND tool_calls IS NULL AND length(trim(content))>0
          AND timestamp>=? ORDER BY id DESC LIMIT 512
    ''',
            (since,),
        )
        if LOCAL_ID.fullmatch(sid)
    ]


def _project(profile):
    profile = profile.resolve(strict=True)
    names = _directory(profile)
    generated_at = time.time()
    with _snapshot(profile) as db:
        routes = _routes(db, profile, names)
        topics = [
            {'thread': n, 'name': names[n]}
            for n, sid in sorted(routes.items())
            if sid and names[n]
        ]
        recent = {}
        pins = []
        for i, (sid, actor, request, pinned, stamp) in enumerate(
            db.execute(
                _LOCAL,
                {
                    'profile': str(profile),
                    'receipt': LOCAL_PREFIX,
                    'pattern': LOCAL_PREFIX + 'local-*',
                    'limit': MAX_LOCAL + 1,
                },
            )
        ):
            if i >= MAX_LOCAL:
                raise ValueError('too many local roots')
            if not all(
                isinstance(v, str) for v in (sid, actor, request)
            ) or not LOCAL_ID.fullmatch(sid):
                continue
            if (
                not isinstance(stamp, (float, int))
                or not math.isfinite(stamp)
                or stamp < 0
            ):
                continue
            identity = json.dumps(
                [str(profile), actor, request], separators=(',', ':')
            ).encode()
            if sid == 'local-' + hashlib.sha256(identity).hexdigest():
                recent[sid] = stamp
                if pinned == 1:
                    pins.append(sid)
        notes = _cron_notes(db)
        replies = _reply_activity(db, generated_at - 86400)
        media = _media_candidates(db, profile)
    snapshot = {
        'version': 2,
        'profile_id': str(profile),
        'chat_id': CHAT,
        'topics': topics,
        'local': sorted(recent),
        'pins': sorted(pins),
        'recent': recent,
        'cron': notes,
        'replies': replies,
        'media_candidates': media,
        'generated_at': generated_at,
    }
    return snapshot, len(names), len(names.keys() - routes.keys())


def project(profile: Path):
    """Return the fixed-schema snapshot for the private publisher, or fail closed."""
    return _project(profile)[0]


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse normally quotes an invalid argument, possibly private.
        self.exit(2)


def main():
    parser = _Parser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        '--dry-run',
        action='store_true',
        help='only counts and approved benign sample names (default)',
    )
    mode.add_argument(
        '--project',
        action='store_true',
        help='private publisher only: emit projected JSON',
    )
    parser.add_argument('profile', type=Path, nargs='?', default=Path('/opt/data'))
    args = parser.parse_args()
    try:
        result, directory_count, missing = _project(args.profile)
    except (OSError, ValueError, KeyError, TypeError, RecursionError, sqlite3.Error):
        print('Matrix metadata unavailable; no projection emitted.', file=sys.stderr)
        return 1
    if not args.project:
        topics = result['topics']
        result = {
            'directory_threads': directory_count,
            'without_route': missing,
            'mapped': len(topics),
            'excluded_or_ambiguous': directory_count - missing - len(topics),
            'local_roots': len(result['local']),
            'samples': [
                r['name']
                for r in topics
                if r['thread'] in (1, 8)
                and r['name'] == f"The Matrix / topic {r['thread']}"
            ],
        }
    print(json.dumps(result, ensure_ascii=False, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
