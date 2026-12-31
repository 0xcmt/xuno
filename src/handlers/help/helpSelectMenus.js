import { createEmbed } from '../../utils/embeds.js';
import { createButton, getPaginationRow } from '../../utils/components.js';
import { ActionRowBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { handleInteractionError } from '../../utils/errorHandler.js';
import { formatCategoryName, sortCategories } from '../../config/commands/commandCategories.js';
import { getScopeConfig } from '../../core/scopeConfig.js';
import { getEffectiveCommandMeta } from '../../core/commandConfig.js';
import { getBrandingForConfig } from '../../core/branding.js';
import { resolveText } from '../../core/textCatalog.js';
import { getPrefixesForConfig } from '../../core/prefixes.js';

const BACK_BUTTON_ID = 'help-back-to-main';
const ALL_COMMANDS_ID = 'help-all-commands';
const PAGINATION_PREFIX = 'help-page';
const CATEGORY_SELECT_ID = 'help-category-select';
const SUBCOMMAND_TYPE = 1;
const SUBCOMMAND_GROUP_TYPE = 2;

async function resolveHelpConfig(client, guildConfig = null, guildId = null) {
  if (guildConfig) return guildConfig;
  if (guildId) return getScopeConfig('discord', guildId).catch(() => null);
  return null;
}

function normalizeOptions(command) {
  const raw = command?.data?.toJSON ? command.data.toJSON() : command?.data || {};
  return Array.isArray(raw.options)
    ? raw.options.map((o) => (typeof o?.toJSON === 'function' ? o.toJSON() : o))
    : [];
}

function getCategoryKey(command) {
  const cat = String(command?.category || 'Core');
  return cat.trim() || 'Core';
}

function buildCommandLines(commandsSource, cfg, { categoryFilter = null, baseCategoryName = null } = {}) {
  const lines = [];
  const prefix = getPrefixesForConfig(cfg || {})[0] || '!';
  const registeredCache = clientCommandsCache(commandsSource);

  for (const [canonical, command] of commandsSource.entries()) {
    if (canonical === 'help') continue;
    const meta = getEffectiveCommandMeta(canonical, commandsSource, cfg || {});
    if (!meta.enabled) continue;
    if (categoryFilter && getCategoryKey(command).toLowerCase() !== categoryFilter.toLowerCase()) continue;

    const options = normalizeOptions(command);
    const subs = [];
    for (const opt of options) {
      if (opt?.type === SUBCOMMAND_TYPE) subs.push(opt.name);
      if (opt?.type === SUBCOMMAND_GROUP_TYPE && Array.isArray(opt.options)) {
        for (const sub of opt.options) {
          if (sub?.type === SUBCOMMAND_TYPE) subs.push(`${opt.name} ${sub.name}`);
        }
      }
    }

    const aliasesNote = meta.aliases.length > 0
      ? ` (aliases: ${meta.aliases.slice(0, 6).map((a) => `\`${a}\``).join(', ')})`
      : '';
    const prefixNote = ` • prefix: \`${prefix}${meta.primaryName}${subs[0] ? ' ...' : ''}\``;

    if (subs.length === 0) {
      const mention = resolveMention(meta.primaryName, meta.primaryName, registeredCache);
      lines.push(`${mention} — ${meta.description}${aliasesNote}${prefixNote}`);
    } else {
      lines.push(`${resolveMention(meta.primaryName, canonical, registeredCache)} — ${meta.description}${aliasesNote}`);
      for (const sub of subs.slice(0, 25)) {
        lines.push(`  ↳ \`${meta.primaryName} ${sub}\`${prefixNote ? '' : ''}`);
      }
    }
  }

  lines.sort((a, b) => a.localeCompare(b));
  return lines;
}

function clientCommandsCache(commandsSource) {
  return commandsSource?.__applicationCommandsCache || null;
}

function resolveMention(displayName, lookupName, cache) {
  const cmd = cache?.get?.(lookupName) || cache?.find?.((c) => c.name === lookupName);
  if (cmd?.id) return `</${displayName}:${cmd.id}>`;
  return `\`/${displayName}\``;
}

function getApplicationCommandsCache(client) {
  try {
    const cache = client?.application?.commands?.cache;
    return cache && typeof cache.get === 'function' ? cache : null;
  } catch {
    return null;
  }
}

export async function createCategoryCommandsMenu(category, client, guildConfig = null, guildId = null) {
  const cfg = await resolveHelpConfig(client, guildConfig, guildId);
  const categoryName = formatCategoryName(category);
  const source = client?.commands || new Map();
  const categoryCommands = buildCommandLines(source, cfg, { categoryFilter: categoryName });
  // Also match raw directory name (e.g. Community vs community)
  if (categoryCommands.length === 0) {
    categoryCommands.push(...buildCommandLines(source, cfg, { categoryFilter: category }));
  }

  const branding = getBrandingForConfig(cfg || {});
  const embed = createEmbed({
    title: `${categoryName} Commands`,
    description: categoryCommands.length > 0
      ? `Enabled commands in **${categoryName}**, with their current names and aliases.`
      : `No enabled commands in **${categoryName}**.`,
  });

  const maxLength = 950;
  let chunks = [];
  let current = '';
  for (const line of categoryCommands) {
    if ((current + '\n' + line).length > maxLength && current) {
      chunks.push(current);
      current = line;
    } else {
      current += (current ? '\n' : '') + line;
    }
  }
  if (current) chunks.push(current);
  chunks = chunks.slice(0, 6);
  chunks.forEach((chunk, i) => {
    embed.addFields({ name: i === 0 ? 'Commands' : `Commands (${i + 1})`, value: chunk, inline: false });
  });

  if (branding.showFooter && branding.footerText) embed.setFooter({ text: branding.footerText });
  embed.setTimestamp();

  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(createButton(BACK_BUTTON_ID, 'Back', 'primary', false))],
  };
}

export async function createAllCommandsMenu(page = 1, client, guildConfig = null, guildId = null) {
  const cfg = await resolveHelpConfig(client, guildConfig, guildId);
  const commandsPerPage = 20;
  const source = client?.commands || new Map();
  const lines = buildCommandLines(source, cfg);

  const totalPages = Math.max(1, Math.ceil(lines.length / commandsPerPage));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIndex = (safePage - 1) * commandsPerPage;
  const pageLines = lines.slice(startIndex, startIndex + commandsPerPage);

  const branding = getBrandingForConfig(cfg || {});
  const prefixes = getPrefixesForConfig(cfg || {}).join('`, `');
  const embed = createEmbed({
    title: resolveText('help.title', {}, cfg || {}),
    description: `Active prefixes: \`${prefixes}\`\nCustom names and aliases are shown below.`,
  });

  if (pageLines.length > 0) {
    const half = Math.ceil(pageLines.length / 2);
    embed.addFields({ name: 'Commands', value: pageLines.slice(0, half).join('\n').slice(0, 1024) || '—', inline: true });
    embed.addFields({ name: '\u200b', value: pageLines.slice(half).join('\n').slice(0, 1024) || '—', inline: true });
  }

  if (branding.showFooter && branding.footerText) embed.setFooter({ text: branding.footerText });
  embed.setTimestamp();

  const components = [];
  if (totalPages > 1) {
    components.push(getPaginationRow(PAGINATION_PREFIX, safePage, totalPages));
  }
  components.push(new ActionRowBuilder().addComponents(createButton(BACK_BUTTON_ID, 'Back', 'primary', false)));

  return { embeds: [embed], components, currentPage: safePage, totalPages };
}

export const helpCategorySelectMenu = {
  name: CATEGORY_SELECT_ID,
  async execute(interaction, client) {
    try {
      if (!interaction.deferred && !interaction.replied) {
        await interaction.deferUpdate();
      }

      const selectedCategory = interaction.values[0];
      const guildConfig = interaction.guildId ? await getScopeConfig('discord', interaction.guildId).catch(() => null) : null;

      const menu = selectedCategory === ALL_COMMANDS_ID
        ? await createAllCommandsMenu(1, client, guildConfig, interaction.guildId)
        : await createCategoryCommandsMenu(selectedCategory, client, guildConfig, interaction.guildId);

      await interaction.editReply({
        embeds: menu.embeds,
        components: menu.components,
      });
    } catch (error) {
      if (error?.code === 40060 || error?.code === 10062) {
        logger.warn('Help category select interaction already acknowledged or expired.', {
          customId: interaction.customId,
          interactionId: interaction.id,
        });
        return;
      }
      await handleInteractionError(interaction, error, {
        type: 'select_menu',
        customId: interaction.customId,
        handler: 'help_category',
      });
    }
  },
};
