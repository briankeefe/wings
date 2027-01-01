# Wings

Wings is a browser app for [Hermes](https://github.com/NousResearch/hermes-agent).

- 🗂️ **One bookmark for a project that never ends.** Bookmark a Topic for your NAS build. When the chat gets long, start a fresh session at the same link. Earlier messages are still there as long as Hermes keeps them.
- 🛠️ **Pick a model and tell Hermes how you work.** Each Topic can have its own model and instructions, like "Use Docker Compose for this server." Wings sends those instructions with each new message in that Topic.
- 🏠 **Self-host it without patching Hermes.** Run Wings alongside stock Hermes on your home server. To reach it while you're away, [set up private access with Tailscale](#private-access-over-tailscale).

Stock Hermes handles sign-in, runs the model, and stores transcripts and media. Wings serves the browser UI through a Python proxy and stores topic metadata and session bindings in SQLite. It uses one Hermes profile with no separate account or model key.

## Run locally

Already running Hermes on Linux? [Use your existing profile](#use-an-existing-hermes-install).

Already running native Hermes on a Mac? See [Host Wings on macOS with an existing Hermes install](docs/macos.md) for the setup and verification status.

For a fresh Linux install:

You need Linux, Git, [uv](https://docs.astral.sh/uv/getting-started/installation/), a current browser, and a model Hermes can access. The setup uses Hermes `v0.23.4`. Ports 8500 and 8501 must be free. The `sms` extra supplies `aiohttp` for the Wings proxy.

### 1. Install fresh copies with Git and uv

Run steps 1 through 3 in the same shell. Leave any existing Hermes gateway alone.

```sh
export WINGS_ROOT="$HOME/wings-workspace"
mkdir -m 700 "$WINGS_ROOT" &&
git clone --depth 1 https://github.com/briankeefe/wings.git "$WINGS_ROOT/wings" &&
git clone --branch v0.23.4 --depth 1 https://github.com/NousResearch/hermes-agent.git "$WINGS_ROOT/hermes-agent" &&
uv sync --project "$WINGS_ROOT/hermes-agent" --locked --extra web --extra sms
```

### 2. Create the profile and login

Choose a password for the `owner` login. The profile config contains its hash and a signing secret.

```sh
umask 077
export HERMES_HOME="$WINGS_ROOT/profile"
export HERMES_DASHBOARD_FILES_ROOT="$HERMES_HOME/cache/generated"
export WINGS_ORIGIN="http://wings.localhost:8500"
install -d -m 700 "$HERMES_HOME" "$HERMES_DASHBOARD_FILES_ROOT" "$WINGS_ROOT/state"
cd "$WINGS_ROOT/hermes-agent"
.venv/bin/python -B - <<'PY'
from getpass import getpass
import json
import os
from pathlib import Path
import secrets

from plugins.dashboard_auth.basic import hash_password

password = getpass("Choose a Wings owner password: ")
if not password.strip() or password != getpass("Repeat the password: "):
    raise SystemExit("Enter a non-empty password twice.")

config = {
    "gateway": {"multiplex_profiles": False},
    "webapp": {
        "enabled": True,
        "host": "127.0.0.1",
        "port": 8501,
        "public_url": os.environ["WINGS_ORIGIN"],
    },
    "dashboard": {
        "basic_auth": {
            "username": "owner",
            "password_hash": hash_password(password),
            "secret": secrets.token_hex(32),
        },
    },
}
with (Path(os.environ["HERMES_HOME"]) / "config.yaml").open("x") as f:
    json.dump(config, f, indent=2)  # JSON is valid YAML.
PY
```

Use `wings.localhost`; this Hermes release skips the sign-in form when both the bind address and public URL use bare `localhost` or `127.0.0.1`. Wings needs the form and doesn't support token-only mode or private launch links. Restrict writes to the generated-files directory to the operator and trusted processes.

### 3. Choose a model and start Hermes

Select a model for this profile. See the [Hermes provider guide](https://hermes-agent.nousresearch.com/docs/integrations/providers) for API keys and OAuth. The `owner` password only signs you into Wings.

```sh
.venv/bin/python -B -m hermes_cli.main model
.venv/bin/python -B -m hermes_cli.main gateway run --no-supervise
```

### 4. Start Wings and send a message

In a second terminal:

```sh
WINGS_ROOT="$HOME/wings-workspace"
cd "$WINGS_ROOT/wings"
"$WINGS_ROOT/hermes-agent/.venv/bin/python" -IB src/proxy.py \
  --port 8500 --upstream-port 8501 \
  --profile-home "$WINGS_ROOT/profile" \
  --topic-state "$WINGS_ROOT/state/links.sqlite" \
  --public-origin http://wings.localhost:8500
```

Open [http://wings.localhost:8500/](http://wings.localhost:8500/) and sign in as `owner` on Hermes's `/login` page. Choose **New topic** and send a message. Reload to check that the same URL opens the conversation. Use Ctrl+C to stop the foreground processes and keep the same profile and registry paths when restarting.

When a scheduled result arrives, its timestamp updates the topic order even if Wings is closed. Pinned topics stay above unpinned topics.

Enter (including numpad Enter) uses the composer button: **Send** when idle, **Steer** for text during a reply. To queue a separate message while Hermes is busy, press **Ctrl+Enter** (**⌘+Enter** on Mac), or hold or right-click **Steer**, then choose **Queue message**. With **Steer** focused, Shift+F10 or the Menu key opens the same action. A quoted or attached draft shows **Queue** directly. Shift+Enter and onscreen Return add a line. Hermes runs queued messages in order, even if you leave the topic or reload.

Right-click or touch and hold a saved text prompt, then choose **Edit and resend**. It fills an empty composer for review. **Send** starts a new turn and leaves the original in history. The same gestures on an eligible reply open **Copy** and **Reply**. With a keyboard, Tab to the message and press Enter, Space, Shift+F10, or the Menu key.

Wings keeps [recent messages](docs/operations.md#recent-topic-history) for quick reopening. Online, it checks your sign-in and the topic before showing saved text. Background checks cover a few active or changed topics and don’t mark replies as read.

Opening a topic from **Topics** clears the unread items listed when you chose it, even if you go straight back. Two or more unread messages normally open at the first unread; otherwise Chat opens at the latest message. New arrivals are only cleared when shown in foreground Chat. **Jump to latest** shows the remaining unread count, and **Return to place** can take you back to where you were reading.

**Search topics** finds topic names and up to ten matching messages from recently loaded conversations. For older messages, open the topic and use **Search**.

If the connection drops, Wings keeps the open chat on screen and reconnects automatically. **Retry** checks the connection without resending messages. A messaging-only Wi-Fi plan that supports Telegram may not provide access to your Wings server or private network.

For a slow Send, open **App settings → Diagnostics → View send timings**. Wings keeps the last 100 composer Sends in this browser for the signed-in Hermes account and profile, including incomplete attempts. It shows timing breakdowns, medians, p95 and the longest observed waits. The submit round trip includes the network, Wings proxy and Hermes admission; it does not isolate any one of them. No message content is stored or uploaded. Clear the timings there or sign out to remove them.

To show only topic titles in the list, turn off **App settings → Appearance → Show topic previews**. This browser setting keeps topic status and activity times visible and does not change notifications or offline reading.

To read recent saved conversations offline, turn on **App settings → Offline reading → Read recent conversations offline** while online. Use a trusted device: anyone with access to that browser can read the saved text, and access can’t be revoked remotely while the device is disconnected. [Offline reading and cleanup](docs/operations.md#offline-reading)

To write without a connection, separately turn on **App settings → Draft recovery → Keep drafts on this device** while online. Wings opens a blank note field offline, never an old draft. Once connected, choose **Review offline note here** in a topic with an empty composer, review the text, then send it yourself. [Draft storage and cleanup](docs/operations.md#unsent-drafts)

**Background work running** appears above the draft in idle Chat when stock Hermes reports live delegated workers or running terminal jobs for the topic, including earlier **Start fresh** sessions. Sending stays available. Wings rechecks while visible and on reconnect. It does not infer activity from transcripts or track schedules, nested workers separately, or work outside Hermes's live roster.

To remove a topic, open **Topic settings** → **Delete topic** and confirm. Wings removes the topic, its settings and unread state, and its links to Hermes sessions. Its bookmark stops working, and imported topics do not come back on refresh. This cannot be undone in Wings. Hermes keeps its sessions, transcripts, and files; any running reply continues there.

Choose **Attach files → Photos** for the device’s image picker or **Attach files → Files** for any file. You can also paste a copied PNG, JPEG, GIF, or WebP into the message field. Wings keeps images up to 5 MiB unchanged and tries to fit larger supported stills locally. Oversized animations and unsupported Photos formats show an error instead of being flattened or attached silently. Review or remove the preview before choosing **Send**.

- `403`: Open the exact `--public-origin`. Wings checks `Host` and requires a matching `Origin` on POSTs and WebSocket upgrades.
- `502`: Check that Hermes is listening on `127.0.0.1:8501`.
- No sign-in form: Check `webapp.public_url` and `dashboard.basic_auth` in the Hermes profile.
- Sign-in works but messages fail: Check the provider credentials and model endpoint in Hermes.

## Voice conversations

Open a topic over HTTPS (or localhost), choose **Start voice** and allow microphone access. **Wings Voice** starts transcribing after about 1.5 seconds of quiet, then sends the transcript to the topic automatically. If you resume speaking while transcription is pending, Wings Voice can resend the earlier audio together with your continuation to the speech-to-text provider and send one combined message to the topic. It uses the gateway’s [speech-to-text and text-to-speech providers](https://github.com/NousResearch/hermes-agent/blob/v0.23.4/website/docs/user-guide/features/voice-mode.md), not the browser’s dictation service. Depending on your provider settings, recordings or reply text may leave the gateway and incur charges. The transcript stays in the topic like typed messages.

For a shortcut, hold a topic row until Wings Voice says **Release to start**. You can keep holding; release on the same row to start, or move away to cancel. The microphone stays off unless Wings verifies the topic is idle within two seconds of release. Holding the current topic expands a minimized call without restarting it. Holding another topic ends the current call.

In the full-screen view, **CC** toggles captions. **Interrupt** stops playback immediately; speaking over a Wings Voice reply stops playback after it detects sustained speech. Neither cancels the work in Hermes. **Mute** pauses microphone input, not the reply.

Use the down arrow or Escape to return to Chat during the call. Select the voice status in the composer to expand it again. **End** returns to your draft. Voice never sends your typed text, quote or attachments. Switching topics, hiding the tab or going offline ends the session.

**GPT-Live** is optional. It sends microphone audio directly to OpenAI over WebRTC and hands requests for work to Hermes in the same topic. It requires a [subscription-capable gateway](https://github.com/NousResearch/hermes-agent/blob/v1.0.8/apps/docs/content/en/user-guide/features/voice-mode.md#subscription-or-api-key), a ChatGPT sign-in (`hermes auth add openai-codex`) and `voice.gpt_live.auth` set to `subscription` in that profile. Keep that setting fixed while calls start: Hermes reads it separately for the status check and session creation. For strict billing isolation, use a profile without API-key or Nous-credit alternatives.

Wings hides GPT-Live on Hermes `v0.23.4`, in `auto` mode, or without a confirmed subscription. It does not retry a refused call on another provider. Your normal Hermes model usage still applies.

## Use an existing Hermes install

These commands use the [stock Hermes Linux source installer](https://hermes-agent.nousresearch.com/docs/getting-started/installation#linux--macos--wsl2) layout. Tested with Hermes `v0.23.4`; keep your installed version. You need a working model and a gateway for one profile.

Run Wings on the gateway host. Use the profile's absolute path and the `Install directory` reported by `hermes --version`. Keep the Webapp's current port (`9120` by default) and pick a free port for Wings.

```sh
export HERMES_HOME="$HOME/.hermes"
HERMES_INSTALL="$HOME/.hermes/hermes-agent"  # set to the Install directory
WEBAPP_PORT=9120
WINGS_PORT=8500
WINGS_ORIGIN="http://wings.localhost:$WINGS_PORT"
hermes --version
"$HERMES_INSTALL/scripts/run-in-hermes-env" python -PsB -c \
  'import aiohttp; from agent import anthropic_adapter, reasoning_effort'
test -f "$HERMES_HOME/config.yaml"
```

Stop if the config check or imports fail. The Hermes helper selects the matching Python and may sync managed dependencies; see the [runtime notes](docs/operations.md#existing-hermes-runtime-and-profile).

If you already have a password-gated Webapp on `127.0.0.1` with `webapp.public_url` set to `$WINGS_ORIGIN`, keep the sign-in and skip to the Wings commands. Otherwise, back up the profile and run only the commands for keys that need to change. These settings are for the gateway's Webapp, not `hermes dashboard`.

```sh
hermes config set webapp.enabled true
hermes config set webapp.host 127.0.0.1
hermes config set webapp.port "$WEBAPP_PORT"
hermes config set webapp.public_url "$WINGS_ORIGIN"
```

If the profile has no password credentials, run `hermes dashboard password --username owner` and choose a password. Skip that command if credentials are already configured. Restart a running gateway through its usual service manager or launcher. For a stopped gateway, run `hermes gateway run --no-supervise` in a second shell with the same `HERMES_HOME`. Run only one gateway for the profile.

Clone Wings only if you don't have a checkout. Set `WINGS_STATE` to a private directory for this profile, or reuse the directory containing its existing `links.sqlite`.

```sh
WINGS_CHECKOUT="$HOME/wings"
WINGS_STATE="$HOME/.local/state/wings"
git clone https://github.com/briankeefe/wings.git "$WINGS_CHECKOUT"  # skip for an existing checkout
umask 077
mkdir -p -m 700 "$WINGS_STATE"
"$HERMES_INSTALL/scripts/run-in-hermes-env" python -PsB "$WINGS_CHECKOUT/src/proxy.py" \
  --port "$WINGS_PORT" --upstream-port "$WEBAPP_PORT" \
  --profile-home "$HERMES_HOME" --topic-state "$WINGS_STATE/links.sqlite" \
  --public-origin "$WINGS_ORIGIN"
```

Open `$WINGS_ORIGIN` and sign in on Hermes's `/login` page. Create a topic, open the model picker in Topic settings, send a message, then reload its URL. Open `wings.localhost` on the host itself: bare `localhost` or `127.0.0.1` can skip Hermes sign-in and do not match Wings's configured origin. For another device, use [Tailscale HTTPS](#private-access-over-tailscale).

## Private access over Tailscale

Join the host and client devices to your tailnet. Enable MagicDNS and [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates). Check `tailscale serve status` first. If HTTPS port 443 is free, run [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) on the host, pointing it at Wings's loopback port (`8500` here):

```sh
tailscale serve --https=443 http://127.0.0.1:8500
```

Set both `webapp.public_url` in the active Hermes profile and Wings's `--public-origin` to the HTTPS origin Serve prints (for example, `https://host.example-tailnet.ts.net`). Omit the path, trailing slash, and default `:443`; include a nondefault port. If the Webapp already has a different public URL, changing it can break that route or its sign-in. Keep both listeners on loopback and leave Hermes sign-in enabled. Restart Hermes after changing its config, then restart Wings. The Wings local URL no longer matches. From an allowed device, open the HTTPS URL, sign in, and send a message to check the WebSocket.

Restrict access through your tailnet policy. Don't use Funnel or forward either port from your router. The device name can appear in public Certificate Transparency logs. Unlike `http://wings.localhost` on the host, HTTP over the tailnet isn't a secure browser context. Use tailnet HTTPS for browser install and [Web Push](docs/operations.md#web-push). See the [Serve CLI reference](https://tailscale.com/docs/reference/tailscale-cli/serve) for persistent `--bg` mode.

## Screenshots

![Wings on desktop with full-color topic emoji beside the Weekend garden conversation](docs/screenshots/wings-desktop.png)

<img src="docs/screenshots/wings-phone.png" width="280" alt="Wings on a phone showing the Topics list with full-color emoji">

## Further reading

- [Operations](docs/operations.md): backups, private deployment, Web Push, and proxy boundaries.
- [Contributing](docs/contributing.md): repository layout and verification.
- [Contributor and agent guidance](src/AGENTS.md): checkout, UI, and handoff rules.
- [UI decisions](docs/UI-DECISIONS.md): the timeline and composer contract.

Wings vendors `markdown-it@15.0.3` under the [MIT license](src/markdown-it-LICENSE.txt).

