import { AuditLogEvent, GuildMember, User } from 'discord.js';
import { logger } from '../utils/logger';
import AccountAgeProtectionModule from '../modules/ageVerify';
import antiRaid from '../modules/anti_raid';
import botProtection from '../modules/bot-protection';
import massJoin from '../modules/massJoin';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// routes incoming guild member joins through bot-protection, mass-join detection, and age verification
export default {
  name: 'guildMemberAdd',
  once: false,
  async execute(member: GuildMember): Promise<void> {
    if (member.user.id.length === 0 || member.guild.id.length === 0) return;

    const accountAge = Date.now() - member.user.createdTimestamp;
    const accountAgeDays = Math.floor(accountAge / (1000 * 60 * 60 * 24));
    logger.info('[MemberJoin] new member joined', {
      username: member.user.username,
      userId: member.user.id,
      guildName: member.guild.name,
      accountAgeDays,
      isBot: member.user.bot,
    });

    try {
      if (!antiRaid.isAntiRaidEnabled(member.guild.id)) {
        return;
      }

      if (member.user.bot) {
        let inviter: User | null = null;
        try {
          const auditLogs = await member.guild.fetchAuditLogs({
            type: AuditLogEvent.BotAdd,
            limit: 10,
          });
          const inviteLog = auditLogs.entries.find(
            (entry) =>
              entry.target?.id === member.user.id && Date.now() - entry.createdTimestamp < 15_000,
          );
          if (inviteLog?.executor instanceof User) {
            inviter = inviteLog.executor;
          }
        } catch (auditError: unknown) {
          logger.warn(
            `[guildMemberAdd] could not fetch BotAdd audit logs in ${member.guild.id}: ${formatError(auditError)}`,
          );
        }

        await botProtection.handleBotJoin(member, inviter);
      } else {
        await massJoin.handleMemberJoin(member);
        await AccountAgeProtectionModule.handleMemberJoin(member);
      }
    } catch (error: unknown) {
      logger.error('[guildMemberAdd] error handling member join', {
        error: formatError(error),
        username: member.user.username,
        guildId: member.guild.id,
      });
    }
  },
};
