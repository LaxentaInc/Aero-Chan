import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Guild,
  GuildBasedChannel,
  PermissionFlagsBits,
  TextChannel,
} from 'discord.js';
import { logger } from '../utils/logger';
import { createPlainEmbed } from '../utils/plainEmbed';

const MIGRATION_URL =
  'https://discord.com/oauth2/authorize?client_id=1467464381771288766&permissions=8866461766385143&integration_type=0&scope=bot';
const PRODUCT_WEBSITE = 'https://colorwall.xyz';
const SUPPORT_SERVER = 'https://discord.gg/C9t8dQABgY';

interface LogManagerModule {
  getLogChannel?: (guild: Guild) => Promise<TextChannel | null>;
  getAlertChannel?: (guild: Guild) => Promise<TextChannel | null>;
}

interface ConfigUpdatableModule {
  updateConfig?: (
    guildId: string,
    update: { logChannelId: string },
  ) => Promise<unknown>;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getDiscordErrorCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'number' ? code : undefined;
  }
  return undefined;
}

function unwrapModule(raw: unknown): unknown {
  if (typeof raw === 'object' && raw !== null && 'default' in raw) {
    return raw.default;
  }
  return raw;
}

function canSendEmbedsToChannel(
  channel: GuildBasedChannel | null | undefined,
  guild: Guild,
): channel is TextChannel {
  if (channel === null || channel === undefined) {
    return false;
  }
  if (channel.type !== ChannelType.GuildText) {
    return false;
  }
  const me = guild.members.me;
  if (me === null) {
    return false;
  }
  const perms = channel.permissionsFor(me);
  return (
    perms.has(PermissionFlagsBits.ViewChannel) &&
    perms.has(PermissionFlagsBits.SendMessages) &&
    perms.has(PermissionFlagsBits.EmbedLinks)
  );
}

// handles guild join welcome + migration notice and default protection log channel setup
export default {
  name: 'guildCreate',
  async execute(guild: Guild, client: Client): Promise<void> {
    try {
      logger.info(`[GuildCreate] joined new guild: ${guild.name} (${guild.id})`);

      // allow discord guild caches to settle before inspecting channels and member permissions
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1000);
      });

      try {
        const me = guild.members.me;
        if (me === null) {
          logger.warn(
            `[GuildCreate] guild.members.me is null for ${guild.name} (${guild.id}); skipping welcome message`,
          );
        } else {
          let targetChannel: TextChannel | null = null;
          if (canSendEmbedsToChannel(guild.systemChannel, guild)) {
            targetChannel = guild.systemChannel;
          } else {
            const fallback = guild.channels.cache.find((ch) =>
              canSendEmbedsToChannel(ch, guild),
            );
            targetChannel = fallback !== undefined && canSendEmbedsToChannel(fallback, guild)
              ? fallback
              : null;
          }

          if (targetChannel !== null) {
            const botName = client.user?.username ?? 'Aero';
            const avatarUrl = client.user?.displayAvatarURL({ size: 256 });

            const embed = createPlainEmbed({
              title: `Welcome ${botName} - Important Migration Notice`,
              description: [
                `Thanks for adding **${botName}** to **${guild.name}**.`,
                '',
                '[Notice] **This version of Aero will be shut down once it reaches 1,000 servers.** Please migrate your server to the new bot instance as soon as possible:',
                `Migration Invite: ${MIGRATION_URL}`,
                '',
                `Main Product Website: ${PRODUCT_WEBSITE}`,
                'Note: The bot itself has no website or web dashboard for now and is controlled only inside Discord (`/automod panel`, `/antiraid panel`, `/help`, or mentioning `@Aero`).',
              ].join('\n'),
              fields: [
                {
                  name: 'Core Protection & Controls',
                  value:
                    '- `/antiraid panel` - Manage AntiNuke, AntiSpam, APA, AMA, BotProtection, AgeVerify, and MassJoin\n' +
                    '- `/automod panel` - Configure local in-Discord chat filters and moderation actions\n' +
                    '- `/help` - View available commands and utilities',
                  inline: false,
                },
                {
                  name: 'Natural-Language Commands (Aero)',
                  value:
                    'You can also run commands just by starting a sentence with `Aero` (or mentioning `@Aero` / `!aero`):\n' +
                    '- `Aero, play this song`\n' +
                    '- `Aero, time out this member`\n' +
                    '- `Aero set my birthday`\n' +
                    '- `Aero create this channel`',
                  inline: false,
                },
                {
                  name: 'Important Setup Note',
                  value:
                    'Ensure Aero has a role positioned above the roles of members and moderators you want protection modules to manage.',
                  inline: false,
                },
              ],
              footer: {
                text: 'Aero Antiraid & Music | /help | (Windows)Desktop customization app by us: https://colorwall.xyz',
                iconURL: me.displayAvatarURL(),
              },
              timestamp: true,
            });

            if (avatarUrl !== undefined) {
              embed.setThumbnail(avatarUrl);
            }

            const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setLabel('Migrate to New Bot')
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

            await targetChannel.send({
              embeds: [embed],
              components: [row],
            });
            logger.info(`[GuildCreate] sent welcome and migration notice to ${guild.name}`);
          } else {
            logger.warn(
              `[GuildCreate] no writable text channel with embed permissions found in ${guild.name} (${guild.id})`,
            );
          }
        }
      } catch (welcomeError: unknown) {
        logger.warn(
          `[GuildCreate] failed to send welcome message to ${guild.name} (${guild.id}): ${formatErrorMessage(welcomeError)}`,
        );
      }
    } catch (error: unknown) {
      logger.error(`[GuildCreate] unexpected error handling join for ${guild.name} (${guild.id}):`, {
        message: formatErrorMessage(error),
        guildId: guild.id,
        stack: error instanceof Error ? error.stack : undefined,
      });
    }

    // auto-create default protection log/alert channels and bind logChannelId across active protection modules
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const logManager = unwrapModule(require('../modules/helpers/logManager')) as LogManagerModule;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const apa = unwrapModule(require('../modules/APA')) as ConfigUpdatableModule;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const antiNuke = unwrapModule(require('../modules/AntiNuke')) as ConfigUpdatableModule;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const antiSpam = unwrapModule(require('../modules/AntiSpam')) as ConfigUpdatableModule;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const botProtection = unwrapModule(require('../modules/helpers/bot-protection')) as ConfigUpdatableModule;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ageVerify = unwrapModule(require('../modules/ageVerify')) as ConfigUpdatableModule;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ama = unwrapModule(require('../modules/AMA')) as ConfigUpdatableModule;

      if (typeof logManager.getLogChannel !== 'function') {
        return;
      }

      logger.info(`[GuildCreate] creating default log channels for ${guild.name}...`);
      const logChannel = await logManager.getLogChannel(guild);
      if (typeof logManager.getAlertChannel === 'function') {
        await logManager.getAlertChannel(guild);
      }

      if (logChannel !== null) {
        const configUpdate = { logChannelId: logChannel.id };
        const updaters = [apa, antiNuke, antiSpam, botProtection, ageVerify, ama]
          .map((mod) => (typeof mod.updateConfig === 'function' ? mod.updateConfig(guild.id, configUpdate) : null))
          .filter((p): p is Promise<unknown> => p !== null);

        await Promise.all(updaters);
        logger.info(`[GuildCreate] updated module configs with log channel for ${guild.name}`);

        const logEmbed = createPlainEmbed({
          title: 'Log Channel Configured',
          description:
            'This channel has been automatically configured as the default log channel for Anti-Nuke, Anti-Spam, APA, AMA, AgeVerify, and Bot Protection modules.',
          timestamp: true,
        });

        try {
          await logChannel.send({ embeds: [logEmbed] });
        } catch (sendError: unknown) {
          const code = getDiscordErrorCode(sendError);
          if (code === 50001 || code === 50013) {
            logger.warn(
              `[GuildCreate] missing permission to confirm log channel in ${guild.name} (${String(code)})`,
            );
          } else {
            logger.error(
              `[GuildCreate] failed sending log channel confirmation in ${guild.name}: ${formatErrorMessage(sendError)}`,
            );
          }
        }
      }
    } catch (logError: unknown) {
      logger.error(
        `[GuildCreate] failed to setup log channel for ${guild.name} (${guild.id}): ${formatErrorMessage(logError)}`,
      );
    }
  },
};
