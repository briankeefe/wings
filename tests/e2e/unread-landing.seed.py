"""Persist exact fixture identities in disposable stock Hermes history."""

import json
import sys
import time

from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope

archive, active, missing = sys.argv[1:]
cron = 'c' * 32
now = time.time()
with open_persistence(profile_scope()) as db:
    for sid in (archive, active, missing):
        db.sessions.create(NewSession(session_id=sid, source='api'))

    def message(sid, role, text):
        return db.messages.append(sid, NewMessage(role, text))

    message(archive, 'user', 'Archived field notes')
    first = message(archive, 'assistant', 'The survey reply is ready.')
    for i in range(115):
        message(archive, 'user', f'Archive note {i}')
    db.messages.append_completion_note(
        archive,
        cron,
        'Scheduled weather report',
        'internal_notification',
        {'completion_note': ['["cron","fixture-weather"]']},
    )
    for i in range(20):
        message(archive, 'user', f'Later archive note {i}')
    message(active, 'user', 'Current field notes')
    last = message(active, 'assistant', 'The survey reply is ready.')
    for i in range(20):
        message(active, 'user', f'Current note {i}')
    message(active, 'user', 'Tail bookmark')
    message(missing, 'user', 'Retained field notes')
    retained = message(missing, 'assistant', 'Retained reply')

print(json.dumps({
    'cron': [[archive, cron, now]],
    'replies': [
        [archive, f'reply:{first}', now - 1],
        [active, f'reply:{last}', now + 1],
        [missing, 'reply:999999', now - 1],
        [missing, f'reply:{retained}', now],
    ],
}))
