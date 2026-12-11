import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Message,
  TextChannel,
} from 'discord.js';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';

const MIGRATION_URL =
  'https://discord.com/oauth2/authorize?client_id=1467464381771288766&permissions=8866461766385143&integration_type=0&scope=bot';
const PRODUCT_WEBSITE = 'https://colorwall.xyz';
const SUPPORT_SERVER = 'https://discord.gg/C9t8dQABgY';

// sends the replacement bot migration invite link, 1,000-server shutdown notice, and colorwall.xyz reference
export default {
  name: 'invite',
  description: 'Get the migration invite link and official product website.',
  async execute(message: Message): Promise<void> {
    try {
      const embed = createPlainEmbed({
        title: 'Migrate & Invite Aero',
        description: [
          '[Notice] **This bot will be shut down once it reaches 1,000 servers.** Please migrate to our new bot instance using the invite button or link below:',
          MIGRATION_URL,
          '',
          `Main Product Website: ${PRODUCT_WEBSITE}`,
          'Note: The bot itself has no website or web dashboard for now and is controlled only inside Discord (`/automod panel`, `/antiraid panel`, `/help`, or mentioning `@Aero`).',
        ].join('\n'),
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

      if (message.channel.isTextBased() && !message.channel.isDMBased()) {
        await (message.channel as TextChannel).send({
          embeds: [embed],
          components: [row],
        });
      } else {
        await message.reply({
          embeds: [embed],
          components: [row],
        });
      }
    } catch (error: unknown) {
      logger.error(
        `[Prefix:invite] error sending invite embed: ${error instanceof Error ? error.message : String(error)}`,
      );
      await message.reply(
        'An error occurred while generating the invite links. Please try again later.',
      );
    }
  },
};
