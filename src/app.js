import 'dotenv/config';
import { Client, Collection, GatewayIntentBits } from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import config from './config/application.js';
import { validateConfig } from './config/bot.js';
import { initializeDatabase } from './utils/database.js';
import { pgDb } from './utils/postgresDatabase.js';
import { getServerCounters, saveServerCounters, updateCounter } from './services/serverstatsService.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkBirthdays } from './services/birthdayService.js';
import { checkGiveaways } from './services/giveawayService.js';
import { checkScheduledAnnouncements } from './services/announcementService.js';
import { loadCommands, registerCommands as registerSlashCommands } from './handlers/loaders/commandLoader.js';
import { runSafeTask, handleTaskError, ErrorCodes } from './utils/errorHandler.js';
import { initializeMusic } from './services/music/riffySetup.js';
import { shutdownMusic } from './services/music/playerHandler.js';
import { createDashboardRouter } from './web/dashboard.js';
import { startTelegramPlatform } from './platforms/telegram/bot.js';
import pkg from '../package.json' with { type: 'json' };
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';

/**
 * Determine which platforms to start from BOT_PLATFORMS and available tokens.
 */
export function resolveEnabledPlatforms(env = process.env) {
  const requested = String(env.BOT_PLATFORMS || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const hasDiscordToken = Boolean(env.DISCORD_TOKEN || env.TOKEN);
  const hasTelegramToken = Boolean(env.TELEGRAM_BOT_TOKEN);

  if (requested.length > 0) {
    return [...new Set(requested.filter((p) => p === 'discord' || p === 'telegram'))];
  }

  const platforms = [];
  if (hasDiscordToken || !hasTelegramToken) platforms.push('discord');
  if (hasTelegramToken) platforms.push('telegram');
  return platforms;
}

/**
 * Discord adapter client (kept as a discord.js Client subclass for full ecosystem compatibility).
 */
export class Xuto extends Client {
  constructor() {
    super({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildBans,
      ],
    });

    this.config = config;
    this.commands = new Collection();
    this.events = new Collection();
    this.buttons = new Collection();
    this.selectMenus = new Collection();
    this.modals = new Collection();
    this.cooldowns = new Collection();
    this.db = null;
    this.rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN || process.env.TOKEN || config.bot.token || '');
  }

  async loadHandlers() {
    const handlers = [
      { path: 'events', type: 'default', required: true },
      { path: 'interactions', type: 'default', required: true },
    ];

    for (const handler of handlers) {
      try {
        const module = await import(`./handlers/loaders/${handler.path}.js`);
        const loaderFn = handler.type.startsWith('named:')
          ? module[handler.type.split(':')[1]]
          : module.default;

        if (typeof loaderFn === 'function') {
          await loaderFn(this);
        } else {
          throw new Error(`Invalid loader export from ${handler.path}`);
        }
      } catch (error) {
        if (handler.required) {
          logger.error(`Failed to load required handler ${handler.path}:`, error.message);
          throw error;
        } else if (error.code !== 'MODULE_NOT_FOUND') {
          logger.warn(`Failed to load optional handler ${handler.path}:`, error.message);
        }
      }
    }
  }

  async registerCommands() {
    const clientId = this.application?.id || this.user?.id || this.config.bot.clientId || process.env.CLIENT_ID;
    if (!clientId) {
      logger.warn('CLIENT_ID could not be determined; skipping global slash registration.');
      return;
    }
    try {
      await registerSlashCommands(this, { clientId });
    } catch (error) {
      logger.error('Error registering commands:', error);
    }
  }

  async updateAllCounters() {
    if (!this.db) {
      logger.warn('Database not available for counter updates');
      return;
    }

    for (const [, guild] of this.guilds.cache) {
      try {
        const counters = await getServerCounters(this, guild.id);
        const validCounters = [];
        const orphanedCounters = [];

        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            const channel = guild.channels.cache.get(counter.channelId);
            if (channel) {
              validCounters.push(counter);
              await updateCounter(this, guild, counter);
            } else {
              orphanedCounters.push(counter);
            }
          }
        }

        if (orphanedCounters.length > 0) {
          await saveServerCounters(this, guild.id, validCounters);
          logger.info(`Cleaned up ${orphanedCounters.length} orphaned counter(s) in guild ${guild.id}`);
        }
      } catch (error) {
        logger.error(`Error updating counters for guild ${guild.id}:`, error);
      }
    }
  }
}

/**
 * Multi-platform runtime orchestrator.
 * Runs Discord, Telegram, or both on a shared database pool, scope config store,
 * and Express web server (REST config API, web dashboard, legal pages, health checks).
 */
export class XutoRuntime {
  constructor(options = {}) {
    this.options = options;
    this.env = options.env || process.env;
    this.platforms = options.platforms || resolveEnabledPlatforms(this.env);
    this.db = null;
    this.discordClient = null;
    this.telegramHandle = null;
    this.webServer = null;
    this.cronTasks = [];
    this.shuttingDown = false;
  }

  getDiscordClient() {
    return this.discordClient;
  }

  getTelegramBot() {
    return this.telegramHandle?.bot || null;
  }

  getTelegramInfo() {
    return this.telegramHandle?.info() || { active: false, chats: 0 };
  }

  async start() {
    const configErrors = validateConfig(config.bot, this.env);
    if (!this.platforms.length) {
      configErrors.push('No platforms selected (set BOT_PLATFORMS=discord,telegram and the matching bot tokens)');
    }
    if (configErrors.length) {
      throw new Error(`Configuration validation failed: ${[...new Set(configErrors)].join(' | ')}`);
    }

    startupLog(`Starting ${pkg.name} v${pkg.version} on platforms: ${this.platforms.join(', ')}...`);

    startupLog('Initializing database...');
    const dbInstance = await initializeDatabase();
    this.db = dbInstance.db;
    const dbStatus = this.db.getStatus();
    if (dbStatus.isDegraded) {
      logger.warn('DATABASE RUNNING IN DEGRADED MODE (In-Memory Storage). Data will not persist across restarts.');
    } else {
      startupLog(`Database Status: ${dbStatus.connectionType} (fully operational)`);
    }

    startupLog('Starting web server...');
    this.startWebServer();

    if (this.platforms.includes('discord')) {
      await this.startDiscord();
    }

    if (this.platforms.includes('telegram')) {
      await this.startTelegram();
    }

    this.startupComplete = true;
    startupLog(`ONLINE | Platforms: ${this.platforms.join(' + ')} | Database: ${dbStatus.isDegraded ? 'memory (degraded)' : 'PostgreSQL'}`);
    return this;
  }

  async startDiscord() {
    const token = this.env.DISCORD_TOKEN || this.env.TOKEN;
    const client = new Xuto();
    this.discordClient = client;
    client.db = this.db;

    startupLog('Loading Discord commands...');
    await loadCommands(client);
    startupLog(`Commands loaded: ${client.commands.size}`);

    await client.loadHandlers();

    if (config.features?.music !== false && this.env.MUSIC_ENABLED !== 'false') {
      try {
        initializeMusic(client);
      } catch (err) {
        logger.warn('Music initialization skipped:', err.message);
      }
    }

    startupLog('Logging into Discord...');
    await client.login(token);
    startupLog(`Discord login successful (${client.user?.tag || client.user?.id})`);

    await client.registerCommands();

    // Discord-specific scheduled jobs only run when Discord is enabled
    this.cronTasks.push(cron.schedule('0 6 * * *', runSafeTask('birthday_check', () => checkBirthdays(client))));
    this.cronTasks.push(cron.schedule('* * * * *', runSafeTask('giveaway_check', () => checkGiveaways(client))));
    this.cronTasks.push(cron.schedule('* * * * *', runSafeTask('announcement_schedule_check', () => checkScheduledAnnouncements(client))));
    this.cronTasks.push(cron.schedule('*/15 * * * *', runSafeTask('counter_update', () => client.updateAllCounters())));
  }

  async startTelegram() {
    this.telegramHandle = await startTelegramPlatform({
      token: this.env.TELEGRAM_BOT_TOKEN,
    });
    startupLog(`Telegram adapter active (@${this.telegramHandle.bot.botInfo?.username || 'bot'})`);
  }

  startWebServer() {
    const app = express();
    this.webApp = app;
    const configuredPort = Number(this.env.PORT || config.api?.port || 3000);
    const maxPortRetryAttempts = Number(this.env.PORT_RETRY_ATTEMPTS || 5);
    const host = this.env.WEB_HOST || '0.0.0.0';
    const corsOrigin = config.api?.cors?.origin || '*';

    app.disable('x-powered-by');

    app.use((req, res, next) => {
      const allowedOrigins = Array.isArray(corsOrigin) ? corsOrigin : [corsOrigin];
      const origin = req.headers.origin;

      if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        res.header('Access-Control-Allow-Origin', origin || '*');
      }
      res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Key');
      res.header('X-Content-Type-Options', 'nosniff');

      if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
      }
      next();
    });

    const requestCounts = new Map();
    const windowMs = config.api?.rateLimit?.windowMs || 15 * 60 * 1000;
    const maxRequests = Number(this.env.RATE_LIMIT_MAX || 600);

    app.use((req, res, next) => {
      // Skip rate limiting for local health probes
      if (req.path === '/health' || req.path === '/ready') return next();
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      const now = Date.now();
      const windowStart = now - windowMs;

      const times = (requestCounts.get(ip) || []).filter((t) => t > windowStart);
      if (times.length >= maxRequests) {
        return res.status(429).json({ error: 'Too many requests' });
      }
      times.push(now);
      requestCounts.set(ip, times);
      next();
    });

    app.get('/health', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: true, connectionType: 'none' };
      res.status(200).json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        platforms: {
          discord: { enabled: this.platforms.includes('discord'), ready: Boolean(this.discordClient?.isReady?.()) },
          telegram: { enabled: this.platforms.includes('telegram'), active: Boolean(this.getTelegramInfo()?.active) },
        },
        database: {
          connected: dbStatus.connectionType !== 'none',
          degraded: dbStatus.isDegraded,
          type: dbStatus.connectionType,
        },
      });
    });

    app.get('/ready', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: true, connectionType: 'none' };
      const discordOk = !this.platforms.includes('discord') || Boolean(this.discordClient?.isReady?.());
      const telegramOk = !this.platforms.includes('telegram') || Boolean(this.telegramHandle?.active);
      const platformsOk = discordOk && telegramOk;
      const isReady = platformsOk && !dbStatus.isDegraded;

      const metrics = {
        enabledPlatforms: this.platforms,
        discord: {
          ready: Boolean(this.discordClient?.isReady?.()),
          guildCount: this.discordClient?.guilds?.cache?.size ?? 0,
          commandCount: this.discordClient?.commands?.size ?? 0,
        },
        telegram: this.getTelegramInfo(),
        database: {
          mode: dbStatus.connectionType,
          degraded: dbStatus.isDegraded,
          degradedReason: dbStatus.degradedReason ?? null,
        },
        schemaVersion: EXPECTED_SCHEMA_VERSION,
        schemaLabel: EXPECTED_SCHEMA_LABEL,
      };

      if (isReady) {
        return res.status(200).json({ ready: true, message: 'Bot is ready', metrics });
      }
      const reasons = [];
      if (!discordOk) reasons.push('Discord not ready');
      if (!telegramOk) reasons.push('Telegram not active');
      if (dbStatus.isDegraded) reasons.push('Database degraded');
      return res.status(503).json({ ready: false, reason: reasons.join(', ') || 'Not ready', metrics });
    });

    app.get('/', (req, res) => {
      res.status(200).json({
        name: 'Xuto',
        message: 'Xuto is online',
        version: pkg.version,
        platforms: this.platforms,
        links: {
          dashboard: '/dashboard',
          privacy: '/privacy',
          terms: '/terms',
          health: '/health',
          catalog: '/api/public/catalog',
        },
        timestamp: new Date().toISOString(),
      });
    });

    // Mount the dashboard UI, legal pages, public catalog, and authenticated /api/admin/* REST API
    app.use(createDashboardRouter({
      getAdminKey: () => this.env.DASHBOARD_ADMIN_KEY || process.env.DASHBOARD_ADMIN_KEY || '',
      getDiscordClient: () => this.discordClient,
      getTelegramInfo: () => this.getTelegramInfo(),
      getTelegramBot: () => this.getTelegramBot(),
    }));

    // 404 handler (Express v5 compatible — no bare `*` route)
    app.use((req, res) => {
      res.status(404).json({ error: 'Not found', path: req.path });
    });

    // Error handler
    app.use((err, req, res, next) => {
      logger.error('Web server request error:', err);
      if (res.headersSent) return next(err);
      res.status(err.status || 500).json({ error: err.userMessage || err.message || 'Internal server error' });
    });

    const startServer = (port, attempt = 0) => {
      let hasStartedListening = false;
      const server = app.listen(port, host, () => {
        hasStartedListening = true;
        this.webServer = server;
        startupLog(`Web server running on http://${host}:${port} (dashboard: /dashboard)`);
      });

      server.on('error', (error) => {
        const errorCode = error?.code || 'UNKNOWN_ERROR';
        const errorMessage = error?.message || 'Unknown server error';

        if (!hasStartedListening && errorCode === 'EADDRINUSE' && attempt < maxPortRetryAttempts) {
          const nextPort = port + 1;
          startupLog(`Port ${port} is already in use. Trying port ${nextPort}...`);
          setTimeout(() => startServer(nextPort, attempt + 1), 250);
          return;
        }

        if (hasStartedListening && errorCode === 'EADDRINUSE') {
          logger.warn(`Web server reported a duplicate bind warning on ${host}:${port}, but the bot remains online.`);
          return;
        }

        logger.error(`Web server error on port ${port} (${errorCode}): ${errorMessage}`);
        if (!hasStartedListening) process.exit(1);
      });
    };

    if (this.options.disableWeb !== true && this.env.WEB_SERVER_DISABLED !== 'true') {
      startServer(configuredPort, 0);
    }
    return app;
  }

  async shutdown(reason = 'UNKNOWN', { exit = false } = {}) {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    shutdownLog(`Bot is shutting down (${reason})...`);

    try {
      for (const task of this.cronTasks) {
        try { task.stop(); } catch { /* ignore */ }
      }
      this.cronTasks = [];

      if (this.telegramHandle) {
        try { await this.telegramHandle.stop(); } catch (err) { logger.warn('Telegram stop warning:', err.message); }
        this.telegramHandle = null;
      }

      if (this.discordClient) {
        try {
          if (this.discordClient.riffy) await shutdownMusic(this.discordClient);
        } catch (err) { logger.debug('Music shutdown warning:', err.message); }
        try { this.discordClient.destroy(); } catch { /* ignore */ }
        this.discordClient = null;
      }

      if (this.webServer) {
        await new Promise((resolve) => this.webServer.close(resolve));
        this.webServer = null;
      }

      try {
        await pgDb.disconnect();
      } catch (err) {
        logger.debug('pgDb disconnect warning:', err.message);
      }
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
    }

    shutdownLog('Bot stopped successfully.');
    if (exit) process.exit(0);
  }
}

function isDirectRun() {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

export async function main(options = {}) {
  const runtime = new XutoRuntime(options);

  const setupShutdown = () => {
    process.on('SIGTERM', () => runtime.shutdown('SIGTERM', { exit: true }));
    process.on('SIGINT', () => runtime.shutdown('SIGINT', { exit: true }));

    process.on('uncaughtException', (error) => {
      handleTaskError('uncaught_exception', error, { fatal: true });
      runtime.shutdown('UNCAUGHT_EXCEPTION', { exit: true });
    });

    process.on('unhandledRejection', (reason) => {
      const code = reason?.code;
      if (code === 10062 || code === 40060 || code === 50027) {
        logger.warn('Recoverable Discord interaction rejection:', reason?.message || reason);
        return;
      }
      if (reason?.message?.includes('Queue is empty')) return;

      handleTaskError('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {
        errorCode: ErrorCodes.UNHANDLED_REJECTION,
      });
    });
  };

  setupShutdown();
  try {
    await runtime.start();
  } catch (error) {
    logger.error('Fatal error during bot startup:', error);
    await runtime.shutdown('STARTUP_ERROR', { exit: true });
  }
  return runtime;
}

if (isDirectRun()) {
  main();
}

export default XutoRuntime;
