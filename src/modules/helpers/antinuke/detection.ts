import { AuditLogEvent, Guild, GuildMember, User } from 'discord.js';
import type NodeCache from 'node-cache';
import { ActionType, UserId } from '../../../types/antiraid';
import { logger } from '../../../utils/logger';
import { AntiNukeSettings } from './config';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// maps antinuke action types to discord audit log events including sticker deletion
function getAuditType(eventType: ActionType): AuditLogEvent | undefined {
  const map: Record<string, AuditLogEvent> = {
    CHANNEL_DELETE: AuditLogEvent.ChannelDelete,
    CHANNEL_CREATE: AuditLogEvent.ChannelCreate,
    ROLE_DELETE: AuditLogEvent.RoleDelete,
    EMOJI_DELETE: AuditLogEvent.EmojiDelete,
    STICKER_DELETE: AuditLogEvent.StickerDelete,
    WEBHOOK_CREATE: AuditLogEvent.WebhookCreate,
    WEBHOOK_UPDATE: AuditLogEvent.WebhookUpdate,
  };
  return map[eventType];
}

interface CachedExecutorEntry {
  executor: User;
  timestamp: number;
}

export interface AuditDetectionContext {
  executorCache: NodeCache;
  auditLogRequests: Map<string, Promise<User | null>>;
}

// resolves the executor from guild audit logs using a short-lived cache and in-flight request coalescing
async function findExecutor(
  guild: Guild,
  eventType: ActionType,
  target: { id?: string; user?: { id?: string } },
  context: AuditDetectionContext,
): Promise<User | null> {
  const auditType = getAuditType(eventType);
  if (auditType === undefined) {
    logger.warn(`[AntiNuke] no audit type mapped for event: ${eventType}`);
    return null;
  }

  const cacheKey = `${guild.id}-${String(auditType)}`;

  const cached = context.executorCache.get<CachedExecutorEntry>(cacheKey);
  if (cached !== undefined && Date.now() - cached.timestamp < 2000) {
    return cached.executor;
  }

  const pendingRequest = context.auditLogRequests.get(cacheKey);
  if (pendingRequest !== undefined) {
    return pendingRequest;
  }

  const fetchPromise = (async (): Promise<User | null> => {
    try {
      const logs = await guild.fetchAuditLogs({
        type: auditType,
        limit: 10,
      });

      const targetId = target.id ?? target.user?.id;
      const entry = logs.entries.find((e) => {
        const entryTarget = e.target as { id?: string } | null;
        const exactMatch = entryTarget?.id === targetId;
        const recent = Date.now() - e.createdTimestamp < 10_000;
        return recent && (exactMatch || targetId === undefined);
      });

      const finalEntry = entry ?? logs.entries.first();
      const executor = finalEntry?.executor ?? null;

      if (executor instanceof User) {
        context.executorCache.set(cacheKey, {
          executor,
          timestamp: Date.now(),
        });
        return executor;
      }
      return null;
    } catch (err: unknown) {
      logger.error(
        `[AntiNuke] failed to fetch audit logs for ${eventType} in ${guild.id}: ${formatError(err)}`,
      );
      return null;
    } finally {
      context.auditLogRequests.delete(cacheKey);
    }
  })();

  context.auditLogRequests.set(cacheKey, fetchPromise);
  return fetchPromise;
}

// checks whether a user is guild owner, dynamically whitelisted, trusted, or holds a trusted role
function isTrusted(user: User, guild: Guild, config: Partial<AntiNukeSettings>): boolean {
  if (user.id === guild.ownerId) return true;
  if (Array.isArray(config.trustedUsers) && config.trustedUsers.includes(user.id)) return true;
  if (Array.isArray(config.whitelistedUsers) && config.whitelistedUsers.includes(user.id)) {
    return true;
  }
  const member = guild.members.cache.get(user.id);
  if (member !== undefined && Array.isArray(config.trustedRoles)) {
    return member.roles.cache.some((r) => config.trustedRoles?.includes(r.id) === true);
  }
  return false;
}

// returns the configured action threshold for bots or human users
function getThreshold(
  eventType: ActionType,
  config: Partial<AntiNukeSettings>,
  isBot = false,
): number {
  if (isBot) {
    const botMap: Record<string, number> = {
      CHANNEL_DELETE: config.botChannelDelete ?? 2,
      CHANNEL_CREATE: config.botChannelCreate ?? 3,
      ROLE_DELETE: config.botRoleDelete ?? 2,
      EMOJI_DELETE: config.botEmojiDelete ?? 2,
      STICKER_DELETE: config.botStickerDelete ?? 2,
      WEBHOOK_CREATE: config.botWebhookCreate ?? 2,
      WEBHOOK_UPDATE: config.botWebhookUpdate ?? 3,
    };
    return botMap[eventType] ?? 2;
  }

  const userMap: Record<string, number> = {
    CHANNEL_DELETE: config.channelDelete ?? 5,
    CHANNEL_CREATE: config.channelCreate ?? 8,
    ROLE_DELETE: config.roleDelete ?? 5,
    EMOJI_DELETE: config.emojiDelete ?? 5,
    STICKER_DELETE: config.stickerDelete ?? 5,
    WEBHOOK_CREATE: config.webhookCreate ?? 3,
    WEBHOOK_UPDATE: config.webhookUpdate ?? 5,
  };
  return userMap[eventType] ?? 999;
}

// checks hierarchy and manageability before attempting role strip or punishment
async function canPunish(
  guild: Guild,
  executorId: UserId,
): Promise<{ can: boolean; reason?: string; member?: GuildMember }> {
  try {
    const member = await guild.members.fetch(executorId).catch(() => null);
    if (member === null) {
      return { can: false, reason: 'User left server' };
    }
    const botMember = guild.members.me;
    if (botMember === null) {
      return { can: false, reason: 'Cannot fetch bot member' };
    }
    if (!member.manageable) {
      return {
        can: false,
        reason: 'Role hierarchy: Target has higher/equal role than bot',
      };
    }
    if (member.id === guild.ownerId) {
      return { can: false, reason: 'Cannot punish server owner' };
    }
    return { can: true, member };
  } catch (err: unknown) {
    return { can: false, reason: formatError(err) };
  }
}

export { getAuditType, findExecutor, isTrusted, getThreshold, canPunish };
export default {
  getAuditType,
  findExecutor,
  isTrusted,
  getThreshold,
  canPunish,
};
