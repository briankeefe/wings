"""Socket-local typed turn observations. Only durations and fixed outcomes leave the socket."""

import re
import time
from contextlib import closing
from dataclasses import dataclass


@dataclass
class Phases:
    text: float | None = None
    tool: float | None = None
    complete: float | None = None
    outcome: str = 'incomplete'

    def observe(self, kind, payload):
        if self.complete is not None:
            return
        if kind == 'message.delta' and self.text is None:
            text = payload.get('text')
            if isinstance(text, str) and text:
                self.text = time.monotonic()
        elif kind in ('tool.start', 'tool.complete') and self.tool is None:
            self.tool = time.monotonic()
        elif kind == 'message.complete':
            self.complete = time.monotonic()
            if payload.get('status') == 'complete' and payload.get('outcome') == 'completed':
                self.outcome = 'completed'
            elif payload.get('status') == 'error':
                self.outcome = 'failed'
            elif payload.get('status') == 'interrupted' or payload.get('outcome') == 'cancelled':
                self.outcome = 'interrupted'


class TurnTiming:
    # Browser RPCs serialize on a socket; earlier admissions may still be streaming.
    def __init__(self, owner, queue):
        self.owner = owner
        self.queue = queue
        self.pending = None
        self.early = {}
        self.active = {}

    def begin(self, sid, submitted):
        if owner := self.owner():
            self.pending = (sid, owner, time.time(), submitted)

    def event(self, event):
        if not self.pending and not self.active:
            return
        sid, admission = event.get('session_id'), event.get('admission_id')
        kind, payload = event.get('type'), event.get('payload')
        if (kind not in ('message.delta', 'tool.start', 'tool.complete', 'message.complete')
                or not isinstance(payload, dict) or not isinstance(sid, str)
                or not isinstance(admission, str) or not re.fullmatch('[a-f0-9]{32}', admission)
                or payload.get('admission_id', admission) != admission):
            return
        key = sid, admission
        if key in self.active:
            phases = self.active[key][-1]
            phases.observe(kind, payload)
            if phases.complete is not None:
                self.finish(*self.active.pop(key))
        elif self.pending and sid == self.pending[0]:
            # Don't guess which interleaved execution is ours before the receipt.
            if admission not in self.early:
                if len(self.early) == 32:
                    self.abort('overflow')
                    return
                self.early[admission] = Phases()
            self.early[admission].observe(kind, payload)

    def receipt(self, frame, profile):
        if not self.pending:
            return
        ack = time.monotonic()
        sid, owner, stamp, submitted = self.pending
        result = frame.get('result')
        if 'error' in frame:
            self.abort('refused')
            return
        if not isinstance(result, dict):
            self.abort('unconfirmed')
            return
        admission, ref = result.get('admission_id'), result.get('ref')
        if (not isinstance(admission, str) or not re.fullmatch('[a-f0-9]{32}', admission)
                or not isinstance(ref, dict) or ref.get('session_id') != sid
                or ref.get('profile_id') != profile):
            self.abort('unconfirmed')
            return
        # Stock creates a queued row even on idle. Started/terminal can be
        # idempotent retries whose first delta preceded this socket entirely.
        key = sid, admission
        if result.get('status') != 'queued' or key in self.active:
            self.abort('nonfresh')
            return
        phases = self.early.get(admission) or Phases()
        self.early.clear()
        self.pending = None
        sample = owner, stamp, submitted, ack, phases
        if phases.complete is not None:
            self.finish(*sample)
        else:
            if len(self.active) == 32:
                self.finish(*self.active.pop(next(iter(self.active))))
            self.active[key] = sample

    def abort(self, outcome='unconfirmed'):
        if self.pending:
            _, owner, stamp, submitted = self.pending
            self.pending = None
            self.early.clear()
            self.finish(owner, stamp, submitted, None, Phases(outcome=outcome))

    def close(self):
        self.abort()
        for sample in self.active.values():
            self.finish(*sample)
        self.active.clear()

    def finish(self, owner, stamp, submitted, ack, phases):
        if self.owner() != owner:
            return
        # Signed offsets distinguish pre-ack frames from missing phases.
        def ms(start, end):
            return None if end is None else (end - start) * 1000

        self.queue.append((owner, stamp, phases.outcome, ms(submitted, ack),
                           ms(ack, phases.text), ms(ack, phases.tool), ms(ack, phases.complete)))


def write_timings(connect, batch, cutoff):
    with closing(connect()) as db, db:
        db.execute('''CREATE TABLE IF NOT EXISTS turn_timings (
            id INTEGER PRIMARY KEY, owner TEXT NOT NULL, stamp REAL NOT NULL, outcome TEXT NOT NULL,
            ack_ms REAL, text_ms REAL, tool_ms REAL, complete_ms REAL)''')
        db.execute('CREATE INDEX IF NOT EXISTS timing_owner ON turn_timings(owner, id)')
        db.executemany('INSERT INTO turn_timings VALUES (NULL,?,?,?,?,?,?,?)', batch)
        db.execute('DELETE FROM turn_timings WHERE stamp<?', (cutoff,))
        for owner in {row[0] for row in batch}:
            db.execute('''DELETE FROM turn_timings WHERE id IN
                (SELECT id FROM turn_timings WHERE owner=? ORDER BY id DESC LIMIT -1 OFFSET 512)''', (owner,))
        db.execute('''DELETE FROM turn_timings WHERE id IN
            (SELECT id FROM turn_timings ORDER BY id DESC LIMIT -1 OFFSET 4096)''')
