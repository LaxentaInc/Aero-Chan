import {
  ChatInputCommandInteraction,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import GuildPrefix from '../../../models/GuildPrefix';
import { getRedisClient } from '../../../utils/redisClient';
import { REDIS_KEYS, REDIS_TTL } from '../../../cache/redisCache';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { logger } from '../../../utils/logger';
import type { ExtendedClient } from '../../../types/client';

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// slash /setprefix command writing through l1 cache, redis (aero:prefix:{guildId}), and mongodb GuildPrefix
export default {
  data: new SlashCommandBuilder()
    .setName('setprefix')
    .setDescription('Set a custom prefix for this server.')
    .addStringOption((option) =>
      option
        .setName('prefix')
        .setDescription('The new prefix to set (must be one character).')
        .setRequired(true),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guild === null) {
      await interaction.reply({
        content: 'This command can only be used inside a server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const newPrefix = interaction.options.getString('prefix', true);
    if (newPrefix.length !== 1) {
      await interaction.reply({
        content: 'The prefix must be exactly **one character**.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const guildId = interaction.guild.id;
    const extClient = interaction.client as ExtendedClient;

    try {
      await GuildPrefix.findOneAndUpdate(
        { guildId },
        { guildId, prefix: newPrefix },
        { new: true, upsert: true },
      );

      extClient.prefixCache.set(guildId, newPrefix);

      const redis = getRedisClient();
      if (redis.isAvailable()) {
        const wrote = await redis.set(
          REDIS_KEYS.prefix(guildId),
          newPrefix,
          REDIS_TTL.PREFIX,
        );
        if (!wrote) {
          logger.warn(`[Slash:setprefix] redis.set returned false for guild ${guildId}`);
        }
      }

      const embed = createPlainEmbed({
        title: 'Prefix Updated',
        description: `The new server prefix is \`${newPrefix}\`.`,
      });
      await interaction.reply({
        embeds: [embed],
        flags: MessageFlags.Ephemeral,
      });
      logger.info(`[Slash:setprefix] prefix updated for guild ${guildId}: ${newPrefix}`);
    } catch (error: unknown) {
      logger.error(
        `[Slash:setprefix] error updating prefix for guild ${guildId}: ${formatErrorMessage(error)}`,
      );
      await interaction.reply({
        content: 'There was an error updating the prefix. Please try again later.',
        flags: MessageFlags.Ephemeral,
      });
    }
  },
};
