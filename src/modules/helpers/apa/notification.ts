import {
  ActionRowBuilder,
  APIEmbedField,
  EmbedBuilder,
  Guild,
  Message,
  MessageActionRowComponentBuilder,
  User,
} from 'discord.js';
import { ActionType } from '../../../types/antiraid';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import logManager from '../logManager';
import {
  buildOwnerActionRow,
  buildWhitelistedActionRow,
  registerAndPersistButtons,
} from './buttons';
import { APASettings, getPermissionName } from './config';
import {
  APAPunishmentResult,
  APAStripResult,
  getActionsTakenMessage,
} from './punishment';
import type { APAButtonRecord } from './storage';

const ownerDmMessages = new Map<string, Message[]>();

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getActionTitle(actionType: ActionType): string {
  const titles: Record<string, string> = {
    ROLE_CREATE: 'Role Created with Dangerous Permissions',
    ROLE_UPDATE: 'Dangerous Permissions Added to Role',
    ROLE_ASSIGN: 'Dangerous Role Assigned by Untrusted User',
  };
  return titles[actionType] ?? 'APA Triggered';
}

function getActionDescription(actionType: ActionType, role: { name: string }): string {
  const descriptions: Record<string, string> = {
    ROLE_CREATE: `Created role **${role.name}** with dangerous permissions`,
    ROLE_UPDATE: `Added dangerous permissions to role **${role.name}**`,
    ROLE_ASSIGN: `Assigned dangerous role **${role.name}** to a member`,
  };
  return descriptions[actionType] ?? 'Performed dangerous permission action';
}

async function disablePreviousButtons(guildId: string, executorId: string): Promise<void> {
  const dmKey = `${guildId}-${executorId}`;
  const previousMessages = ownerDmMessages.get(dmKey) ?? [];
  for (const msg of previousMessages) {
    try {
      await msg.edit({ components: [] });
    } catch (err: unknown) {
      logger.warn(`[APA] could not clear previous dm buttons in ${guildId}: ${formatError(err)}`);
    }
  }
  ownerDmMessages.delete(dmKey);
}

interface APANotificationResults {
  roleNeutralized: boolean;
  stripResult: APAStripResult;
  punishmentResult: APAPunishmentResult;
}

async function prepareNotificationPayload(
  guild: Guild,
  executor: User,
  actionType: ActionType,
  role: { id: string; name: string; position: number },
  dangerousPerms: bigint[],
  results: APANotificationResults,
  config: Partial<APASettings>,
): Promise<{
  embed: EmbedBuilder;
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
  buttonMetas: APAButtonRecord[];
  isWhitelisted: boolean;
}> {
  const owner = await guild.fetchOwner();
  const ownerId = owner.id;
  const isWhitelisted = config.whitelistedUsers?.includes(executor.id) === true;
  const nowSec = Math.floor(Date.now() / 1000);
  let embed: EmbedBuilder;
  let components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
  let buttonMetas: APAButtonRecord[];

  if (isWhitelisted) {
    const { row, unWhitelistId, kickId, banId, stripId } = buildWhitelistedActionRow(executor);
    embed = createPlainEmbed({
      title: 'Whitelisted User Triggered APA',
      description: [
        `A **whitelisted user** performed an action that would normally trigger APA in **${guild.name}**.`,
        'No automatic punishment was taken because they are whitelisted.',
      ].join('\n\n'),
      fields: [
        {
          name: 'Executor',
          value: `${executor.username} (<@${executor.id}>)${executor.bot ? ' [BOT]' : ''}`,
          inline: true,
        },
        {
          name: 'When',
          value: `<t:${String(nowSec)}:R>`,
          inline: true,
        },
        {
          name: 'Action Summary',
          value: getActionDescription(actionType, role),
          inline: false,
        },
        {
          name: 'Dangerous Permissions',
          value: dangerousPerms.map((p) => `- ${getPermissionName(p)}`).join('\n') || 'None',
          inline: false,
        },
      ],
      footer: `APA System | ${guild.name} | Use /antiraid panel`,
      timestamp: true,
    });
    components = [row];
    buttonMetas = [
      { customId: unWhitelistId, type: 'unwhitelist', userId: executor.id, guildId: guild.id, ownerId },
      { customId: kickId, type: 'kick', userId: executor.id, guildId: guild.id, ownerId },
      { customId: banId, type: 'ban', userId: executor.id, guildId: guild.id, ownerId },
      { customId: stripId, type: 'strip', userId: executor.id, guildId: guild.id, ownerId },
    ];
  } else {
    const roleNeutralized = results.roleNeutralized;
    const { row, whitelistId, restoreUserRolesId, restoreRolePermsId } = buildOwnerActionRow(
      executor,
      role.id,
      roleNeutralized,
    );

    const fields: APIEmbedField[] = [
      {
        name: 'Violator',
        value: [
          `**User:** ${executor.username}${executor.bot ? ' [BOT]' : ''}`,
          `**ID:** ${executor.id}`,
          `**Mention:** <@${executor.id}>`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Affected Role',
        value: [
          `**Role:** ${role.name}`,
          `**Mention:** <@&${role.id}>`,
          `**Position:** ${String(role.position)}`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'When',
        value: `<t:${String(nowSec)}:F>\n(<t:${String(nowSec)}:R>)`,
        inline: false,
      },
      {
        name: 'Dangerous Permissions',
        value: dangerousPerms.map((p) => `- ${getPermissionName(p)}`).join('\n') || 'None',
        inline: false,
      },
      {
        name: 'Actions Taken',
        value: getActionsTakenMessage(results),
        inline: false,
      },
    ];

    if (executor.bot) {
      fields.push({
        name: 'CRITICAL WARNING',
        value:
          'Bot account detected. This bot may be compromised or misconfigured. Review its permissions and reset its token if compromised.',
        inline: false,
      });
    }

    embed = createPlainEmbed({
      title: getActionTitle(actionType),
      description: [
        `**${guild.name}** - Untrusted user attempted permission abuse. Action has been taken automatically.`,
        'Use `/antiraid panel` inside Discord to configure trusted users or roles (product info: https://colorwall.xyz).',
      ].join('\n\n'),
      fields,
      footer: `APA System | ${guild.name} | /antiraid panel`,
      timestamp: true,
    });

    components = [row];
    buttonMetas = [
      { customId: whitelistId, type: 'whitelist', userId: executor.id, guildId: guild.id, ownerId },
      { customId: restoreUserRolesId, type: 'restore_user', userId: executor.id, guildId: guild.id, ownerId },
    ];
    if (roleNeutralized) {
      buttonMetas.push({
        customId: restoreRolePermsId,
        type: 'restore_role',
        roleId: role.id,
        guildId: guild.id,
        ownerId,
      });
    }
  }

  return { embed, components, buttonMetas, isWhitelisted };
}

async function notifyAndLog(
  guild: Guild,
  executor: User,
  actionType: ActionType,
  role: { id: string; name: string; position: number },
  dangerousPerms: bigint[],
  results: APANotificationResults,
  config: Partial<APASettings>,
): Promise<void> {
  try {
    const { embed, components, buttonMetas } = await prepareNotificationPayload(
      guild,
      executor,
      actionType,
      role,
      dangerousPerms,
      results,
      config,
    );

    const relatedMessages: { channelId: string; messageId: string }[] = [];

    if (config.notifyOwner === true) {
      try {
        const owner = await guild.fetchOwner();
        await disablePreviousButtons(guild.id, executor.id);
        const sentMessage = await owner.send({ embeds: [embed], components });
        relatedMessages.push({
          channelId: sentMessage.channel.id,
          messageId: sentMessage.id,
        });
        ownerDmMessages.set(`${guild.id}-${executor.id}`, [sentMessage]);
      } catch (err: unknown) {
        logger.warn(`[APA] failed to notify owner in ${guild.id}: ${formatError(err)}`);
      }
    }

    try {
      const alertMsg = await logManager.logAlert(guild, { embed, components });
      if (alertMsg !== false && alertMsg !== null) {
        relatedMessages.push({
          channelId: alertMsg.channel.id,
          messageId: alertMsg.id,
        });
      }
    } catch (err: unknown) {
      logger.error(`[APA] failed to log alert to channel in ${guild.id}: ${formatError(err)}`);
    }

    if (buttonMetas.length > 0) {
      const linkedMetas = buttonMetas.map((meta) => ({
        ...meta,
        relatedMessages,
      }));
      await registerAndPersistButtons(guild.id, linkedMetas);
    }
  } catch (err: unknown) {
    logger.error(`[APA] notifyAndLog failed in ${guild.id}: ${formatError(err)}`);
  }
}

async function notifyOwner(): Promise<void> {
  logger.warn('[APA] deprecated notifyOwner called');
  return Promise.resolve();
}

async function logToChannel(): Promise<void> {
  logger.warn('[APA] deprecated logToChannel called');
  return Promise.resolve();
}

async function notifyPermissionFailure(
  guild: Guild,
  executor: User | null,
  actionType: ActionType,
  role: { id: string; name: string; position: number },
  dangerousPerms: bigint[],
  permCheck: {
    hasEssentialPerms: boolean;
    missingPermissions: { name: string; critical: boolean }[];
    rolePosition: number;
  },
  config: Partial<APASettings>,
): Promise<void> {
  if (config.notifyOwner !== true || config.notifyOnPermissionFailure !== true) return;
  try {
    const owner = await guild.fetchOwner();
    const nowSec = Math.floor(Date.now() / 1000);
    const fields: APIEmbedField[] = [
      {
        name: 'CRITICAL SECURITY ALERT',
        value: 'The bot needs required permissions and a higher role position to protect your server.',
        inline: false,
      },
    ];

    if (executor !== null) {
      fields.push({
        name: 'Violator',
        value: `${executor.username} (<@${executor.id}>)${executor.bot ? ' [BOT]' : ''}`,
        inline: true,
      });
    }

    fields.push(
      {
        name: 'Affected Role',
        value: `${role.name} (<@&${role.id}>)\nPosition: ${String(role.position)}`,
        inline: true,
      },
      {
        name: 'When',
        value: `<t:${String(nowSec)}:R>`,
        inline: true,
      },
      {
        name: 'Dangerous Permissions Detected',
        value: dangerousPerms.map((p) => `- ${getPermissionName(p)}`).join('\n') || 'None',
        inline: false,
      },
    );

    if (permCheck.missingPermissions.length > 0) {
      const critical = permCheck.missingPermissions.filter((p) => p.critical);
      const optional = permCheck.missingPermissions.filter((p) => !p.critical);
      let permText = '';
      if (critical.length > 0) {
        permText += `**CRITICAL (Required):**\n${critical.map((p) => `- ${p.name}`).join('\n')}`;
      }
      if (optional.length > 0) {
        if (critical.length > 0) permText += '\n\n';
        permText += `**OPTIONAL (For Punishment):**\n${optional.map((p) => `- ${p.name}`).join('\n')}`;
      }
      fields.push({
        name: 'Missing Bot Permissions',
        value: permText,
        inline: false,
      });
    }

    const botMember = guild.members.me;
    if (botMember !== null && botMember.roles.highest.position <= role.position) {
      fields.push({
        name: 'Role Hierarchy Issue',
        value: `Bot highest role (position ${String(permCheck.rolePosition)}) is not above target role (position ${String(role.position)}).`,
        inline: false,
      });
    }

    fields.push({
      name: 'Required Actions',
      value: [
        '1. Grant the bot the missing permissions listed above',
        '2. Position the bot role above all staff/moderation roles',
        '3. Manually remove dangerous permissions from the affected role',
        '4. Review the violator activity',
      ].join('\n'),
      inline: false,
    });

    const finalEmbed = createPlainEmbed({
      title: `${getActionTitle(actionType)} - BOT PERMISSION FAILURE`,
      description: 'The bot could not automatically protect your server due to insufficient permissions.',
      fields,
      footer: `APA System | ${guild.name}`,
      timestamp: true,
    });

    await owner.send({ embeds: [finalEmbed] }).catch((err: unknown) => {
      logger.warn(`[APA] failed permission failure dm to owner: ${formatError(err)}`);
    });

    await logManager.logAlert(guild, { embed: finalEmbed });
  } catch (error: unknown) {
    logger.error(`[APA] failed notifying owner of permission failure: ${formatError(error)}`);
  }
}

async function notifyIgnoredAction(
  guild: Guild,
  executor: User,
  _actionType: ActionType,
  role: { id: string; name: string },
  dangerousPerms: bigint[],
  reason: string | Record<string, unknown>,
  config: Partial<APASettings>,
): Promise<void> {
  if (config.notifyOwner !== true) return;
  try {
    const owner = await guild.fetchOwner();
    const nowSec = Math.floor(Date.now() / 1000);
    const reasonText = typeof reason === 'string' ? reason : JSON.stringify(reason);

    const finalEmbed = createPlainEmbed({
      title: 'APA Action Ignored',
      description: `**${guild.name}** - Dangerous permission action detected and ignored (${reasonText}).`,
      fields: [
        {
          name: 'Executor',
          value: `${executor.username} (<@${executor.id}>)${executor.bot ? ' [BOT]' : ''}`,
          inline: true,
        },
        {
          name: 'Target Role',
          value: `${role.name} (<@&${role.id}>)`,
          inline: true,
        },
        {
          name: 'When',
          value: `<t:${String(nowSec)}:R>`,
          inline: true,
        },
        {
          name: 'Reason Ignored',
          value: reasonText,
          inline: false,
        },
        {
          name: 'Permissions',
          value: dangerousPerms.map((p) => getPermissionName(p)).join(', ') || 'None',
          inline: false,
        },
      ],
      footer: `APA System | ${guild.name}`,
      timestamp: true,
    });

    await owner.send({ embeds: [finalEmbed] }).catch((err: unknown) => {
      logger.warn(`[APA] failed ignored-action dm to owner: ${formatError(err)}`);
    });
    await logManager.logAlert(guild, { embed: finalEmbed });
  } catch (err: unknown) {
    logger.error(`[APA] failed sending ignored notification: ${formatError(err)}`);
  }
}

export {
  notifyAndLog,
  notifyPermissionFailure,
  getActionTitle,
  getActionDescription,
  disablePreviousButtons,
  notifyIgnoredAction,
  notifyOwner,
  logToChannel,
};
export default {
  notifyAndLog,
  notifyPermissionFailure,
  getActionTitle,
  getActionDescription,
  disablePreviousButtons,
  notifyIgnoredAction,
  notifyOwner,
  logToChannel,
};
