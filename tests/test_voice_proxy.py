import base64
import io
import wave
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from proxy import ChannelSocket, Refusal, Topics, application

STATUS = '/api/audio/voice-live/status'
SESSION = '/api/audio/voice-live/session'
TRANSCRIBE = '/api/audio/transcribe'
SPEAK = '/api/audio/speak'
OFFER = 'v=0\r\ns=offer\r\n'
ANSWER = 'v=0\r\ns=answer\r\n'
ORIGIN = 'https://wings.localhost'


def recording(frames, *, channels=1, rate=16000, truncate=False):
    data = io.BytesIO()
    with wave.open(data, 'wb') as wav:
        wav.setparams((channels, 2, rate, 0, 'NONE', 'not compressed'))
        wav.writeframes(bytes(frames * channels * 2))
    raw = data.getvalue()
    if truncate:
        raw = raw[:4] + (len(raw) - 10).to_bytes(4, 'little') + raw[8:-2]
    return 'data:audio/wav;base64,' + base64.b64encode(raw).decode('ascii')


class VoiceProxyTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        profile = Path(self.enterContext(TemporaryDirectory()))
        self.calls = []
        self.gpt = {
            'available': True,
            'auth': 'subscription',
            'credentials': {'subscription': True, 'api_key': True, 'nous': True},
            'source': 'ChatGPT subscription',
        }
        self.live_status = {'ok': True, 'engines': {'gpt-live': self.gpt}}
        self.live_answer = {
            'ok': True,
            'engine': 'gpt-live',
            'transport': {'type': 'webrtc', 'sdp': ANSWER},
            'protocol': 'frameless_bidi',
            'session': {'id': 'stock-only'},
        }
        self.rotate = False
        upstream = web.Application(client_max_size=3 << 20)
        upstream.router.add_route('*', '/{path:.*}', self.stock)
        stock = await self.enterAsyncContext(TestServer(upstream))
        self.client = await self.enterAsyncContext(
            TestClient(
                TestServer(
                    application(stock.port, profile, ORIGIN, profile / 'topics.sqlite')
                )
            )
        )

    async def stock(self, request):
        payload = await request.json() if request.method == 'POST' else None
        self.calls.append((request.path_qs, payload))
        if request.cookies.get('session') not in ('current', 'rotated'):
            return web.json_response({'error': 'stock-only'}, status=401)
        assert 'Authorization' not in request.headers
        assert 'X-Hermes-Session-Token' not in request.headers
        assert request.headers['X-Forwarded-Proto'] == 'https'
        if request.path == STATUS:
            if self.live_status is None:
                return web.json_response({'error': 'stock-only'}, status=503)
            response = web.json_response(self.live_status)
            if self.rotate:
                response.set_cookie('session', 'rotated', httponly=True, secure=True)
                response.set_cookie('new-refresh', 'secret', httponly=True, secure=True)
            return response
        if request.path == SESSION:
            if self.rotate:
                assert request.cookies.get('session') == 'rotated'
                assert request.cookies.get('new-refresh') == 'secret'
                assert request.cookies.get('binding') == 'original'
            return web.json_response(self.live_answer)
        if request.path == TRANSCRIBE:
            return web.json_response(
                {'ok': True, 'transcript': '', 'provider': 'stock-only'}
            )
        if request.path == SPEAK:
            return web.json_response(
                {
                    'ok': True,
                    'data_url': 'data:audio/mpeg;base64,SUQz',
                    'provider': 'stock-only',
                    'path': 'stock-only',
                }
            )
        return web.json_response({'unexpected': True})

    async def request(self, method, path, *, status=200, headers=None, **kwargs):
        outgoing = {
            'Host': 'wings.localhost',
            'Cookie': 'session=current; binding=original',
            'Sec-Fetch-Site': 'same-origin',
        }
        if method == 'POST':
            outgoing['Origin'] = ORIGIN
        outgoing.update(headers or {})
        response = await self.client.request(method, path, headers=outgoing, **kwargs)
        self.assertEqual(response.status, status)
        if response.content_type == 'application/json':
            self.assertEqual(response.headers['Cache-Control'], 'no-store')
        return response

    async def test_requires_same_origin_and_stock_session_and_hides_unlisted_routes(
        self,
    ):
        await self.request(
            'POST', SPEAK, headers={'Origin': ''}, json={'text': 'hi'}, status=403
        )
        await self.request(
            'GET', STATUS, headers={'Origin': 'https://evil.localhost'}, status=403
        )
        await self.request(
            'GET', STATUS, headers={'Sec-Fetch-Site': 'same-site'}, status=403
        )
        await self.request(
            'GET', STATUS, headers={'Host': 'evil.localhost'}, status=403
        )
        await self.request(
            'GET',
            STATUS,
            headers={'Cookie': '', 'Authorization': 'Bearer secret'},
            status=401,
        )
        await self.request('GET', STATUS + '?profile=other', status=404)
        await self.request(
            'POST', SESSION + '?profile=other', json={'sdp': OFFER}, status=404
        )
        await self.request('GET', '/api/audio/voice-config', status=404)
        await self.request('POST', '/api/audio/voice-live/release', json={}, status=404)
        self.assertEqual(self.calls, [])
        reply = await self.request(
            'GET', STATUS, headers={'Cookie': 'session=invalid'}, status=401
        )
        self.assertEqual(await reply.json(), {'error': 'Unauthorized'})
        reply = await self.request(
            'GET',
            STATUS,
            headers={
                'Authorization': 'Bearer secret',
                'X-Hermes-Session-Token': 'secret',
            },
        )
        self.assertEqual(await reply.json(), {'available': True})

    async def test_chained_audio_bounds_and_public_shape(self):
        for invalid in (
            'data:audio/webm;base64,SUQz',
            'data:audio/wav;base64,!invalid!',
            recording(3, channels=2),
            recording(3, rate=48000),
            recording(3, truncate=True),
            recording(0),
            recording(960001),
        ):
            await self.request(
                'POST', TRANSCRIBE, json={'data_url': invalid}, status=400
            )
        await self.request(
            'POST', SPEAK, json={'text': 'hi', 'profile': 'other'}, status=400
        )
        await self.request('POST', SPEAK, json={'text': 'a' * 3001}, status=400)
        await self.request('POST', SPEAK, data='{}', status=415)
        await self.request(
            'POST',
            SPEAK,
            data=bytes(64 << 10),
            headers={'Content-Type': 'application/json'},
            status=413,
        )
        self.assertEqual(self.calls, [])
        wav = recording(960000)
        response = await self.request('POST', TRANSCRIBE, json={'data_url': wav})
        self.assertEqual(await response.json(), {'transcript': ''})
        text = '🦜' * 3000
        response = await self.request('POST', SPEAK, json={'text': text})
        self.assertEqual(
            await response.json(), {'data_url': 'data:audio/mpeg;base64,SUQz'}
        )
        self.assertEqual(
            self.calls, [(TRANSCRIBE, {'data_url': wav}), (SPEAK, {'text': text})]
        )

    async def test_live_fail_closed_and_rechecks_before_post(self):
        first = await self.request('GET', STATUS)
        self.assertEqual(await first.json(), {'available': True})
        for unconfirmed in (
            None,
            {'ok': True, 'available': True, 'mode': 'gpt-live'},
            *(
                {'ok': True, 'engines': {'gpt-live': {**self.gpt, **change}}}
                for change in (
                    {'auth': 'auto'},
                    {'auth': 'api_key'},
                    {'auth': 'nous'},
                    {'source': 'OpenAI API key'},
                    {'source': 'Nous subscription'},
                    {'credentials': {'subscription': 1}},
                    {'available': 1},
                )
            ),
        ):
            self.live_status = unconfirmed
            response = await self.request('GET', STATUS)
            self.assertEqual(await response.json(), {'available': False})
            await self.request('POST', SESSION, json={'sdp': OFFER}, status=503)
        self.assertTrue(all(path == STATUS for path, _ in self.calls))

    async def test_live_session_pins_engine_and_requires_a_subscription_answer(self):
        for payload in (
            {'sdp': OFFER, 'auth': 'api_key'},
            {'sdp': OFFER, 'engine': 'grok-live'},
            {'sdp': OFFER, 'profile': 'other'},
            {'sdp': 'not SDP'},
        ):
            await self.request('POST', SESSION, json=payload, status=400)
        self.assertEqual(self.calls, [])
        self.rotate = True
        response = await self.request('POST', SESSION, json={'sdp': OFFER})
        self.assertEqual(await response.json(), {'sdp': ANSWER})
        self.assertEqual(len(response.headers.getall('Set-Cookie')), 2)
        self.assertEqual(
            self.calls,
            [(STATUS, None), (SESSION, {'sdp': OFFER, 'engine': 'gpt-live'})],
        )
        original = self.live_answer
        for bad_answer in (
            {'auth_fallback': {'to': 'api_key'}},
            {'release_id': 'nous'},
            {'protocol': 'live'},
            {'engine': 'grok-live'},
            {'transport': {'sdp': ANSWER}},
            {'transport': {'type': 'webrtc', 'sdp': True}},
        ):
            self.live_answer = {**original, **bad_answer}
            response = await self.request(
                'POST', SESSION, json={'sdp': OFFER}, status=502
            )
            self.assertEqual(await response.json(), {'error': 'Bad Gateway'})

    async def test_prompt_voice_fields_do_not_bypass_topic_guards(self):
        profile = Path(self.enterContext(TemporaryDirectory()))
        topics = Topics(profile / 'topics.sqlite', None, profile)
        self.addCleanup(topics.close)
        topic = topics.create('Voice', 'a' * 32)['session_id']
        sid = 'local-' + 'b' * 64
        with topics.db:
            topics.db.execute('INSERT INTO segments VALUES (?,?,0)', (topic, sid))
            topics.db.execute(
                'INSERT INTO topic_instructions VALUES (?,?)', (topic, 'Be brief.')
            )
        socket = ChannelSocket(None, None, topics)
        socket.profile = topics.profile
        socket.listed.add(topic)
        socket.children[sid] = topic
        submitted = []
        busy = False

        async def stock(method, params):
            if method == 'session.active_list':
                return {'sessions': []}
            if method == 'session.resume':
                return {'session_id': sid, 'running': busy, 'pending': []}
            self.assertEqual(method, 'prompt.submit')
            submitted.append(params.copy())
            return {}

        socket.call = stock
        base = dict(
            session_id=sid,
            topic_id=topic,
            expected_target=sid,
            submission_id='c' * 32,
            text='Hello',
            require_idle=True,
        )
        for fields in (
            {'voice_turn': 1},
            {'voice_turn': False},
            {'surface': 'hud'},
            {'voice_context': 'hidden'},
            {'surface': 'voice-live', 'voice_turn': True},
            {'surface': 'voice-live', 'voice_context': 'x' * 6001},
            {'text': ['not a string']},
        ):
            with self.assertRaises(Refusal) as denied:
                await socket.dispatch('prompt.submit', {**base, **fields})
            self.assertEqual(denied.exception.error['data']['reason'], 'invalid_params')
        busy = True
        with self.assertRaises(Refusal) as denied:
            await socket.dispatch('prompt.submit', {**base, 'voice_turn': True})
        self.assertEqual(denied.exception.error['data']['reason'], 'topic_busy')
        self.assertEqual(submitted, [])
        busy = False
        await socket.dispatch('prompt.submit', {**base, 'voice_turn': True})
        await socket.dispatch(
            'prompt.submit',
            {
                **base,
                'submission_id': 'd' * 32,
                'surface': 'voice-live',
                'voice_context': 'Recent speech',
            },
        )
        self.assertIs(submitted[0]['voice_turn'], True)
        self.assertEqual(
            (submitted[1]['surface'], submitted[1]['voice_context']),
            ('voice-live', 'Recent speech'),
        )
        for prompt in submitted:
            self.assertEqual(
                prompt['text'], 'Topic instructions:\nBe brief.\n\nMessage:\nHello'
            )
