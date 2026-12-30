import asyncio
import base64
from contextlib import closing
import hashlib
import json
import sqlite3
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

from aiohttp import WSMsgType, web
from aiohttp.test_utils import TestClient, TestServer
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from py_vapid import Vapid
from requests import Response

from channels_push import Push
from matrix_projection import _cron_notes, _reply_activity
from notification_preview import _lookup
from proxy import ChannelSocket, Topics, application


def encode(data):
    return base64.urlsafe_b64encode(data).decode().rstrip('=')


class PushTest(IsolatedAsyncioTestCase):
    async def test_cron_and_opted_in_replies_are_delivered_once(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript(
            '''CREATE TABLE segments(topic, segment);
            CREATE TABLE topics(id);
            CREATE TABLE topic_unread_events(topic, event, seen);
            CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id, timestamp, display_kind, display_metadata,
                role, active, tool_calls, content);
            CREATE TABLE push_devices(id TEXT PRIMARY KEY, data TEXT NOT NULL, started REAL NOT NULL);'''
        )
        matrix = SimpleNamespace(refresh=lambda: True, cron=[], replies=[])
        vapid = Vapid()
        vapid.generate_keys()
        secret = encode(
            vapid.private_key.private_numbers().private_value.to_bytes(32, 'big')
        )
        config = {'private_key': secret, 'subject': 'mailto:test@example.org'}
        push = Push(SimpleNamespace(db=db, matrix=matrix), config)
        keys = {
            'auth': encode(b'x' * 16),
            'p256dh': encode(
                vapid.public_key.public_bytes(
                    serialization.Encoding.X962,
                    serialization.PublicFormat.UncompressedPoint,
                )
            ),
        }
        enabled = {
            'action': 'set',
            'kind': 'scheduled',
            'enabled': True,
            'endpoint': 'https://fcm.googleapis.com/fcm/send/proof',
            'keys': keys,
        }
        with self.assertRaises(ValueError):
            push.status(
                {**enabled, 'endpoint': 'https://fcm.googleapis.com@127.0.0.1/private'}
            )
        self.assertEqual(push.status(enabled), {'scheduled': True, 'replies': False})
        scheduled_only = {**enabled, 'endpoint': enabled['endpoint'] + '-scheduled'}
        push.status(scheduled_only)
        topic, session, hidden = (
            'topic-' + 'a' * 32,
            'local-' + 'b' * 64,
            'local-' + 'c' * 64,
        )
        db.execute('INSERT INTO topics VALUES (?)', (topic,))
        db.execute('INSERT INTO segments VALUES (?,?)', (topic, session))
        for i, sid, producer, offset in (
            (1, session, 'cron', 0),
            (2, hidden, 'cron', 0),
            (3, session, 'delegation', 0),
            (4, session, 'cron', 5),
        ):
            db.execute(
                'INSERT INTO messages VALUES (?,?,?,?,?,NULL,NULL,NULL,NULL)',
                (
                    i,
                    sid,
                    time.time() - offset,
                    'internal_notification',
                    json.dumps(
                        {
                            'completion_note': [
                                json.dumps([producer, sid, 'x'], separators=(',', ':'))
                            ],
                            'completion_admission': f'{i:032x}',
                        }
                    ),
                ),
            )
        reply = {**enabled, 'kind': 'replies'}
        before = time.time()
        self.assertEqual(push.status(reply), {'scheduled': True, 'replies': True})
        replies_only = {**reply, 'endpoint': enabled['endpoint'] + '-replies'}
        self.assertEqual(
            push.status(replies_only), {'scheduled': False, 'replies': True}
        )
        for i, sid, role, active, stamp in (
            (5, session, 'assistant', 1, before),
            (6, session, 'user', 1, time.time()),
            (7, session, 'assistant', 0, time.time()),
            (8, hidden, 'assistant', 1, time.time()),
            (9, session, 'assistant', 1, time.time()),
        ):
            db.execute(
                'INSERT INTO messages VALUES (?,?,?,NULL,NULL,?,?,NULL,?)',
                (i, sid, stamp, role, active, 'Private fixture text'),
            )
        # Repeating the preference request or restarting the proxy does not move the cutoff.
        push.status(reply)
        push = Push(push.topics, config)
        matrix.cron = _cron_notes(db)
        matrix.replies = _reply_activity(db, before - 10)
        # A delayed publication must not notify for already-read events in
        # the same topic as the independent unread events below.
        read_cron = 'a' * 32
        matrix.cron.insert(0, (session, read_cron, time.time()))
        matrix.replies.insert(0, (session, 'reply:100', time.time()))
        db.executemany(
            'INSERT INTO topic_unread_events VALUES (?,?,1)',
            [(topic, read_cron), (topic, 'reply:100')],
        )
        sent = []

        def provider(_adapter, request, **_kwargs):
            sent.append(request)
            response = Response()
            response.status_code = 201
            return response

        with patch('requests.adapters.HTTPAdapter.send', provider):
            await push.dispatch()
            await push.dispatch()
            self.assertCountEqual(
                [r.url for r in sent],
                [enabled['endpoint']] * 2
                + [scheduled_only['endpoint'], replies_only['endpoint']],
            )
            self.assertTrue(
                all(r.headers['Content-Encoding'] == 'aes128gcm' for r in sent)
            )
            self.assertTrue(
                all(
                    topic.encode() not in r.body
                    and b'Private fixture text' not in r.body
                    for r in sent
                )
            )
            self.assertCountEqual(
                [e for e, in db.execute('SELECT event FROM push_sent')],
                [f'{1:032x}', f'{1:032x}', 'reply:9', 'reply:9'],
            )
            self.assertEqual(
                push.status({**replies_only, 'enabled': False}),
                {'scheduled': False, 'replies': False},
            )
            self.assertEqual(
                push.status({**reply, 'enabled': False}),
                {'scheduled': True, 'replies': False},
            )
            matrix.replies.insert(0, (session, 'reply:10', time.time()))
            await push.dispatch()
            push.status(reply)
            await push.dispatch()
            self.assertEqual(len(sent), 4)
            self.assertEqual(
                push.status({**enabled, 'enabled': False}),
                {'scheduled': False, 'replies': True},
            )
            matrix.cron.insert(0, (session, f'{9:032x}', time.time()))
            await push.dispatch()
            self.assertEqual([r.url for r in sent[4:]], [scheduled_only['endpoint']])
            push.status(enabled)
            await push.dispatch()
            self.assertEqual(len(sent), 5)
            matrix.replies.insert(0, (session, 'reply:11', time.time()))
            matrix.cron.insert(0, (session, f'{10:032x}', time.time()))
            push.status({**enabled, 'enabled': False})
            self.assertEqual(
                push.status({**reply, 'enabled': False}),
                {'scheduled': False, 'replies': False},
            )
            await push.dispatch()
            self.assertEqual([r.url for r in sent[5:]], [scheduled_only['endpoint']])

        # The previous release can still remove and subscribe devices on rollback.
        push.status({**scheduled_only, 'kind': 'replies'})
        device, data, started = db.execute(
            '''SELECT d.id,d.data,r.started
            FROM push_devices d JOIN push_reply_devices r ON r.device=d.id'''
        ).fetchone()
        with db:
            db.execute('DELETE FROM push_devices WHERE id=?', (device,))
            db.execute(
                'INSERT INTO push_devices VALUES (?,?,?)', (device, data, started + 1)
            )
        push = Push(push.topics, config)
        self.assertEqual(
            push.status({**scheduled_only, 'action': 'status'}),
            {'scheduled': True, 'replies': False},
        )

    async def test_unread_counts_mixed_batches_without_recounting_or_stale_clears(self):
        with TemporaryDirectory() as path:
            state = Path(path) / 'links.sqlite'
            topics = Topics(state, None, Path(path))
            topic = topics.create('Media', 'x')['session_id']
            session = 'local-' + 'a' * 64
            topics.db.execute('INSERT INTO segments VALUES (?,?,0)', (topic, session))
            topics.db.commit()
            first, latest = 'b' * 32, 'reply:10'
            stamp = time.time()
            index = SimpleNamespace(
                refresh=lambda: True,
                stamp=1,
                rows={},
                cron=[(session, first, stamp - 10)],
                replies=[
                    (session, f'reply:{i}', stamp + i - 10) for i in range(10, 1, -1)
                ],
            )
            topics.matrix = index
            topics.refresh()
            self.assertEqual(topics.rows()[0]['unread_count'], 10)
            index.stamp += 1
            topics.refresh()
            self.assertEqual(topics.rows()[0]['unread_count'], 10)
            self.assertEqual(topics.rows()[0]['unread_events'][0], first)
            socket = ChannelSocket(None, None, topics)
            socket.profile = path
            socket.listed.add(topic)
            await socket.dispatch('topic.read', {'session_id': topic, 'event': first})
            self.assertEqual(topics.rows()[0]['unread'], latest)
            self.assertEqual(topics.rows()[0]['unread_count'], 9)
            await topics.mark_read(topic, first)
            self.assertEqual(topics.rows()[0]['unread_count'], 9)
            await topics.mark_read(topic, latest)
            topics.close()
            topics = Topics(state, None, Path(path))
            try:
                self.assertIsNone(topics.rows()[0]['unread'])
                self.assertEqual(topics.rows()[0]['unread_count'], 0)
                index.stamp += 1
                topics.matrix = index
                topics.refresh()
                self.assertEqual(topics.rows()[0]['unread_count'], 0)
                index.replies.insert(0, (session, 'reply:11', stamp + 1))
                index.stamp += 1
                topics.refresh()
                self.assertEqual(topics.rows()[0]['unread_count'], 1)
            finally:
                topics.close()

    async def test_legacy_batch_survives_restart_and_only_acks_its_anchor(self):
        with TemporaryDirectory() as path:
            profile = Path(path)
            state = profile / 'links.sqlite'
            session = 'local-' + 'a' * 64
            newer = 'b' * 32
            with closing(Topics(state, None, profile)) as topics, topics.db:
                root = topics.create('Archive', 'archive')['session_id']
                topics.db.execute('INSERT INTO segments VALUES (?,?,0)', (root, session))
                topics.db.execute(
                    'INSERT INTO topic_unread_events VALUES (?,?,?,0,3,1)',
                    (root, 'reply:3', 3),
                )
                topics.store_unread(session, newer, 4)
                topics.mirror_unread(root)
            for _ in range(2):
                with closing(Topics(state, None, profile)) as topics:
                    row = topics.rows()[0]
                    self.assertEqual(row['unread_legacy'], 'reply:3')
                    self.assertEqual(row['unread_events'], ['reply:3', newer])
                    self.assertEqual(topics.unread_count(), 4)
                    await topics.mark_read(root, 'reply:2', exact=True)
                    self.assertEqual(topics.unread_count(), 4)
            with closing(Topics(state, None, profile)) as topics:
                await topics.mark_read(root, 'reply:3', exact=True)
                self.assertEqual(topics.unread_count(), 1)
                self.assertEqual(topics.rows()[0]['unread_events'], [newer])
            with closing(Topics(state, None, profile)) as topics:
                self.assertEqual(topics.unread_count(), 1)
                await topics.mark_read(root, 'reply:3', exact=True)
                self.assertEqual(topics.unread_count(), 1)
                await topics.mark_read(root, newer, exact=True)
                self.assertEqual(topics.unread_count(), 0)

    async def test_previous_writer_preserves_exact_reads_and_unread_on_reopen(self):
        with TemporaryDirectory() as path:
            profile = Path(path)
            state = profile / 'links.sqlite'
            with closing(Topics(state, None, profile)) as topics, topics.db:
                root = topics.create('Rollback fixture', 'rollback-fixture')['session_id']
                for event, stamp in (('reply:1', 1), ('reply:2', 2)):
                    topics.store_unread(root, event, stamp)
                topics.mirror_unread(root)
            with closing(Topics(state, None, profile)) as topics:
                await topics.mark_read(root, 'reply:2', exact=True)
            with closing(sqlite3.connect(state)) as previous, previous:
                # Prior releases only write the aggregate: replay a read row,
                # then publish a new result while the current proxy is off.
                for event, stamp in (('reply:2', 2), ('reply:3', 3)):
                    previous.execute('''
                        INSERT INTO scheduled_unread VALUES (?,?,?,0,1)
                        ON CONFLICT(topic) DO UPDATE SET event=excluded.event,stamp=excluded.stamp,
                            seen=0,unread_count=CASE WHEN seen=1 THEN 1 ELSE unread_count+1 END
                        WHERE (excluded.stamp,excluded.event)>(scheduled_unread.stamp,scheduled_unread.event)
                            AND excluded.event!=scheduled_unread.event
                    ''', (root, event, stamp))
                self.assertEqual(
                    previous.execute('SELECT event,unread_count FROM scheduled_unread').fetchone(),
                    ('reply:3', 2),
                )
            with closing(Topics(state, None, profile)) as topics:
                self.assertEqual(topics.rows()[0]['unread_events'], ['reply:1', 'reply:3'])
            with closing(sqlite3.connect(state)) as previous, previous:
                previous.execute('UPDATE scheduled_unread SET seen=1 WHERE topic=? AND event=?', (root, 'reply:3'))
            with closing(Topics(state, None, profile)) as topics:
                self.assertEqual(topics.unread_count(), 0)
                with topics.db:
                    topics.store_unread(root, 'reply:4', 4)
                    topics.mirror_unread(root)
            with closing(sqlite3.connect(state)) as previous, previous:
                previous.execute('DELETE FROM topics WHERE id=?', (root,))
            with closing(Topics(state, None, profile)) as topics:
                self.assertEqual(topics.rows(), [])
                self.assertEqual(topics.unread_count(), 0)

    async def test_terminal_outcomes_do_not_rebadge_through_the_projection(self):
        with TemporaryDirectory() as path, closing(
            Topics(Path(path) / 'links.sqlite', None, Path(path))
        ) as topics:
            first = topics.create('First', 'one')['session_id']
            second = topics.create('Second', 'two')['session_id']
            sid, other = ('local-' + digit * 64 for digit in 'ab')
            with topics.db:
                topics.db.executemany(
                    'INSERT INTO segments VALUES (?,?,0)', [(first, sid), (second, other)]
                )
            socket = ChannelSocket(None, None, topics)
            for session, status, user, reply in (
                (sid, 'complete', 1, 2),
                (sid, 'interrupted', 3, 4),
                (other, 'error', 5, 6),
                (other, 'complete', 7, 8),
            ):
                socket.record_completion(
                    session,
                    {
                        'type': 'message.complete',
                        'payload': {
                            'status': status,
                            'text': 'Repeated display text',
                            'persisted_turn': {
                                'row_ids': [user, reply],
                                'user_row_id': user,
                                'final_assistant_row_id': reply,
                            },
                        },
                    },
                )
            await topics.mark_read(first, 'reply:2', exact=True)
            topics.matrix = SimpleNamespace(
                refresh=lambda: True,
                stamp=1,
                rows={},
                cron=[],
                replies=[
                    (sid, 'reply:2', time.time()),
                    (sid, 'reply:4', time.time()),
                    (other, 'reply:6', time.time()),
                    (other, 'reply:8', time.time()),
                ],
            )
            topics.refresh()
            self.assertEqual(
                {row['session_id']: row['unread_events'] for row in topics.rows()},
                {first: [], second: ['reply:8']},
            )

    def test_scheduled_results_advance_topic_recency_once(self):
        with TemporaryDirectory() as directory:
            profile = Path(directory)
            state = profile / 'links.sqlite'
            index = SimpleNamespace(
                refresh=lambda: True, stamp=1, rows={}, cron=[], replies=[]
            )
            topics = Topics(state, None, profile)
            topics.matrix = index
            root = topics.create('Weather', 'weather')['session_id']
            session = 'local-' + 'a' * 64
            with topics.db:
                topics.db.execute('UPDATE topics SET recent=10 WHERE id=?', (root,))
                topics.db.execute('INSERT INTO segments VALUES (?,?,5)', (root, session))
            first = 'b' * 32
            index.cron = [(session, first, 20), (session, 'a' * 32, 9)]
            topics.refresh()
            self.assertEqual(topics.rows()[0]['last_active_at'], 20)
            topics.close()

            topics = Topics(state, None, profile)
            topics.matrix = index
            try:
                self.assertEqual(topics.rows()[0]['last_active_at'], 20)
                index.stamp += 1
                index.cron = [(session, first, 25), (session, 'c' * 32, 19)]
                topics.refresh()
                self.assertEqual(topics.rows()[0]['last_active_at'], 20)
                with topics.db:
                    topics.db.execute('UPDATE topics SET recent=40 WHERE id=?', (root,))
                index.stamp += 1
                index.cron = [(session, 'd' * 32, 30)]
                index.replies = [(session, 'reply:1', 50)]
                topics.refresh()
                row = topics.rows()[0]
                self.assertEqual(row['last_active_at'], 40)
                self.assertEqual(row['unread'], 'reply:1')
            finally:
                topics.close()

    async def test_notification_requests_require_auth_and_preserve_newer_unread(self):
        async def identity(request):
            if request.cookies.get('session') != 'fixture':
                raise web.HTTPUnauthorized()
            return web.json_response({'user_id': 'fixture'})

        with TemporaryDirectory() as directory:
            profile = Path(directory)
            state = profile / 'links.sqlite'
            topics = Topics(state, None, profile)
            first = topics.create('First', 'request-one')['session_id']
            second = topics.create('Second', 'request-two')['session_id']
            scheduled = 'a' * 32
            with topics.db:
                for topic, event, stamp in (
                    (first, 'reply:1', 1), (first, 'reply:2', 2), (second, scheduled, 1)
                ):
                    topics.store_unread(topic, event, stamp)
                for topic in (first, second):
                    topics.mirror_unread(topic)
            topics.close()
            vapid = Vapid()
            vapid.generate_keys()
            config = profile / 'push.json'
            config.write_text(
                json.dumps(
                    {
                        'subject': 'mailto:test@example.org',
                        'private_key': encode(
                            vapid.private_key.private_numbers().private_value.to_bytes(
                                32, 'big'
                            )
                        ),
                    }
                )
            )
            upstream = web.Application()
            upstream.router.add_get('/api/auth/me', identity)
            origin = 'http://channels.localhost'
            headers = {'Host': 'channels.localhost', 'Origin': origin}
            auth = {'Cookie': 'session=fixture'}
            async with (
                TestServer(upstream) as stock,
                TestClient(
                    TestServer(
                        application(
                            stock.port, profile, origin, state, push_config=config
                        )
                    )
                ) as client,
            ):

                async def request(action, extra=auth, **fields):
                    return await client.post(
                        '/api/notifications',
                        headers={**headers, **extra},
                        json={'action': action, **fields},
                    )

                self.assertEqual((await request('unread-count', {})).status, 401)
                self.assertEqual((await request('preview', {})).status, 401)
                self.assertEqual(
                    (
                        await request(
                            'preview', {**auth, 'Origin': 'https://other.localhost'}
                        )
                    ).status,
                    403,
                )
                self.assertFalse(await (await request('preview')).json())
                self.assertFalse(
                    (await (await request('key')).json())['previewAvailable']
                )
                self.assertEqual(
                    (
                        await request('mark-read', {}, topic=first, event='reply:2')
                    ).status,
                    401,
                )
                self.assertEqual(
                    (
                        await request(
                            'mark-read',
                            {**auth, 'Origin': 'http://other.localhost'},
                            topic=first,
                            event='reply:2',
                        )
                    ).status,
                    403,
                )
                self.assertEqual(
                    (
                        await request('mark-read', topic=first, event='not-an-event')
                    ).status,
                    400,
                )
                self.assertEqual(
                    await (await request('unread-count')).json(), {'unreadCount': 3}
                )
                self.assertEqual(
                    (await request('mark-read', topic=first, event='reply:1')).status,
                    200,
                )
                self.assertEqual(
                    await (await request('unread-count')).json(), {'unreadCount': 3}
                )
                self.assertEqual(
                    (await request('mark-read', topic=second, event=scheduled)).status,
                    200,
                )
                self.assertEqual(
                    await (await request('unread-count')).json(), {'unreadCount': 2}
                )
                self.assertEqual(
                    (await request('mark-read', topic=first, event='reply:2')).status,
                    200,
                )
                self.assertEqual(
                    await (await request('unread-count')).json(), {'unreadCount': 0}
                )


SID = 'local-' + 'a' * 64
OTHER = 'local-' + 'b' * 64
ADMISSION = 'c' * 32


class ReceiptUnreadTest(IsolatedAsyncioTestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        profile = Path(directory.name)
        self.topics = Topics(profile / 'links.sqlite', None, profile)
        self.addCleanup(self.topics.close)
        self.root = self.topics.create('SAT practice', 'fixture')['session_id']
        with self.topics.db:
            self.topics.db.execute(
                'INSERT INTO segments VALUES (?,?,0)', (self.root, SID)
            )
        self.fence = {'authority_epoch': 1, 'execution_generation': 2}
        self.row = {
            'role': 'assistant',
            '_db_persisted': True,
            '_row_id': 5,
            'content': 'Correct.',
            'timestamp': 20,
        }
        self.result = {
            'session_id': SID,
            'completed': True,
            'local_viewer': True,
            '_messages_are_turn_suffix': True,
            'final_response': 'Correct.',
            'messages': [
                {'role': 'assistant', 'tool_calls': [{'id': 'grader'}], '_row_id': 3},
                {'role': 'tool', 'tool_call_id': 'grader', '_row_id': 4},
                self.row,
            ],
        }
        self.receipt = {
            'admission_id': ADMISSION,
            'status': 'terminal',
            'outcome': 'completed',
            'ref': {'session_id': SID, 'profile_id': self.topics.profile},
            'result': self.result,
            **self.fence,
        }

    def socket(self, browser=None, stock=None):
        socket = ChannelSocket(browser, stock, self.topics)
        socket.profile = self.topics.profile
        socket.listed.add(self.root)
        socket.children[SID] = self.root
        return socket

    async def test_full_receipt_window_only_evicts_the_oldest_finished_check(self):
        checks = self.topics.reply_checks
        keys = [(SID, f'{i:032x}') for i in range(256)]
        checks.update(dict.fromkeys(keys, True))
        event = {
            'admission_id': ADMISSION,
            'payload': {
                'admission_id': ADMISSION,
                'status': 'complete',
                'outcome': 'completed',
                'text': 'Correct.',
            },
            **self.fence,
        }
        stock = SimpleNamespace(send_json=AsyncMock())
        socket = self.socket(stock=stock)
        await socket.request_reply_receipt(SID, event)
        stock.send_json.assert_not_awaited()
        self.assertEqual(list(checks), keys)

        checks[keys[2]] = checks[keys[1]] = False
        await socket.request_reply_receipt(SID, event)
        stock.send_json.assert_awaited_once()
        self.assertEqual(list(checks), [keys[0], *keys[2:], (SID, ADMISSION)])
        await self.socket(stock=stock).request_reply_receipt(SID, event)
        stock.send_json.assert_awaited_once()

    async def test_live_no_proof_uses_one_receipt_without_blocking_the_reader(self):
        requests = asyncio.Queue()
        inbound = [asyncio.Queue(), asyncio.Queue()]
        outbound = [asyncio.Queue(), asyncio.Queue()]

        class Stock:
            def __init__(self, inbox):
                self.inbox = inbox

            async def __aiter__(self):
                while (frame := await self.inbox.get()) is not None:
                    yield SimpleNamespace(type=WSMsgType.TEXT, data=json.dumps(frame))

            send_json = staticmethod(requests.put)

        peers = [
            self.socket(
                SimpleNamespace(send_str=outbox.put),
                Stock(inbox),
            )
            for inbox, outbox in zip(inbound, outbound)
        ]
        terminal = {
            'method': 'event',
            'params': {
                'type': 'message.complete',
                'session_id': SID,
                'admission_id': ADMISSION,
                'payload': {
                    'admission_id': ADMISSION,
                    'status': 'complete',
                    'outcome': 'completed',
                    'text': 'Correct.',
                },
                **self.fence,
            },
        }
        status = {
            'method': 'event',
            'params': {'type': 'session.info', 'session_id': SID},
        }
        async with asyncio.timeout(2), asyncio.TaskGroup() as tasks:
            # Hold the receipt while both viewers receive the next stock event.
            for peer, inbox in zip(peers, inbound):
                tasks.create_task(peer.read_stock())
                inbox.put_nowait(terminal)
                inbox.put_nowait(status)
            for outbox in outbound:
                self.assertEqual(json.loads(await outbox.get()), terminal)
                self.assertEqual(json.loads(await outbox.get()), status)
            request = await requests.get()
            self.assertEqual(request['method'], 'prompt.receipt')
            self.assertEqual(
                request['params'],
                {
                    'session_id': SID,
                    'admission_id': ADMISSION,
                    'include_result': True,
                },
            )
            self.assertTrue(requests.empty())
            self.assertEqual(self.topics.unread_count(), 0)
            writer = next(
                index for index, peer in enumerate(peers) if peer.reply_pending
            )
            inbound[writer].put_nowait({'id': request['id'], 'result': self.receipt})
            inbound[writer].put_nowait(status)
            self.assertEqual(json.loads(await outbound[writer].get()), status)
            self.assertEqual(self.topics.rows()[0]['unread_events'], ['reply:5'])
            await self.topics.mark_read(self.root, 'reply:5', exact=True)
            # A rewind can invalidate an exact receipt while it is still in flight.
            next_admission = 'd' * 32
            event = terminal['params']
            turn = {
                **terminal,
                'params': {
                    **event,
                    'admission_id': next_admission,
                    'payload': {**event['payload'], 'admission_id': next_admission},
                },
            }
            inbox, outbox = inbound[writer], outbound[writer]
            inbox.put_nowait(turn)
            self.assertEqual(json.loads(await outbox.get()), turn)
            request = await requests.get()
            updated = {
                'method': 'event',
                'params': {'type': 'session.updated', 'session_id': SID},
            }
            inbox.put_nowait(updated)
            inbox.put_nowait(
                {
                    'id': request['id'],
                    'result': {
                        **self.receipt,
                        'admission_id': next_admission,
                        'result': {
                            **self.result,
                            'messages': [{**self.row, '_row_id': 6}],
                        },
                    },
                }
            )
            inbox.put_nowait(turn)
            self.assertEqual(json.loads(await outbox.get()), updated)
            self.assertEqual(json.loads(await outbox.get()), turn)
            self.assertEqual(self.topics.unread_count(), 0)
            for inbox, outbox in zip(inbound, outbound):
                inbox.put_nowait(terminal)
                inbox.put_nowait(status)
                self.assertEqual(json.loads(await outbox.get()), terminal)
                self.assertEqual(json.loads(await outbox.get()), status)
                inbox.put_nowait(None)
        self.assertTrue(requests.empty())
        self.topics.matrix = SimpleNamespace(
            refresh=lambda: True,
            stamp=1,
            rows={},
            cron=[],
            replies=[(SID, 'reply:5', 20)],
        )
        self.assertEqual(self.topics.unread_count(), 0)

    async def test_existing_receipt_requires_the_active_unindexed_stock_row(self):
        self.topics.matrix = SimpleNamespace(
            refresh=lambda: True,
            stamp=1,
            generated=10,
            rows={},
            cron=[],
            replies=[],
        )
        self.topics.refresh()
        socket = self.socket()
        snapshot = {
            'session_id': SID,
            'running': False,
            **self.fence,
            'messages': [{**self.row, 'row_id': 5}],
        }
        params = {'session_id': SID, 'admission_id': ADMISSION, 'include_result': True}
        invalid = [
            {'admission_id': 'd' * 32},
            {'ref': {'session_id': OTHER, 'profile_id': self.topics.profile}},
            {'ref': {'session_id': SID, 'profile_id': '/other'}},
            {'execution_generation': 1},
            {'outcome': 'interrupted'},
            {'result': {**self.result, 'partial': True}},
            {'result': {**self.result, '_compressed': True}},
            {'result': {**self.result, '_messages_are_turn_suffix': False}},
            {'result': {**self.result, 'final_response': '[SILENT]'}},
            {'result': {**self.result, 'messages': [self.row, {'role': 'tool'}]}},
            {'result': {**self.result, 'messages': [{**self.row, '_row_id': 4}]}},
            {
                'result': {
                    **self.result,
                    'messages': [{**self.row, '_db_persisted': False}],
                }
            },
            {'result': {**self.result, 'messages': [{**self.row, 'timestamp': 10}]}},
        ]
        socket.call = AsyncMock(return_value=snapshot)
        await socket.dispatch('session.resume', {'session_id': SID})
        for changes in invalid:
            socket.call.return_value = {**self.receipt, **changes}
            await socket.dispatch('prompt.receipt', params)
            self.assertEqual(self.topics.unread_count(), 0, changes)
        socket.call.return_value = self.receipt
        await socket.dispatch('prompt.receipt', params)
        self.assertEqual(self.topics.rows()[0]['unread_events'], ['reply:5'])


class PreviewTest(IsolatedAsyncioTestCase):
    def test_only_the_exact_visible_persisted_event(self):
        with (
            TemporaryDirectory() as path,
            closing(sqlite3.connect(Path(path) / 'state.db')) as db,
        ):
            profile = Path(path)
            db.execute(
                '''CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,role,content,
                timestamp,display_kind,display_metadata,active DEFAULT 1,compacted DEFAULT 0,
                _compressed_summary DEFAULT 0,tool_calls,tool_name,tool_call_id)'''
            )
            stamp = time.time() - 1
            insert = '''INSERT INTO messages(session_id,timestamp,role,content,display_kind,
                        display_metadata) VALUES(?,?,?,?,?,?)'''
            identity = json.dumps(['cron', 'agent:main:local:dm:' + SID, 'd' * 32])
            metadata = json.dumps(
                {'completion_note': [identity], 'completion_admission': ADMISSION}
            )
            note = (
                SID,
                stamp,
                'user',
                'Report\nready',
                'internal_notification',
                metadata,
            )
            with db:
                db.executemany(
                    insert,
                    [
                        (SID, stamp, 'assistant', '**First**\nline', None, None),
                        (SID, stamp, 'assistant', 'Second', None, None),
                        note,
                        (OTHER, stamp, 'assistant', 'Wrong topic', None, None),
                    ],
                )
            self.assertEqual(_lookup(profile, SID, 'reply:1', stamp), 'First line')
            self.assertEqual(_lookup(profile, SID, ADMISSION, stamp), 'Report ready')
            name = 'Fixture [title] ' + 'x' * 260
            header = (
                f'Cronjob Response: {name}\n(job_id: 112233445566)\n-------------\n\n'
            )
            footer = (
                '\n\nTo stop or manage this job, send me a new message '
                f'(e.g. "stop reminder {name}").'
            )
            for wrapped, expected in [
                (header + '**Meeting**\nat noon.' + footer, 'Meeting at noon.'),
                (header + 'x' * 200 + footer, 'x' * 139 + '…'),
                (header + 'Meeting at noon.', ''),
                (header + 'Meeting at noon.' + footer.replace(name, 'other'), ''),
                (header + 'Meeting at noon.' + footer.replace('\n\n', '\n'), ''),
                (header + 'MEDIA: /tmp/private' + footer, ''),
                (header + 'x' * 65536 + footer, ''),
            ]:
                with db:
                    db.execute('UPDATE messages SET content=? WHERE id=3', (wrapped,))
                self.assertEqual(_lookup(profile, SID, ADMISSION, stamp), expected)
            with db:
                db.execute('UPDATE messages SET content=? WHERE id=3', (note[3],))
                db.execute(
                    'UPDATE messages SET content=? WHERE id=2',
                    (header + 'Meeting at noon.' + footer,),
                )
            self.assertFalse(_lookup(profile, SID, 'reply:2', stamp))
            for event in ('reply:3', 'reply:4', 'reply:0', 'reply:9', 'e' * 32):
                self.assertFalse(_lookup(profile, SID, event, stamp))
            for event in ('reply:1', ADMISSION):
                self.assertFalse(_lookup(profile, SID, event, stamp + 0.01))
                self.assertFalse(_lookup(profile, OTHER, event, stamp))
            with db:
                db.execute(insert, note)
            self.assertFalse(_lookup(profile, SID, ADMISSION, stamp))
            for column, value in [
                ('active', 0),
                ('tool_calls', '[]'),
                ('display_kind', 'hidden'),
                ('content', '\x00json:[1,2]'),
                ('content', '[SILENT]'),
                ('content', 'MEDIA: /tmp/private'),
                ('content', 'a\u202eb'),
            ]:
                db.execute(f'UPDATE messages SET {column}=? WHERE id=1', (value,))
                db.commit()
                self.assertFalse(_lookup(profile, SID, 'reply:1', stamp), column)
                with db:
                    db.execute('''UPDATE messages SET active=1,tool_calls=NULL,
                                display_kind=NULL,content='First' WHERE id=1''')
            with db:
                db.execute('UPDATE messages SET content=? WHERE id=1', ('x' * 200,))
            self.assertEqual(_lookup(profile, SID, 'reply:1', stamp), 'x' * 139 + '…')

    async def test_delivery_cannot_follow_a_rebound_topic_or_revoked_consent(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name)
        topics = Topics(path / 'links.sqlite', None, path)
        self.addCleanup(topics.close)
        topic = topics.create('Weather', 'fixture')['session_id']
        with topics.db:
            topics.db.execute('INSERT INTO segments VALUES (?,?,0)', (topic, SID))
        topics.matrix = SimpleNamespace(refresh=lambda: True, cron=[], replies=[])
        key = Vapid()
        key.generate_keys()
        private = key.private_key.private_numbers().private_value.to_bytes(32, 'big')
        push = Push(
            topics,
            {'private_key': encode(private), 'subject': 'mailto:owner@example.org'},
            path / 'preview.sock',
        )
        sub = {
            'endpoint': 'https://fcm.googleapis.com/test',
            'keys': {'auth': encode(b'x' * 16), 'p256dh': push.public},
        }

        def set_pref(kind, enabled=True):
            return push.status(
                dict(sub, action='set', kind=kind, enabled=enabled), 'owner'
            )

        calls = []

        async def lookup(reader, writer):
            calls.append(json.loads(await reader.readline()))
            writer.write(b'Synthetic result\n')
            await writer.drain()
            writer.close()

        server = await asyncio.start_unix_server(lookup, push.preview_socket)
        self.addCleanup(server.close)
        push.preview_socket.chmod(0o600)
        stamp = time.time() - 1
        with patch('channels_push.time.time', return_value=stamp - 3):
            self.assertFalse(set_pref('replies')['previews'])
            set_pref('scheduled')
        before = stamp - 2
        with patch('channels_push.time.time', return_value=stamp - 1):
            self.assertTrue(set_pref('previews')['previews'])
        topics.matrix.replies = [(SID, 'reply:2', stamp), (SID, 'reply:1', before)]
        topics.matrix.cron = [(SID, ADMISSION, stamp)]
        sent = {}
        response_code = 201

        def send(_sub, data, **kwargs):
            item = json.loads(data)
            sent[item['event']] = item
            return SimpleNamespace(status_code=response_code)

        push.webpush = send
        await push.dispatch()
        self.assertEqual(sent['reply:1'], {'topic': topic, 'event': 'reply:1'})
        self.assertNotIn('Synthetic result', json.dumps(sent))

        async def owner():
            return 'owner'

        def request(event):
            secret = base64.b64decode(sent[event]['preview'])
            delivery = base64.b64encode(hashlib.sha256(secret).digest()).decode()
            return dict(action='preview', delivery=delivery, topic=topic, event=event)

        reply = request('reply:2')
        for change in ({'topic': OTHER}, {'event': ADMISSION}, {'delivery': 'wrong'}):
            self.assertFalse(await push._preview({**reply, **change}, 'owner', owner))
        self.assertFalse(await push._preview(reply, 'other', owner))
        with patch('channels_push.time.time', return_value=stamp + 900):
            self.assertFalse(await push._preview(reply, 'owner', owner))
        with patch.object(topics.matrix, 'refresh', return_value=False):
            self.assertFalse(await push._preview(reply, 'owner', owner))
        topics.matrix.replies.append((OTHER, 'reply:2', stamp))
        self.assertFalse(await push._preview(reply, 'owner', owner))
        topics.matrix.replies.pop()
        self.assertEqual(calls, [])
        result = await push._preview(reply, 'owner', owner)
        self.assertEqual(calls, [[SID, 'reply:2', stamp]])
        self.assertEqual(set(result), {'ciphertext'})
        raw = base64.b64decode(result['ciphertext'])
        key = base64.b64decode(sent['reply:2']['preview'])
        self.assertEqual(
            AESGCM(key).decrypt(raw[:12], raw[12:], f'{topic}:reply:2'.encode()),
            b'Synthetic result',
        )
        self.assertFalse(await push._preview(reply, 'owner', owner))

        async def rotate():
            with topics.db:
                topics.db.execute('INSERT INTO segments VALUES (?,?,1)', (topic, OTHER))
            return 'owner'

        cron = request(ADMISSION)
        self.assertFalse(await push._preview(cron, 'owner', rotate))
        self.assertEqual(calls[-1], [SID, ADMISSION, stamp])
        topics.matrix.replies = [(OTHER, 'reply:3', time.time())]
        await push.dispatch()
        late = request('reply:3')
        set_pref('previews', False)
        self.assertFalse(await push._preview(late, 'owner', owner))
        set_pref('previews')
        self.assertFalse(await push._preview(late, 'owner', owner))
        response_code = 503
        topics.matrix.replies = [(OTHER, 'reply:4', time.time())]
        await push.dispatch()
        self.assertFalse(await push._preview(request('reply:4'), 'owner', owner))
        set_pref('scheduled', False)
        self.assertFalse(set_pref('replies', False)['previews'])
        self.assertFalse(set_pref('replies')['previews'])
