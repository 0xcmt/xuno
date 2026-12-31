import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { infoEmbed, successEmbed } from '../../../utils/embeds.js';
import { replyUserError, ErrorTypes } from '../../../utils/errorHandler.js';
import {
  addScheduledAnnouncement,
  buildAnnouncementEmbed,
  formatMentionContent,
  normalizeAnnouncementPayload,
  postAnnouncement,
  saveAnnouncementTemplate,
} from '../../../services/announcementService.js';

const COMPOSER_TIMEOUT_MS = 10 * 60 * 1000;
const TEXT_CHANNELS = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

function buildId(sessionId, action) {
  return `ann_builder:${sessionId}:${action}`;
}

function getMentionLabel(mention) {
  if (!mention || mention === 'none') return 'None';
  if (mention === 'everyone') return '@everyone';
  if (mention === 'here') return '@here';
  return `<@&${mention}>`;
}

function buildComposerView(state, sessionId) {
  const modeLabel = state.payload.mode === 'plain' ? 'Plain' : 'Embed';
  const overflowLabel = state.payload.overflow === 'split' ? 'Split' : 'Single';
  const mentionLabel = getMentionLabel(state.payload.mention);
  const length = (state.payload.title?.length || 0) + (state.payload.description?.length || 0);

  const summaryLines = [
    `**Channel:** <#${state.channelId}>`,
    `**Mode:** ${modeLabel} · **Overflow:** ${overflowLabel} · **Mention:** ${mentionLabel}`,
    `**Characters:** ${length}`,
  ];
  if (state.runAt) {
    summaryLines.push(`**Scheduled:** <t:${Math.floor(Date.parse(state.runAt) / 1000)}:F>`);
  }

  const embeds = [infoEmbed('Announcement Preview', summaryLines.join('\n'))];

  if (state.payload.mode === 'embed') {
    try {
      embeds.push(buildAnnouncementEmbed({ ...state.payload, overflow: 'split' }));
    } catch {
      // Keep summary embed visible if draft content is temporarily invalid
    }
  } else {
    const body = [
      formatMentionContent(state.payload.mention),
      state.payload.title,
      state.payload.description,
    ].filter(Boolean).join('\n\n');
    embeds.push(infoEmbed('Plain Message Preview', body.slice(0, 4000) || '_Empty message_'));
  }

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(buildId(sessionId, 'send'))
      .setLabel(state.runAt ? 'Schedule' : 'Send Now')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(buildId(sessionId, 'edit'))
      .setLabel('Edit Content')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(buildId(sessionId, 'toggle_mode'))
      .setLabel(`Mode: ${modeLabel}`)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(buildId(sessionId, 'toggle_overflow'))
      .setLabel(`Overflow: ${overflowLabel}`)
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(buildId(sessionId, 'cancel'))
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Danger),
  );

  const channelRow = new ActionRowBuilder().addComponents(
    new ChannelSelectMenuBuilder()
      .setCustomId(buildId(sessionId, 'channel'))
      .setPlaceholder('Choose target channel')
      .setChannelTypes(...TEXT_CHANNELS)
      .setMinValues(1)
      .setMaxValues(1)
      .setDefaultChannels(state.channelId),
  );

  const mentionRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(buildId(sessionId, 'mention'))
      .setPlaceholder(`Mention: ${mentionLabel}`)
      .addOptions(
        new StringSelectMenuOptionBuilder().setLabel('No Mention').setValue('none').setDefault(state.payload.mention === 'none'),
        new StringSelectMenuOptionBuilder().setLabel('@everyone').setValue('everyone').setDefault(state.payload.mention === 'everyone'),
        new StringSelectMenuOptionBuilder().setLabel('@here').setValue('here').setDefault(state.payload.mention === 'here'),
      ),
  );

  const roleRow = new ActionRowBuilder().addComponents(
    new RoleSelectMenuBuilder()
      .setCustomId(buildId(sessionId, 'role'))
      .setPlaceholder('Or pick a role to mention')
      .setMinValues(1)
      .setMaxValues(1),
  );

  const actionsRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(buildId(sessionId, 'save_template'))
      .setLabel('Save Template')
      .setStyle(ButtonStyle.Secondary),
  );

  return {
    embeds,
    components: [row1, channelRow, mentionRow, roleRow, actionsRow],
  };
}

function buildEditModal(state, sessionId) {
  const modal = new ModalBuilder()
    .setCustomId(buildId(sessionId, 'edit_modal'))
    .setTitle('Edit Announcement');

  const titleInput = new TextInputBuilder()
    .setCustomId('title')
    .setLabel('Title (optional, max 256)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(256);
  if (state.payload.title) titleInput.setValue(state.payload.title.slice(0, 256));

  const descInput = new TextInputBuilder()
    .setCustomId('description')
    .setLabel('Message / Description (max 4000)')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false)
    .setMaxLength(4000);
  if (state.payload.description && state.payload.description.length <= 4000) {
    descInput.setValue(state.payload.description);
  }

  const colorInput = new TextInputBuilder()
    .setCustomId('color')
    .setLabel('Embed Color (hex, e.g. #111111)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(7);
  if (state.payload.color) colorInput.setValue(state.payload.color);

  const thumbInput = new TextInputBuilder()
    .setCustomId('thumbnail_url')
    .setLabel('Thumbnail URL (HTTPS, optional)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(2048);
  if (state.payload.thumbnailUrl) thumbInput.setValue(state.payload.thumbnailUrl);

  const imageInput = new TextInputBuilder()
    .setCustomId('image_url')
    .setLabel('Image URL (HTTPS, optional)')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(2048);
  if (state.payload.imageUrl) imageInput.setValue(state.payload.imageUrl);

  modal.addComponents(
    new ActionRowBuilder().addComponents(titleInput),
    new ActionRowBuilder().addComponents(descInput),
    new ActionRowBuilder().addComponents(colorInput),
    new ActionRowBuilder().addComponents(thumbInput),
    new ActionRowBuilder().addComponents(imageInput),
  );
  return modal;
}

function buildTemplateModal(sessionId) {
  return new ModalBuilder()
    .setCustomId(buildId(sessionId, 'template_modal'))
    .setTitle('Save Announcement Template')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('name')
          .setLabel('Template Name (1-32 chars)')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(32),
      ),
    );
}

export async function openAnnouncementComposer(interaction, client, initialState) {
  const sessionId = interaction.id;
  const state = {
    channelId: initialState.channelId,
    runAt: initialState.runAt || null,
    payload: { ...initialState.payload },
  };

  const reply = await interaction.editReply(buildComposerView(state, sessionId));
  const collector = reply.createMessageComponentCollector({
    filter: (i) => i.user.id === interaction.user.id && i.customId.startsWith(`ann_builder:${sessionId}:`),
    time: COMPOSER_TIMEOUT_MS,
  });

  collector.on('collect', async (component) => {
    const action = component.customId.split(':').slice(2).join(':');

    try {
      if (action === 'cancel') {
        collector.stop('cancelled');
        await component.update({
          embeds: [infoEmbed('Announcement Cancelled', 'Nothing was sent.')],
          components: [],
        });
        return;
      }

      if (action === 'toggle_mode') {
        state.payload.mode = state.payload.mode === 'plain' ? 'embed' : 'plain';
        await component.update(buildComposerView(state, sessionId));
        return;
      }

      if (action === 'toggle_overflow') {
        state.payload.overflow = state.payload.overflow === 'split' ? 'single' : 'split';
        await component.update(buildComposerView(state, sessionId));
        return;
      }

      if (action === 'channel') {
        state.channelId = component.values[0];
        await component.update(buildComposerView(state, sessionId));
        return;
      }

      if (action === 'mention') {
        state.payload.mention = component.values[0];
        await component.update(buildComposerView(state, sessionId));
        return;
      }

      if (action === 'role') {
        state.payload.mention = component.values[0];
        await component.update(buildComposerView(state, sessionId));
        return;
      }

      if (action === 'edit') {
        await component.showModal(buildEditModal(state, sessionId));
        const submitted = await component.awaitModalSubmit({
          filter: (m) => m.user.id === interaction.user.id && m.customId === buildId(sessionId, 'edit_modal'),
          time: COMPOSER_TIMEOUT_MS,
        }).catch(() => null);
        if (!submitted) return;

        try {
          state.payload = normalizeAnnouncementPayload({
            ...state.payload,
            title: submitted.fields.getTextInputValue('title'),
            description: submitted.fields.getTextInputValue('description'),
            color: submitted.fields.getTextInputValue('color'),
            thumbnailUrl: submitted.fields.getTextInputValue('thumbnail_url'),
            imageUrl: submitted.fields.getTextInputValue('image_url'),
          });
        } catch (error) {
          await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: error.message,
          });
          return;
        }

        await submitted.update(buildComposerView(state, sessionId));
        return;
      }

      if (action === 'save_template') {
        await component.showModal(buildTemplateModal(sessionId));
        const submitted = await component.awaitModalSubmit({
          filter: (m) => m.user.id === interaction.user.id && m.customId === buildId(sessionId, 'template_modal'),
          time: COMPOSER_TIMEOUT_MS,
        }).catch(() => null);
        if (!submitted) return;

        try {
          const name = submitted.fields.getTextInputValue('name');
          const saved = await saveAnnouncementTemplate(client, interaction.guildId, name, state.payload);
          await submitted.reply({
            embeds: [successEmbed('Template Saved', `Template \`${saved.name}\` is ready to use.`)],
            flags: MessageFlags.Ephemeral,
          });
        } catch (error) {
          await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: error.message,
          });
        }
        return;
      }

      if (action === 'send') {
        let normalized;
        try {
          normalized = normalizeAnnouncementPayload(state.payload);
        } catch (error) {
          await replyUserError(component, {
            type: ErrorTypes.VALIDATION,
            message: error.message,
          });
          return;
        }

        await component.deferUpdate();
        if (state.runAt) {
          const job = await addScheduledAnnouncement(
            client,
            interaction.guild,
            interaction.guildId,
            state.channelId,
            state.runAt,
            normalized,
          );
          collector.stop('sent');
          await interaction.editReply({
            embeds: [successEmbed('Announcement Scheduled', `ID: \`${job.id}\`\nChannel: <#${state.channelId}>\nTime: <t:${Math.floor(Date.parse(job.runAt) / 1000)}:F>`)],
            components: [],
          });
        } else {
          const message = await postAnnouncement(interaction.guild, state.channelId, normalized);
          collector.stop('sent');
          await interaction.editReply({
            embeds: [successEmbed('Announcement Posted', `Posted in <#${state.channelId}>. [Jump to message](${message.url})`)],
            components: [],
          });
        }
      }
    } catch (error) {
      await replyUserError(component, {
        type: ErrorTypes.VALIDATION,
        message: error.message || 'Could not update announcement.',
      }).catch(() => {});
    }
  });

  collector.on('end', async (_collected, reason) => {
    if (reason === 'time') {
      await interaction.editReply({
        embeds: [infoEmbed('Composer Expired', 'Run `/ann post` or `/ann schedule` again.')],
        components: [],
      }).catch(() => {});
    }
  });
}
