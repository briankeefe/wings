import asyncio
import json
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from pathlib import Path
from uuid import uuid4

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from incident_monitor import COOLDOWN, DAYS, OWNER_LIMIT, IncidentMonitor
from proxy import application


class IncidentStorageTest(unittest.TestCase):
    def test_grouping_dedup_cooldown_retention_and_version(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'index.html').write_text('<title>Wings</title>')
            (root / 'ui.js').write_text('function before() {}')
            args = root / 'ledger', root, {'index.html', 'ui.js'}, {'topic.list'}, b'k' * 32
            monitor = IncidentMonitor(*args, '/profile')
            owner = monitor.owner('["fixture-provider",null,"private-account"]')
            trace = str(uuid4())
            now = time.time() - 2 * COOLDOWN
            received = lambda stamp, source, kind, trace: (
                owner, stamp, source, kind, 'topic.list', trace, monitor.version,
                '[]', 'session.active_list' if source == 'hermes' else None, None,
            )
            pair = [received(now, 'hermes', 'stock-timeout', trace),
                    received(now, 'browser', 'rpc-disconnected', trace)]
            self.assertEqual(monitor.write(pair + pair, now), [(owner, now)])
            soon = now + 15
            self.assertEqual(monitor.write([
                received(soon, 'hermes', 'stock-timeout', str(uuid4())),
                received(soon, 'hermes', 'stock-rpc-error', str(uuid4())),
            ], soon), [])
            later = now + COOLDOWN + 1
            self.assertEqual(monitor.write([
                received(later, 'hermes', 'stock-timeout', str(uuid4())),
            ], later), [(owner, later)])
            events, _ = monitor.snapshot(owner)
            self.assertEqual([row[9] for row in events], ['recurring', 'new', None, 'new', 'new'])
            self.assertEqual([row[4] for row in events if row[4] == trace], [trace, trace])
            self.assertEqual(monitor.snapshot(monitor.owner('other'))[0], [])
            self.assertNotEqual(IncidentMonitor(*args, '/other-profile').owner('other'), monitor.owner('other'))
            flood = [received(later, 'browser', 'rpc-failed', str(uuid4())) for _ in range(OWNER_LIMIT * 2)]
            self.assertEqual(monitor.write(flood, later), [])
            self.assertEqual(sum(row[1] == 'browser' for row in monitor.snapshot(owner)[0]), OWNER_LIMIT // 2)
            self.assertEqual(sum(row[1] == 'hermes' for row in monitor.snapshot(owner)[0]), 4)
            monitor.write([], later + DAYS + 1)
            self.assertEqual(monitor.snapshot(owner)[0], [])
            self.assertEqual(monitor.path.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(b'private-account', monitor.path.read_bytes())
            (root / 'test-only.py').write_text('different test bytes')
            self.assertEqual(IncidentMonitor(*args, '/profile').build, monitor.build)
            (root / 'ui.js').write_text('function after() {}')
            newer = IncidentMonitor(*args, '/profile')
            self.assertNotEqual(newer.version, monitor.version)
            self.assertEqual(newer.build_version(monitor.build), monitor.version)
            self.assertIsNone(newer.build_version(f'{monitor.version}.{"0" * 32}'))


class IncidentRouteTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.origin = 'http://wings.test'
        self.stock_headers = []
        stock = web.Application()

        async def auth(request):
            who = request.cookies.get('fixture-auth')
            if who not in ('account-one', 'account-two'):
                raise web.HTTPUnauthorized()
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

    async def test_account_fence_strict_schema_rate_and_real_http_boundary(self):
        self.assertEqual((await self.request('snapshot', 'signed-out')).status, 401)
        bad_origin = await self.app.post('/api/diagnostics',
            headers=self.headers(Origin='https://different.invalid'),
            json={'action': 'snapshot', 'build': self.build})
        self.assertEqual(bad_origin.status, 403)
        self.assertEqual((await self.request('snapshot', build='unverified')).status, 400)
        first = await (await self.request('check')).json()
        second = await (await self.request('check', 'account-two')).json()
        self.assertNotEqual(first['lease'], second['lease'])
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
        async with asyncio.timeout(5):
            while True:
                snapshot = await (await self.request('snapshot')).json()
                if len(snapshot['events']) == 2:
                    break
                await asyncio.sleep(.05)
        self.assertEqual({(row[1], row[2], row[4]) for row in snapshot['events']}, {
            ('hermes', 'stock-http-error', trace), ('browser', 'http-failed', trace),
        })
        self.assertEqual((await (await self.request('snapshot', 'account-two')).json())['events'], [])
        raw = (self.folder / 'topics.sqlite.diagnostics').read_bytes()
        for private in ('private-response-canary', 'private-message-canary', 'account-one', 'private-org',
                        first['lease'], self.build, self.origin, '/api/cron/jobs'):
            self.assertNotIn(private.encode(), raw)
        with closing(sqlite3.connect(self.folder / 'topics.sqlite')) as db:
            self.assertFalse(db.execute("SELECT name FROM sqlite_master WHERE name='incidents'").fetchone())

    async def test_malformed_delivery_is_not_admitted_and_storage_failure_is_local(self):
        forbidden = await self.app.post('/api/diagnostics', headers=self.headers(),
                                        json={'action': 'delivery', 'subscription': {'endpoint': 'untrusted'}})
        self.assertEqual(forbidden.status, 404)
        # The writer performs startup cleanup asynchronously; remove only the disposable ledger.
        path = self.folder / 'topics.sqlite.diagnostics'
        self.assertEqual((await self.request('snapshot')).status, 200)
        path.unlink()
        path.mkdir()
        self.assertEqual((await self.request('snapshot')).status, 503)
        self.assertEqual((await self.app.get('/api/auth/me', headers=self.headers())).status, 200)
