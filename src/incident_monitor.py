"""Bounded, owner-scoped Wings diagnostics. Never store raw exception or request data."""

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import sqlite3
import time
from collections import OrderedDict, deque
from contextlib import closing, suppress
from uuid import uuid4

from aiohttp import ClientError, web

ROUTE = '/api/diagnostics'
TRACE_HEADER = 'X-Wings-Trace'
BUILD_HEADER = 'X-Wings-Build'
TRACE = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}')
BUILD = re.compile(r'([0-9a-f]{16})\.([0-9a-f]{32})')
TICKET = re.compile(r'[A-Za-z0-9_-]{1,128}')
HTTP = frozenset({
    'identity', 'ticket', 'scheduled-jobs', 'image-upload', 'file-upload',
    'media', 'voice-status', 'voice-session', 'voice-speak', 'voice-transcribe',
    'notifications',
})
CLIENT = {
    'js-exception': {'script'}, 'unhandled-rejection': {'script'},
    'http-failed': HTTP, 'http-network': HTTP, 'http-timeout': HTTP,
    'socket-disconnected': {'socket'}, 'socket-timeout': {'socket'},
    'rpc-disconnected': set(), 'rpc-timeout': set(), 'rpc-failed': set(),
}
DAYS = 7 * 86400
COOLDOWN = 3600
OWNER_LIMIT = 240
TOTAL_LIMIT = 2000
BATCH = 8


def trace_id(value):
    if isinstance(value, str) and TRACE.fullmatch(value):
        return value


class IncidentMonitor:
    def __init__(self, path, root, assets, rpc, key, profile):
        self.path = path
        self.rpc = rpc
        self.sources = frozenset(a for a in assets if a.endswith(('.js', '.mjs')))
        self.key = key
        self.profile = profile
        self.document = (root / 'index.html').read_bytes()
        digest = hashlib.sha256()
        for name in sorted(assets):
            file = root / name
            if file.is_file():
                digest.update(name.encode() + b'\0')
                digest.update(hashlib.sha256(self.document if name == 'index.html' else file.read_bytes()).digest())
        self.version = digest.hexdigest()[:16]
        self.build = self.version + '.' + self.mac('build', self.version)[:32]
        self.sessions = OrderedDict()
        self.tickets = OrderedDict()
        self.revoked = OrderedDict()
        self.refused = OrderedDict()
        self.rate = OrderedDict()
        self.queue = deque()
        self.push = asyncio.Queue(maxsize=16)
        self.requests = asyncio.Semaphore(8)

    def mac(self, domain, value):
        return hmac.digest(self.key, f'wings-monitor:{domain}:{value}'.encode(), 'sha256').hex()

    def build_version(self, value):
        match = BUILD.fullmatch(value) if isinstance(value, str) else None
        if match and hmac.compare_digest(match[2], self.mac('build', match[1])[:32]):
            return match[1]

    def owner(self, account):
        return self.mac('owner', self.profile + '\0' + account)

    def session_key(self, request):
        values = request.headers.getall('Cookie', [])
        if values and sum(map(len, values)) <= 8192:
            return self.mac('session', '\0'.join(values))

    @staticmethod
    def cache(index, key, value, lifetime):
        index[key] = (time.monotonic() + lifetime, value)
        index.move_to_end(key)
        if len(index) > 128:
            index.popitem(last=False)

    @staticmethod
    def cached(index, key, consume=False):
        found = (index.pop if consume else index.get)(key, None)
        if found and found[0] > time.monotonic():
            return found[1]

    def remember(self, request, account):
        if key := self.session_key(request):
            if not self.cached(self.revoked, key):
                self.cache(self.sessions, key, self.owner(account), 300)

    def forget(self, request, revoke=False):
        key = self.session_key(request)
        self.sessions.pop(key, None)
        if key and revoke:
            self.cache(self.revoked, key, True, 300)

    def ticket(self, request, ticket):
        if (
            isinstance(ticket, str) and TICKET.fullmatch(ticket)
            and (key := self.session_key(request))
        ):
            self.cache(
                self.tickets, self.mac('ticket', ticket),
                (key, trace_id(request.get(TRACE_HEADER)) or str(uuid4()),
                 self.build_version(request.headers.get(BUILD_HEADER))), 35,
            )

    def socket_context(self, request, ticket):
        key = self.session_key(request)
        grant = self.cached(self.tickets, self.mac('ticket', ticket), consume=True)
        if grant and grant[0] == key:
            return key, grant[1], grant[2]

    def refuse_socket(self, context):
        key, trace, _ = context
        if owner := self.cached(self.sessions, key):
            self.cache(self.refused, (owner, trace), True, 300)

    def server(self, key, source, kind, operation, trace, version, step=None, status=None):
        if owner := self.cached(self.sessions, key):
            self.enqueue(owner, source, kind, operation, trace, version, (), step, status)

    def enqueue(self, owner, source, kind, operation, trace, version, frames=(), step=None, status=None):
        # Keep a client flood from occupying the reserved server queue slots.
        if len(self.queue) < (128 if source == 'browser' else 256):
            self.queue.append((owner, time.time(), source, kind, operation, trace,
                               version, json.dumps(frames, separators=(',', ':')), step, status))

    def allow_report(self, owner, count):
        now = time.monotonic()
        start, used = self.rate.get(owner, (now, 0))
        if now - start >= 60:
            start, used = now, 0
        if used + count > 24:
            return False
        self.rate[owner] = (start, used + count)
        self.rate.move_to_end(owner)
        if len(self.rate) > 128:
            self.rate.popitem(last=False)
        return True

    def validate_event(self, event):
        if not isinstance(event, dict) or set(event) - {'kind', 'operation', 'trace', 'frames'}:
            raise ValueError
        kind, operation = event['kind'], event['operation']
        if not isinstance(kind, str) or not isinstance(operation, str) or kind not in CLIENT:
            raise ValueError
        if operation not in (self.rpc if kind.startswith('rpc-') else CLIENT[kind]):
            raise ValueError
        trace, frames = event.get('trace'), event.get('frames', [])
        if kind in ('js-exception', 'unhandled-rejection'):
            if trace is not None or not isinstance(frames, list) or len(frames) > 4 or any(
                not isinstance(f, list) or len(f) != 3 or not isinstance(f[0], str)
                or f[0] not in self.sources
                or any(type(v) is not int or not 0 < v <= 100000 for v in f[1:])
                for f in frames
            ):
                raise ValueError
        elif not trace_id(trace) or frames != []:
            raise ValueError
        return kind, operation, trace, frames

    async def handle(self, request, authenticate, alert):
        if self.requests.locked():
            raise web.HTTPTooManyRequests()
        async with self.requests:
            return await self.handle_request(request, authenticate, alert)

    async def handle_request(self, request, authenticate, alert):
        if request.content_type != 'application/json' or 'Content-Encoding' in request.headers:
            raise web.HTTPUnsupportedMediaType()
        try:
            async with asyncio.timeout(5):
                body = json.loads(await request.clone(client_max_size=4096).read())
            if not isinstance(body, dict):
                raise ValueError
            action = body['action']
            if action == 'delivery' and body.keys() == {'action', 'subscription'}:
                return await self.deliver(request, body['subscription'], authenticate, alert)
            version = self.build_version(body.get('build'))
            if body.get('build') is not None and not version:
                raise ValueError
            events = []
            if action == 'report' and body.keys() == {'action', 'build', 'lease', 'events'}:
                if not isinstance(body['events'], list) or not 1 <= len(body['events']) <= BATCH:
                    raise ValueError
                events = [self.validate_event(event) for event in body['events']]
            elif action in ('check', 'snapshot', 'view') and body.keys() == {'action', 'build'}:
                pass
            elif action == 'alerts' and body.keys() == {'action', 'build', 'subscription', 'enabled'}:
                if type(body['enabled']) not in (bool, type(None)) or not isinstance(body['subscription'], dict):
                    raise ValueError
            else:
                raise ValueError
        except (ValueError, TypeError, KeyError, RecursionError):
            raise web.HTTPBadRequest() from None
        except TimeoutError:
            raise web.HTTPRequestTimeout() from None
        account = await authenticate()
        self.remember(request, account)
        owner = self.owner(account)
        lease = self.mac('lease', owner + ':' + (self.session_key(request) or ''))
        result = {}
        if action == 'report':
            candidate = body['lease']
            if not isinstance(candidate, str) or not re.fullmatch(r'[0-9a-f]{64}', candidate) or not hmac.compare_digest(lease, candidate):
                raise web.HTTPForbidden()
            if not self.allow_report(owner, len(events)):
                raise web.HTTPTooManyRequests()
            for kind, operation, trace, frames in events:
                if kind == 'socket-disconnected' and self.cached(self.refused, (owner, trace)):
                    continue
                self.enqueue(owner, 'browser', kind, operation, trace, version, frames)
        elif action == 'alerts':
            if not alert:
                raise web.HTTPNotFound()
            try:
                result['enabled'] = self.preference(alert, owner, body['subscription'], body['enabled'])
            except (ValueError, KeyError, TypeError, AttributeError, sqlite3.Error):
                raise web.HTTPBadRequest() from None
        else:
            result = {'version': self.version, 'lease': lease}
            if version is not None and version != self.version:
                self.enqueue(owner, 'browser', 'outdated', 'app', None, version, step=self.version)
            try:
                rows, count, attention = await asyncio.to_thread(
                    self.snapshot, owner, action != 'check', action == 'view'
                )
                result.update(alertCount=count, attention=attention)
                if rows is not None:
                    result['events'] = rows
                    if alert:
                        result['pushKey'] = alert.public
            except (OSError, sqlite3.Error):
                if action != 'check':
                    raise web.HTTPServiceUnavailable() from None
        return web.json_response(result, headers={'Cache-Control': 'no-store'})

    @staticmethod
    def preference(alert, owner, sub, enabled):
        if not isinstance(sub, dict) or sub.keys() != {'endpoint', 'keys'} or (
            not isinstance(sub['keys'], dict) or sub['keys'].keys() != {'auth', 'p256dh'}
        ):
            raise ValueError
        return alert.incident_preference(owner, sub, enabled)

    async def deliver(self, request, sub, authenticate, alert):
        if not alert:
            raise web.HTTPNotFound()
        try:
            owner = self.owner(await authenticate())
        except (ClientError, TimeoutError, web.HTTPBadGateway):
            # During a stock outage use only this cookie's recent verified owner.
            owner = self.cached(self.sessions, self.session_key(request))
        if not owner or not self.preference(alert, owner, sub, None):
            raise web.HTTPForbidden()
        return web.Response(status=204, headers={'Cache-Control': 'no-store'})

    def db(self):
        os.close(os.open(self.path, os.O_CREAT | os.O_WRONLY, 0o600))
        db = sqlite3.connect(self.path, timeout=.2)
        db.execute('PRAGMA secure_delete=ON')
        return db

    def snapshot(self, owner, include_events=True, acknowledge=False):
        now = time.time()
        with closing(self.db()) as db, db:
            self.schema(db)
            if acknowledge:
                db.execute('UPDATE incident_notices SET seen=1 WHERE owner=? AND seen=0', (owner,))
            count, last, seen = db.execute('''SELECT coalesce(sum(stamp>=?),0),
                max(stamp), max(CASE WHEN seen=1 THEN stamp END)
                FROM incident_notices WHERE owner=? AND stamp>=?''',
                (now - COOLDOWN, owner, now - DAYS)).fetchone()
            rows = db.execute('''SELECT stamp,source,kind,operation,trace,version,frames,step,status,notice
                FROM incidents WHERE owner=? AND stamp>=? ORDER BY id DESC''',
                (owner, now - DAYS)).fetchall() if include_events else None
            return rows, count, (last, seen)

    @staticmethod
    def schema(db):
        db.execute('''CREATE TABLE IF NOT EXISTS incidents (
            id INTEGER PRIMARY KEY, owner TEXT NOT NULL, stamp REAL NOT NULL,
            source TEXT NOT NULL, kind TEXT NOT NULL, operation TEXT NOT NULL,
            trace TEXT, version TEXT, frames TEXT NOT NULL, step TEXT, status INTEGER,
            group_id TEXT NOT NULL, notice TEXT
        )''')
        db.execute('CREATE INDEX IF NOT EXISTS incidents_owner ON incidents(owner, id)')
        db.execute('''CREATE TABLE IF NOT EXISTS incident_alerts (
            owner TEXT PRIMARY KEY, stamp REAL NOT NULL
        )''')
        db.execute('''CREATE TABLE IF NOT EXISTS incident_notices (
            owner TEXT NOT NULL, group_id TEXT NOT NULL, browser INTEGER NOT NULL,
            stamp REAL NOT NULL, seen INTEGER NOT NULL,
            PRIMARY KEY (owner, group_id)
        )''')

    def write(self, batch, now):
        alerts = []
        with closing(self.db()) as db, db:
            self.schema(db)
            db.execute('DELETE FROM incidents WHERE stamp<?', (now - DAYS,))
            db.execute('DELETE FROM incident_alerts WHERE stamp<=?', (now - COOLDOWN,))
            db.execute('DELETE FROM incident_notices WHERE stamp<?', (now - DAYS,))
            for row in batch:
                owner, stamp, source, kind, operation, trace, version, frames, step, status = row
                location = json.loads(frames)[:1] if kind in ('js-exception', 'unhandled-rejection') else []
                group = json.dumps([source, kind, operation, step, location, version if kind == 'outdated' else None])
                if trace and db.execute('''SELECT 1 FROM incidents
                    WHERE owner=? AND trace=? AND group_id=?''', (owner, trace, group)).fetchone():
                    continue
                first, last, previous_notice = db.execute('''SELECT min(stamp),max(stamp),
                    max(CASE WHEN notice IS NOT NULL THEN stamp END)
                    FROM incidents WHERE owner=? AND group_id=?''', (owner, group)).fetchone()
                past = db.execute('SELECT stamp FROM incident_notices WHERE owner=? AND group_id=?',
                                  (owner, group)).fetchone()
                baseline = past[0] if past else (previous_notice if previous_notice is not None else first)
                if kind == 'outdated' and last is not None and stamp - last < COOLDOWN:
                    continue
                notice = ('new' if baseline is None else
                          'recurring' if stamp - baseline >= COOLDOWN else None)
                if notice and kind != 'outdated':
                    db.execute('''INSERT INTO incident_notices VALUES (?,?,?,?,0)
                        ON CONFLICT(owner,group_id) DO UPDATE SET stamp=excluded.stamp, seen=0''',
                        (owner, group, source == 'browser', stamp))
                db.execute('''INSERT INTO incidents(owner,stamp,source,kind,operation,trace,version,frames,step,status,group_id,notice)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)''', (*row, group, notice))
                if notice and source != 'browser' and db.execute(
                    'INSERT OR IGNORE INTO incident_alerts VALUES (?,?)', (owner, stamp)
                ).rowcount:
                    alerts.append((owner, stamp))
            for browser in (True, False):
                for owner in {row[0] for row in batch if (row[2] == 'browser') == browser}:
                    db.execute('''DELETE FROM incidents WHERE id IN
                        (SELECT id FROM incidents WHERE owner=? AND (source='browser')=?
                         ORDER BY id DESC LIMIT -1 OFFSET ?)''',
                        (owner, browser, OWNER_LIMIT // 2))
                db.execute('''DELETE FROM incidents WHERE id IN
                    (SELECT id FROM incidents WHERE (source='browser')=?
                     ORDER BY id DESC LIMIT -1 OFFSET ?)''', (browser, TOTAL_LIMIT // 2))
                db.execute('''DELETE FROM incident_notices WHERE rowid IN
                    (SELECT rowid FROM incident_notices WHERE browser=?
                     ORDER BY stamp DESC, rowid DESC LIMIT -1 OFFSET ?)''', (browser, TOTAL_LIMIT // 2))
        return alerts

    async def run(self):
        next_cleanup = 0
        while True:
            now = time.time()
            if self.queue or now >= next_cleanup:
                batch = list(self.queue)
                self.queue.clear()
                next_cleanup = now + 60
                try:
                    for alert in await asyncio.to_thread(self.write, batch, now):
                        with suppress(asyncio.QueueFull):
                            self.push.put_nowait(alert)
                except (OSError, sqlite3.Error):
                    if now >= getattr(self, 'warn_after', 0):
                        self.warn_after = now + 60
                        logging.getLogger(__name__).warning('Wings diagnostics storage unavailable')
            await asyncio.sleep(1)
