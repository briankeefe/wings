import json
from pathlib import Path
import select
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from unittest import TestCase

ROOT = Path(__file__).resolve().parents[1]


class MatrixPublisherTest(TestCase):
    def test_only_the_owner_can_remove_or_replace_the_index(self):
        with TemporaryDirectory() as directory:
            store = Path(directory)
            index = store / 'index.json'
            snapshot = json.dumps(
                {
                    'version': 2,
                    'profile_id': '/opt/data',
                    'chat_id': '-1003793107358',
                    'topics': [],
                    'local': [],
                    'generated_at': time.time(),
                }
            ).encode()
            index.write_bytes(snapshot)
            command = [
                sys.executable,
                '-IB',
                ROOT / 'scripts/matrix_publisher.py',
                ROOT / 'src/matrix_projection.py',
                '--profile',
                store,  # No state.db: the serving owner must fail closed before Docker.
                '--store',
                store,
                '--image',
                'sha256:' + 'a' * 64,
            ]
            with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as owner:
                try:
                    readable, _, _ = select.select([owner.stdout], [], [], 5)
                    self.assertTrue(readable, 'Owner did not report its source failure')
                    self.assertEqual(
                        owner.stdout.readline(), 'Matrix projection unavailable\n'
                    )
                    self.assertFalse(
                        index.exists(), 'Source failure must remove the stale index'
                    )

                    # Replace the index inode while the daemon still owns the store.
                    index.write_bytes(snapshot)
                    for mode in ([], ['--once']):
                        with self.subTest(mode=mode):
                            out = subprocess.run(
                                [*command, *mode],
                                capture_output=True,
                                text=True,
                                timeout=3,
                            )
                            self.assertEqual(index.read_bytes(), snapshot)
                            self.assertNotEqual(out.returncode, 0)
                            self.assertIn(
                                'already owns this output directory', out.stderr
                            )
                finally:
                    owner.terminate()
                    owner.wait(timeout=5)
