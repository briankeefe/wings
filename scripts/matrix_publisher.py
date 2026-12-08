#!/usr/bin/env python3
"""Publish the private Matrix metadata index from an isolated Docker worker."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

WORKER = 'wings-matrix-projection'
INTERVAL = 15


def docker_args(projector, profile, image, cidfile):
    names = ['channel_directory.json', 'state.db']
    names.extend(
        name for name in ('state.db-wal', 'state.db-shm') if (profile / name).exists()
    )
    uid = (profile / 'state.db').stat().st_uid
    if uid == 0 or any(
        (profile / name).is_symlink() or not (profile / name).is_file()
        for name in names
    ):
        raise ValueError('unexpected projection input ownership or type')
    mounts = [
        arg
        for name in names
        for arg in (
            '--mount',
            f'type=bind,src={profile / name},dst=/opt/data/{name},readonly',
        )
    ]
    return [
        'docker',
        'run',
        '--rm',
        '--pull',
        'never',
        '--name',
        WORKER,
        '--cidfile',
        str(cidfile),
        '--log-driver',
        'none',
        '--network',
        'none',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--user',
        str(uid),
        '--security-opt',
        'no-new-privileges',
        '--pids-limit',
        '16',
        '--memory',
        '96m',
        '--memory-swap',
        '96m',
        '--ulimit',
        'core=0',
        '--tmpfs',
        '/opt/data:ro,mode=0555',
        *mounts,
        '--mount',
        f'type=bind,src={projector},dst=/project.py,readonly',
        '--entrypoint',
        '/opt/hermes/.venv/bin/python',
        image,
        '-IB',
        '/project.py',
        '--project',
        '/opt/data',
    ]


def publish(projector, profile, store, image):
    with tempfile.TemporaryDirectory(prefix='wings-matrix-') as work:
        cidfile = Path(work) / 'cid'
        try:
            raw = subprocess.check_output(
                docker_args(projector, profile, image, cidfile),
                stdin=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=25,
            )
        except subprocess.TimeoutExpired:
            # Docker can outlive a timed-out CLI. Remove only the container this
            # invocation created; the reserved name prevents overlapping work.
            if cidfile.is_file():
                cid = cidfile.read_text().strip()
                if re.fullmatch(r'[a-f0-9]{64}', cid):
                    subprocess.run(
                        ['docker', 'rm', '-f', cid],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=5,
                    )
            raise
    if len(raw) > 1 << 20:
        raise ValueError('projection too large')
    data = json.loads(raw)
    if (
        data['version'] != 2
        or data['profile_id'] != '/opt/data'
        or not 0 <= time.time() - data['generated_at'] < 45
        or not isinstance(data['topics'], list)
        or not isinstance(data['local'], list)
    ):
        raise ValueError('invalid projection')
    out = tempfile.NamedTemporaryFile(dir=store, delete=False)
    staged = Path(out.name)
    try:
        with out:
            out.write(raw)
            out.flush()
            os.fsync(out.fileno())
        staged.replace(store / 'index.json')
    finally:
        staged.unlink(missing_ok=True)
    return len(data['topics']), len(data['local'])


def serve(projector, profile, store, image):
    while True:
        try:
            publish(projector, profile, store, image)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            (store / 'index.json').unlink(missing_ok=True)
            print('Matrix projection unavailable', flush=True)
        time.sleep(INTERVAL)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('projector', type=Path)
    parser.add_argument('--profile', type=Path, required=True)
    parser.add_argument('--store', type=Path, required=True)
    parser.add_argument('--image', required=True, help='locally installed image ID')
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', args.image):
        parser.error('--image must be an immutable image ID')
    inputs = (
        args.projector.resolve(strict=True),
        args.profile.resolve(strict=True),
        args.store.resolve(strict=True),
        args.image,
    )
    # Atomic replacement changes the index inode. Lock the output directory
    # for the whole invocation, including idle time and failure cleanup.
    store_fd = os.open(inputs[2], os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            fcntl.flock(store_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit(
                'Matrix publisher already owns this output directory'
            ) from None
        if args.once:
            topics, local = publish(*inputs)
            print(f'Projected topics: {topics}; interactive local bindings: {local}')
        else:
            serve(*inputs)
    finally:
        os.close(store_fd)


if __name__ == '__main__':
    main()
