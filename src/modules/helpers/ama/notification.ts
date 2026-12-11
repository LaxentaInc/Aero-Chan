import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  Guild,
  GuildMember,
  MessageActionRowComponentBuilder,
} from 'discord.js';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import logManager from '../logManager';
import { registerAndPersist } from './buttons';
import type { AMASettings } from './config';
import type { AMAViolationData } from './detection';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// constructs a plain monochrome embed for ama mass-action violation alerts per r6
function createViolationEmbed(
  guild: Guild,
  violator: GuildMember,
  violationData: AMAViolationData,
  actionsPerformed: string[],
  config: AMASettings,
): EmbedBuilder {
  const botDetected = violationData.isBot || violator.user.bot;
  const violationType = violationData.kickThresholdExceeded ? 'Mass Kicks' : 'Mass Bans';
  const actionCount = violationData.kickThresholdExceeded
    ? violationData.kickCount
    : violationData.banCount;
  const threshold = violationData.kickThresholdExceeded
    ? botDetected
      ? config.botKickThreshold || 2
      : config.kickThreshold
    : botDetected
      ? config.botBanThreshold || 2
      : config.banThreshold;

  const accountAgeDays = Math.floor(
    (Date.now() - violator.user.createdTimestamp) / (1000 * 60 * 60 * 24),
  );

  return createPlainEmbed({
    title: `[AMA] Mass Action Prevention Triggered${botDetected ? ' (BOT DETECTED)' : ''}`,
    description: `A ${botDetected ? '**compromised bot**' : 'user'} in **${guild.name}** exceeded the ${violationType} threshold.`,
    fields: [
      {
        name: 'Violator',
        value: [
          `**${botDetected ? 'Bot' : 'User'}:** ${violator.user.username} (${violator.user.id})`,
          `**Mention:** <@${violator.user.id}>`,
          `**Account Age:** ${String(accountAgeDays)} days`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Violation Details',
        value: [
          `**Action Type:** ${violationType}`,
          `**Count:** ${String(actionCount)}/${String(threshold)} ${botDetected ? '(bot threshold)' : '(user threshold)'}`,
          `**Time Window:** ${String(config.timeWindow)}s`,
          `**Last Target:** ${violationData.targetUser.username}`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Actions Taken',
        value: actionsPerformed.length > 0 ? actionsPerformed.join('\n') : 'None',
        inline: false,
      },
    ],
    footer: `Anti-Raid System Active | ${guild.name} | Use /antiraid panel`,
    timestamp: true,
  });
}

function createComponents(
  violator: GuildMember,
): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
  const customId = `ama_whitelist_${violator.id}`;
  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId)
      .setLabel('Whitelist This User')
      .setStyle(ButtonStyle.Success),
  );
  return [row];
}

async function notifyAndLog(
  guild: Guild,
  violator: GuildMember,
  violationData: AMAViolationData,
  actionsPerformed: string[],
  config: AMASettings,
): Promise<void> {
  const moduleName = 'mass-action-protection';
  try {
    const embed = createViolationEmbed(guild, violator, violationData, actionsPerformed, config);
    const components = createComponents(violator);
    const relatedMessages: { channelId: string; messageId: string }[] = [];

    if (config.notifyOwner) {
      try {
        const owner = await guild.fetchOwner();
        const sentMessage = await owner.send({ embeds: [embed], components });
        relatedMessages.push({
          channelId: sentMessage.channel.id,
          messageId: sentMessage.id,
        });
      } catch (error: unknown) {
        logger.warn(`[${moduleName}] failed to notify owner in ${guild.id}: ${formatError(error)}`);
      }
    }

    if (config.logActions) {
      try {
        const alertMsg = await logManager.logAlert(guild, { embed, components });
        if (alertMsg !== false && alertMsg !== null) {
          relatedMessages.push({
            channelId: alertMsg.channel.id,
            messageId: alertMsg.id,
          });
        }
      } catch (error: unknown) {
        logger.error(`[${moduleName}] failed to log violation in ${guild.id}: ${formatError(error)}`);
      }
    }

    if (relatedMessages.length > 0) {
      const customId = `ama_whitelist_${violator.id}`;
      await registerAndPersist(guild.id, customId, {
        type: 'whitelist_user',
        targetId: violator.id,
        guildId: guild.id,
        relatedMessages,
      });
    }
  } catch (error: unknown) {
    logger.error(`[${moduleName}] notifyAndLog failed: ${formatError(error)}`);
  }
}

export { notifyAndLog, createViolationEmbed };
export default {
  notifyAndLog,
  createViolationEmbed,
};
