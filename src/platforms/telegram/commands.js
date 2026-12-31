import crypto from 'node:crypto';

import { evaluateMathExpression } from '../../utils/safeMathParser.js';
import { getFromDb, setInDb } from '../../utils/database/wrapper.js';
import { WarningService } from '../../services/moderation/warningService.js';
import { resolveText } from '../../core/textCatalog.js';
import {
  setScopePrefixes,
  addScopePrefix,
  removeScopePrefix,
  setScopeText,
  resetScopeText,
  updateScopeBranding,
  updateScopeCommand,
  resetScopeCommand,
  setScopeCommandEnabled,
} from '../../core/scopeConfig.js';
import { getPrefixesForConfig } from '../../core/prefixes.js';
import { awardMessageXp, getUserRank, getTopUsers, addXpToUser } from '../../core/leveling.js';
import {
  replyTelegram,
  escapeHtml,
  parseDurationSeconds,
  formatDurationShort,
  resolveTargetUser,
  displayUserName,
  knownTelegramChats,
} from './context.js';
import { openTelegramDashboard } from './dashboard.js';
import { getBrandingForConfig } from '../../core/branding.js';

const t = (key, vars, session) => resolveText(key, vars, session?.config || {});

async function safeReply(ctx, key, vars, session, extra = {}) {
  return replyTelegram(ctx, t(key, vars, session), extra);
}

function cleanUsername(user) {
  return user?.username ? `@${user.username}` : displayUserName(user);
}

const MUTE_PERMISSIONS = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_videos_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
  can_change_info: false,
  can_invite_users: false,
  can_pin_messages: false,
};

const UNMUTE_PERMISSIONS = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_videos_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_invite_users: true,
};

function extractDurationAndReason(tokens) {
  const rest = [...tokens];
  let durationSec = 0;
  const idx = rest.findIndex((tok) => /^\d+(\.\d+)?(s|sec|m|min|h|hr|d|day|w|week)s?$/i.test(tok));
  if (idx !== -1) {
    durationSec = parseDurationSeconds(rest[idx]);
    rest.splice(idx, 1);
  }
  return { durationSec, reasonTokens: rest };
}

async function assertModeratable(ctx, session, targetId, actionLabel) {
  try {
    const member = await ctx.api.getChatMember(ctx.chat.id, Number(targetId));
    if (member?.status === 'creator') {
      return { ok: false, message: 'Cannot ' + actionLabel + ' the group owner.' };
    }
    if (member?.status === 'administrator' && !session.perms?.isBotOwner) {
      // Allow bot owners to bypass; otherwise avoid trying to moderate fellow admins
      return { ok: false, message: `Cannot ${actionLabel} another chat administrator.` };
    }
  } catch { /* getChatMember can fail if user left; proceed and let Telegram decide */ }
  return { ok: true };
}

function formatUptime(ms) {
  const totalSec = Math.floor(ms / 1000);
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return [d ? `${d}d` : '', h ? `${h}h` : '', m ? `${m}m` : '', `${s}s`].filter(Boolean).join(' ');
}

function todoKey(userId) {
  return `temp:tgtodo:${userId}`;
}

export const TELEGRAM_COMMANDS = [
  // ---------------- Core ----------------
  {
    name: 'start',
    description: 'Start Xuno and see how to get help or open the Control Center.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const brand = getBrandingForConfig(session.config);
      const prefixes = getPrefixesForConfig(session.config);
      const text = [
        `👋 <b>Welcome to ${escapeHtml(brand.name)}!</b>`,
        '',
        escapeHtml(brand.tagline || t('brand.tagline', {}, session)),
        '',
        `• Prefix commands: ${prefixes.map((p) => `<code>${escapeHtml(p)}</code>`).join(' ')} (e.g. <code>${escapeHtml(prefixes[0])}help</code>)`,
        '• Slash commands: <code>/help</code>, <code>/dashboard</code>',
        '• Admins: open the <b>Control Center</b> to rename commands, set aliases, access levels, prefixes, colors, and every bot message.',
      ].join('\n');
      await replyTelegram(ctx, text, {
        rawHtml: true,
        reply_markup: {
          inline_keyboard: [[
            { text: 'Help & Commands', callback_data: 'tgh:1' },
            { text: 'Control Center', callback_data: 'tgdc:nav:home' },
          ]],
        },
      });
    },
  },
  {
    name: 'help',
    aliases: ['commands', 'cmds'],
    description: 'Show all enabled commands with their current names, aliases, and prefixes.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session, commandsSource) {
      const { renderTelegramHelp } = await import('./dashboard.js');
      const page = Number(args[0]) || 1;
      const filter = args[0] && !Number(args[0]) ? args.join(' ') : null;
      const help = renderTelegramHelp(page, session, commandsSource, filter);
      await replyTelegram(ctx, help.text, { rawHtml: true, ...help.payload });
    },
  },
  {
    name: 'dashboard',
    aliases: ['rc', 'panel', 'control'],
    description: 'Open the Xuno Control Center to customize prefixes, branding, commands, access, and texts.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session, commandsSource) {
      await openTelegramDashboard(ctx, session, commandsSource, { section: 'home' });
    },
  },
  {
    name: 'cancel',
    aliases: ['abort'],
    description: 'Cancel a pending dashboard input prompt.',
    category: 'Core',
    cooldown: 1,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const { getPendingPrompt, clearPendingPrompt } = await import('./dashboard.js');
      const pending = getPendingPrompt(session.scopeId, session.userId);
      clearPendingPrompt(session.scopeId, session.userId);
      await replyTelegram(ctx, pending ? 'Cancelled pending dashboard input.' : 'There is no pending input to cancel.');
    },
  },
  {
    name: 'ping',
    description: 'Check bot latency and Telegram API responsiveness.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const start = Date.now();
      const apiStart = Date.now();
      try { await ctx.api.getMe(); } catch { /* ignore */ }
      const apiPing = Date.now() - apiStart;
      const ping = Date.now() - start;
      await safeReply(ctx, 'ping.message', { ping, apiPing }, session);
    },
  },
  {
    name: 'stats',
    description: 'Show bot statistics across platforms and runtime memory.',
    category: 'Core',
    cooldown: 5,
    permissionLevel: 'everyone',
    async execute(ctx, args, session, commandsSource) {
      const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
      const descriptors = Object.keys(commandsSource || {}).length || (Array.isArray(commandsSource) ? commandsSource.length : 0);
      const statsText = t('stats.message', {
        guilds: knownTelegramChats.size,
        users: 'many',
        commands: descriptors || 40,
        memory: memMb,
      }, session);
      await replyTelegram(ctx, [
        `<b>${escapeHtml(t('stats.title', { brand: getBrandingForConfig(session.config).name }, session))}</b>`,
        toSafeStatLine(statsText),
        `Telegram chats seen: <b>${knownTelegramChats.size}</b> • Uptime: <b>${formatUptime(process.uptime() * 1000)}</b>`,
      ].join('\n'), { rawHtml: true });
    },
  },
  {
    name: 'uptime',
    description: 'Show how long the bot has been running.',
    category: 'Core',
    cooldown: 5,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      await safeReply(ctx, 'uptime.message', { uptime: formatUptime(process.uptime() * 1000), brand: getBrandingForConfig(session.config).name }, session);
    },
  },

  // ---------------- Moderation ----------------
  {
    name: 'ban',
    description: 'Ban a user (reply to them or pass ID/@username, optional duration like 1h).',
    category: 'Moderation',
    cooldown: 2,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'ban <reply|id|@user> [duration] [reason]',
    async execute(ctx, args, session) {
      const target = await resolveTargetUser(ctx, args);
      if (target.error) return replyTelegram(ctx, target.error);
      const check = await assertModeratable(ctx, session, target.targetId, 'ban');
      if (!check.ok) return replyTelegram(ctx, check.message);

      const { durationSec, reasonTokens } = extractDurationAndReason(target.restArgs);
      const reason = reasonTokens.join(' ') || t('moderation.reasonDefault', {}, session);
      const untilDate = durationSec > 0 ? Math.floor(Date.now() / 1000) + Math.min(durationSec, 365 * 86400) : undefined;

      try {
        await ctx.api.banChatMember(ctx.chat.id, Number(target.targetId), untilDate ? { until_date: untilDate } : {});
      } catch {
        return safeReply(ctx, 'moderation.cannotModerate', { target: target.targetName }, session);
      }

      await ctx.api.sendMessage(Number(target.targetId), t('moderation.banDm', { server: ctx.chat.title || 'the group', reason }, session)).catch(() => {});
      await safeReply(ctx, 'moderation.banSuccess', { target: target.targetName, reason: untilDate ? `${reason} (for ${formatDurationShort(durationSec)})` : reason }, session);
    },
  },
  {
    name: 'unban',
    description: 'Unban a user by ID or reply.',
    category: 'Moderation',
    cooldown: 2,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'unban <id|reply> [reason]',
    async execute(ctx, args, session) {
      const target = await resolveTargetUser(ctx, args);
      if (target.error) return replyTelegram(ctx, target.error);
      const reason = target.restArgs.join(' ') || t('moderation.reasonDefault', {}, session);
      try {
        await ctx.api.unbanChatMember(ctx.chat.id, Number(target.targetId), { only_if_banned: true });
      } catch {
        return safeReply(ctx, 'moderation.cannotModerate', { target: target.targetName }, session);
      }
      await safeReply(ctx, 'moderation.unbanSuccess', { target: target.targetName, reason }, session);
    },
  },
  {
    name: 'kick',
    description: 'Kick a user from the group (they can rejoin with an invite link).',
    category: 'Moderation',
    cooldown: 2,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'kick <reply|id|@user> [reason]',
    async execute(ctx, args, session) {
      const target = await resolveTargetUser(ctx, args);
      if (target.error) return replyTelegram(ctx, target.error);
      const check = await assertModeratable(ctx, session, target.targetId, 'kick');
      if (!check.ok) return replyTelegram(ctx, check.message);

      const reason = target.restArgs.join(' ') || t('moderation.reasonDefault', {}, session);
      try {
        await ctx.api.banChatMember(ctx.chat.id, Number(target.targetId), {});
        await ctx.api.unbanChatMember(ctx.chat.id, Number(target.targetId), { only_if_banned: true });
      } catch {
        return safeReply(ctx, 'moderation.cannotModerate', { target: target.targetName }, session);
      }
      await ctx.api.sendMessage(Number(target.targetId), t('moderation.kickDm', { server: ctx.chat.title || 'the group', reason }, session)).catch(() => {});
      await safeReply(ctx, 'moderation.kickSuccess', { target: target.targetName, reason }, session);
    },
  },
  {
    name: 'mute',
    aliases: ['timeout', 'restrict'],
    description: 'Restrict a user from sending messages (default 1h, supports 10m, 2h, 1d).',
    category: 'Moderation',
    cooldown: 2,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'mute <reply|id|@user> [duration] [reason]',
    async execute(ctx, args, session) {
      const target = await resolveTargetUser(ctx, args);
      if (target.error) return replyTelegram(ctx, target.error);
      const check = await assertModeratable(ctx, session, target.targetId, 'mute');
      if (!check.ok) return replyTelegram(ctx, check.message);

      const { durationSec, reasonTokens } = extractDurationAndReason(target.restArgs);
      const dur = durationSec > 0 ? Math.min(durationSec, 30 * 86400) : 3600;
      const reason = reasonTokens.join(' ') || t('moderation.reasonDefault', {}, session);
      const untilDate = Math.floor(Date.now() / 1000) + dur;

      try {
        await ctx.api.restrictChatMember(ctx.chat.id, Number(target.targetId), MUTE_PERMISSIONS, { until_date: untilDate });
      } catch {
        return safeReply(ctx, 'moderation.cannotModerate', { target: target.targetName }, session);
      }
      await safeReply(ctx, 'moderation.muteSuccess', { target: target.targetName, duration: formatDurationShort(dur), reason }, session);
    },
  },
  {
    name: 'unmute',
    aliases: ['unrestrict'],
    description: 'Restore messaging permissions for a muted user.',
    category: 'Moderation',
    cooldown: 2,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'unmute <reply|id|@user>',
    async execute(ctx, args, session) {
      const target = await resolveTargetUser(ctx, args);
      if (target.error) return replyTelegram(ctx, target.error);
      try {
        await ctx.api.restrictChatMember(ctx.chat.id, Number(target.targetId), UNMUTE_PERMISSIONS, {});
      } catch {
        return safeReply(ctx, 'moderation.cannotModerate', { target: target.targetName }, session);
      }
      await safeReply(ctx, 'moderation.unmuteSuccess', { target: target.targetName }, session);
    },
  },
  {
    name: 'warn',
    description: 'Add a warning to a user.',
    category: 'Moderation',
    cooldown: 2,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'warn <reply|id|@user> [reason]',
    async execute(ctx, args, session) {
      const target = await resolveTargetUser(ctx, args);
      if (target.error) return replyTelegram(ctx, target.error);
      const reason = target.restArgs.join(' ') || t('moderation.reasonDefault', {}, session);
      const res = await WarningService.addWarning({
        guildId: session.storageScopeId,
        userId: target.targetId,
        moderatorId: session.userId,
        reason,
      });
      await ctx.api.sendMessage(Number(target.targetId), t('moderation.warnDm', { server: ctx.chat.title || 'the group', reason }, session)).catch(() => {});
      await safeReply(ctx, 'moderation.warnSuccess', { target: target.targetName, count: res.totalCount, reason }, session);
    },
  },
  {
    name: 'warns',
    aliases: ['warnings'],
    description: 'View active warnings for yourself or another user.',
    category: 'Moderation',
    cooldown: 3,
    permissionLevel: 'everyone',
    guildOnly: true,
    async execute(ctx, args, session) {
      let targetId = session.userId;
      let targetName = cleanUsername(ctx.from);
      if (args.length || ctx.message?.reply_to_message?.from) {
        const target = await resolveTargetUser(ctx, args);
        if (target.error) return replyTelegram(ctx, target.error);
        targetId = target.targetId;
        targetName = target.targetName;
      }
      const warnings = await WarningService.getWarnings(session.storageScopeId, targetId);
      if (!warnings.length) return safeReply(ctx, 'moderation.noWarnings', { target: targetName }, session);

      const lines = warnings.slice(0, 20).map((w) =>
        `#${w.id} — ${w.reason || 'No reason'} (${new Date(w.timestamp || Date.now()).toISOString().slice(0, 10)})`,
      );
      await replyTelegram(ctx, `<b>Warnings for ${escapeHtml(targetName)} (${warnings.length}):</b>\n<pre>${escapeHtml(lines.join('\n'))}</pre>`, { rawHtml: true });
    },
  },
  {
    name: 'delwarn',
    aliases: ['removewarn', 'clearwarns'],
    description: 'Remove a specific warning ID or clear all warnings for a user (admin).',
    category: 'Moderation',
    cooldown: 3,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'delwarn <reply|id|@user> <warningId|all>',
    async execute(ctx, args, session) {
      const target = await resolveTargetUser(ctx, args);
      if (target.error) return replyTelegram(ctx, target.error);
      const token = String(target.restArgs[0] || 'all').toLowerCase();
      if (token === 'all') {
        await WarningService.clearWarnings(session.storageScopeId, target.targetId);
        return replyTelegram(ctx, `Cleared all warnings for ${target.targetName}.`);
      }
      const warnId = Number(token.replace(/^#/, ''));
      if (!Number.isFinite(warnId)) return replyTelegram(ctx, 'Usage: `delwarn <target> <warningId|all>`');
      try {
        await WarningService.removeWarning(session.storageScopeId, target.targetId, warnId);
        await replyTelegram(ctx, `Removed warning #${warnId} for ${target.targetName}.`);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Could not remove warning.');
      }
    },
  },
  {
    name: 'purge',
    aliases: ['clear', 'clean'],
    description: 'Delete recent messages (1–100) or messages starting from a reply.',
    category: 'Moderation',
    cooldown: 3,
    permissionLevel: 'moderator',
    guildOnly: true,
    usage: 'purge [count]',
    async execute(ctx, args, session) {
      const chatId = ctx.chat.id;
      const currentId = ctx.message?.message_id;
      const repliedId = ctx.message?.reply_to_message?.message_id;
      let count = Math.min(100, Math.max(1, Number.parseInt(args[0], 10) || 10));
      let ids = [];

      if (repliedId && !args[0]) {
        // Delete from replied message up to current message (capped at 100)
        const start = Math.min(repliedId, currentId);
        const end = Math.min(currentId, start + 99);
        for (let id = end; id >= start; id--) ids.push(id);
        count = ids.length;
      } else {
        for (let id = currentId; id > currentId - count && id > 0; id--) ids.push(id);
      }

      let deleted = 0;
      for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100);
        try {
          await ctx.api.deleteMessages(chatId, batch);
          deleted += batch.length;
        } catch {
          for (const id of batch) {
            try {
              await ctx.api.deleteMessage(chatId, id);
              deleted += 1;
            } catch { /* older than 48h or already deleted */ }
          }
        }
      }

      const confirm = await safeReply(ctx, 'moderation.purgeSuccess', { count: deleted }, session);
      if (confirm?.message_id && ctx.api?.deleteMessage) {
        const timer = setTimeout(() => {
          ctx.api.deleteMessage(chatId, confirm.message_id).catch(() => {});
        }, 4000);
        timer.unref?.();
      }
    },
  },
  {
    name: 'lock',
    description: 'Lock the chat so only admins can send messages.',
    category: 'Moderation',
    cooldown: 3,
    permissionLevel: 'moderator',
    guildOnly: true,
    async execute(ctx, args, session) {
      try {
        await ctx.api.setChatPermissions(ctx.chat.id, MUTE_PERMISSIONS);
        await safeReply(ctx, 'moderation.lockSuccess', {}, session);
      } catch {
        await safeReply(ctx, 'messages.missingPermissions', {}, session);
      }
    },
  },
  {
    name: 'unlock',
    description: 'Unlock the chat so members can send messages again.',
    category: 'Moderation',
    cooldown: 3,
    permissionLevel: 'moderator',
    guildOnly: true,
    async execute(ctx, args, session) {
      try {
        await ctx.api.setChatPermissions(ctx.chat.id, UNMUTE_PERMISSIONS);
        await safeReply(ctx, 'moderation.unlockSuccess', {}, session);
      } catch {
        await safeReply(ctx, 'messages.missingPermissions', {}, session);
      }
    },
  },

  // ---------------- Leveling ----------------
  {
    name: 'rank',
    aliases: ['xp', 'level'],
    description: 'View your (or another member\'s) XP, level, and rank.',
    category: 'Leveling',
    cooldown: 3,
    permissionLevel: 'everyone',
    guildOnly: true,
    async execute(ctx, args, session) {
      let userId = session.userId;
      let username = cleanUsername(ctx.from);
      let display = cleanUsername(ctx.from);
      if (args.length || ctx.message?.reply_to_message?.from) {
        const target = await resolveTargetUser(ctx, args);
        if (!target.error) {
          userId = target.targetId;
          display = target.targetName;
          username = target.targetUser?.username || target.targetName;
        }
      }
      const { entry, rank } = await getUserRank('telegram', session.scopeId, userId, username);
      const text = [
        t('leveling.rankTitle', { userTag: display, rank }, session),
        t('leveling.rankBody', { level: entry.level, xp: entry.currentXp, xpNeeded: entry.xpNeeded, totalXp: entry.totalXp }, session),
      ].join('\n');
      await replyTelegram(ctx, text);
    },
  },
  {
    name: 'lb',
    aliases: ['top', 'leaderboard'],
    description: 'Show the top 10 most active members in this group.',
    category: 'Leveling',
    cooldown: 5,
    permissionLevel: 'everyone',
    guildOnly: true,
    async execute(ctx, args, session) {
      const top = await getTopUsers('telegram', session.scopeId, 10);
      if (!top.length) return replyTelegram(ctx, 'No XP recorded yet. Start chatting to earn XP!');
      const lines = top.map((u, i) => {
        const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
        return `${medal} ${u.username} — Level ${u.level} (${u.totalXp} XP)`;
      });
      await replyTelegram(ctx, `<b>${escapeHtml(t('leveling.leaderboardTitle', { server: ctx.chat.title || 'Group' }, session))}</b>\n\n${lines.map(escapeHtml).join('\n')}`, { rawHtml: true });
    },
  },
  {
    name: 'givexp',
    aliases: ['addxp'],
    description: 'Grant bonus XP to a user (admin).',
    category: 'Leveling',
    cooldown: 3,
    permissionLevel: 'admin',
    guildOnly: true,
    usage: 'givexp <amount> <reply|id|@user>',
    async execute(ctx, args, session) {
      const amount = Number(args[0]);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
        return replyTelegram(ctx, 'Usage: `givexp <amount> <reply|id|@user>` (amount 1–1000000)');
      }
      const target = await resolveTargetUser(ctx, args.slice(1));
      if (target.error) return replyTelegram(ctx, target.error);
      const res = await addXpToUser('telegram', session.scopeId, target.targetId, amount, target.targetName);
      await safeReply(ctx, 'leveling.gaveXp', { amount, target: target.targetName, totalXp: res.totalXp, level: res.level }, session);
    },
  },

  // ---------------- Utility & Tools ----------------
  {
    name: 'userinfo',
    aliases: ['id', 'whois', 'info'],
    description: 'Show Telegram user ID, username, and membership info.',
    category: 'Utility',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      let user = ctx.from;
      let targetId = session.userId;
      if (args.length || ctx.message?.reply_to_message?.from) {
        const target = await resolveTargetUser(ctx, args);
        if (target.error) return replyTelegram(ctx, target.error);
        targetId = target.targetId;
        user = target.targetUser || { id: Number(targetId), first_name: target.targetName };
      }

      let status = 'unknown';
      if (ctx.chat?.type !== 'private') {
        try {
          const member = await ctx.api.getChatMember(ctx.chat.id, Number(targetId));
          status = member?.status || 'unknown';
        } catch { /* ignore */ }
      }

      const text = [
        `<b>User Info</b>`,
        `Name: ${escapeHtml([user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.username || targetId)}`,
        user?.username ? `Username: @${escapeHtml(user.username)}` : null,
        `ID: <code>${escapeHtml(targetId)}</code>`,
        `Bot: ${user?.is_bot ? 'Yes' : 'No'}${user?.is_premium ? ' • Premium ✨' : ''}`,
        status !== 'unknown' ? `Chat status: <code>${escapeHtml(status)}</code>` : null,
        `Chat ID: <code>${escapeHtml(String(ctx.chat.id))}</code>`,
      ].filter(Boolean).join('\n');
      await replyTelegram(ctx, text, { rawHtml: true });
    },
  },
  {
    name: 'sinfo',
    aliases: ['chatinfo', 'groupinfo', 'serverinfo'],
    description: 'Show information about this Telegram group or chat.',
    category: 'Utility',
    cooldown: 5,
    permissionLevel: 'everyone',
    guildOnly: true,
    async execute(ctx, args, session) {
      let chat = ctx.chat;
      try { chat = (await ctx.api.getChat(ctx.chat.id)) || chat; } catch { /* use cached */ }
      let count = 'unknown';
      try { count = await ctx.api.getChatMemberCount(ctx.chat.id); } catch { /* ignore */ }
      const text = [
        `<b>${escapeHtml(chat.title || 'Chat')}</b>`,
        `ID: <code>${escapeHtml(String(chat.id))}</code>`,
        `Type: <code>${escapeHtml(chat.type)}</code>`,
        chat.username ? `Username: @${escapeHtml(chat.username)}` : null,
        `Members: <b>${escapeHtml(String(count))}</b>`,
        chat.description ? `\n${escapeHtml(String(chat.description).slice(0, 400))}` : null,
      ].filter(Boolean).join('\n');
      await replyTelegram(ctx, text, { rawHtml: true });
    },
  },
  {
    name: 'av',
    aliases: ['avatar', 'pfp'],
    description: 'Get a user\'s profile picture.',
    category: 'Utility',
    cooldown: 5,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      let targetId = session.userId;
      let name = cleanUsername(ctx.from);
      if (args.length || ctx.message?.reply_to_message?.from) {
        const target = await resolveTargetUser(ctx, args);
        if (!target.error) {
          targetId = target.targetId;
          name = target.targetName;
        }
      }
      try {
        const photos = await ctx.api.getUserProfilePhotos(Number(targetId), { limit: 1 });
        if (photos?.total_count > 0 && photos.photos?.[0]?.length) {
          const sizes = photos.photos[0];
          const best = sizes[sizes.length - 1];
          await ctx.api.sendPhoto(ctx.chat.id, best.file_id, { caption: `Avatar of ${name}`.slice(0, 200) });
          return;
        }
      } catch (err) {
        return replyTelegram(ctx, `Could not fetch avatar: ${err.description || err.message || 'privacy settings hide it'}.`);
      }
      await replyTelegram(ctx, `${name} has no visible profile photo.`);
    },
  },
  {
    name: 'todo',
    aliases: ['todos', 'task'],
    description: 'Personal to-do list: `todo add <task>`, `todo list`, `todo done <n>`, `todo clear`.',
    category: 'Utility',
    cooldown: 2,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const sub = String(args[0] || 'list').toLowerCase();
      const key = todoKey(session.userId);
      let items = await getFromDb(key, []);
      if (!Array.isArray(items)) items = [];

      if (sub === 'add') {
        const text = args.slice(1).join(' ').trim();
        if (!text) return replyTelegram(ctx, t('messages.missingArguments', { usage: 'todo add <task>' }, session.config));
        if (items.length >= 100) return replyTelegram(ctx, 'You already have 100 to-do items. Clear some first!');
        const item = { id: Date.now(), text: text.slice(0, 300), createdAt: Date.now() };
        items.push(item);
        await setInDb(key, items);
        return safeReply(ctx, 'todo.added', { id: items.length, text: item.text }, session);
      }

      if (sub === 'done' || sub === 'del' || sub === 'remove') {
        const n = Number.parseInt(args[1], 10);
        if (!Number.isInteger(n) || n < 1 || n > items.length) {
          return replyTelegram(ctx, `Invalid item number. You have ${items.length} item(s). Use \`todo list\` to see numbers.`);
        }
        const [removed] = items.splice(n - 1, 1);
        await setInDb(key, items);
        return safeReply(ctx, 'todo.removed', { id: removed.id }, session);
      }

      if (sub === 'clear') {
        await setInDb(key, []);
        return safeReply(ctx, 'todo.cleared', { count: items.length }, session);
      }

      if (!items.length) return safeReply(ctx, 'todo.empty', { prefix: getPrefixesForConfig(session.config)[0] }, session);
      const body = items.map((it, i) => `${i + 1}. ${it.text}`).join('\n');
      await replyTelegram(ctx, `<b>${escapeHtml(t('todo.listTitle', {}, session))}</b>\n<pre>${escapeHtml(body.slice(0, 3600))}</pre>`, { rawHtml: true });
    },
  },
  {
    name: 'poll',
    description: 'Create a native Telegram poll: `poll Question? | Option 1 | Option 2`.',
    category: 'Fun',
    cooldown: 5,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const raw = args.join(' ').trim();
      const usage = 'poll Question? | Option 1 | Option 2';
      if (!raw) return safeReply(ctx, 'messages.missingArguments', { usage }, session);

      let question = '';
      let options = [];
      if (raw.includes('|')) {
        const parts = raw.split('|').map((s) => s.trim()).filter(Boolean);
        question = parts[0] || '';
        options = parts.slice(1);
      } else if (raw.includes('"') || raw.includes("'")) {
        const parts = args;
        question = parts[0] || '';
        options = parts.slice(1);
      }

      if (!question || options.length < 2) return safeReply(ctx, 'messages.invalidArguments', { usage }, session);
      options = options.slice(0, 12).map((o) => o.slice(0, 100));

      try {
        await ctx.api.sendPoll(ctx.chat.id, question.slice(0, 300), options, {
          is_anonymous: false,
          reply_to_message_id: ctx.message?.message_id,
        });
      } catch (err) {
        await replyTelegram(ctx, `Could not create poll: ${err.description || err.message}`);
      }
    },
  },

  // ---------------- Fun & Math ----------------
  {
    name: 'flip',
    aliases: ['coinflip', 'coin'],
    description: 'Flip a fair coin.',
    category: 'Fun',
    cooldown: 2,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const heads = crypto.randomInt(0, 2) === 0;
      await safeReply(ctx, 'fun.flipResult', { result: heads ? t('fun.flipHeads', {}, session) : t('fun.flipTails', {}, session) }, session);
    },
  },
  {
    name: 'dice',
    aliases: ['diceroll'],
    description: 'Roll an animated Telegram dice (1–6).',
    category: 'Fun',
    cooldown: 2,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      await ctx.api.sendDice(ctx.chat.id, '🎲');
    },
  },
  {
    name: 'roll',
    description: 'Roll dice notation like `d20`, `2d6+3`, `4d6`, or `1-100`.',
    category: 'Fun',
    cooldown: 2,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const notation = (args.join(' ') || 'd20').trim().toLowerCase().replace(/\s+/g, '');
      const results = [];
      const parts = notation.split(/(?=[+-]\d*d)/).filter(Boolean);

      for (const part of parts.slice(0, 5)) {
        const m = part.match(/^([+-])?(\d*)d(\d+)([+-]\d+)?$/);
        if (!m) {
          const range = notation.match(/^(\d+)[-:](\d+)$/);
          if (range) {
            const lo = Math.min(Number(range[1]), Number(range[2]));
            const hi = Math.max(Number(range[1]), Number(range[2]));
            if (hi - lo > 1_000_000) return replyTelegram(ctx, 'Range too large.');
            const val = crypto.randomInt(lo, hi + 1);
            return safeReply(ctx, 'fun.rollResult', { notation, total: val, rolls: String(val) }, session);
          }
          return safeReply(ctx, 'messages.invalidArguments', { usage: 'roll <NdM[+K]>' }, session);
        }
        const sign = m[1] === '-' ? -1 : 1;
        const count = Math.min(20, Math.max(1, Number(m[2] || 1)));
        const sides = Math.min(1_000_000, Math.max(2, Number(m[3])));
        const mod = m[4] ? Number(m[4]) : 0;
        const rolls = [];
        for (let i = 0; i < count; i++) rolls.push(crypto.randomInt(1, sides + 1));
        const sum = sign * rolls.reduce((a, b) => a + b, 0) + mod;
        results.push({ sum, rolls, sides, count, mod });
      }

      const total = results.reduce((a, r) => a + r.sum, 0);
      const rollDetail = results.map((r) => `${r.rolls.join('+')}${r.mod ? (r.mod > 0 ? `+${r.mod}` : r.mod) : ''}`).join(', ');
      await safeReply(ctx, 'fun.rollResult', { notation, total, rolls: rollDetail }, session);
    },
  },
  {
    name: 'calc',
    aliases: ['math', 'calculate'],
    description: 'Evaluate a safe math expression (e.g. `(12+8)*4/2`, `sqrt(81)`).',
    category: 'Tools',
    cooldown: 2,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const expr = args.join(' ').trim();
      if (!expr) return safeReply(ctx, 'messages.missingArguments', { usage: 'calc <expression>' }, session);
      if (expr.length > 200) return replyTelegram(ctx, 'Expression is too long (max 200 characters).');
      try {
        const value = evaluateMathExpression(expr);
        const rounded = Math.round(value * 1e10) / 1e10;
        await safeReply(ctx, 'tools.calcResult', { result: String(rounded) }, session);
      } catch {
        await safeReply(ctx, 'messages.invalidArguments', { usage: 'calc <expression>' }, session);
      }
    },
  },
  {
    name: 'base',
    description: 'Base64 encode or decode text: `base encode hello` / `base decode aGVsbG8=`.',
    category: 'Tools',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const mode = String(args[0] || '').toLowerCase();
      let text = args.join(' ');
      if (mode === 'encode' || mode === 'e' || mode === 'decode' || mode === 'd') {
        text = args.slice(1).join(' ');
      }
      if (!text.trim()) return replyTelegram(ctx, 'Usage: `base encode <text>` or `base decode <base64>`');
      try {
        if (mode === 'decode' || mode === 'd') {
          const decoded = Buffer.from(text.replace(/\s+/g, ''), 'base64').toString('utf8');
          return replyTelegram(ctx, `<pre>${escapeHtml(decoded.slice(0, 3500))}</pre>`, { rawHtml: true });
        }
        const encoded = Buffer.from(text, 'utf8').toString('base64');
        return replyTelegram(ctx, `<pre>${escapeHtml(encoded)}</pre>`, { rawHtml: true });
      } catch {
        return replyTelegram(ctx, 'Invalid Base64 input.');
      }
    },
  },
  {
    name: 'hex',
    description: 'Hex encode or decode text: `hex encode hi` / `hex decode 6869`.',
    category: 'Tools',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const mode = String(args[0] || '').toLowerCase();
      let text = args.join(' ');
      let decode = false;
      if (mode === 'encode' || mode === 'e' || mode === 'decode' || mode === 'd') {
        text = args.slice(1).join(' ');
        decode = mode === 'decode' || mode === 'd';
      }
      if (!text.trim()) return replyTelegram(ctx, 'Usage: `hex encode <text>` or `hex decode <hex>`');
      try {
        if (decode) {
          const clean = text.replace(/^0x/i, '').replace(/\s+/g, '');
          if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) throw new Error('bad hex');
          const decoded = Buffer.from(clean, 'hex').toString('utf8');
          return replyTelegram(ctx, `<pre>${escapeHtml(decoded.slice(0, 3500))}</pre>`, { rawHtml: true });
        }
        return replyTelegram(ctx, `<pre>${escapeHtml(Buffer.from(text, 'utf8').toString('hex'))}</pre>`, { rawHtml: true });
      } catch {
        return replyTelegram(ctx, 'Invalid hex string.');
      }
    },
  },
  {
    name: 'pass',
    aliases: ['password'],
    description: 'Generate a strong random password (default 24 chars, max 64).',
    category: 'Tools',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const len = Math.min(64, Math.max(8, Number.parseInt(args[0], 10) || 24));
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*()-_=+';
      let out = '';
      for (let i = 0; i < len; i++) out += chars[crypto.randomInt(0, chars.length)];
      await replyTelegram(ctx, `<pre>${escapeHtml(out)}</pre>`, { rawHtml: true });
    },
  },
  {
    name: 'unix',
    aliases: ['timestamp'],
    description: 'Get current Unix timestamp or convert a Unix timestamp to UTC date.',
    category: 'Tools',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const input = args.join(' ').trim();
      if (!input) {
        const nowSec = Math.floor(Date.now() / 1000);
        return replyTelegram(ctx, `Current Unix time: <code>${nowSec}</code>\nUTC: ${escapeHtml(new Date().toISOString())}`, { rawHtml: true });
      }
      if (/^\d+$/.test(input)) {
        const n = Number(input);
        const ms = n > 1e11 ? n : n * 1000;
        const d = new Date(ms);
        if (Number.isNaN(d.getTime())) return replyTelegram(ctx, 'Invalid timestamp.');
        return replyTelegram(ctx, `<code>${Math.floor(d.getTime() / 1000)}</code> = ${escapeHtml(d.toISOString())}`, { rawHtml: true });
      }
      const ms = Date.parse(input);
      if (Number.isNaN(ms)) return replyTelegram(ctx, 'Could not parse date. Try `2026-12-31T12:00:00Z` or a Unix timestamp.');
      return replyTelegram(ctx, `<code>${Math.floor(ms / 1000)}</code> = ${escapeHtml(new Date(ms).toISOString())}`, { rawHtml: true });
    },
  },
  {
    name: 'time',
    description: 'Show current UTC date and time.',
    category: 'Tools',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const now = new Date();
      await replyTelegram(ctx, `🕒 <b>UTC Time:</b> ${escapeHtml(now.toISOString().replace('T', ' ').slice(0, 19))}\nUnix: <code>${Math.floor(now.getTime() / 1000)}</code>`, { rawHtml: true });
    },
  },

  // ---------------- Configuration (Admin text shortcuts) ----------------
  {
    name: 'prefixes',
    description: 'List active command prefixes for this chat.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'everyone',
    async execute(ctx, args, session) {
      const all = getPrefixesForConfig(session.config);
      await replyTelegram(ctx, `Active prefixes: ${all.map((p) => `\`${p}\``).join(' ')}`);
    },
  },
  {
    name: 'setprefix',
    description: 'Set primary prefix: `setprefix ?`',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const val = args[0];
      if (!val) return replyTelegram(ctx, 'Usage: `setprefix <prefix>` (1–10 non-space chars, not `/` or `<@`)');
      try {
        await setScopePrefixes('telegram', session.scopeId, { primary: val }, { actorId: session.userId, source: 'telegram_command' });
        await safeReply(ctx, 'config.prefixUpdated', { prefix: val }, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Invalid prefix.');
      }
    },
  },
  {
    name: 'addprefix',
    description: 'Add an extra prefix: `addprefix ?`',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const val = args[0];
      if (!val) return replyTelegram(ctx, 'Usage: `addprefix <prefix>`');
      try {
        const updated = await addScopePrefix('telegram', session.scopeId, val, { actorId: session.userId, source: 'telegram_command' });
        session.config = updated;
        await safeReply(ctx, 'config.prefixAdded', { prefix: val, prefixes: getPrefixesForConfig(updated).join(', ') }, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Could not add prefix.');
      }
    },
  },
  {
    name: 'removeprefix',
    description: 'Remove an extra prefix: `removeprefix ?`',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const val = args[0];
      if (!val) return replyTelegram(ctx, 'Usage: `removeprefix <prefix>`');
      try {
        const updated = await removeScopePrefix('telegram', session.scopeId, val, { actorId: session.userId, source: 'telegram_command' });
        session.config = updated;
        await safeReply(ctx, 'config.prefixRemoved', { prefix: val, prefixes: getPrefixesForConfig(updated).join(', ') }, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Could not remove prefix.');
      }
    },
  },
  {
    name: 'settext',
    description: 'Override a bot text: `settext messages.noPermission Nope!`',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const key = args[0];
      const value = args.slice(1).join(' ');
      if (!key || !value) return replyTelegram(ctx, 'Usage: `settext <key> <new text>` (use `resettext <key>` to reset)');
      try {
        await setScopeText('telegram', session.scopeId, key, value, { actorId: session.userId, source: 'telegram_command' });
        await safeReply(ctx, 'config.textUpdated', { key }, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Could not save text.');
      }
    },
  },
  {
    name: 'resettext',
    description: 'Reset a customized text back to default: `resettext messages.noPermission`',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const key = args[0];
      if (!key) return replyTelegram(ctx, 'Usage: `resettext <key>`');
      try {
        await resetScopeText('telegram', session.scopeId, key, { actorId: session.userId, source: 'telegram_command' });
        await safeReply(ctx, 'config.textReset', { key }, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Could not reset text.');
      }
    },
  },
  {
    name: 'setcolor',
    description: 'Set an embed color: `setcolor primary #ff5500`.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const colorKey = String(args[0] || '').toLowerCase();
      const hex = args[1];
      if (!colorKey || !hex) return replyTelegram(ctx, 'Usage: `setcolor <primary|secondary|success|error|warning|info> <#RRGGBB>`');
      try {
        await updateScopeBranding('telegram', session.scopeId, { colors: { [colorKey]: hex } }, { actorId: session.userId, source: 'telegram_command' });
        await safeReply(ctx, 'config.brandingUpdated', {}, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Invalid color.');
      }
    },
  },
  {
    name: 'setbrand',
    description: 'Set custom brand name shown in help, titles and footers.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const name = args.join(' ').trim();
      if (!name) return replyTelegram(ctx, 'Usage: `setbrand <name>` (or `setbrand reset`)');
      try {
        await updateScopeBranding('telegram', session.scopeId, { name: name.toLowerCase() === 'reset' ? null : name }, { actorId: session.userId, source: 'telegram_command' });
        await safeReply(ctx, 'config.brandingUpdated', {}, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Invalid brand name.');
      }
    },
  },
  {
    name: 'setfooter',
    description: 'Set custom footer text for bot embeds/messages.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const text = args.join(' ');
      if (!text) return replyTelegram(ctx, 'Usage: `setfooter <text>` (or `setfooter reset`)');
      try {
        await updateScopeBranding('telegram', session.scopeId, { footerText: text.toLowerCase() === 'reset' ? '' : text }, { actorId: session.userId, source: 'telegram_command' });
        await safeReply(ctx, 'config.brandingUpdated', {}, session);
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Invalid footer.');
      }
    },
  },
  {
    name: 'cmd',
    aliases: ['command', 'cmdconfig'],
    description: 'Manage a command: `cmd enable|disable|rename|alias|access|cooldown|desc|reset <target> [value]`.',
    category: 'Core',
    cooldown: 3,
    permissionLevel: 'admin',
    async execute(ctx, args, session) {
      const sub = String(args[0] || '').toLowerCase();
      const target = String(args[1] || '').toLowerCase();
      const val = args.slice(2).join(' ');
      const usage = 'cmd <enable|disable|rename|alias|access|cooldown|desc|reset> <command> [value]';
      if (!sub || !target) return safeReply(ctx, 'messages.missingArguments', { usage }, session);

      const meta = { actorId: session.userId, source: 'telegram_command' };
      const p = 'telegram';
      const s = session.scopeId;
      const commandsSource = TELEGRAM_COMMANDS;

      try {
        switch (sub) {
          case 'enable':
            await setScopeCommandEnabled(p, s, target, true, commandsSource, meta);
            return safeReply(ctx, 'config.commandEnabled', { command: target }, session);
          case 'disable':
            await setScopeCommandEnabled(p, s, target, false, commandsSource, meta);
            return safeReply(ctx, 'config.commandDisabled', { command: target }, session);
          case 'rename':
          case 'name':
            await updateScopeCommand(p, s, target, { name: !val || val === 'reset' ? null : val.toLowerCase() }, commandsSource, meta);
            return safeReply(ctx, 'config.commandUpdated', { command: target }, session);
          case 'alias':
          case 'aliases': {
            const aliases = val && val.toLowerCase() !== 'reset' && val.toLowerCase() !== 'none'
              ? val.split(/[,\s]+/).map((a) => a.trim().toLowerCase()).filter(Boolean)
              : [];
            await updateScopeCommand(p, s, target, { aliases }, commandsSource, meta);
            return safeReply(ctx, 'config.commandUpdated', { command: target }, session);
          }
          case 'access':
          case 'level':
          case 'permission':
            await updateScopeCommand(p, s, target, { permissionLevel: val.toLowerCase() }, commandsSource, meta);
            return safeReply(ctx, 'config.commandUpdated', { command: target }, session);
          case 'cooldown':
          case 'cd':
            await updateScopeCommand(p, s, target, { cooldown: !val || val === 'reset' ? null : Number(val) }, commandsSource, meta);
            return safeReply(ctx, 'config.commandUpdated', { command: target }, session);
          case 'desc':
          case 'description':
            await updateScopeCommand(p, s, target, { description: !val || val === 'reset' ? null : val }, commandsSource, meta);
            return safeReply(ctx, 'config.commandUpdated', { command: target }, session);
          case 'reset':
            await resetScopeCommand(p, s, target, commandsSource, meta);
            return safeReply(ctx, 'config.commandReset', { command: target }, session);
          default:
            return safeReply(ctx, 'messages.invalidArguments', { usage }, session);
        }
      } catch (err) {
        await replyTelegram(ctx, err.userMessage || err.message || 'Could not update command.');
      }
    },
  },
];

// Ensure descriptions are non-empty and names unique
const seenNames = new Set();
for (const cmd of TELEGRAM_COMMANDS) {
  if (seenNames.has(cmd.name)) throw new Error(`Duplicate Telegram command name: ${cmd.name}`);
  seenNames.add(cmd.name);
  cmd.description = (cmd.description || cmd.name).slice(0, 100);
}

export const TELEGRAM_COMMANDS_MAP = Object.fromEntries(TELEGRAM_COMMANDS.map((c) => [c.name, c]));

function toSafeStatLine(text) {
  return escapeHtml(String(text || '')).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
}

export function getTelegramCommandsSource() {
  return TELEGRAM_COMMANDS;
}

export default TELEGRAM_COMMANDS;
