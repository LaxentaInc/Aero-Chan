import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Guild,
  GuildMember,
  MessageActionRowComponentBuilder,
} from 'discord.js';
import type NodeCache from 'node-cache';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import logManager from '../logManager';
import { registerAndPersist } from './buttons';
import type { AntiSpamSettings } from './config';
import type { SpamPunishmentContext, SpamViolation } from './punishment';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// formats spam violations for plain-text embeds without decorative emojis
function formatViolationList(violations: SpamViolation[]): string {
  return violations
    .map((v) => {
      switch (v.type) {
        case 'message_spam':
          return `Message spam: ${String(v.data.count ?? 0)} messages in ${String(v.data.timeWindow ?? 0)}s`;
        case 'link_spam': {
          const rawLinks = Array.isArray(v.data.links)
            ? v.data.links
            : typeof v.data.links === 'string'
              ? [v.data.links]
              : [];
          const safeLinks = rawLinks
            .map((l) => {
              const clean = l.replace(/(https?:\/\/)?(www\.)?/i, '');
              const parts = clean.split('/');
              if (parts.length > 1) {
                const domain = parts[0] ?? '';
                const pathPart = parts.slice(1).join('/');
                return `${domain}/${pathPart.substring(0, 2)}****`;
              }
              return clean;
            })
            .join(', ');
          return `Link spam: \`${safeLinks || 'blocked link'}\``;
        }
        case 'image_spam':
          return `Image spam: ${String(v.data.count ?? 0)} images in ${String(v.data.timeWindow ?? 0)}s`;
        case 'webhook_spam':
          return `Webhook spam: ${String(v.data.count ?? 0)} messages in ${String(v.data.timeWindow ?? 0)}s`;
        case 'manual_warn':
          return `Manual warning by ${v.data.moderator ?? 'Moderator'}: ${v.data.reason ?? 'Spam'}`;
        default:
          return 'Spam detected';
      }
    })
    .join('\n');
}

// sends channel and optional dm warnings; safely handles null targetMember for webhook messages
async function sendWarnings(
  context: SpamPunishmentContext & {
    channel: { id: string; send?: (opts: unknown) => Promise<{ delete: () => Promise<unknown> } | unknown> };
  },
  targetMember: GuildMember | null | undefined,
  violations: SpamViolation[],
  strikes: number,
  config: Partial<AntiSpamSettings>,
): Promise<void> {
  const violationText = violations
    .map((v) => {
      switch (v.type) {
        case 'message_spam':
          return `Sending messages too fast (${String(v.data.count ?? 0)} in ${String(v.data.timeWindow ?? 0)}s)`;
        case 'link_spam': {
          const rawLinks = Array.isArray(v.data.links)
            ? v.data.links
            : typeof v.data.links === 'string'
              ? [v.data.links]
              : [];
          return `Posting blocked links: ${rawLinks.slice(0, 2).join(', ')}`;
        }
        case 'image_spam':
          return `Posting images too fast (${String(v.data.count ?? 0)} in ${String(v.data.timeWindow ?? 0)}s)`;
        case 'webhook_spam':
          return `Webhook spam detected (${String(v.data.count ?? 0)} in ${String(v.data.timeWindow ?? 0)}s)`;
        case 'manual_warn':
          return `Manually warned by **${v.data.moderator ?? 'Moderator'}**: ${v.data.reason ?? 'Spam'}`;
        default:
          return 'Spam detected';
      }
    })
    .join('\n');

  const maxStrikes = config.maxStrikes ?? 3;
  const strikeExpiry = config.strikeExpiry ?? 10800;
  const timeoutDuration = config.timeoutDuration ?? 300;
  const expiryTime = Math.floor((Date.now() + strikeExpiry * 1000) / 1000);

  const punishmentInfo =
    config.punishmentType === 'timeout'
      ? `timed out for ${String(Math.round(timeoutDuration / 60))} minutes`
      : config.punishmentType === 'kick'
        ? 'kicked from the server'
        : 'banned from the server';

  if (config.sendWarningInChannel === true && typeof context.channel.send === 'function') {
    try {
      const warningEmbed = createPlainEmbed({
        description: [
          `**Warning ${String(strikes)}/${String(maxStrikes)}**`,
          `**Reason:** ${violationText}`,
          strikes >= maxStrikes
            ? `**Next violation will result in ${punishmentInfo}.**`
            : targetMember !== null && targetMember !== undefined
              ? '**Action:** Temporary 10 second timeout applied.'
              : '**Action:** Spam message removed.',
        ].join('\n'),
      });

      const payload: { content?: string; embeds: [typeof warningEmbed] } = {
        embeds: [warningEmbed],
      };
      if (targetMember !== null && targetMember !== undefined) {
        payload.content = `<@${targetMember.id}>`;
      }

      const channelWarning = await context.channel.send(payload);
      const deleteAfter = config.deleteWarningAfter ?? 3;
      if (
        channelWarning !== null &&
        channelWarning !== undefined &&
        typeof channelWarning === 'object' &&
        'delete' in channelWarning &&
        typeof (channelWarning as { delete: unknown }).delete === 'function' &&
        deleteAfter > 0
      ) {
        const timer = setTimeout(() => {
          void (channelWarning as { delete: () => Promise<unknown> })
            .delete()
            .catch((err: unknown) => {
              logger.warn(`[SpamProtection] could not delete warning message: ${formatError(err)}`);
            });
        }, deleteAfter * 2000);
        timer.unref();
      }
    } catch (err: unknown) {
      logger.warn(`[SpamProtection] failed sending channel warning: ${formatError(err)}`);
    }
  }

  if (config.sendWarningDM === true && targetMember !== null && targetMember !== undefined) {
    const dmEmbed = createPlainEmbed({
      title: 'Violation Strike',
      description: [
        `You received a spam warning in **${context.guild.name}**.`,
        '',
        `**Strike:** ${String(strikes)}/${String(maxStrikes)}`,
        `**Reason:** ${violationText}`,
        '',
        strikes >= maxStrikes
          ? `**Next violation will result in being ${punishmentInfo}.**`
          : `You have been timed out for 10 seconds. ${String(maxStrikes - strikes)} warning(s) remaining before being ${punishmentInfo}.`,
        '',
        `Strikes expire <t:${String(expiryTime)}:R> (resets in ${String(Math.round(strikeExpiry / 60))} minutes).`,
      ].join('\n'),
      footer: `Strike ${String(strikes)}/${String(maxStrikes)}`,
      timestamp: true,
    });

    await targetMember.send({ embeds: [dmEmbed] }).catch((err: unknown) => {
      logger.warn(`[SpamProtection] could not dm warning to ${targetMember.id}: ${formatError(err)}`);
    });
  }
}

// sends punishment notification dm to the punished member
async function sendPunishmentDM(
  context: SpamPunishmentContext,
  targetMember: GuildMember | null | undefined,
  violations: SpamViolation[],
  punishmentType: string,
  punishmentDetails: string,
  config: Partial<AntiSpamSettings>,
): Promise<void> {
  if (targetMember === null || targetMember === undefined) return;
  try {
    const violationList = formatViolationList(violations);
    const maxStrikes = config.maxStrikes ?? 3;
    const embed = createPlainEmbed({
      title: 'AntiSpam Violation',
      description: [
        `You have been **${punishmentType.toLowerCase()}** in **${context.guild.name}** for spam violations.`,
        '',
        `**Action:** ${punishmentType}${punishmentDetails.length > 0 ? ` (${punishmentDetails})` : ''}`,
        `**Reason:**\n${violationList}`,
        '',
        `Exceeded maximum strike limit (${String(maxStrikes)}/${String(maxStrikes)}).`,
      ].join('\n'),
      footer: `${context.guild.name} | AntiSpam`,
      timestamp: true,
    });

    await targetMember.send({ embeds: [embed] }).catch((err: unknown) => {
      logger.warn(`[SpamProtection] could not dm punishment notice to ${targetMember.id}: ${formatError(err)}`);
    });
  } catch (err: unknown) {
    logger.warn(`[SpamProtection] sendPunishmentDM failed: ${formatError(err)}`);
  }
}

function createComponents(
  targetMember: GuildMember,
): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`whitelist_spam_user_${targetMember.id}`)
      .setLabel('Whitelist This User')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`remove_punishment_${targetMember.id}`)
      .setLabel('Remove Punishment')
      .setStyle(ButtonStyle.Secondary),
  );
  return [row];
}

function createTrustedComponents(
  targetMember: GuildMember,
): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`unwhitelist_spam_user_${targetMember.id}`)
      .setLabel('Unwhitelist User')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`punish_spam_user_${targetMember.id}`)
      .setLabel('Punish User')
      .setStyle(ButtonStyle.Danger),
  );
  return [row];
}

// sends alert to aero-alerts and server owner dm with persisted interactive buttons
async function notifyPunishment(
  context: SpamPunishmentContext,
  targetMember: GuildMember | null | undefined,
  violations: SpamViolation[],
  config: Partial<AntiSpamSettings>,
  recentNotifications: NodeCache,
): Promise<void> {
  if (targetMember === null || targetMember === undefined) return;
  const notifKey = `${context.guild.id}:${targetMember.id}`;
  const debounceMs = config.notificationDebounce ?? 10000;
  const lastNotif = recentNotifications.get<number>(notifKey);
  if (lastNotif !== undefined && Date.now() - lastNotif < debounceMs) {
    return;
  }
  recentNotifications.set(notifKey, Date.now());

  try {
    const violationList = formatViolationList(violations);
    const rawType = config.punishmentType ?? 'timeout';
    const punishmentType = rawType.charAt(0).toUpperCase() + rawType.slice(1);

    const finalEmbed = createPlainEmbed({
      title: 'AntiSpam Action Taken',
      fields: [
        { name: 'User', value: `${targetMember.user.tag} (${targetMember.id})`, inline: true },
        { name: 'Action', value: punishmentType, inline: true },
        { name: 'Channel', value: `<#${context.channel.id}>`, inline: true },
        { name: 'Violations', value: violationList, inline: false },
      ],
      footer: 'AntiSpam | Use /antiraid panel to configure',
      timestamp: true,
    });

    const components = createComponents(targetMember);
    const customId = `whitelist_spam_user_${targetMember.id}`;
    const relatedMessages: { channelId: string; messageId: string }[] = [];

    try {
      const alertMsg = await logManager.logAlert(context.guild, {
        embed: finalEmbed,
        components,
      });
      if (alertMsg !== false && alertMsg !== null) {
        relatedMessages.push({
          channelId: alertMsg.channel.id,
          messageId: alertMsg.id,
        });
      }
    } catch (e: unknown) {
      logger.error(`[SpamProtection] failed logging alert to aero-alerts: ${formatError(e)}`);
    }

    if (config.notifyOwner === true) {
      try {
        const owner = await context.guild.fetchOwner();
        const sentMsg = await owner.send({
          embeds: [finalEmbed],
          components,
        });
        relatedMessages.push({
          channelId: sentMsg.channel.id,
          messageId: sentMsg.id,
        });
      } catch (e: unknown) {
        logger.warn(`[SpamProtection] failed notifying owner for ${context.guild.id}: ${formatError(e)}`);
      }
    }

    if (relatedMessages.length > 0) {
      await registerAndPersist(context.guild.id, customId, {
        type: 'whitelist_user',
        targetId: targetMember.id,
        guildId: context.guild.id,
        relatedMessages,
      });
      await registerAndPersist(context.guild.id, `remove_punishment_${targetMember.id}`, {
        type: 'remove_punishment',
        targetId: targetMember.id,
        guildId: context.guild.id,
        punishmentType: rawType,
        relatedMessages,
      });
    }
  } catch (err: unknown) {
    logger.error(`[SpamProtection] failed to send notification: ${formatError(err)}`);
  }
}

// notifies owner and aero-alerts when a trusted/whitelisted user triggers spam rules
async function notifyTrustedSpam(
  context: SpamPunishmentContext,
  targetMember: GuildMember | null | undefined,
  violations: SpamViolation[],
  config: Partial<AntiSpamSettings>,
  recentNotifications: NodeCache,
): Promise<void> {
  if (targetMember === null || targetMember === undefined) return;
  const notifKey = `${context.guild.id}:${targetMember.id}:trusted`;
  const debounceMs = config.notificationDebounce ?? 10000;
  const lastNotif = recentNotifications.get<number>(notifKey);
  if (lastNotif !== undefined && Date.now() - lastNotif < debounceMs) {
    return;
  }
  recentNotifications.set(notifKey, Date.now());

  try {
    const violationList = formatViolationList(violations);
    const finalEmbed = createPlainEmbed({
      title: 'Whitelisted User Spam Detected',
      fields: [
        { name: 'User', value: `${targetMember.user.tag} (${targetMember.id})`, inline: true },
        { name: 'Status', value: 'Whitelisted (No Action Taken)', inline: true },
        { name: 'Channel', value: `<#${context.channel.id}>`, inline: true },
        { name: 'Violations', value: violationList, inline: false },
      ],
      footer: 'AntiSpam | Use /antiraid panel to configure',
      timestamp: true,
    });

    const components = createTrustedComponents(targetMember);
    const relatedMessages: { channelId: string; messageId: string }[] = [];

    try {
      const alertMsg = await logManager.logAlert(context.guild, {
        embed: finalEmbed,
        components,
      });
      if (alertMsg !== false && alertMsg !== null) {
        relatedMessages.push({
          channelId: alertMsg.channel.id,
          messageId: alertMsg.id,
        });
      }
    } catch (e: unknown) {
      logger.error(`[SpamProtection] failed logging trusted spam alert: ${formatError(e)}`);
    }

    if (config.notifyOwner === true) {
      try {
        const owner = await context.guild.fetchOwner();
        const sentMsg = await owner.send({
          embeds: [finalEmbed],
          components,
        });
        relatedMessages.push({
          channelId: sentMsg.channel.id,
          messageId: sentMsg.id,
        });
      } catch (e: unknown) {
        logger.warn(`[SpamProtection] failed notifying owner about trusted spam: ${formatError(e)}`);
      }
    }

    if (relatedMessages.length > 0) {
      await registerAndPersist(context.guild.id, `unwhitelist_spam_user_${targetMember.id}`, {
        type: 'unwhitelist_user',
        targetId: targetMember.id,
        guildId: context.guild.id,
        relatedMessages,
      });
      await registerAndPersist(context.guild.id, `punish_spam_user_${targetMember.id}`, {
        type: 'punish_user',
        targetId: targetMember.id,
        guildId: context.guild.id,
        violations,
        relatedMessages,
      });
    }
  } catch (err: unknown) {
    logger.error(`[SpamProtection] failed to send trusted notification: ${formatError(err)}`);
  }
}

// logs webhook spam alerts safely without requiring a GuildMember instance
async function notifyWebhookSpam(
  guild: Guild,
  channelId: string,
  webhookId: string,
  violations: SpamViolation[],
): Promise<void> {
  try {
    const embed = createPlainEmbed({
      title: 'Webhook Spam Mitigated',
      fields: [
        { name: 'Webhook ID', value: webhookId, inline: true },
        { name: 'Channel', value: `<#${channelId}>`, inline: true },
        { name: 'Violations', value: formatViolationList(violations), inline: false },
      ],
      footer: 'AntiSpam | Webhook Protection',
      timestamp: true,
    });
    await logManager.logAlert(guild, { embed });
  } catch (err: unknown) {
    logger.error(`[SpamProtection] failed logging webhook spam alert: ${formatError(err)}`);
  }
}

export { sendWarnings, sendPunishmentDM, notifyPunishment, notifyTrustedSpam, notifyWebhookSpam };
export default {
  sendWarnings,
  sendPunishmentDM,
  notifyPunishment,
  notifyTrustedSpam,
  notifyWebhookSpam,
};
