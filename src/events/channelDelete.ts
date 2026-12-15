import { AuditLogEvent, GuildMember, PermissionFlagsBits } from "discord.js";
import antiNuke from "../modules/AntiNuke";
import logManager from "../modules/helpers/logManager";
import { createPlainEmbed } from "../utils/plainEmbed";
import { logger } from "../utils/logger";

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// returns true if the executor is the guild owner or outranks the bot with admin/kick/manage perms
function isHigherAuthorityThanBot(
  executorMember: GuildMember | null,
  botMember: GuildMember | null,
  ownerId: string,
  executorId: string,
): boolean {
  if (executorId === ownerId) {
    return true;
  }
  if (executorMember === null || botMember === null) {
    return false;
  }

  const outranksBot =
    executorMember.roles.highest.position > botMember.roles.highest.position;
  const hasPowerPerms =
    executorMember.permissions.has(PermissionFlagsBits.Administrator) ||
    executorMember.permissions.has(PermissionFlagsBits.KickMembers) ||
    executorMember.permissions.has(PermissionFlagsBits.BanMembers) ||
    executorMember.permissions.has(PermissionFlagsBits.ManageChannels);

  return outranksBot && hasPowerPerms;
}

export default {
  name: 'channelDelete',
  async execute(channel: any, client: any) {
    try {
      if (!channel.guild) return;

      // handle aero log/alert channel deletion with role-hierarchy check
      if (['aero-logs', 'aero-alerts'].includes(channel.name)) {
        const guild = channel.guild;
        logManager.invalidateCache(guild.id);

        let executorId: string | null = null;
        let executorTag = 'Unknown';
        let higherAuthority = false;

        try {
          const auditLogs = await guild.fetchAuditLogs({
            type: AuditLogEvent.ChannelDelete,
            limit: 5,
          });
          const entry = auditLogs.entries.find(
            (e: any) =>
              e.target?.id === channel.id &&
              Date.now() - e.createdTimestamp < 15_000,
          );

          if (entry?.executor && typeof entry.executor.id === 'string') {
            const resolvedExecutorId: string = entry.executor.id;
            executorId = resolvedExecutorId;
            executorTag = entry.executor.tag || entry.executor.username || resolvedExecutorId;
            if (resolvedExecutorId !== client?.user?.id) {
              const botMember =
                guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
              const executorMember =
                guild.members.cache.get(resolvedExecutorId) ??
                (await guild.members.fetch(resolvedExecutorId).catch(() => null));

              higherAuthority = isHigherAuthorityThanBot(
                executorMember,
                botMember,
                guild.ownerId,
                resolvedExecutorId,
              );
            }
          }
        } catch (auditErr: unknown) {
          logger.warn(
            `[channelDelete] could not inspect audit log for ${channel.name} in ${guild.id}: ${formatErrorMessage(auditErr)}`,
          );
        }

        if (higherAuthority && executorId !== null) {
          logger.info(
            `[channelDelete] ${channel.name} deleted by higher-authority user ${executorTag} (${executorId}) in ${guild.name}; suppressing auto-recreation`,
          );
          await logManager.suppressChannelAutoCreate(guild.id, channel.name, executorId);

          // dm the server owner instead of recreating the channel
          try {
            const owner = await guild.fetchOwner();
            await owner.send({
              embeds: [
                createPlainEmbed({
                  title: 'Aero Log Channel Disabled',
                  description: `**#${channel.name}** in **${guild.name}** was deleted by **${executorTag}** (\`${executorId}\`).\n\nBecause they outrank Aero (or are the server owner), Aero has saved this preference and will **not** recreate **#${channel.name}** automatically again.`,
                }),
              ],
            });
          } catch (dmErr: unknown) {
            logger.warn(
              `[channelDelete] failed to DM owner of ${guild.id} about ${channel.name}: ${formatErrorMessage(dmErr)}`,
            );
          }
        } else {
          logger.info(
            `[channelDelete] ${channel.name} deleted by lower/equal role (${executorTag}); scheduling recreation in 61s`,
          );
          logManager.suspendRecreation(guild.id, 60000);

          setTimeout(async () => {
            try {
              const cachedGuild = client.guilds.cache.get(guild.id) as any;
              if (!cachedGuild) return;
              if (channel.name === 'aero-logs') {
                await logManager.getLogChannel(cachedGuild);
              } else if (channel.name === 'aero-alerts') {
                await logManager.getAlertChannel(cachedGuild);
              }
            } catch (e: any) {
              logger.error(
                `[channelDelete] failed to recreate ${channel.name} in ${guild.id}: ${formatErrorMessage(e)}`,
              );
            }
          }, 61000).unref();
        }
      }

      console.log(`[ANTI-NUKE] Channel deleted: ${channel.name} in ${channel.guild.name}`);
      await antiNuke.handleChannelDelete(channel);
    } catch (error: any) {
      console.error('[ANTI-NUKE] Error in channelDelete event:', error.message);
    }
  }
};