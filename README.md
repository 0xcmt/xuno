# Cudane

Cudane is a Discord bot built with discord.js and PostgreSQL for moderation, server automation, community tools, leveling, music, and everyday utilities.

## Commands

Categories appear in this exact order in `/help` and `/cmds`.

### Core
| Command | Description |
| --- | --- |
| `/help` | Browse commands by category |
| `/rc` | Open the server configuration dashboard |
| `/cmds` | Enable or disable commands and categories |
| `/ping` | Check bot latency |
| `/stats` | View bot statistics |
| `/uptime` | View bot uptime |

### Moderation
| Command | Description |
| --- | --- |
| `/ban` | Ban a member |
| `/unban` | Unban a user |
| `/mban` | Ban multiple users |
| `/kick` | Kick a member |
| `/mkick` | Kick multiple members |
| `/mute` | Timeout a member |
| `/unmute` | Remove a member timeout |
| `/warn` | Warn a member |
| `/warns` | View member warnings |
| `/cases` | View moderation cases |
| `/notes` | Manage staff notes for a user |
| `/purge` | Delete messages in bulk |
| `/lock` | Lock a channel |
| `/unlock` | Unlock a channel |
| `/say` | Send a message as the bot |
| `/dm` | Send a direct message to a user |

### Server
| Command | Description |
| --- | --- |
| `/logs` | Configure server audit logging |
| `/welcome` | Configure welcome messages |
| `/goodbye` | Configure goodbye messages |
| `/greet` | Open the welcome and goodbye dashboard |
| `/ar` | Manage auto-roles on join |
| `/rr` | Manage reaction roles |
| `/jtc` | Configure join-to-create voice channels |
| `/sstats` | Manage live server stat channels |
| `/verify` | Verify yourself |
| `/vadmin` | Configure member verification |
| `/averify` | Configure automatic verification |
| `/ticket` | Create and manage ticket panels |
| `/claim` | Claim a ticket |
| `/close` | Close a ticket |
| `/prio` | Set ticket priority |

### Community
| Command | Description |
| --- | --- |
| `/ann` | Post, template, or schedule announcements |
| `/apply` | Submit a server application |
| `/appadmin` | Manage application forms and submissions |
| `/bday` | Manage member birthdays |
| `/gcreate` | Create a giveaway |
| `/gend` | End a giveaway |
| `/greroll` | Reroll giveaway winners |
| `/gdel` | Delete a giveaway |

### Leveling
| Command | Description |
| --- | --- |
| `/rank` | Show a member's rank and XP |
| `/lb` | View the server leaderboard |
| `/lvl` | Configure leveling settings |
| `/lvladd` | Add XP or levels to a member |
| `/lvlrm` | Remove XP or levels from a member |
| `/lvlset` | Set a member's XP or level |

### Music
| Command | Description |
| --- | --- |
| `/play` | Play a song or playlist |
| `/np` | Show the current track |
| `/queue` | Show the playback queue |
| `/join` | Join your voice channel |
| `/music` | Playback controls (loop, shuffle, seek, 24/7) |

### Utility
| Command | Description |
| --- | --- |
| `/sinfo` | View server information |
| `/uinfo` | View user information |
| `/av` | View a user's avatar |
| `/fmsg` | Jump to the first message in a channel |
| `/search` | Search Google, dictionary, or Urban Dictionary |
| `/weather` | Check weather for a city |
| `/report` | Report a user or configure the report channel |
| `/todo` | Manage personal and shared todo lists |
| `/wipe` | Delete your stored user data |

### Tools
| Command | Description |
| --- | --- |
| `/calc` | Evaluate math expressions |
| `/base` | Convert numbers between bases |
| `/cd` | Start a countdown timer |
| `/embed` | Build and send custom embeds |
| `/pass` | Generate a random password |
| `/hex` | Preview a hex color |
| `/poll` | Create a poll |
| `/ruser` | Pick a random member |
| `/short` | Shorten a URL |
| `/time` | Check time in a timezone |
| `/unix` | Show current Unix timestamps |

### Fun
| Command | Description |
| --- | --- |
| `/count` | Counting game |
| `/fight` | Start a mock fight |
| `/flip` | Flip a coin |
| `/roll` | Roll dice |

Prefix commands also accept common full names as aliases (for example `timeout`, `leaderboard`, `userinfo`, `serverstats`).

## Setup

### Requirements
- Node.js >= 20.10.0
- PostgreSQL 15+
- Discord bot token and application ID

### Environment
Copy `.env.example` to `.env` and fill in:
- `DISCORD_TOKEN`
- `CLIENT_ID`
- `GUILD_ID`
- `DATABASE_URL` or `POSTGRES_URL`

### Run with Docker
```bash
docker compose up -d --build
docker compose ps
curl http://localhost:3000/health
```

### Run locally
```bash
npm install
npm run migrate
npm start
```

### Music (Lavalink)
Music uses Lavalink v4 via Riffy. Default public nodes live in `lavalink/nodes.json`.

To run a local Lavalink node with Docker:
```bash
docker compose --profile local-lavalink up -d
```
Then remove or rename `lavalink/nodes.json` and set `LAVALINK_HOST`, `LAVALINK_PORT`, `LAVALINK_PASSWORD`, and `LAVALINK_SECURE` in `.env`.

## Scripts
| Command | Purpose |
| --- | --- |
| `npm start` | Start the bot |
| `npm test` | Run tests |
| `npm run migrate` | Apply database migrations |
| `npm run migrate:status` | Check migration status |
| `npm run backup:db` | Back up the database |
| `npm run restore:db` | Restore a database backup |
| `npm run backup:drill` | Verify backup restore |

## Health Endpoints
- `GET /` — Status and version
- `GET /health` — Process health check
- `GET /ready` — Readiness check
