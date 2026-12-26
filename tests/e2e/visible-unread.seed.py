"""Create persisted, independently addressable read fixtures in stock Hermes."""

import json
import time

from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope

now = time.time()
a, b, c, d, e, f = (f'local-{digit * 64}' for digit in 'abcdef')
with open_persistence(profile_scope()) as db:
    for sid in (a, b, c, d, e, f):
        db.sessions.create(NewSession(session_id=sid, source='api'))

    def message(sid, role, text):
        return db.messages.append(sid, NewMessage(role, text))

    message(a, 'user', 'Earlier survey context')
    message(c, 'user', 'Can you confirm the survey is ready?')
    reply = message(c, 'assistant', 'The survey is ready for review.')
    message(e, 'user', 'Oldest weather context')
    message(f, 'user', 'Current weather context')

    for sid, event, text in (
        (b, 'b' * 32, 'The ridge weather report is ready.'),
        (d, 'd' * 32, 'The afternoon weather report is ready.'),
    ):
        db.messages.append_completion_note(
            sid, event, text, 'internal_notification',
            {'completion_note': ['["cron","fixture-weather"]']},
        )
    for i in range(30):
        message(b, 'user', f'Weather follow-up {i + 1}')

print(json.dumps({
    'cron': [[b, 'b' * 32, now], [d, 'd' * 32, now]],
    'replies': [[c, f'reply:{reply}', now]],
}))
