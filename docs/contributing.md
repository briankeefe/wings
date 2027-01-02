# Contributing to Wings

Read the [contributor and agent guidance](../src/AGENTS.md) before editing. Keep `README.md` as the only tracked file at the repository root. `src/` holds the no-build app, `tests/` the automated checks and browser fixtures, `scripts/` the deployment command, and `docs/` the project documentation. The proxy serves allowlisted app assets at their existing top-level URLs, not under `/src/`.

## Formatting

From the repository root, format tracked first-party code with pinned Black and Prettier. These commands leave vendored Markdown-It, lockfiles, images, and fonts untouched:

```sh
git ls-files -z -- '*.py' |
  xargs -0 uvx --from black==26.3.1 black --config /dev/null --target-version py311 --skip-string-normalization
git ls-files -z -- '*.js' '*.mjs' '*.cjs' '*.css' '*.html' '*.webmanifest' '*.json' \
  ':!src/markdown-it.mjs' ':!tests/e2e/package-lock.json' |
  xargs -0 npx --yes prettier@3.8.1 --no-config --single-quote --no-bracket-spacing \
    --arrow-parens avoid --trailing-comma none --html-whitespace-sensitivity strict --write
```

For a read-only check, add `--check` to Black and replace Prettier's `--write` with `--check`.

## Python and JavaScript checks

From the repository root, use Node 22+ and the pinned stock Hermes Python environment from the browser setup below. Install `pywebpush==2.2.0` there for the push tests. The model-family tests import stock Hermes adapters.

```sh
PYTHONPATH=src:scripts /tmp/channels-e2e-hermes/.venv/bin/python -B -m unittest discover -s tests
node --test tests/*.test.mjs
```

## Rendered UI regression

Read the [timeline and composer contract](UI-DECISIONS.md) before changing either surface. The [browser runner](../tests/e2e/run.py) starts a password-protected stock Hermes instance on loopback with a fresh profile and SQLite registry for each check. It uses synthetic topics and a deterministic local model.

From the repository root:

```sh
# Linux, Python 3.11+, Node 22+, npm and uv. Use a separate stock checkout.
git clone --branch v0.23.4 --depth 1 https://github.com/NousResearch/hermes-agent.git /tmp/channels-e2e-hermes
uv sync --project /tmp/channels-e2e-hermes --locked --extra web --extra sms --extra mcp  # sms supplies aiohttp; mcp supplies the tool-label fixture

export PLAYWRIGHT_BROWSERS_PATH="${XDG_CACHE_HOME:-$HOME/.cache}/channels-e2e-playwright"
npm --prefix tests/e2e ci
npm --prefix tests/e2e exec -- playwright install --only-shell chromium
python3 -B tests/e2e/run.py /tmp/channels-e2e-hermes --artifacts "$(mktemp -d)/receipts"
```

Use the stock revision pinned in `tests/e2e/run.py`. If Chromium can't start because of missing system libraries, install the ones Playwright reports. Use `--suite native-timeline` (or another name from `tests/e2e/run.py --help`) and `--device phone|desktop` to limit the run.

Use `--suite async-media --previous-app /path/to/wings-156` for matched phone and desktop captures and an in-place upgrade of real pre-publication cursor caches. The isolated browser suite runs stock delegation and the real read-only projector, checks automatic inline decode and byte-correct downloads, and exercises refresh, reconnect, cold recovery, and attachment boundaries. Without `--previous-app`, it runs the candidate scenarios only.

For changes to the Chat reply comet, run `native-timeline` on phone and desktop. It measures horizontal motion along the header divider, compares idle and active control positions, and checks that reduced motion leaves a steady accent line. Run `active-steering` for continuity through Steer, live tools, and history refresh, plus recovery after a failed read. `accepted-history` distinguishes Send intake from a confirmed reply.

For changes to Topics reply progress, run `--suite topic-running` on phone and desktop. It checks the 2px top-edge track, synchronized horizontal motion across independently running rows, and a steady line in reduced motion and forced colors. It also checks stable title and unread positions, accessible pin state, isolation, reconnect, completion, and Stop.
On desktop, the Comet shares the inset highlight's rounded edge, leaving a 4px gap between adjacent highlighted rows without shrinking either click target.

Use `--suite inbox --previous-app /path/to/unchanged-wings` for matched phone
and desktop captures against the same disposable stock Hermes. The check covers
cold saved and scheduled excerpts, the 220px rail and 320px phone, non-reading
previews, current binding, static pinned grouping, filtering, and the Appearance
switch through reload, new activity, disconnect and sign-out. Compare loaded,
empty and pending preview rows with the centered single-line rows.
The inbox check also compares descender ink with the same text unclipped at
fractional zoom, without storing a font-specific screenshot baseline.

For unread changes, run `topic-open-unread`, `visible-unread`, `fast-switch-unread`, `unread-read-queue`, `unread-read-retry`, and `unread-landing` on phone and desktop. They cover quick opens and returns, saved completions and late publication, legacy batches, same-socket retry, mixed contexts, explicit targets, and draft and scroll continuity.

For voice changes, also run `node --test tests/voice.test.mjs` and `PYTHONPATH=src python3 -B -m unittest discover -s tests -p test_voice_proxy.py` with the stock Python environment. Exercise **Start voice** over HTTPS or localhost with microphone permission and working speech providers in a disposable profile. Check one submission per utterance, interruption during playback, mute, permission denial, and leaving Chat while transcription is pending. Keep an unsent draft in the topic and verify it survives. Check that an API key alone never offers GPT-Live. A local WebRTC peer can exercise the subscription wire format; it cannot establish an account’s voice entitlement or verify provider audio quality.

In the full-screen call, check captions against the current utterance, **Interrupt** during playback, and the stationary waveform with reduced motion. Minimize with Escape and the down arrow, then expand from the composer. Verify the same timer and mute state, no second microphone request, and draft recovery after ending from either surface.

Use `--suite pwa-manifest` to verify that Chromium sends the signed-in
stock Hermes session cookie when fetching the Wings install manifest and parses
it as a standalone app on phone and desktop.

Use `--suite internal-transcript` to check persisted Hermes automation and recovery inputs, turn-scoped silence, scheduled Markdown and its persisted local time, in-topic search, and reconnect on both layouts. The fixture seeds synthetic transcript rows through stock Hermes persistence without running a background command. It also verifies that a real message quoting recovery wording stays visible even when Hermes infers a recovery display kind from the quote.

Use `--suite scheduled-context --previous-app /path/to/wings-at-837b00c` for
matched signed-in phone and desktop checks. Pinned Hermes serves single- and
multi-result merge fixtures, including split stock pages, exact repeated
pastes, Chat Search, scheduled notification targets, Inbox, and a carrier
arriving after Chat mounts. The check holds raw evidence to exercise online
cache migration and confirms that the carrier remains in the model input.

Use `--suite live-reply` to gate three real model chunks and completion independently on stock Hermes. It checks Markdown safety, reconnect replay, topic isolation, Stop, sent-message anchoring, and manual scrolling on both layouts. The Chat header comet stays active as text streams, goes quiet during disconnect or Stop, and returns on reconnect only if the topic is still replying.

Use `--suite clarification` to exercise the stock clarify tool on phone and desktop. The fixture checks choice and text answers, invalid bindings, stale responses, lost acknowledgement, reconnect, draft isolation, expiry and Stop. Its shorter wait applies only to the disposable profile.

Use `--suite weak-link-delivery` to delay inbound stock frames by 800 ms on
both layouts and additionally hold transcript and receipt responses. The
fixture measures time from the first delta to visible text and from the
terminal frame to the next enabled Send, submits an explicit follow-up before
history is released, and verifies that the saved reply reuses its mounted row.

Use `--suite delivery-restart --previous-app /path/to/wings-at-72eb4d6` for
matched phone and desktop checks. It stops and restarts Wings with SIGTERM
around real stock admission using the same disposable Hermes and registry.
It checks one submission, never-forwarded Send and Queue recovery, accepted
outbox recovery, a live-socket delayed frame, and Copy for older unknowns.

Use `--suite send-diagnostics` to measure controlled preparation, acknowledgement, first text and Chat rendering delays on stock Hermes on both layouts. It also checks early reply ordering, background and incomplete attempts, privacy, storage isolation and retention, and clearing saved timings.

Use `--suite settings-stability` on phone and desktop for App settings. It holds real stock model and scheduled-job responses to check intermediate frames, fast and slow first opens, saved family and effort on reopen, input focus, fresh and stale refresh errors, and the disclosures. Pass `--previous-app /path/to/unchanged-wings` for matched screenshots and frame receipts.

Use `--suite incident-monitor --previous-app /path/to/unchanged-wings` with the incident-alerting base to compare signed-in phone and desktop before and after. This suite needs Node 22.13+ for its built-in SQLite reader. Install `pywebpush==2.2.0` in the test environment or point `CHANNELS_TEST_PUSH_DEPS` at a local dependency directory. The suite uses disposable pinned stock Hermes, a loopback model and fault relay, and an inert push sink. It reads capture receipts directly from the local read-only sidecar, checks old tabs and subscriptions, verifies a silent build change without a reload, and checks a code-only rollback. It never contacts a model or push provider. Focused regressions: `PYTHONPATH=src:tests python3 -B -m unittest test_incident_monitor test_channels_push` and `node --test tests/push-worker.test.mjs`.

Use `--suite background-work` to check a real detached stock Hermes delegation and a real background terminal process, foreground priority, topic isolation, Send, Start fresh, reconnect, and completion on both layouts. Detached work lights the fixed Dock Light slots in Chat and Topics, not the reply Comet. The suite also covers pinned rows across reload, including unread and draft state.

Use [`--suite reply-attachments`](../tests/e2e/reply-attachments.browser.mjs) to check JPEG and PNG previews, original download names and bytes, reload, and Files Jump through authenticated stock receipts. A steered turn exercises two attachments on a receipt that identifies the committed reply without proving the whole turn. The suite also checks ordinary links and file downloads, and that Markdown images, scratch paths, and Desktop preview directives don't become attachments.

Use [`--suite reply-to-message`](../tests/e2e/reply-to-message.browser.mjs) to check the exact quoted prompt at the model after **Start fresh**, warnings for lines omitted on Copy, refusing partial selections of file paths, cancel, failed upload, topic switching, and the no-Steer guard.
It also checks **Edit and resend** on both layouts: right-click, keyboard and touch access, no ellipsis or layout movement, exact draft text, blocked replacement and busy states, a single fresh Send, unchanged saved history after reload, and no editor for warm previews, quoted prompts, attachments, or earlier contexts.

Use `--suite link-reply-actions` to compare reply geometry across warm history validation and on hover, exercise native link context and activation, and verify exact clipboard Markdown and Reply focus on both layouts. It opens reply actions at both edges of a long transcript by right-click or touch hold, then uses Copy and Reply without moving the transcript.

Use `--suite clipboard-paste` for Chromium clipboard and Ctrl+V checks, synthetic mixed and over-limit payloads, and deliberate sending through stock Hermes on both layouts. After checking draft recovery from a rejected upload, it holds the retry to verify the decoded outgoing preview before submission, then checks reuse without a sender download and persisted images on a fresh page.

Use `--suite draft-continuity` to check multiline selection and inner scroll across topic switches, same-tab reload, context and omission review, account and profile isolation, cleanup, storage failure, and no replay after an explicit pending Send. It also covers opt-in device drafts, interrupted writes, stale listings, repeated text during an uncertain Send, recovery after upload failure, revocation while another tab holds the lock, and deliberate transfer of a cold offline note.

Use `--suite topic-instructions` to check that stock Hermes receives topic guidance while the saved chat, attachment captions, and search show only what the operator typed, even after an instruction edit and reload. It also checks the pending and saved photo position and literal instruction examples.

Use `--suite tool-labels` for live and expanded vision and MCP labels, matching accessible status, and separate groups for tool IDs that produce the same readable label. It holds stock verification during live settlement, a warm switch, a signed-in page restart, and a staged archive load. It checks the trusted offline reader, unchanged warm cursor traffic, a turn without tools, and that the cached summaries contain no raw tool details.

To check forward and rollback compatibility, add `--previous-app /path/to/previous/wings` to the `tool-labels` runner. Both actual asset versions use one disposable signed-in origin, including service-worker updates, IndexedDB, legacy cursor offsets, and trusted offline reading. The check runs old → new → old → new and tests byte accounting with a transcript over the disk limit.

Use `--suite topic-delete` (Node 22.13+ for built-in SQLite) to check cancel, a real registry write failure and retry, old bookmarks, and reprojected imports on both layouts. The disposable Hermes fixture verifies that the deleted topic’s session, transcript, and uploaded image survive.

Use `--suite topic-cache` to measure first-open transcript requests and bytes,
hold the foreground `topic.history` reply while opening a warm topic, and
verify that its preview has no message actions or persistent writes and does
not mark the unread reply before validation. It switches A → B → A while an
abandoned response is held, verifies that B is editable on the same socket,
and checks that abandoned reads neither continue nor submit a deferred draft.
It also holds an older **Start fresh** segment to check the latest context's
position and controls, and delays eight real receipts to check that at most
four are in flight. The suite also covers legacy storage purge, appends,
rewrites, reconnect, account and profile changes, deletion, and sign-out.
It measures the first populated frame with 0, 120 and 300 ms delays and checks **Return to place** across viewport changes.

Use `--suite persistent-topic-cache` to close the signed-in page and open a new
one with the same origin storage. On phone and desktop it holds stock auth,
binding, and transcript replies; checks retention after opening eleven topics,
the 60-message limit, hidden-input omission, and read-only rendering; and
records first render, transcript and resume traffic, unchanged cursors, appended
rows, reset, and quota refusal.

Use `--suite instant-resume` to close a signed-in tab and launch a bare URL
with stock transcript verification held. It measures the first populated and
verified frames and checks scroll position, explicit navigation, reconnect,
tab isolation, and unavailable or stale browser metadata on both layouts.

Use `--suite offline-reading` to exercise the trusted-device opt-in and
offline launch against the disposable stock profile on both layouts.

Use `--suite accepted-history` to hold real history replies during an idle
refresh. It checks that explicit Send appears immediately, submits once after
validation, and restores the draft if validation fails. It also checks offline
Send, proven self-initialization, and recovery with held or lost
acknowledgement and stale history. It reloads before and after stock admission,
checks tab isolation and attachment omission, and counts actual Send frames.
The same suite holds the actual submission before forwarding it to stock and
checks that a newer identical draft survives the acknowledgement and history.
`active-steering` checks the equivalent editor handoff for Steer, including
separate recovery after a lost acknowledgement and no automatic retry.

Use `--suite queued-follow-ups --previous-app /path/to/unchanged-wings`
for matched phone and desktop captures during the same held reply. It checks
two real FIFO admissions, quote and file delivery, live text and tool order,
a real binding refusal, lost acknowledgement, topic switching, reload, and
generation-fenced Stop. It also checks hold, right-click, keyboard access,
gesture cancellation and explicit queue shortcuts. Run `composer-keys` for
physical and onscreen Enter and `active-steering` for default Steer and recovery.
On both layouts, `queued-follow-ups` checks that only the intended glyph is
visible for Send, Steer and direct Queue. `accepted-history` checks that only
the spinner is visible during held Send intake.

Use `--suite fast-switch-unread` to hold stock replies, switch before and after the send acknowledgement, and control when the real metadata projection is published. A verified reply seen before publication must not flash an unread badge after a follow-up or topic switch. A reply first rendered offscreen, in Search or Files, or behind a menu stays unread until revealed. Neither prefetch nor repeated projection should mark or count an event twice.

Use `--suite topic-open-unread` for two scheduled and two regular chats with real stock history. It checks a cold failed open, a fast return from painted warm Chat with the transcript and receipts held, a newer arrival outside the selected snapshot, exact server commits after reload off-topic, and an independent client's listing.

Use `--suite unread-read-retry` to refuse a held exact read after the viewport settles on phone and desktop. The normal listing retries it once without reconnecting. Search, scrolling or switching away cannot trigger a read, and a newer unseen reply and a persistently refused event keep their badges.

Use `--suite unread-read-queue` on phone and desktop to hold exact reads, retry once on a healthy socket after a deadline, reconnect, and reload off-topic while a receipt is pending. It also checks exact legacy and newer event counts, storage failure, tab and identity boundaries, and sign-out. Add `--previous-app /path/to/unchanged/wings` for matched before/after captures with the same stock fixture, origin, and held write.

Use `--suite background-outbox` to switch away from twelve separate deliberate
Sends before stock receives them. The exact background completions free the
outbox slots without opening or acknowledging those topics.

Use `--suite topic-filter` to check local topic and recent-message matches on phone and desktop. It checks pin order, hiding group labels while filtering, unread status, zero requests while filtering, offline names, clear and Escape restoration, draft isolation, fit at 320 CSS px, and jumping only after the exact result is verified, including a second client starting fresh.

Use `--suite topic-create` on phone and desktop to check the compact sheet and desktop inline editor: focus and dismissal, keyboard viewport and breakpoint changes, scrolled and filtered lists, active Chat and drafts, stock validation and retry, a single creation under repeated submission, and a reconnect after a lost acknowledgement.

For changes to the Topics sidebar, compare a long title’s position and width with and without the unread dot. Both layouts reserve trailing space for the dot; the reply progress track uses no layout space. Check that low and high counts use the same dot, assistive technology still gets the count, and opening a listed unread topic clears its dot without marking newer arrivals.

On Linux x86-64, if Playwright downloads Chromium but stalls extracting it, unpack the pinned [Chrome Headless Shell archive](https://cdn.playwright.dev/builds/cft/147.0.7727.15/linux64/chrome-headless-shell-linux64.zip) with `unzip -o <archive> -d "$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-1217"` and rerun the Python command.

After installing the browser dependencies above, run `node tests/e2e/reconnect.browser.cjs` against an isolated, password-gated instance with working local inference. Set `CHANNELS_ORIGIN`, `CHANNELS_USER`, and `CHANNELS_PASSWORD_FILE`. Optional settings are `PLAYWRIGHT_MODULE`, `CHROMIUM`, and `CHANNELS_SCREENSHOTS`. The check creates synthetic topics and verifies cold-start and in-conversation recovery on phone and desktop.

For image or attachment-control changes, the separate paperclip fixture (not included here) can check the painted icon and keyboard target, model image parts, stock tool output, inline bytes before and after reload, and draft recovery after a refused upload. Use the same stock Python environment and a clean profile. Point its app path at `src/`.
