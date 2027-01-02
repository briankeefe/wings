import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp.test_utils import make_mocked_request

from incident_monitor import IncidentMonitor
from proxy import ChannelSocket, ROOT
from turn_timing import write_timings


class TimingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.monitor = IncidentMonitor(Path(tmp.name) / 'sidecar', ROOT, (), {}, b'k' * 32, 'profile')
        self.owner = self.monitor.owner('private-account')
        self.req = make_mocked_request('GET', '/', headers={'Cookie': 'test=cookie'})
        self.monitor.remember(self.req, 'private-account')
        self.monitor.ticket(self.req, 'ticket')
        context = self.monitor.socket_context(self.req, 'ticket')
        self.peer = ChannelSocket(None, None, self.monitor, self.monitor, context)
        self.monitor.sessions.clear()  # HTTP verification expired before submission.
        self.peer.profile = 'profile'
        self.timer = self.peer.timing
        self.rows = self.monitor.timings

    def event(self, kind, key='a', sid='private-session', **payload):
        self.timer.event(dict(type=kind, admission_id=key * 32, session_id=sid, payload=payload))

    def ack(self, key='a', status='queued', profile='profile'):
        ref = {'session_id': 'private-session', 'profile_id': profile}
        result = dict(admission_id=key * 32, status=status, ref=ref)
        self.timer.receipt({'result': result}, self.peer.profile)

    def test_wrong_receipt_profile_cannot_claim_stream(self):
        self.timer.begin('private-session', 0)
        self.ack(profile='other')
        self.event('message.complete', status='complete', outcome='completed')
        self.assertEqual([row[2:] for row in self.rows], [('unconfirmed', None, None, None, None)])

    @patch('turn_timing.time')
    def test_interleaved_pre_ack_and_nullable_phases(self, clock):
        clock.time.return_value = 500
        clock.monotonic.side_effect = [2, 3, 4, 5, 6, 7, 8]
        self.timer.begin('private-session', 1)
        self.event('message.delta', sid='other', text='private')
        self.event('reasoning.delta', text='private')
        self.event('message.delta', text=None)
        self.event('message.delta', text='')
        self.event('tool.start', name='private')
        self.event('message.delta', text='private')
        self.ack()
        self.timer.begin('private-session', 4)
        self.event('message.delta', text='later')
        self.event('tool.complete')
        self.event('message.complete', 'b', status='error', text='private')
        self.event('message.complete', status='complete', outcome='completed')
        self.ack('b')
        self.timer.begin('private-session', 7)
        self.ack('c')
        self.timer.close()
        self.event('message.complete', 'c', status='complete', outcome='completed')
        self.assertEqual(list(self.rows), [
            (self.owner, 500, 'completed', 3000, -1000, -2000, 2000),
            (self.owner, 500, 'failed', 3000, None, None, -2000),
            (self.owner, 500, 'incomplete', 1000, None, None, None),
        ])

    def test_unconfirmed_retries_and_owner_fence(self):
        for frame in ({'error': {'message': 'private'}}, {'result': {}}, None):
            self.timer.begin('private-session', 0)
            if frame:
                self.timer.receipt(frame, self.peer.profile)
            self.timer.abort()
        self.timer.begin('private-session', 0)
        self.ack(status='terminal')
        self.timer.begin('private-session', 0)
        self.ack()
        self.monitor.remember(self.req, 'other')
        self.event('message.complete', status='complete', outcome='completed')
        self.peer.profile = 'other'
        self.timer.begin('private-session', 0)
        self.timer.close()
        self.assertEqual([row[2] for row in self.rows], ['refused', 'unconfirmed', 'unconfirmed', 'nonfresh'])
        self.assertTrue(all(row[3:] == (None,) * 4 for row in self.rows))

    def test_separate_private_retention(self):
        self.timer.begin('private-session', 0)
        self.ack()
        self.event('message.delta', text='private-message')
        self.event('message.complete', status='error', failure_reason='private-failure')
        write_timings(self.monitor.db, list(self.rows) * 513, 0)
        db = self.monitor.db()
        self.addCleanup(db.close)
        self.assertEqual(db.execute('SELECT count(*), count(text_ms) FROM turn_timings').fetchone(), (512, 512))
        self.assertNotIn(b'private', self.monitor.path.read_bytes())
        self.assertNotIn(b'a' * 32, self.monitor.path.read_bytes())
        self.assertEqual(self.monitor.path.stat().st_mode & 0o777, 0o600)
        write_timings(self.monitor.db, [], self.rows[0][1] + 1)
        self.assertEqual(db.execute('SELECT count(*) FROM turn_timings').fetchone(), (0,))
