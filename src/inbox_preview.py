"""Project one safe line from an authorized stock transcript tail, never the raw rows."""

import json
import re
import unicodedata

_CRON_FOOTER = 'To stop or manage this job, send me a new message '
_CRON_ENVELOPE = re.compile(
    r'Cronjob Response: (?P<job>[^\r\n]+)\n\(job_id: [a-f0-9]{12}\)\n-------------\n\n'
    r'(?P<body>.*)\n\n' + _CRON_FOOTER + r'\(e\.g\. "stop reminder (?P=job)"\)\.',
    re.DOTALL,
)
_PRIVATE = re.compile(
    r'\b(?:MEDIA|file|data|https?):|::preview\b|@(?:file|image):|\[\[|\[SILENT\]'
    r'|(?:^|\s)(?:/|[a-z]:\\)\S|(?:^|\s)~[\w.-]*/|[<>`{}\[\]\\|]',
    re.IGNORECASE,
)
_INTERNAL = re.compile(
    r'\[?(?:System note:|Topic instructions:|Cronjob Response:|\(job_id:'
    r'|To stop or manage this job,|Planning state preserved|ASYNC DELEGATION|OUT-OF-BAND)',
    re.IGNORECASE,
)
_EMPHASIS = re.compile(
    r'(?<![\w*_~])(?P<mark>\*{1,3}|_{1,3}|~~)(?![\s*_~])'
    r'(?P<prose>(?:[^*_~]|(?<=\w)_(?=\w)|(?<=\s)[*~](?=\s))+?)'
    r'(?<!\s)(?P=mark)(?![\w*_~])'
)


def _scheduled(row):
    if row.get('display_kind') != 'internal_notification':
        return False
    metadata = row.get('display_metadata')
    notes = metadata.get('completion_note') if isinstance(metadata, dict) else None
    if not isinstance(notes, list):
        return False
    for note in notes:
        try:
            parts = json.loads(note)
        except (ValueError, TypeError, RecursionError):
            continue
        if isinstance(parts, list) and parts and parts[0] == 'cron':
            return True
    return False


def excerpt(rows):
    for row in reversed(rows):
        if not isinstance(row, dict) or row.get('row_kind') != 'message':
            continue
        role, kind, text = row.get('role'), row.get('display_kind'), row.get('text')
        scheduled = role == 'user' and _scheduled(row)
        if role not in ('user', 'assistant') or (
            kind not in (None, '', 'steer') and not scheduled
        ):
            continue
        if not isinstance(text, str) or not text.strip() or text.strip() == '[SILENT]':
            continue
        # This is the newest visible message. If we cannot project it, don't
        # substitute an older message as though it were the latest.
        if row.get('truncated') or len(text) > 65536:
            return ''
        if scheduled and (
            text.lstrip().startswith('Cronjob Response:') or _CRON_FOOTER in text
        ):
            wrapper = _CRON_ENVELOPE.fullmatch(text.strip().replace('\r\n', '\n'))
            if not wrapper:
                return ''
            text = wrapper['body']
        if _INTERNAL.match(text.lstrip()):
            return ''
        for line in text.splitlines():
            if not line.strip():
                continue
            if (
                line.startswith(('    ', '\t'))
                or line.lstrip().startswith(('```', '~~~'))
                or _PRIVATE.search(line)
            ):
                return ''
            line = re.sub(r'^\s*(?:#{1,6}|[-+*]|\d+[.)])\s+', '', line)
            line = _EMPHASIS.sub(r'\g<prose>', ' '.join(line.split()))
            line = ''.join(
                char
                for char in line
                if unicodedata.category(char) not in ('Cc', 'Cf', 'Cs')
            )
            if _INTERNAL.match(line) or _PRIVATE.search(line):
                return ''
            if any(char.isalnum() for char in line):
                return line if len(line) <= 140 else line[:139].rstrip() + '…'
        return ''
    return ''
