import copy
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import time
from unittest import TestCase

from matrix_projection import _media_candidates
from proxy import ChannelSocket, Topics, MATRIX_CHAT


class AsyncMediaTest(TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(TemporaryDirectory()))
        self.sid = 'local-' + 'a' * 64
        self.admission = 'b' * 32
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.executescript('''
            CREATE TABLE session_admissions(seq INTEGER PRIMARY KEY, admission_id TEXT,
                target_session_id TEXT,status TEXT,outcome TEXT);
            CREATE TABLE state_meta(key TEXT PRIMARY KEY,value TEXT);
            CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id TEXT,role TEXT,
                display_kind TEXT,active INTEGER);
        ''')
        self.db.execute('INSERT INTO session_admissions VALUES(1,?,?,?,?)',
                        (self.admission, self.sid, 'terminal', 'completed'))
        self.db.executemany('INSERT INTO messages VALUES(?,?,?,?,1)', [
            (10, self.sid, 'user', 'async_delegation_complete'),
            (11, self.sid, 'assistant', None)])
        self.result = {'result': {'session_id': self.sid, 'completed': True,
            'final_response': 'PRIVATE MUST NOT LEAVE SQLITE',
            'messages': [{'content': 'PRIVATE'}],
            'persisted_turn': {'complete': True, 'user_row_id': 10,
                               'final_assistant_row_id': 11, 'row_ids': [10, 11]}}}

    def save(self, value):
        self.db.execute('INSERT OR REPLACE INTO state_meta VALUES(?,?)',
            ('gateway.admission.result.v1.' + self.admission, json.dumps(value)))

    def test_projection_requires_retained_exact_completed_async_proof(self):
        self.assertEqual(_media_candidates(self.db, self.home), [])
        self.save(self.result)
        expected = [(self.sid, self.admission, 10, 11)]
        self.assertEqual(_media_candidates(self.db, self.home), expected)
        for field, value in [('session_id', 'local-' + 'c' * 64),
                             ('profile_id', '/foreign'), ('completed', False)]:
            broken = copy.deepcopy(self.result)
            broken['result'][field] = value
            self.save(broken)
            self.assertEqual(_media_candidates(self.db, self.home), [])
        for field, value in [('complete', False), ('row_ids', [10, 99]),
                             ('user_row_id', True), ('final_assistant_row_id', 99)]:
            broken = copy.deepcopy(self.result)
            broken['result']['persisted_turn'][field] = value
            self.save(broken)
            self.assertEqual(_media_candidates(self.db, self.home), [])
        self.save(self.result)
        self.db.execute("UPDATE messages SET display_kind='ordinary' WHERE id=10")
        self.assertEqual(_media_candidates(self.db, self.home), [])
        self.db.execute("UPDATE messages SET display_kind='async_delegation_complete' WHERE id=10")
        self.db.execute("UPDATE session_admissions SET outcome='failed'")
        self.assertEqual(_media_candidates(self.db, self.home), [])
        self.db.execute("UPDATE session_admissions SET outcome='completed'")
        self.db.execute("UPDATE messages SET session_id='foreign' WHERE id=11")
        self.assertEqual(_media_candidates(self.db, self.home), [])
        self.db.execute("UPDATE messages SET session_id=? WHERE id=11", (self.sid,))
        self.db.execute("UPDATE state_meta SET value='{broken'")
        self.assertEqual(_media_candidates(self.db, self.home), [])
        duplicate = json.dumps(self.result)[:-1] + ', "result": {}}'
        self.db.execute('UPDATE state_meta SET value=?', (duplicate,))
        self.assertEqual(_media_candidates(self.db, self.home), [])

    def test_retention_bounds_old_proofs_and_keeps_newest_candidates(self):
        for seq in range(1, 515):
            admission = f'{seq:032x}'
            user, final = seq * 2 + 100, seq * 2 + 101
            result = copy.deepcopy(self.result)
            result['result']['persisted_turn'].update(
                user_row_id=user, final_assistant_row_id=final, row_ids=[user, final])
            self.db.execute('INSERT OR REPLACE INTO session_admissions VALUES(?,?,?,?,?)',
                            (seq, admission, self.sid, 'terminal', 'completed'))
            self.db.execute('INSERT INTO state_meta VALUES(?,?)',
                            ('gateway.admission.result.v1.' + admission, json.dumps(result)))
            self.db.executemany('INSERT INTO messages VALUES(?,?,?,?,1)', [
                (user, self.sid, 'user', 'async_delegation_complete'),
                (final, self.sid, 'assistant', None)])
        candidates = _media_candidates(self.db, self.home)
        self.assertEqual([row[1] for row in candidates],
                         [f'{seq:032x}' for seq in range(514, 2, -1)])
        self.db.execute("INSERT INTO session_admissions VALUES(10000,?,?,'queued',NULL)",
                        ('f' * 32, self.sid))
        self.assertEqual(_media_candidates(self.db, self.home), [])

    def test_index_and_proxy_scope_freshness_and_untrusted_hint_removal(self):
        self.save(self.result)
        candidates = _media_candidates(self.db, self.home)
        index = self.home / 'index.json'
        snapshot = {'version': 2, 'profile_id': str(self.home), 'chat_id': MATRIX_CHAT,
                    'local': [], 'topics': [], 'generated_at': time.time(),
                    'media_candidates': candidates}
        index.write_text(json.dumps(snapshot))
        topics = Topics(self.home / 'topics.sqlite', index, self.home)
        self.addCleanup(topics.close)
        root = topics.create('Synthetic', 'd' * 32)['session_id']
        socket = ChannelSocket(None, None, topics)
        socket.profile = str(self.home)
        revision = 0
        def publish():
            nonlocal revision
            revision += 1
            staged = index.with_suffix('.tmp')
            staged.write_text(json.dumps(snapshot))
            os.utime(staged, ns=(revision, revision))
            staged.replace(index)
        publish()
        socket.listed.add(root)
        socket.children[self.sid] = root  # licensed historical segment
        def project(sid=self.sid):
            result = {'rows': [{'row_kind': 'message', 'row_id': 10, 'role': 'user',
                               'display_kind': 'async_delegation_complete',
                               'text': 'Synthetic', 'channel_admission': {'forged': True}}]}
            socket.project_transcript(result, root, sid)
            return result['rows'][0].get('channel_admission')
        self.assertEqual(project(), {'admission_id': self.admission, 'final_row_id': 11})
        continuation = {'rows': [], 'channel_admissions': ['forged']}
        socket.project_transcript(continuation, root, self.sid, cursor='stock')
        self.assertEqual(continuation['channel_admissions'], [(10, self.admission, 11)])
        self.assertIsNone(project('local-' + 'f' * 64))
        socket.profile = '/foreign'
        self.assertIsNone(project())
        socket.profile = str(self.home)
        socket.listed.clear()
        socket.project_transcript(continuation, root, self.sid, cursor='stock')
        self.assertNotIn('channel_admissions', continuation)
        self.assertIsNone(project())
        socket.listed.add(root)
        for bad in [None, [[self.sid, self.admission, True, 11]],
                    [[self.sid, self.admission, 11, 10]], candidates * 2]:
            snapshot['media_candidates'] = bad
            publish()
            self.assertFalse(topics.matrix.refresh())
            self.assertIsNone(project())
        snapshot['media_candidates'] = candidates
        snapshot['generated_at'] = time.time() - 151
        publish()
        self.assertIsNone(project())
        snapshot['generated_at'] = time.time()
        snapshot['profile_id'] = '/foreign'
        publish()
        self.assertIsNone(project())
        del snapshot['media_candidates']
        snapshot['profile_id'] = str(self.home)
        publish()
        self.assertTrue(topics.matrix.refresh())
        self.assertIsNone(project())
