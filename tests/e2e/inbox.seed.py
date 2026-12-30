"""Seed signed-in Inbox cases through the pinned stock profile's persistence API."""

import json
import sys
import time
from types import SimpleNamespace
from unittest.mock import patch

from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope

TOPICS = (
    (
        'General',
        '💬',
        'Three options [private shortlist](https://example.invalid/personal(a)) made the shortlist.',
        2,
    ),
    (
        'Printer',
        '🖨️',
        'Tray 2: Letter, not A4. [private settings](file:/private/printer.conf)',
        8,
    ),
    ('Build', '🛠️', 'Linux passed. macOS is next.', 12),
    ('Digests', '🗞️', '', 36),
    ('Shopping', '🛒', 'Kettle in stock nearby.', 59),
    ('Home Assistant', '🏠', 'Hallway sensor is back online.', 180),
    ('SAT Words', '📚', 'Review tacit, laconic, and equivocal.', 360),
    (
        'Travel plans with an exceptionally long name for the narrow rail',
        '✈️',
        '08:42 train: no transfer.',
        1440,
    ),
    ('Release checklist', '📋', 'Restore drill is the last step.', 2880),
    (
        'Unsafe excerpt',
        '',
        'Use **/private/report.txt** or [the guide](https://example.invalid).\n'
        'See _~/Documents/proof.csv_ before continuing.\n'
        '<script>internal-template</script>\nraw-markup-private',
        3000,
    ),
    ('Attachment fixture', '', 'Offscreen-only reply.', 4320),
    ('Offscreen fixture', '', 'Below initial fold.', 5760),
)


def session(number):
    return f'local-{number:064x}'


def scheduled(db, sid, event, stamp, body):
    with patch(
        'persistence.sqlite.conversation._store.detached_results.time',
        SimpleNamespace(time=lambda: stamp),
    ):
        db.messages.append_completion_note(
            sid,
            event,
            'Cronjob Response: Private job title\n(job_id: abcdef123456)\n-------------\n\n'
            f'{body}\n\nTo stop or manage this job, send me a new message '
            '(e.g. "stop reminder Private job title").',
            'internal_notification',
            {'completion_note': ['["cron","inbox-fixture"]']},
        )


with open_persistence(profile_scope()) as db:
    now = time.time()
    if len(sys.argv) > 1:
        key = sys.argv[1]
        event = key * 32
        body = {'b': '**New digest is ready.**', 'c': '**Fresh digest arrived.**'}[key]
        scheduled(db, session(4), event, now, body)
        print(json.dumps([session(4), event, now]))
    else:
        rows = []
        replies, cron = [], []
        file_ref = '@file:/private/preview-fixture-report.pdf'
        submission = 'd' * 32
        for number, (title, emoji, reply, age) in enumerate(TOPICS, 1):
            sid = session(number)
            db.sessions.create(NewSession(session_id=sid, source='api'))
            db.sessions.set_hidden(sid, True)
            stamp = now - age * 60 - 1
            db.messages.append(
                sid, NewMessage('user', 'This is the first prompt, not the preview.')
            )
            if reply:
                row = db.messages.append(sid, NewMessage('assistant', reply))
                if number == 2:
                    replies.append([sid, f'reply:{row}', stamp])
            else:
                event = 'a' * 32
                scheduled(db, sid, event, stamp, '## Morning brief is ready.')
                cron.append([sid, event, stamp])
            if number == 1:
                db.messages.append(
                    sid,
                    NewMessage(
                        'user', 'internal-trigger-private', display_kind='auto_continue'
                    ),
                )
                db.messages.append(sid, NewMessage('assistant', '[SILENT]'))
            if number == 11:
                db.messages.append(
                    sid,
                    NewMessage(
                        'user', file_ref, display_metadata={'submission_id': submission}
                    ),
                )
            rows.append([f'topic-{number:032x}', sid, title, emoji, stamp, number < 3])
        sid = session(99)
        db.sessions.create(NewSession(session_id=sid, source='api'))
        db.sessions.set_hidden(sid, True)
        db.messages.append(sid, NewMessage('assistant', 'unregistered-hidden-private'))
        print(
            json.dumps(
                {
                    'rows': rows,
                    'replies': replies,
                    'cron': cron,
                    'file': [
                        session(11),
                        submission,
                        {file_ref: 'Private fixture document.pdf'},
                    ],
                }
            )
        )
