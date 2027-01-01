import base64
import json
from pathlib import Path
from unittest import TestCase

from proxy import ImageAttachments, Refusal


class FileAttachmentTest(TestCase):
    def test_upload_bound_to_submission_and_remaining_slots(self):
        files = ImageAttachments(Path('/profile'), b'k' * 32)
        submission = '1' * 32
        staged = {
            'path': '/profile/uploads/web-1234567890abcdef-notes.txt',
            'profile_home': '/profile',
            'install_id': 'install',
        }
        value = base64.urlsafe_b64encode(
            json.dumps([staged, 'notes.txt']).encode()
        ).decode()
        upload = value + '.' + files.sign(f'file-stage:{submission}:{value}')
        self.assertEqual(
            files.file_admission([upload], submission, 1), [(staged, 'notes.txt')]
        )
        for token, request, remaining in (
            (upload, '2' * 32, 1),
            (upload, submission, 0),
            (upload[:-64] + '0' * 64, submission, 1),
        ):
            with self.assertRaises(Refusal):
                files.file_admission([token], request, remaining)

    def test_completed_reply_only_grants_explicit_managed_basename(self):
        files = ImageAttachments(Path('/profile'), b'k' * 32)
        session, admission = 'local-' + 'a' * 64, 'b' * 32
        root = '/profile/cache/generated/files'
        result = {
            'session_id': session,
            'final_response': '\n'.join(
                [
                    f'Prose about {root}/unattached.pdf',
                    f'MEDIA:{root}/Café report.pdf',
                    f'MEDIA:{root}/variant.jpg',
                    f'MEDIA:{root}/../secret.txt',
                    'MEDIA:/profile/private/secret.txt',
                ]
            ),
            'persisted_turn': {
                'complete': True,
                'user_row_id': 1,
                'final_assistant_row_id': 2,
                'row_ids': [1, 2],
            },
        }
        receipt = {
            'status': 'terminal',
            'outcome': 'completed',
            'admission_id': admission,
            'ref': {'profile_id': '/profile', 'session_id': session},
            'result': result,
        }
        result['channel_files'] = [{'url': '/untrusted'}]
        files.output_files(receipt, session, 'c' * 32)
        self.assertNotIn('channel_files', result)
        files.output_files(receipt, session, admission)
        self.assertEqual(
            [file['name'] for file in result.pop('channel_files')],
            ['Café report.pdf', 'variant.jpg'],
        )
        proof = result['persisted_turn']
        proof.update(complete=False, row_ids=[1, 2, 3, 4], final_assistant_row_id=4)
        files.output_files(receipt, session, admission)
        attachments = result.pop('channel_files')
        self.assertEqual(
            [file['name'] for file in attachments], ['Café report.pdf', 'variant.jpg']
        )
        self.assertTrue(attachments[0]['url'].endswith('/Caf%C3%A9%20report.pdf'))
        for anchors in (
            {'final_assistant_row_id': None},
            {'final_assistant_row_id': 3},
            {'user_row_id': 2},
        ):
            with self.subTest(anchors=anchors):
                result['persisted_turn'] = {**proof, **anchors}
                files.output_files(receipt, session, admission)
                self.assertNotIn('channel_files', result)
