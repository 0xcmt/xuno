import { SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed } from '../../utils/embeds.js';
import { createSelectMenu } from '../../utils/components.js';
import { sortCategories, formatCategoryName } from '../../config/commands/commandCategories.js';
import { logger } from '../../utils/logger.js';
import { getScopeConfig } from '../../core/scopeConfig.js';
import { getBrandingForConfig } from '../../core/branding.js';
import { resolveText } from '../../core/textCatalog.js';
import { getPrefixesForConfig } from '../../core/prefixes.js';
import { getEffectiveCommandMeta } from '../../core/commandConfig.js';

const CATEGORY_SELECT_ID = 'help-category-select';
const ALL_COMMANDS_ID = 'help-all-commands';
const HELP_MENU_TIMEOUT_MS = 5 * 60 * 1000;

export async function createInitialHelpMenu(client, guildConfig = null) {
  const cfg = guildConfig || {};
  const categories = sortCategories(
    [...new Set([...(client?.commands?.values() || [])].map((c) => String(c.category || 'Core')))],
  );

  const options = [
    { label: 'All Commands', description: 'Browse every enabled command with names & aliases', value: ALL_COMMANDS_ID },
    ...categories.slice(0, 24).map((category) => {
      const categoryName = formatCategoryName(category);
      return { label: categoryName.slice(0, 100), description: `View ${categoryName} commands`.slice(0, 100), value: category };
    }),
  ];

  const branding = getBrandingForConfig(cfg);
  const prefixes = getPrefixesForConfig(cfg);
  const enabledCount = client?.commands
    ? [...client.commands.values()].filter((cmd) => getEffectiveCommandMeta(cmd.data?.name, client.commands, cfg).enabled).length
    : 0;
  const customizedCount = Object.keys(cfg.texts || {}).length + Object.keys(cfg.commandOverrides || {}).length;

  const embed = createEmbed({
    title: resolveText('help.title', {}, cfg),
    description: resolveText('help.description', { prefix: prefixes[0], prefixes: prefixes.join('`, `') }, cfg),
    color: 'primary',
    thumbnail: client?.user?.displayAvatarURL?.({ size: 1024 }) || branding.thumbnail || undefined,
    fields: [
      {
        name: 'Active Prefixes',
        value: prefixes.map((p) => `\`${p}\``).join(' · '),
        inline: true,
      },
      {
        name: 'Enabled Commands',
        value: `${enabledCount}`,
        inline: true,
      },
      {
        name: 'Custom Settings',
        value: `${customizedCount} overrides active`,
        inline: true,
      },
      {
        name: 'Customize Everything',
        value: [
          `• \`${prefixes[0]}dashboard\` or \`/dashboard\` — Control Center`,
          `• \`${prefixes[0]}help\` — this menu (also shows custom names & aliases)`,
          '• Web dashboard & REST API — manage remotely',
        ].join('\n'),
        inline: false,
      },
    ],
  });

  if (branding.showFooter && branding.footerText) {
    embed.setFooter({ text: branding.footerText });
  }
  embed.setTimestamp();

  const selectRow = createSelectMenu(CATEGORY_SELECT_ID, 'Select a category to view commands', options);
  return { embeds: [embed], components: [selectRow] };
}

export default {
  category: 'Core',
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Displays the help menu with effective names, aliases and prefixes'),

  async execute(interaction, guildConfig, client) {
    const resolvedClient = client || interaction.client;
    await InteractionHelper.safeDefer(interaction);

    const cfg = guildConfig || (interaction.guildId ? await getScopeConfig('discord', interaction.guildId).catch(() => null) : null);
    const { embeds, components } = await createInitialHelpMenu(resolvedClient, cfg);

    await InteractionHelper.safeEditReply(interaction, { embeds, components });

    if (!interaction._isPrefixCommand) {
      const timer = setTimeout(async () => {
        try {
          if (!InteractionHelper.isInteractionValid(interaction)) return;
          const closedEmbed = createEmbed({
            title: 'Help menu closed',
            description: 'Run help again to reopen it.',
            color: 'secondary',
          });
          await InteractionHelper.safeEditReply(interaction, { embeds: [closedEmbed], components: [] });
        } catch (error) {
          logger.debug('Help menu close edit failed (interaction may have expired):', error?.message);
        }
      }, HELP_MENU_TIMEOUT_MS);
      timer.unref?.();
    }
  },
};
