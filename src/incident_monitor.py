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
from contextlib import closing
from uuid import uuid4
from weakref import WeakValueDictionary

from aiohttp import web

from turn_timing import write_timings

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
BUILD_COOLDOWN = 3600
OWNER_LIMIT = 240
TOTAL_LIMIT = 2000
BATCH = 8


def trace_id(value):
    if isinstance(value, str) and TRACE.fullmatch(value):
        return value


class SocketGrant:
    def __init__(self, owner):
        self.owner = owner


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
        self.grants = WeakValueDictionary()
        self.counts = {}
        self.revoked = OrderedDict()
        self.refused = OrderedDict()
        self.rate = OrderedDict()
        self.queue = deque()
        self.timings = deque(maxlen=256)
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

    def remember(self, request, account, version=None):
        key = self.session_key(request)
        if not key or self.cached(self.revoked, key):
            return
        owner = self.owner(account)
        if (grant := self.grants.get(key)) and grant.owner != owner:
            grant.owner = None
        self.cache(self.sessions, key, owner, 300)
        if version is not None and version != self.version:
            self.enqueue(owner, 'browser', 'outdated', 'app', None, version, step=self.version)
        return key, owner

    def forget(self, request, revoke=False):
        key = self.session_key(request)
        self.sessions.pop(key, None)
        if grant := self.grants.pop(key, None):
            grant.owner = None
        if key and revoke:
            self.cache(self.revoked, key, True, 300)

    def ticket(self, request, ticket):
        if (
            isinstance(ticket, str) and TICKET.fullmatch(ticket)
            and (key := self.session_key(request))
        ):
            # Only recent verification can mint a grant. Tickets and active
            # sockets keep it alive; sign-out invalidates every holder at once.
            grant = None
            if owner := self.cached(self.sessions, key):
                grant = self.grants.get(key)
                if not grant or grant.owner != owner:
                    grant = self.grants[key] = SocketGrant(owner)
            self.cache(
                self.tickets, self.mac('ticket', ticket),
                (key, trace_id(request.get(TRACE_HEADER)) or str(uuid4()),
                 self.build_version(request.headers.get(BUILD_HEADER)), grant), 35,
            )

    def socket_context(self, request, ticket):
        key = self.session_key(request)
        grant = self.cached(self.tickets, self.mac('ticket', ticket), consume=True)
        if grant and grant[0] == key:
            return grant[3], grant[1], grant[2]

    def refuse_socket(self, context):
        grant, trace, _ = context
        if grant and grant.owner:
            self.cache(self.refused, (grant.owner, trace), True, 300)

    def server(self, key, source, kind, operation, trace, version, step=None, status=None):
        if owner := self.cached(self.sessions, key):
            self.enqueue(owner, source, kind, operation, trace, version, (), step, status)
        elif source == 'hermes' and kind == 'stock-timeout' and operation in HTTP:
            self.count('', operation, 'stock-timeout', 1)

    def count(self, owner, operation, outcome, amount):
        key = (owner, operation, outcome)
        if key in self.counts or len(self.counts) < (256 if owner else 280):
            self.counts[key] = self.counts.get(key, 0) + amount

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
        elif kind == 'socket-disconnected' and isinstance(frames, dict):
            if not trace_id(trace) or frames.keys() != {'state', 'code', 'affected'}:
                raise ValueError
            code, affected = frames['code'], frames['affected']
            if (frames['state'] not in ('hidden', 'recent-wake', 'active')
                    or type(code) is not int or not (1000 <= code <= 1015 or code == 0)
                    or not isinstance(affected, dict)
                    or any(k not in self.rpc or type(n) is not int or not 1 <= n <= 255
                           for k, n in affected.items())):
                raise ValueError
        elif not trace_id(trace) or frames != []:
            raise ValueError
        return kind, operation, trace, frames

    async def handle(self, request, authenticate):
        if self.requests.locked():
            raise web.HTTPTooManyRequests()
        async with self.requests:
            return await self.handle_request(request, authenticate)

    async def handle_request(self, request, authenticate):
        if request.content_type != 'application/json' or 'Content-Encoding' in request.headers:
            raise web.HTTPUnsupportedMediaType()
        try:
            async with asyncio.timeout(5):
                body = json.loads(await request.clone(client_max_size=4096).read())
            if not isinstance(body, dict):
                raise ValueError
            action = body['action']
            if action in ('snapshot', 'view', 'alerts', 'delivery'):
                raise web.HTTPGone(headers={'Cache-Control': 'no-store'})
            version = self.build_version(body.get('build'))
            if body.get('build') is not None and not version:
                raise ValueError
            events = []
            counts = {}
            if action == 'report' and body.keys() - {'counts'} == {'action', 'build', 'lease', 'events'}:
                counts = body.get('counts', {})
                if not isinstance(counts, dict) or any(
                    name not in {'connect', 'rpc', 'identity', 'socket'}
                    or not isinstance(results, dict)
                    or (name == 'socket' and results.keys() != {'disconnected'})
                    or not results or any(
                        outcome not in {'ok', 'failed', 'timeout', 'network', 'disconnected', 'cancelled'}
                        or type(n) is not int or not 1 <= n <= 65535
                        for outcome, n in results.items())
                    for name, results in counts.items()
                ):
                    raise ValueError
                if not isinstance(body['events'], list) or not 1 <= len(body['events']) + bool(counts) <= BATCH:
                    raise ValueError
                events = [self.validate_event(event) for event in body['events']]
            elif action != 'check' or body.keys() != {'action', 'build'}:
                raise ValueError
        except (ValueError, TypeError, KeyError, RecursionError):
            raise web.HTTPBadRequest() from None
        except TimeoutError:
            raise web.HTTPRequestTimeout() from None
        account = await authenticate()
        session = self.remember(request, account, version if action == 'check' else None)
        if not session:
            raise web.HTTPForbidden()
        key, owner = session
        lease = self.mac('lease', owner + ':' + key)
        if action == 'check':
            # Older open tabs compare this version and retain their last attention
            # state. Clear it without revealing either incidents or a newer build.
            return web.json_response({'lease': lease, 'version': version, 'attention': [None, None]},
                                     headers={'Cache-Control': 'no-store'})
        candidate = body['lease']
        if not isinstance(candidate, str) or not re.fullmatch(r'[0-9a-f]{64}', candidate) or not hmac.compare_digest(lease, candidate):
            raise web.HTTPForbidden()
        if not self.allow_report(owner, len(events) + bool(counts)):
            raise web.HTTPTooManyRequests()
        for name, results in counts.items():
            for outcome, amount in results.items():
                self.count(owner, name, outcome, amount)
        for kind, operation, trace, frames in events:
            if kind == 'socket-disconnected' and self.cached(self.refused, (owner, trace)):
                continue
            self.enqueue(owner, 'browser', kind, operation, trace, version, frames)
        return web.json_response({}, headers={'Cache-Control': 'no-store'})

    def db(self):
        os.close(os.open(self.path, os.O_CREAT | os.O_WRONLY, 0o600))
        db = sqlite3.connect(self.path, timeout=.2)
        db.execute('PRAGMA secure_delete=ON')
        return db

    @staticmethod
    def schema(db):
        # Keep the nullable legacy notice column for reads of existing data and rollback.
        db.execute('''CREATE TABLE IF NOT EXISTS incidents (
            id INTEGER PRIMARY KEY, owner TEXT NOT NULL, stamp REAL NOT NULL,
            source TEXT NOT NULL, kind TEXT NOT NULL, operation TEXT NOT NULL,
            trace TEXT, version TEXT, frames TEXT NOT NULL, step TEXT, status INTEGER,
            group_id TEXT NOT NULL, notice TEXT
        )''')
        db.execute('CREATE INDEX IF NOT EXISTS incidents_owner ON incidents(owner, id)')
        db.execute('''CREATE TABLE IF NOT EXISTS attempts (
            hour INTEGER, owner TEXT, operation TEXT, outcome TEXT, total INTEGER,
            PRIMARY KEY(hour, owner, operation, outcome)
        )''')

    def write(self, batch, now, counts=None):
        with closing(self.db()) as db, db:
            self.schema(db)
            db.execute('DELETE FROM attempts WHERE hour<?', (now - DAYS,))
            if counts:
                hour = int(now // 3600) * 3600
                db.executemany('''INSERT INTO attempts VALUES(?,?,?,?,?)
                    ON CONFLICT DO UPDATE SET total=total+excluded.total''',
                    ((hour, *key, n) for key, n in counts.items()))
                db.execute('''DELETE FROM attempts WHERE rowid IN
                    (SELECT rowid FROM attempts ORDER BY hour DESC, rowid DESC LIMIT -1 OFFSET ?)''',
                    (TOTAL_LIMIT,))
            db.execute('DELETE FROM incidents WHERE stamp<?', (now - DAYS,))
            for row in batch:
                owner, stamp, source, kind, operation, trace, version, frames, step, status = row
                location = json.loads(frames)[:1] if kind in ('js-exception', 'unhandled-rejection') else []
                group = json.dumps([source, kind, operation, step, location, version if kind == 'outdated' else None])
                if trace and db.execute('''SELECT 1 FROM incidents
                    WHERE owner=? AND trace=? AND group_id=?''', (owner, trace, group)).fetchone():
                    continue
                if kind == 'outdated' and db.execute('''SELECT 1 FROM incidents
                    WHERE owner=? AND group_id=? AND stamp>?''',
                    (owner, group, stamp - BUILD_COOLDOWN)).fetchone():
                    continue
                db.execute('''INSERT INTO incidents(owner,stamp,source,kind,operation,trace,version,frames,step,status,group_id)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)''', (*row, group))
            for browser in (True, False):
                for owner in {row[0] for row in batch if (row[2] == 'browser') == browser}:
                    db.execute('''DELETE FROM incidents WHERE id IN
                        (SELECT id FROM incidents WHERE owner=? AND (source='browser')=?
                         ORDER BY id DESC LIMIT -1 OFFSET ?)''',
                        (owner, browser, OWNER_LIMIT // 2))
                db.execute('''DELETE FROM incidents WHERE id IN
                    (SELECT id FROM incidents WHERE (source='browser')=?
                     ORDER BY id DESC LIMIT -1 OFFSET ?)''', (browser, TOTAL_LIMIT // 2))

    async def run(self):
        next_cleanup = 0
        while True:
            now = time.time()
            cleanup = now >= next_cleanup
            if self.queue or self.counts or self.timings or cleanup:
                batch, timings = list(self.queue), list(self.timings)
                self.timings.clear()
                self.queue.clear()
                counts, self.counts = self.counts, {}
                if cleanup:
                    next_cleanup = now + 60
                try:
                    if batch or counts or cleanup:
                        await asyncio.to_thread(self.write, batch, now, counts)
                    if timings or cleanup:
                        await asyncio.to_thread(write_timings, self.db, timings, now - DAYS)
                except (OSError, sqlite3.Error):
                    if now >= getattr(self, 'warn_after', 0):
                        self.warn_after = now + 60
                        logging.getLogger(__name__).warning('Wings diagnostics storage unavailable')
            await asyncio.sleep(1)
