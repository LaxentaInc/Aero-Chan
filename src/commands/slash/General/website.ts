import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
} from 'discord.js';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';

const WEBSITE_URL = 'https://colorwall.xyz';
const SUPPORT_SERVER = 'https://discord.gg/C9t8dQABgY';

// displays colorwall.xyz product info while clarifying that aero has no web dashboard and is controlled in discord
export default {
  data: new SlashCommandBuilder()
    .setName('colorwall')
    .setDescription('Check out ColorWall, our main product website!')
    .setIntegrationTypes(0, 1)
    .setContexts(0, 1, 2),
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      const embed = createPlainEmbed({
        title: 'ColorWall',
        description:
          'Check out our main product website at **https://colorwall.xyz**.\n\n' +
          'Note: The Aero bot itself has no website or web dashboard for now and is controlled only inside Discord (`/automod panel`, `/antiraid panel`, `/help`, or mentioning `@Aero`).',
        fields: [
          {
            name: 'ColorWall Highlights',
            value:
              '- Ambient and cinematic desktop customization for Windows 10/11\n' +
              '- Built with Rust + Tauri for low memory footprint\n' +
              '- Free to use at https://colorwall.xyz',
            inline: false,
          },
          {
            name: 'In-Discord Bot Controls',
            value:
              '- `/automod panel` - Configure chat filters and actions\n' +
              '- `/antiraid panel` - Configure protection modules\n' +
              '- `@Aero <request>` or `/ai <request>` - Natural-language command assistant',
            inline: false,
          },
        ],
        footer: {
          text: 'Laxenta Inc | Controlled in Discord only',
          iconURL: interaction.user.displayAvatarURL(),
        },
        timestamp: true,
      });

      embed.setThumbnail(interaction.client.user.displayAvatarURL({ size: 256 }));

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setLabel('Visit ColorWall')
          .setStyle(ButtonStyle.Link)
          .setURL(WEBSITE_URL),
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
        `[Slash:colorwall] error sending website info: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  },
};
