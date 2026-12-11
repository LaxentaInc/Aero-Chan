// @ts-nocheck
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from "discord.js";
import fs from "fs";
import path from "path";
import { createPlainEmbed } from "../../../utils/plainEmbed";
import { logger } from "../../../utils/logger";
import {
  registerButtonPrefix,
  savePersistentButton,
} from "../../../handlers/buttonHandler";
// Store locked channels data
const LOCKS_FILE = path.join(__dirname, '../../../data/channel_locks.json');

// Ensure data directory exists
const dataDir = path.dirname(LOCKS_FILE);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, {
    recursive: true
  });
}

// Load locks from file
function loadLocks() {
  try {
    if (fs.existsSync(LOCKS_FILE)) {
      return JSON.parse(fs.readFileSync(LOCKS_FILE, 'utf8'));
    }
  } catch (e: any) {
    console.error('Error loading channel locks:', e);
  }
  return {};
}

// Save locks to file
function saveLocks(locks: any) {
  try {
    fs.writeFileSync(LOCKS_FILE, JSON.stringify(locks, null, 2));
  } catch (e: any) {
    console.error('Error saving channel locks:', e);
  }
}

// Format duration
function formatDuration(ms: any) {
  const seconds = Math.floor(ms / 1000 % 60);
  const minutes = Math.floor(ms / (1000 * 60) % 60);
  const hours = Math.floor(ms / (1000 * 60 * 60) % 24);
  const days = Math.floor(ms / (1000 * 60 * 60 * 24));
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0) parts.push(`${seconds}s`);
  return parts.join(' ') || '0s';
}

// Active timers map (for auto-unlock)
const activeTimers = new Map();
const CHANNEL_DEL_PREFIX = 'channel_del:';
let channelDeleteButtonsRegistered = false;

function hasManageChannelsPermission(member: any, perms: any): boolean {
  const effectivePerms = perms ?? member?.permissions;
  if (!effectivePerms || typeof effectivePerms.has !== 'function') {
    return false;
  }
  return (
    effectivePerms.has(PermissionFlagsBits.ManageChannels) ||
    effectivePerms.has(PermissionFlagsBits.Administrator)
  );
}

function formatChannelTypeLabel(channelType: ChannelType): string {
  switch (channelType) {
    case ChannelType.GuildText:
      return 'Text';
    case ChannelType.GuildVoice:
      return 'Voice';
    case ChannelType.GuildCategory:
      return 'Category';
    case ChannelType.GuildAnnouncement:
      return 'Announcement';
    case ChannelType.GuildStageVoice:
      return 'Stage';
    case ChannelType.GuildForum:
      return 'Forum';
    default:
      return 'Channel';
  }
}

// register persistent prefix router for ephemeral channel deletion confirmation buttons
function ensureChannelDeleteButtonRouter(): void {
  if (channelDeleteButtonsRegistered) {
    return;
  }
  channelDeleteButtonsRegistered = true;

  registerButtonPrefix(CHANNEL_DEL_PREFIX, async (interaction: ButtonInteraction, meta) => {
    const parts = interaction.customId.slice(CHANNEL_DEL_PREFIX.length).split(':');
    const action = parts[0];
    const targetChannelId = parts[1];

    if (meta && meta.expiresAt > 0 && meta.expiresAt < Date.now()) {
      await interaction.reply({
        embeds: [createPlainEmbed({ title: 'Confirmation Expired', description: 'This channel deletion prompt has expired. Run `/channel delete` again.' })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const authorizedIds = meta?.authorizedIds ?? [];
    if (authorizedIds.length > 0 && !authorizedIds.includes(interaction.user.id)) {
      await interaction.reply({
        embeds: [createPlainEmbed({ title: 'Not Authorized', description: 'Only the moderator who initiated this delete request can confirm it.' })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!hasManageChannelsPermission(interaction.member, interaction.memberPermissions)) {
      await interaction.reply({
        embeds: [createPlainEmbed({ title: 'Missing Permissions', description: 'You need Manage Channels or Administrator permission to delete channels.' })],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (action === 'cancel') {
      await interaction.update({
        embeds: [createPlainEmbed({ title: 'Deletion Cancelled', description: 'No channel was deleted.' })],
        components: [],
      });
      return;
    }

    if (action === 'confirm' && targetChannelId && interaction.guild) {
      const target =
        interaction.guild.channels.cache.get(targetChannelId) ??
        (await interaction.guild.channels.fetch(targetChannelId).catch(() => null));

      if (!target) {
        await interaction.update({
          embeds: [createPlainEmbed({ title: 'Channel Not Found', description: 'That channel no longer exists.' })],
          components: [],
        });
        return;
      }

      const channelName = target.name;
      const channelId = target.id;
      try {
        await target.delete(`Deleted by ${interaction.user.tag} via /channel delete`);
        await interaction.update({
          embeds: [
            createPlainEmbed({
              title: 'Channel Deleted',
              description: `Deleted **#${channelName}** (\`${channelId}\`).`,
            }),
          ],
          components: [],
        });
      } catch (err: any) {
        logger.error(`[channel delete button] failed deleting ${channelId}: ${err?.message ?? err}`);
        await interaction.update({
          embeds: [
            createPlainEmbed({
              title: 'Delete Failed',
              description: `Could not delete **#${channelName}**: ${err?.message ?? 'Unknown error'}.`,
            }),
          ],
          components: [],
        });
      }
      return;
    }

    await interaction.reply({
      embeds: [createPlainEmbed({ title: 'Invalid Action', description: 'Unknown channel deletion action.' })],
      flags: MessageFlags.Ephemeral,
    });
  });
}

ensureChannelDeleteButtonRouter();

export default {
  data: new SlashCommandBuilder()
    .setName('channel')
    .setDescription('Channel management commands')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addSubcommand((sub: any) =>
      sub
        .setName('create')
        .setDescription('Create a new channel (optionally inside an existing or new category)')
        .addStringOption((opt: any) =>
          opt
            .setName('name')
            .setDescription('Name of the channel to create')
            .setRequired(true)
            .setMaxLength(100),
        )
        .addStringOption((opt: any) =>
          opt
            .setName('type')
            .setDescription('Channel type (default: text)')
            .setRequired(false)
            .addChoices(
              { name: 'Text', value: 'text' },
              { name: 'Voice', value: 'voice' },
              { name: 'Category', value: 'category' },
              { name: 'Announcement', value: 'announcement' },
            ),
        )
        .addStringOption((opt: any) =>
          opt
            .setName('category')
            .setDescription('Existing category name/ID, or new category name if create_category is true')
            .setRequired(false)
            .setMaxLength(100),
        )
        .addBooleanOption((opt: any) =>
          opt
            .setName('create_category')
            .setDescription('Create the category if it does not exist yet')
            .setRequired(false),
        ),
    )
    .addSubcommand((sub: any) =>
      sub
        .setName('delete')
        .setDescription('Delete a channel by ID/mention or search by name with ephemeral confirmation')
        .addStringOption((opt: any) =>
          opt
            .setName('query')
            .setDescription('Channel ID or name text to search for')
            .setRequired(false)
            .setMaxLength(100),
        )
        .addChannelOption((opt: any) =>
          opt
            .setName('channel')
            .setDescription('Channel to delete directly')
            .setRequired(false),
        ),
    )
    .addSubcommand((sub: any) => sub.setName('lock').setDescription('Lock a channel - prevents everyone from sending messages').addChannelOption((opt: any) => opt.setName('channel').setDescription('Channel to lock (default: current)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addStringOption((opt: any) => opt.setName('reason').setDescription('Reason for locking').setMaxLength(200)).addIntegerOption((opt: any) => opt.setName('duration').setDescription('Auto-unlock after this many minutes (leave empty for permanent)').setMinValue(1).setMaxValue(10080) // 7 days max
  )).addSubcommand((sub: any) => sub.setName('unlock').setDescription('Unlock a channel - restores previous permissions').addChannelOption((opt: any) => opt.setName('channel').setDescription('Channel to unlock (default: current)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)).addStringOption((opt: any) => opt.setName('reason').setDescription('Reason for unlocking').setMaxLength(200))).addSubcommand((sub: any) => sub.setName('status').setDescription('Check lock status of a channel').addChannelOption((opt: any) => opt.setName('channel').setDescription('Channel to check (default: current)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))),
  async execute(interaction: any) {
    if (!interaction.guild) {
      return interaction.reply({
        embeds: [createPlainEmbed({ title: 'Server Required', description: 'This command can only be used inside a server.' })],
        flags: MessageFlags.Ephemeral,
      });
    }

    if (!hasManageChannelsPermission(interaction.member, interaction.memberPermissions)) {
      return interaction.reply({
        embeds: [createPlainEmbed({ title: 'Missing Permissions', description: 'You need Manage Channels or Administrator permission to use `/channel`.' })],
        flags: MessageFlags.Ephemeral,
      });
    }

    const subcommand = interaction.options.getSubcommand();
    if (subcommand === 'create') {
      await handleCreate(interaction);
      return;
    }
    if (subcommand === 'delete') {
      await handleDelete(interaction);
      return;
    }

    const channel = interaction.options.getChannel('channel') || interaction.channel;

    // Check bot permissions
    if (!channel.permissionsFor(interaction.guild.members.me).has(PermissionFlagsBits.ManageChannels)) {
      return interaction.reply({
        embeds: [new EmbedBuilder().setTitle('Missing Permissions').setDescription(`I don't have permission to manage ${channel}`)],
        ephemeral: true
      });
    }
    if (subcommand === 'lock') {
      await handleLock(interaction, channel);
    } else if (subcommand === 'unlock') {
      await handleUnlock(interaction, channel);
    } else if (subcommand === 'status') {
      await handleStatus(interaction, channel);
    }
  }
};

async function handleCreate(interaction: any) {
  const guild = interaction.guild;
  const me = guild.members?.me;
  if (!me || !me.permissions?.has(PermissionFlagsBits.ManageChannels)) {
    return interaction.reply({
      embeds: [createPlainEmbed({ title: 'Missing Bot Permissions', description: 'I need Manage Channels permission to create channels.' })],
      flags: MessageFlags.Ephemeral,
    });
  }

  const rawName = (interaction.options.getString('name', true) as string).trim();
  const typeKey = ((interaction.options.getString('type') as string | null) ?? 'text').toLowerCase();
  const rawCategory = (interaction.options.getString('category') as string | null)?.trim() ?? '';
  const createCategoryIfMissing = Boolean(interaction.options.getBoolean('create_category'));

  const typeMap: Record<string, ChannelType> = {
    text: ChannelType.GuildText,
    voice: ChannelType.GuildVoice,
    category: ChannelType.GuildCategory,
    announcement: ChannelType.GuildAnnouncement,
  };
  const resolvedType = typeMap[typeKey] ?? ChannelType.GuildText;

  let parentCategory: any = null;
  let createdNewCategory = false;

  if (rawCategory.length > 0 && resolvedType !== ChannelType.GuildCategory) {
    const cleanCatId = rawCategory.replace(/[<#>]/g, '');
    const categories = Array.from(guild.channels.cache.values()).filter(
      (ch: any) => ch.type === ChannelType.GuildCategory,
    );

    parentCategory =
      categories.find((ch: any) => ch.id === cleanCatId) ??
      categories.find((ch: any) => ch.name.toLowerCase() === rawCategory.toLowerCase()) ??
      categories.find((ch: any) => ch.name.toLowerCase().includes(rawCategory.toLowerCase())) ??
      null;

    if (parentCategory === null) {
      if (createCategoryIfMissing) {
        parentCategory = await guild.channels.create({
          name: rawCategory,
          type: ChannelType.GuildCategory,
          reason: `New category requested by ${interaction.user.tag}`,
        });
        createdNewCategory = true;
      } else {
        return interaction.reply({
          embeds: [
            createPlainEmbed({
              title: 'Category Not Found',
              description: `No existing category matched "${rawCategory}". Set \`create_category: true\` (or say "in a new category") if you want me to create it.`,
            }),
          ],
          flags: MessageFlags.Ephemeral,
        });
      }
    }
  }

  try {
    const created = await guild.channels.create({
      name: rawName,
      type: resolvedType,
      ...(parentCategory !== null ? { parent: parentCategory.id } : {}),
      reason: `Created by ${interaction.user.tag} via /channel create`,
    });

    const lines = [
      `Created **${formatChannelTypeLabel(resolvedType)}** channel: <#${created.id}> (\`${created.name}\`, ID: \`${created.id}\`).`,
    ];
    if (parentCategory !== null) {
      lines.push(
        createdNewCategory
          ? `Created new category **${parentCategory.name}** (\`${parentCategory.id}\`) and placed the channel inside it.`
          : `Placed inside existing category **${parentCategory.name}** (\`${parentCategory.id}\`).`,
      );
    }

    return interaction.reply({
      embeds: [
        createPlainEmbed({
          title: 'Channel Created',
          description: lines.join('\n'),
        }),
      ],
    });
  } catch (err: any) {
    logger.error(`[channel create] failed in guild ${guild.id}: ${err?.message ?? err}`);
    return interaction.reply({
      embeds: [
        createPlainEmbed({
          title: 'Channel Creation Failed',
          description: `Could not create channel "${rawName}": ${err?.message ?? 'Unknown error'}.`,
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function handleDelete(interaction: any) {
  const guild = interaction.guild;
  const me = guild.members?.me;
  if (!me || !me.permissions?.has(PermissionFlagsBits.ManageChannels)) {
    return interaction.reply({
      embeds: [createPlainEmbed({ title: 'Missing Bot Permissions', description: 'I need Manage Channels permission to delete channels.' })],
      flags: MessageFlags.Ephemeral,
    });
  }

  const directChannel = interaction.options.getChannel('channel');
  const rawQuery = (interaction.options.getString('query') as string | null)?.trim() ?? '';

  // resolve direct channel option or explicit channel id/mention first
  let exactTarget: any = directChannel ?? null;
  if (exactTarget === null && rawQuery.length > 0) {
    const cleanedId = rawQuery.replace(/^<#(\d+)>$/, '$1');
    if (/^\d{17,21}$/.test(cleanedId)) {
      exactTarget =
        guild.channels.cache.get(cleanedId) ??
        (await guild.channels.fetch(cleanedId).catch(() => null));
    }
  }

  if (exactTarget !== null) {
    const targetName = exactTarget.name;
    const targetId = exactTarget.id;
    try {
      await exactTarget.delete(`Deleted by ${interaction.user.tag} via /channel delete`);
      return interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Channel Deleted',
            description: `Deleted **#${targetName}** (\`${targetId}\`).`,
          }),
        ],
      });
    } catch (err: any) {
      logger.error(`[channel delete] failed deleting ${targetId}: ${err?.message ?? err}`);
      return interaction.reply({
        embeds: [
          createPlainEmbed({
            title: 'Delete Failed',
            description: `Could not delete **#${targetName}**: ${err?.message ?? 'Unknown error'}.`,
          }),
        ],
        flags: MessageFlags.Ephemeral,
      });
    }
  }

  if (rawQuery.length === 0) {
    return interaction.reply({
      embeds: [
        createPlainEmbed({
          title: 'Channel Required',
          description: 'Provide a channel, channel ID, or channel name text to search for.',
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

function tokenizeChannelText(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0 && t !== 'for' && t !== 'the' && t !== 'and' && t !== 'of');
}

function channelLevenshteinSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0 || lenB === 0) return 0;

  const prev = new Array<number>(lenB + 1);
  const curr = new Array<number>(lenB + 1);
  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    for (let j = 1; j <= lenB; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= lenB; j++) prev[j] = curr[j];
  }

  return 1 - prev[lenB] / Math.max(lenA, lenB);
}

// scores how well a guild channel matches a natural-language query despite word order, emojis, or minor typos
function scoreChannelMatch(ch: any, rawQuery: string): number {
  if (typeof ch?.name !== 'string') return 0;
  const lowerName = ch.name.toLowerCase();
  const lowerQuery = rawQuery.toLowerCase().trim();
  if (lowerQuery.length === 0) return 0;
  if (lowerName === lowerQuery) return 1;
  if (lowerName.includes(lowerQuery)) return 0.96;

  const queryTokens = tokenizeChannelText(lowerQuery);
  const channelTokens = tokenizeChannelText(lowerName);
  if (queryTokens.length === 0 || channelTokens.length === 0) return 0;

  const typeHintTokens = new Set(['vc', 'voice', 'text', 'category', 'stage', 'forum']);
  let totalScore = 0;
  let matchedSpecificTokens = 0;
  let specificTokensCount = 0;

  for (const qTok of queryTokens) {
    let bestTokenScore = 0;

    // allow "vc"/"voice" to match voice channels even if "vc" is not in the channel name
    if ((qTok === 'vc' || qTok === 'voice') && ch.type === ChannelType.GuildVoice) {
      bestTokenScore = 0.85;
    } else if (qTok === 'category' && ch.type === ChannelType.GuildCategory) {
      bestTokenScore = 0.85;
    }

    for (const cTok of channelTokens) {
      if (qTok === cTok) {
        bestTokenScore = 1;
        break;
      }
      if (cTok.includes(qTok) || qTok.includes(cTok)) {
        const ratio = Math.min(qTok.length, cTok.length) / Math.max(qTok.length, cTok.length);
        bestTokenScore = Math.max(bestTokenScore, 0.72 + 0.2 * ratio);
      } else {
        const sim = channelLevenshteinSimilarity(qTok, cTok);
        if (sim >= 0.65) {
          bestTokenScore = Math.max(bestTokenScore, sim);
        }
      }
    }

    if (!typeHintTokens.has(qTok)) {
      specificTokensCount += 1;
      if (bestTokenScore < 0.65) {
        // every specific keyword (e.g. "patron", "subscriber") must match to avoid false positives
        return 0;
      }
      matchedSpecificTokens += 1;
    } else if (bestTokenScore < 0.5) {
      return 0;
    }

    totalScore += bestTokenScore;
  }

  if (specificTokensCount > 0 && matchedSpecificTokens === 0) {
    return 0;
  }

  return totalScore / queryTokens.length;
}

// search all guild channels by text/fuzzy tokens and send ephemeral confirmation buttons
  const allChannels = Array.from(guild.channels.cache.values()) as any[];
  const matches = allChannels
    .map((ch) => ({ ch, score: scoreChannelMatch(ch, rawQuery) }))
    .filter((item) => item.score >= 0.65)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((item) => item.ch);

  if (matches.length === 0) {
    return interaction.reply({
      embeds: [
        createPlainEmbed({
          title: 'No Matching Channels',
          description: `No channels in **${guild.name}** matched "${rawQuery}".`,
        }),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  const now = Date.now();
  const expiresAt = now + 5 * 60 * 1000;
  const row = new ActionRowBuilder<ButtonBuilder>();
  const lines: string[] = [];

  for (const ch of matches) {
    const typeLabel = formatChannelTypeLabel(ch.type);
    const parentName = ch.parent?.name ? ` in ${ch.parent.name}` : '';
    lines.push(`- **${ch.name}** (${typeLabel}${parentName}) \`${ch.id}\``);

    const confirmId = `${CHANNEL_DEL_PREFIX}confirm:${ch.id}:${String(now)}`;
    await savePersistentButton({
      customId: confirmId,
      type: 'channel_delete_confirm',
      guildId: guild.id,
      userId: interaction.user.id,
      targetId: ch.id,
      authorizedIds: [interaction.user.id],
      createdAt: now,
      expiresAt,
    });

    row.addComponents(
      new ButtonBuilder()
        .setCustomId(confirmId)
        .setLabel(`Delete ${ch.name}`.slice(0, 80))
        .setStyle(ButtonStyle.Danger),
    );
  }

  const cancelId = `${CHANNEL_DEL_PREFIX}cancel:none:${String(now)}`;
  await savePersistentButton({
    customId: cancelId,
    type: 'channel_delete_cancel',
    guildId: guild.id,
    userId: interaction.user.id,
    authorizedIds: [interaction.user.id],
    createdAt: now,
    expiresAt,
  });
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(cancelId)
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Secondary),
  );

  return interaction.reply({
    embeds: [
      createPlainEmbed({
        title: 'Confirm Channel Deletion',
        description: `Found ${String(matches.length)} matching channel(s) for "${rawQuery}". Click a button below to confirm deletion:\n\n${lines.join('\n')}`,
      }),
    ],
    components: [row],
    flags: MessageFlags.Ephemeral,
  });
}
async function handleLock(interaction: any, channel: any) {
  const reason = interaction.options.getString('reason') || 'No reason provided';
  const durationMinutes = interaction.options.getInteger('duration');
  const locks = loadLocks();
  const lockKey = `${interaction.guildId}-${channel.id}`;

  // Check if already locked
  if (locks[lockKey]) {
    return interaction.reply({
      embeds: [new EmbedBuilder().setTitle('Already Locked').setDescription(`${channel} is already locked`)],
      ephemeral: true
    });
  }

  // Save current @everyone permissions before locking
  const everyoneRole = interaction.guild.roles.everyone;
  const currentPerms = channel.permissionOverwrites.cache.get(everyoneRole.id) as any;
  const previousPerms = {
    sendMessages: currentPerms?.allow.has(PermissionFlagsBits.SendMessages) ? true : currentPerms?.deny.has(PermissionFlagsBits.SendMessages) ? false : null,
    addReactions: currentPerms?.allow.has(PermissionFlagsBits.AddReactions) ? true : currentPerms?.deny.has(PermissionFlagsBits.AddReactions) ? false : null,
    createThreads: currentPerms?.allow.has(PermissionFlagsBits.CreatePublicThreads) ? true : currentPerms?.deny.has(PermissionFlagsBits.CreatePublicThreads) ? false : null
  };
  try {
    // Lock the channel
    await channel.permissionOverwrites.edit(everyoneRole, {
      SendMessages: false,
      AddReactions: false,
      CreatePublicThreads: false
    });

    // Save lock data
    const lockData = {
      lockedBy: interaction.user.id,
      lockedAt: Date.now(),
      reason: reason,
      previousPerms: previousPerms,
      expiresAt: durationMinutes ? Date.now() + durationMinutes * 60 * 1000 : null
    };
    locks[lockKey] = lockData;
    saveLocks(locks);

    // Build response
    const embed = new EmbedBuilder().setTitle('Channel Locked').setDescription(`${channel} has been locked`).addFields({
      name: 'Reason',
      value: reason,
      inline: true
    } as any, {
      name: 'Locked by',
      value: `${interaction.user}`,
      inline: true
    } as any);
    if (durationMinutes) {
      const expiresAt = Math.floor((Date.now() + durationMinutes * 60 * 1000) / 1000);
      embed.addFields({
        name: 'Auto-unlock',
        value: `<t:${expiresAt}:R>`,
        inline: true
      } as any);

      // Set auto-unlock timer
      const timerId = setTimeout(async () => {
        await autoUnlock(interaction.client, interaction.guildId, channel.id, lockKey);
      }, durationMinutes * 60 * 1000);
      activeTimers.set(lockKey, timerId);
    }
    await interaction.reply({
      embeds: [embed]
    });

    // Also send a message in the locked channel if different
    if (channel.id !== interaction.channelId) {
      await channel.send({
        embeds: [new EmbedBuilder().setTitle('Channel Locked').setDescription(`This channel has been locked by ${interaction.user}`).addFields({
          name: 'Reason',
          value: reason
        } as any)]
      }).catch(() => {});
    }
  } catch (error: any) {
    console.error('Lock error:', error);
    return interaction.reply({
      embeds: [new EmbedBuilder().setTitle('Error').setDescription('Failed to lock the channel')],
      ephemeral: true
    });
  }
}
async function handleUnlock(interaction: any, channel: any) {
  const reason = interaction.options.getString('reason') || 'No reason provided';
  const locks = loadLocks();
  const lockKey = `${interaction.guildId}-${channel.id}`;
  const lockData = locks[lockKey];
  if (!lockData) {
    return interaction.reply({
      embeds: [new EmbedBuilder().setTitle('Not Locked').setDescription(`${channel} is not currently locked (or was locked before I started tracking)`)],
      ephemeral: true
    });
  }
  try {
    const everyoneRole = interaction.guild.roles.everyone;
    const prev = lockData.previousPerms;

    // Restore previous permissions
    await channel.permissionOverwrites.edit(everyoneRole, {
      SendMessages: prev.sendMessages,
      AddReactions: prev.addReactions,
      CreatePublicThreads: prev.createThreads
    });

    // Clear any active timer
    if (activeTimers.has(lockKey)) {
      clearTimeout(activeTimers.get(lockKey) as any);
      activeTimers.delete(lockKey);
    }

    // Remove from locks
    delete locks[lockKey];
    saveLocks(locks);
    const lockedDuration = formatDuration(Date.now() - lockData.lockedAt);
    const embed = new EmbedBuilder().setTitle('Channel Unlocked').setDescription(`${channel} has been unlocked`).addFields({
      name: 'Reason',
      value: reason,
      inline: true
    } as any, {
      name: 'Unlocked by',
      value: `${interaction.user}`,
      inline: true
    } as any, {
      name: 'Was locked for',
      value: lockedDuration,
      inline: true
    } as any);
    await interaction.reply({
      embeds: [embed]
    });

    // Also notify in the unlocked channel if different
    if (channel.id !== interaction.channelId) {
      await channel.send({
        embeds: [new EmbedBuilder().setTitle('Channel Unlocked').setDescription(`This channel has been unlocked by ${interaction.user}`)]
      }).catch(() => {});
    }
  } catch (error: any) {
    console.error('Unlock error:', error);
    return interaction.reply({
      embeds: [new EmbedBuilder().setTitle('Error').setDescription('Failed to unlock the channel')],
      ephemeral: true
    });
  }
}
async function handleStatus(interaction: any, channel: any) {
  const locks = loadLocks();
  const lockKey = `${interaction.guildId}-${channel.id}`;
  const lockData = locks[lockKey];
  if (!lockData) {
    return interaction.reply({
      embeds: [new EmbedBuilder().setTitle('Channel Status').setDescription(`${channel} is **not locked**`)],
      ephemeral: true
    });
  }
  const lockedAt = Math.floor(lockData.lockedAt / 1000);
  const embed = new EmbedBuilder().setTitle('Channel Status').setDescription(`${channel} is **locked**`).addFields({
    name: 'Locked by',
    value: `<@${lockData.lockedBy}>`,
    inline: true
  } as any, {
    name: 'Locked at',
    value: `<t:${lockedAt}:R>`,
    inline: true
  } as any, {
    name: 'Reason',
    value: lockData.reason,
    inline: false
  } as any);
  if (lockData.expiresAt) {
    const expiresAt = Math.floor(lockData.expiresAt / 1000);
    embed.addFields({
      name: 'Auto-unlock',
      value: `<t:${expiresAt}:R>`,
      inline: true
    } as any);
  }
  await interaction.reply({
    embeds: [embed],
    ephemeral: true
  });
}

// Auto-unlock function (called by timer)
async function autoUnlock(client: any, guildId: any, channelId: any, lockKey: any) {
  const locks = loadLocks();
  const lockData = locks[lockKey];
  if (!lockData) return;
  try {
    const guild = await client.guilds.fetch(guildId);
    const channel = await guild.channels.fetch(channelId);
    const everyoneRole = guild.roles.everyone;
    const prev = lockData.previousPerms;
    await channel.permissionOverwrites.edit(everyoneRole, {
      SendMessages: prev.sendMessages,
      AddReactions: prev.addReactions,
      CreatePublicThreads: prev.createThreads
    });
    delete locks[lockKey];
    saveLocks(locks);
    activeTimers.delete(lockKey);
    await channel.send({
      embeds: [new EmbedBuilder().setTitle('Channel Auto-Unlocked').setDescription('Lock duration expired - channel has been automatically unlocked')]
    });
    console.log(`Auto-unlocked channel ${channelId} in guild ${guildId}`);
  } catch (error: any) {
    console.error('Auto-unlock error:', error);
  }
}

// Restore timers on bot restart
export const restoreTimers = async (client: any) => {
  const locks = loadLocks();
  const now = Date.now();
  for (const [lockKey, lockData] of Object.entries(locks)) {
    if (lockData.expiresAt) {
      const remaining = lockData.expiresAt - now;
      const [guildId, channelId] = lockKey.split('-');
      if (remaining <= 0) {
        // Already expired, unlock now
        await autoUnlock(client, guildId, channelId, lockKey);
      } else {
        // Set timer for remaining time
        const timerId = setTimeout(async () => {
          await autoUnlock(client, guildId, channelId, lockKey);
        }, remaining);
        activeTimers.set(lockKey, timerId);
        console.log(`Restored lock timer for channel ${channelId} (${formatDuration(remaining)} remaining)`);
      }
    }
  }
};