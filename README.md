# Xuto

Xuto is a multi-platform **Discord + Telegram** bot built with `discord.js`, `grammy`, and PostgreSQL.

Run it on Discord only, Telegram only, or **both at once** sharing one PostgreSQL database, one configuration engine, and one Control Center core.

## Highlights

- **Every text is configurable.** All bot messages live in a flat dot-key catalog (e.g. `messages.noPermission`, `ping.message`, `moderation.banSuccess`) with `{variable}` interpolation and custom keys.
- **Every command is configurable.** Enable/disable commands or whole categories, rename commands, add up to 10 custom aliases, hide the original name, override descriptions, set cooldowns (0–3600s), and set permission levels (`default`, `everyone`, `moderator`, `admin`, `owner`) plus `allowedUsers` / `blockedUsers`.
- **Multi-prefix support.** Set a primary prefix plus up to 9 extra prefixes per server/chat (max 10 total). Mentions of the bot also work as prefixes.
- **Per-scope branding.** Brand name, footer text/icon, thumbnail, author name, emoji stripping toggle, and 6 palette colors (`primary`, `secondary`, `success`, `error`, `warning`, `info`).
- **Three synchronized config surfaces** (all write to the same per-guild / per-chat config):
  1. **In-chat Control Center** (Discord `/dashboard` or `/rc`; Telegram `/dashboard` or `/rc`) — buttons, menus, modals (Discord), and reply-prompts (Telegram). Survives restarts on Discord via stateless handlers.
  2. **In-chat admin commands & config/env** (`setprefix`, `settext`, `cmd rename`, etc.) plus environment variables.
  3. **Web Control Center & REST API** (`/dashboard` UI and `/api/admin/*` JSON endpoints, authenticated with `DASHBOARD_ADMIN_KEY`).
- **Protected recovery commands:** `cmds`, `rc`, and `dashboard` can never be disabled, so admins never lock themselves out of configuration.
- **Legal pages built in:** `PP.md` (Privacy Policy) and `TOS.md` (Terms of Service), served at `/privacy` and `/terms`.

## Legal

- [Privacy Policy](./PP.md) — also served at `GET /privacy` (`?format=md` for raw Markdown)
- [Terms of Service](./TOS.md) — also served at `GET /terms` (`?format=md` for raw Markdown)

Set `SUPPORT_URL` in `.env` so operator contact details are included in public metadata.

## Quick Start

### Requirements
- Node.js >= 20.10.0
- PostgreSQL 15+ (optional for local testing — Xuto falls back to in-memory storage in degraded mode, losing data on restart)
- A Discord bot token (`DISCORD_TOKEN`) and/or a Telegram bot token from [@BotFather](https://t.me/BotFather) (`TELEGRAM_BOT_TOKEN`)

### Environment setup

Copy `.env.example` to `.env`.

Run Discord only:
```env
BOT_PLATFORMS=discord
DISCORD_TOKEN=your_discord_token
CLIENT_ID=your_application_id
COMMAND_PREFIX=!
DASHBOARD_ADMIN_KEY=choose-a-long-random-secret
POSTGRES_URL=postgresql://postgres:password@localhost:5432/xuto
```

Run Telegram only:
```env
BOT_PLATFORMS=telegram
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_OWNER_IDS=123456789
COMMAND_PREFIX=!
DASHBOARD_ADMIN_KEY=choose-a-long-random-secret
POSTGRES_URL=postgresql://postgres:password@localhost:5432/xuto
```

Run both:
```env
BOT_PLATFORMS=discord,telegram
DISCORD_TOKEN=...
CLIENT_ID=...
TELEGRAM_BOT_TOKEN=...
DASHBOARD_ADMIN_KEY=...
POSTGRES_URL=...
```

> **Termux / POSIX warning:** Never configure `process.env.PREFIX`. Termux sets `PREFIX=/data/data/com.termux/files/usr` for its install prefix. Xuto intentionally reads `COMMAND_PREFIX` or `BOT_PREFIX` (default `!`) and never `PREFIX`.

### Run locally
```bash
npm install
npm run migrate
npm start
```
(`npm start` runs `node src/app.js`. `node index.js` also starts the full multi-platform runtime.)

### Run with Docker
```bash
docker compose up -d --build
docker compose ps
curl http://localhost:3000/health
```

### Music (Lavalink, Discord only)
Music uses Lavalink v4 via Riffy. Default public nodes live in `lavalink/nodes.json`. Set `MUSIC_ENABLED=false` to disable music startup. To run a local Lavalink node with Docker:
```bash
docker compose --profile local-lavalink up -d
```
Then remove or rename `lavalink/nodes.json` and set `LAVALINK_HOST`, `LAVALINK_PORT`, `LAVALINK_PASSWORD`, and `LAVALINK_SECURE` in `.env`.

## Configuration Surfaces

### 1. Discord In-Chat Control Center
- `/dashboard` or `/rc` (requires Manage Server, Administrator, configured `adminRole`, or bot owner).
- Sections: Home, Prefixes, Branding & Colors, Commands, Categories, Texts, Welcome/Leveling, Backup & Reset.
- Buttons use stateless IDs (`xdc`, `xdc_sel`, `xdc_modal`) handled globally — no expiring collectors.
- **Slash names vs prefix names:** Prefix commands honor renames and custom aliases **instantly**. Native Discord `/slash` names are fixed at registration time unless you publish them:
  - Click **Sync Slash Names** in the Control Center (`Backup & Reset` or the `/cmds` panel), or call `POST /api/admin/slash/:guildId/sync`. This registers fast-updating **per-guild slash commands** reflecting custom names/aliases (and removes hidden originals). `DELETE /api/admin/slash/:guildId` or `/cmds` reset restores global behavior.
  - Incoming `/customname` interactions are mapped back to their canonical command automatically.
  - Global startup registration also honors `BOT_COMMAND_OVERRIDES` JSON (e.g. `{"ping":{"name":"pong","aliases":["p"]}}`).

### 2. Telegram In-Chat Control Center & Admin Commands
- Open with `/dashboard` or `/rc` (chat administrators only; bot owners via `TELEGRAM_OWNER_IDS`/`OWNER_IDS` also qualify).
- All sections from the shared Control Center engine render as inline keyboards (`tgdc:` callbacks, ≤64 bytes).
- Actions needing text open a **3-minute reply prompt**: reply in chat with your value (plain text), send `/cancel`, or tap **Cancel Input**.
- **Export** sends your config as a downloadable `.json` file; **Import** accepts pasted JSON (`{"key": ...}` / config object).
- Push renamed command names to the `/` command menu via `POST /api/admin/telegram/menu/sync` (or automatic global sync at startup when `TELEGRAM_SYNC_MENU=true`). Telegram only allows `[a-z0-9_]` (1–32 chars) in the native `/` menu; other custom names still work with your prefix.

Admin text shortcuts (all work with `/slash` or your configured prefix, require chat admin):

| Command | Example | Purpose |
| --- | --- | --- |
| `prefixes` | `/prefixes` | List active prefixes |
| `setprefix` | `/setprefix ?` | Set primary prefix |
| `addprefix` / `removeprefix` | `/addprefix !` | Add or remove an extra prefix |
| `settext` | `/settext messages.noPermission Nope!` | Override any text key |
| `resettext` | `/resettext messages.noPermission` | Reset a text key to default |
| `setcolor` | `/setcolor primary #ff5500` | Set a palette color |
| `setbrand` / `setfooter` | `/setbrand My Group Bot` | Set brand name or footer text (`reset` to clear) |
| `cmd` | `/cmd rename ping pong` | Manage commands (subcommands below) |

`cmd` subcommands: `enable`, `disable`, `rename`, `alias` (comma/space separated, `none` to clear), `access` (`default|everyone|moderator|admin|owner`), `cooldown` (seconds, `reset` for default), `desc`, `reset`.

### 3. Telegram Permissions Mapping
Telegram has no granular role bitfields. Xuto maps permission levels as follows:
- `everyone`: all members.
- `moderator`: chat administrators (`administrator` or `creator`), user IDs listed in `config.modRole` (comma-separated Telegram user IDs), and bot owners.
- `admin`: chat administrators and bot owners.
- `owner`: chat creator (`creator` status) or bot owners.
- `default`: uses the command's built-in level (`moderator` for moderation commands, `admin` for `dashboard`/`givexp`, `everyone` for general commands).
- `allowedUsers` / `blockedUsers` accept numeric user IDs and/or usernames (without `@`). When `allowedUsers` is non-empty, only listed users (and admins/bot owners) can run the command.

### 4. Web Control Center & REST API
- Open `http://localhost:3000/dashboard`. Enter your `DASHBOARD_ADMIN_KEY` (stored in browser `localStorage` and sent as `Authorization: Bearer <key>`).
- Public endpoints:
  - `GET /`, `GET /health`, `GET /ready`
  - `GET /privacy`, `GET /terms` (HTML or Markdown)
  - `GET /dashboard` (single-page UI), `GET /api/public/catalog` (all default texts, categories, permission levels)
- Authenticated `/api/admin/*` endpoints (require `Authorization: Bearer <DASHBOARD_ADMIN_KEY>` or `X-Admin-Key: <key>`):
  - If `DASHBOARD_ADMIN_KEY` is unset on the server, these return `503` (`ADMIN_KEY_NOT_CONFIGURED`). Wrong key returns `401`.
  - `GET /api/admin/status`, `GET /api/admin/scopes?platform=telegram|discord`
  - `GET|PATCH /api/admin/config/:platform/:scopeId`
  - `POST /api/admin/config/:platform/:scopeId/reset` (`{ section }` optional; omit for factory reset)
  - `GET /api/admin/config/:platform/:scopeId/export`, `POST /api/admin/config/:platform/:scopeId/import`
  - `GET /api/admin/config/:platform/:scopeId/history`
  - `GET|PUT /api/admin/texts/:platform/:scopeId`, `DELETE /api/admin/texts/:platform/:scopeId/:key`
  - `GET|PATCH|DELETE /api/admin/branding/:platform/:scopeId`
  - `GET|PUT|POST|DELETE /api/admin/prefixes/:platform/:scopeId`
  - `GET /api/admin/commands/:platform/:scopeId`
  - `PATCH|DELETE /api/admin/commands/:platform/:scopeId/:commandName`
  - `POST /api/admin/commands/:platform/:scopeId/category` (`{ category, enabled }`)
  - `POST /api/admin/slash/:scopeId/sync`, `DELETE /api/admin/slash/:scopeId` (Discord per-guild slash sync/clear)
  - `POST /api/admin/telegram/menu/sync` (Telegram BotFather menu sync; optional `{ "scopeId": "<chatId>" }` body to sync one chat's custom names)

**Scope IDs:**
- For `platform=discord`: `:scopeId` is the Discord guild ID (e.g. `123456789012345678`).
- For `platform=telegram`: `:scopeId` is the **raw chat ID string** (e.g. `"-1001234567890"` or `"123456789"` for private chats — find it with `/userinfo` or `/sinfo`). Do **not** prepend `tg_`; storage adds that internally.

### Config File / Environment Overrides
- `COMMAND_PREFIX` / `BOT_PREFIX`: default primary prefix.
- `BOT_TEXT_OVERRIDES`: JSON object of text keys → strings applied globally beneath scope overrides.
- `BOT_COMMAND_OVERRIDES`: JSON object applied to global Discord slash registration at startup.
- `BOT_NAME`: global default brand name (scope branding overrides it).
- Resolution order for texts: scope `config.texts[key]` → `BOT_TEXT_OVERRIDES` → legacy `botConfig.messages` → `DEFAULT_TEXTS` → raw key. Unknown `{placeholders}` are preserved verbatim.

## Commands Reference

### Discord
Categories appear in this exact order in `/help` and `/cmds`. Every name below can be renamed, aliased, toggled, or restricted per server.

| Category | Commands |
| --- | --- |
| **Core** | `/help`, `/rc`, `/cmds`, `/dashboard`, `/ping`, `/stats`, `/uptime` |
| **Moderation** | `/ban`, `/unban`, `/mban`, `/kick`, `/mkick`, `/mute`, `/unmute`, `/warn`, `/warns`, `/cases`, `/notes`, `/purge`, `/lock`, `/unlock`, `/say`, `/dm` |
| **Server** | `/logs`, `/welcome`, `/goodbye`, `/greet`, `/ar`, `/rr`, `/jtc`, `/sstats`, `/verify`, `/vadmin`, `/averify`, `/ticket`, `/claim`, `/close`, `/prio` |
| **Community** | `/ann`, `/apply`, `/appadmin`, `/bday`, `/gcreate`, `/gend`, `/greroll`, `/gdel` |
| **Leveling** | `/rank`, `/lb`, `/lvl`, `/lvladd`, `/lvlrm`, `/lvlset` |
| **Music** | `/play`, `/np`, `/queue`, `/join`, `/music` |
| **Utility** | `/sinfo`, `/uinfo`, `/av`, `/fmsg`, `/search`, `/weather`, `/report`, `/todo`, `/wipe` |
| **Tools** | `/calc`, `/base`, `/cd`, `/embed`, `/pass`, `/hex`, `/poll`, `/ruser`, `/short`, `/time`, `/unix` |
| **Fun** | `/count`, `/fight`, `/flip`, `/roll` |

Prefix commands also accept common built-in aliases (`timeout`, `leaderboard`, `userinfo`, `serverstats`, etc.) plus any custom aliases you configure.

### Telegram
Invoke with `/command`, `/command@BotUsername`, or `<prefix>command` (e.g. `!help`, `?help` if `?` is an extra prefix). `@BotUsername ping` also works. Commands addressed to another bot (`/ping@OtherBot`) are ignored.

| Category | Commands (canonical name and built-in aliases) |
| --- | --- |
| **Core** | `start`, `help` (`commands`, `cmds`), `dashboard` (`rc`, `panel`, `control`), `cancel` (`abort`), `ping`, `stats`, `uptime`, `prefixes` |
| **Moderation** | `ban`, `unban`, `kick`, `mute` (`timeout`, `restrict`), `unmute` (`unrestrict`), `warn`, `warns` (`warnings`), `delwarn` (`removewarn`, `clearwarns`), `purge` (`clear`, `clean`), `lock`, `unlock` |
| **Leveling** | `rank` (`xp`, `level`), `lb` (`top`, `leaderboard`), `givexp` (`addxp`) |
| **Utility** | `userinfo` (`id`, `whois`, `info`), `sinfo` (`chatinfo`, `groupinfo`, `serverinfo`), `av` (`avatar`, `pfp`), `todo` (`todos`, `task`), `poll` |
| **Fun & Tools** | `flip` (`coinflip`, `coin`), `dice` (`diceroll`), `roll` (`2d6+3`, `1-100`), `calc` (`math`, `calculate`), `base`, `hex`, `pass` (`password`), `unix` (`timestamp`), `time` |
| **Admin config** | `setprefix`, `addprefix`, `removeprefix`, `settext`, `resettext`, `setcolor`, `setbrand`, `setfooter`, `cmd` |

Moderation targets can be supplied by **replying to a user's message** or passing their **numeric ID** (or `@username` if they are in recent chat activity / admins). Durations support `30s`, `10m`, `2h`, `1d`, `1w`, and combos like `1h30m`.

## Scripts
| Command | Purpose |
| --- | --- |
| `npm start` | Start Xuto on configured platforms (`node src/app.js`) |
| `npm test` | Run tests (`node --test`) |
| `npm run migrate` | Apply database migrations |
| `npm run migrate:status` | Check migration status |
| `npm run backup:db` | Back up the database |
| `npm run restore:db` | Restore a database backup |
| `npm run backup:drill` | Verify backup restore |
