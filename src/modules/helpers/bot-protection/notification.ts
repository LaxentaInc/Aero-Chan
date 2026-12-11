import {
  ActionRowBuilder,
  APIEmbedField,
  ButtonBuilder,
  ButtonStyle,
  Guild,
  GuildMember,
  Message,
  MessageActionRowComponentBuilder,
  PermissionFlagsBits,
  User,
} from 'discord.js';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import logManager from '../logManager';
import { registerAndPersist } from './buttons';
import { BotProtectionSettings, isTrustedUser } from './config';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface BotSuspicionAnalysis {
  suspicious: boolean;
  suspicionLevel: number;
  reasons: string[];
  analysis: {
    botAgeHours: number;
    isVerified: boolean;
    hasAvatar: boolean;
  };
}

export interface BotActionsTaken {
  botKicked: boolean;
  botBanned: boolean;
  userPunished: boolean;
  punishmentTypes: string[];
  errors: string[];
}

export interface BotStrippedPermissions {
  success: boolean;
  strippedRoles: { name: string; id: string; permissions: unknown; managed?: boolean; stripped?: boolean }[];
  strippedPermissions: unknown[];
  errorMessage: string | null;
  roleCount: number;
}

async function notifyOwner(
  guild: Guild,
  botUser: User,
  inviter: User | null,
  suspicionData: BotSuspicionAnalysis,
  actionsTaken: BotActionsTaken,
): Promise<void> {
  try {
    const owner = await guild.fetchOwner();
    const fields: APIEmbedField[] = [
      {
        name: 'Bot Information',
        value: [
          `**Name:** ${botUser.username}`,
          `**ID:** ${botUser.id}`,
          `**Age:** ${String(Math.round(suspicionData.analysis.botAgeHours))} hours`,
          `**Verified:** ${suspicionData.analysis.isVerified ? 'Yes' : 'No'}`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Reasons',
        value: suspicionData.reasons.join('\n') || 'None specified',
        inline: true,
      },
      {
        name: 'Actions Taken',
        value: [
          actionsTaken.botKicked ? 'Bot kicked: Yes' : 'Bot kicked: No',
          actionsTaken.botBanned ? 'Bot banned: Yes' : 'Bot banned: No',
          actionsTaken.userPunished
            ? `User punished: ${actionsTaken.punishmentTypes.join(', ')}`
            : 'No user punishment',
        ].join('\n'),
        inline: false,
      },
    ];

    if (inviter !== null) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const indexMod = require('./index') as {
        default?: { getConfig: (gid: string) => BotProtectionSettings };
        getConfig?: (gid: string) => BotProtectionSettings;
      };
      const botProt = indexMod.default ?? indexMod;
      const config = botProt.getConfig?.(guild.id) ?? {};
      fields.push({
        name: 'Added By',
        value: [
          `**User:** ${inviter.username}`,
          `**ID:** ${inviter.id}`,
          `**Trusted:** ${isTrustedUser(inviter, guild, config) ? 'Yes' : 'No'}`,
        ].join('\n'),
        inline: false,
      });
    }

    const embed = createPlainEmbed({
      title: 'Potentially Dangerous Bot Alert',
      description: `Suspicious bot detected and handled in **${guild.name}**. Use \`/antiraid panel\` inside Discord to configure Bot Protection.`,
      fields,
      footer: 'Anti-Raid System | Bot Protection | /antiraid panel',
      timestamp: true,
    });

    const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
    if (actionsTaken.botKicked || actionsTaken.botBanned) {
      const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`whitelist_bot_${botUser.id}`)
          .setLabel('Whitelist This Bot')
          .setStyle(ButtonStyle.Success),
      );
      components.push(row);

      await registerAndPersist(guild.id, `whitelist_bot_${botUser.id}`, {
        type: 'whitelist_bot',
        targetId: botUser.id,
        guildId: guild.id,
      });
    }

    await owner.send({ embeds: [embed], components });
  } catch (error: unknown) {
    logger.warn(`[bot-protection] failed to notify owner in ${guild.id}: ${formatError(error)}`);
  }
}

async function logBotKick(
  guild: Guild,
  botUser: User,
  inviter: User | null,
  suspicionData: BotSuspicionAnalysis,
  config: Partial<BotProtectionSettings>,
  actionsTaken: BotActionsTaken,
): Promise<void> {
  const fields: APIEmbedField[] = [
    {
      name: 'Bot Details',
      value: [
        `**Name:** ${botUser.username}`,
        `**ID:** ${botUser.id}`,
        `**Age:** ${String(Math.round(suspicionData.analysis.botAgeHours))} hours`,
        `**Verified:** ${suspicionData.analysis.isVerified ? 'Yes' : 'No'}`,
        `**Avatar:** ${suspicionData.analysis.hasAvatar ? 'Yes' : 'No'}`,
      ].join('\n'),
      inline: true,
    },
    {
      name: 'Suspicion Reasons',
      value: suspicionData.reasons.join('\n') || 'None',
      inline: true,
    },
    {
      name: 'Actions Taken',
      value:
        [
          actionsTaken.botKicked ? 'Bot kicked' : '',
          actionsTaken.botBanned ? 'Bot banned' : '',
          actionsTaken.userPunished
            ? `User punished: ${actionsTaken.punishmentTypes.join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n') || 'No actions taken',
      inline: false,
    },
  ];

  if (inviter !== null) {
    const trustedStatus = isTrustedUser(inviter, guild, config) ? 'Trusted User' : 'Regular User';
    fields.push({
      name: 'Added By',
      value: [
        `**User:** ${inviter.username}`,
        `**ID:** ${inviter.id}`,
        `**Status:** ${trustedStatus}`,
      ].join('\n'),
      inline: false,
    });
  }

  const embed = createPlainEmbed({
    title: 'Suspicious Bot Handled',
    description: `Bot protection system took action against **${botUser.username}**.`,
    fields,
    footer: 'Anti-Raid System | Bot Protection | /antiraid panel',
    timestamp: true,
  });

  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [];
  if (actionsTaken.botKicked || actionsTaken.botBanned) {
    const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`whitelist_bot_${botUser.id}`)
        .setLabel('Whitelist This Bot')
        .setStyle(ButtonStyle.Success),
    );
    components.push(row);

    await registerAndPersist(guild.id, `whitelist_bot_${botUser.id}`, {
      type: 'whitelist_bot',
      targetId: botUser.id,
      guildId: guild.id,
    });
  }

  await logManager.logAlert(guild, { embed, components });

  const activeFlags = Object.entries(actionsTaken)
    .filter(([, value]) => value === true)
    .map(([key]) => key)
    .join(', ');

  await logManager.log(guild, 'BOT_KICKED', {
    target: botUser,
    executor: guild.client.user ?? undefined,
    reason: `Suspicious Bot Detected: ${suspicionData.reasons.join(', ')}`,
    fields: [
      { name: 'Actions', value: activeFlags || 'None', inline: true },
      { name: 'Inviter', value: inviter !== null ? inviter.username : 'Unknown', inline: true },
    ],
  });
}

async function logPunishmentFailure(
  guild: Guild,
  user: User,
  member: GuildMember,
  suspicionData: BotSuspicionAnalysis,
  errorMessage: string,
): Promise<void> {
  const botMember = guild.members.me ?? guild.members.cache.get(guild.client.user.id) ?? null;
  const botHighestRole = botMember?.roles.highest;
  const targetHighestRole = member.roles.highest;
  const hasAdminPerm = member.permissions.has(PermissionFlagsBits.Administrator);

  let solution = `**Solution:** Check bot permissions and role hierarchy. Error: ${errorMessage}`;
  if (errorMessage.includes('HIERARCHY')) {
    solution = `**Solution:** Move the bot role **@${botHighestRole?.name ?? 'Bot'}** above **@${targetHighestRole.name}** in Server Settings -> Roles.`;
  } else if (errorMessage.includes('MANAGE_ROLES')) {
    solution = '**Solution:** Grant the bot the **Manage Roles** permission.';
  } else if (errorMessage.includes('MODERATE_MEMBERS')) {
    solution = '**Solution:** Grant the bot the **Timeout Members** permission.';
  } else if (errorMessage.includes('KICK_MEMBERS')) {
    solution = '**Solution:** Grant the bot the **Kick Members** permission.';
  } else if (errorMessage.includes('BAN_MEMBERS')) {
    solution = '**Solution:** Grant the bot the **Ban Members** permission.';
  }

  const embed = createPlainEmbed({
    title: 'Punishment Failed - Action Required',
    description: `The bot tried to punish **${user.username}** for adding a suspicious bot, but failed due to insufficient permissions or role hierarchy.`,
    fields: [
      { name: 'Error Details', value: errorMessage, inline: false },
      {
        name: 'Target User Information',
        value: [
          `**User:** ${user.username} (${user.id})`,
          `**Highest Role:** @${targetHighestRole.name} (position ${String(targetHighestRole.position)})`,
          `**Has Admin Permission:** ${hasAdminPerm ? 'Yes' : 'No'}`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Bot Information',
        value: [
          `**Bot Highest Role:** @${botHighestRole?.name ?? 'Unknown'} (position ${String(botHighestRole?.position ?? 0)})`,
          `**Can Moderate:** ${botHighestRole !== undefined && botHighestRole.position > targetHighestRole.position ? 'Yes' : 'No'}`,
        ].join('\n'),
        inline: true,
      },
      { name: 'How to Fix This', value: solution, inline: false },
      {
        name: 'Suspicious Bot Details',
        value: suspicionData.reasons.join('\n') || 'None',
        inline: false,
      },
    ],
    footer: 'Bot Protection Module | /antiraid panel',
    timestamp: true,
  });

  await logManager.logAlert(guild, { embed });

  try {
    const owner = await guild.fetchOwner();
    await owner.send({
      content: `**URGENT: Bot Protection Action Failed in ${guild.name}**`,
      embeds: [embed],
    });
  } catch (err: unknown) {
    logger.warn(`[bot-protection] failed to dm owner about punishment failure: ${formatError(err)}`);
  }
}

async function notifyGoodBotPermissionStrip(
  member: GuildMember,
  inviter: User | null,
  strippedPermissions: BotStrippedPermissions,
  botData: { botAgeHours: number; isVerified: boolean; hasAvatar: boolean },
  config: Partial<BotProtectionSettings>,
): Promise<void> {
  const guild = member.guild;
  const botUser = member.user;

  const fields: APIEmbedField[] = [
    {
      name: 'Bot Information',
      value: [
        `**Name:** ${botUser.username}`,
        `**ID:** ${botUser.id}`,
        `**Age:** ${String(Math.round(botData.botAgeHours))} hours (${String(Math.round(botData.botAgeHours / 24))} days)`,
        `**Verified:** ${botData.isVerified ? 'Yes' : 'No'}`,
        `**Avatar:** ${botData.hasAvatar ? 'Yes' : 'No'}`,
      ].join('\n'),
      inline: true,
    },
    {
      name: 'Added By',
      value: inviter !== null ? `**User:** ${inviter.username}\n**ID:** ${inviter.id}` : 'Unknown',
      inline: true,
    },
    {
      name: 'Stripped Roles',
      value:
        strippedPermissions.success && strippedPermissions.roleCount > 0
          ? strippedPermissions.strippedRoles.map((r) => `- @${r.name}`).join('\n')
          : 'No roles were assigned',
      inline: false,
    },
    {
      name: 'Security Status',
      value: [
        '- Bot age check passed',
        `- ${botData.isVerified ? 'Verified by Discord' : 'Not verified (acceptable)'}`,
        '- No suspicious indicators detected',
      ].join('\n'),
      inline: false,
    },
    {
      name: 'Next Steps',
      value:
        'If this bot is intended and trusted, click Restore Permissions below. Otherwise kick it or leave it stripped.',
      inline: false,
    },
  ];

  if (!strippedPermissions.success && strippedPermissions.errorMessage !== null) {
    fields.push({
      name: 'Error During Permission Strip',
      value: strippedPermissions.errorMessage,
      inline: false,
    });
  }

  const embed = createPlainEmbed({
    title: 'Bot Permissions Auto-Stripped',
    description: `A bot joined **${guild.name}** and passed security checks, but permissions were stripped as a precaution.`,
    fields,
    footer: 'Anti-Raid System | Bot Protection',
    timestamp: true,
  });

  const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`restore_perms_${botUser.id}`)
      .setLabel('Restore Permissions')
      .setStyle(ButtonStyle.Primary),
  );
  const components = [row];

  const sentMessages: Message[] = [];

  try {
    const owner = await guild.fetchOwner();
    const msg = await owner.send({ embeds: [embed], components });
    sentMessages.push(msg);
  } catch (err: unknown) {
    logger.warn(`[bot-protection] failed to dm owner in ${guild.id}: ${formatError(err)}`);
  }

  if (Array.isArray(config.trustedUsers) && config.trustedUsers.length > 0) {
    for (const userId of config.trustedUsers) {
      try {
        const user = await guild.client.users.fetch(userId);
        const msg = await user.send({ embeds: [embed], components });
        sentMessages.push(msg);
      } catch (err: unknown) {
        logger.warn(`[bot-protection] failed to dm trusted user ${userId}: ${formatError(err)}`);
      }
    }
  }

  if (config.logActions === true) {
    const alertMsg = await logManager.logAlert(guild, { embed, components });
    if (alertMsg !== false && alertMsg !== null) {
      sentMessages.push(alertMsg);
    }

    await logManager.log(guild, 'ROLES_STRIPPED', {
      target: member.user,
      executor: guild.client.user ?? undefined,
      reason: 'Automated Bot Protection (New Bot Join)',
      fields: [
        { name: 'Bot', value: member.user.username, inline: true },
        { name: 'Inviter', value: inviter !== null ? inviter.username : 'Unknown', inline: true },
        { name: 'Status', value: 'Permissions Stripped', inline: true },
      ],
    });
  }

  if (sentMessages.length > 0) {
    const relatedMessages = sentMessages.map((m) => ({
      channelId: m.channel.id,
      messageId: m.id,
    }));
    await registerAndPersist(guild.id, `restore_perms_${botUser.id}`, {
      type: 'restore_perms',
      targetId: botUser.id,
      memberId: member.id,
      strippedPermissions,
      guildId: guild.id,
      relatedMessages,
    });
  }
}

export { logPunishmentFailure, notifyGoodBotPermissionStrip, notifyOwner, logBotKick };
export default {
  logPunishmentFailure,
  notifyGoodBotPermissionStrip,
  notifyOwner,
  logBotKick,
};
