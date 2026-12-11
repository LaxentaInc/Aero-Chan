import {
  ChatInputCommandInteraction,
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import antiRaid from '../../../modules/anti_raid';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';

const MODULE_CHOICES = [
  { name: 'AntiNuke', value: 'AntiNuke' },
  { name: 'AntiSpam', value: 'AntiSpam' },
  { name: 'APA (Permission Abuse)', value: 'APA' },
  { name: 'AMA (Mass Action)', value: 'AMA' },
  { name: 'Bot Protection', value: 'bot-protection' },
  { name: 'Age Verify', value: 'AgeVerify' },
  { name: 'Mass Join', value: 'MassJoin' },
] as const;

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseSettingValue(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === 'true' || trimmed.toLowerCase() === 'on') return true;
  if (trimmed.toLowerCase() === 'false' || trimmed.toLowerCase() === 'off') return false;
  const num = Number(trimmed);
  if (!Number.isNaN(num) && trimmed.length > 0) return num;
  return trimmed;
}

// normalizes user-friendly setting aliases onto each module's canonical config keys
function mapModuleSettingKey(moduleKey: string, settingName: string): string {
  const normalized = settingName.trim().toLowerCase();
  if (normalized === 'logchannel' || normalized === 'logchannelid') {
    return moduleKey === 'AntiNuke' ? 'logChannel' : 'logChannelId';
  }
  if (normalized === 'action' || normalized === 'punishment') {
    if (moduleKey === 'AntiNuke') return 'userAction';
    if (moduleKey === 'AntiSpam') return 'punishmentType';
    if (moduleKey === 'APA') return 'punishment';
    return 'action';
  }
  if (normalized === 'limit' || normalized === 'threshold') {
    if (moduleKey === 'MassJoin') return 'joinsLimit';
    if (moduleKey === 'AntiSpam') return 'messageCount';
    if (moduleKey === 'AMA') return 'kickThreshold';
    return 'channelDelete';
  }
  if (normalized === 'minage') {
    return 'minAccountAge';
  }
  if (normalized === 'window' || normalized === 'timewindow') {
    if (moduleKey === 'AntiSpam') return 'messageTimeWindow';
    return 'timeWindow';
  }
  return settingName.trim();
}

export default {
  data: new SlashCommandBuilder()
    .setName('antiraid')
    .setDescription('Anti-raid protection system management')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((sub) =>
      sub.setName('panel').setDescription('Open the interactive Anti-Raid control panel'),
    )
    .addSubcommand((sub) =>
      sub.setName('status').setDescription('Check anti-raid system and module status'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('toggle')
        .setDescription('Enable or disable the master anti-raid system')
        .addBooleanOption((opt) =>
          opt
            .setName('enabled')
            .setDescription('Enable or disable anti-raid protection')
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('module')
        .setDescription('Enable or disable an individual anti-raid module')
        .addStringOption((opt) =>
          opt
            .setName('name')
            .setDescription('Protection module')
            .setRequired(true)
            .addChoices(...MODULE_CHOICES),
        )
        .addBooleanOption((opt) =>
          opt.setName('enabled').setDescription('Enable or disable module').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('config')
        .setDescription('View or update a protection module configuration')
        .addStringOption((opt) =>
          opt
            .setName('module')
            .setDescription('Protection module')
            .setRequired(true)
            .addChoices(...MODULE_CHOICES),
        )
        .addStringOption((opt) =>
          opt
            .setName('setting')
            .setDescription('Setting key (e.g. action, minage, limit, timewindow, logchannel)')
            .setRequired(false),
        )
        .addStringOption((opt) =>
          opt.setName('value').setDescription('New setting value').setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('whitelist')
        .setDescription('Manage whitelisted users or bots for a module')
        .addStringOption((opt) =>
          opt
            .setName('action')
            .setDescription('Whitelist action')
            .setRequired(true)
            .addChoices(
              { name: 'Add', value: 'add' },
              { name: 'Remove', value: 'remove' },
              { name: 'List', value: 'list' },
            ),
        )
        .addStringOption((opt) =>
          opt
            .setName('module')
            .setDescription('Target module')
            .setRequired(true)
            .addChoices(...MODULE_CHOICES),
        )
        .addUserOption((opt) =>
          opt.setName('user').setDescription('User or bot to whitelist/unwhitelist').setRequired(false),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('emergency').setDescription('Emergency disable all anti-raid modules'),
    )
    .addSubcommand((sub) =>
      sub.setName('stats').setDescription('Show system-wide anti-raid statistics'),
    ),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guild === null) {
      await interaction.reply({
        content: 'Anti-Raid commands can only be used inside a server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const member =
      interaction.member instanceof GuildMember
        ? interaction.member
        : await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
    const hasPerm =
      member !== null &&
      (member.permissions.has(PermissionFlagsBits.Administrator) ||
        member.permissions.has(PermissionFlagsBits.ManageGuild));
    if (!hasPerm) {
      await interaction.reply({
        content: 'You need Administrator or Manage Server permission to manage Anti-Raid.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    antiRaid.registerPanelRouter();
    const subcommand = interaction.options.getSubcommand();

    try {
      switch (subcommand) {
        case 'panel':
          await handlePanel(interaction);
          break;
        case 'status':
          await handleStatus(interaction);
          break;
        case 'toggle':
          await handleToggle(interaction);
          break;
        case 'module':
          await handleModuleToggle(interaction);
          break;
        case 'config':
          await handleConfig(interaction);
          break;
        case 'whitelist':
          await handleWhitelist(interaction);
          break;
        case 'emergency':
          await handleEmergency(interaction);
          break;
        case 'stats':
          await handleStats(interaction);
          break;
        default:
          await interaction.reply({
            content: 'Unknown subcommand.',
            flags: MessageFlags.Ephemeral,
          });
      }
    } catch (error: unknown) {
      logger.error(`[Slash:antiraid] error executing "${subcommand}": ${formatError(error)}`);
      const payload = {
        content: 'An error occurred while executing the antiraid command.',
        flags: MessageFlags.Ephemeral,
      } as const;
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(payload);
      } else {
        await interaction.reply(payload);
      }
    }
  },
};

async function handlePanel(interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild === null) return;
  await antiRaid.isAntiRaidEnabledAsync(interaction.guild.id);
  const payload = antiRaid.buildPanelPayload(interaction.guild.id, interaction.user.id, 0);
  await interaction.reply(payload);
}

async function handleStatus(interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild === null) return;
  await antiRaid.isAntiRaidEnabledAsync(interaction.guild.id);
  const status = antiRaid.getGuildStatus(interaction.guild.id);

  const lines: string[] = [];
  for (const [moduleName, moduleStatus] of Object.entries(status.modules)) {
    const isEnabled =
      moduleStatus.enabled !== false && moduleStatus.config?.enabled !== false;
    lines.push(`${moduleName}: **${isEnabled ? 'Enabled' : 'Disabled'}**`);
  }

  const embed = createPlainEmbed({
    title: 'Anti-Raid System Status',
    fields: [
      {
        name: 'System Status',
        value: status.antiRaidEnabled ? 'Enabled' : 'Disabled',
        inline: true,
      },
      {
        name: 'Modules Loaded',
        value: String(status.moduleCount),
        inline: true,
      },
      {
        name: 'Database',
        value: status.isConnectedToMongoDB ? 'Connected' : 'Redis / Local Cache',
        inline: true,
      },
      {
        name: 'Module Status',
        value: lines.join('\n') || 'No modules loaded',
        inline: false,
      },
    ],
    footer: 'Configure inside Discord with /antiraid panel | https://colorwall.xyz',
    timestamp: true,
  });

  await interaction.reply({ embeds: [embed] });
}

async function handleToggle(interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild === null) return;
  const enabled = interaction.options.getBoolean('enabled', true);
  const success = await antiRaid.toggleAntiRaid(interaction.guild.id, enabled);

  if (!success) {
    await interaction.reply({
      content: 'Failed to update anti-raid settings. Check Redis/MongoDB connection.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const embed = createPlainEmbed({
    title: 'Anti-Raid System Updated',
    description: `Anti-raid protection has been **${enabled ? 'enabled' : 'disabled'}** for **${interaction.guild.name}**.`,
    fields: [
      {
        name: 'Impact',
        value: enabled
          ? '- Active protection modules will process server events\n- Use `/antiraid panel` to manage individual modules inside Discord'
          : '- All anti-raid modules are paused for this server\n- Re-enable anytime with `/antiraid toggle enabled:true`',
        inline: false,
      },
    ],
    footer: 'Discord-only controls | https://colorwall.xyz',
    timestamp: true,
  });

  await interaction.reply({ embeds: [embed] });
}

async function handleModuleToggle(interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild === null) return;
  const name = interaction.options.getString('name', true);
  const enabled = interaction.options.getBoolean('enabled', true);

  const resolvedKey = antiRaid.resolveModuleKey(name);
  if (resolvedKey === null) {
    await interaction.reply({
      content: `Unknown module "${name}".`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const updated = await antiRaid.toggleModule(interaction.guild.id, resolvedKey, enabled);
  if (!updated) {
    await interaction.reply({
      content: `Failed to update module **${resolvedKey}**.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const embed = createPlainEmbed({
    title: 'Module Status Updated',
    description: `**${resolvedKey}** has been **${enabled ? 'enabled' : 'disabled'}** for this server.`,
    footer: 'Use /antiraid panel for interactive controls',
    timestamp: true,
  });

  await interaction.reply({ embeds: [embed] });
}

async function handleConfig(interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild === null) return;
  const modInput = interaction.options.getString('module', true);
  const settingInput = interaction.options.getString('setting');
  const valueInput = interaction.options.getString('value');

  const resolvedKey = antiRaid.resolveModuleKey(modInput);
  if (resolvedKey === null) {
    await interaction.reply({
      content: `Unknown module "${modInput}".`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const mod = antiRaid.modules.get(resolvedKey);
  if (mod === undefined) {
    await interaction.reply({
      content: `Module **${resolvedKey}** is not loaded.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (settingInput === null || valueInput === null) {
    const cfg =
      typeof mod.getConfigAsync === 'function'
        ? await mod.getConfigAsync(interaction.guild.id)
        : mod.getConfig?.(interaction.guild.id) ?? { enabled: true };

    const entries = Object.entries(cfg)
      .filter(([, val]) => typeof val !== 'object' || val === null)
      .slice(0, 15)
      .map(([k, v]) => `**${k}:** ${String(v)}`)
      .join('\n');

    const embed = createPlainEmbed({
      title: `${resolvedKey} Configuration`,
      description: entries || 'No primitive settings found.',
      footer: 'Use /antiraid config <module> <setting> <value> to modify',
      timestamp: true,
    });
    await interaction.reply({ embeds: [embed] });
    return;
  }

  const targetKey = mapModuleSettingKey(resolvedKey, settingInput);
  const parsedVal = parseSettingValue(valueInput);
  if (typeof mod.updateConfig !== 'function') {
    await interaction.reply({
      content: `Module **${resolvedKey}** does not support runtime config updates.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const res: unknown = mod.updateConfig(interaction.guild.id, { [targetKey]: parsedVal });
  const ok: unknown = res instanceof Promise ? await res : res;
  if (ok === false) {
    await interaction.reply({
      content: `Failed to update **${resolvedKey}.${targetKey}**.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const embed = createPlainEmbed({
    title: 'Module Configuration Updated',
    description: `Updated **${resolvedKey}** setting **${targetKey}** to \`${String(parsedVal)}\`.`,
    footer: 'Persisted to Redis and backing storage',
    timestamp: true,
  });
  await interaction.reply({ embeds: [embed] });
}

async function handleWhitelist(interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild === null) return;
  const action = interaction.options.getString('action', true);
  const modInput = interaction.options.getString('module', true);
  const user = interaction.options.getUser('user');

  const resolvedKey = antiRaid.resolveModuleKey(modInput);
  if (resolvedKey === null) {
    await interaction.reply({
      content: `Unknown module "${modInput}".`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const mod = antiRaid.modules.get(resolvedKey);
  if (mod === undefined || typeof mod.getConfig !== 'function' || typeof mod.updateConfig !== 'function') {
    await interaction.reply({
      content: `Module **${resolvedKey}** does not support whitelist updates.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const cfg =
    typeof mod.getConfigAsync === 'function'
      ? await mod.getConfigAsync(interaction.guild.id)
      : mod.getConfig(interaction.guild.id);

  const listKey =
    resolvedKey === 'bot-protection'
      ? 'whitelistedBots'
      : Array.isArray(cfg.whitelistedUsers)
        ? 'whitelistedUsers'
        : 'trustedUsers';

  const currentRaw = cfg[listKey];
  const currentList = Array.isArray(currentRaw)
    ? currentRaw.filter((id): id is string => typeof id === 'string')
    : [];

  if (action === 'list') {
    const formatted =
      currentList.length > 0
        ? currentList.map((id) => `<@${id}> (\`${id}\`)`).join('\n')
        : 'No whitelisted entries.';
    const embed = createPlainEmbed({
      title: `${resolvedKey} Whitelist`,
      description: formatted,
      footer: `Field: ${listKey}`,
      timestamp: true,
    });
    await interaction.reply({ embeds: [embed] });
    return;
  }

  if (user === null) {
    await interaction.reply({
      content: 'Please specify a user or bot for add/remove actions.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  let nextList: string[];
  if (action === 'add') {
    nextList = currentList.includes(user.id) ? currentList : [...currentList, user.id];
  } else {
    nextList = currentList.filter((id) => id !== user.id);
  }

  const res = mod.updateConfig(interaction.guild.id, { [listKey]: nextList });
  if (res instanceof Promise) {
    await res;
  }

  const embed = createPlainEmbed({
    title: 'Whitelist Updated',
    description: `${action === 'add' ? 'Added' : 'Removed'} <@${user.id}> (${user.tag}) in **${resolvedKey}** (${listKey}).`,
    timestamp: true,
  });
  await interaction.reply({ embeds: [embed] });
}

async function handleEmergency(interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild === null) return;
  await interaction.deferReply();
  try {
    await antiRaid.emergencyDisable(interaction.guild.id);
    const embed = createPlainEmbed({
      title: 'Emergency Shutdown Complete',
      description: 'All anti-raid modules have been emergency disabled for this server.',
      fields: [
        {
          name: 'Actions Taken',
          value: [
            '- Master anti-raid switch disabled',
            '- All seven protection modules disabled',
            '- Automatic protections paused until re-enabled',
          ].join('\n'),
          inline: false,
        },
      ],
      footer: 'Use /antiraid toggle or /antiraid panel to re-enable when ready',
      timestamp: true,
    });
    await interaction.editReply({ embeds: [embed] });
  } catch (error: unknown) {
    logger.error(`[Slash:antiraid] emergency disable failed: ${formatError(error)}`);
    await interaction.editReply({
      content: 'Emergency shutdown failed. Check logs for details.',
    });
  }
}

async function handleStats(interaction: ChatInputCommandInteraction): Promise<void> {
  const systemStats = antiRaid.getSystemStats();
  const embed = createPlainEmbed({
    title: 'Anti-Raid System Statistics',
    fields: [
      { name: 'Total Modules', value: String(systemStats.totalModules), inline: true },
      { name: 'Total Guilds', value: String(systemStats.totalGuilds), inline: true },
      { name: 'Enabled Guilds', value: String(systemStats.enabledGuilds), inline: true },
      { name: 'Disabled Guilds', value: String(systemStats.disabledGuilds), inline: true },
      {
        name: 'Database Status',
        value: systemStats.mongoConnected ? 'Connected' : 'Disconnected',
        inline: true,
      },
      {
        name: 'Loaded Modules',
        value: systemStats.moduleNames.join('\n') || 'None',
        inline: false,
      },
    ],
    footer: 'System-wide statistics | https://colorwall.xyz',
    timestamp: true,
  });

  await interaction.reply({ embeds: [embed] });
}
