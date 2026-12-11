import { Guild, GuildMember, PermissionFlagsBits } from 'discord.js';
import { logger } from '../../../utils/logger';
import { AntiSpamSettings } from './config';
import { sendPunishmentDM } from './notification';

export interface SpamViolation {
  type: string;
  data: {
    count?: number;
    timeWindow?: number;
    links?: string[] | string;
    reason?: string;
    moderator?: string;
  };
}

export interface SpamPunishmentContext {
  guild: Guild;
  channel: { id: string; send?: (opts: unknown) => Promise<unknown> };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// builds human-readable punishment reason string from spam violations
function buildPunishmentReason(violations: SpamViolation[]): string {
  const reasons = violations.map((v) => {
    switch (v.type) {
      case 'message_spam':
        return `Message spam (${String(v.data.count ?? 0)} in ${String(v.data.timeWindow ?? 0)}s)`;
      case 'link_spam':
        return 'Blocked link posted';
      case 'image_spam':
        return `Image spam (${String(v.data.count ?? 0)} in ${String(v.data.timeWindow ?? 0)}s)`;
      case 'webhook_spam':
        return `Webhook spam (${String(v.data.count ?? 0)} in ${String(v.data.timeWindow ?? 0)}s)`;
      case 'manual_warn':
        return `Manual warning by ${v.data.moderator ?? 'Moderator'}: ${v.data.reason ?? 'Spam'}`;
      default:
        return 'Spam detected';
    }
  });
  return `AntiSpam: ${reasons.join(', ')}`;
}

// executes timeout, kick, or ban punishment against a guild member; safely exits when member or bot member is null
async function executePunishment(
  context: SpamPunishmentContext,
  targetMember: GuildMember | null | undefined,
  violations: SpamViolation[],
  config: Partial<AntiSpamSettings>,
  stats: Record<string, number>,
  notifyPunishmentFn: (
    ctx: SpamPunishmentContext,
    tm: GuildMember,
    viols: SpamViolation[],
    cfg: Partial<AntiSpamSettings>,
  ) => Promise<void>,
): Promise<void> {
  try {
    if (targetMember === null || targetMember === undefined) return;
    const botMember = context.guild.members.me;
    if (botMember === null) return;

    if (botMember.roles.highest.position <= targetMember.roles.highest.position) {
      logger.warn(
        `[SpamProtection] cannot punish ${targetMember.user.username} due to role hierarchy`,
      );
      return;
    }

    let punishmentExecuted = false;
    let punishmentType = '';
    let punishmentDetails = '';
    const reason = buildPunishmentReason(violations);

    if (config.punishmentType === 'timeout') {
      if (!botMember.permissions.has(PermissionFlagsBits.ModerateMembers)) {
        logger.warn('[SpamProtection] missing ModerateMembers permission for timeout');
        return;
      }

      let durationSeconds = config.timeoutDuration ?? 0;
      if (durationSeconds <= 0 && typeof config.timeoutMinutes === 'number') {
        durationSeconds = config.timeoutMinutes * 60;
      }
      if (durationSeconds <= 0) durationSeconds = 300;

      try {
        await targetMember.timeout(durationSeconds * 1000, reason);
        punishmentExecuted = true;
        punishmentType = 'Timed Out';
        punishmentDetails = `${String(Math.round(durationSeconds / 60))} minutes`;
      } catch (timeoutErr: unknown) {
        logger.error(`[SpamProtection] failed to timeout ${targetMember.id}: ${formatError(timeoutErr)}`);
        return;
      }
    } else if (config.punishmentType === 'kick') {
      if (!botMember.permissions.has(PermissionFlagsBits.KickMembers)) {
        logger.warn('[SpamProtection] missing KickMembers permission for kick');
        return;
      }
      await targetMember.kick(reason);
      punishmentExecuted = true;
      punishmentType = 'Kicked';
      punishmentDetails = 'from server';
    } else if (config.punishmentType === 'ban') {
      if (!botMember.permissions.has(PermissionFlagsBits.BanMembers)) {
        logger.warn('[SpamProtection] missing BanMembers permission for ban');
        return;
      }
      await targetMember.ban({
        reason,
        deleteMessageSeconds: 86400,
      });
      punishmentExecuted = true;
      punishmentType = 'Banned';
      punishmentDetails = 'permanently';
    }

    if (punishmentExecuted) {
      stats.usersPunished = (stats.usersPunished ?? 0) + 1;

      await sendPunishmentDM(
        context,
        targetMember,
        violations,
        punishmentType,
        punishmentDetails,
        config,
      );

      setImmediate(() => {
        notifyPunishmentFn(context, targetMember, violations, config).catch((err: unknown) => {
          logger.error(`[SpamProtection] notifyPunishment failed: ${formatError(err)}`);
        });
      });
    }
  } catch (err: unknown) {
    logger.error(`[SpamProtection] punishment failed: ${formatError(err)}`);
  }
}

// applies a short 10s warning timeout to a member, returning false safely for null webhook members
async function executeWarningTimeout(
  member: GuildMember | null | undefined,
  reason: string,
): Promise<boolean> {
  if (member === null || member === undefined) {
    return false;
  }
  try {
    if (!member.moderatable) return false;
    await member.timeout(10 * 1000, reason);
    return true;
  } catch (error: unknown) {
    logger.error(
      `[SpamProtection] failed to warning-timeout user ${member.id}: ${formatError(error)}`,
    );
    return false;
  }
}

export { buildPunishmentReason, executePunishment, executeWarningTimeout };
export default {
  buildPunishmentReason,
  executePunishment,
  executeWarningTimeout,
};
