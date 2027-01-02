import asyncio
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer, make_mocked_request

from incident_monitor import BUILD_COOLDOWN, DAYS, OWNER_LIMIT, TOTAL_LIMIT, IncidentMonitor
from proxy import ChannelSocket, application


def ledger(path, owner=None):
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
        return db.execute('''SELECT stamp,source,kind,operation,trace,version,frames,step,status,notice
            FROM incidents WHERE (? IS NULL OR owner=?) ORDER BY id DESC''', (owner, owner)).fetchall()


async def wait_for_ledger(path, count):
    async with asyncio.timeout(5):
        while True:
            try:
                rows = ledger(path)
                if len(rows) >= count:
                    return rows
            except sqlite3.OperationalError:  # The background writer may not have created the table yet.
                pass
            await asyncio.sleep(.05)

class IncidentStorageTest(unittest.TestCase):
    def test_socket_grant_outlives_http_but_not_account_change_or_logout(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'index.html').touch()
            monitor = IncidentMonitor(root / 'ledger', root, set(), set(), b'k' * 32, '/profile')
            req = make_mocked_request('GET', '/', headers={'Cookie': 'test=cookie'})

            def connect(account):
                key, owner = monitor.remember(req, account)
                monitor.ticket(req, 'ticket')
                context = monitor.socket_context(req, 'ticket')
                return key, owner, ChannelSocket(None, None, SimpleNamespace(profile='/profile'), monitor, context)

            with patch('incident_monitor.time.monotonic', return_value=1):
                key, owner, peer = connect('one')
            with patch('incident_monitor.time.monotonic', return_value=302):
                peer.profile = '/profile'
                peer.incident('hermes', 'stock-disconnected')
                monitor.server(key, 'hermes', 'stock-timeout', 'identity', str(uuid4()), None)
                self.assertEqual(monitor.counts, {('', 'identity', 'stock-timeout'): 1})
                peer.profile = '/wrong'
                self.assertIsNone(peer.incident_owner())
                peer.profile = '/profile'
                _, second, another = connect('two')
                self.assertIsNone(peer.incident_owner())
                self.assertEqual(another.incident_owner(), second)
                monitor.forget(req, revoke=True)
            self.assertIsNone(another.incident_owner())
            self.assertEqual([row[0] for row in monitor.queue], [owner])

    def test_correlation_dedup_retention_and_signed_version(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'index.html').write_text('<title>Wings</title>')
            (root / 'ui.js').write_text('function before() {}')
            args = root / 'ledger', root, {'index.html', 'ui.js'}, {'topic.list'}, b'k' * 32
            monitor = IncidentMonitor(*args, '/profile')
            owner = monitor.owner('["fixture-provider",null,"private-account"]')
            trace = str(uuid4())
            now = time.time()
            received = lambda stamp, source, kind, trace: (
                owner, stamp, source, kind, 'topic.list', trace, monitor.version,
                '[]', 'session.active_list' if source == 'hermes' else None, None,
            )
            pair = [received(now, 'hermes', 'stock-timeout', trace),
                    received(now, 'browser', 'rpc-disconnected', trace)]
            monitor.write(pair + pair + [received(now, 'hermes', 'stock-rpc-error', trace)], now)
            events = ledger(monitor.path, owner)
            self.assertEqual([row[2] for row in events], ['stock-rpc-error', 'rpc-disconnected', 'stock-timeout'])
            self.assertEqual({row[4] for row in events}, {trace})
            self.assertTrue(all(row[9] is None for row in events))
            monitor.write([received(now, 'hermes', 'stock-timeout', str(uuid4()))], now)
            self.assertEqual(ledger(monitor.path, monitor.owner('other')), [])
            self.assertNotEqual(IncidentMonitor(*args, '/other-profile').owner('other'), monitor.owner('other'))
            flood = [received(now, 'browser', 'rpc-failed', str(uuid4())) for _ in range(OWNER_LIMIT * 2)]
            monitor.write(flood, now)
            self.assertEqual(sum(row[1] == 'browser' for row in ledger(monitor.path, owner)), OWNER_LIMIT // 2)
            self.assertEqual(sum(row[1] == 'hermes' for row in ledger(monitor.path, owner)), 3)
            monitor.write([(f'other-{i}', *flood[0][1:]) for i in range(TOTAL_LIMIT // 2)], now)
            events = ledger(monitor.path)
            self.assertEqual(sum(row[1] == 'browser' for row in events), TOTAL_LIMIT // 2)
            self.assertEqual(sum(row[1] == 'hermes' for row in events), 3)
            monitor.write([], now + DAYS + 1)
            self.assertEqual(ledger(monitor.path), [])
            self.assertEqual(monitor.path.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(b'private-account', monitor.path.read_bytes())
            (root / 'test-only.py').write_text('different test bytes')
            self.assertEqual(IncidentMonitor(*args, '/profile').build, monitor.build)
            (root / 'ui.js').write_text('function after() {}')
            newer = IncidentMonitor(*args, '/profile')
            self.assertNotEqual(newer.version, monitor.version)
            self.assertEqual(newer.build_version(monitor.build), monitor.version)
            self.assertIsNone(newer.build_version(f'{monitor.version}.{"0" * 32}'))

    def test_build_mismatch_is_throttled_without_touching_legacy_notices(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'index.html').write_text('<title>Wings</title>')
            monitor = IncidentMonitor(root / 'ledger', root, {'index.html'}, {}, b'k' * 32, '/p')
            owner = monitor.owner('test')
            now = time.time()
            with closing(monitor.db()) as db, db:
                monitor.schema(db)
                db.execute('CREATE TABLE incident_notices (owner TEXT, seen INTEGER)')
                db.execute('INSERT INTO incident_notices VALUES (?,0)', (owner,))

            def mismatch(stamp, served='b' * 16):
                return owner, stamp, 'browser', 'outdated', 'app', None, 'a' * 16, '[]', served, None

            monitor.write([mismatch(now), mismatch(now + 1), mismatch(now + 2, 'c' * 16)], now)
            self.assertEqual([(row[0], row[7]) for row in ledger(monitor.path)], [
                (now + 2, 'c' * 16), (now, 'b' * 16),
            ])
            monitor.write([mismatch(now + BUILD_COOLDOWN)], now + BUILD_COOLDOWN)
            self.assertEqual(len(ledger(monitor.path)), 3)
            with closing(monitor.db()) as db:
                self.assertEqual(db.execute('SELECT seen FROM incident_notices').fetchall(), [(0,)])


class IncidentRouteTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.origin = 'http://wings.test'
        self.stock_headers = []
        self.missing_user = False
        stock = web.Application()

        async def auth(request):
            who = request.cookies.get('fixture-auth')
            if who not in ('account-one', 'account-two'):
                raise web.HTTPUnauthorized()
            if self.missing_user:
                return web.json_response({})
            return web.json_response({'provider': 'test', 'org_id': 'private-org', 'user_id': who})

        async def jobs(request):
            self.stock_headers.append(request.headers.get('X-Wings-Trace'))
            raise web.HTTPInternalServerError(text='private-response-canary')

        stock.router.add_get('/api/auth/me', auth)
        stock.router.add_get('/api/cron/jobs', jobs)
        server = TestServer(stock)
        await server.start_server()
        self.addAsyncCleanup(server.close)
        self.app = TestClient(TestServer(application(
            server.port, self.folder / 'profile', self.origin, self.folder / 'topics.sqlite'
        )))
        await self.app.start_server()
        self.addAsyncCleanup(self.app.close)
        resp = await self.app.get('/', headers={'Host': 'wings.test'})
        self.build = resp.headers['Server-Timing'].split('"')[1]

    def headers(self, owner='account-one', **extra):
        return {'Host': 'wings.test', 'Origin': self.origin, 'Cookie': f'fixture-auth={owner}', **extra}

    async def request(self, action, owner='account-one', **fields):
        return await self.app.post('/api/diagnostics', headers=self.headers(owner),
                                   json={'action': action, 'build': self.build, **fields})

    async def test_rejected_identity_clears_verified_http_attribution(self):
        for path in ('/api/auth/me', '/api/diagnostics'):
            self.missing_user = False
            self.assertEqual((await self.request('check')).status, 200)
            self.missing_user = True
            if path == '/api/auth/me':
                self.assertEqual(await (await self.app.get(path, headers=self.headers())).json(), {})
            else:
                self.assertEqual((await self.request('check')).status, 401)
            await self.app.get('/api/scheduled-jobs', headers=self.headers())
        self.missing_user = False
        lease = (await (await self.request('check')).json())['lease']
        await self.request('report', lease=lease, events=[{'kind': 'js-exception', 'operation': 'script'}])
        rows = await wait_for_ledger(self.folder / 'topics.sqlite.diagnostics', 1)
        self.assertEqual([row[2] for row in rows], ['js-exception'])

    async def test_grouped_drop_and_counts_require_lease_and_fixed_schema(self):
        lease = (await (await self.request('check')).json())['lease']
        counts = {'rpc': {'ok': 5, 'disconnected': 2}}
        frames = {'code': 1006, 'state': 'hidden', 'affected': {'topic.list': 2}}
        drop = {'kind': 'socket-disconnected', 'operation': 'socket', 'trace': str(uuid4()), 'frames': frames}
        for bad in ({'code': 4999}, {'state': 'private'}, {'affected': {'secret': 1}}):
            event = {**drop, 'frames': {**frames, **bad}}
            self.assertEqual((await self.request('report', lease=lease, events=[event])).status, 400)
        for bad in ({'rpc': {'ok': True}}, {'identity': {'private': 1}}, {'rpc': {'ok': 65536}}):
            self.assertEqual((await self.request('report', lease=lease, counts=bad, events=[])).status, 400)
        self.assertEqual((await self.request('report', 'account-two', lease=lease, counts=counts, events=[])).status, 403)
        self.assertEqual((await self.request('report', lease=lease, counts=counts, events=[drop])).status, 200)
        path = self.folder / 'topics.sqlite.diagnostics'
        self.assertEqual(len(await wait_for_ledger(path, 1)), 1)
        with closing(sqlite3.connect(path)) as db:
            self.assertEqual(dict(db.execute('SELECT outcome,total FROM attempts')), counts['rpc'])

    async def test_account_fence_strict_schema_rate_and_real_http_boundary(self):
        self.assertEqual((await self.request('check', 'signed-out')).status, 401)
        bad_origin = await self.app.post('/api/diagnostics',
            headers=self.headers(Origin='https://different.invalid'),
            json={'action': 'check', 'build': self.build})
        self.assertEqual(bad_origin.status, 403)
        self.assertEqual((await self.request('check', build='unverified')).status, 400)
        first = await (await self.request('check')).json()
        second = await (await self.request('check', 'account-two')).json()
        self.assertNotEqual(first['lease'], second['lease'])
        bare = {'Host': 'wings.test', 'Origin': self.origin, 'Cookie': 'fixture-auth=account-one; tab=test'}
        third = await (await self.app.post('/api/diagnostics', headers=bare,
            json={'action': 'check', 'build': self.build})).json()
        self.assertNotEqual(first['lease'], third['lease'])
        trace = str(uuid4())
        resp = await self.app.get('/api/scheduled-jobs', headers=self.headers(**{
            'X-Wings-Trace': trace, 'X-Wings-Build': self.build,
        }))
        self.assertEqual(resp.status, 502)
        self.assertEqual(resp.headers['X-Wings-Trace'], trace)
        self.assertEqual(self.stock_headers, [trace])
        browser = {'kind': 'http-failed', 'operation': 'scheduled-jobs', 'trace': trace}
        self.assertEqual((await self.request('report', 'account-two', lease=first['lease'], events=[browser])).status, 403)
        for event in (
            {**browser, 'kind': 'stock-http-error'}, {**browser, 'message': 'private-message-canary'},
            {**browser, 'operation': '/api/private?topic=canary'},
            {**browser, 'trace': ['invalid']},
            {'kind': 'js-exception', 'operation': 'script', 'frames': [['ui.js', True, 2]]},
        ):
            self.assertEqual((await self.request('report', lease=first['lease'], events=[event])).status, 400)
        for _ in range(3):
            self.assertEqual((await self.request('report', lease=first['lease'], events=[browser] * 8)).status, 200)
        self.assertEqual((await self.request('report', lease=first['lease'], events=[browser])).status, 429)
        path = self.folder / 'topics.sqlite.diagnostics'
        events = await wait_for_ledger(path, 2)
        self.assertEqual({(row[1], row[2], row[4]) for row in events}, {
            ('hermes', 'stock-http-error', trace), ('browser', 'http-failed', trace),
        })
        self.assertEqual(await (await self.request('check')).json(),
                         {'lease': first['lease'], 'version': self.build.split('.')[0],
                          'attention': [None, None]})
        self.assertEqual((await self.request('report', lease=first['lease'], build=None,
                                             events=[browser])).status, 429)
        raw = (self.folder / 'topics.sqlite.diagnostics').read_bytes()
        for private in ('private-response-canary', 'private-message-canary', 'account-one', 'private-org',
                        first['lease'], self.build, self.origin, '/api/cron/jobs'):
            self.assertNotIn(private.encode(), raw)
        with closing(sqlite3.connect(self.folder / 'topics.sqlite')) as db:
            self.assertFalse(db.execute("SELECT name FROM sqlite_master WHERE name='incidents'").fetchone())

    async def test_retired_actions_never_disclose_and_storage_failure_is_local(self):
        for route in ('/diagnostics', '/diagnostics/', '/api/diagnostics'):
            self.assertEqual((await self.app.get(route, headers=self.headers())).status, 404)
        for action in ('snapshot', 'view', 'alerts', 'delivery'):
            response = await self.request(action, subscription={'endpoint': 'untrusted'})
            self.assertEqual(response.status, 410)
            self.assertEqual(response.headers['Cache-Control'], 'no-store')
            self.assertEqual(await response.text(), '410: Gone')
        # Break only the disposable ledger and exercise the capture path.
        path = self.folder / 'topics.sqlite.diagnostics'
        async with asyncio.timeout(5):
            while not path.is_file():
                await asyncio.sleep(.05)
        path.unlink()
        path.mkdir()
        check = await (await self.request('check')).json()
        report = await self.request('report', lease=check['lease'], events=[
            {'kind': 'js-exception', 'operation': 'script'},
        ])
        self.assertEqual(report.status, 200)
        self.assertEqual((await self.app.get('/api/auth/me', headers=self.headers())).status, 200)

    async def test_unknown_build_collects_without_faking_version_or_outdated_incident(self):
        self.assertEqual((await self.request('check', 'signed-out', build=None)).status, 401)
        check = await (await self.request('check', build=None)).json()
        report = await self.request('report', lease=check['lease'], build=None, events=[
            {'kind': 'js-exception', 'operation': 'script', 'frames': [['ui.js', 42, 9]]},
        ])
        self.assertEqual(report.status, 200)
        self.assertEqual((await self.request('report', lease=check['lease'], build='',
                                             events=[{'kind': 'js-exception', 'operation': 'script'}])).status, 400)
        events = await wait_for_ledger(self.folder / 'topics.sqlite.diagnostics', 1)
        self.assertEqual([(row[2], row[5]) for row in events], [('js-exception', None)])
