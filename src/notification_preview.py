"""One private, socket-activated read of a projected Wings notification."""

import json
from pathlib import Path
import re
import socket
import sqlite3
import struct
import sys
import time
import unicodedata

sys.path.insert(0, str(Path(__file__).resolve().parent))
from matrix_projection import LOCAL_ID, _snapshot, _unique_object

CRON_FOOTER = 'To stop or manage this job, send me a new message '
CRON_WRAPPER = re.compile(
    r'Cronjob Response: (?P<job>[^\r\n]+)\n'
    r'\(job_id: [a-f0-9]{12}\)\n-------------\n\n'
    r'(?P<report>.*)\n\n' + CRON_FOOTER + r'\(e\.g\. "stop reminder (?P=job)"\)\.',
    re.DOTALL,
)


def _cron_report(text):
    # Stock v0.23.4 local delivery wraps the report by default. A partial
    # envelope is not a plain result; never show its job name or controls.
    if text.lstrip().startswith('Cronjob Response:') or CRON_FOOTER in text:
        match = CRON_WRAPPER.fullmatch(text)
        return match['report'] if match else ''
    return text


def _excerpt(text):
    # Don't preview structured payloads, internal markers, links or file directives.
    if any(
        unicodedata.category(c) in ('Cc', 'Cf', 'Cs') and c not in '\n\r\t'
        for c in text
    ) or re.search(
        r'(?i)[<>`\[\]{}]|://|\b(?:media|data):|::preview|(?:^|\s)(?:/|~/)', text
    ):
        return ''
    text = re.sub(r'(?m)^\s*(?:#{1,6}|[-*+])\s+', '', text)
    text = ' '.join(text.replace('**', '').replace('__', '').split())
    if not text or text in ('NO_REPLY', 'SILENT'):
        return ''
    return text if len(text) <= 140 else text[:139].rstrip() + '…'


def _cron_row(db, sid, event, stamp):
    # Compaction can copy a completion admission. Never pick a copy by recency.
    rows = db.execute(
        '''SELECT id,timestamp,display_metadata FROM messages
        WHERE session_id=? AND display_kind='internal_notification'
          AND length(display_metadata)<=4096 AND json_valid(display_metadata)
          AND json_extract(display_metadata,'$.completion_admission')=? LIMIT 2''',
        (sid, event),
    ).fetchall()
    if len(rows) != 1 or rows[0][1] != stamp:
        return None
    row, _, raw = rows[0]
    metadata = json.loads(raw, object_pairs_hook=_unique_object)
    notes = metadata['completion_note']
    if (
        not isinstance(notes, list)
        or len(notes) != 1
        or 'notification_category' in metadata
    ):
        return None
    identity = json.loads(notes[0])
    if (
        isinstance(identity, list)
        and len(identity) == 3
        and identity[:2] == ['cron', 'agent:main:local:dm:' + sid]
        and re.fullmatch('[a-f0-9]{32}', identity[2])
    ):
        return row
    return None


def _lookup(profile, sid, event, stamp):
    if (
        not LOCAL_ID.fullmatch(sid)
        or type(stamp) not in (float, int)
        or not 0 <= time.time() - stamp < 900
    ):
        return ''
    with _snapshot(profile) as db:
        if match := re.fullmatch(r'reply:([1-9][0-9]{0,18})', event):
            row, role, kind = int(match[1]), 'assistant', None
        elif re.fullmatch('[a-f0-9]{32}', event):
            row = _cron_row(db, sid, event, stamp)
            role, kind = 'user', 'internal_notification'
        else:
            return ''
        result = db.execute(
            '''SELECT CASE WHEN role='assistant' THEN substr(content,1,512)
                            WHEN length(CAST(content AS BLOB))<=65536 THEN content END
            FROM messages
            WHERE id=? AND session_id=? AND timestamp=? AND role=? AND display_kind IS ?
              AND active=1 AND compacted=0 AND _compressed_summary=0
              AND tool_calls IS NULL AND tool_call_id IS NULL AND tool_name IS NULL
              AND typeof(content)='text' AND instr(content,char(0))=0''',
            (row, sid, stamp, role, kind),
        ).fetchone()
        if not result or not result[0]:
            return ''
        return _excerpt(_cron_report(result[0]) if kind else result[0])


if __name__ == '__main__':
    # Only the accepted Unix stream carries a response. Never stdout or logs.
    try:
        with socket.socket(fileno=0) as peer:
            if peer.family != socket.AF_UNIX or peer.type != socket.SOCK_STREAM:
                sys.exit(1)
            _, uid, _ = struct.unpack(
                '3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
            )
            if uid != int(sys.argv[2]):
                sys.exit(1)
            peer.settimeout(2)
            with peer.makefile('rb') as stream:
                line = stream.readline(257)
            if len(line) <= 256 and line.endswith(b'\n'):
                request = json.loads(line)
                if isinstance(request, list) and len(request) == 3:
                    text = _lookup(Path(sys.argv[1]), *request)
                    if text:
                        peer.sendall(text.encode() + b'\n')
    except (
        OSError,
        ValueError,
        KeyError,
        IndexError,
        TypeError,
        OverflowError,
        RecursionError,
        sqlite3.Error,
    ):
        sys.exit(1)
