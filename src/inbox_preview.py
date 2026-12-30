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
    r'\b(?:media|file|data|https?|ftp|ssh|mailto):|www\.|::preview\b|@(?:file|image):'
    r"""|(?:^|[\s("'*_~:=])(?:/|[a-z]:\\|~[\w.-]*/|\.\.?/)\S|[\\|]""",
    re.IGNORECASE,
)
_STRUCTURE = re.compile(r'[<>`{}\[\]]')
_FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})(.*)$')
_LINK = re.compile(
    r'''!?\[(?:[^\[\]\\]|\\.)*\]\([ \t]*'''
    r'''(?:<[^<>\s\\]+>|(?:[^\s()<>"'\\]|\\[()]|\([^()\s"'\\]*\))+)'''
    r'''(?:[ \t]+(?:"[^"\\]*"|'[^'\\]*'))?[ \t]*\)'''
)
_CODE = re.compile(r'(?<!`)(`+)(?!`)[^`]+\1(?!`)')
_PREFIX = re.compile(r'^(?:#{1,6}|[-+*]|\d+[.)])\s+')
_INTERNAL = re.compile(
    r'\[?(?:System note:|Topic instructions:|Cronjob Response:|\(job_id:'
    r'|To stop or manage this job,|Planning state preserved|ASYNC DELEGATION|OUT-OF-BAND'
    r'|--- Attached Context ---)',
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


def _prose(text):
    fence = ''
    for raw in text.splitlines():
        raw = ''.join(
            char
            for char in raw
            if char == '\t' or unicodedata.category(char) not in ('Cc', 'Cf', 'Cs')
        )
        marker = _FENCE.match(raw)
        if fence:
            if (
                marker
                and marker[1][0] == fence[0]
                and len(marker[1]) >= len(fence)
                and not marker[2].strip()
            ):
                fence = ''
            continue
        if marker:
            fence = marker[1]
            continue
        if not raw.strip() or raw.startswith(('    ', '\t')):
            continue
        line = _PREFIX.sub('', raw.strip())
        if _INTERNAL.match(line):
            return
        line = _LINK.sub(' ', _CODE.sub(' ', line))
        # An unfinished construct can extend into later lines. Do not expose
        # its contents just because a continuation resembles ordinary prose.
        if _STRUCTURE.search(line):
            return
        if _PRIVATE.search(line):
            continue
        line = _EMPHASIS.sub(r'\g<prose>', ' '.join(line.split()))
        if _INTERNAL.match(line):
            return
        if _PRIVATE.search(line):
            continue
        if any(char.isalnum() for char in line):
            return line if len(line) <= 140 else line[:139].rstrip() + '…'


def excerpt(rows):
    """A line, '' when no candidate is found, or None when it cannot be shown."""
    for row in reversed(rows):
        if not isinstance(row, dict) or row.get('row_kind') != 'message':
            continue
        role, kind, text = row.get('role'), row.get('display_kind'), row.get('text')
        scheduled = role == 'user' and _scheduled(row)
        if role not in ('user', 'assistant') or (
            kind not in (None, '', 'steer') and not scheduled
        ):
            continue
        # Once identified, never substitute an older row for the latest one.
        if row.get('truncated'):
            return None
        if not isinstance(text, str):
            return None
        attachment = None
        if role == 'user':
            if row.get('channel_file_names'):
                attachment = 'File attachment'
            elif row.get('channel_images'):
                attachment = 'Image attachment'
        if not text.strip() or text.strip() == '[SILENT]':
            if attachment:
                return attachment
            continue
        if len(text) > 65536:
            return None
        if scheduled and (
            text.lstrip().startswith('Cronjob Response:') or _CRON_FOOTER in text
        ):
            wrapper = _CRON_ENVELOPE.fullmatch(text.strip().replace('\r\n', '\n'))
            if not wrapper:
                return None
            text = wrapper['body']
        return _prose(text) or attachment
    return ''
