# Security Policy

## Reporting a Vulnerability
Do not open a public issue for security vulnerabilities. Report them privately to the repository owner with:
- A short description of the issue
- Steps to reproduce
- Affected file, endpoint, or command
- Any logs with secrets removed

## Deployment Security
- Keep `.env` out of version control (already in `.gitignore`).
- Rotate Discord tokens, Telegram bot tokens (via @BotFather `/revoke` or `/token`), `DASHBOARD_ADMIN_KEY`, and database passwords if exposed.
- Set a strong, random `DASHBOARD_ADMIN_KEY` before exposing the web port. Without it, `/api/admin/*` refuses all requests (`503`), which is intentional.
- Always access the web dashboard/API over HTTPS when running outside localhost (put a TLS reverse proxy like Caddy or nginx in front of Express and restrict `CORS_ORIGIN`).
- Keep `WEB_HOST` bound to a private interface if you do not need a public web dashboard, and protect the port at the firewall.
- Run PostgreSQL on a private network or with TLS enabled (`POSTGRES_SSL`). If PostgreSQL is unreachable, Xuto runs in degraded in-memory mode (data is not persisted); `/ready` reports `503` so load balancers don't route traffic expecting persistence.
- Grant the bot only the permissions it needs:
  - **Discord:** ban/kick/timeout/manage messages/manage channels/roles only as required by enabled features. Only grant **Manage Server**-equivalent trust to admins who should open `/dashboard` or `/rc`.
  - **Telegram:** promote Xuto to group admin with **Ban Users**, **Restrict Members**, **Delete Messages**, and **Pin Messages** (optional) rights. Moderation commands (`ban`, `kick`, `mute`, `purge`, `lock`) require chat admin/moderator level by default. Control Center access is restricted to chat administrators (`creator`/`administrator` via `getChatMember`) and bot owners (`TELEGRAM_OWNER_IDS` / `OWNER_IDS`).
- Keep Node.js, PostgreSQL, and npm dependencies up to date.
- Never set `PREFIX` for command prefixes — Termux/Linux shells reserve it for installation paths. Use `COMMAND_PREFIX` or `BOT_PREFIX`.

## Bot Hardening Built In
- Timing-safe comparison for `DASHBOARD_ADMIN_KEY`.
- All config patches pass Zod schemas and command-override validation (name format, collision checks, protected recovery commands `cmds`/`rc`/`dashboard` cannot be disabled).
- Telegram messages and web-rendered pages escape user-supplied HTML to prevent markup injection.
- Rate limiting on HTTP requests and per-user per-command cooldowns (0–3600s, configurable per command).
