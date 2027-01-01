from asyncio import Event, create_task, wait_for
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from proxy import ChannelSocket, Refusal, Topics


class DeliveryRecoveryTest(IsolatedAsyncioTestCase):
    async def test_retirement_fences_send_already_waiting_for_stock(self):
        profile = Path(self.enterContext(TemporaryDirectory()))
        topics = Topics(profile / 'topics.sqlite', None, profile)
        self.addCleanup(topics.close)
        topic = topics.create('Notes', 'a' * 32)['session_id']
        session = 'local-' + 'b' * 64
        with topics.db:
            topics.db.execute('INSERT INTO segments VALUES (?,?,0)', (topic, session))
        socket = ChannelSocket(None, None, topics)
        socket.profile = topics.profile
        socket.listed.add(topic)
        socket.children[session] = topic
        entered, release = Event(), Event()

        async def guidance(*_):
            return False

        async def stock(method, params):
            self.assertEqual(method, 'session.resume', 'Must not forward prompt.submit')
            self.assertEqual(params, {'session_id': session, 'omit_messages': True})
            entered.set()
            await release.wait()
            return {'session_id': session, 'running': False, 'pending': []}

        socket.needs_image_guidance = guidance
        socket.call = stock
        dispatch = create_task(
            socket.dispatch(
                'prompt.submit',
                {
                    'session_id': session,
                    'topic_id': topic,
                    'expected_target': session,
                    'submission_id': 'c' * 32,
                    'require_idle': True,
                    'text': 'Keep my draft',
                },
            )
        )
        try:
            await wait_for(entered.wait(), 2)
            topics.retire_deliveries()
            (retired,) = topics.db.execute(
                'SELECT origin FROM retired_delivery_origins'
            ).fetchone()
            self.assertEqual(retired, topics.delivery_origin)
        finally:
            release.set()
            with self.assertRaises(Refusal) as refusal:
                await wait_for(dispatch, 2)
            self.assertEqual(
                refusal.exception.error['data']['reason'], 'proxy_retiring'
            )
