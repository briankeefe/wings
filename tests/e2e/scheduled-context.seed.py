"""Persist the observed scheduled merge shape using stock repair and compaction."""

from contextlib import closing
import json
import sys

from persistence.conversation.messages import ConversationRequest, NewMessage
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope
from session_rules.turns import repair_message_sequence


def topic(index, title):
    return dict(root=f'topic-{index:032x}', target=f'local-{index:064x}', title=title)


def carrier(db, topic, count, *, tail=False):
    session = topic['target']
    notes = []
    for n in range(1, count + 1):
        key = f'{(count << 8) + n:032x}'
        text = f'Scheduled report {count}.{n}: tidal marker {n}'
        row = db.messages.append_completion_note(
            session,
            key,
            text,
            'internal_notification',
            {'completion_note': [json.dumps(['cron', key])]},
        )
        notes.append((row, key))
    ids = dict(notes)
    messages = [
        row.as_openai_message()
        for row in db.messages.read_conversation(
            session, ConversationRequest(include_row_ids=True)
        )
    ]
    messages = [row for row in messages if row['_row_id'] in ids]
    typed = {
        'role': 'user',
        'content': f'Where is the tide marker for {count}?',
        'message_uid': f'{count + 10:032x}',
    }
    merged = [*messages, typed.copy()]
    repair_message_sequence(None, merged)
    [merged] = merged
    # The stored carrier has no display/admission metadata, and keeps the
    # repair's lead UID and ordered absorbed UIDs. The original notes archive.
    db.messages.compact(
        session,
        [
            NewMessage.from_live(
                {
                    key: merged[key]
                    for key in (
                        'role',
                        'content',
                        'message_uid',
                        '_absorbed_message_uids',
                    )
                }
            )
        ],
    )
    uid = typed['message_uid']
    submission = f'{count + 20:032x}'
    db.messages.append(
        session,
        NewMessage(
            'user',
            typed['content'],
            message_uid=uid,
            platform_message_id=f'{count + 30:032x}',
            display_metadata={
                'submission_id': submission,
                'gateway_input_owner': 'fixture',
            },
        ),
    )
    if not tail:
        call = dict(
            id='fixture-tide-tool',
            type='function',
            function=dict(name='terminal', arguments='{}'),
        )
        db.messages.append(session, NewMessage('assistant', '', tool_calls=(call,)))
        db.messages.append(
            session,
            NewMessage(
                'tool',
                'fixture tool result',
                tool_call_id=call['id'],
                tool_name='terminal',
            ),
        )
        db.messages.append(
            session, NewMessage('assistant', f'The tide marker {count} is ready.')
        )
    topic.update(
        cron=list(ids.values()), typed=typed['content'], carrier=merged['content']
    )
    return topic


with closing(open_persistence(profile_scope())) as db:
    if len(sys.argv) > 1:
        print(json.dumps(carrier(db, topic(4, 'Live arrival'), 2)))
    else:
        digest = topic(1, 'Fixture Digest')
        words = topic(2, 'Fixture Words')
        ordinary = topic(3, 'Ordinary weather')
        live = topic(4, 'Live arrival')
        inbox = topic(5, 'Inbox context')
        for case in (digest, words, ordinary, live, inbox):
            db.sessions.create(NewSession(session_id=case['target'], source='api'))
        db.messages.append(
            ordinary['target'], NewMessage('user', 'An ordinary forecast question')
        )
        db.messages.append(
            ordinary['target'], NewMessage('assistant', 'No rain until tomorrow.')
        )
        db.messages.append(
            live['target'], NewMessage('assistant', 'No pending result yet.')
        )
        carrier(db, digest, 3)
        digest['unread'] = digest['cron'][0]
        carrier(db, words, 1)
        carrier(db, inbox, 4, tail=True)
        # Exact pasted bytes are real user rows, with and without typed metadata.
        for n in range(2):
            db.messages.append(
                digest['target'],
                NewMessage(
                    'user',
                    digest['carrier'],
                    platform_message_id='d' * 32 if n else None,
                    display_metadata={'submission_id': 'e' * 32} if n else None,
                ),
            )
            db.messages.append(
                digest['target'], NewMessage('assistant', f'Reply to paste {n}.')
            )
        print(json.dumps([digest, words, ordinary, live, inbox]))
