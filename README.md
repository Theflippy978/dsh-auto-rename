<div align="center">

<img src="icon.svg" width="112" height="112" alt="dsh-auto-rename icon" />

# dsh-auto-rename

**Streaming AI title suggestions and manual-rename unlock for DeepSeek Harness.**
Automatic naming is handled by DSH's built-in title providers; this plugin adds the
interactive pieces they do not have.

[![version](https://img.shields.io/badge/version-0.4.0-4176e6)](package.json)
[![license](https://img.shields.io/badge/license-MIT-4176e6)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-0.4.0--rc.1-6b7280)](#known-limits)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-6b7280)](package.json)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/theflippy978/dsh-auto-rename)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

English · [中文](README.zh.md)

</div>

---

## Features

**Streaming AI suggestions.** The **AI Name** button sits at the top of the conversation
page. Its dialog matches DSH's native rename window in appearance, with three additions:

| | |
|---|---|
| Streaming candidates | Suggestions arrive one at a time (NDJSON), each revealed by a 500 ms left-to-right sweep |
| One-click apply | Selecting a candidate fills the input; **Regenerate** fetches a fresh set |
| Native behavior | Enter confirms, Esc closes, and Enter during IME composition never submits by mistake |

Candidates are generated from the three most recent human messages through the shared
title execution module, using the same auxiliary model slot as the built-in title
providers. Output is not truncated; long lines simply ellipsize in the dialog.

**Unpin a manual rename.** DSH pins a session once you rename it by hand. A lock icon
then appears after the **AI Name** button and left of the dialog's gear; clicking it
calls `sessionTitle.refresh()` and restores automatic naming with the active built-in
provider. **Allow manual unlock** turns the icon off when you prefer manual titles to
stay pinned.

**Built-in policy hint.** The dialog shows which built-in strategy is active, using the
official names: **Session titles** (first message only) or **Conversation-following
titles** (refreshes as the conversation grows). It reads the currently active provider
rather than old title events, so it updates immediately after you switch strategies.

<details>
<summary><b>Why the dialog is self-rendered instead of extending the native one</b></summary>

The native rename window is an internal host component with no extension point: it
declares no injectable slot for a suggestion row and cannot be opened programmatically.
This plugin renders a separate dialog and copies the native window's CSS rules so the
two are visually consistent.

</details>

## Install

```sh
dsh plugin add dsh-auto-rename@0.4.0
```

On 0.x releases, pass the exact version: a caret range resolves back to 0.1.0, which
calls a host API that no longer exists.

The package declares `dsh.bundle.patch`, which inserts `dsh-auto-rename` into the
profile's bundle stack. It does **not** disable any built-in title row: automatic naming
belongs to DSH's built-in providers.

- **Session titles** (first message only) is enabled by default.
- To refresh titles as the conversation grows, enable the official **Conversation-following
  titles** bundle on the Plugins page. If you previously disabled it in your profile
  patch, remove that override.
- Choose the title model and reasoning effort under **Plugins → Session titles**.

Restart DSH after installing. Client changes hot-reload; host changes may need a restart.

## Settings

Open the **AI Name** dialog and click the gear in its title row, left of the close button,
or expand the collapsible card on the plugin's detail page. Edits are staged in a draft
and written only when **Save** is pressed; an empty field means "use the default".

| Field | Default | Notes |
|---|---|---|
| Allow manual unlock | on | When off, the lock icon from a manual rename is greyed out and cannot be clicked; already-locked sessions stay locked |
| Suggestion count | 3 | Candidates fetched per dialog open (1–5) |
| Input limit (bytes) | 4096 | Byte limit for each source message before it reaches the model (256–1048576); longer messages are clipped |
| Timeout (ms) | 60000 | Longest wait for one suggestion generation (1000–600000) |

The title model and reasoning effort are shared with the built-in title providers and
configured under **Plugins → Session titles**, not here.

## How it works

Suggestions take the three most recent human messages (never assistant replies), clip
each to `maxInputBytes`, and call the shared execution module through a bound auxiliary
model slot. The request is attributed to `dsh-auto-rename` and written to a silent
session view, so regenerating suggestions does not bloat the session log.

The two halves communicate over four loopback-only HTTP routes, rejecting
`sec-fetch-site: cross-site`:

| Route | Purpose |
|---|---|
| `POST /dsh-auto-rename/suggest` | Stream N candidate titles as NDJSON |
| `POST /dsh-auto-rename/config` | Echo the effective settings and the currently active built-in title provider |
| `POST /dsh-auto-rename/settings` | Write settings through the host `settings` service, whitelist-filtered |
| `POST /dsh-auto-rename/refresh-title` | Unpin a manually renamed session through `sessionTitle.refresh` |

The write route answers **503** when the host `settings` service is absent, rather than
reporting success it did not achieve.

## Project layout

```
lib/config.js    Pure logic: config merge, source-message picking, title parsing.
                 Zero imports, testable on its own.
lib/index.js     Host half — HTTP bridge and active provider detection.
lib/client.js    Client half — header button, rename dialog, settings panel, lock icons.
cordis.patch.yml Bundle patch: inserts this plugin's row.
locale/          Display metadata for the plugin manager (title, description).
test/            Self-checks: logic, host apply, client render, locale audit, patch.
```

## Development

```powershell
npm run check
```

Eight offline gates: syntax/parse checks, pure-logic self-test, host `apply()` smoke,
client `apply()` smoke (including real rendering of the header entry, dialog, settings
card/panel and lock icons), locale audit, and patch check.

The smokes need `@deepseek-ai/schemastery`. Locally, junction it from an installed profile:

```powershell
New-Item -ItemType Junction -Path node_modules\@deepseek-ai\schemastery `
  -Target "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@deepseek-ai\schemastery"
```

`test/stubs/` holds a `dsh-session-title-llm` stand-in matching the 0.4.0 contract, so
the call wiring can be verified outside DSH.

## Known limits

- **Slot renames fail silently.** The header button depends on
  `conversation.session.header.actions`. When a slot is not declared, `slots.inject`
  never fires and nothing throws, so a host upgrade that renames it makes the button
  vanish without a trace. The version badge records the last verified host.
- **Settings are deliberately not on the host settings page.** The panel is drawn inside
  the dialog and on the plugin's detail page, reading and writing over the HTTP bridge.
- **Suggestions are not logged.** They do not write a `session/title-llm-request` event:
  that event is the one-shot audit record for automatic naming, and suggestions can be
  regenerated without limit.
- **Automatic naming is the host's job.** This plugin registers no title provider. Its
  prompt, model route, reasoning effort and title length are governed by the built-in
  provider and the auxiliary model slot.

## License

[MIT](LICENSE)
