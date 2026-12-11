import {
  ActionRowBuilder,
  EmbedBuilder,
  Guild,
  GuildMember,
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
import { AntiNukeSettings } from './config';
import { getActionsTakenMessage } from './punishment';
import type { AntiNukeButtonRecord } from './storage';

const ownerDmMessages = new Map<string, Message[]>();

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// returns human-readable action description including sticker deletions
function getActionDescription(type: string, count: number): string {
  const descriptions: Record<string, string> = {
    CHANNEL_DELETE: `Deleted ${String(count)} channel(s)`,
    CHANNEL_CREATE: `Mass created ${String(count)} channel(s)`,
    ROLE_DELETE: `Deleted ${String(count)} role(s)`,
    EMOJI_DELETE: `Deleted ${String(count)} emoji(s)`,
    STICKER_DELETE: `Deleted ${String(count)} sticker(s)`,
    WEBHOOK_CREATE: `Created ${String(count)} webhook(s)`,
    WEBHOOK_UPDATE: `Modified ${String(count)} webhook(s)`,
  };
  return descriptions[type] ?? `${String(count)} destructive action(s)`;
}

// builds shared plain embed and interactive buttons for owner dms and aero-alerts
async function prepareAntiNukePayload(
  guild: Guild,
  executor: User | GuildMember,
  _type: string,
  config: Partial<AntiNukeSettings>,
  actionCount: number,
  actionType: ActionType | null,
  extra: { whitelisted?: boolean },
): Promise<{
  embed: EmbedBuilder;
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
  buttonMetas: AntiNukeButtonRecord[];
  isBot: boolean;
}> {
  const owner = await guild.fetchOwner();
  const userObj = executor instanceof GuildMember ? executor.user : executor;
  const isBot = userObj.bot;
  const whitelisted = extra.whitelisted === true;
  let embed: EmbedBuilder;
  let components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
  let buttonMetas: AntiNukeButtonRecord[] = [];
  const now = Date.now();

  if (isBot) {
    const accountAge = Math.floor((now - userObj.createdTimestamp) / (1000 * 60 * 60 * 24));
    embed = createPlainEmbed({
      title: 'ANTI-NUKE TRIGGERED',
      description: [
        `**${guild.name}** experienced an automated attack. Last resort emergency response activated.`,
        'We neutralized the threat as fast as technically possible, though some damage occurred before Discord dispatched the audit event.',
      ].join(' '),
      fields: [
        {
          name: 'Attacker Information',
          value: [
            `**Bot:** ${userObj.username}`,
            `**ID:** \`${executor.id}\``,
            `**Mention:** <@${executor.id}>`,
            `**Account Age:** ${String(accountAge)} days`,
          ].join('\n'),
          inline: false,
        },
        {
          name: 'Attack Summary',
          value: `Compromised bot launched destructive actions (${String(actionCount)} actions detected)`,
          inline: false,
        },
        {
          name: 'Actions Taken',
          value: getActionsTakenMessage('bot', config),
          inline: false,
        },
        {
          name: 'Prevention Guidance',
          value: [
            'This is a last-resort module that runs after destructive events occur.',
            'Manage all protection modules directly inside Discord with `/antiraid panel` and `/automod panel` (no separate bot website for now; visit https://colorwall.xyz for product info).',
            'Keep AMA, APA, and Bot Protection enabled to block threats early.',
          ].join('\n'),
          inline: false,
        },
      ],
      footer: 'Anti-Nuke System (Last Resort)',
      timestamp: true,
    });
  } else {
    const actionDesc = getActionDescription(actionType ?? '', actionCount);
    if (whitelisted) {
      const { row, unWhitelistId, kickId, banId, stripId } = buildWhitelistedActionRow(executor);
      embed = createPlainEmbed({
        title: 'Whitelisted User Triggered AntiNuke Threshold',
        description: [
          `A **whitelisted user** performed actions that would normally trigger AntiNuke in **${guild.name}**.`,
          'No automatic punishment was taken because they are whitelisted.',
        ].join('\n\n'),
        fields: [
          {
            name: 'User',
            value: `${userObj.username} (<@${executor.id}>)`,
            inline: true,
          },
          {
            name: 'Action Summary',
            value: actionDesc,
            inline: true,
          },
        ],
        footer: 'Anti-Nuke System | Use /antiraid panel to configure',
        timestamp: true,
      });
      components = [row];
      buttonMetas = [
        {
          customId: unWhitelistId,
          type: 'unwhitelist',
          userId: executor.id,
          guildId: guild.id,
          ownerId: owner.id,
          createdAt: now,
          expiresAt: now,
        },
        {
          customId: kickId,
          type: 'kick',
          userId: executor.id,
          guildId: guild.id,
          ownerId: owner.id,
          createdAt: now,
          expiresAt: now,
        },
        {
          customId: banId,
          type: 'ban',
          userId: executor.id,
          guildId: guild.id,
          ownerId: owner.id,
          createdAt: now,
          expiresAt: now,
        },
        {
          customId: stripId,
          type: 'strip',
          userId: executor.id,
          guildId: guild.id,
          ownerId: owner.id,
          createdAt: now,
          expiresAt: now,
        },
      ];
    } else {
      const { row, whitelistId, restoreId } = buildOwnerActionRow(executor);
      embed = createPlainEmbed({
        title: 'Potential Admin Abuse Action Handled',
        description: [
          `A user in **${guild.name}** exceeded action thresholds set for raid/nuke prevention.`,
          'The situation has been handled automatically and restoration has been initiated.',
          'Use `/antiraid panel` in Discord to adjust modules or whitelist trusted staff (more info at https://colorwall.xyz).',
        ].join('\n\n'),
        fields: [
          {
            name: 'User',
            value: `${userObj.username} (<@${executor.id}>)`,
            inline: true,
          },
          {
            name: 'Action Summary',
            value: actionDesc,
            inline: true,
          },
          {
            name: 'Response',
            value: getActionsTakenMessage('user', config),
            inline: false,
          },
        ],
        footer: 'Anti-Nuke System | Use /antiraid panel to configure',
        timestamp: true,
      });
      components = [row];
      buttonMetas = [
        {
          customId: whitelistId,
          type: 'whitelist',
          userId: executor.id,
          guildId: guild.id,
          ownerId: owner.id,
          createdAt: now,
          expiresAt: now,
        },
        {
          customId: restoreId,
          type: 'restore',
          userId: executor.id,
          guildId: guild.id,
          ownerId: owner.id,
          createdAt: now,
          expiresAt: now,
        },
      ];
    }
  }

  return {
    embed,
    components,
    buttonMetas,
    isBot,
  };
}

// sends antinuke alert dm to the server owner while persisting button metadata
async function notifyOwner(
  guild: Guild,
  executor: User | GuildMember,
  type: string,
  config: Partial<AntiNukeSettings>,
  actionCount: number,
  actionType: ActionType | null = null,
  extra: { whitelisted?: boolean } = {},
): Promise<void> {
  if (config.notifyOwner === false) return;
  try {
    const { embed, components, buttonMetas } = await prepareAntiNukePayload(
      guild,
      executor,
      type,
      config,
      actionCount,
      actionType,
      extra,
    );

    if (buttonMetas.length > 0) {
      await registerAndPersistButtons(guild.id, buttonMetas);
    }

    const dmKey = `${guild.id}-${executor.id}`;
    const previousMessages = ownerDmMessages.get(dmKey) ?? [];
    for (const msg of previousMessages) {
      try {
        await msg.edit({ components: [] });
      } catch (editErr: unknown) {
        logger.warn(
          `[AntiNuke] failed clearing old owner dm buttons in ${guild.id}: ${formatError(editErr)}`,
        );
      }
    }

    const owner = await guild.fetchOwner();
    const sentMessage = await owner
      .send({
        embeds: [embed],
        components,
      })
      .catch((dmErr: unknown) => {
        logger.warn(`[AntiNuke] could not dm owner of ${guild.id}: ${formatError(dmErr)}`);
        return null;
      });

    if (sentMessage !== null) {
      ownerDmMessages.set(dmKey, [sentMessage]);
    }
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to notify owner in ${guild.id}: ${formatError(err)}`);
  }
}

// logs antinuke alert to aero-alerts channel with interactive buttons
async function logToChannel(
  guild: Guild,
  executor: User | GuildMember,
  type: string,
  config: Partial<AntiNukeSettings>,
  actionCount: number,
  actionType: ActionType | null = null,
  extra: { whitelisted?: boolean } = {},
): Promise<void> {
  try {
    const { embed, components, buttonMetas } = await prepareAntiNukePayload(
      guild,
      executor,
      type,
      config,
      actionCount,
      actionType,
      extra,
    );

    if (buttonMetas.length > 0) {
      await registerAndPersistButtons(guild.id, buttonMetas);
    }

    await logManager.logAlert(guild, {
      embed,
      components,
    });
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to log alert to channel in ${guild.id}: ${formatError(err)}`);
  }
}

export { notifyOwner, logToChannel, getActionDescription };
export default {
  notifyOwner,
  logToChannel,
  getActionDescription,
};
