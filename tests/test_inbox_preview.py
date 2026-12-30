from unittest import TestCase

from inbox_preview import excerpt


def reply(text, **fields):
    return {'row_kind': 'message', 'role': 'assistant', 'text': text, **fields}


class InboxPreviewTest(TestCase):
    def test_drops_link_and_image_labels_targets_and_titles(self):
        text = (
            'The **shortlist** [private name](https://example.invalid/a(b) "private ) title") '
            'has two entries. ![secret caption](<file:/private/my-image.png>)'
        )
        self.assertEqual(excerpt([reply(text)]), 'The shortlist has two entries.')

    def test_formatted_paths_stay_private_with_or_without_links(self):
        for text in (
            'Use **/private/report.txt** for this.',
            'See **/var/cache/image.png** or [the guide](https://example.invalid).',
            'See _~/Documents/proof.csv_ for the proof.',
            'See ~~./private/proof.csv~~ or [the guide](https://example.invalid).',
            'Check path=**../private/result.txt** before replying.',
            'Check result:**/private/summary.csv**.',
            '**See /private/report.txt for the result.**',
            '**File**: report.csv',
        ):
            with self.subTest(text=text):
                self.assertIsNone(excerpt([reply(text)]))
                self.assertEqual(
                    excerpt([reply(f'{text}\nThe report is ready.')]),
                    'The report is ready.',
                )
        text = '**Note**: 2 / 3, A/B and ~5. [the guide](https://example.invalid)'
        self.assertEqual(excerpt([reply(text)]), 'Note: 2 / 3, A/B and ~5.')

    def test_uses_plain_prose_after_known_line_local_material(self):
        text = (
            '[private result](https://example.invalid/private)\n'
            '```json\n{"token": "secret"}\n~~~\nTool details.\n```\n'
            'MEDIA:/private/image.png\n'
            'Report saved at (/private/result.txt).\n'
            'The report is ready.'
        )
        self.assertEqual(excerpt([reply(text)]), 'The report is ready.')

    def test_unavailable_never_exposes_a_continuation_or_older_message(self):
        older = reply('An older reply must not appear.')
        for latest in (
            reply(
                '[link](https://example.invalid/unsafe\nPrivate title)\nLater prose.'
            ),
            reply('<script>\nRaw markup private.\n</script>\nLater prose.'),
            reply('```python\nPrivate tool output.'),
            reply('[link](https://example.invalid/private)'),
            reply('', truncated=True),
            reply('MEDIA:/private/unverified.txt'),
        ):
            with self.subTest(latest=latest):
                self.assertIsNone(excerpt([older, latest]))

    def test_labels_verified_attachments_without_disclosing_the_reference(self):
        row = {
            **reply('', channel_images=[{'url': '/private/image.png'}]),
            'role': 'user',
        }
        older = reply('An older reply must not appear.')
        self.assertEqual(excerpt([older, row]), 'Image attachment')
        row['channel_file_names'] = ['Private report.csv']
        self.assertEqual(excerpt([older, row]), 'File attachment')
        row['text'] = (
            'The report you requested.\n\n--- Attached Context ---\nPrivate data.'
        )
        self.assertEqual(excerpt([older, row]), 'The report you requested.')
        row['text'] = '--- Attached Context ---\nPrivate data.'
        self.assertEqual(excerpt([older, row]), 'File attachment')
