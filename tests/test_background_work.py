from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from proxy import ChannelSocket, Topics


class BackgroundWorkTest(IsolatedAsyncioTestCase):
    async def test_only_positive_integer_counts_on_idle_topic_bindings(self):
        profile = Path(self.enterContext(TemporaryDirectory()))
        topics = Topics(profile / 'topics.sqlite', None, profile)
        self.addCleanup(topics.close)
        topic = topics.create('Work', 'a' * 32)['session_id']
        other = topics.create('Unrelated', 'b' * 32)['session_id']
        previous, current, unbound = ('local-' + c * 64 for c in 'cde')
        with topics.db:
            topics.db.executemany(
                'INSERT INTO segments VALUES (?,?,0)',
                [(topic, previous), (topic, current)],
            )
        socket = ChannelSocket(None, None, topics)
        socket.profile = topics.profile
        roster = active = []

        async def stock(method, params):
            if method == 'subagent.roster':
                return {'sessions': roster}
            self.assertEqual(method, 'session.active_list')
            return {'sessions': active}

        socket.call = stock
        for counts, busy, expected in (
            ({'background': 1}, None, True),
            ({'background': 2, 'subagents': 0}, None, True),
            ({'background': 'bad', 'subagents': 1}, None, True),
            ({'background': 2, 'subagents': False}, None, True),
            ({'background': True, 'subagents': '1'}, None, False),
            ({'background': 1.0, 'subagents': -1}, None, False),
            ({'background': None, 'subagents': 0}, None, False),
            ({'background': 1}, previous, False),
            ({'background': 1}, current, False),
        ):
            with self.subTest(counts=counts, busy=busy is not None):
                roster = [
                    None,
                    {'session_id': 12, 'background': 1},
                    {'session_id': unbound, 'background': 1},
                    {'session_id': previous, **counts},
                ]
                active = [{'id': busy, 'status': 'working'}] if busy else []
                result = await socket.dispatch('topic.list', {})
                self.assertEqual(
                    {
                        row['session_id']: row['background_running']
                        for row in result['topics']
                    },
                    {topic: expected, other: False},
                )
