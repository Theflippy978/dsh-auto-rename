![The native rename dialog with streaming AI title suggestions](docs/preview.svg)

<div align="center">

<img src="icon.svg" width="112" height="112" alt="dsh-auto-rename icon" />

# dsh-auto-rename

**Automatic session naming, streaming AI title suggestions and manual-rename unlock for DeepSeek Harness.**
Takes over automatic naming with guarded model and reasoning control, and adds the interactive pieces built-in title rows do not provide.

[![version](https://img.shields.io/badge/version-0.4.1-4176e6)](package.json)
[![license](https://img.shields.io/badge/license-MIT-4176e6)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-0.4.0--rc.1-6b7280)](#known-limits)
[![node](https://img.shields.io/badge/node-%E2%89%A522.19-6b7280)](package.json)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/theflippy978/dsh-auto-rename)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

English · [中文](README.zh.md)

</div>

---

## Features

**Automatic naming with guards.** This plugin registers the session title provider and owns automatic naming. Each eligible human message (or only the first message when **Refresh title as the conversation grows** is off) runs through the shared title execution module and is written back as a provider title. The title is cleaned of emoji, constrained by display width, and guarded:

- a title length target (CJK characters) with a hard display-width clamp;
- retries on timeout, provider failure and `max-tokens`, each with a full timeout budget;
- one shortening retry when the model returns an overlong title, then a hard clamp if it is still too long;
- an output-budget floor of 4096 tokens for reasoning models; models that can turn reasoning off and non-reasoning models use the configured output limit.

**Model and reasoning selector.** The settings panel and detail-page card choose the naming model from the host's authenticated model catalog. The row has two read-only boxes (Provider / Model) and an arrow button that opens a menu with:

- **Follow main model** — use the conversation's current main model;
- **Follow auxiliary model** — use the host's global default auxiliary model (a fixed route, or the first available automatic candidate; falls back to the main model when none is available);
- any authenticated provider/model from the catalog.

The reasoning effort selector lists **Auto** plus the efforts declared by the selected model. Auto turns reasoning off when the model supports it; otherwise it picks the lowest supported level. Changing the model resets the effort to Auto and re-probes the new model's capability. An explicit effort the model does not declare falls back to Auto.

**Streaming AI suggestions.** The **AI Name** button sits at the top of the conversation page. Its dialog matches the native rename window in appearance, with three additions:

| | |
|---|---|
| Streaming candidates | Suggestions arrive one at a time (NDJSON), each revealed by a 500 ms left-to-right sweep |
| One-click apply | Selecting a candidate fills the input; **Regenerate** fetches a fresh set |
| Native behavior | Enter confirms, Esc closes, and Enter during IME composition never submits by mistake |

Candidates are generated from the three most recent human messages through the shared title execution module with the selected naming model and reasoning effort. Suggestions use the same width, shortening and emoji guards as automatic naming.

**Unpin a manual rename.** DSH pins a session once you rename it by hand. A lock icon then appears after the **AI Name** button and left of the dialog's gear; clicking it calls `sessionTitle.refresh()` and restores automatic naming with this plugin's provider. **Allow manual unlock** turns the icon off when you prefer manual titles to stay pinned.

**Settings in the dialog and on the detail page.** Open the gear in the **AI Name** dialog, or expand the collapsible card on the plugin's detail page. Both entry points read and write the same configuration through the plugin's HTTP bridge.

**Chinese overview.** The plugin detail overview uses `README.zh.md` for Chinese and `README.md` for English; the preview image is at the top of both files.

<details>
<summary><b>Why the dialog is self-rendered instead of extending the native one</b></summary>

The native rename window is an internal host component with no extension point: it declares no injectable slot for a suggestion row and cannot be opened programmatically. This plugin renders a separate dialog and copies the native window's CSS rules so the two are visually consistent.

</details>

## Install

```sh
dsh plugin add dsh-auto-rename@0.4.1
```

On 0.x releases, pass the exact version: a caret range resolves back to 0.1.0, which calls a host API that no longer exists.

Requires DSH `>=0.4.0-rc.1 <0.5.0-0` and Node.js `>=22.19`.

The package declares `dsh.bundle.patch`, which disables the built-in `session-title-llm` row and inserts `dsh-auto-rename`, so this plugin owns automatic naming. The built-in **Conversation-following titles** bundle is not required: the **Refresh title as the conversation grows** switch in this plugin's settings controls the cadence.

- **Refresh title as the conversation grows** (default on) refreshes on every new human message; turn it off to name only from the first message. A manual rename stops automatic updates until you unlock the session.
- **Naming model** and **reasoning effort** are configured in this plugin's settings panel or detail-page card, not under **Plugins → Session titles**. Choosing **Follow auxiliary model** reads the host's global default auxiliary model from **Settings → Models**.
- Restart DSH after installing. Client changes hot-reload; host changes may need a restart.

## Settings

Open the **AI Name** dialog and click the gear in its title row, left of the close button, or expand the collapsible card on the plugin's detail page. Edits are staged in a draft and written only when **Save** is pressed; an empty field means "use the default".

| Field | Default | Notes |
|---|---|---|
| Refresh title as the conversation grows | on | When on, every new human message refreshes the title; when off, only the first message names the session. A manual rename stops automatic updates until unlocked |
| Allow manual unlock | on | When off, the lock icon from a manual rename is greyed out and cannot be clicked; already-locked sessions stay locked |
| Naming model | Follow main model | Follow main model / follow auxiliary model / an authenticated catalog model; two read-only boxes and an arrow menu |
| Reasoning effort | Auto | Auto + the efforts declared by the selected model; auto turns reasoning off when supported, otherwise the lowest level |
| Suggestion count | 3 | Candidates fetched per dialog open (1–5) |
| Title length (CJK characters) | 12 | Soft target and display-width limit (1–400); one CJK character counts as 2 units and others as 1; overlong titles are clamped |
| Input limit (bytes) | 4096 | Byte limit for each source message before it reaches the model (256–1048576); longer messages are clipped |
| Naming output budget | 256 | Output limit for a single generation (64–4096); reasoning models are sent 4096, while models that can turn reasoning off and non-reasoning models use the entered value |
| Timeout (ms) | 60000 | Longest wait for one attempt (1000–600000); a retry receives a full budget again, so the worst case is twice this value |
| Naming retry count | 1 | How many times a failed, timed-out or budget-exhausted automatic naming may retry (0–1); a final failure falls back to the host temporary title |

## How it works

### Host

- The bundle patch disables the built-in `session-title-llm` row and inserts `dsh-auto-rename`; the plugin registers the `dsh-auto-rename` title provider. If another provider was already registered, the plugin takes over that provider entry (identity, live cadence getter and generation) and restores it on unload; while active, other provider registrations are ignored.
- Route selection has three sources: a configured provider/model (pinned through the plugin's own slot), **Follow auxiliary model** (the host's global default auxiliary model; a fixed route, or the first available automatic candidate, otherwise the main model), or **Follow main model** (the request's current main model). The plugin does not read the **Plugins → Session titles** auxiliary task settings.
- Model capability is probed through the host LLM service; the effort policy is applied when the call is prepared. Reasoning models get an output-budget floor of 4096.
- Automatic naming and suggestions share the same guard chain: width clamp, retry, shortening retry and emoji cleaning.

### Suggestions

Suggestions take the three most recent human messages (never assistant replies), clip each to `maxInputBytes`, and call the shared title execution module through the plugin's slot. The request is attributed to `dsh-auto-rename` and written to a silent session view, so regenerating suggestions does not bloat the session log.

### HTTP bridge

The two halves communicate over four loopback-only HTTP routes, rejecting `sec-fetch-site: cross-site`:

| Route | Purpose |
|---|---|
| `POST /dsh-auto-rename/suggest` | Stream N candidate titles as NDJSON |
| `POST /dsh-auto-rename/config` | Echo effective settings, model route, reasoning report and active title provider; accepts a draft route, model source and reasoning effort for capability probing |
| `POST /dsh-auto-rename/settings` | Write settings through the host `settings` service, whitelist-filtered; provider and model must be paired; clearing uses `unset` |
| `POST /dsh-auto-rename/refresh-title` | Unpin a manually renamed session through `sessionTitle.refresh` |

The write route answers **503** when the host `settings` service is absent, **501** when the host cannot clear a field, and **400** for invalid or half-paired fields.

### Client

The client renders the header button, rename dialog, settings panel/card and lock icon. The model catalog comes from the host's authenticated models; the reasoning report comes from `/config`; lock state comes from the session's title events.

## Project layout

```
lib/config.js    Pure logic: config merge, source-message picking, title parsing, width and reasoning helpers.
lib/index.js     Host half — title provider, HTTP bridge, model and auxiliary model resolution.
lib/guard.js     Title guard — retries, output budget, cleaning and shortening.
lib/client.js    Client half — header button, rename dialog, settings panel/card, model picker, lock icon.
cordis.patch.yml Bundle patch: disables the built-in session-title-llm row and inserts this plugin.
locale/          Display metadata for the plugin manager (title, description, detail document).
test/            Self-checks: logic, guard, host apply, client render, locale audit, patch.
```

## Development

```powershell
npm run check
```

Nine offline gates: syntax/parse checks, pure-logic self-test, guard smoke, host `apply()` smoke, client `apply()` smoke (including real rendering of the header entry, dialog, settings card/panel and lock icons), locale audit, and patch check.

The smokes need `@deepseek-ai/schemastery`. Locally, junction it from an installed profile:

```powershell
New-Item -ItemType Junction -Path node_modules\@deepseek-ai\schemastery `
  -Target "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@deepseek-ai\schemastery"
```

`test/stubs/` holds a `dsh-session-title-llm` stand-in matching the 0.4.0 contract, so the call wiring can be verified outside DSH.

## Known limits

- **Slot renames fail silently.** The header button depends on `conversation.session.header.actions`. When a slot is not declared, `slots.inject` never fires and nothing throws, so a host upgrade that renames it makes the button vanish without a trace. The version badge records the last verified host.
- **Settings are deliberately not on the host settings page.** The panel is drawn inside the dialog and on the plugin's detail page, reading and writing over the HTTP bridge.
- **Suggestions are not logged.** They do not write a `session/title-llm-request` event: that event is the one-shot audit record for automatic naming, and suggestions can be regenerated without limit.
- **Automatic naming is owned by this plugin.** It relies on DSH's 0.4.0-rc.1 title-provider contract; a host API change requires an update. The plugin takes over the active title provider and restores it on unload.
- **Following the auxiliary model depends on the host's global default auxiliary model.** If its automatic candidates are unavailable, naming falls back to the main model.
- **Unknown reasoning capability is handled conservatively.** No reasoning effort parameter is sent and the output budget is raised to 4096; the model may still reason.
- **Long titles get one shortening retry.** If the shortened title is still over the display-width budget, it is hard-clamped.

## License

[MIT](LICENSE)
