import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';

const MIGRATION_URL =
  'https://discord.com/oauth2/authorize?client_id=1467464381771288766&permissions=8866461766385143&integration_type=0&scope=bot';
const PRODUCT_WEBSITE = 'https://colorwall.xyz';
const SUPPORT_SERVER = 'https://discord.gg/C9t8dQABgY';

// slash /invite command presenting the 1,000-server shutdown notice, replacement invite url, and colorwall.xyz
export default {
  data: new SlashCommandBuilder()
    .setName('invite')
    .setIntegrationTypes(0, 1)
    .setContexts(0, 1, 2)
    .setDescription('Get the migration invite link and official product website.'),
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      const embed = createPlainEmbed({
        title: 'Migrate & Invite Aero',
        description: [
          '[Notice] **This bot will be shut down once it reaches 1,000 servers.** Please migrate your server to the new bot instance:',
          MIGRATION_URL,
          '',
          `Main Product Website: ${PRODUCT_WEBSITE}`,
          'Note: The bot itself has no website or web dashboard for now and is controlled only inside Discord (`/automod panel`, `/antiraid panel`, `/help`, or mentioning `@Aero`).',
        ].join('\n'),
        fields: [
          {
            name: 'In-Discord Controls & Features',
            value:
              '- Security & Protection: `/antiraid panel`, `/automod panel`\n' +
              '- Command Assistant: `/aero <request>` or simply type `Aero play midnight city"! or whatever you need.\n' +
              '- Utilities & Music: `/help` and `!help`',
            inline: false,
          },
        ],
        timestamp: true,
      });

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setLabel('Migrate / Invite New Bot')
          .setStyle(ButtonStyle.Link)
          .setURL(MIGRATION_URL),
        new ButtonBuilder()
          .setLabel('ColorWall Website')
          .setStyle(ButtonStyle.Link)
          .setURL(PRODUCT_WEBSITE),
        new ButtonBuilder()
          .setLabel('Support Server')
          .setStyle(ButtonStyle.Link)
          .setURL(SUPPORT_SERVER),
      );

      await interaction.reply({
        embeds: [embed],
        components: [row],
      });
    } catch (error: unknown) {
      logger.error(
        `[Slash:invite] error sending invite buttons: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: 'An error occurred while generating the invite links. Please try again later.',
          flags: MessageFlags.Ephemeral,
        });
      }
    }
  },
};
