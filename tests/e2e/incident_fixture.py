"""Loopback-only stock transport fault injection and inert push sink for incident checks."""

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

from aiohttp import ClientSession, ClientTimeout, DummyCookieJar, WSMsgType, web
from multidict import CIMultiDict


async def relay_app(stock, directory):
    app = web.Application(client_max_size=20 << 20)
    modes = directory / 'fault'
    receipt = directory / 'stock-boundary.jsonl'
    upstream = f'http://127.0.0.1:{stock}'

    async def upstream_client(_):
        async with ClientSession(cookie_jar=DummyCookieJar(), timeout=ClientTimeout(total=75)) as client:
            app['stock'] = client
            yield

    def mode():
        return modes.read_text().strip() if modes.exists() else ''

    def record(entry):
        with receipt.open('a') as output:
            output.write(json.dumps(entry) + '\n')

    async def proxy(request):
        headers = CIMultiDict((k, v) for k, v in request.headers.items() if k.lower() not in {
            'connection', 'upgrade', 'transfer-encoding', 'sec-websocket-accept',
            'sec-websocket-extensions', 'sec-websocket-version', 'sec-websocket-key',
            'sec-websocket-protocol', 'content-length',
        })
        target = upstream + str(request.rel_url)
        client = app['stock']
        if request.path == '/api/ws':
            protocols = [p.strip() for p in request.headers['Sec-WebSocket-Protocol'].split(',')]
            ws = web.WebSocketResponse(protocols=['hermes-gateway-v1'], max_msg_size=32 << 20)
            async with client.ws_connect(target, protocols=protocols, headers=headers, max_msg_size=32 << 20) as peer:
                await ws.prepare(request)
                held = {}
                delayed = None

                async def release_preview(message):
                    while mode() == 'inbox-hold':
                        await asyncio.sleep(0.02)
                    await ws.send_str(message)

                async def browser():
                    async for msg in ws:
                        if msg.type != WSMsgType.TEXT:
                            break
                        frame = json.loads(msg.data)
                        method = frame.get('method')
                        if method == 'topic.list':
                            raise AssertionError('topic.list is Wings-local')
                        fault = mode()
                        if method == 'session.active_list' and fault in ('rpc-timeout', 'rpc-disconnect'):
                            # Fail one actual stock call, not the recovery connection behind it.
                            modes.unlink()
                            record({'method': method, 'id': frame['id']})
                            held[frame['id']] = fault
                        if str(frame.get('id')).startswith('inbox:') and fault == 'inbox-hold':
                            record({'method': method, 'params': frame['params']})
                            held[frame['id']] = fault
                        await peer.send_str(msg.data)

                async def hermes():
                    nonlocal delayed
                    async for msg in peer:
                        if msg.type != WSMsgType.TEXT:
                            break
                        frame = json.loads(msg.data)
                        if frame.get('id') in held:
                            if held[frame['id']] == 'inbox-hold':
                                delayed = asyncio.create_task(release_preview(msg.data))
                                continue
                            if held[frame['id']] == 'rpc-disconnect':
                                await ws.close(code=1011, message=b'disposable-private-canary')
                                return
                            continue  # The call reached real stock; hold its answer past the proxy deadline.
                        await ws.send_str(msg.data)

                tasks = [asyncio.create_task(browser()), asyncio.create_task(hermes())]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    if delayed:
                        tasks.append(delayed)
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                return ws
        async with client.request(request.method, target, headers=headers,
                                  data=await request.read(), allow_redirects=False) as result:
            fault = mode()
            if request.path == '/api/cron/jobs' and fault in ('http-fail', 'http-timeout', 'http-invalid'):
                record({'method': 'scheduled-jobs', 'id': headers.get('X-Wings-Trace'), 'status': result.status})
                if fault == 'http-timeout':
                    await asyncio.sleep(14)
                elif fault == 'http-invalid':
                    return web.Response(text='disposable-private-canary', content_type='application/json')
                else:
                    return web.Response(status=500, text='disposable-private-canary')
            body = await result.read()
            outgoing = CIMultiDict((k, v) for k, v in result.headers.items() if k.lower() not in {
                'content-length', 'connection', 'transfer-encoding', 'content-encoding'
            })
            return web.Response(body=body, headers=outgoing, status=result.status)

    app.cleanup_ctx.append(upstream_client)
    app.router.add_route('*', '/{path:.*}', proxy)
    return app


def run_push_proxy(src, directory, arguments):
    sys.path.insert(0, str(src))
    from channels_push import Push
    import proxy

    original = Push.__init__

    def init(self, *args):
        original(self, *args)

        def sink(subscription, data, **_):
            with (directory / 'push-sink.jsonl').open('a') as output:
                output.write(json.dumps([subscription['endpoint'].rsplit('/', 1)[1], json.loads(data)]) + '\n')
            return SimpleNamespace(status_code=201)

        self.webpush = sink  # No provider I/O in this process.

    Push.__init__ = init
    port, stock, origin, profile, state, matrix, push = arguments
    web.run_app(proxy.application(int(stock), Path(profile), origin, Path(state), Path(matrix), Path(push)),
                host='127.0.0.1', port=int(port), access_log=None)


if __name__ == '__main__':
    mode, *arguments = sys.argv[1:]
    if mode == 'relay':
        port, stock, directory = arguments
        web.run_app(relay_app(int(stock), Path(directory)), host='127.0.0.1', port=int(port), access_log=None)
    elif mode == 'proxy':
        src, directory, *args = arguments
        run_push_proxy(Path(src), Path(directory), args)
    else:
        raise ValueError('Unknown fixture mode')
