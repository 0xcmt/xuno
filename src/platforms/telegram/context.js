import { getScopeConfig, normalizeScopeConfig } from '../../core/scopeConfig.js';
import { runInScope } from '../../core/context.js';
import { matchPrefixCommand, splitArgs } from '../../core/prefixes.js';
import { botConfig, isBotOwner as isDiscordOwnerConfig } from '../../config/bot.js';
import { logger } from '../../utils/logger.js';

const ADMIN_CACHE_TTL_MS = 60 * 1000;
const adminCache = new Map(); // `${chatId}:${userId}` -> { status, expiresAt }
const recentChatUsers = new Map(); // chatId -> Map<userId, userObj>
export const knownTelegramChats = new Map(); // chatId -> { title, username, type, lastSeen }

export function getTelegramOwnerIds() {
  const ids = new Set();
  for (const envKey of ['TELEGRAM_OWNER_IDS', 'OWNER_IDS']) {
    const raw = process.env[envKey];
    if (!raw) continue;
    for (const part of String(raw).split(/[,\s]+/)) {
      const clean = part.trim();
      if (clean) ids.add(clean);
    }
  }
  for (const owner of botConfig?.commands?.owners || []) {
    if (owner) ids.add(String(owner).trim());
  }
  return [...ids].filter(Boolean);
}

export function isTelegramBotOwner(userId) {
  if (!userId) return false;
  const id = String(userId);
  return getTelegramOwnerIds().includes(id) || isDiscordOwnerConfig(id);
}

export function noteTelegramChat(ctx) {
  const chat = ctx?.chat;
  if (!chat?.id) return;
  const id = String(chat.id);
  knownTelegramChats.set(id, {
    title: chat.title || (chat.first_name ? `${chat.first_name}` : id),
    username: chat.username || null,
    type: chat.type,
    lastSeen: Date.now(),
  });
  if (knownTelegramChats.size > 2000) {
    const oldest = knownTelegramChats.keys().next().value;
    knownTelegramChats.delete(oldest);
  }

  const from = ctx?.from || ctx?.message?.from || ctx?.update?.message?.from;
  if (from?.id) {
    if (!recentChatUsers.has(id)) recentChatUsers.set(id, new Map());
    const map = recentChatUsers.get(id);
    map.set(String(from.id), from);
    if (map.size > 500) {
      map.delete(map.keys().next().value);
    }
  }
}

export async function getChatMemberStatus(ctx, userId, { fresh = false } = {}) {
  const chatId = ctx?.chat?.id;
  if (!chatId || !userId || !ctx?.api?.getChatMember) return 'member';
  const cacheKey = `${chatId}:${userId}`;
  const cached = adminCache.get(cacheKey);
  if (!fresh && cached && cached.expiresAt > Date.now()) return cached.status;

  try {
    const member = await ctx.api.getChatMember(chatId, Number(userId) || userId);
    const status = member?.status || 'member';
    adminCache.set(cacheKey, { status, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS });
    return status;
  } catch {
    return 'member';
  }
}

/**
 * Load scope config + lazily-computed permissions for a Telegram update.
 * `storageScopeId` (`tg_<chatId>`) is safe for DB keys that embed guild IDs (warnings, etc.).
 */
export async function createTelegramSession(ctx) {
  const chatId = String(ctx.chat?.id || '0');
  let config;
  try {
    config = await getScopeConfig('telegram', chatId);
  } catch (err) {
    logger.debug('Falling back to default scope config for Telegram chat:', err.message);
    config = normalizeScopeConfig({});
  }

  const userId = String(ctx.from?.id || ctx.message?.from?.id || '');
  const session = {
    platform: 'telegram',
    scopeId: chatId,
    storageScopeId: `tg_${chatId}`,
    userId,
    channelId: String(ctx.message?.message_thread_id ? `${chatId}:${ctx.message.message_thread_id}` : chatId),
    config,
    botUsername: ctx.me?.username || ctx.botInfo?.username || null,
    botId: ctx.me?.id || ctx.botInfo?.id || null,
    perms: null,
  };

  session.loadPerms = async () => {
    if (session.perms) return session.perms;
    const botOwner = isTelegramBotOwner(userId);
    let status = 'member';
    if (ctx.chat && ctx.chat.type !== 'private' && userId) {
      status = await getChatMemberStatus(ctx, userId);
    }
    const isCreator = status === 'creator';
    const isChatAdmin = isCreator || status === 'administrator';
    const extraMods = String(session.config.modRole || '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    session.perms = {
      isBotOwner: botOwner,
      isCreator,
      isAdmin: botOwner || isCreator || isChatAdmin,
      isModerator: botOwner || isCreator || isChatAdmin || extraMods.includes(userId),
      canManageDashboard: botOwner || isCreator || isChatAdmin,
    };
    return session.perms;
  };

  return session;
}

export function runTelegramInScope(session, fn) {
  return runInScope({
    platform: 'telegram',
    guildId: session.storageScopeId,
    scopeId: session.scopeId,
    userId: session.userId || null,
    channelId: session.channelId,
    config: session.config,
  }, fn);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Convert bot messages (which use **bold** and `code` markup) to safe Telegram HTML.
 * Escapes user content FIRST so nobody can inject HTML tags via reasons/names.
 */
export function toTelegramHtml(text) {
  const codeSpans = [];
  let s = String(text ?? '').replace(/`([^`\n]+)`/g, (_, inner) => {
    codeSpans.push(`<code>${escapeHtml(inner)}</code>`);
    return `\u0000CODE${codeSpans.length - 1}\u0000`;
  });
  s = escapeHtml(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)] || '');
  return s;
}

export async function replyTelegram(ctx, text, extra = {}) {
  const { rawHtml = false, ...rest } = extra;
  const html = rawHtml ? String(text) : toTelegramHtml(text);
  const payload = {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...rest,
  };
  try {
    return await ctx.reply(html, payload);
  } catch (err) {
    const msg = String(err?.message || err?.description || '');
    if (msg.includes('parse') || msg.includes('entities')) {
      return ctx.reply(String(text).slice(0, 4096), { ...rest, parse_mode: undefined }).catch(() => null);
    }
    logger.debug('Telegram reply failed:', msg);
    return null;
  }
}

export async function safeEditTelegram(ctx, text, extra = {}) {
  const { rawHtml = false, ...rest } = extra;
  const html = rawHtml ? String(text) : toTelegramHtml(text);
  try {
    if (ctx.editMessageText) {
      return await ctx.editMessageText(html, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...rest,
      });
    }
  } catch (err) {
    const msg = String(err?.description || err?.message || '');
    if (msg.includes('message is not modified')) return null;
    if (msg.includes('parse') || msg.includes('entities')) {
      if (ctx.editMessageText) {
        try {
          return await ctx.editMessageText(String(text).slice(0, 4096), { ...rest });
        } catch { /* fall through */ }
      }
    }
  }
  return replyTelegram(ctx, text, { rawHtml, ...rest });
}

/**
 * Parse durations like 30s, 10m, 2h, 1d, 1w, or 1h30m. Bare numbers = minutes.
 * Returns seconds (0 if unparseable).
 */
export function parseDurationSeconds(input) {
  const str = String(input || '').trim().toLowerCase();
  if (!str) return 0;
  if (/^\d+(\.\d+)?$/.test(str)) return Math.round(Number(str) * 60);

  const re = /(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)/g;
  let total = 0;
  let matched = 0;
  let match;
  while ((match = re.exec(str)) !== null) {
    const n = Number(match[1]);
    const unit = match[2][0];
    const mult = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : unit === 'd' ? 86400 : 604800;
    total += n * mult;
    matched++;
  }
  return matched ? Math.round(total) : 0;
}

export function formatDurationShort(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60) ? ` ${Math.floor((s % 3600) / 60)}m` : ''}`;
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600) ? ` ${Math.floor((s % 86400) / 3600)}h` : ''}`;
}

export function displayUserName(user) {
  if (!user) return 'Unknown';
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || `User ${user.id}`;
  return String(name).slice(0, 80);
}

/**
 * Resolve moderation target from reply or first argument (numeric ID, @username, or <id>).
 * Returns { targetId, targetName, restArgs } or { error }.
 */
export async function resolveTargetUser(ctx, args = []) {
  const replied = ctx?.message?.reply_to_message?.from;
  if (replied && !replied.is_bot) {
    return {
      targetId: String(replied.id),
      targetUser: replied,
      targetName: displayUserName(replied),
      restArgs: args,
    };
  }

  const first = String(args[0] || '').trim();
  if (!first) {
    return { error: 'Reply to a user\'s message or provide their numeric user ID (or @username if they are in this chat).' };
  }

  const clean = first.replace(/^@/, '');
  const restArgs = args.slice(1);
  if (/^-?\d{4,}$/.test(clean)) {
    return { targetId: clean, targetUser: null, targetName: `User ${clean}`, restArgs };
  }

  const chatId = String(ctx.chat.id);
  const recent = recentChatUsers.get(chatId);
  if (recent) {
    for (const u of recent.values()) {
      if (u.username && u.username.toLowerCase() === clean.toLowerCase()) {
        return { targetId: String(u.id), targetUser: u, targetName: displayUserName(u), restArgs };
      }
    }
  }

  if (ctx.api?.getChatAdministrators) {
    try {
      const admins = await ctx.api.getChatAdministrators(ctx.chat.id);
      for (const m of admins) {
        if (m.user?.username && m.user.username.toLowerCase() === clean.toLowerCase()) {
          return { targetId: String(m.user.id), targetUser: m.user, targetName: displayUserName(m.user), restArgs };
        }
      }
    } catch { /* ignore */ }
  }

  return { error: `Could not find user "${clean}" in recent chat activity. Reply to their message or use their numeric user ID.` };
}

/**
 * Parse an incoming Telegram message into a command invocation (or null if not a command).
 */
export function parseTelegramCommand(ctx, config) {
  const message = ctx.message;
  const raw = message?.text || message?.caption || '';
  if (!raw || typeof raw !== 'string') return null;

  const botUsername = ctx.me?.username || ctx.botInfo?.username || null;
  if (raw.startsWith('/')) {
    const m = raw.match(/^\/([a-zA-Z0-9_-]{1,64})(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/);
    if (!m) return null;
    if (m[2] && botUsername && m[2].toLowerCase() !== botUsername.toLowerCase()) {
      return null; // Meant for a different bot in the group
    }
    const argsString = (m[3] || '').trim();
    return {
      source: 'slash',
      invokedName: m[1].toLowerCase(),
      argsString,
      args: splitArgs(argsString),
      matchedPrefix: '/',
    };
  }

  // Bot username mention prefix (e.g. "@MyBot ping")
  if (botUsername && raw.toLowerCase().startsWith(`@${botUsername.toLowerCase()}`)) {
    const rest = raw.slice(botUsername.length + 1).trimStart();
    if (rest) {
      const spaceIdx = rest.search(/\s/);
      const invoked = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toLowerCase();
      const argsString = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
      return { source: 'mention', invokedName: invoked, argsString, args: splitArgs(argsString), matchedPrefix: `@${botUsername} ` };
    }
  }

  const parsed = matchPrefixCommand(raw, config, null);
  if (!parsed) return null;
  return {
    source: 'prefix',
    invokedName: parsed.commandName,
    argsString: parsed.argsString,
    args: parsed.args,
    matchedPrefix: parsed.matchedPrefix,
  };
}
