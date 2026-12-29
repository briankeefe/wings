"""Seed persisted Hermes row shapes without running a background command."""

import sys
from types import SimpleNamespace
from unittest.mock import patch

from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope

session = sys.argv[1]
with open_persistence(profile_scope()) as db:
    db.sessions.create(NewSession(session_id=session, source='api'))
    for role, text, kind, metadata in [
        ('user', '## Field **notes** for the lighthouse visit.', None, None),
        ('assistant', 'The observation deck opens at noon.', None, None),
        (
            'user',
            'Synthetic process packet: command «example-task»; output «private-beacon».',
            'process_complete',
            {'display_text': 'Background process completed'},
        ),
        ('assistant', '[SILENT]', None, None),
        (
            'user',
            'Synthetic process packet: raw follow-up output.',
            'internal_notification',
            None,
        ),
        (
            'assistant',
            'The lighthouse checklist is ready. The literal [SILENT] is documented below.',
            None,
            None,
        ),
        (
            'user',
            'Synthetic process packet: a human quoting the notification format.',
            None,
            None,
        ),
        ('assistant', '[SILENT]', None, None),
        (
            'user',
            '[System note: Your previous turn was interrupted mid-run. Synthetic recovery input.]',
            'auto_continue',
            None,
        ),
        ('assistant', 'The lighthouse survey has resumed.', None, None),
        (
            'user',
            '[System note: Your previous turn was interrupted mid-run. Human quotation.]',
            None,
            None,
        ),
        ('assistant', 'That is the recovery wording.', None, None),
    ]:
        db.messages.append(
            session,
            NewMessage(role, text, display_kind=kind, display_metadata=metadata),
        )
    db.messages.append_completion_note(
        session,
        '1' * 32,
        'Synthetic process packet: unattended completion.',
        'process_complete',
        {
            'display_text': 'Background process completed',
            'completion_note': ['["completion","fixture-process",1]'],
        },
    )
    # Set the stock note-write clock, not the browser clock or admission ID.
    with patch(
        'persistence.sqlite.conversation._store.detached_results.time',
        SimpleNamespace(time=lambda: 1735049280.125),
    ):
        db.messages.append_completion_note(
            session,
            '2' * 32,
            '## Lighthouse weather\n\n**Today:** clear skies.\n\n'
            '- Wind: 8 mph\n- Visibility: 10 miles\n\n'
            'A. Recheck the gauge\nB. Log the reading\nC. Open the shelter\nD. Wait for daylight\n\n'
            '[Coastal forecast](https://example.org/forecast)',
            'internal_notification',
            {'completion_note': ['["cron","fixture-weather"]']},
        )
