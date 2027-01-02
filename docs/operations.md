# Wings operations

## Backups and upgrades

Keep `links.sqlite` and its private state directory paired with exactly one stock Hermes profile and Webapp. Back them up together. The registry stores the image signing key, topic metadata, and session bindings. Replacing a used registry with an empty one loses the bookmarks and bindings.

The registry upgrade preserves Matrix topics, app-created topics, and roots explicitly rotated through the registry. Standalone stock sessions from the old picker are neither adopted nor deleted. An older single-session UI cannot reconstruct linked topics; rolling back code alone won't show new topics or metadata changes. No historical Channels chat-store import is needed. The Node release (`298cc02`) uses a different architecture.

## Existing Hermes runtime and profile

The [existing-install setup](../README.md#use-an-existing-hermes-install) was tested with the official Linux source installer for stock Hermes `v0.23.4` and its managed Python 3.14. An isolated profile kept its existing model config and transcript. The browser test used the Hermes password form, selected model families, sent messages to a local model fixture, and reloaded the topic URL. An earlier check with a manual Git/uv checkout also reopened the bookmark after restarting Wings without restarting Hermes. Other Hermes versions, macOS and Docker, named or multiplexed gateways, service-manager restarts, OAuth, and Tailscale Serve were not exercised here.

Use the absolute profile directory the gateway actually runs with, including any `HERMES_HOME` override in its service environment. `--profile-home` tells Wings where that profile's media lives; it does not select a profile on the gateway. `--upstream-port` is the port of that same gateway's Webapp on `127.0.0.1`. Wings does not discover profiles or turn existing standalone Hermes conversations into topics. Keep each profile paired with its own Wings registry; never point a second profile at an existing `links.sqlite`.

Use the installed `hermes` command for profile and gateway operations. The [stock `run-in-hermes-env` helper](https://hermes-agent.nousresearch.com/docs/reference/package-management#activate-an-existing-installation) supplies the checkout and its managed dependencies through `PYTHONPATH`. Keep `-PsB` in the Wings command; `-I` ignores that path. Hermes may sync its managed dependencies and prepare its separate test environment when the helper runs. An environment with only `aiohttp` can start the proxy but cannot load the model picker, which uses stock Hermes adapters.

For general reply files, the verified gateway used `HERMES_DASHBOARD_FILES_ROOT="$HERMES_HOME/cache/generated"` in its process environment. Keep an existing compatible root. If you set one, apply it to the Hermes gateway, not Wings. This setting also restricts what the stock Webapp's file browser can open. Restrict writes under the generated directory to the operator and trusted processes.

## Deploy verified `main` to private Poseidon

After merging, pull `main` in a clean checkout and run the acceptance checks for the exact candidate, including any other changes that came in with the pull. From the repository root, use a local Python environment with `aiohttp` and `pywebpush==2.2.0`, Node.js, and noninteractive SSH and sudo access to `poseidon`:

```sh
python3 -B scripts/deploy_poseidon.py <verified-main-sha>
```

Pass the full 40-character SHA. The command fetches GitHub `main`, checks first-parent membership, and runs the Python and Node regression checks from the exact Git archive. It refuses downgrades, unexpected live mounts or configuration, and live files that differ from their labeled Git release. A squash-merged live release is eligible only if its identical Git tree appears in the candidate's first-parent history. Reconcile live-only changes in `main` before proceeding.

Under Poseidon's `.release.lock`, the command verifies the staged bytes and saves the current systemd drop-in and a checked SQLite online backup in a private `ROLLBACK_DIR`. It switches the source of the read-only `/app` mount to the new SHA directory. When moving from a flat release to the `src/` layout, it also switches the proxy argument from `/app/proxy.py` to `/app/src/proxy.py`; other arguments, mounts, and configuration stay intact. It verifies the running release, Docker runtime, private Tailscale route, signed-out auth and denied filesystem access, and exact bytes at canonical HTTPS asset URLs. Success reports `LIVE_SHA`. If activation or a health check fails, the command restores the original drop-in (including its proxy argument), verifies the preceding release and reports its SHA, then exits nonzero.

This is an app-only rollout. Do not use it to change the host unit, Hermes, routing, or push credentials, or for a registry migration that the preceding app cannot read. Rollback never restores SQLite or discards newer writes. If recovery cannot be verified or the connection drops, inspect the actual `/app` mount and service before retrying. For manual recovery, take the same rollout lock, restore the saved drop-in from `ROLLBACK_DIR` atomically, reload systemd, restart `channels-tailnet-8451.service`, and verify the previous mount, sign-in gate, and served assets. Keep the SQLite backup for separate, explicit data recovery.

Run `PYTHONPATH=src:scripts python3 -B -m unittest discover -s tests -p test_deploy_poseidon.py` for the disposable release fixtures. They do not contact Poseidon.

## Topics seeded from The Matrix

`--matrix-index /matrix/index.json` enables metadata import from the initiating forum configured in [`matrix_projection.py`](../src/matrix_projection.py). An eligible thread must appear in the fixed profile's directory and current shared route, with matching stock origin and default transport. The publisher skips missing, ambiguous, and per-user routes. It publishes the canonical chat ID, thread ID, and label, with no Telegram session IDs or messages.

Wings identifies imported topics by `(chat_id, thread_id)`. Refreshing the source doesn't duplicate topics, overwrite custom names, or remove linked conversations that are no longer eligible. Each seeded topic has its own native Wings conversation; Wings doesn't contact Telegram or serve its history.

`python3 -IB src/matrix_projection.py --dry-run /opt/data` prints counts and approved fallback samples. A source outage pauses new imports without hiding existing topics.

Async MEDIA recovery uses the optional version 2 `media_candidates` field: at most 512 `(session_id, admission_id, user_row_id, final_assistant_row_id)` tuples from the latest 8192 admission sequence slots, newest first. The read-only projector checks complete row proofs in retained, completed admission results, with active async-delegation input and final assistant rows in the same session. Result bodies and admission payloads never leave SQLite.

The proxy keeps the existing 1 MiB cap, exact profile check and 150-second freshness gate. Only listed/licensed current or archived sessions receive lookup hints, including on an unchanged transcript cursor. The index watcher notifies mounted conversations of newly published proofs so a missed live event can recover without a new message. Wings still obtains `prompt.receipt` and checks admission, profile, session and both row anchors before attaching proxy-signed output. Hints never authorize MEDIA paths. Missing or retired proofs, proofs beyond retention, and stale indices cannot recover a missed completion.

Activate the app and projector from the same verified candidate. Keep the existing `c67bd6e5e66c0e95d247bad28ce4d353e393fc94/matrix_publisher.py` helper and its **60-second cadence**; retarget only its projector argument from `b1fbb181089938063dd4c22b4815d2473847abd4/matrix_projection.py` to the new release's `src/matrix_projection.py`. Preserve its UID, credentials, read-only isolation and mounts, worker image, and atomic output path. The CLI and required version 2 fields are unchanged. An app-only update leaves missed-completion recovery unavailable with the old projector. Before accepting activation, read back a fresh index and cold-reopen previews. Keep the previous app and projector pins for paired rollback; no Hermes or DB migration is needed.

Use the opt-in paired deployment after the reviewed commit lands on `main`:

```sh
python3 -B scripts/deploy_poseidon.py --with-media-projector <verified-main-sha>
```

The command stages under `.release.lock`, saves the original effective drop-in, and briefly stops the coupled unit before an isolated worker preflight. It switches the app and projector together in one drop-in, then verifies two fresh atomic indices 60 seconds plus worker runtime apart. On failure it restores both pins together. For manual rollback use the saved original drop-in and verify the prior app and projector pins; never restore SQLite.

### Roll out the Poseidon publisher separately

This is a separate operation, not part of the async MEDIA rollout above.

The [versioned publisher](../scripts/matrix_publisher.py) waits 15 seconds after each projection, down from the legacy host helper's 60 seconds. It locks its output directory for its lifetime, runs at most one isolated Docker worker, and atomically replaces the version 2 index. The proxy checks every 15 seconds and a visible tab refreshes its listing every five seconds. For mounted Wings conversations, the proxy records the exact committed final row from a successful stock completion and immediately invalidates authenticated topic listings. If the completion lacks row proof, the proxy can use the authenticated receipt for that admission's committed reply. Opening Chat before the index catches up can recover the same row through its existing receipt read, when the authorized stock history still shows it as the active head. The index remains the fallback for unobserved activity, including closed clients and scheduled results, and remains the only Web Push source. The registry de-duplicates by event identity and stores no transcript text. Older aggregate-only unread counts have no exact predecessor identities and fall back to the latest on open.

An older unread batch keeps its count and latest row identity after an upgrade. An exact read of that event clears the batch only. A normal Topics open acknowledges the exact event IDs listed when the topic was selected; new events are not part of that acknowledgement. In-place reads and notification or search jumps still use the exact visible rows.

The original `scheduled_unread` table remains compatible with the previous release. Wings mirrors the pending count and latest identity there; SQLite records the previous release's projected events, aggregate reads and topic deletions in the exact-event ledger. Rolling forward again preserves those writes without copying the aggregate a second time. The previous release still acknowledges its visible latest row as a batch. A current client connected to the previous proxy falls back to that same behavior until the proxy is upgraded.

The app-only rollout does not repin `ExecStartPost`. After the verified app release is staged, take `.release.lock`, save the effective `50-channels-release.conf`, and retain the old helper, projector, and pinned Docker image for rollback. Verify no stale `wings-matrix-projection` container is holding the worker name. Before starting the versioned daemon, run the new publisher with `--once` and a disposable private `--store`, using the same installed immutable Docker image ID, and check only schema, freshness, and projected counts. The legacy helper does not take the output lock; never overlap it with the new helper against the serving index.

Replace only the publisher helper in the existing `ExecStartPost` shell wrapper, preserving its background launch, current projector pin, and other commands. If the paired media rollout already changed the projector pin, keep that new pin instead of restoring the older one shown here. At the originally observed Poseidon pin, that invocation is:

```sh
/usr/bin/python3 -IB /opt/channels-tailnet-8451/releases/<verified-sha>/scripts/matrix_publisher.py \
  /opt/channels-tailnet-8451/releases/b1fbb181089938063dd4c22b4815d2473847abd4/matrix_projection.py \
  --profile /home/brian/hermes-docker/state \
  --store /opt/channels-tailnet-8451/native-index \
  --image <existing-sha256-image-id>
```

Reload systemd and restart `channels-tailnet-8451.service`. Verify the private app stays healthy, the approved app mount and push settings are unchanged, and at least two successive snapshots arrive about 15 seconds plus the worker runtime apart. Check cycle time and Docker load; restore the saved drop-in, reload, restart, and verify the previous cadence if freshness or host load regresses. Neither rollout nor rollback restores SQLite, changes Hermes, or sends a test notification to an existing device.

## Web Push

Use a reply-capable Matrix projection. Install `pywebpush==2.2.0` in the proxy Python environment and start Wings with `--push-config /private/push.json` alongside `--matrix-index`. The JSON file contains `private_key` (a persistent URL-safe unpadded P-256 private scalar) and `subject` (your contact as a `mailto:` URI). Keep the file private and back up the key. Changing it requires devices to subscribe again.

In App settings > Notifications, enable Scheduled results or New replies separately on each device. The sender checks exact Wings bindings, contacts only allowlisted browser push providers, skips activity from before opt-in and events already recorded as read, and expires events after 15 minutes. The sender checks the index every 15 seconds independently of the publisher. A device with New replies off gets no reply push even when Wings shows an unread badge. Web Push does not change Hermes scheduling or Telegram delivery. A job configured with `deliver: origin` keeps its original destination after Start fresh.

Push needs a secure browser context. Use [Tailscale HTTPS](../README.md#private-access-over-tailscale) on remote devices. On iOS/iPadOS 16.4+, use Safari's Add to Home Screen and launch from that icon. Enable Badges in system notification settings to show the total unread count. The browser and OS decide when to deliver alerts. Where supported, Mark as read only clears server unread state if the alert matches the latest unread event, then refreshes the installed app badge from the server. A stale alert does not clear newer items. Dismissing the alert does not mark it read.

From the repository root, run `PYTHONPATH=src:scripts python3 -B -m unittest discover -s tests -p test_channels_push.py` in the proxy environment and `node --test tests/push-worker.test.mjs`. Check notification buttons and Home Screen badges on physical Android and iOS devices.

### Optional message previews

With the separate reader installed, enable at least one alert and then **Message previews** in App settings on each device. Existing devices stay generic. Anyone who can see the lock screen or notification history may see the excerpt. Turning off previews, turning off alerts or signing out asks the browser to close preview cards; it cannot retract text already seen or retained by the OS. Test alerts never include a preview.

Reloading, navigating away or closing a tab leaves posted cards alone. A confirmed account or profile change clears previews. For scheduled results, Wings previews only the report, not the stock cron job name, ID or management footer. A malformed wrapper or result over 64 KiB stays generic.

The publisher and version 2 index are unchanged. Only for an opted-in subscription, the encrypted Web Push trigger adds a random 16-byte `preview` key (base64) to the topic and event IDs, never text. The proxy arms a one-use, in-memory delivery before provider I/O and drops it on failure or restart. The worker POSTs `action: preview`, `topic`, `event` and `delivery` (base64 SHA-256 of the key) to the same-origin HTTPS `/api/notifications`. No query parameters. The proxy checks stock cookie identity (provider, organization, user), device and category cutoffs, one fresh projected event, and the current topic binding before and after lookup. The 15-minute deadline runs from the event, not dispatch. Only the triggering worker has the key to open `ciphertext` (base64 of a 12-byte nonce and AES-128-GCM ciphertext with tag, UTF-8 `topic:event` as associated data). This also protects the loopback hop behind TLS termination. Responses are `no-store`. A missing, stale, ambiguous, revoked or unsafe result, an old client or a timeout leaves the generic alert.

**Private IPC.** The proxy looks for `preview.sock` beside the configured index, in the same read-only directory mount. It must be a mode `0600` Unix stream socket owned by the proxy UID. Keep this directory private and writable only by trusted operators and the publisher. The trusted proxy alone authorizes deliveries. Each accepted connection runs [one reader](../src/notification_preview.py), which checks Linux `SO_PEERCRED` against the configured proxy host UID. One newline-terminated JSON array `[local_session_id, event_id, timestamp_seconds]` (at most 256 bytes including LF), no paths, credentials or caller-selected profile. The only response is one UTF-8 line (at most 140 characters plus LF), or EOF on refusal. The reader checks the exact active assistant row or unique persisted local cron completion admission in a read-only SQLite snapshot. No transcript scan for a substitute, text in the index, response logs, or network listener.

**Separate Linux rollout, not part of `deploy_poseidon.py`.** Get explicit component approval. Keep the previous app SHA and save any previous socket/service units under the release lock. Verify the app's host UID, the non-root database reader UID, the read-only index mount, and that the profile is the same one used by the pinned projector. Stop if any mapping or the isolation below cannot be verified. After staging verified `main`, install these systemd units with the placeholders replaced. Pin the reader to that exact release independently of the app. The existing publisher, Docker image, Hermes, VAPID config and app mounts do not change.

```ini
# wings-preview.socket
[Socket]
ListenStream=/opt/channels-tailnet-8451/native-index/preview.sock
Accept=yes
SocketMode=0600
SocketUser=<proxy-host-uid>
RemoveOnStop=yes
MaxConnections=16

[Install]
WantedBy=sockets.target
```

```ini
# wings-preview@.service
[Service]
User=<non-root-reader-uid>
ExecStart=/usr/bin/python3 -IB /app/notification_preview.py /opt/data <proxy-host-uid>
StandardInput=socket
StandardOutput=null
StandardError=null
RuntimeMaxSec=5
LimitCORE=0
MemoryMax=96M
NoNewPrivileges=yes
CapabilityBoundingSet=
PrivateNetwork=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_UNIX
TemporaryFileSystem=/:ro
BindReadOnlyPaths=/usr /lib -/lib64
BindReadOnlyPaths=/opt/channels-tailnet-8451/releases/<verified-sha>/src:/app
BindReadOnlyPaths=/home/brian/hermes-docker/state/state.db:/opt/data/state.db
BindReadOnlyPaths=-/home/brian/hermes-docker/state/state.db-wal:/opt/data/state.db-wal
BindReadOnlyPaths=-/home/brian/hermes-docker/state/state.db-shm:/opt/data/state.db-shm
```

First run `systemd-analyze verify` and stage both units against a private disposable profile and index directory. Verify the sandbox, eligible and denied requests, unread and click behavior, and generic fallback with the socket stopped. Then `systemctl daemon-reload` and `systemctl enable --now wings-preview.socket`. Check ownership and mode, signed-out refusal and Settings availability without reading live messages or sending to existing devices. Never log socket traffic, keys, request bodies or response bytes.

**Rollback:** `systemctl disable --now wings-preview.socket`, stop any active `wings-preview@*.service` instances and verify the socket was removed. Restore the saved units (or remove the newly installed units), reload systemd, and verify generic alerts on a test device. For an app regression also follow the app rollback above. No SQLite restore or publisher rollback is needed. Stored opt-ins survive a service outage; a later restart still requires a fresh eligible event.

## Private incident monitoring

Wings automatically records content-free observations from the browser, Wings proxy and stock Hermes. There is no in-app incident view, alert, or push opt-in. An actionable failure still appears where it happened. **App settings > Diagnostics > View send timings** remains independent and local to the browser.

The app requests a capture lease when it opens, becomes visible or the browser comes online, and retries as needed to send a pending report. There is no periodic client poll. The proxy records build mismatches privately when an authenticated lease or verified sign-in check (including socket reconnect) presents a different signed build. The fingerprint comes from the document navigation's `Server-Timing`, not a probe response. Missing metadata leaves the recorded client build unknown. No probe reloads a tab or touches a draft.

Use existing on-host filesystem permissions to inspect the mode `0600` SQLite sidecar beside the topic registry (`<topic-state>.diagnostics`). With authorized host access, open it read-only and inspect recent rows or filter by one trace:

```sh
sqlite3 -readonly /path/to/topics.sqlite.diagnostics <<'SQL'
.headers on
SELECT datetime(stamp, 'unixepoch') AS utc, source, kind, operation, trace, version, step, status, frames
FROM incidents WHERE stamp >= unixepoch('now', '-7 days') ORDER BY id DESC LIMIT 30;
SQL
```

Use `AND trace = '<opaque request ID>'` before `ORDER BY` to correlate observations for one request. Hermes receives the same HTTP trace header or the trace prefix on its RPC ID; one Wings RPC can make several stock calls. The `outdated` category stores the served build in `step`. Browser reports are advisory; only Wings creates proxy and Hermes observations. The keyed `owner` column partitions records by verified account and profile without storing the identity or cookie. Keep operational output on the host; don't publish or copy the database into an app-served path.

Wings keeps up to 240 records per account and 2,000 per instance, split evenly between browser and trusted server observations. Records expire after seven days with background cleanup. Same-origin ingestion requires verified stock authentication and a lease bound to the account and session cookie. The endpoint accepts at most eight entries per request and 24 per minute per account. Reports never store messages, prompts, drafts, raw error text or stacks, arbitrary URLs, file paths, credentials, or subscription data. Only fixed categories and operations, timestamps, trace IDs, verified build versions, bounded HTTP status, and allowlisted source coordinates are recorded.

For unexpected disconnects `frames` holds the standard close code (0 for nonstandard), `hidden`, `recent-wake` (visible again within 15 seconds) or `active`, and affected RPC counts by method (255 maximum each). One socket row replaces the cascade; the first pending `prompt.submit` also keeps its RPC trace for uncertain delivery. Neither the code nor visibility establishes a cause. No close reasons are collected.

`attempts` is a separate 2,000-row, seven-day hourly aggregate. For a given owner and interval, group by operation and outcome and sum `total`. Divide each outcome by the sum across outcomes for that operation. `connect` counts new connection attempts through runtime negotiation, `rpc` counts individual calls and `identity` counts browser identity fetches (HTTP outcome, not parsed identity). Cancellations are separate. Counts are advisory, batched on activity, charged one report entry, not retried on ambiguous delivery and not a census of offline or closed tabs. Don't divide capped incident rows by these totals.

For drops per 100 established connections use `100 * socket.disconnected / connect.ok` over the same interval and owner, not the incident row count. This counts unexpected closes after negotiation; connections can span interval boundaries.

Verified tickets retain attribution on the authenticated socket beyond the five-minute HTTP window. Logout, rejected identity or account replacement invalidates that binding. Stock HTTP timeouts without recent verification increment only `attempts` with empty owner and outcome `stock-timeout`, never a browser-supplied outcome. These anonymous totals have no trace, build or user and are not browser attempts.

Monitoring is best effort. Known sign-in refusals, normal closes, deliberate cancellations and offline browser reports are not incidents. HTTP coverage is Wings' own app requests and proxy media boundary, not asset loads or navigation. A proxy with no recently verified cookie cannot assign an outage to an operator. A failed reply can be correlated when an active socket observes its Hermes admission and completion; monitoring does not replay or search transcripts. Browser reports stay briefly in memory if delivery fails. Ingestion and worker errors never feed the ledger. Storage outages can drop records without blocking Send or affecting connectivity.

Already-open old tabs stop receiving attention state after their next successful check; Wings does not forcibly refresh them or remove traces they already rendered. The former `/diagnostics` path returns 404 and its old hash falls back to Topics. Retired viewer, acknowledgment and push actions return 410, including authorization for older workers with queued push. No new incident push is sent to existing subscriptions; cards already delivered to a device may remain there. Reply, scheduled-result and preview preferences are unchanged.

No service, publisher, network, Hermes or profile configuration changes are needed. Old clients can keep sending capture reports. Code rollback leaves the topic registry, legacy alert tables and sidecar intact; retired rows get no new writes. Rolling back to incident-alerting code also restores that code's viewer and delivery behavior. The ledger is not a chat store or a backup requirement.

### Browser socket heartbeat

After roughly 30 seconds without inbound traffic, aiohttp pings the browser.
With no response for another ~15 seconds it closes the transport, which
releases the stock bridge. Browsers pong without application messages.
Idle radio wakeups can cost battery; suspended phones, stalled networks or
slow readers can miss the deadline and incur extra authenticated reconnects.
The heartbeat neither retries submissions nor proves stale sockets caused drops.

Compare 48–72 hour windows excluding the restart. Use hourly browser
aggregates, where available, for unexpected established socket drops per
100 successful connections. Without a matching denominator (including
before instrumentation), report counts only. Never add related RPC drops.
Compare identity network failures, timeouts and HTTP failures per identity
attempt separately. Keep server observations separate to avoid double
counting. Note retention gaps and changes in traffic.

Investigate increased reconnect volume or identity failures even if the
disconnect rate falls. Share only aggregates.

### Typed turn timing

`turn_timings` in the same private sidecar is separate from incidents (seven days, 512 rows per verified account/profile, 4,096 total). No browser timing is uploaded. `ack_ms` measures Wings handling a typed `prompt.submit` through arrival of the stock admission receipt, including proxy preparation. Only attempts forwarded to stock are sampled. The other monotonic milliseconds are relative to that receipt: first nonempty `message.delta.payload.text`, first observed `tool.start` or `tool.complete`, and `message.complete`. Negative means observed before ack; NULL means unobserved. Reasoning, segment boundaries and final-only replies do not count as text deltas. None of these measures browser paint.

Stock normally acknowledges even idle turns as `queued`; queue wait is included, not evidence of a hold. Nonfresh receipts (including already started or terminal retries), refusals and unconfirmed attempts are not fresh latency samples. Socket closure or eviction leaves partial phases; reconnect never reconstructs them. Counts are observations, not unique logical sends. Unverified ownership, storage failure, shutdown and overload can drop samples (32 active and 32 early admissions per socket, 256 pending writes). No transcript lookup, per-turn identifiers, additional RPCs or polling.

Read the latest 100 observations per owner separately, without printing owner keys. Set `SINCE` to the start of the comparison window (Unix seconds). Counts include all outcomes; phase distributions use only completed turns with that measurement, nearest-rank p95.

```sh
SINCE=0 python3 - /path/to/topics.sqlite.diagnostics <<'PY'
import collections, math, os, pathlib, sqlite3, statistics, sys
db = sqlite3.connect(pathlib.Path(sys.argv[1]).resolve().as_uri() + '?mode=ro', uri=True)
groups = collections.defaultdict(list)
for owner, *row in db.execute('''SELECT owner,outcome,ack_ms,text_ms,tool_ms,complete_ms
    FROM turn_timings WHERE stamp >= ? ORDER BY stamp DESC,id DESC''', (float(os.environ['SINCE']),)):
    if len(groups[owner]) < 100:
        groups[owner].append(row)
for rows in groups.values():
    print('partition', len(rows), dict(collections.Counter(r[0] for r in rows)))
    ok = [r for r in rows if r[0] == 'completed']
    for i, phase in enumerate(('ack', 'text', 'tool', 'complete'), 1):
        xs = sorted(r[i] for r in ok if r[i] is not None)
        print(phase, 'n', len(xs), 'missing', len(ok)-len(xs), 'pre-ack', sum(x < 0 for x in xs))
        if xs:
            print('median/p95 ms', round(statistics.median(xs), 2), round(xs[math.ceil(.95*len(xs))-1], 2))
PY
```

After 50–100 future turns compare equal time windows with separate Hermes aggregate counts for holds, compression, tool use and API attempts. Compare like workloads; report incomplete and missing-text counts alongside median/p95. There is no per-turn join or hold attribution. The prior week had 129 held out of 327 log matches; the unheld single-API subset (95) measured 3.66 s median / 7.2 s p95 **to final**, not first text or necessarily the same start boundary. Establish a new first-text baseline before drawing conclusions.

## Provider coverage and limits

Wings queries stock `model.options` with `explicit_only: true`. It shows families from authenticated native provider rows and picks the first matching model Hermes doesn't mark unavailable. A listed model can still fail because of account access, quota, or network errors. Wings sends `prompt.submit.model_override` for the turn without changing the profile default.

Codex and Claude thinking levels need the matching stock Python environment. Google AI Studio (Gemini), DeepSeek, and xAI API (Grok) use the thinking policy already in Hermes. The stock catalog doesn't report reliable individual thinking levels for those routes. The Wings picker doesn't expose xAI OAuth or Vertex AI. Direct OpenAI API and Codex are separate providers. Aggregators and custom endpoints have no standard family mapping. Set those as the profile default in Hermes.

## Topic and attachment limits

Start fresh preserves the topic's bookmark, instructions, and model settings. Previous turns stay visible while Hermes retains them, and they don't go to the new session. The Hermes profile, memory, skills, tools, and filesystem are still shared. Wings includes topic instructions as plain text in each subsequent Send to Hermes; clear the field to stop sending them. Hermes still stores the wrapped prompt. Wings records a digest and text boundaries per wrapped submission so Chat and Search can omit the generated wrapper without storing a second transcript or stripping stock attachment context. Old rows without matching proof are unchanged. Rollback does not rewrite Hermes history and may show the wrapper again. An operator who deletes a transcript or media file in Hermes also removes it from Wings.

To set a topic emoji, focus its emoji field in Topic settings. On macOS, press Ctrl+Cmd+Space or Fn+E to open the [Character Viewer](https://support.apple.com/en-us/102650). On Windows, press Win+. to open the [emoji panel](https://support.microsoft.com/en-us/windows/hardware/input-devices/windows-keyboard-tips-and-tricks). On Linux, the shortcut depends on your desktop and input method; [KDE's picker](https://linux.kde.org/docs/char-input/) copies the emoji for you to paste. To replace an emoji, select it first.

A message can carry up to three attachments. **Attach files → Photos** opens the native image picker; **Files** opens the unrestricted picker. PNG, JPEG, GIF, and WebP use the vision path (5 MiB per file). Wings leaves images within the limit unchanged and tries to fit larger supported stills locally from either picker or paste. The preview shows the bytes staged for **Send**; staging never uploads. Oversized animations and unsupported Photos formats show an error instead of being flattened or silently staged as files. Other files selected via **Files** use Hermes file attachments (16 MiB per file). Hermes tools can access uploaded video, but Wings doesn't send its frames to the model.

When you ask to see an image, Wings tells Hermes on text turns to download it if remote and attach the actual file, not use a Markdown image link. Wings shows verified PNG, JPEG, GIF, and WebP attachments inline and in Files, with an explicit download of the unchanged original in the reply. A scratch path or a mention of the file doesn't attach it. Wings displays the Hermes Desktop directive `::preview{file="…"}` as text.

## What crosses the proxy

The proxy serves an allowlist of static assets. The HTML shell contains no session data. Stock login, logout, identity, and ticket routes pass through with the browser's cookies; the proxy forwards neither `Authorization` nor `X-Hermes-Session-Token`. It doesn't exchange native tokens, expose launch links, or accept a browser-selected backend or profile.

Each `/api/ws` connection uses a new stock ticket. Hermes authorizes local session, transcript, receipt, and admission operations. The browser can't choose a Telegram chat, thread, or arbitrary Hermes session. Access is scoped to the signed-in Hermes operator.

### Topic previews

On the signed-in Topics list, Wings requests a snapshot of visible rows that
lack a verified excerpt, up to 32 topics at a time. The proxy checks each
listed topic's exact current binding and reads one six-row newest-first stock
transcript page at a time, without inline media. It never resumes, subscribes,
or marks read. The browser paints matching results together; a cold snapshot
still waits for stock.

Wings takes one line of prose from the latest eligible saved message, omitting
complete links, images, and code. It refuses lines containing private paths,
including after Markdown emphasis is removed. When a verified upload has no
safe caption, the label names only the attachment type, not its filename or
contents. Other unsafe messages show **Preview unavailable**, never an earlier
message. Missing or unverified history stays blank.

**App settings → Appearance → Show topic previews** controls display in this
browser. Turning it off removes excerpt text and its accessibility descriptions,
stops new preview reads, and discards any in-flight result. Showing previews
again paints unchanged cached rows immediately. Wings keeps excerpts only in
the connected page's memory, not in history storage or diagnostics. Offline,
disconnect, or a failed listing clears this cache. Offline reading consent and
notifications are separate.

An outstanding stock read occupies only its Inbox slot until it returns or
the authenticated socket closes. It cannot block foreground RPCs. Turning
off previews drops the snapshot and stops further stock reads in that batch.

The existing listing and exact activity metadata invalidate an excerpt when its
binding, reply state or activity changes. The Matrix index supplies activity
that Wings did not observe on a mounted connection, including scheduled results.
Wings does not receive exact unmounted row changes from stock. Without the
index, an out-of-band append is not announced to an open Inbox; reload or
reconnect reads the latest saved rows. An old or unavailable proxy leaves
excerpts blank.

### Recent topic history

Wings automatically stores up to 60 recent saved text messages and their
settled tool summaries per registered topic in this browser's IndexedDB.
Closing the app does not clear them. On a connected launch, Wings checks
sign-in, origin, account, Hermes profile, the authorized topic list, and
the topic's exact binding before showing saved history. While history is
being verified, the preview cannot load media, run message actions, or
mark an unread reply as read.

IndexedDB retains up to 128 KiB of serialized UTF-8 data per topic and 8 MiB
total, capped at 256 topic records. It trims the oldest text in a topic first
and evicts the least recently validated and saved topics when over budget.
Only foreground reads and the existing bounded background queue fill it. It
does not sweep all topics at startup. Quota, private browsing restrictions, and
blocked storage can leave a topic cold; they do not block normal chat.

Sign-out and detected auth loss immediately fence the origin's saved history.
A dedicated service worker removes only the revoked generation, even if it is
waiting on IndexedDB when the page navigates. Navigation waits at most 500 ms
for cleanup. Persistence requires an active cleanup worker; if the browser
denies storage access or terminates pending work, physical deletion is best
effort and the next authorized scope discards the fenced records. Account or
profile changes discard the former scope; revoked topics, deletion, and
history binding changes discard their entries. Wings removes the former
localStorage transcript without reading it on upgrade. IndexedDB stores no
media, tool payloads or raw call IDs, hidden instructions, or unsaved outgoing
messages. Saved tool activity contains only grouped readable labels, call
counts, and whether a result was recorded.
Summaries are an optional field beside the original v1 preview rows. An older
app can still read the saved text and use offline reading after a rollback.
If it rewrites a preview without summaries, a newer app restores them on the
next successful online verification. Summaries share the existing byte limit;
if a summary alone would crowd out all text, keep the text.

The separate hot memory cache still holds up to eight topics, 300 projected rows
and 256 KiB per topic, with a 2 MiB total budget. If a complete text-only segment
fits in the saved disk window, stock Hermes's forward transcript cursor
validates it and returns only appended rows. A cursor reset rereads the segment.
Oversize segments or those that need tool/media projection still reread their
history, including older pages; a newest-first cursor cannot validate a saved
tail as a complete prefix. Mounting a stock subscription still uses resume,
whose reply may include raw archive rows for exact attachment reconciliation.
Prefetch does not mark topics read or authorize sending. An explicit Send can
wait in the open page during a transient connection or history check; it cannot
submit until Wings verifies the same signed-in account and idle topic binding.
The history cache never stores provisional replies or pending sends.

### Offline reading

Enable **App settings → Offline reading → Read recent conversations offline**
while signed in and connected. It is off by default and independent of draft
recovery. Anyone with access to this browser can read the saved text. A remote
sign-out or permission change can’t revoke access while it is disconnected.

Only a network failure on a navigation to `/` or `/index.html` without a query
string can open the offline page. HTTP errors and sign-in pages are not
replaced. The page reuses the existing text and tool summaries, with names and
exact bindings for cached topics authorized by the last successful verification.
Open **Saved conversations**, a chat bookmark, or the last saved topic on a
bare launch. If that topic or its binding is no longer saved, Wings shows
the available topics instead. The reader cannot send, fetch more history,
load media, or mark messages as read.

Trust applies only to this browser and the verified account, Hermes profile,
cache generation, and lease. Opt-out immediately hides the offline reader
across tabs and removes saved names, while leaving the regular authenticated
preview cache intact. Sign-out, detected auth loss, and a changed account or
profile revoke trust. If storage is blocked, Wings doesn’t show offline
messages. Connected launches always verify the current account and topic.

### App resume

A bare `/` or `/index.html` launch can restore the last verified chat without
adding a request to normal startup. `channels.webapp.resume.v1` stores only
scoped topic and binding IDs and an optional numeric row and offset. It
contains no message or draft text. An explicit return to Topics stores no
topic ID.
Sign-out clears the entry. Wings discards entries whose account, profile,
topic, or binding no longer matches. Another tab's navigation is not replaced
by an older tab closing.

Online startup still checks sign-in, the topic list, and the history binding
before displaying the saved text. A cold browser or an older saved row may
need verified history before the first transcript can be shown. A bookmark
still opens at the latest message; notification and search jumps keep their
own destinations. Blocking browser storage does not block opening a chat.

### Unsent drafts

The signed-in tab keeps up to 12 active topic drafts in `sessionStorage`, with
limits of 16,384 UTF-16 code units per draft and 131,072 total including metadata.
Reload restores only operator text, scoped to the verified account, Hermes
profile, topic, and original context. Quote and attachment presence is recorded
for review, not their contents or filenames. Draft records are removed on
clear, submission, topic deletion, sign-out, expired sign-in, or a detected
account or profile change. Drafts still work in memory if tab storage is
unavailable or the draft exceeds the limits.

**App settings → Draft recovery → Keep drafts on this device** opts this
browser into unencrypted `localStorage` for unsent text. Use a trusted browser:
anyone with access to its site data can read it. The same size and topic-count
limits apply to the device copy, with room for up to four unassigned offline
notes within the total. Newer topic drafts take precedence. Pending deliveries
remain tab-only. Web Locks serialize writes with opt-out and sign-out.
On reload, an interrupted edit or clear is applied only if the same recovery
setting and draft revision are still current. A new draft can repeat the
text of a pending Send. A failed earlier Send stays separately recoverable.
If another tab enables recovery and saves a draft for a topic you edited
independently, your tab keeps its own text. Clear the local edit and reload
to see the device copy. If a save fails, copy the text before leaving.
Turning recovery off removes shared copies, not open tab drafts. During
sign-out, peer tabs stop reconnecting and go directly to sign-in after
erasure. Detected sign-in loss and identity or profile changes also revoke
recovery.

Opt in online first. On the failed-navigation page, the note field starts
blank even when offline reading is enabled. Previously saved notes and drafts
remain hidden until Wings reconnects and verifies the signed-in scope. Choose
**Review offline note here** in a topic with an empty composer, review the
text and submit explicitly. A connection is required for delivery.

### Delivery recovery

The same tab retains up to 12 deliberate Sends and Queue submissions for up to
24 hours, in the same 128 KiB budget as drafts. The outbox keeps submission
and admission IDs, the exact topic binding, the Wings instance connected when
the browser queued the frame, if known, and bounded operator text. It stores
neither credentials nor attachment bytes, filenames, or quote text.
If the caption or attachment cannot be recovered after reload, Wings says so.
In-memory recovery still works if storage is unavailable. Leaving a topic
cancels a deferred Send that is still waiting for authorization, not one
already uploading or submitted.

Reconnect and **Check delivery** only read the authorized binding, transcript,
applicable receipt, and Wings' existing pre-forward journal. After a graceful
Wings shutdown, the same registry can prove a submission never reached stock
if the sending Wings instance is recorded as retired, the binding still
matches, and there is no exact pre-forward journal entry. These proofs expire
after 24 hours and do not require another request when sending. A browser that
could not dispatch, or a check that proves the message did not reach stock,
restores the draft without replacing a newer composition.

A missing acknowledgement is not proof a message wasn't sent. Journal presence
is not proof stock received it. Attempts from an older tab, a still-active or
abruptly killed instance, or a registry without that retirement record remain
unconfirmed unless stock supplies exact evidence. Wings never replays an
uncertain Send or makes it an editable draft. After checking, **Copy unconfirmed
text** copies only the available text; **Dismiss unconfirmed message** removes
only the local copy. Neither cancels or resends.
A matching committed row from authenticated completion or background
prefetch frees the outbox slot without marking the topic read.
Deletion, Start fresh, and account or profile invalidation purge the affected
records; browsers that deny storage access can only clear the in-memory copy.

Wings checks the idle state and topic binding under the registry lock
before each guarded Send. This serializes Wings clients. Stock Hermes can
still queue a prompt if a non-Wings writer races the check and stock admission.

Explicit Queue uses the same authenticated current binding without the idle
guard. Stock owns the FIFO; Wings only tracks local delivery evidence. A
confirmed queued message runs even when the tab closes. Reconnect never
drains or replays queued messages. Voice retains the idle guard.

### Session rotation and media

Stock reset can retain a logical ID but lose its prior display projection and pin. Compression continues the same conversation. Wings uses an idempotent stock request, verifies the new GUI session is empty, then appends its binding in a SQLite transaction. The immutable current binding ID identifies a generation. Admission, interrupt, and rotation check the binding under the same lock.

The proxy uses `/media/{images,videos}/<name>` to construct managed downloads or streams within the stock generated-media tree. It doesn't open local media paths, and it passes video byte ranges through. A generated image needs a matching successful tool result and a reply `MEDIA:` marker. A successful `video_generate.video` result from the exact turn can supply a video without that marker. These owner-scoped URLs use mutable names, so the original file must remain available.

For general reply attachments, the completed reply must identify a file directly inside `$HERMES_HOME/cache/generated/files` on a standalone `MEDIA:` line. Stock `prompt.submit` has no system-guidance field. On text turns without input images, Wings sends the delivery rules as a labeled client note in `api_text`, asking the model to apply them only to image or preview requests and not acknowledge them. The note is absent from the user transcript, but still travels in a user-role model message; the label is not a guarantee of silence. The proxy requires a completed receipt identifying the exact committed user and final reply rows, even when Hermes cannot verify the whole turn history, and issues a signed URL. Hermes authenticates and validates the file when Wings retrieves it. The response retains attachment disposition and the original basename, including for images that Wings displays inline. The proxy doesn't expose raw `/api/fs/*` or `/api/files/*` routes.

Stock Hermes stores the note separately from the displayed user message. For idle sessions, Wings skips the note when it sees a prior copy in active history. A changed `compression_count`, session mutation, or reconnect invalidates that check. Wings includes the note when a turn may be queued, or when the check is unavailable, and keeps that choice on same-ID retries. The stock API does not let Wings inspect effective model history or change a turn already admitted: Hermes can still compact within a turn, and opt-in message timestamps can strip the stored note during replay.

For image uploads, the proxy checks size, MIME, and magic bytes on same-origin POSTs to `/media/uploads/<submission>/<caption-present>` before forwarding to stock `POST /api/chat/image-upload`. Callers don't supply filenames, paths, or profile selectors. The proxy streams other files from `/media/file-uploads/<submission>` to stock `/api/chat/file-upload`, signs the staging descriptor for the submission, and redeems it with stock `file.attach` after checking the topic's current binding. Hermes authenticates uploads and stores the staged bytes.

Wings recognizes only its own signed image names on stock user rows. The names bind the stock submission ID and content digest. `/media/inputs/…` maps those names into `cache/documents/native-inputs` and reads them through authenticated stock `/api/media`. The proxy verifies the MIME and exact hash before returning bytes. It exposes no generic stock upload or media route. Legacy files outside the stock media roots and arbitrary assistant path mentions don't become attachments.
