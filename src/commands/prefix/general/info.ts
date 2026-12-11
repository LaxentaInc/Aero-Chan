import { Message, TextChannel } from 'discord.js';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';

const MIGRATION_URL =
  'https://discord.com/oauth2/authorize?client_id=1467464381771288766&permissions=8866461766385143&integration_type=0&scope=bot';
const PRODUCT_WEBSITE = 'https://colorwall.xyz';
const SUPPORT_SERVER = 'https://discord.gg/C9t8dQABgY';

function formatUptime(ms: number): string {
  let seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  return `${String(days)}d ${String(hours)}h ${String(minutes)}m ${String(seconds)}s`;
}

// displays plain-styled application information, product links, and the 1,000-server migration notice
export default {
  name: 'info',
  description: 'Displays bot information, control notice, and migration link.',
  async execute(message: Message): Promise<void> {
    try {
      const client = message.client;
      const botUser = client.user;
      const uptime = formatUptime(client.uptime);
      const userCount = client.guilds.cache.reduce(
        (total, guild) => total + guild.memberCount,
        0,
      );

      const embed = createPlainEmbed({
        title: 'App Information',
        description:
          'Aero itself has no website or web dashboard for now and is controlled only inside Discord (`/automod panel`, `/antiraid panel`, `/help`, or mentioning `@Aero`).',
        fields: [
          {
            name: 'Bot Name',
            value: botUser.username,
            inline: true,
          },
          {
            name: 'Bot ID',
            value: botUser.id,
            inline: true,
          },
          {
            name: 'Created At',
            value: botUser.createdAt.toDateString(),
            inline: true,
          },
          {
            name: 'Server Count',
            value: String(client.guilds.cache.size),
            inline: true,
          },
          {
            name: 'User Count',
            value: String(userCount),
            inline: true,
          },
          {
            name: 'Uptime',
            value: uptime,
            inline: true,
          },
          {
            name: 'Product Website',
            value: PRODUCT_WEBSITE,
            inline: true,
          },
          {
            name: 'Support Server',
            value: SUPPORT_SERVER,
            inline: true,
          },
          {
            name: 'GitHub',
            value: 'https://github.com/laxentainc',
            inline: true,
          },
          {
            name: 'Notice: Migration & 1,000-Server Shutdown',
            value:
              `Aero will be migrated once it reaches 1,000 servers, only 1k servers can have this bot, you could keep it as an antique maybe. Please migrate to Aero here: ${MIGRATION_URL}`,
            inline: false,
          },
        ],
        footer: {
          text: 'Presented to you by https://github.com/LaxentaInc',
          iconURL: botUser.displayAvatarURL(),
        },
        timestamp: true,
      });

      embed.setThumbnail(botUser.displayAvatarURL());

      if (message.channel.isTextBased() && !message.channel.isDMBased()) {
        await (message.channel as TextChannel).send({ embeds: [embed] });
      } else {
        await message.reply({ embeds: [embed] });
      }
    } catch (error: unknown) {
      logger.error(
        `[Prefix:info] error sending bot info: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  },
};
