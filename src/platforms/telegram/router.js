import { resolveText, interpolate } from '../../core/textCatalog.js';
import {
  resolveCanonicalCommand,
  getEffectiveCommandMeta,
  isCommandEnabledForConfig,
  evaluateCommandAccess,
  getCommandOverride,
  normalizeCommandsSource,
  isProtectedCommandName,
} from '../../core/commandConfig.js';
import { checkCooldown } from '../../core/cooldowns.js';
import { getBrandingForConfig } from '../../core/branding.js';
import { getPrefixesForConfig } from '../../core/prefixes.js';
import { isCommandCategoryEnabled } from '../../config/bot.js';
import { awardMessageXp } from '../../core/leveling.js';
import { logger } from '../../utils/logger.js';

import {
  createTelegramSession,
  runTelegramInScope,
  noteTelegramChat,
  parseTelegramCommand,
  replyTelegram,
  displayUserName,
  formatDurationShort,
} from './context.js';
import {
  getPendingPrompt,
  clearPendingPrompt,
  handlePendingPromptMessage,
  handleTelegramDashboardCallback,
  handleTelegramHelpCallback,
} from './dashboard.js';
import { TELEGRAM_COMMANDS } from './commands.js';

/**
 * Push effective command names/descriptions to BotFather's command menu via setMyCommands.
 * Only valid Telegram slash names (`/^[a-z0-9_]{1,32}$/`) are publishable in the native menu.
 */
export async function syncTelegramBotCommands(bot, commandsSource = null, { chatId = null, config = {} } = {}) {
  try {
    commandsSource = commandsSource || TELEGRAM_COMMANDS;
    if (!bot?.api?.setMyCommands) return { synced: 0 };
    const descriptors = normalizeCommandsSource(commandsSource);
    const list = [];
    for (const canonical of descriptors.keys()) {
      const m = getEffectiveCommandMeta(canonical, commandsSource, config);
      if (!m.enabled) continue;
      if (!/^[a-z0-9_]{1,32}$/.test(m.primaryName)) continue;
      list.push({ command: m.primaryName, description: String(m.description || m.primaryName).slice(0, 256) });
    }
    list.sort((a, b) => a.command.localeCompare(b.command));
    const scope = chatId ? { type: 'chat', chat_id: Number(chatId) || String(chatId) } : { type: 'default' };
    await bot.api.setMyCommands(list.slice(0, 100), { scope });
    return { synced: Math.min(list.length, 100) };
  } catch (err) {
    logger.debug('Telegram setMyCommands sync skipped/failed:', err?.message);
    return { synced: 0, error: err?.message };
  }
}

/**
 * Handle a text message update with a Telegram-like context (also directly callable by tests).
 */
export async function handleTelegramTextMessage(ctx, { commandsSource = TELEGRAM_COMMANDS, bot = null } = {}) {
  if (!ctx?.chat || !ctx?.message) return { handled: false };
  noteTelegramChat(ctx);

  const session = await createTelegramSession(ctx);
  return runTelegramInScope(session, async () => {
    try {
      if (ctx.from?.is_bot) return { handled: false, reason: 'bot_sender' };

      const text = String(ctx.message.text || '');
      const t = (key, vars = {}) => resolveText(key, vars, session.config);

      // 1. Pending Control Center prompt input
      const pending = getPendingPrompt(session.scopeId, session.userId);
      if (pending) {
        if (text.trim().toLowerCase() === '/cancel' || text.trim().toLowerCase() === 'cancel') {
          clearPendingPrompt(session.scopeId, session.userId);
          await replyTelegram(ctx, 'Cancelled pending dashboard input.');
          return { handled: true, action: 'cancelled_prompt' };
        } else if (!text.startsWith('/')) {
          await handlePendingPromptMessage(ctx, session, commandsSource, pending);
          return { handled: true, action: 'prompt_input' };
        } else {
          // User typed a different command — clear stale pending state and run their command
          clearPendingPrompt(session.scopeId, session.userId);
        }
      }

      // 2. Command parsing & dispatch
      const parsed = parseTelegramCommand(ctx, session.config);
      if (parsed) {
        const descriptors = normalizeCommandsSource(commandsSource);
        const canonicalName = resolveCanonicalCommand(parsed.invokedName, commandsSource, session.config);

        if (!canonicalName || !descriptors.has(canonicalName)) {
          // Hidden original name of a renamed command (e.g. `/ping` when renamed to `pong` with disableOriginalName)
          if (descriptors.has(parsed.invokedName) && !isProtectedCommandName(parsed.invokedName)) {
            const origMeta = getEffectiveCommandMeta(parsed.invokedName, commandsSource, session.config);
            if (origMeta.override.name && origMeta.override.disableOriginalName && origMeta.override.name !== parsed.invokedName) {
              await replyTelegram(ctx, t('messages.commandNotFound', {
                command: parsed.invokedName,
                prefix: getPrefixesForConfig(session.config)[0],
              }));
              return { handled: true, action: 'renamed_original_blocked' };
            }
          }

          // Avoid noisy replies to other bots' /commands in shared groups.
          // Reply for explicit prefix invocations (e.g. `!foo`) or commands explicitly addressed via @ThisBot.
          const explicitlyAddressed = parsed.source === 'prefix'
            || (session.botUsername && text.toLowerCase().startsWith(`/${parsed.invokedName}@${session.botUsername.toLowerCase()}`));
          if (explicitlyAddressed) {
            await replyTelegram(ctx, t('messages.commandNotFound', {
              command: parsed.invokedName,
              prefix: getPrefixesForConfig(session.config)[0],
            }));
            return { handled: true, action: 'not_found' };
          }
          return { handled: false, reason: 'unknown_slash' };
        }

        const descriptor = descriptors.get(canonicalName);
        const cmdObj = descriptor.command;
        const meta = getEffectiveCommandMeta(canonicalName, commandsSource, session.config);

        // Renamed command with original name hidden
        if (!isProtectedCommandName(canonicalName) && meta.override.name && meta.override.disableOriginalName && parsed.invokedName === canonicalName) {
          await replyTelegram(ctx, t('messages.commandNotFound', {
            command: parsed.invokedName,
            prefix: getPrefixesForConfig(session.config)[0],
          }));
          return { handled: true, action: 'renamed_original_blocked' };
        }

        // Enabled checks (scope config overrides + global category switches).
        // Protected recovery invocations (`cmds`, `rc`, `dashboard`) always work on Telegram,
        // even if `help` or the Core category was disabled.
        const invokedProtected = isProtectedCommandName(parsed.invokedName);
        const categoryEnabledGlobal = isCommandCategoryEnabled(descriptor.category);
        if (!invokedProtected && (!isCommandEnabledForConfig(session.config, canonicalName, descriptor.category) || !categoryEnabledGlobal)) {
          const msg = !isCommandEnabledForConfig(session.config, canonicalName, descriptor.category)
            ? (session.config.disabledCategories?.[String(descriptor.category).toLowerCase().replace(/\s+/g, '_')]
              ? t('messages.categoryDisabled')
              : t('messages.commandDisabled'))
            : t('messages.categoryDisabled');
          await replyTelegram(ctx, msg);
          return { handled: true, action: 'disabled' };
        }

        const perms = await session.loadPerms();

        // Group-only check
        if (descriptor.guildOnly && ctx.chat.type === 'private') {
          await replyTelegram(ctx, t('messages.guildOnly'));
          return { handled: true, action: 'guild_only' };
        }

        // Access control (overrides + native Telegram admin/creator levels + allow/block lists)
        const override = getCommandOverride(session.config, canonicalName);
        const uname = String(ctx.from?.username || '').toLowerCase().replace(/^@/, '');
        const blockedByName = Boolean(uname && override.blockedUsers.includes(uname));
        const allowedByName = Boolean(uname && override.allowedUsers.includes(uname));

        const access = evaluateCommandAccess({
          config: session.config,
          canonicalName,
          descriptor: { defaultPermissionLevel: descriptor.defaultPermissionLevel },
          userId: session.userId,
          isBotOwner: perms.isBotOwner,
          isServerOwner: perms.isCreator,
          isAdmin: perms.isAdmin,
          isModerator: perms.isModerator,
        });

        let allowed;
        if (perms.isBotOwner) {
          allowed = true;
        } else if (access.reason === 'blocked_users' || blockedByName) {
          allowed = false;
        } else if (allowedByName) {
          allowed = true;
        } else if (access.needsNativePermissionCheck) {
          const level = access.permissionLevel;
          if (level === 'everyone') allowed = true;
          else if (level === 'moderator') allowed = perms.isModerator;
          else if (level === 'admin') allowed = perms.isAdmin;
          else if (level === 'owner') allowed = perms.isCreator || perms.isBotOwner;
          else allowed = true;
        } else {
          allowed = access.allowed === true;
        }

        if (!allowed) {
          await replyTelegram(ctx, t('messages.noPermission'));
          return { handled: true, action: 'no_permission' };
        }

        // Cooldowns (per user, per chat, per canonical command)
        const cooldownSec = meta.cooldown !== undefined && meta.cooldown !== null
          ? Number(meta.cooldown)
          : 0;
        if (cooldownSec > 0) {
          const cd = checkCooldown({
            platform: 'telegram',
            scopeId: session.scopeId,
            userId: session.userId,
            commandKey: canonicalName,
            cooldownSec,
            bypass: perms.isBotOwner,
          });
          if (!cd.allowed) {
            await replyTelegram(ctx, t('messages.cooldownActive', { time: formatDurationShort(cd.remainingSec) || `${cd.remainingSec}s` }));
            return { handled: true, action: 'cooldown' };
          }
        }

        try {
          await cmdObj.execute(ctx, parsed.args, session, commandsSource);
        } catch (error) {
          logger.error(`Telegram command ${canonicalName} failed:`, error);
          await replyTelegram(ctx, t('messages.errorOccurred'));
          return { handled: true, action: 'error', error };
        }
        return { handled: true, action: 'executed', canonicalName };
      }

      // 3. Non-command message -> leveling XP in group/supergroup chats
      if (ctx.chat.type !== 'private') {
        const xpRes = await awardMessageXp({
          platform: 'telegram',
          scopeId: session.scopeId,
          user: ctx.from,
          config: session.config,
        });
        if (xpRes?.leveledUp) {
          await replyTelegram(ctx, t('leveling.levelUp', {
            user: displayUserName(ctx.from),
            level: xpRes.level,
          }));
          return { handled: true, action: 'level_up' };
        }
      }

      return { handled: false, reason: 'not_command' };
    } catch (err) {
      logger.error('Telegram message pipeline error:', err);
      return { handled: false, error: err };
    }
  });
}

export async function handleTelegramCallbackQuery(ctx, { commandsSource = TELEGRAM_COMMANDS } = {}) {
  if (!ctx?.chat) return { handled: false };
  noteTelegramChat(ctx);
  const session = await createTelegramSession(ctx);
  return runTelegramInScope(session, async () => {
    try {
      if ((ctx.callbackQuery?.data || '').startsWith('tgdc:')) {
        await handleTelegramDashboardCallback(ctx, session, commandsSource);
        return { handled: true };
      }
      if ((ctx.callbackQuery?.data || '').startsWith('tgh:')) {
        await handleTelegramHelpCallback(ctx, session, commandsSource);
        return { handled: true };
      }
      return { handled: false };
    } catch (err) {
      logger.error('Telegram callback handling failed:', err);
      await ctx.answerCallbackQuery({ text: 'Something went wrong processing that button.', show_alert: false }).catch(() => {});
      return { handled: true, error: err };
    }
  });
}

export async function handleTelegramMemberJoin(ctx) {
  if (!ctx?.chat) return;
  noteTelegramChat(ctx);
  const session = await createTelegramSession(ctx);
  return runTelegramInScope(session, async () => {
    const cfg = session.config;
    if (cfg.welcomeEnabled === false) return;

    let chatTitle = ctx.chat.title || 'this group';
    let memberCount = null;
    try {
      memberCount = await ctx.api.getChatMemberCount(ctx.chat.id);
    } catch { /* ignore */ }

    const targetChat = cfg.welcomeChannel && /^-?\d+$/.test(String(cfg.welcomeChannel))
      ? String(cfg.welcomeChannel)
      : ctx.chat.id;

    for (const member of ctx.message.new_chat_members || []) {
      if (member.is_bot) continue;
      const vars = {
        user: displayUserName(member),
        userId: String(member.id),
        username: member.username || '',
        server: chatTitle,
        memberCount: memberCount ?? '',
        brand: getBrandingForConfig(cfg).name,
      };
      const template = cfg.welcomeMessage ? String(cfg.welcomeMessage) : resolveText('welcome.message', {}, cfg);
      const raw = interpolate(template, vars);
      try {
        await replyTelegramToChat(ctx, targetChat, raw, ctx.chat.id);
      } catch (err) {
        logger.debug('Failed to send Telegram welcome message:', err.message);
      }
    }
  });
}

export async function handleTelegramMemberLeave(ctx) {
  if (!ctx?.chat) return;
  noteTelegramChat(ctx);
  const member = ctx.message?.left_chat_member;
  if (!member || member.is_bot) return;
  const session = await createTelegramSession(ctx);
  return runTelegramInScope(session, async () => {
    const cfg = session.config;
    if (cfg.goodbyeEnabled === false) return;
    const vars = {
      user: displayUserName(member),
      userId: String(member.id),
      username: member.username || '',
      server: ctx.chat.title || 'this group',
      memberCount: '',
      brand: getBrandingForConfig(cfg).name,
    };
    const template = cfg.goodbyeMessage ? String(cfg.goodbyeMessage) : resolveText('goodbye.message', {}, cfg);
    const raw = interpolate(template, vars);
    await replyTelegram(ctx, raw).catch(() => {});
  });
}

async function replyTelegramToChat(ctx, chatId, text, fallbackChatId) {
  const { toTelegramHtml } = await import('./context.js');
  const html = toTelegramHtml(text);
  try {
    if (String(chatId) !== String(fallbackChatId) && ctx.api?.sendMessage) {
      return await ctx.api.sendMessage(chatId, html, { parse_mode: 'HTML' });
    }
    return await ctx.reply(html, { parse_mode: 'HTML' });
  } catch {
    return ctx.reply(String(text).slice(0, 4096)).catch(() => null);
  }
}

/**
 * Register all Xuno handlers onto a grammy Bot instance.
 */
export function registerTelegramHandlers(bot, options = {}) {
  const commandsSource = options.commandsSource || TELEGRAM_COMMANDS;

  bot.on('message:text', async (ctx, next) => {
    await handleTelegramTextMessage(ctx, { commandsSource, bot });
  });

  bot.on('message:new_chat_members', async (ctx, next) => {
    await handleTelegramMemberJoin(ctx);
  });

  bot.on('message:left_chat_member', async (ctx, next) => {
    await handleTelegramMemberLeave(ctx);
  });

  bot.callbackQuery(/^tgdc:/, async (ctx) => {
    await handleTelegramCallbackQuery(ctx, { commandsSource });
  });

  bot.callbackQuery(/^tgh:/, async (ctx) => {
    await handleTelegramCallbackQuery(ctx, { commandsSource });
  });

  bot.on('callback_query:data', async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
  });

  bot.catch((err) => {
    logger.error('Unhandled grammy error:', err?.error || err);
  });

  return bot;
}

export default registerTelegramHandlers;
