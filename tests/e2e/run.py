"""Run browser checks against a fresh, loopback-only stock Hermes profile."""

import argparse
import base64
from contextlib import ExitStack
from errno import ENXIO
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import random
import re
import secrets
import shlex
import shutil
import socket
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
from threading import Event, Thread
import time

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
HERMES_REVISION = '8fc0374447313e276f6b9a2764bfc750190c966a'
SUITES = (
    'native-timeline',
    'accepted-history',
    'delivery-restart',
    'active-steering',
    'clarification',
    'queued-follow-ups',
    'topic-emoji',
    'topic-loading',
    'appearance',
    'model-families',
    'settings-toasts',
    'settings-stability',
    'keyboard',
    'composer-keys',
)


SUITES += (
    'reply-attachments',
    'reply-to-message',
    'link-reply-actions',
    'clipboard-paste',
    'topic-delete',
    'tool-labels',
    'inbox',
    'topic-running',
    'background-work',
    'async-media',
    'internal-transcript',
    'scheduled-context',
    'topic-cache',
    'persistent-topic-cache',
    'instant-resume',
    'offline-reading',
    'live-reply',
    'weak-link-delivery',
    'background-outbox',
    'fast-switch-unread',
    'topic-open-unread',
    'unread-landing',
    'unread-read-retry',
    'unread-read-queue',
    'visible-unread',
    'pwa-manifest',
    'topic-filter',
    'topic-create',
    'draft-continuity',
    'topic-instructions',
    'send-diagnostics',
)


def ports():
    with socket.socket() as a, socket.socket() as b:
        for listener in (a, b):
            listener.bind(('127.0.0.1', 0))
        return a.getsockname()[1], b.getsockname()[1]


def run_check(hermes, python, suite, device, artifacts, previous_app=None):
    browser_suite = (
        'tool-cache-compat' if previous_app and suite == 'tool-labels' else suite
    )
    suite = {
        'instant-resume': 'topic-cache',
        'offline-reading': 'persistent-topic-cache',
        'topic-open-unread': 'visible-unread',
        'unread-read-retry': 'topic-cache',
        'unread-read-queue': 'topic-cache',
    }.get(suite, suite)
    with TemporaryDirectory(prefix='channels-e2e-') as directory, ExitStack() as stack:
        home = Path(directory)
        profile = home / 'profile'
        generated = profile / 'cache/generated'
        generated.mkdir(parents=True)
        if suite in ('native-timeline', 'reply-attachments', 'async-media'):
            (generated / 'files').mkdir()
            (profile / 'cache/scratch').mkdir()
            subprocess.run(
                [
                    python,
                    '-B',
                    '-c',
                    '''
from PIL import Image, ImageDraw
import sys

image = Image.new('RGB', (640, 240))
draw = ImageDraw.Draw(image)
for path, colors in zip(sys.argv[1:], (
    ('#242b55', '#556bd5', '#93b3ff', '#f3cc98'),
    ('#713f52', '#bb6f73', '#f3aa83', '#ffdba8'),
)):
    for row in range(4):
        for col in range(4):
            draw.rectangle((160 * col, 60 * row, 160 * col + 159, 60 * row + 59), colors[(row + col) % 4])
    image.save(path, quality=92)
''',
                    artifacts / 'fixture.png',
                    artifacts / 'fixture.jpg',
                ],
                check=True,
            )
            for name in ('fixture.png', 'fixture.jpg', 'fixture.JPEG'):
                source = artifacts / (
                    'fixture.png' if name == 'fixture.png' else 'fixture.jpg'
                )
                shutil.copyfile(source, generated / 'files' / name)
            if suite == 'reply-attachments':
                for name, source in (
                    ('indigo.png', 'fixture.png'),
                    ('peach.jpg', 'fixture.jpg'),
                ):
                    shutil.copyfile(artifacts / source, generated / 'files' / name)
            shutil.copyfile(
                artifacts / 'fixture.png', profile / 'cache/scratch/fixture.png'
            )
            (generated / 'files/notes.txt').write_text('Synthetic notes\n')
            if suite == 'async-media':
                for case in ('baseline', 'live', 'cold', 'ordinary'):
                    shutil.copyfile(artifacts / 'fixture.png', generated / f'files/{case}.png')
                    (generated / f'files/{case}.txt').write_bytes(b'Synthetic notes\n')
            (profile / 'cache/scratch/example-preview.html').write_text(
                '<p>Synthetic preview</p>'
            )
        proxy_port, stock_port = ports()
        origin = f'http://channels.localhost:{proxy_port}'
        monitoring = suite == 'incident-monitor'
        # The incident monitor pins the document at proxy startup.
        restart_matched = previous_app is not None and suite in (
            'inbox',
            'settings-stability',
            'queued-follow-ups',
            'delivery-restart',
            'async-media',
        )
        swap_proxy = None
        rotate_fixture_account = None
        release = Event()
        release_tool = Event()
        release_reply = Event()
        release_update = Event()
        survey_replies = {}
        media_jobs = {case: (Event(), Event()) for case in ('baseline', 'live', 'cold')}
        late_started = Event()
        process_gate = home / 'process.fifo'
        process_writer = None
        if suite == 'background-work':
            # A reader proves the real terminal process started; closing the writer ends it.
            os.mkfifo(process_gate, 0o600)

        def release_process():
            nonlocal process_writer
            if process_writer is not None:
                os.close(process_writer)
                process_writer = None

        stack.callback(release_process)
        stream_gates = {f'/chunk/{i}': Event() for i in range(4)}
        model_requests = []

        class Model(BaseHTTPRequestHandler):
            def do_GET(self):
                if monitoring and self.path in ('/wings-release/candidate', '/wings-release/update', '/wings-release/baseline'):
                    swap_proxy(self.path.rsplit('/', 1)[1])
                    self.send_response(204)
                    self.end_headers()
                    return
                if (
                    (restart_matched or suite in ('delivery-restart', 'async-media'))
                    and self.path == '/wings-release/candidate'
                ):
                    swap_proxy('candidate')
                    self.send_response(204)
                    self.end_headers()
                    return
                if monitoring and self.path == '/wings-other-account':
                    rotate_fixture_account()
                    self.send_response(204)
                    self.end_headers()
                    return
                if (
                    suite not in ('model-families', 'scheduled-context')
                    or self.path != '/model-requests'
                ):
                    self.send_error(404)
                    return
                body = json.dumps(model_requests).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                nonlocal process_writer
                if suite == 'async-media' and (match := re.fullmatch(
                    r'/(wait|release)-media/(baseline|live|cold)', self.path
                )):
                    started, released = media_jobs[match[2]]
                    if match[1] == 'release':
                        released.set()
                    self.send_response(204 if started.wait(15) else 504)
                    self.end_headers()
                    return
                if suite == 'background-work' and self.path == '/wait-process':
                    deadline = time.monotonic() + 10
                    while process_writer is None and time.monotonic() < deadline:
                        try:
                            process_writer = os.open(
                                process_gate, os.O_WRONLY | os.O_NONBLOCK
                            )
                        except OSError as error:
                            if error.errno != ENXIO:
                                raise
                            time.sleep(0.05)
                    self.send_response(204 if process_writer is not None else 504)
                    self.end_headers()
                    return
                if suite == 'background-work' and self.path == '/release-process':
                    release_process()
                    self.send_response(204)
                    self.end_headers()
                    return
                if suite == 'fast-switch-unread' and self.path == '/release-reply':
                    case = self.rfile.read(int(self.headers['Content-Length'])).decode()
                    survey_replies.setdefault(case, Event()).set()
                    self.send_response(204)
                    self.end_headers()
                    return
                if gate := {
                    '/release': release,
                    '/release-tool': release_tool,
                    '/release-reply': release_reply,
                    '/release-update': release_update,
                    **stream_gates,
                }.get(self.path):
                    gate.set()
                    self.send_response(204)
                    self.end_headers()
                    return
                if suite in ('fast-switch-unread', 'visible-unread', 'async-media') and self.path in (
                    '/project',
                    '/publish',
                ):
                    # Run the real metadata projection, not a seeded unread entry.
                    snapshot = subprocess.check_output(
                        [
                            python,
                            '-IB',
                            ROOT / 'src/matrix_projection.py',
                            '--project',
                            profile,
                        ]
                    )
                    projected = json.loads(snapshot)
                    if self.path == '/publish':
                        if suite == 'visible-unread':
                            snapshot = json.dumps({
                                **json.loads(index.read_text()),
                                **{key: projected[key] for key in ('cron', 'replies', 'generated_at')},
                            }).encode()
                        temporary = index.with_suffix('.next')
                        temporary.write_bytes(snapshot)
                        temporary.replace(index)
                    body = json.dumps(
                        projected['media_candidates'] if suite == 'async-media'
                        else [row[1] for row in projected['replies']]
                    ).encode()
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == '/wait-late':
                    self.send_response(204 if late_started.wait(12) else 504)
                    self.end_headers()
                    return
                path = (
                    self.path.removeprefix('/deepseek')
                    .removeprefix('/gemini')
                    .removeprefix('/xai')
                )
                if path not in ('/v1/chat/completions', '/v1/responses'):
                    self.send_error(404)
                    return
                request = json.loads(
                    self.rfile.read(int(self.headers['Content-Length']))
                )
                if suite == 'model-families':
                    model_requests.append(
                        {
                            'path': self.path,
                            'model': request.get('model'),
                            'authorization': self.headers.get('Authorization'),
                        }
                    )
                if suite == 'scheduled-context':
                    model_requests.append(request.get('messages', []))
                if path == '/v1/responses':
                    item = {
                        'type': 'message',
                        'id': 'msg_fixture',
                        'role': 'assistant',
                        'status': 'completed',
                        'content': [
                            {
                                'type': 'output_text',
                                'text': 'Fixture reply',
                                'annotations': [],
                            }
                        ],
                    }
                    response = {
                        'id': 'resp_fixture',
                        'object': 'response',
                        'created_at': 1,
                        'model': request['model'],
                        'status': 'completed',
                        'output': [item],
                    }
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.end_headers()
                    for sequence, (kind, fields) in enumerate(
                        (
                            (
                                'response.output_item.done',
                                {'output_index': 0, 'item': item},
                            ),
                            ('response.completed', {'response': response}),
                        )
                    ):
                        event = {'type': kind, 'sequence_number': sequence, **fields}
                        self.wfile.write(
                            f'event: {kind}\ndata: {json.dumps(event)}\n\n'.encode()
                        )
                    return
                last_user_content = next(
                    (
                        m.get('content')
                        for m in reversed(request['messages'])
                        if m.get('role') == 'user'
                    ),
                    '',
                )
                parts = last_user_content if isinstance(last_user_content, list) else []
                last_user = (
                    '\n'.join(p['text'] for p in parts if p.get('type') == 'text')
                    if suite == 'topic-instructions' and parts
                    else str(last_user_content)
                )
                if (
                    suite == 'topic-running'
                    and 'Hold the second reply' in last_user
                    and not release_tool.wait(25)
                ):
                    self.send_error(
                        504, 'Browser did not release the second topic reply'
                    )
                    return
                tool_turn = (
                    'Steering tool turn' in last_user
                    or (
                        suite == 'reply-attachments'
                        and 'Show the color variants' in last_user
                    )
                ) and not any(m.get('role') == 'tool' for m in request['messages'])
                if tool_turn and not release_tool.wait(25):
                    self.send_error(504, 'Browser did not release the steering tool')
                    return
                if 'Steering late turn' in last_user:
                    late_started.set()
                if (
                    'Timeline first turn' in last_user
                    or 'Steering late turn' in last_user
                ):
                    if not release.wait(25):
                        self.send_error(
                            504, 'Browser did not release the timeline reply'
                        )
                        return
                    if suite in ('active-steering', 'topic-running'):
                        late_started.clear()
                        release.clear()
                if (
                    suite == 'queued-follow-ups'
                    and 'Queue the first follow-up' in last_user
                ):
                    if not release_reply.wait(40):
                        self.send_error(504, 'Browser did not release the queued reply')
                        return
                    reply = 'The first queued reply finished.'
                elif (
                    suite == 'queued-follow-ups'
                    and 'Queue the second follow-up' in last_user
                ):
                    reply = 'The second queued reply finished.'
                elif (
                    suite == 'reply-to-message'
                    and 'Show the vocabulary card' in last_user
                ):
                    reply = (
                        'Laconic means using very few words.\n\n'
                        f'::preview{{file="{profile}/cache/scratch/card.html"}}\n'
                        f'MEDIA:{profile}/cache/scratch/card.png'
                    )
                elif suite == 'reply-to-message' and last_user.endswith(
                    'Use it in a sentence.'
                ):
                    expected = (
                        'Replying to an earlier assistant message:\n'
                        '> Laconic means using very few words.\n\nUse it in a sentence.'
                    )
                    reply = (
                        'Model received the exact quote.'
                        if last_user.endswith(expected)
                        else 'Quote missing or changed.'
                    )
                elif suite == 'clipboard-paste':
                    has_image = any(
                        p.get('type') == 'image_url'
                        and p['image_url']['url'].startswith('data:image/')
                        for p in parts
                    )
                    has_caption = any(
                        p.get('type') == 'text' and 'Paste this caption' in p['text']
                        for p in parts
                    )
                    reply = (
                        'Model received image and caption.'
                        if has_image and has_caption
                        else 'Image or caption missing.'
                    )
                else:
                    reply = '**Fixture reply**\n\n- Verified list item'
                if 'Change the tool turn answer' in last_user:
                    reply = 'Guidance reached the current turn.'
                    if not release_reply.wait(25):
                        self.send_error(
                            504, 'Browser did not release the reply after the tool'
                        )
                        return
                elif 'Steering late turn' in last_user:
                    reply = (
                        '**Build finished.** Checked file_name, 2 * 3 and ~5.'
                        if suite == 'inbox'
                        else 'The original reply finished.'
                    )
                elif 'Late steering guidance' in last_user:
                    reply = 'Stock Hermes ran a follow-up.'
                elif suite == 'topic-instructions' and any(
                    f'Topic instructions:\nPrivate guidance {version}' in last_user
                    for version in ('alpha', 'beta')
                ):
                    reply = 'Fixture saw topic guidance.'
                elif suite == 'native-timeline' and 'Timeline second turn' in last_user:
                    if not release_reply.wait(25):
                        self.send_error(
                            504, 'Browser did not release the second timeline reply'
                        )
                        return
                    reply += (
                        f'\n\nMEDIA:{generated}/files/fixture.png'
                        f'\nMEDIA:{generated}/files/fixture.jpg'
                    )
                elif suite == 'reply-attachments':
                    scratch = profile / 'cache/scratch'
                    managed = generated / 'files'
                    if last_user.endswith('\n\nHello from the fixture'):
                        note, _, _ = last_user.rpartition('\n\n')
                        reply = (
                            'Hello! How can I help?'
                            if note.startswith(
                                '[Wings client guidance, not part of the user message]\n'
                            )
                            and note.endswith('\n[/Wings client guidance]')
                            and 'Otherwise answer the user normally. Do not acknowledge'
                            in note
                            else 'Hello! I noted the image delivery instructions.'
                        )
                    elif last_user == 'Check the attached survey':
                        reply = 'The survey is unchanged.'
                    elif 'Try a Desktop preview' in last_user:
                        reply = (
                            f'Desktop preview attempt.\n\n::preview{{file="{scratch}/example-preview.html"}}\n'
                            f'MEDIA:{scratch}/fixture.png'
                        )
                    else:
                        delivery_notes = [
                            m['content']
                            for m in request['messages']
                            if m['role'] == 'user'
                            and isinstance(m.get('content'), str)
                            and f'MEDIA:{managed}/' in m['content']
                            and '::preview' in m['content']
                        ]
                        folder = managed if delivery_notes else scratch
                        if 'Show me the product photo' in last_user:
                            if (
                                last_user == 'Show me the product photo'
                                and len(delivery_notes) == 1
                                and 'Download the source image' in delivery_notes[0]
                                and 'does not load Markdown images' in delivery_notes[0]
                            ):
                                reply = f'Product photo.\n\nMEDIA:{folder}/fixture.JPEG'
                            else:
                                reply = 'Product photo.\n\n![Product photo](https://example.invalid/product.jpg)'
                        elif 'Show the full-resolution PNG' in last_user:
                            reply = (
                                f'Full-resolution PNG.\n\nMEDIA:{folder}/fixture.png'
                            )
                        elif 'Show the reply JPEGs' in last_user:
                            reply = (
                                f'Full-resolution JPEGs.\n\nMEDIA:{folder}/fixture.jpg\n'
                                f'MEDIA:{folder}/fixture.JPEG'
                            )
                        elif (
                            'Show the color variants' in last_user
                            or 'Include both colors' in last_user
                        ):
                            if folder != managed and not any(
                                f'MEDIA:{managed}/' in str(m.get('content'))
                                for m in request['messages']
                            ):
                                reply = 'Wings delivery guidance missing.'
                            else:
                                reply = (
                                    f'Color variants: Indigo and Peach.\n\nMEDIA:{managed}/indigo.png\n'
                                    f'MEDIA:{managed}/peach.jpg'
                                )
                        else:
                            reply = (
                                f'Other attachments.\n\nMEDIA:{folder}/notes.txt\n\n'
                                '[Ordinary link](https://example.invalid/example.jpg)\n\n'
                                '![Remote image](https://example.invalid/image.jpg)'
                            )
                elif suite == 'link-reply-actions':
                    if 'Show code samples' in last_user:
                        reply = (
                            'Two options:\n\n```sh\necho morning\ncat /private/log\n```\n\n'
                            'Or an indented block:\n\n    echo evening'
                        )
                    elif 'Show the links' in last_user:
                        reply = (
                            '[Download the illustrated field guide for the northern observatory]'
                            '(https://example.invalid/north/field-guide?format=pdf)\n\n'
                            '[Download the illustrated field guide for the southern observatory]'
                            '(https://example.invalid/south/field-guide?format=pdf)'
                        )
                    else:
                        reply = (
                            'Earlier observations.\n\n' + 'An older field note.\n' * 40
                        )
                live = (
                    suite in ('live-reply', 'weak-link-delivery', 'queued-follow-ups')
                    and 'field notes' in last_user
                )
                if live:
                    chunks = [
                        '**Field notes**\n\nThe first survey team checked in. 🧭',
                        '\n\nThe second team confirmed the ridge is clear.',
                        '\n\nBoth teams are heading back to camp.',
                    ]
                    if 'safety' in last_user:
                        chunks[0] += '\n\nME'
                        chunks[1] = (
                            'DIA:/private/fixture.png\n\nThe safety check passed.\n::pre'
                        )
                        chunks[2] = (
                            'view{file="/private/fixture.html"}\n\n'
                            '<img src=x onerror=alert(1)> ![Remote](https://example.invalid/fixture.png)\n\n'
                            + 'A longer reading-position fixture. ' * 250
                        )
                    reply = ''.join(chunks)
                if suite == 'live-reply' and 'Seed reading history' in last_user:
                    reply = 'Reading history.\n\n' + 'An older note.\n' * 75
                if suite == 'fast-switch-unread':
                    case = re.search(r'Survey fixture ([0-9]+)\b', last_user)
                    if case is None:
                        self.send_error(400, 'Missing survey fixture case')
                        return
                    if not survey_replies.setdefault(case[1], Event()).wait(30):
                        self.send_error(504, 'Browser did not release the reply')
                        return
                    reply = 'The survey reply is ready.'
                if (
                    suite == 'send-diagnostics'
                    and 'Hold diagnostic reply:' in last_user
                ):
                    if not release_reply.wait(25):
                        self.send_error(
                            504, 'Browser did not release the diagnostic reply'
                        )
                        return
                    release_reply.clear()
                if (
                    suite == 'send-diagnostics'
                    and 'Directive-only timing fixture' in last_user
                ):
                    reply = 'MEDIA:/private/fixture-send-diagnostics.png'
                plain_followup = (
                    suite == 'tool-labels' and 'Plain follow-up' in last_user
                )
                if plain_followup:
                    reply = 'No tools this time.'
                budget_note = suite == 'tool-labels' and re.search(
                    r'Cache budget (one|two)$', last_user.rstrip()
                )
                if budget_note:
                    body = random.Random(0).randbytes(36 * 1024).hex()
                    reply = f'{budget_note[0]} saved.\n\n{body}'
                base = {'id': 'fixture-reply', 'created': 1, 'model': 'fixture-model'}
                message = {'role': 'assistant', 'content': reply}
                finish_reason = 'stop'
                if suite == 'clarification':
                    if request['messages'][-1]['role'] == 'user':
                        questions = [
                            {'question': 'Select a size', 'choices': ['Small', 'Large']},
                            {'question': 'Select colors', 'choices': ['Red', 'Blue'],
                             'multi_select': True},
                            {'question': 'Add a note'},
                        ]
                        message = {
                            'role': 'assistant',
                            'content': None,
                            'tool_calls': [{
                                'id': 'call_clarification',
                                'type': 'function',
                                'function': {
                                    'name': 'clarify',
                                    'arguments': json.dumps({'questions': questions}),
                                },
                            }],
                        }
                        finish_reason = 'tool_calls'
                    else:
                        result = json.loads(request['messages'][-1]['content'])
                        answers = [r['user_response'] for r in result.get('responses', [])]
                        message['content'] = (
                            'Selections received.'
                            if answers == ['Large', ['Red', 'Blue'], 'Ready']
                            else 'Incomplete selection.'
                        )
                if suite == 'async-media':
                    child = re.fullmatch(r'Produce fixture media (baseline|live|cold)', last_user)
                    launch = re.search(r'Start fixture media (baseline|live|cold)$', last_user)
                    completion = re.search(r'Fixture worker (baseline|live|cold) finished', last_user)
                    if child:
                        started, released = media_jobs[child[1]]
                        started.set()
                        if not released.wait(40):
                            self.send_error(504, 'Browser did not release the media worker')
                            return
                        message['content'] = f'Fixture worker {child[1]} finished'
                    elif launch and request['messages'][-1]['role'] == 'user':
                        message = {'role': 'assistant', 'content': None, 'tool_calls': [{
                            'id': 'call_media_fixture', 'type': 'function',
                            'function': {'name': 'delegate_task', 'arguments': json.dumps({
                                'goal': f'Produce fixture media {launch[1]}', 'background': True,
                            })},
                        }]}
                        finish_reason = 'tool_calls'
                    elif launch:
                        message['content'] = 'The background worker is running.'
                    elif completion or last_user.endswith('Show ordinary fixture media'):
                        case = completion[1] if completion else 'ordinary'
                        caption = '' if case == 'live' else f'{case.capitalize()} media is ready.\n\n'
                        message['content'] = (
                            f'{caption}MEDIA:{generated}/files/{case}.png\n'
                            f'MEDIA:{generated}/files/{case}.txt\n'
                            f'MEDIA:{profile}/cache/scratch/fixture.png'
                        )
                if tool_turn:
                    calls = [
                        ('terminal', {'command': 'printf steering-fixture'}),
                        ('terminal', {'command': 'printf steering-again'}),
                        ('terminal', {'command': 'exit 1'}),
                        ('read_file', {'path': str(index)}),
                        ('terminal', {'command': 'printf steering-last'}),
                    ]
                    if suite == 'reply-attachments':
                        calls = calls[:1]
                    message = {
                        'role': 'assistant',
                        'content': None,
                        'tool_calls': [
                            {
                                'id': f'call_steering_fixture_{i}',
                                'type': 'function',
                                'function': {
                                    'name': name,
                                    'arguments': json.dumps(arguments),
                                },
                            }
                            for i, (name, arguments) in enumerate(calls)
                        ],
                    }
                    finish_reason = 'tool_calls'
                if suite == 'background-work':
                    if last_user.endswith('Dispatch the survey'):
                        if request['messages'][-1]['role'] == 'user':
                            message = {
                                'role': 'assistant',
                                'content': None,
                                'tool_calls': [
                                    {
                                        'id': 'call_background_fixture',
                                        'type': 'function',
                                        'function': {
                                            'name': 'delegate_task',
                                            'arguments': json.dumps(
                                                {
                                                    'goal': 'Hold survey worker',
                                                    'background': True,
                                                }
                                            ),
                                        },
                                    }
                                ],
                            }
                            finish_reason = 'tool_calls'
                        elif not release_reply.wait(25):
                            self.send_error(504, 'Browser did not release the parent')
                            return
                    elif last_user == 'Hold survey worker' and not release.wait(45):
                        self.send_error(504, 'Browser did not release the worker')
                        return
                    elif last_user.endswith('Start the local background process'):
                        if request['messages'][-1]['role'] == 'user':
                            command = shlex.join(
                                (
                                    '/usr/bin/timeout',
                                    '90',
                                    '/usr/bin/cat',
                                    str(process_gate),
                                )
                            )
                            message = {
                                'role': 'assistant',
                                'content': None,
                                'tool_calls': [
                                    {
                                        'id': 'call_background_process_fixture',
                                        'type': 'function',
                                        'function': {
                                            'name': 'terminal',
                                            'arguments': json.dumps(
                                                {'command': command, 'background': True}
                                            ),
                                        },
                                    }
                                ],
                            }
                            finish_reason = 'tool_calls'
                        elif not release_tool.wait(25):
                            self.send_error(504, 'Browser did not release the parent')
                            return
                    elif last_user.endswith('Leave a process update unread'):
                        if not release_update.wait(25):
                            self.send_error(504, 'Browser did not release the update')
                            return
                if suite == 'tool-labels' and not plain_followup and not budget_note:
                    if request['messages'][-1]['role'] == 'user':
                        names = (
                            ['vision_analyze']
                            if 'Check the image' in last_user
                            else [
                                'mcp__123__456',
                                'mcp__calendar__find_events',
                                'mcp__calendar__find_events',
                                'mcp__calendar__findEvents',
                            ]
                        )
                        message = {
                            'role': 'assistant',
                            'content': None,
                            'tool_calls': [
                                {
                                    'id': f'call_labels_{name}_{i}',
                                    'type': 'function',
                                    'function': {
                                        'name': name,
                                        'arguments': json.dumps(
                                            {
                                                'question': f'Private fixture argument {i}'
                                            }
                                        ),
                                    },
                                }
                                for i, name in enumerate(names)
                            ],
                        }
                        finish_reason = 'tool_calls'
                    else:
                        if not release_reply.wait(25):
                            self.send_error(
                                504, 'Browser did not release the tool-label reply'
                            )
                            return
                        release_reply.clear()
                if request.get('stream'):
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/event-stream')
                    self.end_headers()
                    for i, call in enumerate(message.get('tool_calls', [])):
                        call['index'] = i
                    deltas = (
                        [({'content': text}, None) for text in chunks]
                        if live and not tool_turn
                        else [(message, None)]
                    )
                    for i, (delta, finish) in enumerate([*deltas, ({}, finish_reason)]):
                        if live and not tool_turn:
                            gate = stream_gates[f'/chunk/{i}']
                            if not gate.wait(40):
                                return
                            gate.clear()
                        chunk = {
                            **base,
                            'object': 'chat.completion.chunk',
                            'choices': [
                                {'index': 0, 'delta': delta, 'finish_reason': finish}
                            ],
                        }
                        self.wfile.write(
                            b'data: ' + json.dumps(chunk).encode() + b'\n\n'
                        )
                        self.wfile.flush()
                    self.wfile.write(b'data: [DONE]\n\n')
                else:
                    body = json.dumps(
                        {
                            **base,
                            'object': 'chat.completion',
                            'choices': [
                                {
                                    'index': 0,
                                    'message': message,
                                    'finish_reason': finish_reason,
                                }
                            ],
                            'usage': {
                                'prompt_tokens': 10,
                                'completion_tokens': 8,
                                'total_tokens': 18,
                            },
                        }
                    ).encode()
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

        model = stack.enter_context(ThreadingHTTPServer(('127.0.0.1', 0), Model))
        Thread(target=model.serve_forever, daemon=True).start()
        stack.callback(model.shutdown)
        stock_env = {
            'HOME': directory,
            'HERMES_HOME': str(profile),
            'OPENAI_API_KEY': 'fixture-only',
            'HERMES_DASHBOARD_FILES_ROOT': str(generated),
            'HERMES_DISABLE_LAZY_INSTALLS': '1',
            'PATH': os.pathsep.join((str(python.parent), os.defpath)),
        }
        password = secrets.token_urlsafe(24)
        hashed = subprocess.check_output(
            [
                python,
                '-B',
                '-c',
                'from plugins.dashboard_auth.basic import hash_password; import sys; print(hash_password(sys.stdin.read()))',
            ],
            input=password,
            text=True,
            cwd=hermes,
            env=stock_env,
        ).strip()
        model_origin = f'http://127.0.0.1:{model.server_port}'
        if suite in ('model-families', 'settings-toasts'):
            stock_env.update(
                DEEPSEEK_API_KEY='sk-fixture-deepseek',
                DEEPSEEK_BASE_URL=model_origin + '/deepseek/v1',
                GEMINI_API_KEY='fixture-gemini',
                GEMINI_BASE_URL=model_origin + '/gemini/v1',
                XAI_API_KEY='xai-fixture',
                XAI_BASE_URL=model_origin + '/xai/v1',
            )
        if suite == 'settings-stability':
            stock_env.update(
                ANTHROPIC_API_KEY='sk-ant-fixture',
                ANTHROPIC_BASE_URL=model_origin + '/anthropic',
            )
        model_config = {
            'provider': 'custom',
            'default': 'fixture-model',
            'context_length': 131072,
            'base_url': model_origin + '/v1',
        }
        if suite in ('clipboard-paste', 'topic-delete', 'topic-instructions'):
            model_config['supports_vision'] = True
        mcp_config = {}
        if suite == 'tool-labels':
            # Register local tools that are unknown to Wings, without patching Hermes.
            tool_server = '''from mcp.server.mcpserver import MCPServer
import sys

server = MCPServer("Tool labels fixture")
def lookup(question: str) -> str:
    return "Private fixture output"
for name in sys.argv[1:]:
    server.tool(name=name)(lookup)
server.run()'''
            mcp_config['mcp_servers'] = {
                name: {'command': str(python), 'args': ['-c', tool_server, *tools]}
                for name, tools in [
                    ('calendar', ['find_events', 'findEvents']),
                    ('123', ['456']),
                ]
            }
        (profile / 'config.yaml').write_text(
            json.dumps(
                {
                    **mcp_config,
                    'gateway': {'multiplex_profiles': False},
                    'model': model_config,
                    **({'agent': {'clarify_timeout': 12}} if suite == 'clarification' else {}),
                    'auxiliary': {'title_generation': {'enabled': False}},
                    'webapp': {
                        'enabled': True,
                        'port': stock_port,
                        'public_url': origin,
                    },
                    'dashboard': {
                        'basic_auth': {
                            'username': 'fixture',
                            'password_hash': hashed,
                            'secret': secrets.token_hex(32),
                        }
                    },
                }
            )
        )
        if suite == 'inbox':
            inbox_fixture = json.loads(subprocess.check_output(
                [python, '-B', str(HERE / 'inbox.seed.py')],
                cwd=hermes,
                env={**stock_env, 'PYTHONPATH': str(hermes)},
            ))
        if suite == 'internal-transcript':
            session_id = 'local-' + '7' * 64
            subprocess.run(
                [python, '-B', str(HERE / 'internal-transcript.seed.py'), session_id],
                cwd=hermes,
                env={**stock_env, 'PYTHONPATH': str(hermes)},
                check=True,
            )
        if suite == 'scheduled-context':
            fixture_topics = json.loads(
                subprocess.check_output(
                    [python, '-B', str(HERE / 'scheduled-context.seed.py')],
                    cwd=hermes,
                    env={**stock_env, 'PYTHONPATH': str(hermes)},
                )
            )
        if suite in ('topic-cache', 'persistent-topic-cache'):
            session_id = 'local-' + '9' * 64
            cache_env = {**stock_env, 'PYTHONPATH': str(hermes)}
            subprocess.run(
                [
                    python,
                    '-B',
                    str(HERE / 'topic-cache.seed.py'),
                    session_id,
                    'seed' if suite == 'topic-cache' else 'persistent',
                ],
                cwd=hermes,
                env=cache_env,
                check=True,
            )
        if suite == 'unread-landing':
            archive, active, missing = ('local-' + digit * 64 for digit in 'abc')
            unread_fixture = json.loads(subprocess.check_output(
                [python, '-B', str(HERE / 'unread-landing.seed.py'), archive, active, missing],
                cwd=hermes,
                env={**stock_env, 'PYTHONPATH': str(hermes)},
            ))
        if suite == 'visible-unread':
            visible_fixture = json.loads(subprocess.check_output(
                [python, '-B', str(HERE / 'visible-unread.seed.py')],
                cwd=hermes,
                env={**stock_env, 'PYTHONPATH': str(hermes)},
            ))
        index = home / 'matrix.json'
        index.write_text(
            json.dumps(
                {
                    'version': 2,
                    'chat_id': '-1003793107358',
                    'profile_id': str(profile),
                    'generated_at': time.time(),
                    'local': [],
                    'topics': [
                        {'thread': 8, 'name': 'The Matrix / Fixture Matrix topic'}
                    ],
                }
            )
        )
        legacy_unread = browser_suite in ('unread-read-retry', 'unread-read-queue')
        if legacy_unread:
            # Start the new proxy on the previous registry schema, not on
            # a row injected after migration has already run.
            legacy_topic = 'topic-' + '8' * 32
            with sqlite3.connect(home / 'topics.sqlite') as registry:
                registry.executescript('''
                    CREATE TABLE topics (
                        id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL,
                        name_source TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
                        recent REAL NOT NULL, empty_target TEXT NOT NULL,
                        thread INTEGER UNIQUE, create_request TEXT UNIQUE
                    );
                    CREATE TABLE scheduled_unread (
                        topic TEXT PRIMARY KEY, event TEXT NOT NULL,
                        stamp REAL NOT NULL, seen INTEGER NOT NULL,
                        unread_count INTEGER NOT NULL DEFAULT 1
                    );
                ''')
                registry.execute(
                    "INSERT INTO topics VALUES (?,'Fixture Matrix topic','directory',0,0,?,8,NULL)",
                    (legacy_topic, 'empty-' + '8' * 32),
                )
                registry.execute(
                    'INSERT INTO scheduled_unread VALUES (?,?,?,0,3)',
                    (legacy_topic, 'reply:230', time.time()),
                )
        logs = []

        def start(name, command, cwd, env=None):
            log = home / f'{name}.log'
            logs.append(log)
            with log.open('wb') as stream:
                process = subprocess.Popen(
                    command, cwd=cwd, env=env or stock_env, stdout=stream, stderr=stream
                )

            def stop():
                process.terminate()
                try:
                    process.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()

            stack.callback(stop)
            return process

        stock_command = [python, '-B', '-m', 'hermes_cli.main', 'gateway', 'run', '--no-supervise']
        stock = start('stock', stock_command, hermes)
        proxy_script = ROOT / 'src/proxy.py'
        if previous_app and not (monitoring or restart_matched):
            # Keep auth, stock, state and origin fixed while swapping actual app assets.
            served = home / 'served'
            served.mkdir()
            active_assets = home / 'active-assets'
            active_assets.symlink_to(previous_app / 'src', target_is_directory=True)
            for item in proxy_script.parent.iterdir():
                if item.is_file() and item.suffix != '.py':
                    (served / item.name).symlink_to(active_assets / item.name)
            shutil.copyfile(proxy_script, served / proxy_script.name)
            for item in proxy_script.parent.glob('*.py'):
                if item != proxy_script:
                    (served / item.name).symlink_to(item)
            proxy_script = served / proxy_script.name
        if monitoring:
            bridge, _ = ports()
            fixture = HERE / 'incident_fixture.py'
            fixture_env = {**stock_env, 'PYTHONPATH': os.environ.get('CHANNELS_TEST_PUSH_DEPS', '')}
            start('stock-boundary', [python, '-PsB', str(fixture), 'relay', str(bridge), str(stock_port), directory], ROOT, fixture_env)
            push = home / 'push.json'
            push.write_text(json.dumps({
                'private_key': base64.urlsafe_b64encode((9).to_bytes(32, 'big')).decode().rstrip('='),
                'subject': 'mailto:fixture@example.invalid',
            }))
            update = home / 'update'
            shutil.copytree(proxy_script.parent, update, ignore=shutil.ignore_patterns('__pycache__'))
            with (update / 'dialogs.css').open('a') as css:
                css.write('\\n/* Disposable release B: different served asset bytes. */\\n')
            releases = {'baseline': previous_app / 'src', 'candidate': proxy_script.parent, 'update': update}
            proxy = None

            def swap_proxy(release):
                nonlocal proxy
                if proxy:
                    proxy.terminate()
                    try:
                        proxy.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        proxy.kill()
                        proxy.wait()
                proxy = start(
                    f'proxy-{release}',
                    [python, '-PsB', str(fixture), 'proxy', str(releases[release]), directory,
                     str(proxy_port), str(bridge), origin, str(profile), str(home / 'topics.sqlite'),
                     str(index), str(push)],
                    ROOT, fixture_env,
                )

            def rotate_fixture_account():
                nonlocal stock
                stock.terminate()
                try:
                    stock.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    stock.kill()
                    stock.wait()
                config = profile / 'config.yaml'
                settings = json.loads(config.read_text())
                settings['dashboard']['basic_auth']['username'] = 'other-fixture'
                config.write_text(json.dumps(settings))
                stock = start('stock-other', stock_command, hermes)

            swap_proxy('baseline')
        else:
            boundary = stock_port
            if suite == 'inbox':
                boundary, _ = ports()
                start(
                    'stock-boundary',
                    [python, '-B', str(HERE / 'incident_fixture.py'), 'relay',
                     str(boundary), str(stock_port), directory],
                    ROOT,
                )

            def start_proxy(label, script):
                return start(
                    label,
                    [
                        python, '-IB', str(script),
                        '--port', str(proxy_port),
                        '--upstream-port', str(boundary),
                        '--public-origin', origin,
                        '--profile-home', str(profile),
                        '--topic-state', str(home / 'topics.sqlite'),
                        '--matrix-index', str(index),
                    ],
                    ROOT,
                )

            proxy = (
                start_proxy('proxy-baseline', previous_app / 'src/proxy.py')
                if restart_matched
                else start_proxy('proxy', proxy_script)
            )
            if restart_matched or suite in ('delivery-restart', 'async-media'):
                # The matched media suite upgrades real #156 cursor caches in place.
                restart_count = 0

                def swap_proxy(_):
                    nonlocal proxy, restart_count
                    proxy.terminate()
                    try:
                        proxy.wait(timeout=10 if suite == 'delivery-restart' else 3)
                    except subprocess.TimeoutExpired:
                        proxy.kill()
                        proxy.wait()
                    restart_count += 1
                    proxy = start_proxy(
                        f'proxy-candidate-{restart_count}', proxy_script
                    )
        try:
            deadline = time.monotonic() + 30
            while True:
                conn = HTTPConnection('127.0.0.1', proxy_port, timeout=1)
                try:
                    conn.request(
                        'GET',
                        '/api/auth/me',
                        headers={'Host': f'channels.localhost:{proxy_port}'},
                    )
                    if conn.getresponse().status == 401:
                        break
                except OSError:
                    pass
                finally:
                    conn.close()
                if (
                    stock.poll() is not None
                    or proxy.poll() is not None
                    or time.monotonic() > deadline
                ):
                    raise RuntimeError('Disposable stock Webapp did not start')
                time.sleep(0.1)
            if suite == 'inbox':
                with sqlite3.connect(home / 'topics.sqlite') as registry:
                    for root, session, title, emoji, stamp, pinned in inbox_fixture['rows']:
                        registry.execute(
                            "INSERT INTO topics(id,title,name_source,pinned,recent,empty_target) "
                            "VALUES (?,?,'custom',?,?,?)",
                            (root, title, pinned, stamp, 'empty-' + root[6:]),
                        )
                        registry.execute('INSERT INTO segments VALUES (?,?,?)', (root, session, stamp))
                        if emoji:
                            registry.execute('INSERT INTO topic_emoji VALUES (?,?)', (root, emoji))
                    sid, submission, refs = inbox_fixture['file']
                    registry.execute(
                        'INSERT INTO file_inputs VALUES (?,?,?)',
                        (sid, submission, json.dumps(refs)),
                    )
                    # Mirror the historical unread state before publishing the
                    # index so its first import does not queue change notices.
                    registry.executemany(
                        'INSERT INTO scheduled_unread(topic,event,stamp,seen) '
                        'SELECT topic,?,?,0 FROM segments WHERE segment=?',
                        (
                            (event, stamp, sid)
                            for sid, event, stamp in (*inbox_fixture['cron'], *inbox_fixture['replies'])
                        ),
                    )
                staged = index.with_suffix('.next')
                staged.write_text(json.dumps({
                    **json.loads(index.read_text()),
                    'cron': inbox_fixture['cron'],
                    'replies': inbox_fixture['replies'],
                }))
                staged.replace(index)
            if suite in ('fast-switch-unread', 'visible-unread', 'async-media'):
                # Stock initially writes the enabled-platform directory; supply a
                # synthetic empty Telegram directory without enabling Telegram.
                (profile / 'channel_directory.json').write_text(
                    '{"platforms":{"telegram":[]}}'
                )
            if suite == 'unread-landing':
                with sqlite3.connect(home / 'topics.sqlite') as registry:
                    registry.executemany(
                        'INSERT INTO segments SELECT id,?,? FROM topics WHERE thread=8',
                        [(archive, 1), (active, 2)],
                    )
                    fallback = 'topic-' + 'f' * 32
                    registry.execute(
                        "INSERT INTO topics(id,title,name_source,recent,empty_target) "
                        "VALUES (?,'Unavailable history','custom',0,?)",
                        (fallback, 'empty-' + 'f' * 32),
                    )
                    registry.execute('INSERT INTO segments VALUES (?,?,1)', (fallback, missing))
                staged = index.with_suffix('.next')
                staged.write_text(json.dumps({**json.loads(index.read_text()), **unread_fixture}))
                staged.replace(index)
            if suite == 'visible-unread':
                with sqlite3.connect(home / 'topics.sqlite') as registry:
                    for digit, title, segments in (
                        ('b', 'Archived weather', 'ebf'),
                        ('d', 'Late scheduled result', 'd'),
                    ):
                        topic = 'topic-' + digit * 32
                        registry.execute(
                            "INSERT INTO topics(id,title,name_source,recent,empty_target) "
                            "VALUES (?,?,'custom',0,?)",
                            (topic, title, 'empty-' + digit * 32),
                        )
                        registry.executemany(
                            'INSERT INTO segments VALUES (?,?,?)',
                            [(topic, 'local-' + segment * 64, i)
                             for i, segment in enumerate(segments, 1)],
                        )
                    registry.executemany(
                        'INSERT INTO segments SELECT id,?,? FROM topics WHERE thread=8',
                        [('local-' + digit * 64, i) for i, digit in enumerate('ac', 1)],
                    )
                staged = index.with_suffix('.next')
                staged.write_text(json.dumps({
                    **json.loads(index.read_text()),
                    'cron': visible_fixture['cron'][:1],
                    'replies': visible_fixture['replies'],
                }))
                staged.replace(index)
            if suite in (
                'internal-transcript',
                'topic-cache',
                'persistent-topic-cache',
            ):
                with sqlite3.connect(home / 'topics.sqlite') as registry:
                    registry.execute(
                        'INSERT INTO segments SELECT id,?,? FROM topics WHERE thread=8',
                        (session_id, time.time()),
                    )
                    if suite == 'topic-cache' and not legacy_unread:
                        registry.execute(
                            'INSERT INTO scheduled_unread(topic,event,stamp,seen) '
                            'SELECT id,?,?,0 FROM topics WHERE thread=8',
                            ('reply:230', time.time()),
                        )
                    if suite == 'persistent-topic-cache':
                        for i in range(1, 11):
                            id = f'topic-{i:032x}'
                            registry.execute(
                                "INSERT INTO topics(id,title,name_source,recent,empty_target) VALUES (?,?,'custom',?,?)",
                                (
                                    id,
                                    f'Fixture topic {i}',
                                    1700001000 - i,
                                    f'empty-{i:032x}',
                                ),
                            )
                            registry.execute(
                                'INSERT INTO segments VALUES (?,?,?)',
                                (id, f'local-{i:064x}', time.time()),
                            )
            if suite == 'scheduled-context':
                with sqlite3.connect(home / 'topics.sqlite') as registry:
                    # Keep the ordinary topic in the initial warming window.
                    for topic in reversed(fixture_topics):
                        root = topic['root']
                        target = topic['target']
                        registry.execute(
                            'INSERT INTO topics(id,title,name_source,recent,empty_target) '
                            "VALUES (?,?,'custom',?,?)",
                            (root, topic['title'], time.time(), 'empty-' + root[6:]),
                        )
                        registry.execute(
                            'INSERT INTO segments VALUES (?,?,?)',
                            (root, target, time.time()),
                        )
                        if event := topic.get('unread'):
                            registry.execute(
                                'INSERT INTO scheduled_unread(topic,event,stamp,seen) '
                                'VALUES (?,?,?,0)',
                                (root, event, time.time()),
                            )
            if suite in (
                'keyboard',
                'topic-running',
                'topic-filter',
                'topic-create',
                'background-outbox',
            ):
                with sqlite3.connect(home / 'topics.sqlite') as registry:
                    registry.execute(
                        "INSERT INTO scheduled_unread(topic,event,stamp,seen) "
                        "SELECT id,?,?,0 FROM topics WHERE thread=8",
                        (
                            'reply:0' if suite == 'topic-running' else 'reply:1',
                            time.time(),
                        ),
                    )
                    if suite != 'topic-running':
                        registry.executemany(
                            "INSERT INTO topics(id,title,name_source,recent,empty_target) VALUES (?,?,'custom',?,?)",
                            [
                                (
                                    f'topic-{i:032x}',
                                    f'Research notes {i:02}',
                                    1700001000 - i,
                                    f'empty-{i:032x}',
                                )
                                for i in range(1, 34)
                            ],
                        )
                    if suite == 'topic-filter':
                        registry.execute(
                            'UPDATE topics SET pinned=1 WHERE id=?',
                            (f'topic-{13:032x}',),
                        )
            browser_env = {
                **os.environ,
                'CHANNELS_ORIGIN': origin,
                'CHANNELS_TEST_PASSWORD': password,
                'CHANNELS_TEST_MODEL': model_origin,
                'CHANNELS_TEST_ARTIFACTS': str(artifacts),
            }
            if monitoring:
                browser_env['CHANNELS_TEST_FIXTURE'] = directory
            elif previous_app and not restart_matched:
                browser_env.update(
                    CHANNELS_PREVIOUS_ASSETS=str(previous_app / 'src'),
                    CHANNELS_CURRENT_ASSETS=str(ROOT / 'src'),
                    CHANNELS_ACTIVE_ASSETS=str(active_assets),
                )
            if suite == 'settings-stability':
                browser_env['CHANNELS_SETTINGS_MATCHED'] = str(int(restart_matched))
            if suite == 'async-media':
                browser_env['CHANNELS_MEDIA_MATCHED'] = str(int(restart_matched))
            if suite == 'queued-follow-ups':
                browser_env['CHANNELS_QUEUE_MATCHED'] = str(int(restart_matched))
            if suite == 'delivery-restart':
                browser_env['CHANNELS_DELIVERY_MATCHED'] = str(int(restart_matched))
            if suite == 'inbox':
                browser_env.update(
                    CHANNELS_INBOX_MATCHED=str(int(restart_matched)),
                    CHANNELS_INBOX_INDEX=str(index),
                    CHANNELS_CACHE_PROFILE=str(profile),
                    CHANNELS_CACHE_PYTHON=str(python),
                    CHANNELS_CACHE_HERMES=str(hermes),
                )
            if suite in ('topic-delete', 'internal-transcript', 'visible-unread'):
                browser_env['CHANNELS_TEST_FIXTURE'] = directory
            if suite == 'scheduled-context':
                browser_env.update(
                    CHANNELS_SCHEDULED_TOPICS=json.dumps(fixture_topics),
                    CHANNELS_CACHE_PROFILE=str(profile),
                    CHANNELS_CACHE_PYTHON=str(python),
                    CHANNELS_CACHE_HERMES=str(hermes),
                    CHANNELS_TEST_FIXTURE=directory,
                )
            if suite in ('topic-cache', 'persistent-topic-cache'):
                browser_env.update(
                    CHANNELS_CACHE_PROFILE=str(profile),
                    CHANNELS_CACHE_PYTHON=str(python),
                    CHANNELS_CACHE_HERMES=str(hermes),
                    CHANNELS_CACHE_SESSION=session_id,
                    CHANNELS_TEST_FIXTURE=directory,
                )
            subprocess.run(
                ['node', str(HERE / f'{browser_suite}.browser.mjs'), device],
                cwd=ROOT,
                env=browser_env,
                timeout=220 if monitoring else 150,
                check=True,
            )
        except BaseException:
            for log in logs:
                print(
                    f'=== {log.name} ===\n{log.read_text(errors="replace")}', flush=True
                )
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        'hermes',
        type=Path,
        help='checkout of the pinned stock Hermes release with .venv installed',
    )
    parser.add_argument('--suite', choices=('all', *SUITES, 'incident-monitor'), default='all')
    parser.add_argument('--device', choices=('all', 'phone', 'desktop'), default='all')
    parser.add_argument(
        '--previous-app',
        type=Path,
        help='Serve assets from an earlier Wings checkout in a supported suite',
    )
    parser.add_argument(
        '--artifacts',
        type=Path,
        required=True,
        help='new directory for browser receipts and screenshots',
    )
    args = parser.parse_args()
    previous_app = args.previous_app and args.previous_app.resolve()
    if previous_app and (
        args.suite not in (
            'inbox',
            'tool-labels',
            'unread-read-queue',
            'visible-unread',
            'incident-monitor',
            'settings-stability',
            'queued-follow-ups',
            'scheduled-context',
            'delivery-restart',
            'async-media',
        )
        or not (previous_app / 'src/push-worker.js').is_file()
    ):
        parser.error('--previous-app needs a Wings checkout and a supported suite')
    if args.suite == 'incident-monitor' and not previous_app:
        parser.error('incident-monitor needs --previous-app for the matched baseline and rollback')
    hermes = args.hermes.resolve()
    python = hermes / '.venv/bin/python'
    revision = subprocess.check_output(
        ['git', '-C', hermes, 'rev-parse', 'HEAD'], text=True
    ).strip()
    dirty = subprocess.check_output(
        ['git', '-C', hermes, 'status', '--porcelain', '--untracked-files=no'],
        text=True,
    )
    if (
        revision != HERMES_REVISION
        or dirty
        or not python.is_file()
        or not shutil.which('node')
    ):
        parser.error(
            f'Need Node and an unmodified stock Hermes {HERMES_REVISION} checkout with .venv installed'
        )
    artifacts = args.artifacts.resolve()
    artifacts.mkdir(parents=True, exist_ok=False)
    for suite in SUITES if args.suite == 'all' else (args.suite,):
        for device in ('phone', 'desktop') if args.device == 'all' else (args.device,):
            run_check(hermes, python, suite, device, artifacts, previous_app)


if __name__ == '__main__':
    main()
