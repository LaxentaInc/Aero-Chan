import { Message, PermissionFlagsBits } from 'discord.js';
import antiRaid from '../../../modules/anti_raid';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// prefix command entrypoint for antiraid controls (!antiraid panel|status|on|off|module|emergency)
export default {
  name: 'antiraid',
  description: 'Manage Anti-Raid protection modules inside Discord',
  aliases: ['ar'],
  usage: '!antiraid [panel | status | on | off | module <name> <on|off> | emergency]',
  permissions: [PermissionFlagsBits.ManageGuild],
  category: 'moderations',

  async execute(message: Message, args: string[]): Promise<void> {
    if (message.guild === null || message.member === null) {
      await message.reply('Anti-Raid commands can only be used inside a server.');
      return;
    }

    const authorized =
      message.member.permissions.has(PermissionFlagsBits.Administrator) ||
      message.member.permissions.has(PermissionFlagsBits.ManageGuild);

    if (!authorized) {
      await message.reply(
        'You need Administrator or Manage Server permission to use Anti-Raid controls.',
      );
      return;
    }

    antiRaid.registerPanelRouter();

    const sub = (args[0] ?? 'panel').toLowerCase();
    const guildId = message.guild.id;

    try {
      if (sub === 'panel' || sub === 'ui' || sub === 'menu') {
        await antiRaid.isAntiRaidEnabledAsync(guildId);
        const payload = antiRaid.buildPanelPayload(guildId, message.author.id, 0);
        await message.reply(payload);
        return;
      }

      if (sub === 'status') {
        await antiRaid.isAntiRaidEnabledAsync(guildId);
        const status = antiRaid.getGuildStatus(guildId);
        const moduleLines = Object.entries(status.modules)
          .map(([name, modStatus]) => {
            const isEnabled =
              modStatus.enabled !== false && modStatus.config?.enabled !== false;
            return `${name}: **${isEnabled ? 'Enabled' : 'Disabled'}**`;
          })
          .join('\n');

        const embed = createPlainEmbed({
          title: 'Anti-Raid Status',
          fields: [
            {
              name: 'Master Protection',
              value: status.antiRaidEnabled ? 'Enabled' : 'Disabled',
              inline: true,
            },
            {
              name: 'Loaded Modules',
              value: String(status.moduleCount),
              inline: true,
            },
            {
              name: 'Modules',
              value: moduleLines || 'No modules loaded',
              inline: false,
            },
          ],
          footer: 'Use !antiraid panel for interactive buttons | https://colorwall.xyz',
          timestamp: true,
        });
        await message.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'on' || sub === 'enable') {
        const ok = await antiRaid.toggleAntiRaid(guildId, true);
        if (!ok) {
          await message.reply('Failed to enable Anti-Raid protection.');
          return;
        }
        const embed = createPlainEmbed({
          title: 'Anti-Raid Enabled',
          description: `Anti-Raid protection is now **enabled** for **${message.guild.name}**.`,
          footer: 'Use !antiraid panel to configure modules',
          timestamp: true,
        });
        await message.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'off' || sub === 'disable') {
        const ok = await antiRaid.toggleAntiRaid(guildId, false);
        if (!ok) {
          await message.reply('Failed to disable Anti-Raid protection.');
          return;
        }
        const embed = createPlainEmbed({
          title: 'Anti-Raid Disabled',
          description: `Anti-Raid protection is now **disabled** for **${message.guild.name}**.`,
          footer: 'Use !antiraid on or !antiraid panel to re-enable',
          timestamp: true,
        });
        await message.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'module' || sub === 'mod') {
        const moduleArg = args.at(1);
        const stateArg = args.at(2)?.toLowerCase();
        if (moduleArg === undefined || moduleArg.length === 0 || (stateArg !== 'on' && stateArg !== 'off')) {
          await message.reply(
            'Usage: `!antiraid module <antinuke|antispam|apa|ama|bot-protection|ageverify|massjoin> <on|off>`',
          );
          return;
        }

        const resolvedKey = antiRaid.resolveModuleKey(moduleArg);
        if (resolvedKey === null) {
          await message.reply(
            `Unknown module "${moduleArg}". Available: antinuke, antispam, apa, ama, bot-protection, ageverify, massjoin.`,
          );
          return;
        }

        const enabled = stateArg === 'on';
        const ok = await antiRaid.toggleModule(guildId, resolvedKey, enabled);
        if (!ok) {
          await message.reply(`Failed to update module **${resolvedKey}**.`);
          return;
        }

        const embed = createPlainEmbed({
          title: 'Module Updated',
          description: `**${resolvedKey}** is now **${enabled ? 'Enabled' : 'Disabled'}**.`,
          timestamp: true,
        });
        await message.reply({ embeds: [embed] });
        return;
      }

      if (sub === 'emergency') {
        await antiRaid.emergencyDisable(guildId);
        const embed = createPlainEmbed({
          title: 'Emergency Shutdown Complete',
          description: 'Master Anti-Raid switch and all 7 protection modules have been disabled.',
          footer: 'Use !antiraid on or !antiraid panel to re-enable',
          timestamp: true,
        });
        await message.reply({ embeds: [embed] });
        return;
      }

      await message.reply(
        'Usage: `!antiraid [panel | status | on | off | module <name> <on|off> | emergency]`',
      );
    } catch (error: unknown) {
      logger.error(`[Prefix:antiraid] command failed in ${guildId}: ${formatError(error)}`);
      await message.reply('An error occurred while processing the antiraid command.');
    }
  },
};
