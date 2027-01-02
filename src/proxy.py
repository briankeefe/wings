"""Serve the static Channels UI and only its stock Webapp routes, on IPv4 loopback."""

import argparse
import asyncio
import base64
import binascii
import fcntl
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import sqlite3
import time
import sys
import unicodedata
import wave
from contextvars import ContextVar
from http.cookies import SimpleCookie
from pathlib import Path
from uuid import uuid4
from urllib.parse import quote, unquote, urlsplit

from aiohttp import (
    ClientError,
    ClientSession,
    ClientTimeout,
    DummyCookieJar,
    MultipartWriter,
    TraceConfig,
    WSServerHandshakeError,
    WSMsgType,
    web,
)
from aiohttp.payload import AsyncIterablePayload
from multidict import CIMultiDict

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))  # Trusted release, including when Python runs with -I.
from inbox_preview import excerpt as inbox_excerpt
from incident_monitor import BUILD_HEADER, ROUTE, TRACE_HEADER, IncidentMonitor, trace_id
from turn_timing import TurnTiming

ICONS = {
    'channels-icon.svg',
    'channels-icon-192.png',
    'channels-icon-512.png',
    'channels-icon-maskable.png',
}
ASSETS = {
    'index.html',
    'start.js',
    'ui.js',
    'channels-view.js',
    'hermes-client.js',
    'send-diagnostics.js',
    'incident-client.js',
    'topic-cache.js',
    'topic-read-queue.js',
    'recent-history-worker.js',
    'photo.js',
    'voice.js',
    'voice-live.js',
    'voice-wave.js',
    'appearance.js',
    'reply-markdown.mjs',
    'markdown-it.mjs',
    'push-settings.js',
    'push-worker.js',
    'style.css',
    'appearance.css',
    'channel-drawer.css',
    'dialogs.css',
    'margin-notes.css',
    'channels-shell.css',
    'margin-newsreader.woff2',
    'margin-commissioner.woff2',
    'manifest.webmanifest',
} | ICONS
STATIC_CSP = (
    "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; "
    "frame-ancestors 'none'; form-action 'self'"
)
# No wildcard prefix, launch links, native token exchange, settings or filesystem API.
AUTH = {
    ('GET', '/login'): {'next'},
    ('GET', '/auth/login'): {'provider', 'next'},
    ('GET', '/auth/callback'): {
        'code',
        'state',
        'error',
        'error_description',
        'iss',
        'session_state',
    },
    ('POST', '/auth/password-login'): set(),
    ('POST', '/auth/logout'): set(),
    ('GET', '/api/auth/me'): set(),
    ('POST', '/api/auth/ws-ticket'): set(),
}
AUDIO_TRANSCRIBE = '/api/audio/transcribe'
AUDIO_SPEAK = '/api/audio/speak'
AUDIO_LIVE_STATUS = '/api/audio/voice-live/status'
AUDIO_LIVE_SESSION = '/api/audio/voice-live/session'
AUDIO_POSTS = {
    AUDIO_TRANSCRIBE: ('data_url', 3 << 20),
    AUDIO_SPEAK: ('text', 64 << 10),
    AUDIO_LIVE_SESSION: ('sdp', 128 << 10),
}
AUDIO_PATHS = {AUDIO_LIVE_STATUS, *AUDIO_POSTS}
WAV_FRAMES = 60 * 16000
WAV_PREFIX = 'data:audio/wav;base64,'
VOICE_CONTEXT_LIMIT = 6000
SPEECH_DATA_URL = re.compile(
    r'data:audio/(?:mpeg|ogg|wav|flac);base64,[A-Za-z0-9+/]+={0,2}'
)
MEDIA = re.compile(
    r'/media/(?:(images)/([A-Za-z0-9][A-Za-z0-9_.-]{0,160}\.(?:png|jpe?g|gif|webp))|'
    r'(videos)/([A-Za-z0-9][A-Za-z0-9_.-]{0,160}\.(?:mp4|webm)))'
)
IMAGE_BYTES = 5 << 20
IMAGE_LIMIT = 3
IMAGE_TYPES = {
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'gif': 'image/gif',
    'webp': 'image/webp',
}
SUBMISSION = r'[a-f0-9]{32}'
DIGEST = r'[a-f0-9]{64}'
CHANNEL_IMAGE = rf'dashboard_[0-9]{{8}}_[0-9]{{6}}_[a-f0-9]{{8}}_channels_([01])_({DIGEST})\.(png|jpg|gif|webp)'
STAGED_IMAGE = re.compile(rf'([01])/({CHANNEL_IMAGE})/({DIGEST})')
IMAGE_UPLOAD = re.compile(rf'/media/uploads/({SUBMISSION})/([01])')
IMAGE_INPUT = re.compile(rf'/media/inputs/({SUBMISSION})/({DIGEST})/({CHANNEL_IMAGE})')
FILE_BYTES = 16 << 20
FILE_UPLOAD = re.compile(rf'/media/file-uploads/({SUBMISSION})')
FILE_OUTPUT = re.compile(rf'/media/outputs/({DIGEST})/([^/]+)')
STOCK_UPLOAD = re.compile(r'web-[a-f0-9]{16}-[A-Za-z0-9_.-]{1,120}')
TOPIC_INSTRUCTIONS = 'Topic instructions:\n'
VISION_NOTE = re.compile(
    r"\[The user sent an image(?:~ Here's what I can see| but I couldn't quite see it|"
    r" but something went wrong)[\s\S]*?image_url: ([^\r\n\]]+?)(?: ~)?\](?:\n\n|\Z)"
)
IMAGE_HEADERS = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
}
STAGING = ('cache/images', 'image_cache')
# The stock socket also accepts terminal/editor/provider controls. Route the small
# browser dialect, not the whole operator RPC surface or caller-selected profiles.
RPC = {
    'runtime.describe': set(),
    'topic.list': set(),
    'topic.preview': {'session_id', 'target'},
    'topic.previews': {'targets'},
    'topic.model-options': set(),
    'app.model-default': {'family', 'effort', 'previous'},
    'topic.create': {'title', 'request_id'},
    'topic.delete': {'session_id', 'expected_target'},
    'session.resume': {'session_id', 'omit_messages'},
    'session.events.since': {'session_id', 'last_sequence', 'replay_epoch'},
    'session.transcript': {'session_id', 'order', 'limit', 'cursor'},
    'prompt.submit': {
        'topic_id',
        'expected_target',
        'require_idle',
        'session_id',
        'text',
        'submission_id',
        'images',
        'files',
        'voice_turn',
        'surface',
        'voice_context',
    },
    'prompt.receipt': {'session_id', 'admission_id', 'include_result'},
    'clarify.respond': {
        'topic_id',
        'expected_target',
        'session_id',
        'execution_generation',
        'prompt_id',
        'answer',
    },
    'session.interrupt': {
        'topic_id',
        'expected_target',
        'session_id',
        'execution_generation',
    },
    'session.steer': {
        'topic_id',
        'expected_target',
        'session_id',
        'execution_generation',
        'text',
    },
    'topic.history': {'session_id'},
    'topic.delivery-check': {'session_id', 'target', 'submission_id', 'origin'},
    'topic.read': {'session_id', 'event'},
    'topic.fresh': {'session_id', 'expected_target'},
    'topic.initialize': {'session_id', 'expected_target'},
    'topic.metadata': {'session_id', 'expected_target', 'operation', 'payload'},
}
ACTIVE_BINDING_WRITES = {
    'prompt.submit', 'session.interrupt', 'session.steer', 'clarify.respond'
}
STOCK_STEPS = {
    *RPC, 'model.options', 'session.active_list', 'session.info', 'session.stats',
    'session.create', 'subagent.roster', 'file.attach',
}
HTTP_OPERATIONS = {
    ('GET', '/api/auth/me'): 'identity',
    ('POST', '/api/auth/ws-ticket'): 'ticket',
    ('GET', '/api/scheduled-jobs'): 'scheduled-jobs',
    ('GET', AUDIO_LIVE_STATUS): 'voice-status',
    ('POST', AUDIO_LIVE_SESSION): 'voice-session',
    ('POST', AUDIO_SPEAK): 'voice-speak',
    ('POST', AUDIO_TRANSCRIBE): 'voice-transcribe',
}
HTTP_TRACE = ContextVar('wings_http_trace', default=None)


def http_incident(kind, source='hermes', status=None):
    if context := HTTP_TRACE.get():
        monitor, req, operation, trace, observed = context
        if kind in observed:
            return
        observed.add(kind)
        monitor.server(
            monitor.session_key(req), source, kind, operation, trace,
            monitor.build_version(req.headers.get(BUILD_HEADER)), status=status,
        )


def verified_account(identity):
    parts = [identity.get(k) for k in ('provider', 'org_id', 'user_id')]
    if not parts[-1] or any(p is not None and not isinstance(p, str) for p in parts):
        raise web.HTTPUnauthorized()
    return json.dumps(parts)


PROTOCOL = 'hermes-gateway-v1'
REQUEST_HEADERS = {
    'host',
    'origin',
    'cookie',
    'content-type',
    'range',
    'if-range',
    'accept',
    'sec-fetch-site',
    'sec-fetch-mode',
    'sec-fetch-dest',
}
RESPONSE_HEADERS = {
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'location',
    'content-disposition',
    'set-cookie',
    'www-authenticate',
    'content-security-policy',
    'x-frame-options',
    'retry-after',
    'last-modified',
    'etag',
}


def select_headers(source, allowed):
    # Preserve separate Set-Cookie fields, including rotations and logout deletions.
    return CIMultiDict((k, v) for k, v in source.items() if k.lower() in allowed)


LOCAL = re.compile(r'local-[a-f0-9]{64}')
NATIVE = re.compile(r'topic-[a-f0-9]{32}')
EMPTY = re.compile(r'empty-[a-f0-9]{32}')
MATRIX_CHAT = '-1003793107358'


def valid_label(text, limit):
    return (
        isinstance(text, str)
        and 0 < len(text) <= limit
        and bool(text.strip())
        and not any(
            unicodedata.category(c) in ('Cc', 'Cs')
            or unicodedata.bidirectional(c)
            in ('RLE', 'LRE', 'RLO', 'LRO', 'PDF', 'RLI', 'LRI', 'FSI', 'PDI')
            for c in text
        )
    )


# Bound one pictograph sequence at the proxy; the browser checks RGI emoji.
EMOJI_BASE = (
    r'[©®‼⁉™ℹ↔-↙↩-↪⌚-⌛⌨⏏⏩-⏳⏸-⏺Ⓜ▪-▫▶◀◻-◾☀-➿⤴-⤵⬅-⬇⬛-⬜⭐⭕〰〽㊗㊙'
    r'🀄🃏🅰-🅱🅾-🅿🆎🆑-🆚🈁-🈂🈚🈯🈲-🈺🉐-🉑\U0001f300-\U0001f3fa\U0001f400-\U0001faff]'
    r'\ufe0f?[\U0001f3fb-\U0001f3ff]?'
)
TOPIC_EMOJI = re.compile(
    rf'(?:{EMOJI_BASE}(?:\u200d{EMOJI_BASE})*|[0-9#*]\ufe0f?\u20e3|'
    r'[\U0001f3fb-\U0001f3ff]|[\U0001f1e6-\U0001f1ff]{2}|🏴[\U000e0061-\U000e007a]{2,6}\U000e007f)'
)


def valid_topic_emoji(value):
    return (
        isinstance(value, str)
        and len(value) <= 32
        and (value == '' or TOPIC_EMOJI.fullmatch(value) is not None)
    )


def valid_file_name(name):
    return (
        valid_label(name, 160)
        and name not in ('.', '..')
        and '/' not in name
        and '\\' not in name
    )


def scheduled_jobs(raw, topics):
    from datetime import datetime

    if not isinstance(raw, list):
        raise ValueError('unexpected Hermes job list')

    def destination(value, origin):
        if value == 'local':
            return 'Saved locally'
        platform, _, address = value.partition(':')
        if platform == 'origin':
            platform = origin.get('platform', '')
            if platform == 'local' and isinstance(origin.get('chat_id'), str):
                session = origin['chat_id']
                row = topics.db.execute(
                    '''SELECT title FROM topics WHERE id=?
                    OR id=(SELECT topic FROM segments WHERE segment=?) LIMIT 1''',
                    (session, session),
                ).fetchone()
                return f'Wings · {row[0]}' if row else 'Original Hermes chat'
        if platform == 'telegram':
            chat, _, thread = address.partition(':')
            if value == 'origin':
                chat, thread = str(origin.get('chat_id', '')), str(
                    origin.get('thread_id') or ''
                )
            elif chat == str(origin.get('chat_id', '')) and not thread:
                thread = str(origin.get('thread_id') or '')
            if chat == MATRIX_CHAT and re.fullmatch(r'[0-9]{1,10}', thread or '1'):
                row = topics.db.execute(
                    'SELECT title FROM topics WHERE thread=?', (int(thread or '1'),)
                ).fetchone()
                if row:
                    return f'Telegram · {row[0]}'
            return 'Telegram'
        if platform == 'bot-chat':
            return 'Hermes Bot Chat'
        if platform == 'all':
            return 'All configured destinations'
        if (
            isinstance(platform, str)
            and re.fullmatch(r'[a-z][a-z0-9_-]{0,24}', platform)
            and platform != 'origin'
        ):
            return platform.replace('-', ' ').title()
        return 'Original destination'

    jobs = []
    for job in raw:
        if not isinstance(job, dict) or job.get('hermes_home') != topics.profile:
            continue
        state = job.get('state')
        enabled = job.get('enabled') is True and state not in (
            'completed',
            'cancelled',
            'paused',
        )
        try:
            next_run = (
                datetime.fromisoformat(job.get('next_run_at')).isoformat()
                if enabled
                else None
            )
        except (TypeError, ValueError):
            next_run = None
        origin = job.get('origin')
        origin = origin if isinstance(origin, dict) else {}
        deliver = job.get('deliver')
        targets = (deliver if valid_label(deliver, 1024) else 'local').split(',')
        name, schedule = job.get('name'), job.get('schedule_display')
        jobs.append(
            dict(
                name=name if valid_label(name, 200) else 'Untitled job',
                status=(
                    'Enabled'
                    if enabled
                    else (
                        'Completed'
                        if state == 'completed'
                        else 'Paused' if state == 'paused' else 'Disabled'
                    )
                ),
                schedule=(
                    schedule if valid_label(schedule, 160) else 'Schedule unavailable'
                ),
                nextRun=next_run,
                destinations=list(
                    dict.fromkeys(destination(t.strip(), origin) for t in targets)
                ),
            )
        )
    return jobs


class Refusal(Exception):
    def __init__(self, reason):
        self.error = {
            'code': -32001,
            'message': reason.replace('_', ' '),
            'data': {'reason': reason},
        }


def valid_model_settings(payload):
    return (
        isinstance(payload, dict)
        and payload.keys() == {'family', 'effort', 'previous'}
        and isinstance(payload['previous'], list)
        and len(payload['previous']) == 2
        and all(
            isinstance(value, str) and len(value) <= 24
            for value in (payload['family'], payload['effort'], *payload['previous'])
        )
        and (payload['family'] or not payload['effort'])
    )


# Native provider slugs and model names from stock Hermes. Persist the family,
# not the SKU: stock catalog ordering chooses the first available match.
EXTRA_MODEL_FAMILIES = {
    'gemini': (
        'Gemini',
        re.compile(
            r'gemini-\d+(?:\.\d+)*(?:-(pro|flash-lite|flash|neon|hydrogen|carbon|argon))(?:-preview(?:-\d{2}-\d{2})?)?'
        ),
    ),
    'deepseek': (
        'DeepSeek',
        re.compile(r'deepseek-(?:v\d+(?:\.\d+)*-)?(pro|flash)(?:-\d{4})?'),
    ),
    'xai': ('xAI', re.compile(r'(grok)-\d+(?:\.\d+)+')),
}


def model_families(inventory):
    # Use the stock runtime's mappings, not the Webapp's generic effort ladder.
    # These functions map model IDs to wire settings; neither reads credentials.
    from agent.anthropic_adapter import _thinking_kwargs
    from agent.reasoning_effort import codex_supported_efforts

    families = {}
    for row in inventory['providers']:
        provider = row.get('slug')
        if row.get('authenticated') is not True:
            continue
        if row.get('is_user_defined'):
            continue
        extra = EXTRA_MODEL_FAMILIES.get(provider)
        if not extra and provider not in ('openai-codex', 'anthropic'):
            continue
        unavailable = set(row.get('unavailable_models') or [])
        for model in row.get('models', []):
            if model in unavailable:
                continue
            if provider == 'openai-codex':
                match = re.fullmatch(
                    r'gpt-\d+(?:\.\d+)*(?:-(astra|sol|terra|luna))?', model
                )
                family = (match[1] or 'gpt') if match else None
                brand = 'Codex'
            elif provider == 'anthropic':
                match = re.fullmatch(
                    r'claude-(opus|sonnet|haiku|fable|mythos)(?:-[0-9][0-9.-]*)?(?:-latest)?',
                    model,
                )
                family = match[1] if match else None
                brand = 'Claude'
            else:
                brand, pattern = extra
                match = pattern.fullmatch(model)
                family = f'{provider}-{match[1]}' if match else None
            if not family or family in families:
                continue
            levels = []
            if (
                not extra
                and (row.get('capabilities') or {}).get(model, {}).get('reasoning')
                is not False
            ):
                if provider == 'openai-codex':
                    levels = list(codex_supported_efforts(model))
                else:
                    wire_settings = []
                    for level in ('none', 'low', 'medium', 'high', 'xhigh', 'max'):
                        wire = _thinking_kwargs(
                            {'enabled': level != 'none', 'effort': level}, model, 16384
                        )
                        if wire and (
                            level != 'none'
                            or wire.get('thinking', {}).get('type') == 'disabled'
                        ):
                            if (
                                level == 'xhigh'
                                and wire.get('output_config', {}).get('effort') == 'max'
                            ):
                                continue  # Show the actual level, not an alias for Max.
                            if wire not in wire_settings:
                                wire_settings.append(wire)
                                levels.append(level)
            label = (
                match[1].title()
                if extra
                else family.upper() if family == 'gpt' else family.title()
            )
            families[family] = {
                'label': label,
                'brand': brand,
                'model': model,
                'provider': provider,
                'levels': levels,
            }
    return families


def image_matches(mime, data):
    if mime == 'image/jpeg':
        return data.startswith(b'\xff\xd8\xff')
    if mime == 'image/png':
        return data.startswith(b'\x89PNG\r\n\x1a\n')
    if mime == 'image/gif':
        return data.startswith((b'GIF87a', b'GIF89a'))
    return mime == 'image/webp' and data.startswith(b'RIFF') and data[8:12] == b'WEBP'


def output_image_type(name):
    extension = Path(name).suffix.lower()
    return IMAGE_TYPES.get('jpg' if extension == '.jpeg' else extension[1:])


class ImageAttachments:
    """Stock owns bytes, staging and admission. The proxy only issues scoped references."""

    def __init__(self, profile, key):
        self.profile, self.key = profile, key
        self.retained = profile / 'cache/documents/native-inputs'
        self.path = re.compile(
            re.escape(str(self.retained)) + rf'/({DIGEST})/({CHANNEL_IMAGE})'
        )

    def sign(self, value):
        return hmac.digest(self.key, value.encode('ascii'), 'sha256').hex()

    def admission(self, uploads, submission, caption):
        if (
            not isinstance(submission, str)
            or not re.fullmatch(SUBMISSION, submission)
            or not isinstance(uploads, list)
            or not 1 <= len(uploads) <= IMAGE_LIMIT
        ):
            raise Refusal('invalid_images')
        attachments = []
        for upload in uploads:
            match = STAGED_IMAGE.fullmatch(upload) if isinstance(upload, str) else None
            if not match:
                raise Refusal('invalid_images')
            layout, name, flag, _, ext, mac = match.groups()
            if flag != caption or not hmac.compare_digest(
                mac, self.sign(f'stage:{submission}:{layout}/{name}')
            ):
                raise Refusal('invalid_images')
            attachments.append(
                {
                    'path': str(self.profile / STAGING[int(layout)] / name),
                    'mime': IMAGE_TYPES[ext],
                }
            )
        return attachments

    async def upload_file(self, req, client, upstream, headers, submission):
        length = req.content_length
        name = unquote(req.headers.get('X-Attachment-Name', ''))
        if not valid_file_name(name):
            raise web.HTTPBadRequest()
        if not length or 'Content-Encoding' in req.headers:
            raise web.HTTPBadRequest()
        if length > FILE_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=FILE_BYTES, actual_size=length)
        # Stock owns the upload spool. Forward only one bounded part, never the browser's multipart fields.
        body = MultipartWriter('form-data')
        part = body.append_payload(
            AsyncIterablePayload(req.content.iter_chunked(64 << 10))
        )
        stock_name = re.sub(r'[^A-Za-z0-9_.-]', '-', name)
        part.set_content_disposition('form-data', name='file', filename=stock_name)
        headers = CIMultiDict(headers)
        headers.popall('Content-Type', None)
        async with client.post(
            upstream + '/api/chat/file-upload',
            headers=headers,
            data=body,
            allow_redirects=False,
            timeout=ClientTimeout(total=55),
        ) as stock:
            if stock.status in (400, 401, 403, 413, 415):
                return web.Response(status=stock.status, headers=IMAGE_HEADERS)
            if stock.status != 200:
                raise web.HTTPBadGateway()
            result = await stock.json()
        staged = result.get('staged_upload') if isinstance(result, dict) else None
        if (
            not isinstance(staged, dict)
            or staged.keys() != {'path', 'profile_home', 'install_id'}
            or staged['profile_home'] != str(self.profile)
            or not valid_label(staged['install_id'], 128)
            or not isinstance(staged['path'], str)
        ):
            raise web.HTTPBadGateway()
        path = Path(staged['path'])
        if (
            path.parent != self.profile / 'uploads'
            or not STOCK_UPLOAD.fullmatch(path.name)
            or result.get('size') != length
        ):
            raise web.HTTPBadGateway()
        value = base64.urlsafe_b64encode(
            json.dumps([staged, name], ensure_ascii=True).encode()
        ).decode()
        return web.json_response(
            {'upload': value + '.' + self.sign(f'file-stage:{submission}:{value}')},
            headers=IMAGE_HEADERS,
        )

    def file_admission(self, uploads, submission, remaining):
        if (
            not isinstance(submission, str)
            or not re.fullmatch(SUBMISSION, submission)
            or not isinstance(uploads, list)
            or not 1 <= len(uploads) <= remaining
        ):
            raise Refusal('invalid_files')
        files = []
        for token in uploads:
            if not isinstance(token, str) or not re.fullmatch(
                rf'[A-Za-z0-9_=-]{{1,4096}}\.{DIGEST}', token
            ):
                raise Refusal('invalid_files')
            value, mac = token.split('.')
            if not hmac.compare_digest(
                mac, self.sign(f'file-stage:{submission}:{value}')
            ):
                raise Refusal('invalid_files')
            staged, name = json.loads(base64.urlsafe_b64decode(value))
            files.append((staged, name))
        return files

    def output_files(self, receipt, session, admission):
        result = receipt.get('result')
        if isinstance(result, dict):
            result.pop('channel_files', None)
        reference = receipt.get('ref')
        if (
            receipt.get('status') != 'terminal'
            or receipt.get('outcome') != 'completed'
            or receipt.get('admission_id') != admission
            or not isinstance(reference, dict)
            or reference.get('session_id') != session
            or reference.get('profile_id') != str(self.profile)
            or not isinstance(result, dict)
            or result.get('session_id') != session
        ):
            return
        proof, reply = result.get('persisted_turn'), result.get('final_response')
        if not isinstance(proof, dict) or not isinstance(reply, str):
            return
        user, final, rows = (
            proof.get('user_row_id'),
            proof.get('final_assistant_row_id'),
            proof.get('row_ids'),
        )
        # Stock's completeness flag covers the whole turn, not the exact committed reply.
        if (
            type(user) is not int
            or type(final) is not int
            or not 0 < user < final
            or not isinstance(rows, list)
            or not rows
            or rows[0] != user
            or rows[-1] != final
        ):
            return
        prefix = str(self.profile / 'cache/generated/files') + '/'
        files = {}
        for match in re.finditer(r'^MEDIA:[ \t]*([^\r\n]+)', reply, re.M):
            path = match[1].rstrip()
            if path.startswith(prefix) and valid_file_name(name := path[len(prefix) :]):
                encoded = quote(name, safe='')
                files[name] = {
                    'name': name,
                    'type': output_image_type(name) or 'application/octet-stream',
                    'url': f'/media/outputs/{self.sign(f"output:{encoded}")}/{encoded}',
                }
                if len(files) == 32:
                    break
        result['channel_files'] = list(files.values())

    async def upload(self, req, client, upstream, headers, submission, caption):
        mime = req.headers.get('Content-Type')
        if mime not in IMAGE_TYPES.values() or 'Content-Encoding' in req.headers:
            raise web.HTTPUnsupportedMediaType()
        length = req.content_length
        if length is None or length <= 0:
            raise web.HTTPBadRequest()
        if length > IMAGE_BYTES:
            raise web.HTTPRequestEntityTooLarge(
                max_size=IMAGE_BYTES, actual_size=length
            )
        try:
            async with asyncio.timeout(15):
                data = await req.content.readexactly(length)
        except asyncio.IncompleteReadError:
            raise web.HTTPBadRequest() from None
        if not image_matches(mime, data):
            raise web.HTTPUnsupportedMediaType()
        digest = hashlib.sha256(data).hexdigest()
        stem = (
            f'channels_{caption}_{self.sign(f"input:{submission}:{caption}:{digest}")}'
        )
        payload = {
            'data_url': 'data:'
            + mime
            + ';base64,'
            + base64.b64encode(data).decode('ascii'),
            'filename': stem,
        }
        headers = CIMultiDict(headers)
        headers['Content-Type'] = 'application/json'
        async with client.post(
            upstream + '/api/chat/image-upload',
            headers=headers,
            json=payload,
            allow_redirects=False,
        ) as stock:
            if stock.status in (401, 403):
                return web.Response(status=stock.status, headers=IMAGE_HEADERS)
            if stock.status != 200:
                raise web.HTTPBadGateway()
            result = await stock.json()
        if not isinstance(result, dict):
            raise web.HTTPBadGateway()
        name = result.get('name')
        match = re.fullmatch(CHANNEL_IMAGE, name) if isinstance(name, str) else None
        if (
            result.get('ok') is not True
            or not match
            or not name.endswith(f'_{stem}.{match[3]}')
            or IMAGE_TYPES[match[3]] != mime
            or result.get('bytes') != length
            or result.get('mime_type') != mime
        ):
            raise web.HTTPBadGateway()
        for index, directory in enumerate(STAGING):
            if result.get('path') == str(self.profile / directory / name):
                value = f'{index}/{name}'
                mac = self.sign(f'stage:{submission}:{value}')
                return web.json_response(
                    {'upload': f'{value}/{mac}'}, headers=IMAGE_HEADERS
                )
        raise web.HTTPBadGateway()

    def input_valid(self, submission, digest, flag, mac):
        return hmac.compare_digest(
            mac, self.sign(f'input:{submission}:{flag}:{digest}')
        )

    def project(self, result):
        """Show only stock user-row references to bytes staged by Channels for that submission."""
        for row in result['rows']:
            row.pop('channel_images', None)
            if (
                row.get('role') != 'user'
                or row.get('row_kind') != 'message'
                or row.get('truncated')
            ):
                continue
            metadata = row.get('display_metadata')
            submission = (
                metadata.get('submission_id') if isinstance(metadata, dict) else None
            )
            raw = row.get('text')
            if (
                not isinstance(submission, str)
                or not re.fullmatch(SUBMISSION, submission)
                or not isinstance(raw, str)
            ):
                continue

            def ref(path):
                m = self.path.fullmatch(path)
                if m and self.input_valid(submission, m[1], m[3], m[4]):
                    return m
                return None

            paths = []
            # Native vision: the stock projection keeps either @image lines or the
            # native hint suffix and one [screenshot] stand-in per stored image.
            if not any(
                tag in raw
                for tag in (
                    '@image:',
                    '[Image attached at: ',
                    '[The user sent an image',
                )
            ):
                continue
            lines = raw.split('\n')
            end = len(lines)
            while end and lines[end - 1] == '[screenshot]':
                end -= 1
            screenshots = len(lines) - end
            while end and len(paths) <= IMAGE_LIMIT:
                line = lines[end - 1]
                if line.startswith('@image:'):
                    path = line[7:]
                    if len(path) > 1 and path[0] in '`"\'' and path[-1] == path[0]:
                        path = path[1:-1]
                elif line.startswith('[Image attached at: ') and line.endswith(']'):
                    path = line[20:-1]
                else:
                    break
                match = ref(path)
                if not match:
                    break
                paths.append(match)
                end -= 1
            if paths and screenshots in (0, len(paths)):
                paths.reverse()
                caption = '\n'.join(lines[:end]).rstrip('\n')
            else:
                # Stock's text-mode vision prepends descriptions instead of native parts.
                paths, caption = [], raw
                while len(paths) <= IMAGE_LIMIT and (
                    note := VISION_NOTE.match(caption)
                ):
                    match = ref(note[1])
                    if not match:
                        break
                    paths.append(match)
                    caption = caption[note.end() :]
            if 1 <= len(paths) <= IMAGE_LIMIT and all(
                m[3] == paths[0][3] for m in paths
            ):
                row['text'] = caption if paths[0][3] == '1' else ''
                row['channel_images'] = [
                    {
                        'url': f'/media/inputs/{submission}/{m[1]}/{m[2]}',
                        'name': f'Attached image {i}',
                        'type': IMAGE_TYPES[m[5]],
                    }
                    for i, m in enumerate(paths, 1)
                ]

    async def read(
        self, client, upstream, headers, submission, digest, name, flag, mac, ext
    ):
        if not self.input_valid(submission, digest, flag, mac):
            raise web.HTTPNotFound()
        path = str(self.retained / digest / name)
        async with client.get(
            upstream + '/api/media',
            params={'path': path},
            headers=headers,
            allow_redirects=False,
        ) as stock:
            if stock.status in (401, 403, 404):
                return web.Response(status=stock.status, headers=IMAGE_HEADERS)
            if (
                stock.status != 200
                or not 0
                < (stock.content_length or 0)
                <= ((IMAGE_BYTES + 2) // 3) * 4 + 128
            ):
                raise web.HTTPBadGateway()
            body = await stock.json()
        mime = IMAGE_TYPES[ext]
        prefix = f'data:{mime};base64,'
        payload = body.get('data_url') if isinstance(body, dict) else None
        if not isinstance(payload, str) or not payload.startswith(prefix):
            raise web.HTTPBadGateway()
        try:
            raw = base64.b64decode(payload[len(prefix) :], validate=True)
        except binascii.Error:
            raise web.HTTPBadGateway() from None
        if (
            not 0 < len(raw) <= IMAGE_BYTES
            or not image_matches(mime, raw)
            or hashlib.sha256(raw).hexdigest() != digest
        ):
            raise web.HTTPBadGateway()
        return web.Response(body=raw, content_type=mime, headers=IMAGE_HEADERS)


class MatrixIndex:
    """Read only the atomically published, restricted index; never open a Hermes store here."""

    def __init__(self, path, profile):
        self.profile = profile
        self.path = path
        self.stamp = None
        self.generated = 0
        self.local = frozenset()
        self.pins = frozenset()
        self.recent = {}
        self.rows = {}
        self.cron = ()
        self.replies = ()
        self.media_candidates = {}

    def refresh(self):
        if self.path is None:
            return False
        try:
            info = self.path.stat()
            stamp = (info.st_ino, info.st_mtime_ns)
            if stamp != self.stamp:
                if info.st_size > 1 << 20:
                    return False
                data = json.loads(self.path.read_bytes())
                if (
                    data['version'] != 2
                    or data['chat_id'] != MATRIX_CHAT
                    or data['profile_id'] != self.profile
                    or not isinstance(data['local'], list)
                    or not isinstance(data['topics'], list)
                ):
                    return False
                local = frozenset(data['local'])
                if not all(LOCAL.fullmatch(sid) for sid in local):
                    return False
                pins = frozenset(data.get('pins', ()))
                if not pins <= local:
                    return False
                recent = data.get('recent', {})
                if (
                    not isinstance(recent, dict)
                    or not recent.keys() <= local
                    or not all(
                        type(t) in (int, float) and t >= 0 for t in recent.values()
                    )
                ):
                    return False
                rows = {}
                for row in data['topics']:
                    thread, name = row['thread'], row['name']
                    if (
                        row.keys() != {'thread', 'name'}
                        or type(thread) is not int
                        or not 0 < thread < 2**31
                        or thread in rows
                        or not valid_label(name, 256)
                    ):
                        return False
                    # channel_directory._session_entry_name emits "<chat> / topic <id>"
                    # when the actual topic name is unknown. Aliases can be plain names.
                    label = name.removeprefix('The Matrix / ').strip()
                    generic = (
                        name.rsplit(' / ', 1)[-1].strip().casefold()
                        == f'topic {thread}'
                    )
                    rows[thread] = (
                        (f'Topic {thread}', 'fallback')
                        if not label or generic
                        else (label, 'directory')
                    )
                cron = data.get('cron', [])
                if (
                    not isinstance(cron, list)
                    or len(cron) > 512
                    or not all(
                        isinstance(row, list)
                        and len(row) == 3
                        and isinstance(row[0], str)
                        and LOCAL.fullmatch(row[0])
                        and isinstance(row[1], str)
                        and re.fullmatch(SUBMISSION, row[1])
                        and type(row[2]) in (float, int)
                        and 0 <= row[2] < float('inf')
                        for row in cron
                    )
                ):
                    return False
                replies = data.get('replies', [])
                if (
                    not isinstance(replies, list)
                    or len(replies) > 512
                    or not all(
                        isinstance(row, list)
                        and len(row) == 3
                        and isinstance(row[0], str)
                        and LOCAL.fullmatch(row[0])
                        and isinstance(row[1], str)
                        and re.fullmatch(r'reply:[1-9][0-9]{0,18}', row[1])
                        and type(row[2]) in (float, int)
                        for row in replies
                    )
                ):
                    return False
                candidates = data.get('media_candidates', [])
                media = {}
                identities = set()
                if not isinstance(candidates, list) or len(candidates) > 512:
                    return False
                for candidate in candidates:
                    if (
                        not isinstance(candidate, list) or len(candidate) != 4
                        or not isinstance(candidate[0], str)
                        or not LOCAL.fullmatch(candidate[0])
                        or not isinstance(candidate[1], str)
                        or not re.fullmatch(SUBMISSION, candidate[1])
                        or type(candidate[2]) is not int
                        or type(candidate[3]) is not int
                        or not 0 < candidate[2] < candidate[3] < 2**53
                        or candidate[1] in identities
                    ):
                        return False
                    sid, admission, user, final = candidate
                    session = media.setdefault(sid, {})
                    if user in session:
                        return False
                    identities.add(admission)
                    session[user] = (admission, final)
                self.generated = float(data['generated_at'])
                self.cron, self.replies = cron, replies
                self.media_candidates = media
                self.pins = pins
                self.recent = recent
                self.stamp, self.local, self.rows = stamp, local, rows
            return 0 <= time.time() - self.generated < 150
        except (OSError, KeyError, ValueError, TypeError, RecursionError):
            return False


def unread_summary(events):
    return dict(
        unread=events[-1][0] if events else None,
        unread_count=sum(count for _, count in events),
        unread_events=[event for event, _ in events],
        unread_legacy=next((event for event, count in events if count > 1), None),
    )


class Topics:
    """Private metadata and links, never message content. Stock owns every execution."""

    def __init__(self, path, matrix, profile):
        self.profile = str(profile)
        self.matrix = MatrixIndex(matrix, self.profile)
        self.imported_stamp = None
        path = Path(path).resolve()
        os.close(os.open(path, os.O_RDWR | os.O_CREAT, 0o600))
        # One serving proxy per registry. Lock a sidecar: on macOS, flock on the
        # database file itself conflicts with SQLite's own fcntl locks.
        self.file = os.fdopen(
            os.open(f'{path}.lock', os.O_RDWR | os.O_CREAT, 0o600), 'r+b'
        )
        try:
            fcntl.flock(self.file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.file.close()
            raise
        self.db = sqlite3.connect(path)
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS segments (
                topic TEXT NOT NULL, segment TEXT NOT NULL UNIQUE, recent REAL NOT NULL
            );
            CREATE INDEX IF NOT EXISTS topic_segments ON segments(topic);
            CREATE TABLE IF NOT EXISTS web_roots (id TEXT PRIMARY KEY, created REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS picker_updates (id TEXT PRIMARY KEY, pinned INTEGER, pin_time REAL, recent REAL);
            CREATE TABLE IF NOT EXISTS registry_owner (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), profile TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS image_authority (
                singleton INTEGER PRIMARY KEY CHECK(singleton=1), secret BLOB NOT NULL CHECK(length(secret)=32)
            );
            CREATE TABLE IF NOT EXISTS native_topics (
                id TEXT PRIMARY KEY NOT NULL, chat_id TEXT NOT NULL, thread INTEGER NOT NULL,
                title TEXT NOT NULL, name_source TEXT NOT NULL CHECK(name_source IN ('fallback','directory','custom')),
                pinned INTEGER NOT NULL DEFAULT 0, recent REAL NOT NULL DEFAULT 0, empty_target TEXT NOT NULL,
                UNIQUE(chat_id, thread)
            );
            CREATE TABLE IF NOT EXISTS topic_instructions (topic TEXT PRIMARY KEY, text TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS topic_emoji (topic TEXT PRIMARY KEY, emoji TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS topic_models (
                topic TEXT PRIMARY KEY, family TEXT NOT NULL, effort TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS file_inputs (
                session TEXT NOT NULL, submission TEXT NOT NULL, refs TEXT NOT NULL,
                PRIMARY KEY(session, submission)
            );
            CREATE TABLE IF NOT EXISTS image_guidance_submissions (
                topic TEXT NOT NULL, session TEXT NOT NULL, submission TEXT NOT NULL, note TEXT,
                PRIMARY KEY(topic, session, submission)
            );
            CREATE TABLE IF NOT EXISTS retired_delivery_origins (
                origin TEXT PRIMARY KEY NOT NULL, retired REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS topic_instruction_submissions (
                topic TEXT NOT NULL, session TEXT NOT NULL, submission TEXT NOT NULL,
                body_offset INTEGER NOT NULL, wrapped_length INTEGER NOT NULL,
                wrapped_digest BLOB NOT NULL,
                PRIMARY KEY(topic, session, submission)
            );
            CREATE TABLE IF NOT EXISTS topics (
                id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, name_source TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0, recent REAL NOT NULL, empty_target TEXT NOT NULL,
                thread INTEGER UNIQUE, create_request TEXT UNIQUE
            );
            CREATE TABLE IF NOT EXISTS deleted_topics (
                id TEXT PRIMARY KEY NOT NULL, thread INTEGER UNIQUE, create_request TEXT UNIQUE
            );
            CREATE TABLE IF NOT EXISTS scheduled_unread (
                topic TEXT PRIMARY KEY, event TEXT NOT NULL, stamp REAL NOT NULL, seen INTEGER NOT NULL,
                unread_count INTEGER NOT NULL DEFAULT 1
            );
        ''')
        with self.db:
            if not any(
                column[1] == 'unread_count'
                for column in self.db.execute('PRAGMA table_info(scheduled_unread)')
            ):
                # Legacy aggregates have no predecessor identities.
                self.db.execute(
                    'ALTER TABLE scheduled_unread ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 1'
                )
            self.db.execute(
                'INSERT OR IGNORE INTO registry_owner VALUES(1,?)', (self.profile,)
            )
            if self.db.execute(
                'SELECT profile FROM registry_owner WHERE singleton=1'
            ).fetchone() != (self.profile,):
                raise ValueError('topic registry belongs to another profile')
            self.db.execute('''
                INSERT OR IGNORE INTO topics(id,title,name_source,pinned,recent,empty_target,thread)
                SELECT id,title,name_source,pinned,recent,empty_target,thread FROM native_topics
                WHERE id NOT IN (SELECT id FROM deleted_topics)
                  AND thread NOT IN (SELECT thread FROM deleted_topics WHERE thread IS NOT NULL)
            ''')
            self.install_unread_bridge()
            self.db.execute('''
                CREATE INDEX IF NOT EXISTS topic_activity
                ON topic_unread_events(topic,stamp DESC,event DESC)
            ''')
            key = self.db.execute(
                'SELECT secret FROM image_authority WHERE singleton=1'
            ).fetchone()
            if key is None:
                key = (secrets.token_bytes(32),)
                self.db.execute('INSERT INTO image_authority VALUES(1,?)', key)
        self.images = ImageAttachments(profile, key[0])
        self.unread_changes = set()
        self.refresh()
        self.lock = asyncio.Lock()
        self.delivery_origin = uuid4().hex
        self.retiring = False
        self.peers = set()
        self.reply_checks = {}  # (session, admission) -> whether the check is in flight

    def install_unread_bridge(self):
        # Installed in the registry transaction: only the first upgrade copies
        # aggregates. From then on scheduled_unread is the old app's view/write path.
        if self.db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='topic_unread_events'"
        ).fetchone():
            return
        self.db.execute('''
            CREATE TABLE topic_unread_events (
                topic TEXT NOT NULL, event TEXT NOT NULL, stamp REAL NOT NULL,
                seen INTEGER NOT NULL, unread_count INTEGER NOT NULL DEFAULT 1,
                legacy INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(topic,event)
            )
        ''')
        self.db.execute('''
            INSERT INTO topic_unread_events
            SELECT u.topic,u.event,u.stamp,u.seen,u.unread_count,1
            FROM scheduled_unread u JOIN topics t ON t.id=u.topic
        ''')
        self.db.execute('''
            CREATE INDEX pending_topic_unread
                ON topic_unread_events(topic,stamp,event) WHERE seen=0
        ''')
        self.db.execute('''
            CREATE UNIQUE INDEX legacy_topic_unread ON topic_unread_events(topic) WHERE legacy=1
        ''')
        self.db.execute('''
            CREATE TRIGGER unread_skip_known BEFORE INSERT ON scheduled_unread
            WHEN NEW.seen=0 AND EXISTS (
                SELECT 1 FROM topic_unread_events
                WHERE topic=NEW.topic AND (event=NEW.event
                    OR legacy=1 AND (stamp,event)>=(NEW.stamp,NEW.event))
            )
            BEGIN SELECT RAISE(IGNORE); END
        ''')
        for action, change in (
            ('INSERT', ''),
            ('UPDATE OF event', 'AND NEW.event!=OLD.event'),
        ):
            self.db.execute(f'''
                CREATE TRIGGER unread_capture_{action.split()[0].lower()}
                AFTER {action} ON scheduled_unread
                WHEN NEW.seen=0 {change}
                BEGIN
                    INSERT INTO topic_unread_events(topic,event,stamp,seen)
                    VALUES(NEW.topic,NEW.event,NEW.stamp,0)
                    ON CONFLICT(topic,event) DO NOTHING;
                END
            ''')
        self.db.execute('''
            CREATE TRIGGER unread_capture_read AFTER UPDATE OF seen ON scheduled_unread
            WHEN OLD.seen=0 AND NEW.seen=1 AND OLD.event=NEW.event
            BEGIN
                UPDATE topic_unread_events SET seen=1 WHERE topic=NEW.topic AND seen=0;
            END
        ''')
        self.db.execute('''
            CREATE TRIGGER unread_capture_delete AFTER DELETE ON topics
            BEGIN
                DELETE FROM topic_unread_events WHERE topic=OLD.id;
                DELETE FROM scheduled_unread WHERE topic=OLD.id;
            END
        ''')

    def refresh(self):
        index = self.matrix
        if not index.refresh():
            return False
        if index.stamp != self.imported_stamp:
            with self.db:
                self.db.executemany(
                    '''
                    INSERT INTO topics(id,thread,title,name_source,empty_target,recent)
                    SELECT 'topic-'||lower(hex(randomblob(16))), ?, ?, ?, 'empty-'||lower(hex(randomblob(16))), 0
                    WHERE NOT EXISTS (SELECT 1 FROM deleted_topics WHERE thread=?)
                    ON CONFLICT(thread) DO UPDATE SET title=excluded.title,name_source=excluded.name_source
                    WHERE name_source!='custom' AND (title!=excluded.title OR name_source!=excluded.name_source)
                ''',
                    (
                        (thread, title, source, thread)
                        for thread, (title, source) in index.rows.items()
                    ),
                )
                changed = set()
                for sid, event, stamp in (*index.cron, *index.replies):
                    root = self.store_unread(sid, event, stamp)
                    if root:
                        if not event.startswith('reply:'):
                            self.db.execute(
                                'UPDATE topics SET recent=? WHERE id=? AND recent<?',
                                (stamp, root, stamp),
                            )
                        changed.add(root)
                for root in changed:
                    self.mirror_unread(root)
                self.unread_changes.update(changed)
            self.imported_stamp = index.stamp
        return True

    def store_unread(self, sid, event, stamp, *, seen=False):
        row = self.db.execute(
            '''
            INSERT INTO topic_unread_events(topic,event,stamp,seen)
            SELECT t.id, ?, ?, ? FROM topics t
            LEFT JOIN topic_unread_events old ON old.topic=t.id AND old.legacy=1
            WHERE t.id=coalesce((SELECT topic FROM segments WHERE segment=?),?)
                AND (old.topic IS NULL OR (?,?)>(old.stamp,old.event))
            ON CONFLICT(topic,event) DO UPDATE SET seen=1
                WHERE excluded.seen=1 AND topic_unread_events.seen=0
                    AND topic_unread_events.legacy=0
            RETURNING topic
            ''',
            (event, stamp, seen, sid, sid, stamp, event),
        ).fetchone()
        return row[0] if row else None

    def mirror_unread(self, root):
        latest = self.db.execute('''
            SELECT event,stamp,SUM(unread_count) OVER ()
            FROM topic_unread_events WHERE topic=? AND seen=0
            ORDER BY stamp DESC,event DESC LIMIT 1
        ''', (root,)).fetchone()
        if latest is None:
            self.db.execute(
                'UPDATE scheduled_unread SET seen=1 WHERE topic=? AND seen=0', (root,)
            )
            return
        # A new shadow row starts seen so the old writer's insert trigger does
        # not mistake the mirror for a new projection. Both writes are atomic.
        self.db.execute('''
            INSERT INTO scheduled_unread(topic,event,stamp,unread_count,seen)
            VALUES(?,?,?,?,1) ON CONFLICT(topic) DO NOTHING
        ''', (root, *latest))
        self.db.execute('''
            UPDATE scheduled_unread SET event=?,stamp=?,unread_count=?,seen=0 WHERE topic=?
        ''', (*latest, root))

    def unread_events(self):
        # A legacy aggregate retains only its latest identity. Treat it as a
        # single batch for acknowledgement without guessing its predecessors.
        groups = {}
        for root, event, count, _ in self.db.execute('''
            SELECT topic,event,unread_count,stamp FROM topic_unread_events
            WHERE seen=0 ORDER BY topic,stamp,event
        '''):
            groups.setdefault(root, []).append((event, count))
        return groups

    def rows(self, running=frozenset()):
        unread = self.unread_events()
        return [
            dict(
                session_id=root,
                title=title,
                name_source=source,
                pinned=bool(pin),
                last_active_at=recent,
                activity_event=event,
                activity_at=max(recent, stamp or 0),
                **unread_summary(unread.get(root, ())),
                instructions=instructions,
                model_family=family,
                reasoning_effort=effort,
                emoji=emoji,
                history_target=target,
                running=target in running,
            )
            for root, title, source, pin, recent, instructions, family, effort, emoji, target, event, stamp in self.db.execute(
                '''
                    SELECT id,title,name_source,pinned,MAX(recent,COALESCE(
                        (SELECT MAX(s.recent) FROM segments s WHERE s.topic=t.id),0)),
                        COALESCE(i.text,''),
                        COALESCE(m.family,''), COALESCE(m.effort,''), COALESCE(e.emoji,''),
                        COALESCE((SELECT s.segment FROM segments s WHERE s.topic=t.id ORDER BY s.rowid DESC LIMIT 1),
                                 t.empty_target), a.event, a.stamp
                    FROM topics t
                    LEFT JOIN topic_instructions i ON i.topic=t.id
                    LEFT JOIN topic_models m ON m.topic=t.id
                    LEFT JOIN topic_emoji e ON e.topic=t.id
                    -- A read acknowledgement must not roll activity back.
                    LEFT JOIN topic_unread_events a ON a.rowid=(
                        SELECT rowid FROM topic_unread_events
                        WHERE topic=t.id ORDER BY stamp DESC,event DESC LIMIT 1
                    )
                '''
            )
        ]

    def unread_count(self):
        self.refresh()
        return self.db.execute('''
            SELECT COALESCE(SUM(unread_count),0) FROM topic_unread_events WHERE seen=0
        ''').fetchone()[0]

    async def mark_read(self, root, event, *, exact=False):
        if not isinstance(event, str) or not re.fullmatch(
            r'(?:[a-f0-9]{32}|reply:[1-9][0-9]{0,18})', event
        ):
            raise ValueError('invalid unread event')
        self.refresh()
        with self.db:
            if exact:
                updated = self.db.execute(
                    'UPDATE topic_unread_events SET seen=1 WHERE topic=? AND event=? AND seen=0',
                    (root, event),
                ).rowcount
            else:
                latest = self.db.execute(
                    '''
                    SELECT event FROM scheduled_unread WHERE topic=? AND seen=0
                    ''',
                    (root,),
                ).fetchone()
                if not latest or latest[0] != event:
                    return
                updated = self.db.execute(
                    'UPDATE topic_unread_events SET seen=1 WHERE topic=? AND seen=0',
                    (root,),
                ).rowcount
            if updated:
                self.mirror_unread(root)
        if updated:
            await self.changed(root, read_ack=True)

    def create(self, title, request):
        with self.db:
            if self.db.execute(
                'SELECT 1 FROM deleted_topics WHERE create_request=?', (request,)
            ).fetchone():
                raise Refusal('topic_not_listed')
            self.db.execute(
                '''
                INSERT INTO topics(id,title,name_source,recent,empty_target,create_request)
                VALUES(?,?,'custom',?,?,?) ON CONFLICT(create_request) DO NOTHING
            ''',
                (
                    'topic-' + secrets.token_hex(16),
                    title,
                    time.time(),
                    'empty-' + secrets.token_hex(16),
                    request,
                ),
            )
        root, title, pinned, recent = self.db.execute(
            'SELECT id,title,pinned,recent FROM topics WHERE create_request=?',
            (request,),
        ).fetchone()
        return dict(
            session_id=root, title=title, pinned=bool(pinned), last_active_at=recent
        )

    def delete(self, root):
        try:
            with self.db:
                self.db.execute(
                    'INSERT INTO deleted_topics SELECT id,thread,create_request FROM topics WHERE id=?',
                    (root,),
                )
                for table in (
                    'segments',
                    'topic_instructions',
                    'topic_models',
                    'topic_emoji',
                    'image_guidance_submissions',
                    'topic_instruction_submissions',
                ):
                    self.db.execute(f'DELETE FROM {table} WHERE topic=?', (root,))
                for table in ('topics', 'native_topics', 'web_roots', 'picker_updates'):
                    self.db.execute(f'DELETE FROM {table} WHERE id=?', (root,))
        except sqlite3.Error as exc:
            raise Refusal('topic_delete_failed') from exc
        self.unread_changes.discard(root)

    def history(self, root):
        segments = [] if NATIVE.fullmatch(root) else [root]
        segments.extend(
            r[0]
            for r in self.db.execute(
                'SELECT segment FROM segments WHERE topic=? ORDER BY rowid', (root,)
            )
        )
        return segments

    def current(self, root):
        row = self.db.execute(
            'SELECT segment FROM segments WHERE topic=? ORDER BY rowid DESC LIMIT 1',
            (root,),
        ).fetchone()
        if row:
            return row[0]
        row = self.db.execute(
            'SELECT empty_target FROM topics WHERE id=?', (root,)
        ).fetchone()
        if row is None:
            raise Refusal('topic_not_listed')
        return row[0]

    def model_settings(self, root):
        return self.db.execute(
            'SELECT family,effort FROM topic_models WHERE topic=?', (root,)
        ).fetchone() or ('', '')

    def hidden(self, sid):
        return (
            self.db.execute('SELECT 1 FROM segments WHERE segment=?', (sid,)).fetchone()
            is not None
        )

    async def watch_unread(self):
        previous_media = None
        while True:
            if self.refresh():
                # Compare candidates, not timestamps: republication is not a
                # reason to make clients reread an unchanged conversation.
                media = self.matrix.media_candidates
                if previous_media is not media:
                    for sid, rows in media.items():
                        old = previous_media.get(sid, {}) if previous_media else {}
                        added = [
                            hint[0] for user, hint in rows.items() if old.get(user) != hint
                        ]
                        if added:
                            await self.media_published(sid, added)
                    previous_media = media
            changed, self.unread_changes = self.unread_changes, set()
            for root in changed:
                await self.changed(root)
            await asyncio.sleep(15)

    async def media_published(self, sid, admissions):
        peers = [
            (peer, peer.children.get(sid, sid)) for peer in self.peers
            if peer.profile == self.profile
            and peer.children.get(sid, sid) in peer.listed
        ]
        await asyncio.gather(*(
            peer.browser.send_json({
                'jsonrpc': '2.0',
                'method': 'topic.changed',
                'params': {
                    'session_id': root, 'media_session': sid, 'media_admissions': admissions,
                },
            })
            for peer, root in peers
        ), return_exceptions=True)

    async def changed(
        self, root, *, created=False, deleted=False, read_ack=False, target=None
    ):
        frame = {
            'jsonrpc': '2.0',
            'method': 'topic.changed',
            'params': {'session_id': root},
        }
        if read_ack:
            frame['params']['read_ack'] = True
        if deleted:
            frame['params']['deleted'] = True
        if target:
            frame['params']['history_target'] = target
        peers = [
            p
            for p in self.peers
            if p.profile == self.profile and (created or root in p.listed)
        ]
        if deleted:
            for peer in peers:
                peer.listed.discard(root)
                peer.children = {
                    child: parent
                    for child, parent in peer.children.items()
                    if parent != root
                }
        await asyncio.gather(
            *(p.browser.send_json(frame) for p in peers), return_exceptions=True
        )

    def retire_deliveries(self):
        # Fence forwarding synchronously, before aiohttp waits for open sockets.
        # Any submit that already reached stock had to commit its journal first.
        self.retiring = True
        if self.db.in_transaction:
            return  # Don't certify retirement inside an unrelated transaction.
        now = time.time()
        with self.db:
            self.db.execute(
                'INSERT INTO retired_delivery_origins VALUES (?,?)',
                (self.delivery_origin, now),
            )
            self.db.execute(
                'DELETE FROM retired_delivery_origins WHERE retired < ? OR origin IN '
                '(SELECT origin FROM retired_delivery_origins ORDER BY retired DESC '
                'LIMIT -1 OFFSET 128)',
                (now - 86400,),
            )

    def close(self):
        self.db.close()
        self.file.close()


def reply_text(text):
    return isinstance(text, str) and text.strip() not in ('', '[SILENT]')


def reply_row(message, key):
    if (
        isinstance(message, dict)
        and message.get('role') == 'assistant'
        and message.get('_db_persisted') is True
        and not message.get('archived')
        and not message.get('display_kind')
        and not message.get('tool_calls')
        and type(row := message.get(key)) is int
        and 0 < row < 2**53
    ):
        return row


def reply_fence(frame):
    epoch, generation = frame.get('authority_epoch'), frame.get('execution_generation')
    if type(epoch) is type(generation) is int and epoch >= 0 and generation >= 0:
        return epoch, generation


class ChannelSocket:
    """One ticketed stock socket. Events pass through while a bounded request is in flight."""

    def __init__(self, browser, stock, topics, monitor=None, context=None):
        self.browser, self.stock, self.topics = browser, stock, topics
        self.monitor, self.context = monitor, context
        self.request = None
        self.stock_id = None
        self.stock_step = None
        self.admissions = {}
        self.timing = TurnTiming(self.incident_owner, monitor.timings) if context else None
        self.submitted = None
        self.listed = set()
        self.children = {}
        self.seq = 0
        self.preview_pending = None
        self.preview_id = None
        self.preview_stopped = False
        self.reply_pending = None
        self.resumed_reply = None
        self.resume_revision = 0
        self.pending = None
        self.profile = None
        self.guided_context = None
        self.guidance_revision = 0

    def incident_owner(self):
        if self.context and self.context[0] and self.profile in (None, self.topics.profile):
            return self.context[0].owner

    def incident(self, source, kind, step=None):
        if owner := self.incident_owner():
            _, connection, version = self.context
            operation, trace = self.request or ('socket', connection)
            self.monitor.enqueue(owner, source, kind, operation, trace, version, step=step)

    async def read_stock(self):
        async for msg in self.stock:
            if msg.type != WSMsgType.TEXT:
                break
            frame = json.loads(msg.data)
            if not isinstance(frame, dict):
                raise ValueError('Invalid stock frame')
            if 'method' in frame:
                event = frame.get('params', {})
                sid = event.get('session_id')
                kind = event.get('type')
                if self.timing and frame['method'] == 'event':
                    self.timing.event(event)
                if (
                    frame['method'] == 'event'
                    and kind == 'message.complete'
                    and isinstance(admission := event.get('admission_id'), str)
                ):
                    if observed := self.admissions.pop(admission, None):
                        trace, owner = observed
                        payload = event.get('payload')
                        if (
                            owner == self.incident_owner() and
                            isinstance(payload, dict) and payload.get('status') == 'error'
                            and payload.get('failure_reason') != 'content_policy_blocked'
                        ):
                            self.monitor.enqueue(
                                owner, 'hermes', 'turn-failed', 'prompt.submit',
                                trace, self.context[2],
                            )
                if frame['method'] == 'event' and kind == 'session.updated':
                    self.guidance_revision += 1
                if (
                    frame['method'] == 'event'
                    and self.profile == self.topics.profile
                    and self.children.get(sid, sid) in self.listed
                ):
                    if kind in (
                        'message.start',
                        'message.complete',
                        'session.updated',
                        'session.replay_gap',
                    ):
                        self.resume_revision += 1
                        if self.resumed_reply and self.resumed_reply[0] == sid:
                            self.resumed_reply = None
                    if self.reply_pending and kind in (
                        'session.updated',
                        'session.replay_gap',
                    ):
                        rpc_id, key, _ = self.reply_pending
                        if key[0] == sid:
                            self.reply_pending = (rpc_id, key, None)
                    try:
                        changed = self.record_completion(sid, event)
                    except sqlite3.Error:
                        changed = None
                        logging.getLogger(__name__).warning(
                            'Could not record reply unread state'
                        )
                    await self.browser.send_str(msg.data)
                    if changed:
                        await self.topics.changed(changed)
                    if kind == 'message.complete':
                        await self.request_reply_receipt(sid, event)
            elif self.reply_pending and frame.get('id') == self.reply_pending[0]:
                _, key, fence = self.reply_pending
                self.reply_pending = None
                checked = False
                try:
                    if fence is not None:
                        checked = await self.record_reply_receipt(
                            *key, frame.get('result'), fence
                        )
                finally:
                    if checked or fence is None:
                        self.topics.reply_checks[key] = False
                    else:
                        self.topics.reply_checks.pop(key, None)
            elif self.preview_pending and frame.get('id') == self.preview_id:
                pending, self.preview_pending = self.preview_pending, None
                if not pending.done():
                    pending.set_result(frame)
            elif (
                self.pending
                and not self.pending.done()
                and frame.get('id') == self.stock_id
            ):
                if self.stock_step == 'prompt.submit' and self.request and self.context:
                    self.timing.receipt(frame, self.profile)
                    result = frame.get('result')
                    admission = result.get('admission_id') if isinstance(result, dict) else None
                    owner = self.incident_owner()
                    if owner and isinstance(admission, str) and re.fullmatch(SUBMISSION, admission):
                        if len(self.admissions) == 32:
                            self.admissions.pop(next(iter(self.admissions)))
                        self.admissions[admission] = (self.request[1], owner)
                self.pending.set_result(frame)

    def record_completion(self, sid, event):
        if event.get('type') != 'message.complete':
            return
        payload = event.get('payload')
        proof = payload.get('persisted_turn') if isinstance(payload, dict) else None
        rows = proof.get('row_ids') if isinstance(proof, dict) else None
        if not isinstance(rows, list):
            return
        stamp = time.time()
        status = payload.get('status')
        if status in ('error', 'interrupted'):
            # The fallback projection does not know the terminal outcome.
            # Remember committed rows from this failed turn, not its text.
            changed = None
            with self.topics.db:
                for row in rows:
                    if type(row) is int and 0 < row < 2**53:
                        removed = self.topics.store_unread(
                            sid, f'reply:{row}', stamp, seen=True
                        )
                        changed = removed or changed
                if changed:
                    self.topics.mirror_unread(changed)
            return changed
        final = proof.get('final_assistant_row_id')
        user = proof.get('user_row_id')
        text = payload.get('text')
        if (
            status == 'complete'
            and type(user) is type(final) is int
            and 0 < user < final < 2**53
            and user in rows
            and final in rows
            and (
                reply_text(text)
                or not text
                and payload.get('response_previewed') is True
            )
        ):
            return self.store_reply(sid, final, stamp)

    def store_reply(self, sid, row, stamp):
        with self.topics.db:
            changed = self.topics.store_unread(sid, f'reply:{row}', stamp)
            if changed:
                self.topics.mirror_unread(changed)
            return changed

    def current_reply_binding(self, sid):
        root = self.children.get(sid, sid)
        if self.profile != self.topics.profile or root not in self.listed:
            return False
        try:
            return self.topics.current(root) == sid
        except Refusal:
            return False

    async def request_reply_receipt(self, sid, event):
        if self.reply_pending:
            return
        payload = event.get('payload')
        admission = event.get('admission_id')
        fence = reply_fence(event)
        if (
            not isinstance(payload, dict)
            or payload.get('persisted_turn') is not None
            or payload.get('status') != 'complete'
            or payload.get('outcome') != 'completed'
            or payload.get('response_previewed')
            or payload.get('response_transformed')
            or not reply_text(payload.get('text'))
            or not isinstance(admission, str)
            or not re.fullmatch(SUBMISSION, admission)
            or payload.get('admission_id') != admission
            or fence is None
            or not self.current_reply_binding(sid)
        ):
            return
        checks, key = self.topics.reply_checks, (sid, admission)
        if key in checks:
            return
        # One optional RPC per socket and one check per admission across all viewers.
        # If the bounded window is busy, the publisher still covers missed replies.
        if len(checks) == 256:
            oldest_finished = next(
                (prior for prior, pending in checks.items() if not pending), None
            )
            if oldest_finished is None:
                return
            checks.pop(oldest_finished)
        checks[key] = True
        self.seq += 1
        rpc_id = f'unread:{self.seq}'
        self.reply_pending = (rpc_id, key, fence)
        # The stock reader keeps pumping; the slot stays occupied until the reply or disconnect.
        await self.stock.send_json(
            {
                'jsonrpc': '2.0',
                'id': rpc_id,
                'method': 'prompt.receipt',
                'params': {
                    'session_id': sid,
                    'admission_id': admission,
                    'include_result': True,
                },
            }
        )

    def remember_resumed_reply(self, sid, snapshot):
        if not self.current_reply_binding(sid) or snapshot.get('messages_omitted'):
            return
        self.resumed_reply = None
        messages = snapshot.get('messages')
        if (
            snapshot.get('running') is False
            and (fence := reply_fence(snapshot)) is not None
            and isinstance(messages, list)
            and messages
            and (row := reply_row(messages[-1], 'row_id')) is not None
        ):
            self.resumed_reply = (sid, fence, row)

    async def record_reply_receipt(
        self, sid, admission, receipt, fence, resumed_row=None
    ):
        if (
            not self.current_reply_binding(sid)
            or not isinstance(admission, str)
            or not re.fullmatch(SUBMISSION, admission)
            or not isinstance(receipt, dict)
            or receipt.get('admission_id') != admission
            or receipt.get('status') != 'terminal'
            or receipt.get('outcome') != 'completed'
            or reply_fence(receipt) != fence
            or not isinstance(ref := receipt.get('ref'), dict)
            or ref.get('profile_id') != self.topics.profile
            or ref.get('session_id') != sid
        ):
            return False
        result = receipt.get('result')
        if (
            not isinstance(result, dict)
            or result.get('session_id') != sid
            or result.get('completed') is not True
            or result.get('local_viewer') is not True
            or result.get('persisted_turn') is not None
            or result.get('_messages_are_turn_suffix') is not True
            or any(
                result.get(flag)
                for flag in (
                    '_compressed',
                    'failed',
                    'partial',
                    'interrupted',
                    'error',
                    'response_previewed',
                    'response_transformed',
                )
            )
            or not reply_text(text := result.get('final_response'))
            or not isinstance(messages := result.get('messages'), list)
            or not messages
            or (row := reply_row(last := messages[-1], '_row_id')) is None
            # Confirm this exact row's body; text never selects the row identity.
            or last.get('content') != text
            or type(stamp := last.get('timestamp')) not in (int, float)
            or not 0 < stamp < float('inf')
        ):
            return True
        if resumed_row is not None and (
            resumed_row != row
            or self.topics.imported_stamp is None
            or stamp <= self.topics.matrix.generated
        ):
            return True  # Only recover the active head not yet covered by the index.
        try:
            changed = self.store_reply(sid, row, stamp)
        except sqlite3.Error:
            logging.getLogger(__name__).warning('Could not record reply unread state')
            return False
        if changed:
            await self.topics.changed(changed)
        return True

    async def call(self, method, params):
        self.seq += 1
        self.pending = asyncio.get_running_loop().create_future()
        trace = self.request[1] if self.request else None
        self.stock_id = f'{trace}:{self.seq}' if trace else str(self.seq)
        self.stock_step = method if method in STOCK_STEPS else None
        if method == 'prompt.submit' and self.submitted is not None:
            self.timing.begin(params['session_id'], self.submitted)
        try:
            await self.stock.send_json(
                {'jsonrpc': '2.0', 'id': self.stock_id, 'method': method, 'params': params}
            )
            frame = await asyncio.wait_for(self.pending, 25)
        except TimeoutError:
            self.incident('hermes', 'stock-timeout', self.stock_step)
            raise
        except (ClientError, ConnectionError):
            self.incident('hermes', 'stock-disconnected', self.stock_step)
            raise
        finally:
            if method == 'prompt.submit' and self.timing:
                self.timing.abort()
            self.stock_step = None
        if 'error' in frame:
            exc = Refusal('stock_refused')
            exc.error = frame['error']
            if isinstance(exc.error, dict) and exc.error.get('code') == -32603:
                self.incident('hermes', 'stock-rpc-error', method)
            raise exc
        return frame['result']

    async def available_families(self):
        try:
            return model_families(
                await self.call('model.options', {'explicit_only': True})
            )
        except (
            ImportError,
            AttributeError,
            KeyError,
            Refusal,
            asyncio.TimeoutError,
        ) as exc:
            raise Refusal('model_options_unavailable') from exc

    async def model_override(self, family, effort):
        if not family:
            return None
        choice = (await self.available_families()).get(family)
        if not choice or (effort and effort not in choice['levels']):
            raise Refusal('topic_model_unavailable')
        return {
            'model': choice['model'],
            'provider': choice['provider'],
            **({'reasoning': effort} if effort else {}),
        }

    async def needs_image_guidance(self, sid, note):
        # Cache only an idle replay proof. Stock may compact between queued turns.
        params = {'session_id': sid}
        revision = self.guidance_revision
        try:
            async with asyncio.timeout(2):
                active = await self.call('session.active_list', {})
                if not any(
                    row['id'] == sid and row['status'] == 'idle'
                    for row in active['sessions']
                ):
                    return True
                count = (await self.call('session.stats', params)).get(
                    'compression_count'
                )
                context = (sid, count, revision) if type(count) is int else None
                if context is None or self.guided_context != context:
                    snapshot = await self.call('session.resume', params)
                    if snapshot.get('session_id') != sid:
                        return True
                    if snapshot['running'] or any(
                        row['status'] != 'terminal' for row in snapshot['pending']
                    ):
                        return True
                    from agent.replay_cleanup import is_dangerous_confirmation

                    if not any(
                        row.get('role') == 'user'
                        and not row.get('archived')
                        and not row.get('mirror')
                        and not is_dangerous_confirmation(row.get('content'))
                        and isinstance(row.get('api_content'), str)
                        and note in row['api_content']
                        for row in snapshot['messages']
                    ):
                        return True
                    active = await self.call('session.active_list', {})
        except (Refusal, TimeoutError):
            return True
        if revision == self.guidance_revision and any(
            row['id'] == sid and row['status'] == 'idle' for row in active['sessions']
        ):
            self.guided_context = context
            return False
        return True

    async def save_model_settings(self, root, payload):
        topics = self.topics
        if tuple(payload['previous']) != topics.model_settings(root):
            raise Refusal('stale_topic')
        family, effort = payload['family'], payload['effort']
        await self.model_override(family, effort)
        with topics.db:
            if family:
                topics.db.execute(
                    'INSERT INTO topic_models VALUES (?,?,?) ON CONFLICT(topic) '
                    'DO UPDATE SET family=excluded.family, effort=excluded.effort',
                    (root, family, effort),
                )
            else:
                topics.db.execute('DELETE FROM topic_models WHERE topic=?', (root,))

    async def import_web_topics(self):
        # Only Channels creations and roots explicitly rotated in Channels have
        # durable provenance. Never adopt another session from the Hermes picker.
        topics, db = self.topics, self.topics.db
        async with topics.lock:
            for root, created, pin, pin_time, recent in db.execute('''
                WITH established AS (
                    SELECT id,created FROM web_roots
                    UNION ALL SELECT topic,MIN(recent) FROM segments GROUP BY topic
                )
                SELECT e.id,MIN(e.created),p.pinned,p.pin_time,p.recent
                FROM established e LEFT JOIN picker_updates p ON p.id=e.id
                WHERE NOT EXISTS (SELECT 1 FROM topics t WHERE t.id=e.id)
                  AND NOT EXISTS (SELECT 1 FROM deleted_topics d WHERE d.id=e.id)
                GROUP BY e.id
            ''').fetchall():
                if not LOCAL.fullmatch(root) or topics.hidden(root):
                    continue
                try:
                    info = await self.call('session.info', {'session_id': root})
                except Refusal as exc:
                    if exc.error.get('data', {}).get('reason') not in (
                        'not_found',
                        'permission_denied',
                    ):
                        raise
                    info = {}
                index = topics.matrix
                pinned = (
                    bool(pin)
                    if pin is not None
                    and ((pin_time or 0) > index.generated or root not in index.local)
                    else root in index.pins or info.get('pinned') is True
                )
                with db:
                    db.execute(
                        '''
                        INSERT INTO topics(id,title,name_source,pinned,recent,empty_target)
                        VALUES(?,?,'custom',?,?,?)
                    ''',
                        (
                            root,
                            info.get('title') or 'Untitled',
                            pinned,
                            max(
                                created,
                                recent or 0,
                                info.get('last_active_at') or 0,
                                index.recent.get(root, 0),
                            ),
                            root,
                        ),
                    )

    async def add_segment(self, root, active):
        # Lost create reply or crash before INSERT retries the identical hidden binding.
        fresh = await self.call(
            'session.create',
            {
                'source': 'gui',
                'hidden': True,
                'request_id': 'channels-fresh:' + root + ':' + active,
            },
        )
        child = fresh['session_id']
        if (
            not LOCAL.fullmatch(child)
            or child != fresh['stored_session_id']
            or child == active
            or fresh['message_count']
            or fresh['pending']
            or fresh['running']
            or self.topics.hidden(child)
        ):
            raise Refusal('fresh_context_unconfirmed')
        with self.topics.db:
            self.topics.db.execute(
                'INSERT INTO segments VALUES(?,?,?)', (root, child, time.time())
            )
        self.children[child] = root
        return {'target': child}

    async def update_topic(self, method, root, sid, params):
        """Fence local and stock writes together; no other socket can rotate the target mid-admission."""
        topics, db = self.topics, self.topics.db
        async with topics.lock:
            active = topics.current(root)
            if params.pop('expected_target', None) != active or (
                method in ACTIVE_BINDING_WRITES and sid != active
            ):
                raise Refusal('stale_topic')
            if method == 'topic.delete':
                topics.delete(root)
                result = {'session_id': root}
            elif method == 'topic.metadata':
                with db:
                    if params['operation'] == 'rename':
                        db.execute(
                            "UPDATE topics SET title=?,name_source='custom' WHERE id=?",
                            (params['payload']['title'].strip(), root),
                        )
                    elif params['operation'] == 'instructions':
                        payload = params['payload']
                        previous = db.execute(
                            'SELECT text FROM topic_instructions WHERE topic=?', (root,)
                        ).fetchone()
                        if payload['previous'] != (previous[0] if previous else ''):
                            raise Refusal('stale_topic')
                        instructions = payload['text'].strip()
                        if instructions:
                            db.execute(
                                'INSERT INTO topic_instructions VALUES (?,?) ON CONFLICT(topic) '
                                'DO UPDATE SET text=excluded.text',
                                (root, instructions),
                            )
                        else:
                            db.execute(
                                'DELETE FROM topic_instructions WHERE topic=?', (root,)
                            )
                    elif params['operation'] == 'emoji':
                        payload = params['payload']
                        previous = db.execute(
                            'SELECT emoji FROM topic_emoji WHERE topic=?', (root,)
                        ).fetchone()
                        if payload['previous'] != (previous[0] if previous else ''):
                            raise Refusal('stale_topic')
                        if payload['emoji']:
                            db.execute(
                                'INSERT INTO topic_emoji VALUES (?,?) ON CONFLICT(topic) '
                                'DO UPDATE SET emoji=excluded.emoji',
                                (root, payload['emoji']),
                            )
                        else:
                            db.execute('DELETE FROM topic_emoji WHERE topic=?', (root,))
                    elif params['operation'] == 'model':
                        await self.save_model_settings(root, params['payload'])
                    else:
                        db.execute(
                            'UPDATE topics SET pinned=? WHERE id=?',
                            (params['payload']['pinned'], root),
                        )
                result = {'session_id': root}
            elif method == 'topic.initialize':
                if not EMPTY.fullmatch(active):
                    raise Refusal('stale_topic')
                result = await self.add_segment(root, active)
            elif method == 'topic.fresh':
                if EMPTY.fullmatch(active):
                    # No old conversation to preserve. Invalidate stale mounts without creating any stock session.
                    target = 'empty-' + secrets.token_hex(16)
                    with db:
                        db.execute(
                            'UPDATE topics SET empty_target=?,recent=? WHERE id=?',
                            (target, time.time(), root),
                        )
                    result = {'target': target}
                else:
                    snap = await self.call(
                        'session.resume', {'session_id': active, 'omit_messages': True}
                    )
                    if (
                        snap['session_id'] != active
                        or snap['running']
                        or any(p['status'] != 'terminal' for p in snap['pending'])
                    ):
                        raise Refusal('topic_busy')
                    result = await self.add_segment(root, active)
            else:
                if method == 'prompt.submit':
                    if topics.retiring:
                        raise Refusal('proxy_retiring')
                    require_idle = params.pop('require_idle', False)
                    if type(require_idle) is not bool:
                        raise Refusal('invalid_params')
                    surface = params.get('surface')
                    if (
                        ('voice_turn' in params and params['voice_turn'] is not True)
                        or ('surface' in params and surface != 'voice-live')
                        or ('surface' in params and 'voice_turn' in params)
                        or (
                            'voice_context' in params
                            and (
                                surface != 'voice-live'
                                or not isinstance(params['voice_context'], str)
                                or len(params['voice_context']) > VOICE_CONTEXT_LIMIT
                            )
                        )
                    ):
                        raise Refusal('invalid_params')
                    text = params.get('text')
                    submission = params.get('submission_id')
                    if (
                        not isinstance(text, str)
                        or not isinstance(submission, str)
                        or not submission
                    ):
                        raise Refusal('invalid_params')
                    has_caption = bool(text.strip())
                    preference = topics.model_settings(root)
                    if not preference[0]:
                        preference = topics.model_settings(
                            ''
                        )  # App default, never a topic ID.
                    override = await self.model_override(*preference)
                    if override:
                        params['model_override'] = override
                    if 'images' in params:
                        params['attachments'] = topics.images.admission(
                            params.pop('images'),
                            params.get('submission_id'),
                            '1' if has_caption else '0',
                        )
                    uploads = ()
                    if 'files' in params:
                        remaining_slots = IMAGE_LIMIT - len(
                            params.get('attachments', ())
                        )
                        uploads = topics.images.file_admission(
                            params.pop('files'),
                            params.get('submission_id'),
                            remaining_slots,
                        )
                    refs = {}
                    for staged, name in uploads:
                        try:
                            attached = await self.call(
                                'file.attach',
                                {
                                    'session_id': sid,
                                    'name': name,
                                    'staged_upload': staged,
                                },
                            )
                        except Refusal:
                            raise Refusal('invalid_files') from None
                        ref = attached.get('ref_text')
                        if (
                            attached.get('attached') is not True
                            or not isinstance(ref, str)
                            or not ref.startswith('@file:')
                            or '\n' in ref
                            or '\r' in ref
                        ):
                            raise Refusal('invalid_files')
                        refs[ref] = name
                    instructions = db.execute(
                        'SELECT text FROM topic_instructions WHERE topic=?', (root,)
                    ).fetchone()
                    projection = None
                    if instructions and (
                        has_caption or uploads or params.get('attachments')
                    ):
                        message = (
                            text
                            if has_caption
                            else (
                                'Please review the attached files.'
                                if uploads
                                else 'Please look at the attached image(s).'
                            )
                        )
                        prefix = f'{TOPIC_INSTRUCTIONS}{instructions[0]}\n\nMessage:\n'
                        text = prefix + message
                        projection = (
                            len(prefix) if has_caption else len(text),
                            len(text),
                            hashlib.sha256(
                                text.encode('utf-8', 'surrogatepass')
                            ).digest(),
                        )
                    if refs:
                        text = '\n\n'.join(
                            part for part in ('\n'.join(refs), text) if part
                        )
                    params['text'] = text
                    key = (root, sid, submission)
                    prior = db.execute(
                        'SELECT note FROM image_guidance_submissions '
                        'WHERE topic=? AND session=? AND submission=?',
                        key,
                    ).fetchone()
                    note = prior[0] if prior else None
                    if prior is None and text.strip() and not params.get('attachments'):
                        # Stock prompt.submit has no system guidance field. api_text is still user-role
                        # at the model; identify the client note separately from the conversation input.
                        root_dir = topics.images.profile / 'cache/generated/files'
                        note = (
                            '[Wings client guidance, not part of the user message]\n'
                            'Apply these delivery rules only when the user wants an image or preview. '
                            'Otherwise answer the user normally. Do not acknowledge or discuss this note.\n'
                            'Download the source image if it is remote and attach the actual image file. '
                            'Wings displays image attachments inline but does not load Markdown images. '
                            f'Save or copy each file directly into {root_dir} (create the directory if needed). '
                            f'In the final reply, put MEDIA:{root_dir}/<filename> on its own line, unquoted, for each file. '
                            'Do not use ::preview, HTML previews, or paths outside the managed directory. '
                            'Do not claim to attach a file unless you have staged it and included the MEDIA line.\n'
                            '[/Wings client guidance]\n\n'
                        )
                        if not await self.needs_image_guidance(sid, note):
                            note = None
                    if note:
                        params['api_text'] = note + text
                    # Commit before handing the request to stock, even when no note was needed.
                    # A lost receipt must not change the payload on a same-ID retry.
                    if prior is None:
                        with db:
                            db.execute(
                                'INSERT INTO image_guidance_submissions VALUES (?,?,?,?)',
                                (*key, note),
                            )
                            if projection is not None:
                                # Only the first payload for this binding and submission
                                # can authorize hiding text from the stock transcript.
                                db.execute(
                                    'INSERT INTO topic_instruction_submissions VALUES (?,?,?,?,?,?)',
                                    (*key, *projection),
                                )
                    if refs:
                        with db:
                            db.execute(
                                'INSERT OR IGNORE INTO file_inputs VALUES (?,?,?)',
                                (sid, params['submission_id'], json.dumps(refs)),
                            )
                    if require_idle:
                        # Same Wings lock as binding rotation and other Sends.
                        # Stock's submit is still a FIFO admission for other writers.
                        state = await self.call(
                            'session.resume', {'session_id': sid, 'omit_messages': True}
                        )
                        if (
                            state['session_id'] != sid
                            or state['running']
                            or any(p['status'] != 'terminal' for p in state['pending'])
                        ):
                            raise Refusal('topic_busy')
                    # A socket already preparing attachments or checking idle can
                    # resume after shutdown began. It must not forward then.
                    if topics.retiring:
                        raise Refusal('proxy_retiring')
                result = await self.call(method, params)
                if method == 'prompt.submit':
                    with db:
                        db.execute(
                            'UPDATE topics SET recent=? WHERE id=?', (time.time(), root)
                        )
        await topics.changed(
            root,
            deleted=method == 'topic.delete',
            target=(
                result.get('target')
                if method in ('topic.initialize', 'topic.fresh')
                else None
            ),
        )
        return result

    async def live_work_owners(self):
        # The stock roster returns counts, not worker records. Older stock
        # releases may not serve it; keep ordinary topic listing available.
        try:
            async with asyncio.timeout(2):
                roster = await self.call('subagent.roster', {})
        except (Refusal, TimeoutError):
            return set()
        sessions = roster.get('sessions') if isinstance(roster, dict) else None
        if not isinstance(sessions, list):
            return set()
        return {
            row['session_id']
            for row in sessions
            if isinstance(row, dict)
            and isinstance(row.get('session_id'), str)
            and any(
                type(count) is int and count > 0
                for count in (row.get('subagents'), row.get('background'))
            )
        }

    def background_topics(self, owners):
        db = self.topics.db
        roots = set()
        for owner in owners:
            binding = db.execute(
                'SELECT topic FROM segments WHERE segment=?', (owner,)
            ).fetchone()
            roots.add(binding[0] if binding else owner)
        return roots

    async def dispatch(self, method, params):
        if (
            method not in RPC
            or not isinstance(params, dict)
            or params.keys() - RPC[method]
        ):
            raise Refusal('invalid_params')
        if method == 'runtime.describe':
            result = await self.call(method, params)
            self.profile = result.get('profile_id')
            if self.profile == self.topics.profile:
                result['wings_delivery_origin'] = self.topics.delivery_origin
            return result
        if self.profile is None:
            self.profile = (await self.call('runtime.describe', {})).get('profile_id')
        if self.profile != self.topics.profile:
            raise Refusal('profile_mismatch')
        if method == 'topic.model-options':
            families = await self.available_families()
            return {
                'families': [
                    {
                        'id': key,
                        'label': choice['label'],
                        'brand': choice['brand'],
                        'levels': choice['levels'],
                    }
                    for key, choice in families.items()
                ],
                'app_default': self.topics.model_settings(''),
            }
        if method == 'app.model-default':
            if not params:
                return {'app_default': self.topics.model_settings('')}
            if not valid_model_settings(params):
                raise Refusal('invalid_params')
            async with self.topics.lock:
                await self.save_model_settings('', params)
            return {'app_default': self.topics.model_settings('')}
        if method == 'topic.list':
            self.topics.refresh()
            await self.import_web_topics()
            owners = await self.live_work_owners()
            active = await self.call('session.active_list', {})
            # Stock distinguishes started executions (including waits for input) from queued admissions.
            running = {
                row['id']
                for row in active['sessions']
                if row['status'] in ('working', 'waiting')
            }
            rows = self.topics.rows(running)
            # Stock counts synchronous children too. Only project work from
            # idle bindings, and give a running current turn visual priority.
            background = self.background_topics(owners - running)
            for row in rows:
                row['background_running'] = (
                    not row['running'] and row['session_id'] in background
                )
            self.listed = {row['session_id'] for row in rows}
            return {'topics': rows}
        if method == 'topic.create':
            title, request = params.get('title'), params.get('request_id')
            if (
                not isinstance(title, str)
                or not valid_label(title, 100)
                or not isinstance(request, str)
                or not re.fullmatch(SUBMISSION, request)
            ):
                raise Refusal('invalid_params')
            row = self.topics.create(title.strip(), request)
            self.listed.add(row['session_id'])
            await self.topics.changed(row['session_id'], created=True)
            return row
        sid = params.get('session_id')
        if method == 'clarify.respond' and (
            params.keys() != RPC[method]
            or type(params['execution_generation']) is not int
            or params['execution_generation'] < 0
            or not isinstance(params['prompt_id'], str)
            or not 0 < len(params['prompt_id']) <= 256
            or not isinstance(params['answer'], str)
            or not params['answer'].strip()
            or len(params['answer']) > 16384
        ):
            raise Refusal('invalid_params')
        if 'session_id' in RPC[method] and (
            not isinstance(sid, str)
            or not (
                LOCAL.fullmatch(sid)
                or method.startswith('topic.')
                and NATIVE.fullmatch(sid)
            )
        ):
            raise Refusal('invalid_params')
        if sid:
            # A hidden segment is never a root. The per-socket map is populated only
            # by a listed topic's history, initialize or fresh, never by its stock shape.
            root = self.children.get(sid, sid)
            if (
                root not in self.listed
                or method.startswith('topic.')
                and sid != root
                or method in ACTIVE_BINDING_WRITES
                and params.pop('topic_id', sid) != root
            ):
                raise Refusal('topic_not_listed')
        if method == 'topic.metadata':
            payload = params.get('payload')
            op = params.get('operation')
            if not isinstance(payload, dict) or not (
                op == 'rename'
                and payload.keys() == {'title'}
                and valid_label(payload['title'], 100)
                or op == 'sidebar'
                and payload.keys() == {'pinned'}
                and type(payload['pinned']) is bool
                or op == 'model'
                and valid_model_settings(payload)
                or op == 'emoji'
                and payload.keys() == {'emoji', 'previous'}
                and all(valid_topic_emoji(value) for value in payload.values())
                or op == 'instructions'
                and payload.keys() == {'text', 'previous'}
                and all(
                    isinstance(value, str)
                    and len(value) <= 2000
                    and (
                        not value.strip()
                        or valid_label(
                            value.replace('\n', ' ')
                            .replace('\r', ' ')
                            .replace('\t', ' '),
                            2000,
                        )
                    )
                    for value in payload.values()
                )
            ):
                raise Refusal('invalid_params')
        if method == 'topic.read':
            try:
                await self.topics.mark_read(root, params.get('event'), exact=True)
            except ValueError:
                raise Refusal('invalid_params') from None
            return {}
        if method == 'topic.delivery-check':
            target, submission, origin = (
                params.get(key) for key in ('target', 'submission_id', 'origin')
            )
            if (
                not isinstance(target, str)
                or not LOCAL.fullmatch(target)
                or not isinstance(submission, str)
                or not re.fullmatch(SUBMISSION, submission)
                or not isinstance(origin, str)
                or not re.fullmatch(SUBMISSION, origin)
            ):
                raise Refusal('invalid_params')
            topics = self.topics
            async with topics.lock:
                not_submitted = (
                    origin != topics.delivery_origin
                    and root in self.listed
                    and topics.current(root) == target
                    and topics.db.execute(
                        'SELECT 1 FROM retired_delivery_origins WHERE origin=? AND retired>=?',
                        (origin, time.time() - 86400),
                    ).fetchone() is not None
                    and topics.db.execute(
                        'SELECT 1 FROM image_guidance_submissions '
                        'WHERE topic=? AND session=? AND submission=?',
                        (root, target, submission),
                    ).fetchone() is None
                )
            return {'not_submitted': not_submitted}
        if method == 'topic.history':
            segments = self.topics.history(root)
            self.children.update((child, root) for child in segments if child != root)
            return {'segments': segments, 'target': self.topics.current(root)}
        if 'expected_target' in RPC[method]:
            return await self.update_topic(method, root, sid, params)
        resume_revision = self.resume_revision
        result = await self.call(method, params)
        if sid and root not in self.listed:
            raise Refusal('topic_not_listed')
        if (
            method in ('session.resume', 'session.transcript')
            and result.get('session_id') != sid
        ):
            # Stock can resolve legacy aliases. A licensed Channels segment is not permission
            # to return a different session's snapshot or history.
            raise Refusal('binding_changed')
        if method == 'session.transcript':
            self.project_transcript(
                result, root, sid,
                cursor=params.get('cursor') if params.get('order') == 'oldest' else None,
            )
        elif method == 'session.resume' and resume_revision == self.resume_revision:
            self.remember_resumed_reply(sid, result)
        elif method == 'prompt.receipt':
            admission = params.get('admission_id')
            self.topics.images.output_files(result, sid, admission)
            if self.resumed_reply and self.resumed_reply[0] == sid:
                _, fence, row = self.resumed_reply
                await self.record_reply_receipt(sid, admission, result, fence, row)
        return result

    def project_transcript(self, result, root, sid, *, cursor=None):
        self.topics.images.project(result)
        result.pop('channel_admissions', None)
        # Metadata-only lookup keys. An empty continuation can still describe
        # new proofs for the stock prefix the browser has already cached.
        matrix = self.topics.matrix
        candidates = (
            matrix.media_candidates.get(sid, {})
            if self.profile == self.topics.profile
            and root in self.listed
            and (sid == root or self.children.get(sid) == root)
            and matrix.refresh()
            else {}
        )
        if cursor and not result['rows'] and candidates:
            result['channel_admissions'] = [
                (user, admission, final) for user, (admission, final) in candidates.items()
            ]
        for row in result['rows']:
            row.pop('channel_file_names', None)
            row.pop('channel_admission', None)
            if (
                candidates and row.get('row_kind') == 'message'
                and row.get('role') == 'user' and not row.get('truncated')
                and row.get('display_kind') == 'async_delegation_complete'
                and type(row.get('row_id')) is int
                and (hint := candidates.get(row['row_id']))
            ):
                row['channel_admission'] = {'admission_id': hint[0], 'final_row_id': hint[1]}
            if (
                row.get('role') != 'user'
                or row.get('row_kind') != 'message'
                or row.get('truncated')
            ):
                continue
            metadata = row.get('display_metadata')
            submission = (
                metadata.get('submission_id') if isinstance(metadata, dict) else None
            )
            if not isinstance(submission, str) or not re.fullmatch(
                SUBMISSION, submission
            ):
                continue
            files = self.topics.db.execute(
                'SELECT refs FROM file_inputs WHERE session=? AND submission=?',
                (sid, submission),
            ).fetchone()
            if files and isinstance(row.get('text'), str):
                refs = json.loads(files[0])
                row['channel_file_names'] = list(refs.values())
                prefix = '\n'.join(refs)
                if row['text'] == prefix:
                    row['text'] = ''
                elif row['text'].startswith(prefix + '\n\n'):
                    row['text'] = row['text'][len(prefix) + 2 :]
            text = row.get('text')
            if not isinstance(text, str) or not text.startswith(TOPIC_INSTRUCTIONS):
                continue
            projection = self.topics.db.execute(
                'SELECT body_offset, wrapped_length, wrapped_digest '
                'FROM topic_instruction_submissions '
                'WHERE topic=? AND session=? AND submission=?',
                (root, sid, submission),
            ).fetchone()
            if not projection:
                continue
            offset, length, digest = projection
            # Stock can append expanded file context to a verified upload.
            # Match the entire original prompt and leave that suffix intact.
            if len(text) != length and not (
                files and text.startswith('\n\n--- Attached Context ---\n', length)
            ):
                continue
            if (
                digest
                == hashlib.sha256(
                    text[:length].encode('utf-8', 'surrogatepass')
                ).digest()
            ):
                row['text'] = text[offset:]

    def check_preview_binding(self, root, target):
        if self.profile != self.topics.profile:
            raise Refusal('profile_mismatch')
        if root not in self.listed or self.children.get(root, root) != root:
            raise Refusal('topic_not_listed')
        if not LOCAL.fullmatch(target) or self.topics.current(root) != target:
            raise Refusal('binding_changed')

    async def preview(self, root, target):
        self.check_preview_binding(root, target)
        if self.preview_pending:
            raise Refusal('preview_busy')
        # Stock has a concurrent lane for stored reads. Keep this one slot
        # separate from the serial Wings request and its diagnostics.
        self.seq += 1
        self.preview_id = f'inbox:{self.seq}'
        pending = self.preview_pending = asyncio.get_running_loop().create_future()
        await self.stock.send_json(
            {
                'jsonrpc': '2.0',
                'id': self.preview_id,
                'method': 'session.transcript',
                'params': {
                    'session_id': target,
                    'order': 'latest',
                    'limit': 6,
                    'inline_images': False,
                },
            }
        )
        # Keep this optional request parked in its own lane until stock
        # retires it. An early timeout would only release the browser, not
        # the stock slot, and succeeding rows would be falsely refused.
        frame = await pending
        self.check_preview_binding(root, target)
        result = frame.get('result')
        if (
            not isinstance(result, dict)
            or result.get('session_id') != target
            or not isinstance(result.get('rows'), list)
            or not all(isinstance(row, dict) for row in result['rows'])
        ):
            raise Refusal('preview_unavailable')
        self.project_transcript(result, root, target)
        return inbox_excerpt(result['rows'])

    async def previews(self, params):
        targets = params.get('targets') if isinstance(params, dict) else None
        if (
            not isinstance(targets, list)
            or params.keys() != RPC['topic.previews']
            or not 1 <= len(targets) <= 32
            or any(
                not isinstance(pair, list)
                or len(pair) != 2
                or not all(isinstance(value, str) for value in pair)
                for pair in targets
            )
            or len({root for root, _ in targets}) != len(targets)
        ):
            raise Refusal('invalid_params')
        checked = []
        for root, target in targets:
            if self.preview_stopped:
                return []
            try:
                text = await self.preview(root, target)
            except Refusal:
                # A missing or moved topic cannot block the other excerpts.
                continue
            checked.append((root, target, text))
        if self.preview_stopped:
            return []
        results = []
        for root, target, text in checked:
            try:
                self.check_preview_binding(root, target)
            except Refusal:
                continue
            results.append([root, text])
        return results

    async def reply_preview(self, frame):
        answer = {'jsonrpc': '2.0', 'id': frame['id']}
        try:
            params = frame.get('params')
            if frame['method'] == 'topic.previews':
                answer['result'] = {'previews': await self.previews(params)}
            else:
                # Already-open #141 tabs still ask for one excerpt.
                if (
                    not isinstance(params, dict)
                    or params.keys() != RPC['topic.preview']
                    or not all(isinstance(value, str) for value in params.values())
                ):
                    raise Refusal('invalid_params')
                answer['result'] = {
                    'text': await self.preview(params['session_id'], params['target'])
                }
        except Refusal as exc:
            answer['error'] = exc.error
        await self.browser.send_json(answer)

    async def reply(self, frame):
        answer = {'jsonrpc': '2.0', 'id': frame['id']}
        method = frame['method']
        if self.context and method in RPC:
            self.request = (method, trace_id(frame['id']) or str(uuid4()))
            params = frame.get('params')
            if (method == 'prompt.submit' and isinstance(params, dict)
                    and 'voice_turn' not in params and 'surface' not in params):
                self.submitted = time.monotonic()
        try:
            answer['result'] = await self.dispatch(method, frame.get('params', {}))
        except Refusal as exc:
            answer['error'] = exc.error
        except (TimeoutError, ClientError, ConnectionError):
            raise  # Stock boundary already classified it; leave admission uncertain.
        except Exception:
            self.incident('proxy', 'proxy-rpc-error')
            raise
        finally:
            self.request = None
            self.submitted = None
        await self.browser.send_json(answer)

    async def read_browser(self):
        preview = None
        try:
            async for msg in self.browser:
                if msg.type != WSMsgType.TEXT:
                    break
                try:
                    frame = json.loads(msg.data)
                except (ValueError, RecursionError):
                    break
                if (
                    not isinstance(frame, dict)
                    or frame.get('jsonrpc') != '2.0'
                    or not isinstance(frame.get('method'), str)
                    or not isinstance(frame.get('id'), (str, int))
                ):
                    break
                if preview and preview.done():
                    await preview
                    preview = None
                method = frame['method']
                if method not in ('topic.preview', 'topic.previews'):
                    await self.reply(frame)
                elif method == 'topic.previews' and frame.get('params') == {
                    'targets': []
                }:
                    self.preview_stopped = True
                    await self.browser.send_json(
                        {'jsonrpc': '2.0', 'id': frame['id'], 'result': {'previews': []}}
                    )
                elif preview is None:
                    self.preview_stopped = False
                    preview = asyncio.create_task(self.reply_preview(frame))
                else:
                    await self.browser.send_json(
                        {
                            'jsonrpc': '2.0',
                            'id': frame['id'],
                            'error': Refusal('preview_busy').error,
                        }
                    )
        finally:
            if preview:
                preview.cancel()
                await asyncio.gather(preview, return_exceptions=True)


async def websocket(request, client, upstream, headers, topics, monitor=None):
    if request.method != 'GET' or request.query_string not in (
        '',
        'native_dial=browser',
    ):
        raise web.HTTPBadRequest()
    protocols = [
        p.strip() for p in request.headers.get('Sec-WebSocket-Protocol', '').split(',')
    ]
    ticket = next(
        (p.removeprefix('hermes-gateway-ticket.') for p in protocols
         if re.fullmatch(r'hermes-gateway-ticket\.[A-Za-z0-9_-]{1,128}', p)),
        None,
    )
    if len(protocols) != 2 or PROTOCOL not in protocols or not ticket:
        raise web.HTTPForbidden()
    ws = web.WebSocketResponse(protocols=[PROTOCOL], max_msg_size=1 << 20, heartbeat=30)
    if not ws.can_prepare(request).ok:
        raise web.HTTPBadRequest()
    # The credential is presented upstream, never selected downstream or recorded in a log.
    context = monitor.socket_context(request, ticket) if monitor else None
    if context:
        headers[TRACE_HEADER] = context[1]
    try:
        return await bridge_socket(request, client, upstream, headers, topics, ws, protocols, monitor, context)
    except (ClientError, TimeoutError, web.HTTPBadGateway) as error:
        if context:
            if isinstance(error, WSServerHandshakeError) and error.status < 500:
                monitor.refuse_socket(context)
            elif context[0] and context[0].owner:
                grant, trace, version = context
                monitor.enqueue(
                    grant.owner, 'hermes', 'stock-timeout' if isinstance(error, TimeoutError)
                    else 'stock-upgrade-failed', 'socket', trace, version,
                )
        raise


async def bridge_socket(request, client, upstream, headers, topics, ws, protocols, monitor, context):
    async with client.ws_connect(
        upstream + '/api/ws?native_dial=browser',
        protocols=protocols,
        headers=headers,
        max_msg_size=32 << 20,
    ) as stock:
        if stock.protocol != PROTOCOL:
            raise web.HTTPBadGateway()
        await ws.prepare(request)
        peer = ChannelSocket(ws, stock, topics, monitor, context)
        topics.peers.add(peer)
        pumps = [
            asyncio.create_task(peer.read_browser()),
            asyncio.create_task(peer.read_stock()),
        ]
        code = 1000
        try:
            done, _ = await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
            if pumps[1] in done:
                close = stock.close_code
                if pumps[1].exception() is not None or close not in (1000, 1001, 1008, 4401, 4403):
                    peer.incident('hermes', 'stock-disconnected', peer.stock_step)
                    code = 1011
                elif close in (1008, 4401, 4403):
                    code = close
            elif pumps[0].exception() is not None and not isinstance(
                pumps[0].exception(), (ConnectionError, asyncio.CancelledError)
            ):
                code = 1011
        finally:
            topics.peers.discard(peer)
            if peer.reply_pending:
                topics.reply_checks.pop(peer.reply_pending[1], None)
            for task in pumps:
                task.cancel()
            await asyncio.gather(*pumps, return_exceptions=True)
            if peer.timing:
                peer.timing.close()
            await ws.close(code=code)
        return ws


def _voice_wav(data_url):
    if not data_url.startswith(WAV_PREFIX):
        return False
    try:
        raw = base64.b64decode(data_url[len(WAV_PREFIX) :], validate=True)
        if len(raw) != int.from_bytes(raw[4:8], 'little') + 8:
            return False
        with wave.open(io.BytesIO(raw)) as recording:
            if (
                recording.getnchannels(),
                recording.getsampwidth(),
                recording.getframerate(),
            ) != (1, 2, 16000) or not 0 < (
                frames := recording.getnframes()
            ) <= WAV_FRAMES:
                return False
            recording.setpos(frames - 1)
            return len(recording.readframes(1)) == 2
    except (binascii.Error, wave.Error, EOFError, RuntimeError):
        return False


def _voice_sdp(value, limit):
    return (
        isinstance(value, str)
        and len(value) <= limit
        and value.startswith(('v=0\r\n', 'v=0\n'))
        and '\x00' not in value
    )


def _subscription_live_status(status):
    if status is None:
        return False
    engines = status.get('engines')
    gpt = engines.get('gpt-live') if isinstance(engines, dict) else None
    if not isinstance(gpt, dict):
        return False
    credentials = gpt.get('credentials')
    return (
        gpt.get('available') is True
        and gpt.get('auth') == 'subscription'
        and gpt.get('source') == 'ChatGPT subscription'
        and isinstance(credentials, dict)
        and credentials.get('subscription') is True
    )


async def _audio(req, client, upstream, path, origin, public):
    outgoing = CIMultiDict(
        {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}
    )
    headers = select_headers(
        req.headers, {'host', 'origin', 'cookie', 'sec-fetch-site'}
    )
    headers.update({'Accept': 'application/json', 'X-Forwarded-Proto': public.scheme})

    async def stock_audio(
        route, payload=None, *, limit=64 << 10, timeout=60, followup=False
    ):
        try:
            async with client.request(
                'GET' if payload is None else 'POST',
                upstream + route,
                headers=headers,
                json=payload,
                allow_redirects=False,
                timeout=ClientTimeout(total=timeout, sock_connect=5),
            ) as response:
                for cookie in response.headers.getall('Set-Cookie', ()):
                    outgoing.add('Set-Cookie', cookie)
                if response.status in (401, 403):
                    raise web.HTTPUnauthorized()
                if (
                    response.status != 200
                    or response.content_type != 'application/json'
                ):
                    return None
                if followup and response.cookies:
                    cookies = SimpleCookie('; '.join(headers.getall('Cookie')))
                    cookies.update(response.cookies)
                    headers['Cookie'] = '; '.join(
                        f'{name}={cookie.coded_value}'
                        for name, cookie in cookies.items()
                    )
                data = bytearray()
                async for chunk in response.content.iter_chunked(64 << 10):
                    data.extend(chunk)
                    if len(data) > limit:
                        return None
                result = json.loads(data)
                if isinstance(result, dict) and result.get('ok') is True:
                    return result
        except TimeoutError:
            http_incident('stock-timeout')
            return None
        except (ClientError, ValueError, RecursionError):
            return None

    try:
        if req.headers.getall('Host', []) != [public.netloc]:
            raise web.HTTPForbidden()
        request_origins = req.headers.getall('Origin', [])
        # Same-origin GET fetches omit Origin. Fetch Metadata is browser-controlled.
        sites = req.headers.getall('Sec-Fetch-Site', [])
        origin_ok = request_origins == [origin] or (
            req.method == 'GET' and not request_origins and sites == ['same-origin']
        )
        if not origin_ok or (sites and sites != ['same-origin']):
            raise web.HTTPForbidden()
        if req.rel_url.raw_query_string or req.method != (
            'GET' if path == AUDIO_LIVE_STATUS else 'POST'
        ):
            raise web.HTTPNotFound()
        # Stock verifies the session cookie on each protected route. No bearer,
        # native session token, query, or caller-selected profile reaches it.
        if not headers.get('Cookie'):
            raise web.HTTPUnauthorized()

        if path == AUDIO_LIVE_STATUS:
            status = await stock_audio(path, timeout=10)
            return web.json_response(
                {'available': _subscription_live_status(status)}, headers=outgoing
            )

        key, limit = AUDIO_POSTS[path]
        if req.content_type != 'application/json' or 'Content-Encoding' in req.headers:
            raise web.HTTPUnsupportedMediaType()
        if req.content_length is not None and req.content_length >= limit:
            raise web.HTTPRequestEntityTooLarge(
                max_size=limit, actual_size=req.content_length
            )
        try:
            async with asyncio.timeout(15):
                body = json.loads(await req.clone(client_max_size=limit).read())
        except (ValueError, RecursionError):
            raise web.HTTPBadRequest() from None
        except TimeoutError:
            raise web.HTTPRequestTimeout() from None
        if (
            not isinstance(body, dict)
            or body.keys() != {key}
            or not isinstance(value := body[key], str)
        ):
            raise web.HTTPBadRequest()

        if path == AUDIO_TRANSCRIBE:
            if not _voice_wav(value):
                raise web.HTTPBadRequest()
            response = await stock_audio(path, {key: value})
            transcript = (response or {}).get('transcript')
            if not isinstance(transcript, str):
                raise web.HTTPBadGateway()
            result = {'transcript': transcript}
        elif path == AUDIO_SPEAK:
            if len(value) > 3000 or not value.strip():
                raise web.HTTPBadRequest()
            response = await stock_audio(path, {key: value}, limit=24 << 20)
            data_url = (response or {}).get('data_url')
            if not isinstance(data_url, str) or not SPEECH_DATA_URL.fullmatch(data_url):
                raise web.HTTPBadGateway()
            result = {'data_url': data_url}
        else:
            if not _voice_sdp(value, 64 << 10):
                raise web.HTTPBadRequest()
            # Stock v1.0.8 supports no per-call auth override. The stock profile
            # must stay in explicit subscription mode, not auto, during setup.
            status = await stock_audio(AUDIO_LIVE_STATUS, timeout=10, followup=True)
            if not _subscription_live_status(status):
                raise web.HTTPServiceUnavailable()
            response = await stock_audio(
                path, {'sdp': value, 'engine': 'gpt-live'}, limit=1 << 20, timeout=45
            )
            transport = (response or {}).get('transport')
            if (
                response is None
                or response.get('engine') != 'gpt-live'
                or response.get('protocol') != 'frameless_bidi'
                or 'auth_fallback' in response
                or 'release_id' in response
                or not isinstance(transport, dict)
                or transport.get('type') != 'webrtc'
                or not _voice_sdp(transport.get('sdp'), 256 << 10)
            ):
                raise web.HTTPBadGateway()
            result = {'sdp': transport['sdp']}
        return web.json_response(result, headers=outgoing)
    except web.HTTPException as error:
        return web.json_response(
            {'error': error.reason}, status=error.status, headers=outgoing
        )


def application(
    upstream_port, profile_home, origin, state, matrix=None, push_config=None
):
    app = web.Application(
        client_max_size=32 << 10, handler_args={'auto_decompress': False}
    )
    upstream = f'http://127.0.0.1:{upstream_port}'
    public = urlsplit(origin)

    @web.middleware
    async def monitor_http(req, handler):
        path = req.rel_url.raw_path
        operation = HTTP_OPERATIONS.get((req.method, path))
        if operation is None:
            if req.method == 'POST':
                if IMAGE_UPLOAD.fullmatch(path):
                    operation = 'image-upload'
                elif FILE_UPLOAD.fullmatch(path):
                    operation = 'file-upload'
            elif req.method in ('GET', 'HEAD') and (
                MEDIA.fullmatch(path) or IMAGE_INPUT.fullmatch(path)
                or FILE_OUTPUT.fullmatch(unquote(path))
            ):
                operation = 'media'
        if (
            not monitor or not operation or req.headers.getall('Host', []) != [public.netloc]
            or req.headers.get('Sec-Fetch-Site') not in (None, 'same-origin')
        ):
            return await handler(req)
        trace = trace_id(req.headers.get(TRACE_HEADER)) or str(uuid4())
        req[TRACE_HEADER] = trace
        observed = set()
        token = HTTP_TRACE.set((monitor, req, operation, trace, observed))
        try:
            result = await handler(req)
            if not observed and result.status >= 500 and result.status != 503:
                http_incident('proxy-http-error', 'proxy', result.status)
            return result
        except web.HTTPException as exc:
            if not observed and exc.status >= 500 and exc.status != 503:
                http_incident('proxy-http-error', 'proxy', exc.status)
            raise
        except (ConnectionResetError, asyncio.CancelledError):
            raise
        except Exception:
            http_incident('proxy-http-error', 'proxy', 500)
            raise
        finally:
            HTTP_TRACE.reset(token)

    async def response_headers(req, response):
        if trace := req.get(TRACE_HEADER):
            response.headers[TRACE_HEADER] = trace

    app.middlewares.append(monitor_http)
    app.on_response_prepare.append(response_headers)

    async def upstream_start(session, context, params):
        if current := HTTP_TRACE.get():
            params.headers[TRACE_HEADER] = current[3]

    async def upstream_end(session, context, params):
        if params.response.status >= 500:
            http_incident('stock-http-error', status=params.response.status)

    async def upstream_exception(session, context, params):
        if isinstance(params.exception, TimeoutError):
            http_incident('stock-timeout')
        elif isinstance(params.exception, ClientError):
            http_incident('stock-unavailable')

    async def no_redirect(*_):
        raise web.HTTPBadGateway()  # Never follow upstream redirects, including on an upgrade.

    async def clients(_):
        nonlocal client, topics, notifications, monitor
        topics = Topics(state, matrix, profile_home)
        try:
            monitor = IncidentMonitor(
                state.resolve().with_name(state.name + '.diagnostics'),
                ROOT, ASSETS, RPC, topics.images.key, topics.profile,
            )
        except OSError:
            logging.getLogger(__name__).warning('Wings diagnostics unavailable')
        if push_config:
            from channels_push import Push

            preview_socket = (
                matrix.with_name('preview.sock')
                if matrix and public.scheme == 'https'
                else None
            )
            notifications = Push(
                topics, json.loads(push_config.read_bytes()), preview_socket
            )
        trace = TraceConfig()
        trace.on_request_redirect.append(no_redirect)
        trace.on_request_start.append(upstream_start)
        trace.on_request_end.append(upstream_end)
        trace.on_request_exception.append(upstream_exception)
        async with ClientSession(
            cookie_jar=DummyCookieJar(),
            auto_decompress=False,
            skip_auto_headers={'Accept-Encoding'},
            timeout=ClientTimeout(total=None, sock_connect=5, sock_read=60),
            trace_configs=[trace],
        ) as client:
            tasks = [asyncio.create_task(topics.watch_unread())] if matrix else []
            if monitor:
                tasks.append(asyncio.create_task(monitor.run()))
            if notifications:
                tasks.append(asyncio.create_task(notifications.run()))
            try:
                yield
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                topics.close()

    client = topics = notifications = monitor = None
    app.cleanup_ctx.append(clients)

    async def retire_deliveries(_):
        try:
            topics.retire_deliveries()
        except sqlite3.Error:
            logging.getLogger(__name__).warning('Could not verify Wings delivery retirement')

    app.on_shutdown.append(retire_deliveries)

    async def serve(req):
        path = req.rel_url.raw_path
        if path in AUDIO_PATHS:
            return await _audio(req, client, upstream, path, origin, public)
        if req.headers.getall('Host', []) != [public.netloc]:
            raise web.HTTPForbidden()
        if req.method == 'POST' or path == '/api/ws':
            if req.headers.getall('Origin', []) != [origin]:
                raise web.HTTPForbidden()
        asset = 'index.html' if path == '/' else path[1:]
        query = req.rel_url.raw_query_string
        # Installed Chromium apps skip icon downloads if the manifest entries are unchanged.
        static_query = not query or (asset in ICONS and query == 'v=compact-stack')
        if req.method in ('GET', 'HEAD') and asset in ASSETS and static_query:
            if asset == 'index.html' and monitor:
                return web.Response(
                    body=monitor.document,
                    content_type='text/html',
                    headers={
                        'Cache-Control': 'no-store',
                        'Server-Timing': f'wings;desc=\"{monitor.build}\"',
                        'X-Content-Type-Options': 'nosniff',
                        'Content-Security-Policy': STATIC_CSP,
                    },
                )
            return web.FileResponse(
                ROOT / asset,
                headers={
                    'Cache-Control': 'no-cache',
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Security-Policy': STATIC_CSP,
                },
            )
        headers = select_headers(req.headers, REQUEST_HEADERS)
        # The externally configured scheme, never a caller-supplied forwarding header.
        headers['X-Forwarded-Proto'] = public.scheme
        params = req.query
        if monitor and req.method == 'POST' and path == '/auth/logout':
            monitor.forget(req, revoke=True)

        async def account():
            async with client.get(
                upstream + '/api/auth/me',
                headers=headers,
                allow_redirects=False,
                timeout=ClientTimeout(total=5),
            ) as auth:
                if auth.status in (401, 403):
                    if monitor:
                        monitor.forget(req)
                    raise web.HTTPUnauthorized()
                if auth.status != 200:
                    raise web.HTTPBadGateway()
                try:
                    return verified_account(await auth.json())
                except web.HTTPUnauthorized:
                    if monitor:
                        monitor.forget(req)
                    raise
                except (ValueError, AttributeError):
                    if monitor:
                        monitor.forget(req)
                    raise web.HTTPBadGateway() from None

        try:
            if path == '/api/ws':
                return await websocket(req, client, upstream, headers, topics, monitor)
            if not params and not req.query_string:
                if req.method == 'POST' and path == ROUTE:
                    if not monitor:
                        raise web.HTTPServiceUnavailable()
                    if req.headers.get('Sec-Fetch-Site') not in (None, 'same-origin'):
                        raise web.HTTPForbidden()
                    return await monitor.handle(req, account)
                if req.method == 'GET' and path == '/api/scheduled-jobs':
                    async with client.get(
                        upstream + '/api/cron/jobs',
                        headers=headers,
                        allow_redirects=False,
                        timeout=ClientTimeout(total=10),
                    ) as stock:
                        if stock.status in (401, 403):
                            raise web.HTTPUnauthorized()
                        if (
                            stock.status != 200
                            or stock.content_type != 'application/json'
                        ):
                            raise web.HTTPBadGateway()
                        data = bytearray()
                        async for chunk in stock.content.iter_chunked(65536):
                            data.extend(chunk)
                            if len(data) > 4 << 20:
                                raise web.HTTPBadGateway()
                    try:
                        jobs = scheduled_jobs(json.loads(data), topics)
                    except (ValueError, RecursionError):
                        raise web.HTTPBadGateway() from None
                    return web.json_response(
                        jobs, headers={'Cache-Control': 'no-store'}
                    )
                if req.method == 'POST' and path == '/api/notifications':
                    if not notifications:
                        raise web.HTTPNotFound()

                    return await notifications.handle(req, account)

                if req.method == 'POST' and (upload := IMAGE_UPLOAD.fullmatch(path)):
                    return await topics.images.upload(
                        req, client, upstream, headers, *upload.groups()
                    )
                if req.method == 'POST' and (upload := FILE_UPLOAD.fullmatch(path)):
                    return await topics.images.upload_file(
                        req, client, upstream, headers, upload[1]
                    )
                if req.method == 'GET' and (image := IMAGE_INPUT.fullmatch(path)):
                    return await topics.images.read(
                        client, upstream, headers, *image.groups()
                    )
            match = MEDIA.fullmatch(path)
            output = FILE_OUTPUT.fullmatch(unquote(path))
            if output and req.method in ('GET', 'HEAD') and not params:
                mac, name = output.groups()
                if not valid_file_name(name) or not hmac.compare_digest(
                    mac, topics.images.sign(f'output:{quote(name, safe="")}')
                ):
                    raise web.HTTPNotFound()
                path = '/api/files/download'
                params = {'path': str(profile_home / 'cache/generated/files' / name)}
            elif match and req.method in ('GET', 'HEAD') and not params:
                images, image, videos, video = match.groups()
                path = '/api/files/download' if image else '/api/files/stream'
                params = {
                    'path': str(
                        profile_home
                        / 'cache/generated'
                        / (images or videos)
                        / (image or video)
                    )
                }
            else:
                allowed = AUTH.get((req.method, path))
                if allowed is None or any(
                    key not in allowed or len(params.getall(key)) != 1 for key in params
                ):
                    raise web.HTTPNotFound()
            data = await req.read() if req.method == 'POST' else None
            async with client.request(
                req.method,
                upstream + path,
                params=params,
                headers=headers,
                data=data,
                allow_redirects=False,
            ) as stock:
                outgoing = select_headers(stock.headers, RESPONSE_HEADERS)
                outgoing.update(
                    {
                        'Cache-Control': 'no-store',
                        'Referrer-Policy': 'no-referrer',
                        'X-Content-Type-Options': 'nosniff',
                    }
                )
                if output and stock.status in (200, 206):
                    name = output[2]
                    mime = output_image_type(name)
                    outgoing['Content-Type'] = (
                        mime
                        if mime == stock.content_type
                        else 'application/octet-stream'
                    )
                    outgoing['Content-Disposition'] = (
                        f"attachment; filename*=UTF-8''{quote(name, safe='')}"
                    )
                response = web.StreamResponse(status=stock.status, headers=outgoing)
                await response.prepare(req)
                proof = (
                    bytearray() if monitor and stock.status == 200 and path in
                    ('/api/auth/me', '/api/auth/ws-ticket') else None
                )
                async for chunk in stock.content.iter_chunked(64 << 10):
                    if proof is not None:
                        if len(proof) + len(chunk) <= 4096:
                            proof.extend(chunk)
                        else:
                            proof = None
                    await response.write(chunk)
                if proof:
                    try:
                        identity = json.loads(proof)
                        if path == '/api/auth/me':
                            monitor.remember(
                                req, verified_account(identity),
                                monitor.build_version(req.headers.get(BUILD_HEADER)),
                            )
                        else:
                            monitor.ticket(req, identity.get('ticket'))
                    except (ValueError, AttributeError, RecursionError, web.HTTPUnauthorized):
                        if path == '/api/auth/me':
                            monitor.forget(req)
                elif monitor and stock.status in (200, 401, 403) and path == '/api/auth/me':
                    monitor.forget(req)
                await response.write_eof()
                return response
        except WSServerHandshakeError as error:
            if error.status in (401, 403):
                raise web.HTTPForbidden(
                    text='Stock Webapp refused this ticket.'
                ) from None
            raise web.HTTPBadGateway(text='Stock Webapp upgrade failed.') from None
        except TimeoutError:
            http_incident('stock-timeout')
            raise web.HTTPBadGateway(text='Stock Webapp unavailable.') from None
        except ClientError:
            http_incident('stock-unavailable')
            raise web.HTTPBadGateway(text='Stock Webapp unavailable.') from None

    app.router.add_route('*', '/{path:.*}', serve)
    return app


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument(
        '--upstream-port',
        type=int,
        required=True,
        help='Fixed stock Webapp port on 127.0.0.1',
    )
    parser.add_argument(
        '--topic-state',
        required=True,
        type=Path,
        help='Private durable topic-link SQLite path',
    )
    parser.add_argument(
        '--matrix-index',
        type=Path,
        help='Private, read-only Matrix projection (not a Hermes store)',
    )
    parser.add_argument(
        '--push-config',
        type=Path,
        help='Private Web Push key/contact JSON; requires a Matrix projection',
    )
    parser.add_argument(
        '--profile-home',
        type=Path,
        required=True,
        help='Absolute stock profile path, used only in upstream media URLs',
    )
    parser.add_argument(
        '--public-origin', help='Exact external origin (default: http://127.0.0.1:PORT)'
    )
    args = parser.parse_args()
    if args.push_config and not args.matrix_index:
        parser.error('--push-config requires --matrix-index')
    origin = args.public_origin or f'http://127.0.0.1:{args.port}'
    if not (
        0 < args.port <= 65535
        and 0 < args.upstream_port <= 65535
        and args.port != args.upstream_port
        and args.profile_home.is_absolute()
        and '..' not in args.profile_home.parts
        and args.topic_state.is_absolute()
        and re.fullmatch(r'https?://[A-Za-z0-9.-]+(:[0-9]+)?', origin)
    ):
        parser.error(
            'Expected distinct listener ports, absolute profile and state paths, and an exact HTTP(S) origin'
        )
    web.run_app(
        application(
            args.upstream_port,
            args.profile_home,
            origin,
            args.topic_state,
            args.matrix_index,
            args.push_config,
        ),
        host='127.0.0.1',
        port=args.port,
        access_log=None,
    )
