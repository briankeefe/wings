import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import WSMsgType, web
from aiohttp.test_utils import TestClient, TestServer

from proxy import PROTOCOL, application


class SocketHeartbeatTest(unittest.IsolatedAsyncioTestCase):
    async def test_idle_pong_then_silence_releases_stock_before_reconnect(self):
        response = web.WebSocketResponse
        closed = asyncio.Queue()

        async def upstream(request):
            ws = response(protocols=[PROTOCOL])
            await ws.prepare(request)
            frames = [msg async for msg in ws]
            closed.put_nowait(frames)
            return ws

        def accelerated(*, heartbeat, **kwargs):
            return response(heartbeat=heartbeat / 60, **kwargs)

        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        stock = web.Application()
        stock.router.add_get('/api/ws', upstream)
        origin = 'http://wings.test'
        with patch.object(web, 'WebSocketResponse', accelerated):
            server = await self.enterAsyncContext(TestServer(stock))
            app = application(server.port, folder / 'profile', origin, folder / 'topics.sqlite')
            client = await self.enterAsyncContext(TestClient(TestServer(app)))

            async def connect(ticket):
                return await client.ws_connect(
                    '/api/ws', headers={'Host': 'wings.test', 'Origin': origin},
                    protocols=[PROTOCOL, 'hermes-gateway-ticket.' + ticket], autoping=False,
                )

            async with asyncio.timeout(5):
                ws = await connect('first')
                self.assertEqual((await ws.receive()).type, WSMsgType.PING)
                await ws.pong()
                self.assertEqual((await ws.receive()).type, WSMsgType.PING)
                self.assertEqual((await ws.receive()).type, WSMsgType.CLOSED)
                self.assertEqual(await closed.get(), [])

                fresh = await connect('second')
                self.assertEqual((await fresh.receive()).type, WSMsgType.PING)
                await fresh.close()
                self.assertEqual(await closed.get(), [])
