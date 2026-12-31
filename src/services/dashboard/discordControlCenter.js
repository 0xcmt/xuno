import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  AttachmentBuilder,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { isBotOwner } from '../../config/bot.js';
import { logger } from '../../utils/logger.js';
import { runInScope } from '../../core/context.js';
import { getScopeConfig } from '../../core/scopeConfig.js';
import {
  getDashboardView,
  executeDashboardAction,
  isPromptAction,
  describePromptInput,
  selectValueToAction,
} from './controlCenterCore.js';

export const DC_BUTTON_PREFIX = 'xdc';
export const DC_SELECT_PREFIX = 'xdc_sel';
export const DC_MODAL_PREFIX = 'xdc_modal';

const BUTTON_STYLES = {
  primary: ButtonStyle.Primary,
  secondary: ButtonStyle.Secondary,
  success: ButtonStyle.Success,
  danger: ButtonStyle.Danger,
};

const PARAGRAPH_ACTIONS = new Set(['text:edit', 'backup:import', 'welcome:message', 'welcome:goodbye', 'text:new']);

export async function canManageDashboard(interaction, guildConfig = null) {
  if (isBotOwner(interaction.user?.id)) return true;
  const perms = interaction.memberPermissions || interaction.member?.permissions;
  if (perms?.has?.(PermissionFlagsBits.Administrator) || perms?.has?.(PermissionFlagsBits.ManageGuild)) return true;

  const adminRole = guildConfig?.adminRole;
  if (adminRole && interaction.member?.roles?.cache?.has?.(adminRole)) return true;
  return false;
}

function getCommandsSource(client) {
  return client?.commands || new Map();
}

export function renderControlCenter(view, { notice = null } = {}) {
  const embed = createEmbed({
    title: view.title.slice(0, 256),
    description: (notice ? `> ${notice.replace(/\n/g, '\n> ').slice(0, 600)}\n\n` : '') + view.text,
    color: 'primary',
  });
  embed.setTimestamp();

  const components = [];
  const selectRows = [];
  if (view.select?.options?.length) {
    selectRows.push(buildSelectRow(DC_SELECT_PREFIX, view.select));
  }
  if (view.secondarySelect?.options?.length) {
    selectRows.push(buildSelectRow(DC_SELECT_PREFIX, view.secondarySelect));
  }

  const buttonRows = [];
  const actions = view.actions || [];
  for (let i = 0; i < actions.length && buttonRows.length < 5; i += 5) {
    if (buttonRows.length + selectRows.length >= 5) break;
    const chunk = actions.slice(i, i + 5);
    const row = new ActionRowBuilder();
    for (const action of chunk) {
      const customId = `${DC_BUTTON_PREFIX}:${action.id}`.slice(0, 100);
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(customId)
          .setLabel(String(action.label || 'Button').slice(0, 80))
          .setStyle(BUTTON_STYLES[action.style] || ButtonStyle.Secondary)
          .setDisabled(Boolean(action.disabled)),
      );
    }
    buttonRows.push(row);
  }

  for (const row of [...selectRows, ...buttonRows]) {
    if (components.length < 5) components.push(row);
  }

  return { embeds: [embed], components };
}

function buildSelectRow(prefix, select) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${prefix}:${select.id}`.slice(0, 100))
    .setPlaceholder(String(select.placeholder || 'Select an option').slice(0, 150))
    .setMinValues(1)
    .setMaxValues(1);

  for (const opt of select.options.slice(0, 25)) {
    menu.addOptions({
      label: String(opt.label).slice(0, 100),
      description: opt.description ? String(opt.description).slice(0, 100) : undefined,
      value: String(opt.value).slice(0, 100),
    });
  }

  return new ActionRowBuilder().addComponents(menu);
}

function buildPromptModal(actionId, config) {
  const info = describePromptInput(actionId, config);
  const isParagraph = [...PARAGRAPH_ACTIONS].some((token) => actionId.includes(token));

  const input = new TextInputBuilder()
    .setCustomId('value')
    .setLabel(String(info.label).slice(0, 45))
    .setStyle(isParagraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setPlaceholder(String(info.hint || 'Enter a value').slice(0, 100))
    .setRequired(true)
    .setMinLength(1)
    .setMaxLength(isParagraph ? 4000 : 500);

  return new ModalBuilder()
    .setCustomId(`${DC_MODAL_PREFIX}:${actionId}`.slice(0, 100))
    .setTitle(String(info.title).slice(0, 45))
    .addComponents(new ActionRowBuilder().addComponents(input));
}

/**
 * Open the Control Center from a chat input command (slash or prefix).
 */
export async function openControlCenter(interaction, client, guildConfig = null) {
  const resolvedClient = client || interaction.client;
  const scopeId = interaction.guildId || interaction.guild?.id;
  if (!scopeId) {
    const payload = { content: 'This dashboard can only be used inside a server.' };
    if (interaction.reply) return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }

  const cfg = guildConfig || await getScopeConfig('discord', scopeId).catch(() => null);
  if (!(await canManageDashboard(interaction, cfg))) {
    const msg = 'You need the **Manage Server** permission (or the configured admin role) to open the Control Center.';
    if (interaction.deferred || interaction.replied) {
      return interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
    return interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
  }

  return runInScope({ platform: 'discord', guildId: scopeId, userId: interaction.user?.id, config: cfg }, async () => {
    const view = await getDashboardView({ section: 'home' }, {
      platform: 'discord',
      scopeId,
      config: cfg,
      commandsSource: getCommandsSource(resolvedClient),
    });
    const payload = renderControlCenter(view);

    if (interaction.isChatInputCommand?.()) {
      const { InteractionHelper } = await import('../../utils/interactionHelper.js');
      await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
      await InteractionHelper.safeEditReply(interaction, payload);
    } else if (interaction._isPrefixCommand) {
      await interaction.reply(payload);
    } else {
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    }
  });
}

async function guardComponent(interaction, scopeId, client) {
  const cfg = await getScopeConfig('discord', scopeId).catch(() => ({}));
  if (!(await canManageDashboard(interaction, cfg))) {
    const payload = { content: 'You need **Manage Server** permission to use this Control Center.', flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
    return null;
  }
  return cfg;
}

async function handleSpecialDiscordAction(actionId, interaction, client, cfg) {
  if (!actionId.startsWith('discord:')) return null;
  const scopeId = interaction.guildId;
  await interaction.deferUpdate();

  try {
    const { syncGuildSlashCommands, clearGuildSlashCommands } = await import('../../handlers/loaders/commandLoader.js');
    let message;
    if (actionId === 'discord:syncSlash') {
      const result = await syncGuildSlashCommands(client, scopeId, cfg);
      message = result.count > 0
        ? `Published ${result.count} guild slash command override(s) (${result.stats.customNames} renamed, ${result.stats.aliases} aliases, ${result.stats.hidden} hidden originals). They appear shortly in Discord's `/` menu.`
        : 'No custom slash names, aliases, or disabled commands to publish right now.';
    } else if (actionId === 'discord:clearSlash') {
      await clearGuildSlashCommands(client, scopeId);
      message = 'Cleared guild-specific slash command overrides. Global slash commands remain active.';
    } else {
      message = 'Unknown action.';
    }

    const view = await getDashboardView({ section: 'backup' }, { platform: 'discord', scopeId, config: cfg, commandsSource: getCommandsSource(client) });
    await interaction.editReply(renderControlCenter(view, { notice: message }));
  } catch (error) {
    logger.error('Slash sync action failed:', error);
    const view = await getDashboardView({ section: 'backup' }, { platform: 'discord', scopeId, config: cfg, commandsSource: getCommandsSource(client) }).catch(() => null);
    if (view) await interaction.editReply(renderControlCenter(view, { notice: `Slash sync failed: ${error.message}` })).catch(() => {});
    await interaction.followUp({ content: `Slash sync failed: ${error.message}`, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
  return true;
}

export const controlCenterButtonHandler = {
  name: DC_BUTTON_PREFIX,
  async execute(interaction, client, args) {
    const actionId = args.join(':');
    const scopeId = interaction.guildId;
    if (!scopeId) return;

    const cfg = await guardComponent(interaction, scopeId, client);
    if (!cfg) return;

    if (actionId.startsWith('discord:')) {
      return handleSpecialDiscordAction(actionId, interaction, client, cfg);
    }

    return runInScope({ platform: 'discord', guildId: scopeId, userId: interaction.user?.id, channelId: interaction.channelId, config: cfg }, async () => {
      if (isPromptAction(actionId)) {
        const modal = buildPromptModal(actionId, cfg);
        return interaction.showModal(modal);
      }

      await interaction.deferUpdate();
      const result = await executeDashboardAction(
        { actionId, actorId: interaction.user.id },
        { platform: 'discord', scopeId, commandsSource: getCommandsSource(client) },
      );

      if (result.exportData) {
        const json = JSON.stringify(result.exportData, null, 2);
        const attachment = new AttachmentBuilder(Buffer.from(json, 'utf8'), { name: `xuno-config-${scopeId}.json` });
        await interaction.editReply(renderControlCenter(result.view, { notice: result.message })).catch(() => {});
        await interaction.followUp({
          content: `Here is your configuration backup (${result.exportData ? new Date().toISOString() : ''}).`,
          files: [attachment],
          flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return;
      }

      await interaction.editReply(renderControlCenter(result.view, {
        notice: result.ok ? (result.message ? `✅ ${result.message}` : null) : `⚠️ ${result.message}`,
      })).catch(() => {});
    });
  },
};

export const controlCenterSelectHandler = {
  name: DC_SELECT_PREFIX,
  async execute(interaction, client, args) {
    const selectId = args.join(':');
    const scopeId = interaction.guildId;
    if (!scopeId) return;

    const cfg = await guardComponent(interaction, scopeId, client);
    if (!cfg) return;

    const value = interaction.values?.[0];
    const actionId = selectValueToAction(selectId, value);
    if (!actionId) {
      return interaction.deferUpdate().catch(() => {});
    }

    return runInScope({ platform: 'discord', guildId: scopeId, userId: interaction.user?.id, channelId: interaction.channelId, config: cfg }, async () => {
      await interaction.deferUpdate();
      const result = await executeDashboardAction(
        { actionId, actorId: interaction.user.id },
        { platform: 'discord', scopeId, commandsSource: getCommandsSource(client) },
      );
      await interaction.editReply(renderControlCenter(result.view, {
        notice: result.ok ? (result.message && actionId.startsWith('nav:') ? null : result.message) : `⚠️ ${result.message}`,
      })).catch(() => {});
    });
  },
};

export const controlCenterModalHandler = {
  name: DC_MODAL_PREFIX,
  async execute(interaction, client, args) {
    const actionId = args.join(':');
    const scopeId = interaction.guildId;
    if (!scopeId) return;

    const cfg = await guardComponent(interaction, scopeId, client);
    if (!cfg) return;

    const value = interaction.fields.getTextInputValue('value');

    return runInScope({ platform: 'discord', guildId: scopeId, userId: interaction.user?.id, channelId: interaction.channelId, config: cfg }, async () => {
      const result = await executeDashboardAction(
        { actionId, value, actorId: interaction.user.id },
        { platform: 'discord', scopeId, commandsSource: getCommandsSource(client) },
      );

      const updatedCfg = await getScopeConfig('discord', scopeId).catch(() => cfg);
      const notice = result.ok ? `✅ ${result.message || 'Saved.'}` : `⚠️ ${result.message}`;
      const payload = renderControlCenter(result.view, { notice, config: updatedCfg });

      try {
        await interaction.update(payload);
      } catch {
        await interaction.reply({ content: result.message || 'Done.', flags: MessageFlags.Ephemeral }).catch(() => {});
        await interaction.message?.edit?.(payload).catch(() => {});
      }
    });
  },
};
