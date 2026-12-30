"""Opt-in delivery for Hermes results and content-free Wings incident alerts."""

import asyncio
import base64
import binascii
import hashlib
import json
import logging
import os
import re
import secrets
import stat
import time
from urllib.parse import urlsplit

from aiohttp import web

PROVIDERS = {
    'fcm.googleapis.com',
    'updates.push.services.mozilla.com',
    'web.push.apple.com',
}
TOKEN = re.compile(r'[A-Za-z0-9_-]+')
TOPIC = re.compile(r'(?:topic-[a-f0-9]{32}|local-[a-f0-9]{64})')
MAX_DEVICES = 16
WINDOW = 900
# Keep the existing scheduled cutoff column; no finite event can pass it when off.
SCHEDULED_OFF = float('inf')


def key(value, size):
    if not isinstance(value, str) or len(value) > 88 or not TOKEN.fullmatch(value):
        raise ValueError('invalid subscription key')
    raw = base64.urlsafe_b64decode(value + '=' * (-len(value) % 4))
    if len(raw) != size or base64.urlsafe_b64encode(raw).decode().rstrip('=') != value:
        raise ValueError('invalid subscription key')
    return raw


def subscription(body):
    from cryptography.hazmat.primitives.asymmetric.ec import (
        EllipticCurvePublicKey,
        SECP256R1,
    )

    endpoint = body['endpoint']
    if (
        not isinstance(endpoint, str)
        or len(endpoint) > 2048
        or not endpoint.isascii()
        or any(c <= ' ' for c in endpoint)
    ):
        raise ValueError('invalid endpoint')
    url = urlsplit(endpoint)
    if (
        url.scheme != 'https'
        or url.netloc not in PROVIDERS
        or not re.fullmatch(r'/[A-Za-z0-9_./:%=~-]+', url.path)
        or any(part in {'.', '..'} for part in url.path.split('/'))
        or url.query
        or url.fragment
    ):
        raise ValueError('unsupported push endpoint')
    keys = body['keys']
    key(keys['auth'], 16)
    EllipticCurvePublicKey.from_encoded_point(SECP256R1(), key(keys['p256dh'], 65))
    return {
        'endpoint': endpoint,
        'keys': {'auth': keys['auth'], 'p256dh': keys['p256dh']},
    }


class Push:
    def __init__(self, topics, config, preview_socket=None):
        from py_vapid import Vapid
        from pywebpush import webpush

        self.webpush = webpush
        self.topics = topics
        self.db = topics.db
        self.preview_socket = preview_socket
        self.deliveries = {}
        self.subject = config['subject']
        if not (
            isinstance(self.subject, str)
            and re.fullmatch(r'mailto:[^\s@]+@[^\s@]+', self.subject)
        ):
            raise ValueError('push subject must be a mailto contact')
        self.private = config['private_key']
        vapid = Vapid.from_string(self.private)
        from cryptography.hazmat.primitives import serialization

        self.public = (
            base64.urlsafe_b64encode(
                vapid.public_key.public_bytes(
                    serialization.Encoding.X962,
                    serialization.PublicFormat.UncompressedPoint,
                )
            )
            .decode()
            .rstrip('=')
        )
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS push_devices (
                id TEXT PRIMARY KEY, data TEXT NOT NULL, started REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS push_reply_devices (
                device TEXT PRIMARY KEY, started REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS push_preview_devices (
                device TEXT PRIMARY KEY, account TEXT NOT NULL, started REAL NOT NULL
            );
            CREATE TABLE IF NOT EXISTS push_sent (
                device TEXT NOT NULL, event TEXT NOT NULL, at REAL NOT NULL,
                PRIMARY KEY (device,event)
            );
            CREATE TABLE IF NOT EXISTS push_incident_devices (
                id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL,
                started REAL NOT NULL
            );
            CREATE TRIGGER IF NOT EXISTS push_remove_reply_device AFTER DELETE ON push_devices
            BEGIN
                DELETE FROM push_reply_devices WHERE device=old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS push_remove_preview AFTER DELETE ON push_devices
            BEGIN
                DELETE FROM push_preview_devices WHERE device=old.id;
            END;
            CREATE TRIGGER IF NOT EXISTS push_rekey AFTER UPDATE OF data ON push_devices
            WHEN new.data != old.data
            BEGIN
                DELETE FROM push_preview_devices WHERE device=old.id;
            END;
        ''')

    def _available(self):
        if not self.preview_socket:
            return False
        try:
            info = self.preview_socket.lstat()
            return (
                stat.S_ISSOCK(info.st_mode)
                and stat.S_IMODE(info.st_mode) == 0o600
                and info.st_uid == os.geteuid()
            )
        except OSError:
            return False

    def status(self, body, account=None):
        action = body.get('action')
        if action == 'key':
            return {'publicKey': self.public, 'previewAvailable': self._available()}
        if action not in ('status', 'set'):
            raise ValueError('invalid action')
        sub = subscription(body)
        device = hashlib.sha256(sub['endpoint'].encode()).hexdigest()
        data = json.dumps(sub)
        if action == 'set':
            kind, enabled = body['kind'], body['enabled']
            if (
                kind not in ('scheduled', 'replies', 'previews')
                or type(enabled) is not bool
            ):
                raise ValueError('invalid notification preference')
            if enabled and self.db.execute(
                'SELECT 1 FROM push_incident_devices WHERE id=?', (device,)
            ).fetchone():
                raise ValueError('diagnostics uses a separate subscription')
            now = time.time()
            with self.db:
                if not enabled or kind == 'previews':
                    existing = self.db.execute(
                        'SELECT data FROM push_devices WHERE id=?', (device,)
                    ).fetchone()
                    if existing and existing != (data,):
                        raise ValueError('subscription changed')
                if kind == 'previews':
                    if not account or not existing:
                        raise ValueError('not subscribed')
                    if enabled:
                        if not self._available():
                            raise ValueError('previews unavailable')
                        self.db.execute(
                            'INSERT INTO push_preview_devices VALUES (?,?,?) '
                            'ON CONFLICT(device) DO UPDATE SET account=excluded.account, '
                            'started=excluded.started WHERE account!=excluded.account',
                            (device, account, now),
                        )
                    else:
                        self.db.execute(
                            'DELETE FROM push_preview_devices WHERE device=?', (device,)
                        )
                    return self.preferences(device, data, account)
                if enabled:
                    if not self.db.execute(
                        'SELECT 1 FROM push_devices WHERE id=?', (device,)
                    ).fetchone() and (
                        self.db.execute('SELECT count(*) FROM push_devices').fetchone()[
                            0
                        ]
                        >= MAX_DEVICES
                    ):
                        raise ValueError('too many subscribed devices')
                    self.db.execute(
                        'INSERT INTO push_devices(id,data,started) VALUES (?,?,?) '
                        'ON CONFLICT(id) DO UPDATE SET data=excluded.data',
                        (device, data, SCHEDULED_OFF),
                    )
                if kind == 'scheduled':
                    self.db.execute(
                        'UPDATE push_devices SET started=? WHERE id=? AND (started=?)=?',
                        (
                            now if enabled else SCHEDULED_OFF,
                            device,
                            SCHEDULED_OFF,
                            enabled,
                        ),
                    )
                elif enabled:
                    self.db.execute(
                        'INSERT OR IGNORE INTO push_reply_devices VALUES (?,?)',
                        (device, now),
                    )
                else:
                    self.db.execute(
                        'DELETE FROM push_reply_devices WHERE device=?', (device,)
                    )
                state = self.preferences(device, data, account)
                if not state['scheduled'] and not state['replies']:
                    self.remove(device)
                    return self.preferences(device, data, account)
                return state
        return self.preferences(device, data, account)

    def preferences(self, device, data, account):
        row = self.db.execute(
            'SELECT d.started,r.device,p.account FROM push_devices d '
            'LEFT JOIN push_reply_devices r ON r.device=d.id '
            'LEFT JOIN push_preview_devices p ON p.device=d.id WHERE d.id=? AND d.data=?',
            (device, data),
        ).fetchone()
        state = {
            'scheduled': bool(row and row[0] != SCHEDULED_OFF),
            'replies': bool(row and row[1] is not None),
        }
        if account:
            state['previews'] = bool(row and row[2] == account)
        return state

    def remove(self, device):
        with self.db:
            self.db.execute('DELETE FROM push_devices WHERE id=?', (device,))
            self.db.execute('DELETE FROM push_sent WHERE device=?', (device,))

    def incident_preference(self, owner, body, enabled):
        sub = subscription(body)
        device = hashlib.sha256(sub['endpoint'].encode()).hexdigest()
        data = json.dumps(sub)
        with self.db:
            existing = self.db.execute(
                'SELECT owner,data FROM push_incident_devices WHERE id=?', (device,)
            ).fetchone()
            if enabled is None:
                return existing == (owner, data)
            if existing and existing != (owner, data):
                raise ValueError('subscription belongs to another account')
            if not enabled:
                self.db.execute('DELETE FROM push_incident_devices WHERE id=?', (device,))
                return False
            if self.db.execute(
                'SELECT 1 FROM push_devices WHERE id=?', (device,)
            ).fetchone():
                raise ValueError('diagnostics uses a separate subscription')
            if not existing:
                if self.db.execute('SELECT count(*) FROM push_incident_devices').fetchone()[0] >= MAX_DEVICES:
                    raise ValueError('too many diagnostic devices')
                self.db.execute(
                    'INSERT INTO push_incident_devices VALUES (?,?,?,?)',
                    (device, owner, data, time.time()),
                )
            return True

    async def deliver_incident(self, owner, stamp):
        if time.time() - stamp >= 300:
            return
        devices = self.db.execute(
            'SELECT id FROM push_incident_devices WHERE owner=? AND started<?', (owner, stamp)
        ).fetchall()
        for (device,) in devices:
            row = self.db.execute(
                'SELECT data FROM push_incident_devices WHERE id=? AND owner=? AND started<?',
                (device, owner, stamp),
            ).fetchone()
            if not row:
                continue
            code = await asyncio.to_thread(self.send, json.loads(row[0]), None, incident=True)
            if code in (404, 410):
                with self.db:
                    self.db.execute(
                        'DELETE FROM push_incident_devices WHERE id=? AND owner=? AND data=? AND started<?',
                        (device, owner, row[0], stamp),
                    )

    async def run_incidents(self, queue):
        while True:
            owner, stamp = await queue.get()
            try:
                await self.deliver_incident(owner, stamp)
            except Exception:
                logging.getLogger(__name__).warning('Wings incident alert delivery failed')

    def send(self, sub, topic, event=None, preview_key=None, *, incident=False):
        import requests
        from pywebpush import WebPushException

        class NoRedirect(requests.Session):
            def request(self, *args, **kwargs):
                kwargs['allow_redirects'] = False
                return super().request(*args, **kwargs)

        try:
            with NoRedirect() as session:
                session.trust_env = False
                payload = (
                    {'topic': topic, 'event': event}
                    if event
                    else {'topic': topic, 'test': True}
                )
                if incident:
                    payload = {'diagnostics': True}
                if event and preview_key:
                    payload['preview'] = base64.b64encode(preview_key).decode()
                response = self.webpush(
                    sub,
                    json.dumps(payload),
                    vapid_private_key=self.private,
                    vapid_claims={'sub': self.subject},
                    ttl=300,
                    timeout=8,
                    content_encoding='aes128gcm',
                    requests_session=session,
                )
                return response.status_code
        except WebPushException as error:
            return error.response.status_code if error.response is not None else 0
        except (requests.RequestException, ValueError):
            return 0

    def _topic(self, sid):
        return self.db.execute(
            '''SELECT t.id FROM topics t
            WHERE t.id=coalesce((SELECT topic FROM segments WHERE segment=?),?)''',
            (sid, sid),
        ).fetchone()

    async def _preview(self, body, account, authenticate):
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        if body.keys() != {'action', 'delivery', 'topic', 'event'}:
            return {}
        delivery = body['delivery']
        grant = self.deliveries.get(delivery)
        if not grant:
            return {}
        stamp, device, topic, sid, event, secret = grant
        if (body['topic'], body['event']) != (topic, event):
            return {}

        def authorized():
            matrix = self.topics.matrix
            if not (
                0 <= time.time() - stamp < WINDOW
                and self._available()
                and matrix.refresh()
                and self._topic(sid) == (topic,)
                and self.topics.current(topic) == sid
            ):
                return False
            replies = event.startswith('reply:')
            events = matrix.replies if replies else matrix.cron
            if [(s, t) for s, e, t in events if e == event] != [(sid, stamp)]:
                return False
            return self.db.execute(
                '''SELECT 1 FROM push_preview_devices p
                JOIN push_devices d ON d.id=p.device
                LEFT JOIN push_reply_devices r ON r.device=d.id
                WHERE d.id=? AND p.account=? AND p.started<?
                AND (CASE WHEN ? THEN r.started ELSE d.started END)<?''',
                (device, account, stamp, replies, stamp),
            ).fetchone()

        if not authorized():
            return {}
        try:
            async with asyncio.timeout(3):
                reader, writer = await asyncio.open_unix_connection(
                    self.preview_socket, limit=560
                )
                try:
                    writer.write(json.dumps([sid, event, stamp]).encode() + b'\n')
                    await writer.drain()
                    text = (await reader.readuntil(b'\n'))[:-1]
                finally:
                    writer.close()
                if (
                    not text
                    or len(text.decode()) > 140
                    or await authenticate() != account
                ):
                    return {}
        except (
            OSError,
            ValueError,
            asyncio.IncompleteReadError,
            asyncio.LimitOverrunError,
        ):
            return {}
        if self.deliveries.pop(delivery, None) != grant or not authorized():
            return {}
        # The one-time key arrived inside Web Push, never on the HTTP leg.
        iv = secrets.token_bytes(12)
        encrypted = AESGCM(secret).encrypt(iv, text, f'{topic}:{event}'.encode())
        return {'ciphertext': base64.b64encode(iv + encrypted).decode()}

    async def dispatch(self):
        now = time.time()
        self.deliveries = {
            k: v for k, v in self.deliveries.items() if now - WINDOW < v[0] <= now
        }
        if not self.topics.matrix.refresh():
            return
        with self.db:
            self.db.execute('DELETE FROM push_sent WHERE at<?', (now - WINDOW,))
        deferred = set()
        reply_cutoff = (
            '(SELECT r.started FROM push_reply_devices r WHERE r.device=d.id)'
        )
        for events, cutoff in (
            (self.topics.matrix.cron, 'd.started'),
            (self.topics.matrix.replies, reply_cutoff),
        ):
            for sid, event, stamp in reversed(events):
                if not now - WINDOW < stamp <= now:
                    continue
                row = self._topic(sid)
                if not row or not TOPIC.fullmatch(row[0]):
                    continue
                devices = self.db.execute(
                    f'''SELECT id FROM push_devices d WHERE {cutoff}<? AND NOT EXISTS
                        (SELECT 1 FROM push_sent s WHERE s.device=d.id AND s.event=?)''',
                    (stamp, event),
                ).fetchall()
                for (device,) in devices:
                    if device in deferred:
                        continue
                    # Another device's provider request may have yielded to a preference change.
                    sub = self.db.execute(
                        'SELECT d.data,p.started FROM push_devices d '
                        f'LEFT JOIN push_preview_devices p ON p.device=d.id WHERE d.id=? AND {cutoff}<? '
                        'AND NOT EXISTS (SELECT 1 FROM topic_unread_events '
                        'WHERE topic=? AND event=? AND seen=1)',
                        (device, stamp, row[0], event),
                    ).fetchone()
                    if not sub:
                        continue
                    secret = None
                    if sub[1] is not None and sub[1] < stamp and self._available():
                        # A provider can deliver before returning its acknowledgement.
                        secret = secrets.token_bytes(16)
                        delivery = base64.b64encode(
                            hashlib.sha256(secret).digest()
                        ).decode()
                        self.deliveries[delivery] = (
                            stamp,
                            device,
                            row[0],
                            sid,
                            event,
                            secret,
                        )
                    code = await asyncio.to_thread(
                        self.send, json.loads(sub[0]), row[0], event, secret
                    )
                    if secret and not 200 <= code < 300:
                        self.deliveries.pop(delivery, None)
                    if code in (404, 410):
                        self.remove(device)
                    elif 200 <= code < 300 or (400 <= code < 500 and code != 429):
                        with self.db:
                            self.db.execute(
                                'INSERT OR IGNORE INTO push_sent SELECT id,?,? FROM push_devices WHERE id=?',
                                (event, stamp, device),
                            )
                    else:
                        deferred.add(device)

    async def run(self):
        while True:
            try:
                await self.dispatch()
            except Exception:
                logging.getLogger(__name__).warning('Web Push delivery cycle failed')
            await asyncio.sleep(15)

    async def handle(self, request, authenticate):
        account = await authenticate()
        try:
            body = await request.json()
            if body == {'action': 'unread-count'}:
                result = {'unreadCount': self.topics.unread_count()}
            elif isinstance(body, dict) and body.get('action') == 'preview':
                result = await self._preview(body, account, authenticate)
            elif isinstance(body, dict) and body.get('action') == 'mark-read':
                if (
                    body.keys() != {'action', 'topic', 'event'}
                    or not isinstance(body['topic'], str)
                    or not TOPIC.fullmatch(body['topic'])
                ):
                    raise ValueError('invalid notification target')
                await self.topics.mark_read(body['topic'], body['event'])
                result = {}
            else:
                result = self.status(body, account)
        except (ValueError, TypeError, KeyError, AttributeError, binascii.Error):
            raise web.HTTPBadRequest(text='Invalid notification settings.') from None
        return web.json_response(result, headers={'Cache-Control': 'no-store'})
