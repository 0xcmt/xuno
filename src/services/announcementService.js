import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import { randomUUID } from 'node:crypto';
import { getGuildConfig, setGuildConfig } from './config/guildConfig.js';
import { logger } from '../utils/logger.js';
import { validateImageUrl } from '../utils/embedMedia.js';

export const MAX_ANNOUNCEMENT_TEMPLATES = 25;
export const MAX_SCHEDULED_ANNOUNCEMENTS = 50;
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;
const RETRY_DELAY_MS = 5 * 60 * 1000;
const runningClients = new WeakSet();

function invalid(message) {
  const error = new Error(message);
  error.code = 'ANNOUNCEMENT_VALIDATION';
  return error;
}

export function normalizeTemplateName(value) {
  const name = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(name)) {
    throw invalid('Template names must be 1–32 characters: letters, numbers, hyphens, or underscores.');
  }
  return name;
}

const DISCORD_EMBED_DESCRIPTION_LIMIT = 4096;
const DISCORD_PLAIN_MESSAGE_LIMIT = 2000;
const DISCORD_EMBED_TOTAL_LIMIT = 6000;
const DISCORD_MAX_EMBEDS_PER_MESSAGE = 10;

export const ANNOUNCEMENT_MODES = ['embed', 'plain'];
export const ANNOUNCEMENT_OVERFLOW_MODES = ['single', 'split'];

export function splitMessageText(text, maxLength = DISCORD_PLAIN_MESSAGE_LIMIT) {
  const input = String(text || '');
  if (!input) return [];
  if (input.length <= maxLength) return [input];

  const chunks = [];
  let remaining = input;

  while (remaining.length > maxLength) {
    let splitAt = -1;
    const slice = remaining.slice(0, maxLength);

    const doubleNewline = slice.lastIndexOf('\n\n');
    if (doubleNewline > 0) {
      splitAt = doubleNewline;
    } else {
      const newline = slice.lastIndexOf('\n');
      if (newline > 0) {
        splitAt = newline;
      } else {
        const space = slice.lastIndexOf(' ');
        if (space > 0) {
          splitAt = space;
        }
      }
    }

    if (splitAt <= 0) {
      chunks.push(remaining.slice(0, maxLength));
      remaining = remaining.slice(maxLength);
    } else {
      chunks.push(remaining.slice(0, splitAt).trimEnd());
      remaining = remaining.slice(splitAt).replace(/^\s+/, '');
    }
  }

  if (remaining) {
    chunks.push(remaining);
  }

  return chunks;
}

function getEmbedCharacterCount(embed) {
  const json = typeof embed.toJSON === 'function' ? embed.toJSON() : embed;
  let total = 0;
  if (json.title) total += json.title.length;
  if (json.description) total += json.description.length;
  if (json.footer?.text) total += json.footer.text.length;
  if (json.author?.name) total += json.author.name.length;
  if (Array.isArray(json.fields)) {
    for (const field of json.fields) {
      if (field.name) total += field.name.length;
      if (field.value) total += field.value.length;
    }
  }
  return total;
}

export function normalizeAnnouncementMention(value) {
  if (!value) return 'none';
  const raw = String(value).trim();
  const lower = raw.toLowerCase();
  if (lower === 'none') return 'none';
  if (lower === 'everyone' || lower === '@everyone') return 'everyone';
  if (lower === 'here' || lower === '@here') return 'here';
  if (/^\d{17,20}$/.test(raw)) return raw;
  throw invalid('Mention must be none, everyone, here, or a valid role ID.');
}

export function formatMentionContent(mention) {
  if (!mention || mention === 'none') return null;
  if (mention === 'everyone') return '@everyone';
  if (mention === 'here') return '@here';
  return `<@&${mention}>`;
}

export function buildAllowedMentions(mention) {
  if (!mention || mention === 'none') return { parse: [] };
  if (mention === 'everyone' || mention === 'here') return { parse: ['everyone'] };
  return { parse: [], roles: [mention] };
}

export function normalizeAnnouncementPayload(payload = {}) {
  const title = String(payload.title || '').trim();
  const description = String(payload.description || '').trim();
  const color = String(payload.color || '').trim();
  const mode = String(payload.mode || 'embed').trim().toLowerCase();
  const overflow = String(payload.overflow || 'single').trim().toLowerCase();
  const mention = normalizeAnnouncementMention(payload.mention);

  if (!ANNOUNCEMENT_MODES.includes(mode)) {
    throw invalid('Mode must be `embed` or `plain`.');
  }
  if (!ANNOUNCEMENT_OVERFLOW_MODES.includes(overflow)) {
    throw invalid('Overflow must be `single` or `split`.');
  }
  if (!title && !description) {
    throw invalid('Add a title or description to the announcement.');
  }
  if (title.length > 256) throw invalid('Title must be 256 characters or fewer.');
  if (color && !/^#?[0-9a-f]{6}$/i.test(color)) {
    throw invalid('Color must be a six-digit hex value, such as #111111.');
  }

  if (overflow === 'single') {
    if (mode === 'embed' && description.length > DISCORD_EMBED_DESCRIPTION_LIMIT) {
      throw invalid(`Description must be ${DISCORD_EMBED_DESCRIPTION_LIMIT} characters or fewer in single-embed mode.`);
    }
    if (mode === 'plain') {
      const combined = [formatMentionContent(mention), title, description].filter(Boolean).join('\n\n');
      if (combined.length > DISCORD_PLAIN_MESSAGE_LIMIT) {
        throw invalid(`Plain message must be ${DISCORD_PLAIN_MESSAGE_LIMIT} characters or fewer in single-message mode.`);
      }
    }
  }

  let imageUrl;
  let thumbnailUrl;
  try {
    imageUrl = validateImageUrl(payload.imageUrl, 'Image URL');
    thumbnailUrl = validateImageUrl(payload.thumbnailUrl, 'Thumbnail URL');
  } catch (error) {
    throw invalid(error.message);
  }

  return {
    title: title || null,
    description: description || null,
    color: color ? `#${color.replace(/^#/, '')}` : '#111111',
    imageUrl,
    thumbnailUrl,
    mode,
    overflow,
    mention,
  };
}

export function buildAnnouncementEmbed(payload) {
  const normalized = normalizeAnnouncementPayload({ ...payload, mode: 'embed' });
  const embed = new EmbedBuilder().setColor(normalized.color);
  if (normalized.title) embed.setTitle(normalized.title);
  if (normalized.description) embed.setDescription(normalized.description);
  if (normalized.thumbnailUrl) embed.setThumbnail(normalized.thumbnailUrl);
  if (normalized.imageUrl) embed.setImage(normalized.imageUrl);
  return embed;
}

export function buildAnnouncementMessages(payload) {
  const normalized = normalizeAnnouncementPayload(payload);
  const mentionText = formatMentionContent(normalized.mention);
  const allowedMentions = buildAllowedMentions(normalized.mention);

  if (normalized.mode === 'plain') {
    const body = [normalized.title, normalized.description].filter(Boolean).join('\n\n');
    const fullText = [mentionText, body].filter(Boolean).join('\n');
    const chunks = normalized.overflow === 'split'
      ? splitMessageText(fullText, DISCORD_PLAIN_MESSAGE_LIMIT)
      : [fullText];
    return chunks.map((content) => ({ content, allowedMentions }));
  }

  const descChunks = normalized.description
    ? (normalized.overflow === 'split'
      ? splitMessageText(normalized.description, DISCORD_EMBED_DESCRIPTION_LIMIT)
      : [normalized.description])
    : [null];

  const embeds = descChunks.map((chunk, index) => {
    const embed = new EmbedBuilder().setColor(normalized.color);
    if (index === 0) {
      if (normalized.title) embed.setTitle(normalized.title);
      if (normalized.thumbnailUrl) embed.setThumbnail(normalized.thumbnailUrl);
    }
    if (chunk) embed.setDescription(chunk);
    if (index === descChunks.length - 1 && normalized.imageUrl) {
      embed.setImage(normalized.imageUrl);
    }
    return embed;
  });

  if (normalized.overflow === 'single') {
    return [{
      ...(mentionText ? { content: mentionText } : {}),
      embeds,
      allowedMentions,
    }];
  }

  const batches = [];
  let currentBatch = [];
  let currentChars = 0;

  for (const embed of embeds) {
    const size = getEmbedCharacterCount(embed);
    if (
      currentBatch.length > 0
      && (currentBatch.length >= DISCORD_MAX_EMBEDS_PER_MESSAGE || currentChars + size > DISCORD_EMBED_TOTAL_LIMIT)
    ) {
      batches.push(currentBatch);
      currentBatch = [];
      currentChars = 0;
    }
    currentBatch.push(embed);
    currentChars += size;
  }
  if (currentBatch.length > 0) batches.push(currentBatch);

  return batches.map((batch, index) => ({
    ...(index === 0 && mentionText ? { content: mentionText } : {}),
    embeds: batch,
    allowedMentions,
  }));
}

async function resolveAnnouncementChannel(guild, channelId) {
  let channel;
  try {
    channel = await guild.channels.fetch(channelId);
  } catch (error) {
    if (error.code !== 10003) throw error;
  }
  if (!channel?.isTextBased?.() || typeof channel.send !== 'function') {
    throw invalid('Choose a text or announcement channel that still exists.');
  }

  const botMember = guild.members.me;
  const permissions = channel.permissionsFor(botMember);
  if (!permissions?.has([PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
    throw invalid(`I need permission to send messages and embeds in ${channel}.`);
  }
  return channel;
}

export async function postAnnouncement(guild, channelId, payload) {
  const channel = await resolveAnnouncementChannel(guild, channelId);
  const messages = buildAnnouncementMessages(payload);
  let firstMessage = null;
  for (const messagePayload of messages) {
    const sent = await channel.send(messagePayload);
    if (!firstMessage) firstMessage = sent;
  }
  return firstMessage;
}

export async function saveAnnouncementTemplate(client, guildId, name, payload) {
  const normalizedName = normalizeTemplateName(name);
  const normalizedPayload = normalizeAnnouncementPayload(payload);
  const config = await getGuildConfig(client, guildId);
  const templates = Array.isArray(config.announcementTemplates) ? config.announcementTemplates : [];
  const existingIndex = templates.findIndex((entry) => entry.name === normalizedName);

  if (existingIndex === -1 && templates.length >= MAX_ANNOUNCEMENT_TEMPLATES) {
    throw invalid(`A server can save up to ${MAX_ANNOUNCEMENT_TEMPLATES} announcement templates.`);
  }

  const template = { name: normalizedName, payload: normalizedPayload };
  if (existingIndex === -1) templates.push(template);
  else templates[existingIndex] = template;
  config.announcementTemplates = templates;
  await setGuildConfig(client, guildId, config);
  return template;
}

export async function removeAnnouncementTemplate(client, guildId, name) {
  const normalizedName = normalizeTemplateName(name);
  const config = await getGuildConfig(client, guildId);
  const templates = Array.isArray(config.announcementTemplates) ? config.announcementTemplates : [];
  const filtered = templates.filter((entry) => entry.name !== normalizedName);
  if (filtered.length === templates.length) throw invalid(`Template \`${normalizedName}\` was not found.`);
  config.announcementTemplates = filtered;
  await setGuildConfig(client, guildId, config);
}

export function findAnnouncementTemplate(config, name) {
  const normalizedName = normalizeTemplateName(name);
  const templates = Array.isArray(config.announcementTemplates) ? config.announcementTemplates : [];
  return templates.find((entry) => entry.name === normalizedName) || null;
}

export async function addScheduledAnnouncement(client, guild, guildId, channelId, runAt, payload) {
  const timestamp = new Date(runAt).getTime();
  const now = Date.now();
  if (!Number.isFinite(timestamp) || timestamp <= now) throw invalid('Schedule time must be in the future.');
  if (timestamp - now > MAX_SCHEDULE_AHEAD_MS) throw invalid('Announcements can be scheduled up to one year ahead.');

  const normalizedPayload = normalizeAnnouncementPayload(payload);
  await resolveAnnouncementChannel(guild, channelId);
  const config = await getGuildConfig(client, guildId);
  const scheduled = Array.isArray(config.scheduledAnnouncements) ? config.scheduledAnnouncements : [];
  if (scheduled.length >= MAX_SCHEDULED_ANNOUNCEMENTS) {
    throw invalid(`A server can have up to ${MAX_SCHEDULED_ANNOUNCEMENTS} scheduled announcements.`);
  }

  const job = {
    id: randomUUID().slice(0, 8),
    channelId,
    runAt: new Date(timestamp).toISOString(),
    payload: normalizedPayload,
    attempts: 0,
  };
  scheduled.push(job);
  config.scheduledAnnouncements = scheduled;
  await setGuildConfig(client, guildId, config);
  return job;
}

export async function cancelScheduledAnnouncement(client, guildId, id) {
  const config = await getGuildConfig(client, guildId);
  const scheduled = Array.isArray(config.scheduledAnnouncements) ? config.scheduledAnnouncements : [];
  const filtered = scheduled.filter((job) => job.id !== id);
  if (filtered.length === scheduled.length) throw invalid(`Scheduled announcement \`${id}\` was not found.`);
  config.scheduledAnnouncements = filtered;
  await setGuildConfig(client, guildId, config);
}

export async function checkScheduledAnnouncements(client, now = Date.now()) {
  if (!client.db || runningClients.has(client)) return;
  runningClients.add(client);

  try {
    for (const guild of client.guilds.cache.values()) {
      const config = await getGuildConfig(client, guild.id);
      const scheduled = Array.isArray(config.scheduledAnnouncements) ? config.scheduledAnnouncements : [];
      if (!scheduled.length) continue;

      let changed = false;
      const remaining = [];
      for (const job of scheduled) {
        const runAt = Date.parse(job.runAt);
        const retryAfter = job.retryAfter ? Date.parse(job.retryAfter) : 0;
        if (!Number.isFinite(runAt) || runAt > now || retryAfter > now || job.failedAt) {
          remaining.push(job);
          continue;
        }

        try {
          const message = await postAnnouncement(guild, job.channelId, job.payload);
          logger.info('Scheduled announcement sent', {
            guildId: guild.id,
            channelId: job.channelId,
            messageId: message.id,
            scheduleId: job.id,
          });
          changed = true;
        } catch (error) {
          job.attempts = (Number(job.attempts) || 0) + 1;
          job.lastError = error.message.slice(0, 500);
          if (error.code === 'ANNOUNCEMENT_VALIDATION') {
            job.failedAt = new Date(now).toISOString();
          } else {
            job.retryAfter = new Date(now + RETRY_DELAY_MS).toISOString();
          }
          remaining.push(job);
          changed = true;
          logger.error(
            error.code === 'ANNOUNCEMENT_VALIDATION'
              ? 'Scheduled announcement delivery failed permanently'
              : 'Scheduled announcement delivery failed; retrying later',
            {
            guildId: guild.id,
            channelId: job.channelId,
            scheduleId: job.id,
            attempts: job.attempts,
            error,
            },
          );
        }
      }

      if (changed) {
        config.scheduledAnnouncements = remaining;
        await setGuildConfig(client, guild.id, config);
      }
    }
  } finally {
    runningClients.delete(client);
  }
}
