import type NodeCache from 'node-cache';
import { ActionType, GuildId, UserId } from '../../../types/antiraid';
import type { DeletedChannelRecord, DeletedRoleRecord } from './restoration';

export interface TrackedUserAction {
  type: ActionType;
  timestamp: number;
}

// records a deleted channel in memory for batch restoration
function trackDeletion(
  deletedChannels: Map<GuildId, DeletedChannelRecord[]>,
  guildId: GuildId,
  target: { id?: string; name?: string; type?: number; parentId?: string | null; position?: number },
): void {
  let list = deletedChannels.get(guildId);
  if (list === undefined) {
    list = [];
    deletedChannels.set(guildId, list);
  }
  list.push({
    id: target.id ?? '',
    name: target.name ?? 'unknown',
    type: target.type ?? 0,
    parentId: target.parentId ?? null,
    position: target.position,
    timestamp: Date.now(),
  });
}

// records a deleted role in memory for batch restoration
function trackRoleDeletion(
  deletedRoles: Map<GuildId, DeletedRoleRecord[]>,
  guildId: GuildId,
  target: {
    id?: string;
    name?: string;
    color?: number;
    permissions?: unknown;
    position?: number;
    hoist?: boolean;
    mentionable?: boolean;
  },
): void {
  let list = deletedRoles.get(guildId);
  if (list === undefined) {
    list = [];
    deletedRoles.set(guildId, list);
  }
  list.push({
    id: target.id ?? '',
    name: target.name ?? 'unknown',
    color: target.color ?? 0,
    permissions: target.permissions ?? 0n,
    position: target.position ?? 0,
    hoist: target.hoist ?? false,
    mentionable: target.mentionable ?? false,
    timestamp: Date.now(),
  });
}

// tracks a destructive user action with timestamp for rolling threshold counting
function trackAction(
  recentActions: NodeCache,
  guildId: GuildId,
  userId: UserId,
  eventType: ActionType,
): void {
  const key = `${guildId}-${userId}`;
  const actions = recentActions.get<TrackedUserAction[]>(key) ?? [];
  actions.push({
    type: eventType,
    timestamp: Date.now(),
  });
  recentActions.set(key, actions);
}

// returns count of recent destructive actions by a user within the 30s window
function getActionCount(
  recentActions: NodeCache,
  guildId: GuildId,
  userId: UserId,
  eventType: ActionType | null = null,
): number {
  const now = Date.now();
  const key = `${guildId}-${userId}`;
  const actions = recentActions.get<TrackedUserAction[]>(key) ?? [];
  return actions.filter((action) => {
    const withinWindow = now - action.timestamp < 30_000;
    const matchesType = eventType === null || action.type === eventType;
    return withinWindow && matchesType;
  }).length;
}

// clears tracked action history for a punished user
function clearUserActions(recentActions: NodeCache, guildId: GuildId, userId: UserId): void {
  recentActions.del(`${guildId}-${userId}`);
}

// clears queued channel deletions for a guild after restoration
function clearDeletions(
  deletedChannels: Map<GuildId, DeletedChannelRecord[]>,
  guildId: GuildId,
): void {
  deletedChannels.set(guildId, []);
}

export {
  trackDeletion,
  trackRoleDeletion,
  trackAction,
  getActionCount,
  clearUserActions,
  clearDeletions,
};
export default {
  trackDeletion,
  trackRoleDeletion,
  trackAction,
  getActionCount,
  clearUserActions,
  clearDeletions,
};
