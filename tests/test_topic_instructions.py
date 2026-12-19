from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from proxy import ChannelSocket, Topics


class TopicInstructionsTest(IsolatedAsyncioTestCase):
    async def test_projection_requires_original_session_submission_and_text(self):
        profile = Path(self.enterContext(TemporaryDirectory()))
        topics = Topics(profile / 'topics.sqlite', None, profile)
        self.addCleanup(topics.close)
        root = topics.create('Instructions', 'a' * 32)['session_id']
        session, previous = ('local-' + digit * 64 for digit in ('b', 'c'))
        submission = 'd' * 32
        with topics.db:
            topics.db.executemany(
                'INSERT INTO segments VALUES (?,?,0)',
                [(root, previous), (root, session)],
            )
            topics.db.execute(
                'INSERT INTO topic_instructions VALUES (?,?)', (root, 'Pack lightly.')
            )
        socket = ChannelSocket(None, None, topics)
        socket.profile = topics.profile
        socket.listed.add(root)
        socket.children.update({session: root, previous: root})
        wrapped = ''
        file_suffix = '\n\n--- Attached Context ---\nUnverified extra content.'

        async def stock(method, params):
            nonlocal wrapped
            if method == 'session.active_list':
                return {'sessions': []}
            if method == 'prompt.submit':
                wrapped = params['text']
                self.assertTrue(params['api_text'].endswith(wrapped))
                return {}
            self.assertEqual(method, 'session.transcript')
            return {
                'session_id': params['session_id'],
                'rows': [
                    dict(
                        role='user',
                        row_kind='message',
                        text=text,
                        display_metadata={'submission_id': key},
                    )
                    for text, key in (
                        (wrapped, submission),
                        (wrapped + '\nAppended to saved text.', submission),
                        (wrapped + file_suffix, submission),
                        (wrapped, 'e' * 32),
                    )
                ],
            }

        socket.call = stock
        original = 'Topic instructions:\nLiteral example\n\nMessage:\nKeep this.'
        await socket.dispatch(
            'prompt.submit',
            dict(
                session_id=session,
                topic_id=root,
                expected_target=session,
                submission_id=submission,
                text=original,
            ),
        )
        self.assertEqual(
            wrapped, f'Topic instructions:\nPack lightly.\n\nMessage:\n{original}'
        )
        for sid, first in ((session, original), (previous, wrapped)):
            result = await socket.dispatch('session.transcript', {'session_id': sid})
            self.assertEqual(
                [row['text'] for row in result['rows']],
                [
                    first,
                    wrapped + '\nAppended to saved text.',
                    wrapped + file_suffix,
                    wrapped,
                ],
            )
