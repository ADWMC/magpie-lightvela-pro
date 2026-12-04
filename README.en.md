<p align="center">
  <img src="./icon.png" width="120" height="120" alt="magpie-lightvela-pro logo">
</p>

<h1 align="center">magpie-lightvela-pro</h1>

<p align="center">
  One plugin for both LightVela editions (China + International)<br>
  Sign-in, key reading, usage card and daily check-in, ready to use
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.3.0-blue" alt="version">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="license">
  <img src="https://img.shields.io/badge/magpie-plugin-orange" alt="magpie plugin">
  <a href="https://github.com/ADWMC/magpie-lightvela-pro/stargazers"><img src="https://img.shields.io/github/stars/ADWMC/magpie-lightvela-pro" alt="stars"></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#sign-in">Sign-in</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="./README.md">中文</a> · <b>English</b>
</p>

---

> **About this repo**: this is the **Pro** edition (enhanced: one-click browser sign-in, balance/invite card, i18n, and more). The previous repo [`alanbulan/magpie-lightvela-plus`](https://github.com/alanbulan/magpie-lightvela-plus) is kept as the predecessor and credited; this repo continues from it.

**magpie-lightvela-pro** is a third-party plugin for [MagPie](https://github.com/yetone/magpie) / OpenCode that plugs a **LightVela** account in as a standard model provider. LightVela gives each account an OpenAI-compatible endpoint; its credential (`CUSTOM_API_KEY`) lives in the account instance's `~/.hermes/.env`. After you sign in, the plugin reads that key and verifies it for you — no more digging through files.

It merges the community plugin [ikashana/magpie-lightvela](https://github.com/ikashana/magpie-lightvela) (China edition, MIT) with an international-edition adaptation into a single plugin: **China edition, International edition and multiple accounts, switchable in one plugin.**

## Features

- **Both editions in one**: China (`lightvela.com`) and International (`lightvela.ai`) share one codebase; you pick the edition when signing in.
- **One-click browser sign-in**: launches an isolated Chrome/Edge/Chromium on this machine, opens the login page; you sign in normally (Google / GitHub / SMS), and the plugin harvests the session token directly over CDP — no copying cookies by hand.
- **Container / server friendly**: the China edition supports **server-side SMS code sign-in** (no browser, no local page, works in containers); the International edition has only Google/GitHub, so in a container you paste the session token.
- **Three sign-in methods (trimmed)**: paste session token (auto-detects CN/Intl, any environment) · one-click browser sign-in (desktop) · China server-side SMS code (containers).
- **Bilingual (i18n)**: sign-in methods, prompts/errors, balance and check-in text support Chinese/English (chosen via `LIGHTVELA_LANG` / `MAGPIE_LOCALE` / `LANG` or the plugin `options.lang`; Chinese by default).
- **Auto-reads and verifies the key**: after sign-in it reads `CUSTOM_API_KEY` from your instance and hits the model list once to verify — fails loudly instead of leaving a hidden problem.
- **Usage card**: plan name, credit balance / total and expiry right on the provider card.
- **Daily auto check-in**: MagPie runs it once a day to keep the account active, and auto-claims the activity renewal reward when eligible.
- **Many accounts in parallel**: several accounts (China, International, alt) side by side, independent.
- **Model list cleaned**: internal `ep-*` endpoints and mock models are filtered out; only real usable models are shown.

## Edition comparison

| | China edition | International edition |
|---|---|---|
| Site | `lightvela.com` | `lightvela.ai` |
| Console API | `https://api.lightvela.com` | `https://api.lightvela.ai` |
| Model endpoint | `https://token.lightvela.com/v1` | `https://token.lightvela.ai/v1` |
| Account type | Phone registration | Google sign-in |
| Recommended sign-in | Browser one-click / SMS code | Browser one-click / paste session token |

Both editions authenticate the same way: `Authorization: Bearer <CUSTOM_API_KEY>`; the model list follows the account's live `/v1/models` response.

## Quick start

### Install

**Option 1: MagPie › Plugins › Discover**

Open MagPie → Plugins → Discover → Community (GitHub), search `magpie-lightvela-pro` and install (the repo carries the `magpie-plugin` topic).

**Option 2: install by spec**

In MagPie's plugin page "Add plugin", enter:

```
github:ADWMC/magpie-lightvela-pro
```

**Option 3: local folder**

Clone this repo locally and enter the local path in "Add plugin". Good for development.

### Use

In MagPie's provider list, find **LightVela (CN+Intl)** (provider id `lightvela-pro`), click Sign in, and choose a method below. After sign-in the account's models appear in the model list and the usage card shows the plan and credits.

## Sign-in

### Three methods (trimmed)

| Method | Description |
|---|---|
| **Paste session token (recommended)** | One entry, **auto-detects CN/Intl**; works anywhere (including containers). See the one-liner below for grabbing the token |
| Browser sign-in (desktop) | Pick the edition, then an isolated Chrome/Edge/Chromium opens; it reads the key after login — no cookie copying |
| SMS code (China edition) | **Server-side** sends the code; enter it in MagPie — no browser, works in containers |

> The older methods (China web-code page, Intl instruction page, token + API key fallback) were merged away.

### Container / server

| Edition | Recommended | Why |
|---|---|---|
| China | **SMS code (server-side)** | Fully server-side `/auth/sms/send` + `/auth/sms/verify`; no browser needed |
| International | **Paste session token** | Only Google/GitHub sign-in, which needs a browser to obtain the session; paste it in the container |

Easiest way to get the international token — on **your own computer**, sign in to `lightvela.ai` (or `.com`), press F12 → Console, paste this line and Enter; the token goes to your clipboard:

```js
copy(localStorage.getItem('lightclaw-auth-token-v1'))
```

> **Why can't the International edition do pure-OAuth auto sign-in in a container?** LightVela's login is Google/GitHub inside a browser plus a session cookie. It exposes an **OIDC provider** (`/oauth2/authorize`, `/oauth2/token`, PKCE S256) only, which requires (1) an existing signed-in session and (2) a pre-registered, allowed `client_id`; there is **no dynamic registration and no device-code**, and the social callback only returns to `lightvela.ai`/`.com` (no loopback). So unless LightVela issues a registered `client_id` (which would allow a loopback + `ssh -L` authorization-code flow), there is no self-service OAuth path in a headless container.

> **Security**: the session token is a full login credential, equivalent to your password. Don't send it to anyone or screenshot it; only paste it into this plugin's sign-in field.

## After sign-in

- **Models**: follow the account's live `/v1/models` (e.g. `auto`, `deepseek-v4-pro-202606`); internal `ep-*` endpoints and mock models are filtered out.
- **Usage card**: plan name, credit balance / total and expiry, from the platform's pass API, briefly cached.
- **Daily check-in**: MagPie runs it once a day — if the day isn't active yet it sends the shortest possible model call to light it up (about 20 tokens), checks activity-renewal eligibility and auto-claims the reward when eligible (a free 1-month renewal).
- **Session expiry**: an expired/revoked session token only affects the usage card and check-in; the API key itself is unaffected and model calls keep working. Sign in again to restore the card.

## How it works

```
Session credential (SMS code / lc_session)
        │  confirm account identity and edition
        ▼
Read via the console's "Cloud Storage" same file channel (tat/session + WebSocket)
the CUSTOM_API_KEY in ~/.hermes/.env (file channel retries 3×; debug/exec is a legacy fallback)
        │  verify with /v1/models using that key
        ▼
Hand it to MagPie as a standard provider (endpoint + key); calls behave like any provider
```

The plugin talks only to LightVela's official domains (`lightvela.com` / `lightvela.ai` and their token gateways); the file channel's WebSocket URL is issued by the platform (a Tencent Cloud TAT relay, the same one the official console uses). The key is stored only in your local MagPie config directory, never through a third-party server, never logged.

## Known limitations

- **Instance read channel**: reading the key uses the console's "Cloud Storage" file channel (`tat/session` + WebSocket) with 3 retries; `debug/exec` is basically retired and only a last resort. On the rare occasion both are down, "read key" fails — retry later or change network.
- **Web sign-out revokes everywhere**: signing out on the LightVela website invalidates that account's session token everywhere (including the copy pasted here), pausing usage and check-in; model calls are unaffected. Keep the web session, or paste a fresh token.
- **Shared platform rate limit**: the `auto` model shares the platform limit with the instance's built-in online assistant (~60 RPM); heavy use occasionally returns 429 — a platform quota, not a plugin fault.

## Security

- Runs in your own MagPie; the sign-in page listens only on `127.0.0.1`, not exposed.
- Session token and API key are stored only in `~/.config/magpie/` under this plugin's config, on par with other MagPie providers.
- Fully open source, unobfuscated, no third-party reporting; target domains are listed under "How it works".

## FAQ

**Q: Can China and International be signed in at the same time?**
Yes. Each account is a separate sign-in record; the edition is stored with the account, independent of others.

**Q: I get "unauthorized" when signing in — what now?**
Check the edition (`.com` → China, `.ai` → International), and make sure the token is complete and not expired (sign in on the web again for a fresh value). If the International edition still fails, it's usually a channel issue — use the fallback.

**Q: The usage card says the session expired but models still work — is it broken?**
No. Key and session are two credentials: the session only drives the usage card and check-in; the key drives model calls. Sign in again to restore the card.

**Q: Why isn't the check-in renewal reward claimed automatically?**
Claiming needs the platform's active-day requirement (e.g. enough active days in the window); before that, check-in only lights up the day, and claims automatically once reached — nothing manual.

**Q: Is this plugin official LightVela?**
No. It's a third-party community work, unaffiliated with LightVela.

## Project layout

```
magpie-lightvela-pro/
├── index.mjs        # main: dual-edition sign-in, key reading, usage and check-in
├── opencode.mjs     # OpenCode entry (re-exports index.mjs)
├── opencode2.mjs    # OpenCode 2 generic adapter
├── package.json     # package info + MagPie plugin declaration (name / summary / icon)
├── icon.png         # plugin icon
├── LICENSE          # MIT license
├── README.md        # Chinese docs
└── README.en.md     # English docs (this file)
```

## Uninstall

Remove the plugin from MagPie's plugin page, or run `magpie plugin rm lightvela-pro`. Uninstalling removes only the plugin; other MagPie providers and settings are untouched.

## Credits

The China-edition SMS sign-in, key reading, usage and check-in logic come from community author **ikashana**'s [magpie-lightvela](https://github.com/ikashana/magpie-lightvela) (MIT). This plugin merges the international-edition adaptation and dual-edition routing on top of it, under the same license.

## License

[MIT](./LICENSE). China-edition original © ikashana.
