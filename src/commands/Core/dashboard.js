import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { openControlCenter } from '../../services/dashboard/discordControlCenter.js';

export default {
  category: 'Core',
  cooldown: 2,
  data: new SlashCommandBuilder()
    .setName('dashboard')
    .setDescription('Open the Xuto Control Center to customize prefixes, commands, access, branding, and texts')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false),

  async execute(interaction, guildConfig, client) {
    await openControlCenter(interaction, client || interaction.client, guildConfig);
  },
};
