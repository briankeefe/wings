import contextlib
import fcntl
import io
import json
import os
import re
import shlex
import signal
import sqlite3
import subprocess
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit

import deploy_poseidon as release


class RolloutTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.old, self.new = '1' * 40, '2' * 40
        self.releases = self.root / 'releases'
        self.previous = self.releases / self.old
        self.previous.mkdir(parents=True)
        self.candidate = self.releases / self.new
        self.state = self.root / 'topic-state'
        self.state.mkdir()
        self.db = self.enterContext(
            contextlib.closing(sqlite3.connect(self.state / 'links.sqlite'))
        )
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('CREATE TABLE topics(name TEXT)')
        self.db.execute("INSERT INTO topics VALUES ('before')")
        self.db.commit()  # The baseline row may be in WAL, not the database file.
        self.drop_in = self.root / '50-channels-release.conf'
        self.original = (
            b'[Service]\nExecStart=\nExecStart=/usr/bin/docker run --read-only --mount '
            + release.app_token(self.previous)
            + b' --network host -- some-image -IB /app/proxy.py'
            b' --port 990 --upstream-port 991 --profile-home /opt/data'
            b' --topic-state /topic-state/links.sqlite\nExecStartPost=/bin/true\n'
        )
        self.restarts = []
        self.store = None
        self.fail_restart = self.fail_assets = self.fail_rollback = False

        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                name = release.ASSETS.get(self.path)
                if self.path == '/hermes-client.js':
                    name = 'hermes-client.js'
                if name:
                    directory = Path(fixture.running_args[1]).relative_to('/app').parent
                    body = (fixture.mounted / directory / name).read_bytes()
                    if (
                        fixture.fail_assets
                        and fixture.mounted == fixture.candidate
                        and self.path == '/ui.js'
                    ):
                        body = b'stale bytes under an HTTP 200'
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(401 if self.path == '/api/auth/me' else 404)
                    self.end_headers()

            def log_message(self, *_):
                pass

        server = self.enterContext(ThreadingHTTPServer(('127.0.0.1', 0), Handler))
        thread = threading.Thread(
            target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True
        )
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.origin = f'http://127.0.0.1:{server.server_port}'
        self.original = self.original.replace(
            b' --port', f' --public-origin {self.origin} --port'.encode()
        )
        self.drop_in.write_bytes(self.original)
        self.loaded = self.original
        self.mounted = self.previous
        self.running_args = self.launch_args()
        self.stage = self.root / 'source'
        (self.stage / 'src').mkdir(parents=True)
        (self.previous / 'proxy.py').touch()
        (self.stage / 'src/proxy.py').touch()
        for name in release.ASSETS.values():
            (self.previous / name).write_text(f'old {name}')
            (self.stage / 'src' / name).write_text(f'new {name}')
        self.pack()
        self.enterContext(patch.object(release, 'run', self.sandbox_command))
        for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
            self.addCleanup(signal.signal, sig, signal.getsignal(sig))

    def pack(self):
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode='w') as tar:
            tar.add(self.stage / 'src', arcname='src')
        self.archive = stream.getvalue()
        self.payload = dict(
            old=self.old,
            sha=self.new,
            old_manifest=release.tree(self.previous),
            manifest=release.tree(self.stage),
            archive_sha256=release.digest(self.archive),
        )

    def setup_paired(self):
        self.helper = self.releases / release.PUBLISHER
        self.old_projector = self.releases / release.OLD_PROJECTOR
        self.new_projector = self.candidate / release.PROJECTOR
        self.helper.parent.mkdir()
        self.old_projector.parent.mkdir()
        self.helper.write_text(
            "PROFILE = '/private-fixture-profile'\n"
            'def docker_args(projector, profile, operation):\n'
            "    return ['docker', 'run', '--network', 'none', '--read-only', "
            f"'{release.PROJECTION_IMAGE}', str(projector), operation, profile]\n"
        )
        self.old_projector.write_text('# previous projector\n')
        for name, path in (('PUBLISHER_HASH', self.helper),
                           ('OLD_PROJECTOR_HASH', self.old_projector)):
            self.enterContext(patch.object(release, name, release.digest(path.read_bytes())))
        for top in (self.previous, self.stage / 'src'):
            (top / 'hermes-client.js').write_text(f'client for {top.name}')
        (self.stage / release.PROJECTOR).write_text('# candidate projector\n')
        self.pack()
        self.payload['paired_projector'] = True
        self.original = self.original.replace(
            b'\nExecStartPost=/bin/true\n',
            b' --matrix-index /matrix/index.json --push-config /push-config.json'
            b'\nExecStartPost=\n'
            + release.publisher_line(self.helper, self.old_projector)
            + b'\n',
        )
        self.drop_in.write_bytes(self.original)
        self.drop_in.chmod(0o640)
        self.loaded = self.original
        self.running_args = self.launch_args()
        self.store = self.root / 'native-index'
        self.store.mkdir(mode=0o700)
        self.index = self.store / 'index.json'
        self.cgroup = self.root / 'cgroup.procs'
        self.proc = self.root / 'proc'
        self.enterContext(patch.object(release, 'CGROUP', self.cgroup))
        self.enterContext(patch.object(release, 'PROC', self.proc))
        self.now = 1_700_000_000
        self.enterContext(patch.object(release, 'time', SimpleNamespace(
            time=lambda: self.now, monotonic=lambda: self.now, sleep=self.advance,
        )))
        self.stops = 0
        self.preflights = []
        self.publisher_starts = []
        self.interval = 60
        self.bad_preflight = self.stale_restore = False
        self.index_failure = None
        self.due = None
        self.start_publisher()
        self.first_index = self.index.read_bytes()
        self.publisher_starts.clear()

    def index_data(self, *, media):
        data = dict(version=2, profile_id='/opt/data', chat_id='-1003793107358',
                    generated_at=self.now, topics=[], local=[])
        if media:
            data['media_candidates'] = [['local-' + 'a' * 64, 'b' * 32, 10, 11]]
        return data

    def publish_index(self, *, media):
        data = self.index_data(media=media)
        if media and self.index_failure == 'malformed':
            data['media_candidates'][0][2] = True
        path = (
            self.index if media and self.index_failure == 'in-place'
            else self.index.with_suffix('.staged')
        )
        path.write_text(json.dumps(data))
        path.chmod(0o600)
        os.utime(path, (self.now, self.now))
        if path != self.index:
            path.replace(self.index)

    def start_publisher(self):
        row, = [line.decode().partition('=')[2] for line in self.loaded.splitlines()
                if line.startswith(b'ExecStartPost=/')]
        argv = shlex.split(shlex.split(row)[2])[:4]
        pid = str(100 + len(self.restarts))
        process = self.proc / pid
        process.mkdir(parents=True, exist_ok=True)
        self.cgroup.write_text(pid)
        (process / 'cmdline').write_bytes(b'\0'.join(map(os.fsencode, argv)) + b'\0')
        projector = Path(argv[3])
        self.publisher_starts.append(projector)
        media = projector == self.new_projector
        self.now += 1
        if not (self.stale_restore and not media):
            self.publish_index(media=media)
        self.due = self.now + self.interval if media else None

    def advance(self, seconds):
        self.now += seconds
        if self.due is not None and self.now >= self.due:
            self.due = None
            self.publish_index(media=True)

    def launch_args(self):
        words = shlex.split(self.loaded.splitlines()[2].decode())
        return words[words.index('some-image') + 1 :]

    def sandbox_command(self, cmd, *args, **_):
        if cmd == 'tailscale':
            address = urlsplit(self.origin)
            return json.dumps(
                {
                    'TCP': {str(address.port): {'HTTPS': True}},
                    'Web': {
                        address.netloc: {
                            'Handlers': {'/': {'Proxy': 'http://127.0.0.1:990'}}
                        }
                    },
                }
            ).encode()
        if cmd == 'docker':
            if self.store is not None and args[:1] != ('inspect',):
                if args[0] == 'image':
                    self.assertEqual(args[-1], release.PROJECTION_IMAGE)
                    return release.PROJECTION_IMAGE.encode()
                self.assertEqual(self.cgroup.read_text(), '')
                if args[0] == 'ps':
                    self.assertEqual(args, ('ps', '--filter', 'volume=/project.py', '--quiet'))
                    return b''
                self.assertEqual(args[0:2], ('run', '--name'))
                self.assertTrue(args[2].startswith('wings-project-'))
                self.assertEqual(
                    args[3:], ('--network', 'none', '--read-only', release.PROJECTION_IMAGE,
                               str(self.new_projector), '--project', '/private-fixture-profile'),
                )
                self.assertEqual(self.new_projector.read_text(), '# candidate projector\n')
                self.assertEqual(self.drop_in.read_bytes(), self.original)
                self.assertEqual(self.index.read_bytes(), self.first_index)
                self.preflights.append(args)
                data = self.index_data(media=True)
                if self.bad_preflight:
                    data['profile_id'] = '/wrong'
                return json.dumps(data).encode()
            mounts = [
                {
                    'Source': str(self.mounted),
                    'Destination': '/app',
                    'RW': False,
                    'Type': 'bind',
                },
                {
                    'Source': str(self.state),
                    'Destination': '/topic-state',
                    'RW': True,
                    'Type': 'bind',
                },
            ]
            if self.store is not None:
                mounts.extend([
                    {'Source': str(self.store), 'Destination': '/matrix', 'RW': False, 'Type': 'bind'},
                    {'Source': str(self.root / 'private'), 'Destination': '/push-config.json',
                     'RW': False, 'Type': 'bind'},
                ])
            if len(self.restarts) % 2:  # Docker can vary the order of effective mounts.
                mounts.reverse()
            return json.dumps(
                [
                    {
                        'Id': str(len(self.restarts)),
                        'State': {'Running': True},
                        'Mounts': mounts,
                        'HostConfig': {
                            'NetworkMode': 'host',
                            'Mounts': [
                                {
                                    'Target': '/app',
                                    'Source': str(self.mounted),
                                    'ReadOnly': True,
                                }
                            ],
                        },
                        'Image': 'image-id',
                        'Path': '/opt/hermes/.venv/bin/python',
                        'Config': {
                            'Hostname': str(len(self.restarts)),
                            'Cmd': self.running_args,
                        },
                        'Args': self.running_args,
                    }
                ]
            ).encode()
        self.assertEqual(cmd, 'systemctl')
        action = args[0]
        if action == 'show':
            prop = args[3]
            if prop == 'DropInPaths':
                return str(self.drop_in).encode()
            if prop == 'NeedDaemonReload':
                return b'no' if self.loaded == self.drop_in.read_bytes() else b'yes'
            if self.store is not None:
                if prop == 'ControlGroup':
                    return f'/system.slice/{release.UNIT}'.encode()
                if prop == 'KillMode':
                    return b'control-group'
                if prop == 'ActiveState':
                    return b'active' if self.cgroup.read_text() else b'inactive'
                if prop == 'ExecStartPost':
                    row, = [line.partition(b'=')[2] for line in self.loaded.splitlines()
                            if line.startswith(b'ExecStartPost=/')]
                    argv = ' '.join(shlex.split(row.decode())).encode()
                    return b'{ argv[]=' + argv + b' ; ignore_errors=no ; }'
            self.assertEqual(prop, 'ExecStart')
            return (
                b'{ argv[]='
                + self.loaded.splitlines()[2].split(b'=', 1)[1]
                + b' ; ignore_errors=no ; }'
            )
        if action == 'cat':
            base = self.original.replace(
                release.app_token(self.previous),
                release.app_token(self.releases / ('0' * 40)),
            )
            return b'# base service\n' + base + self.drop_in.read_bytes()
        if action == 'daemon-reload':
            self.loaded = self.drop_in.read_bytes()
        elif action == 'stop':
            self.stops += 1
            self.cgroup.write_text('')
            self.due = None
        elif action == 'restart':
            app = Path(
                re.search(rb'type=bind,src=(.*?),dst=/app,readonly', self.loaded)[
                    1
                ].decode()
            )
            self.restarts.append(app)
            if (app == self.candidate and self.fail_restart) or (
                app == self.previous and self.fail_rollback
            ):
                raise subprocess.CalledProcessError(1, (cmd, *args))
            launched = self.launch_args()
            self.assertTrue((app / Path(launched[1]).relative_to('/app')).is_file())
            self.running_args = launched
            self.mounted = app
            if self.store is not None:
                self.start_publisher()
            if app == self.candidate:
                self.db.execute("INSERT INTO topics VALUES ('during activation')")
                self.db.commit()
        else:
            self.assertEqual(action, 'is-active')
        return b''

    def activate(self):
        with contextlib.redirect_stdout(io.StringIO()) as log:
            release.deploy(
                self.root,
                self.drop_in,
                self.origin,
                self.payload,
                self.archive,
                attempts=1,
            )
        return log.getvalue()

    def test_activation_preserves_unit_and_backs_up_wal(self):
        self.assertIn(f'LIVE_SHA={self.new}', self.activate())
        self.assertEqual(self.mounted, self.candidate)
        self.assertEqual(self.restarts, [self.candidate])
        self.assertEqual(self.running_args[1], '/app/src/proxy.py')
        self.assertEqual(
            self.drop_in.read_bytes(),
            self.original.replace(
                str(self.previous).encode(), str(self.candidate).encode()
            ).replace(b'/app/proxy.py', b'/app/src/proxy.py'),
        )
        (backup,) = self.root.glob('.rollback-*/links.sqlite')
        with contextlib.closing(sqlite3.connect(backup)) as snapshot:
            self.assertEqual(
                snapshot.execute('SELECT name FROM topics').fetchall(), [('before',)]
            )
        self.assertEqual(
            self.db.execute('SELECT name FROM topics').fetchall(),
            [('before',), ('during activation',)],
        )
        self.assertEqual(release.tree(self.candidate), self.payload['manifest'])
        self.payload.update(old=self.new, old_manifest=self.payload['manifest'])
        self.assertIn('already active and healthy', self.activate())
        self.assertEqual(self.restarts, [self.candidate])

    def test_restart_failure_restores_previous_mount(self):
        self.fail_restart = True
        with self.assertRaisesRegex(
            RuntimeError, f'rolled back and verified LIVE_SHA={self.old}'
        ):
            self.activate()
        self.assertEqual(self.restarts, [self.candidate, self.previous])
        self.assertEqual(self.drop_in.read_bytes(), self.original)
        self.assertEqual(self.mounted, self.previous)

    def test_wrong_canonical_asset_rolls_back_without_rewinding_database(self):
        self.fail_assets = True
        with self.assertRaisesRegex(
            RuntimeError, f'wrong status or bytes at /ui.js.*LIVE_SHA={self.old}'
        ):
            self.activate()
        self.assertEqual(self.mounted, self.previous)
        self.assertEqual(self.drop_in.read_bytes(), self.original)
        self.assertEqual(self.running_args[1], '/app/proxy.py')
        self.assertEqual(
            self.db.execute('SELECT name FROM topics').fetchall(),
            [('before',), ('during activation',)],
        )

    def test_failed_recovery_reports_unknown_live_sha(self):
        self.fail_assets = self.fail_rollback = True
        with self.assertRaisesRegex(
            RuntimeError, 'rollback NOT verified.*LIVE_SHA_UNVERIFIED'
        ):
            self.activate()
        self.assertEqual(self.drop_in.read_bytes(), self.original)
        self.assertEqual(self.mounted, self.candidate)

    def test_staged_bytes_and_transfer_are_checked_before_restart(self):
        self.archive += b'transfer corruption'
        with self.assertRaisesRegex(RuntimeError, 'transfer checksum mismatch'):
            self.activate()
        self.payload['archive_sha256'] = release.digest(self.archive)
        self.payload['manifest']['src/ui.js'] = [
            False,
            release.digest(b'not the verified file'),
        ]
        with self.assertRaisesRegex(RuntimeError, 'staged release bytes differ'):
            self.activate()
        self.assertFalse(self.candidate.exists())
        self.assertEqual(self.restarts, [])

    def test_live_only_file_and_content_refuse_without_writes(self):
        unexpected = self.previous / 'live-only.conf'
        unexpected.touch()
        with self.assertRaisesRegex(RuntimeError, 'live release bytes differ'):
            self.activate()
        unexpected.unlink()
        (self.previous / 'ui.js').write_text('locally edited')
        with self.assertRaisesRegex(RuntimeError, 'live release bytes differ'):
            self.activate()
        self.assertEqual(self.restarts, [])
        self.assertEqual(self.drop_in.read_bytes(), self.original)

    def test_lock_contention_refuses_before_staging(self):
        with (self.root / '.release.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.activate()
        self.assertEqual(self.restarts, [])
        self.assertFalse(self.candidate.exists())

    def test_paired_rollout_switches_only_approved_arguments(self):
        self.setup_paired()
        output = self.activate()
        self.assertIn('PUBLISHER_CYCLE_SECONDS=60.00', output)
        self.assertIn(f'LIVE_PROJECTOR={self.new_projector}', output)
        self.assertIn(f'LIVE_SHA={self.new}', output)
        self.assertEqual(self.stops, 1)
        self.assertEqual(len(self.preflights), 1)
        self.assertEqual(self.publisher_starts, [self.new_projector])
        self.assertEqual(self.restarts, [self.candidate])
        self.assertEqual(
            self.drop_in.read_bytes(),
            self.original.replace(release.app_token(self.previous), release.app_token(self.candidate))
            .replace(b'/app/proxy.py', b'/app/src/proxy.py')
            .replace(os.fsencode(self.old_projector), os.fsencode(self.new_projector)),
        )
        self.assertEqual(self.drop_in.stat().st_mode & 0o777, 0o640)
        backup, = self.root.glob('.rollback-*/50-channels-release.conf')
        self.assertEqual(backup.read_bytes(), self.original)
        self.assertEqual(self.old_projector.read_text(), '# previous projector\n')

    def test_bad_publisher_pin_refuses_before_staging(self):
        self.setup_paired()
        self.old_projector.write_text('# unexpected host edit\n')
        with self.assertRaisesRegex(RuntimeError, 'pin differs from review'):
            self.activate()
        self.assertFalse(self.candidate.exists())
        self.assertEqual(self.stops, 0)
        self.assertEqual(self.drop_in.read_bytes(), self.original)

    def assert_paired_rollback(self, failure, releases):
        with self.assertRaisesRegex(RuntimeError, f'{failure}.*rolled back and verified'):
            self.activate()
        self.assertEqual(self.restarts, releases)
        self.assertEqual(self.publisher_starts[-1], self.old_projector)
        self.assertEqual(self.drop_in.read_bytes(), self.original)
        self.assertEqual(self.mounted, self.previous)
        self.assertNotIn('media_candidates', json.loads(self.index.read_bytes()))
        self.assertGreater(json.loads(self.index.read_bytes())['generated_at'],
                           json.loads(self.first_index)['generated_at'])

    def test_paired_preflight_wrong_profile_rolls_back_without_switching(self):
        self.setup_paired()
        self.bad_preflight = True
        self.assert_paired_rollback('schema, profile or freshness', [self.previous])

    def test_paired_bad_index_rolls_back_app_and_publisher(self):
        self.setup_paired()
        self.index_failure = 'malformed'
        self.assert_paired_rollback('invalid media_candidates', [self.candidate, self.previous])

    def test_paired_requires_new_index_inode(self):
        self.setup_paired()
        self.index_failure = 'in-place'
        self.assert_paired_rollback('no fresh atomic', [self.candidate, self.previous])

    def test_paired_refuses_changed_cadence(self):
        self.setup_paired()
        self.interval = 15
        self.assert_paired_rollback('publisher cadence', [self.candidate, self.previous])

    def test_paired_rollback_requires_new_legacy_publication(self):
        self.setup_paired()
        self.index_failure = 'malformed'
        self.stale_restore = True
        with self.assertRaisesRegex(RuntimeError, 'rollback NOT verified.*no fresh atomic'):
            self.activate()
        self.assertEqual(self.mounted, self.previous)
        self.assertEqual(self.publisher_starts, [self.new_projector, self.old_projector])
        self.assertEqual(self.drop_in.read_bytes(), self.original)


class GitReleaseTest(unittest.TestCase):
    def test_squash_equivalence_and_rejections(self):
        with tempfile.TemporaryDirectory() as work, contextlib.chdir(work):
            release.git('init', '-q', '--initial-branch=main')
            release.git('config', 'user.name', 'Fixture')
            release.git('config', 'user.email', 'fixture@example.invalid')

            def tree(content):
                blob = release.run(
                    'git', 'hash-object', '-w', '--stdin', input=content
                ).strip()
                return (
                    release.run(
                        'git', 'mktree', input=b'100644 blob ' + blob + b'\tui.js\n'
                    )
                    .decode()
                    .strip()
                )

            def commit(contents, message, *parents):
                args = [arg for parent in parents for arg in ('-p', parent)]
                return (
                    release.git('commit-tree', tree(contents), '-m', message, *args)
                    .decode()
                    .strip()
                )

            root = commit(b'base', 'root')
            live = commit(b'live', 'feature head', root)
            squash = commit(b'live', 'squash on main', root)
            new = commit(b'new', 'candidate', squash)
            unrelated = commit(b'other', 'live-only feature', root)
            ignored = commit(b'new', 'merge without live changes', root, live)
            release.preserve(live, new)
            release.preserve(squash, new)
            with self.assertRaisesRegex(RuntimeError, 'downgrade'):
                release.preserve(new, squash)
            for old, candidate in ((unrelated, new), (live, ignored)):
                with self.assertRaisesRegex(RuntimeError, 'no identical live Git tree'):
                    release.preserve(old, candidate)
            merge = commit(b'new', 'main tip', new, unrelated)
            release.git('update-ref', 'refs/heads/main', merge)

            def transport(mode, data=None):
                if mode == '--live-sha':
                    return live
                self.assertEqual(mode, '--activate')
                header, archive = data.split(b'\n', 1)
                payload = json.loads(header)
                self.assertEqual((payload['old'], payload['sha']), (live, new))
                self.assertEqual(payload['paired_projector'], paired)
                self.assertEqual(
                    payload['old_manifest']['ui.js'], [False, release.digest(b'live')]
                )
                self.assertEqual(
                    payload['manifest']['ui.js'], [False, release.digest(b'new')]
                )
                self.assertEqual(payload['archive_sha256'], release.digest(archive))
                return 0

            with (
                patch.object(release, 'REPO', work),
                patch.object(release, 'remote', side_effect=transport) as ssh,
                patch.object(
                    release,
                    'validate_candidate',
                    side_effect=lambda d, **_: self.assertEqual(
                        (d / 'ui.js').read_bytes(), b'new'
                    ),
                ),
            ):
                with self.assertRaisesRegex(RuntimeError, 'not a release commit'):
                    release.main(unrelated)
                ssh.assert_not_called()
                paired = False
                self.assertEqual(release.main(new), 0)
                self.assertEqual(ssh.call_count, 2)
                paired = True
                self.assertEqual(release.main(new, paired=True), 0)
                self.assertEqual(ssh.call_count, 4)
