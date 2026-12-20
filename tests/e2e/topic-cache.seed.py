"""Exercise stock cursor append and reset against disposable transcript state."""

import sys

from persistence.conversation.messages import NewMessage, ReplaceMode
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope

session, action = sys.argv[1:]
with open_persistence(profile_scope()) as db:
    if action in ('seed', 'persistent'):
        db.sessions.create(NewSession(session_id=session, source='api'))
        for i in range(1, 116):
            db.messages.append(session, NewMessage('user', f'Garden note {i:03}'))
            db.messages.append(session, NewMessage('assistant', f'Garden reply {i:03}'))
        if action == 'persistent':
            for i in range(1, 11):
                short = f'local-{i:064x}'
                db.sessions.create(NewSession(session_id=short, source='api'))
                db.messages.append(short, NewMessage('user', f'Fixture note {i}'))
                db.messages.append(
                    short, NewMessage('assistant', f'Fixture answer {i}')
                )
            db.messages.append(
                short,
                NewMessage('user', 'Topic instructions:\nFixture private guidance'),
            )
    elif action == 'append':
        print(db.messages.append(session, NewMessage('assistant', 'New garden reply')))
    elif action == 'rewrite':
        db.messages.replace_transcript(
            session,
            [NewMessage('user', 'Rewritten garden note')],
            ReplaceMode.DESTRUCTIVE,
        )
    else:
        raise ValueError(action)
