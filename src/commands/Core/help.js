import {
    SlashCommandBuilder,
} from "discord.js";
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed } from "../../utils/embeds.js";
import {
    createSelectMenu,
} from "../../utils/components.js";
import { sortCategories, formatCategoryName } from "../../config/commands/commandCategories.js";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CATEGORY_SELECT_ID = "help-category-select";
const ALL_COMMANDS_ID = "help-all-commands";
const HELP_MENU_TIMEOUT_MS = 5 * 60 * 1000;

export async function createInitialHelpMenu(client) {
    const commandsPath = path.join(__dirname, "../../commands");
    const categoryDirs = sortCategories(
        (await fs.readdir(commandsPath, { withFileTypes: true }))
            .filter((dirent) => dirent.isDirectory())
            .map((dirent) => dirent.name),
    );

    const options = [
        {
            label: "All Commands",
            description: "Browse every available command in a single list",
            value: ALL_COMMANDS_ID,
        },
        ...categoryDirs.map((category) => {
            const categoryName = formatCategoryName(category);
            return {
                label: categoryName,
                description: `View commands in the ${categoryName} category`,
                value: category,
            };
        }),
    ];

    const botName = "Cudane";
    const embed = createEmbed({
        title: `${botName} Help`,
        description: 'Configure your server or browse commands.',
        color: 'primary',
        thumbnail: client.user?.displayAvatarURL?.({ size: 1024 }),
        fields: [
            {
                name: 'Getting Started',
                value: [
                    'Run `/rc` to configure the bot.',
                    'Use `/cmds dashboard` to enable features.',
                    'Select a category to browse commands.',
                ].join('\n'),
                inline: false,
            },
            {
                name: 'How It Works',
                value: [
                    'Dashboards manage features.',
                    'Settings are saved per server.',
                    'Use slash or prefix commands.',
                ].join('\n'),
                inline: false,
            },
        ],
    });

    embed.setFooter({ text: botName });
    embed.setTimestamp();

    const selectRow = createSelectMenu(
        CATEGORY_SELECT_ID,
        "Select to view the commands",
        options,
    );

    return {
        embeds: [embed],
        components: [selectRow],
    };
}


export default {
    category: 'Core',
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName("help")
        .setDescription("Displays the help menu with all available commands"),

    async execute(interaction, guildConfig, client) {
        
        await InteractionHelper.safeDefer(interaction);
        
        const { embeds, components } = await createInitialHelpMenu(client);

        await InteractionHelper.safeEditReply(interaction, {
            embeds,
            components,
        });

        setTimeout(async () => {
            try {
                if (!InteractionHelper.isInteractionValid(interaction)) {
                    return;
                }

                const closedEmbed = createEmbed({
                    title: "Help menu closed",
                    description: "Run /help to reopen it.",
                    color: "secondary",
                });

                await InteractionHelper.safeEditReply(interaction, {
                    embeds: [closedEmbed],
                    components: [],
                });
            } catch (error) {
                logger.debug('Help menu close edit failed (interaction may have expired):', error?.message);
            }
        }, HELP_MENU_TIMEOUT_MS);
    },
};