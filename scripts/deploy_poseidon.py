#!/usr/bin/env python3
"""Deploy a verified Wings main commit to private Poseidon."""

import fcntl
import hashlib
import http.client
import io
import json
import os
import re
import runpy
import shlex
import signal
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import ExitStack, closing
from pathlib import Path
from urllib.parse import urlsplit

REPO = 'https://github.com/briankeefe/wings.git'
ROOT = Path('/opt/channels-tailnet-8451')
UNIT = 'channels-tailnet-8451.service'
CONTAINER = UNIT.removesuffix('.service')
DROP_IN = Path(f'/etc/systemd/system/{UNIT}.d/50-channels-release.conf')
ORIGIN = 'https://poseidon.tail4617cb.ts.net:8451'
SHA = re.compile(r'[0-9a-f]{40}')
PUBLISHER = 'c67bd6e5e66c0e95d247bad28ce4d353e393fc94/matrix_publisher.py'
PUBLISHER_HASH = '39e31ec36ed9cf6255e679761ebf2b202b4f16639a8b5706ec8cc77bed307566'
OLD_PROJECTOR = 'b1fbb181089938063dd4c22b4815d2473847abd4/matrix_projection.py'
OLD_PROJECTOR_HASH = '667fc91f7e53acd448d14c73f4e758eb43ce1916a4d6e72d710b0b36b157ba04'
PROJECTOR = 'src/matrix_projection.py'
PROJECTION_IMAGE = 'sha256:f79c5b20f48c17407503bd850d5a2b5e9f9893c5faa2d16d3dc8afbca5e73efd'
CGROUP = Path(f'/sys/fs/cgroup/system.slice/{UNIT}/cgroup.procs')
PROC = Path('/proc')
LOCAL_ID = re.compile(r'local-[a-f0-9]{64}')
ADMISSION_ID = re.compile(r'[a-f0-9]{32}')
INDEX_LIMIT = 1 << 20
PUBLISH_INTERVAL = 60
WORKER_TIMEOUT = 25
ASSETS = {
    '/': 'index.html',
    '/ui.js': 'ui.js',
    '/margin-notes.css': 'margin-notes.css',
    '/push-worker.js': 'push-worker.js',
    '/manifest.webmanifest': 'manifest.webmanifest',
}


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def run(*args, **kwargs):
    return subprocess.check_output(args, timeout=kwargs.pop('timeout', 60), **kwargs)


def git(*args):
    return run('git', '--no-replace-objects', *args)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def entry(mode, data):
    return [bool(mode & 0o111), digest(data)]


def unpack(archive, directory):
    # Only ordinary Git files and directories; no links or tar path traversal.
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:') as tar:
        for member in tar:
            require(
                re.fullmatch(r'[A-Za-z0-9._/-]+', member.name)
                and not set(member.name.split('/')) & {'', '.', '..'},
                'unsafe archive path',
            )
            path = directory / member.name
            if member.isdir():
                path.mkdir(mode=0o755)
            else:
                require(member.isfile(), f'non-regular archive member: {member.name}')
                with path.open('xb') as dest:
                    dest.write(tar.extractfile(member).read())
                path.chmod(0o755 if member.mode & 0o111 else 0o644)


def tree(directory):
    require(
        stat.S_ISDIR(directory.lstat().st_mode), f'not a release directory: {directory}'
    )
    result = {}
    for path in directory.iterdir():
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode):
            result[path.name + '/'] = None
            result.update(
                (path.name + '/' + name, value) for name, value in tree(path).items()
            )
        else:
            require(stat.S_ISREG(mode), f'non-regular release file: {path}')
            result[path.name] = entry(mode, path.read_bytes())
    return result


def archive_commit(sha, directory):
    archive = git('archive', '--format=tar', sha)
    unpack(archive, directory)
    # Check Git blobs and modes too: archive attributes must not omit or rewrite files.
    expected = set()
    for row in git('ls-tree', '-rz', sha).split(b'\0')[:-1]:
        meta, name = row.decode().split('\t', 1)
        mode, kind, oid = meta.split()
        require(
            kind == 'blob' and mode in ('100644', '100755'),
            f'unsupported Git entry: {name}',
        )
        data = (directory / name).read_bytes()
        blob = hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()
        require(
            blob == oid
            and bool((directory / name).stat().st_mode & 0o111) == (mode == '100755'),
            f'archive does not match Git: {name}',
        )
        expected.add(name)
        expected.update(
            str(parent) + '/' for parent in Path(name).parents if parent != Path('.')
        )
    manifest = tree(directory)
    require(manifest.keys() == expected, 'archive paths do not match Git')
    return archive, manifest


def ancestor(old, new):
    code = subprocess.run(
        ('git', '--no-replace-objects', 'merge-base', '--is-ancestor', old, new),
        timeout=60,
    ).returncode
    require(code in (0, 1), 'cannot compare release ancestry')
    return code == 0


def preserve(old, new):
    require(
        git('cat-file', '-t', old).strip() == b'commit',
        'live SHA is not a known commit',
    )
    if old == new:
        return
    require(not ancestor(new, old), 'refusing a downgrade of the live release')
    old_tree = git('rev-parse', f'{old}^{{tree}}').strip()
    history = git('log', '--first-parent', '--format=%T', new).splitlines()
    require(
        old_tree in history,
        'no identical live Git tree is in the candidate main history',
    )


def validate_candidate(directory, *, paired=False):
    subprocess.run(
        (
            sys.executable,
            '-B',
            '-m',
            'unittest',
            'test_channels_push',
            'test_deploy_poseidon',
            'test_file_attachments',
            'test_incident_monitor',
            'test_pwa_icons',
            *(('test_async_media',) if paired else ()),
        ),
        cwd=directory,
        env={**os.environ, 'PYTHONPATH': 'src:scripts:tests'},
        check=True,
        timeout=120,
    )
    subprocess.run(
        (
            'node',
            '--test',
            *sorted(
                str(p.relative_to(directory))
                for p in (directory / 'tests').glob('*.test.mjs')
            ),
        ),
        cwd=directory,
        check=True,
        timeout=120,
    )


def systemd(*args):
    return run('systemctl', *args)


def inspect_app():
    (obj,) = json.loads(
        run('docker', 'inspect', '--type', 'container', CONTAINER, timeout=10)
    )
    apps = [mount for mount in obj['Mounts'] if mount['Destination'] == '/app']
    require(
        obj['State']['Running']
        and len(apps) == 1
        and apps[0]['Type'] == 'bind'
        and not apps[0]['RW']
        and not any(m['Destination'].startswith('/app/') for m in obj['Mounts']),
        'unexpected live /app mount',
    )
    app = Path(apps[0]['Source'])
    # Ignore per-container identity and the only permitted change, the /app source.
    apps[0]['Source'] = '/app'
    host = obj['HostConfig']
    mounts = [mount for mount in host['Mounts'] if mount['Target'] == '/app']
    require(
        len(mounts) == 1 and mounts[0]['Source'] == str(app) and mounts[0]['ReadOnly'],
        'unexpected Docker /app configuration',
    )
    mounts[0]['Source'] = '/app'
    config = obj['Config']
    config.pop('Hostname', None)
    mounts = sorted(obj['Mounts'], key=lambda mount: mount['Destination'])
    return (
        app,
        obj['Id'],
        (obj['Image'], obj['Path'], obj['Args'], host, config, mounts),
    )


def app_token(app):
    return f'type=bind,src={app},dst=/app,readonly'.encode()


def proxy_path(manifest):
    paths = [
        path for path in ('proxy.py', 'src/proxy.py') if manifest.get(path) is not None
    ]
    require(len(paths) == 1, 'release must contain exactly one proxy entrypoint')
    return paths[0]


def switch_app(content, old, new, old_proxy, new_proxy):
    token = app_token(old)
    require(content.count(token) == 1, 'cannot identify exactly one /app mount')
    for line in content.splitlines(keepends=True):
        if (
            line.startswith(b'ExecStart=/usr/bin/docker run ')
            and b' --mount ' + token + b' ' in line
        ):
            launch = f' -IB /app/{old_proxy} '.encode()
            require(
                line.count(launch) == 1,
                'unexpected proxy entrypoint in release command',
            )
            return content.replace(
                line,
                line.replace(token, app_token(new)).replace(
                    launch, f' -IB /app/{new_proxy} '.encode()
                ),
            )
    raise RuntimeError('cannot find Docker ExecStart for the live /app mount')


def sync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def install_drop_in(path, content, metadata):
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=f'.{path.name}.', delete=False
    ) as tmp:
        staged = Path(tmp.name)
        try:
            tmp.write(content)
            tmp.flush()
            if os.geteuid() == 0:
                os.fchown(tmp.fileno(), metadata.st_uid, metadata.st_gid)
            os.fchmod(tmp.fileno(), stat.S_IMODE(metadata.st_mode))
            os.fsync(tmp.fileno())
            staged.replace(path)
            sync_dir(path.parent)
        finally:
            staged.unlink(missing_ok=True)


def backup_registry(source, dest):
    require(stat.S_ISREG(source.lstat().st_mode), 'not a regular live topic registry')
    dest.touch(mode=0o600, exist_ok=False)
    with (
        closing(
            sqlite3.connect(source.as_uri() + '?mode=ro', uri=True, timeout=3)
        ) as live,
        closing(sqlite3.connect(dest)) as copy,
    ):
        deadline = time.monotonic() + 30

        def progress(*_):
            require(time.monotonic() < deadline, 'SQLite backup timed out')

        live.backup(copy, pages=128, progress=progress)
        require(
            copy.execute('PRAGMA quick_check').fetchall() == [('ok',)],
            'SQLite backup failed quick_check',
        )


def request(origin, path):
    address = urlsplit(origin)
    conn = (
        http.client.HTTPSConnection
        if address.scheme == 'https'
        else http.client.HTTPConnection
    )(address.hostname, address.port, timeout=3)
    with closing(conn):
        conn.request('GET', path, headers={'Cache-Control': 'no-cache'})
        response = conn.getresponse()
        return response.status, response.read(4 * 1024 * 1024)


def health(origin, manifest, *, paired=False):
    directory = Path(proxy_path(manifest)).parent
    assets = {**ASSETS, '/hermes-client.js': 'hermes-client.js'} if paired else ASSETS
    for path, name in assets.items():
        status, body = request(origin, path)
        require(
            status == 200
            and digest(body) == manifest[(directory / name).as_posix()][1],
            f'wrong status or bytes at {path}',
        )
    for path, expected in (('/api/auth/me', 401), ('/api/files/list', 404)):
        status, _ = request(origin, path)
        require(status == expected, f'expected HTTP {expected} at {path}, got {status}')


def scope(origin):
    address = urlsplit(origin)
    routes = json.loads(run('tailscale', 'serve', 'status', '--json', timeout=10))
    require(
        routes.get('TCP', {}).get(str(address.port)) == {'HTTPS': True}
        and routes.get('Web', {}).get(address.netloc)
        == {'Handlers': {'/': {'Proxy': 'http://127.0.0.1:990'}}}
        and not routes.get('AllowFunnel', {}).get(address.netloc),
        'unexpected Poseidon Serve/Funnel scope',
    )


def current_release(root):
    app, _, _ = inspect_app()
    require(
        app.parent == root / 'releases' and SHA.fullmatch(app.name),
        'live /app is not a SHA release',
    )
    return app.name


def unit_matches(drop_in, content):
    require(
        systemd('show', UNIT, '-p', 'DropInPaths', '--value').decode().strip()
        == str(drop_in)
        and systemd('show', UNIT, '-p', 'NeedDaemonReload', '--value').strip() == b'no',
        'unexpected systemd drop-ins or pending reload',
    )
    loaded = systemd('show', UNIT, '-p', 'ExecStart', '--value')
    starts = [
        line.removeprefix(b'ExecStart=')
        for line in content.splitlines()
        if line.startswith(b'ExecStart=/')
    ]
    require(
        len(starts) == 1 and b'argv[]=' + starts[0] + b' ; ignore_errors=' in loaded,
        'loaded ExecStart does not match the release drop-in',
    )


def publisher_line(helper, projector):
    return f"ExecStartPost=/bin/sh -c '/usr/bin/python3 -IB {helper} {projector} & '".encode()


def publisher_unit(content, helper, projector):
    line = publisher_line(helper, projector)
    require(
        [row for row in content.splitlines() if row.startswith(b'ExecStartPost=')]
        == [b'ExecStartPost=', line],
        'unexpected publisher ExecStartPost in release drop-in',
    )
    loaded = systemd('show', UNIT, '-p', 'ExecStartPost', '--value')
    argv = ' '.join(shlex.split(line.decode().removeprefix('ExecStartPost=')))
    require(
        loaded.count(b'argv[]=') == 1
        and f'argv[]={argv} ; ignore_errors=no ;'.encode() in loaded
        and systemd('show', UNIT, '-p', 'KillMode', '--value').strip() == b'control-group',
        'unexpected loaded publisher command or service kill mode',
    )


def publisher_pins(helper, old_projector):
    for path, expected in ((helper, PUBLISHER_HASH), (old_projector, OLD_PROJECTOR_HASH)):
        info = path.lstat()
        require(
            stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and digest(path.read_bytes()) == expected,
            'legacy publisher helper or retained projector pin differs from review',
        )


def publisher_process(helper, projector):
    require(
        systemd('show', UNIT, '-p', 'ControlGroup', '--value').decode().strip()
        == f'/system.slice/{UNIT}',
        'unexpected publisher control group',
    )
    publishers = {}
    for pid in CGROUP.read_text().split():
        try:
            argv = (PROC / pid / 'cmdline').read_bytes().split(b'\0')[:-1]
        except FileNotFoundError:
            continue
        if len(argv) > 2 and argv[2].endswith(b'/matrix_publisher.py'):
            publishers[pid] = argv
    require(
        list(publishers.values())
        == [[b'/usr/bin/python3', b'-IB', os.fsencode(helper), os.fsencode(projector)]],
        'unexpected live publisher argv',
    )
    return next(iter(publishers))


def projection(raw, *, media, since=0):
    require(len(raw) <= INDEX_LIMIT, 'publisher index too large')
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        raise RuntimeError('invalid publisher index JSON') from None
    require(
        isinstance(data, dict)
        and type(data.get('version')) is int and data['version'] == 2
        and data.get('profile_id') == '/opt/data'
        and data.get('chat_id') == '-1003793107358'
        and isinstance(data.get('topics'), list)
        and isinstance(data.get('local'), list)
        and type(data.get('generated_at')) in (int, float)
        and since < data['generated_at']
        and 0 <= time.time() - data['generated_at'] < 150,
        'unexpected publisher index schema, profile or freshness',
    )
    rows = data.get('media_candidates')
    if media:
        require(isinstance(rows, list) and len(rows) <= 512, 'invalid media_candidates')
        admissions, anchors = set(), set()
        for row in rows:
            require(
                isinstance(row, list) and len(row) == 4
                and isinstance(row[0], str) and LOCAL_ID.fullmatch(row[0])
                and isinstance(row[1], str) and ADMISSION_ID.fullmatch(row[1])
                and type(row[2]) is int and type(row[3]) is int
                and 0 < row[2] < row[3] < 2**53
                and row[1] not in admissions and (row[0], row[2]) not in anchors,
                'invalid media_candidates',
            )
            admissions.add(row[1])
            anchors.add((row[0], row[2]))
    else:
        require('media_candidates' not in data, 'restored index has candidate-only schema')
    return len(data['topics']), len(data['local']), len(rows or ())


def open_index(index):
    try:
        return os.fdopen(os.open(index, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb')
    except FileNotFoundError:
        return None


def fresh_index(index, previous, since, *, media):
    deadline = time.monotonic() + PUBLISH_INTERVAL + WORKER_TIMEOUT + 5
    while True:
        source = open_index(index)
        if source is not None:
            try:
                info = os.fstat(source.fileno())
                if (
                    info.st_mtime_ns > since * 1_000_000_000
                    and (previous is None or not os.path.samestat(previous, info))
                ):
                    require(
                        stat.S_ISREG(info.st_mode)
                        and info.st_uid == os.geteuid()
                        and stat.S_IMODE(info.st_mode) == 0o600,
                        'unexpected publisher index permissions or file type',
                    )
                    counts = projection(source.read(INDEX_LIMIT + 1), media=media, since=since)
                    return source, info, counts
            except BaseException:
                source.close()
                raise
            source.close()
        require(time.monotonic() < deadline, 'no fresh atomic publisher index after switch')
        time.sleep(1)


def stop_publisher():
    systemd('stop', UNIT)
    require(
        systemd('show', UNIT, '-p', 'ActiveState', '--value').strip() in (b'inactive', b'failed')
        and (not CGROUP.exists() or not CGROUP.read_text().strip()),
        'publisher service did not quiesce',
    )
    deadline = time.monotonic() + WORKER_TIMEOUT
    while run('docker', 'ps', '--filter', 'volume=/project.py', '--quiet', timeout=5).strip():
        require(time.monotonic() < deadline, 'previous projection worker did not exit')
        time.sleep(1)


def preflight_projector(helper, candidate, root):
    # The reviewed helper builds the exact worker isolation/mounts; do not call
    # its publisher, which would write the serving index.
    legacy = runpy.run_path(str(helper))
    with tempfile.TemporaryDirectory(dir=root, prefix='.wings-project-') as work:
        name = Path(work).name.removeprefix('.')
        command = legacy['docker_args'](candidate, legacy['PROFILE'], '--project')
        command[2:2] = ['--name', name]
        started = time.monotonic()
        try:
            raw = run(*command, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                      timeout=WORKER_TIMEOUT)
        except BaseException:
            subprocess.run(
                ('docker', 'rm', '-f', name), timeout=5, check=False,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            raise
        topics, local, media = projection(raw, media=True)
        print(
            f'PROJECTOR_PREFLIGHT_SECONDS={time.monotonic() - started:.2f} '
            f'TOPICS={topics} LOCAL={local} MEDIA_CANDIDATES={media}', flush=True,
        )


def deploy(root, drop_in, origin, payload, archive, *, attempts=10):
    old, sha = payload['old'], payload['sha']
    require(SHA.fullmatch(old) and SHA.fullmatch(sha), 'expected exact release SHAs')
    paired = payload.get('paired_projector', False)
    require(type(paired) is bool, 'invalid paired projector opt-in')
    releases = root / 'releases'
    previous, candidate = releases / old, releases / sha
    with ExitStack() as resources, (root / '.release.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        app, container_id, runtime = inspect_app()
        require(app == previous, 'live release changed during preflight; rerun')
        old_manifest = payload['old_manifest']
        require(
            tree(previous) == old_manifest,
            'live release bytes differ from Git; reconcile live-only files',
        )
        manifest = payload['manifest']
        old_proxy, new_proxy = proxy_path(old_manifest), proxy_path(manifest)
        metadata = drop_in.lstat()
        require(stat.S_ISREG(metadata.st_mode), 'unexpected release drop-in type')
        original = drop_in.read_bytes()
        replacement = switch_app(original, previous, candidate, old_proxy, new_proxy)
        unit_matches(drop_in, original)
        unit = systemd('cat', UNIT)
        next_unit = switch_app(unit, previous, candidate, old_proxy, new_proxy)
        if paired:
            helper, old_projector = releases / PUBLISHER, releases / OLD_PROJECTOR
            new_projector = candidate / PROJECTOR
            store = root / 'native-index'
            index = store / 'index.json'
            require(
                new_proxy == 'src/proxy.py'
                and all(manifest.get(p) is not None for p in (PROJECTOR, 'src/hermes-client.js')),
                'paired app and projector must be present in the same candidate archive',
            )
            publisher_unit(original, helper, old_projector)
            publisher_pins(helper, old_projector)
            live_publisher = publisher_process(helper, old_projector)
            require(unit.count(original) == 1, 'cannot locate exact release drop-in')
            replacement = replacement.replace(
                publisher_line(helper, old_projector), publisher_line(helper, new_projector)
            )
            next_unit = unit.replace(original, replacement)
            require(
                run('docker', 'image', 'inspect', '--format', '{{.Id}}', PROJECTION_IMAGE,
                    timeout=10).decode().strip() == PROJECTION_IMAGE,
                'reviewed projection image is not available locally',
            )
        image, executable, args, host, config, mounts = runtime
        require(
            args[:2] == ['-IB', f'/app/{old_proxy}'] and config.get('Cmd') == args,
            'unexpected running proxy entrypoint',
        )
        next_args = ['-IB', f'/app/{new_proxy}', *args[2:]]
        next_runtime = (
            image,
            executable,
            next_args,
            host,
            {**config, 'Cmd': next_args},
            mounts,
        )
        for flag, value in {
            '--port': '990',
            '--upstream-port': '991',
            '--profile-home': '/opt/data',
            '--public-origin': origin,
            '--topic-state': '/topic-state/links.sqlite',
        }.items():
            require(
                args.count(flag) == 1 and args[args.index(flag) + 1 :][:1] == [value],
                f'unexpected live {flag}',
            )
        if paired:
            require(
                args.count('--matrix-index') == 1
                and args[args.index('--matrix-index') + 1 :][:1] == ['/matrix/index.json']
                and [
                    (m['Type'], m['Source'], m['RW'])
                    for m in mounts if m['Destination'] == '/matrix'
                ] == [('bind', str(store), False)]
                and not any(m['Destination'].startswith('/matrix/') for m in mounts),
                'unexpected live Matrix index argument or mount',
            )
        state = root / 'topic-state'
        require(
            runtime[3]['NetworkMode'] == 'host'
            and any(
                m['Type'] == 'bind'
                and m['Source'] == str(state)
                and m['Destination'] == '/topic-state'
                and m['RW']
                for m in runtime[-1]
            ),
            'unexpected live network or topic-state mount',
        )
        systemd('is-active', '--quiet', UNIT)
        scope(origin)
        health(origin, old_manifest, paired=paired)
        require(
            digest(archive) == payload['archive_sha256'],
            'candidate transfer checksum mismatch',
        )
        with tempfile.TemporaryDirectory(dir=root, prefix=f'.stage-{sha}.') as work:
            staged = Path(work) / 'app'
            staged.mkdir(mode=0o755)
            unpack(archive, staged)
            require(
                tree(staged) == manifest,
                'staged release bytes differ from verified candidate',
            )
            if os.path.lexists(candidate):
                require(
                    tree(candidate) == manifest,
                    'existing release differs from verified candidate',
                )
            else:
                staged.rename(candidate)
                sync_dir(releases)
        if old == sha and not paired:
            print(f'LIVE_SHA={sha} (already active and healthy)', flush=True)
            return

        rollback = Path(tempfile.mkdtemp(dir=root, prefix=f'.rollback-{old}.'))
        saved = rollback / drop_in.name
        install_drop_in(saved, original, metadata)
        backup_registry(state / 'links.sqlite', rollback / 'links.sqlite')
        sync_dir(rollback)
        sync_dir(root)
        print(f'PREVIOUS_SHA={old}\nROLLBACK_DIR={rollback}', flush=True)
        if paired:
            print(f'PUBLISHER_HELPER={helper}\nPREVIOUS_PROJECTOR={old_projector}', flush=True)

        def verify(
            path, expected, config, effective_unit, expected_runtime, *, replaced=False
        ):
            unit_matches(drop_in, config)
            info = drop_in.lstat()
            require(
                drop_in.read_bytes() == config
                and systemd('cat', UNIT) == effective_unit
                and (info.st_mode, info.st_uid, info.st_gid)
                == (metadata.st_mode, metadata.st_uid, metadata.st_gid),
                'systemd configuration changed outside the intended release switch',
            )
            scope(origin)
            for attempt in range(attempts):
                try:
                    systemd('is-active', '--quiet', UNIT)
                    mounted, running_id, current = inspect_app()
                    require(
                        mounted == path
                        and current == expected_runtime
                        and (not replaced or running_id != container_id),
                        'running container does not match the intended release and runtime',
                    )
                    health(origin, expected, paired=paired)
                    return
                except (
                    OSError,
                    RuntimeError,
                    subprocess.SubprocessError,
                    http.client.HTTPException,
                ) as error:
                    if attempt + 1 == attempts:
                        raise RuntimeError(
                            f'health verification failed for {path.name}: {error}'
                        ) from error
                    time.sleep(1)

        def restart():
            systemd('daemon-reload')
            systemd('restart', UNIT)

        def publisher_boundary():
            source = open_index(index)
            if source is not None:
                resources.enter_context(source)  # Hold the inode against reuse.
            return (os.fstat(source.fileno()) if source else None), time.time()

        def verify_publisher(projector, config, boundary, *, media):
            publisher_unit(config, helper, projector)
            publisher_pins(helper, old_projector)
            pid = publisher_process(helper, projector)
            prior, since = boundary
            first, info, counts = fresh_index(index, prior, since, media=media)
            with first:
                if media:
                    second, later, counts = fresh_index(index, info, info.st_mtime, media=True)
                    second.close()
                    elapsed = (later.st_mtime_ns - info.st_mtime_ns) / 1e9
                    # The helper sleeps 60 seconds after publishing, plus up to
                    # 25 seconds for the next worker and brief publication I/O.
                    require(
                        PUBLISH_INTERVAL - 1 <= elapsed <= PUBLISH_INTERVAL + WORKER_TIMEOUT + 2,
                        'publisher cadence does not match the retained 60-second helper',
                    )
                    print(f'PUBLISHER_CYCLE_SECONDS={elapsed:.2f}', flush=True)
            require(publisher_process(helper, projector) == pid, 'publisher changed during readback')
            topics, local, candidates = counts
            print(
                f'LIVE_PROJECTOR={projector} TOPICS={topics} LOCAL={local} '
                f'MEDIA_CANDIDATES={candidates}', flush=True,
            )

        require(
            drop_in.read_bytes() == original
            and inspect_app() == (previous, container_id, runtime),
            'live runtime changed during staging; rerun',
        )
        unit_matches(drop_in, original)
        if paired:
            publisher_unit(original, helper, old_projector)
            publisher_pins(helper, old_projector)
            require(
                systemd('cat', UNIT) == unit
                and publisher_process(helper, old_projector) == live_publisher,
                'live publisher configuration changed during staging; rerun',
            )
        try:
            if paired:
                stop_publisher()
                preflight_projector(helper, new_projector, root)
                boundary = publisher_boundary()
            install_drop_in(drop_in, replacement, metadata)
            restart()
            verify(
                candidate, manifest, replacement, next_unit, next_runtime, replaced=True
            )
            if paired:
                verify_publisher(new_projector, replacement, boundary, media=True)
                verify(candidate, manifest, replacement, next_unit, next_runtime, replaced=True)
        except BaseException as error:
            for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
                signal.signal(sig, signal.SIG_IGN)
            try:
                if paired:
                    stop_publisher()
                    boundary = publisher_boundary()
                install_drop_in(drop_in, saved.read_bytes(), metadata)
                restart()
                verify(previous, old_manifest, original, unit, runtime)
                if paired:
                    verify_publisher(old_projector, original, boundary, media=False)
            except Exception as recovery:
                raise RuntimeError(
                    f'activation failed ({error}); rollback NOT verified ({recovery}); '
                    f'LIVE_SHA_UNVERIFIED; recover from {rollback}'
                ) from recovery
            raise RuntimeError(
                f'activation failed ({error}); rolled back and verified LIVE_SHA={old}'
            ) from error
        print(f'LIVE_SHA={sha}', flush=True)


def interrupt(sig, _frame):
    raise RuntimeError(f'interrupted by signal {sig}')


def remote(mode, data=None):
    source = Path(__file__).read_text()
    command = shlex.join(('sudo', '-n', '/usr/bin/python3', '-IB', '-c', source, mode))
    args = (
        'ssh',
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=10',
        'poseidon',
        command,
    )
    if data is None:
        return run(*args, stdin=subprocess.DEVNULL, timeout=30).decode().strip()
    return subprocess.run(args, input=data).returncode


def main(sha, *, paired=False):
    require(SHA.fullmatch(sha), 'pass a full lowercase 40-character main SHA')
    require(
        git('rev-parse', '--is-shallow-repository').strip() == b'false',
        'use a full Git checkout',
    )
    git('fetch', '--no-tags', REPO, 'refs/heads/main')
    main_tip = git('rev-parse', 'FETCH_HEAD').decode().strip()
    require(
        sha.encode()
        in git('log', '--first-parent', '--format=%H', main_tip).splitlines(),
        'candidate is not a release commit on fetched main',
    )
    with tempfile.TemporaryDirectory(prefix='wings-release-') as work:
        work = Path(work)
        candidate = work / 'candidate'
        candidate.mkdir()
        archive, manifest = archive_commit(sha, candidate)
        validate_candidate(candidate, paired=paired)
        require(
            tree(candidate) == manifest, 'candidate checks modified the release tree'
        )
        old = remote('--live-sha')
        require(SHA.fullmatch(old), 'could not identify live release')
        preserve(old, sha)
        previous = work / 'previous'
        previous.mkdir()
        _, old_manifest = archive_commit(old, previous)
        payload = dict(
            old=old,
            sha=sha,
            old_manifest=old_manifest,
            manifest=manifest,
            archive_sha256=digest(archive),
            paired_projector=paired,
        )
        code = remote('--activate', json.dumps(payload).encode() + b'\n' + archive)
        if code == 255:
            print(
                'SSH connection lost; live SHA unverified. Check Poseidon before retrying.',
                file=sys.stderr,
            )
        return code


if __name__ == '__main__':
    try:
        args = sys.argv[1:]
        if args == ['--live-sha']:
            print(current_release(ROOT))
        elif args == ['--activate']:
            for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
                signal.signal(sig, interrupt)
            payload = json.loads(sys.stdin.buffer.readline())
            deploy(ROOT, DROP_IN, ORIGIN, payload, sys.stdin.buffer.read())
        else:
            paired = args[:1] == ['--with-media-projector']
            if paired:
                args = args[1:]
            require(
                len(args) == 1,
                'usage: python3 -B scripts/deploy_poseidon.py '
                '[--with-media-projector] <verified-main-sha>',
            )
            sys.exit(main(args[0], paired=paired))
    except (
        OSError,
        ValueError,
        RuntimeError,
        subprocess.SubprocessError,
        tarfile.TarError,
        http.client.HTTPException,
    ) as error:
        print(f'Poseidon release: {error}', file=sys.stderr)
        sys.exit(1)
