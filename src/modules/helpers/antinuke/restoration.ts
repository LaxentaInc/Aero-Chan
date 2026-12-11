import { ChannelType, Guild, GuildChannelCreateOptions } from 'discord.js';
import { logger } from '../../../utils/logger';
import type { ExtendedClient } from '../../../types/client';
import type { AntiNukeSettings } from './config';
import {
  BackupChannelData,
  BackupRoleData,
  GuildBackupSnapshot,
  isRedisBackupFresh,
  loadBackupAsync,
  saveBackupAsync,
} from './storage';

const BACKUP_FRESH_MS = 30 * 60 * 1000;
const BACKUP_CONCURRENCY = 5;

export interface DeletedChannelRecord {
  id: string;
  name: string;
  type: number;
  parentId: string | null;
  position?: number;
  timestamp: number;
}

export interface DeletedRoleRecord {
  id: string;
  name: string;
  color: number;
  permissions: unknown;
  position: number;
  hoist: boolean;
  mentionable: boolean;
  timestamp: number;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// batch restores deleted roles and channels lazily loading backup from memory, redis, or json
async function batchRestoreChannels(
  guild: Guild,
  deletedChannels: Map<string, DeletedChannelRecord[]>,
  deletedRoles: Map<string, DeletedRoleRecord[]>,
  backups: Map<string, GuildBackupSnapshot>,
): Promise<{ restored: number; error?: string }> {
  const deletedCh = deletedChannels.get(guild.id) ?? [];
  const deletedR = deletedRoles.get(guild.id) ?? [];
  if (deletedCh.length === 0 && deletedR.length === 0) {
    return { restored: 0 };
  }

  let backup = backups.get(guild.id) ?? null;
  if (backup === null) {
    backup = await loadBackupAsync(guild.id);
    if (backup !== null) {
      backups.set(guild.id, backup);
    }
  }

  if (backup === null) {
    logger.warn(`[AntiNuke] no backup found for batch restoration of ${guild.name} (${guild.id})`);
    return { restored: 0, error: 'No backup' };
  }

  let restoredCount = 0;

  if (deletedR.length > 0) {
    const rolesToRestore = deletedR
      .map((d) => backup.roles.find((b) => b.id === d.id))
      .filter((r): r is BackupRoleData => r !== undefined)
      .sort((a, b) => a.position - b.position);

    for (const role of rolesToRestore) {
      try {
        await guild.roles.create({
          name: role.name,
          color: role.color,
          permissions: BigInt(role.permissions),
          hoist: role.hoist,
          mentionable: role.mentionable,
          reason: 'AntiNuke Batch Restoration',
        });
        restoredCount += 1;
      } catch (e: unknown) {
        logger.error(
          `[AntiNuke] failed to restore role ${role.name} in ${guild.id}: ${formatError(e)}`,
        );
      }
    }
  }

  if (deletedCh.length > 0) {
    const channelsToRestore = deletedCh
      .map((d) => backup.channels.find((b) => b.id === d.id))
      .filter((c): c is BackupChannelData => c !== undefined);

    const categories = channelsToRestore
      .filter((c) => c.type === Number(ChannelType.GuildCategory))
      .sort((a, b) => a.position - b.position);
    const others = channelsToRestore
      .filter((c) => c.type !== Number(ChannelType.GuildCategory))
      .sort((a, b) => a.position - b.position);

    const idMap = new Map<string, string>();

    for (const cat of categories) {
      try {
        const newChannel = await guild.channels.create({
          name: cat.name,
          type: ChannelType.GuildCategory,
          position: cat.position,
          reason: 'AntiNuke Batch Restoration',
        });
        idMap.set(cat.id, newChannel.id);
        restoredCount += 1;
      } catch (e: unknown) {
        logger.error(
          `[AntiNuke] failed to restore category ${cat.name} in ${guild.id}: ${formatError(e)}`,
        );
      }
    }

    for (const ch of others) {
      try {
        const options: GuildChannelCreateOptions = {
          name: ch.name,
          type: ch.type,
          reason: 'AntiNuke Batch Restoration',
        };

        if (ch.parentId !== null) {
          const mappedParent = idMap.get(ch.parentId);
          if (mappedParent !== undefined) {
            options.parent = mappedParent;
          } else if (guild.channels.cache.has(ch.parentId)) {
            options.parent = ch.parentId;
          }
        }
        options.position = ch.position;
        await guild.channels.create(options);
        restoredCount += 1;
      } catch (e: unknown) {
        logger.error(
          `[AntiNuke] failed to restore channel ${ch.name} in ${guild.id}: ${formatError(e)}`,
        );
      }
    }
  }

  deletedChannels.set(guild.id, []);
  deletedRoles.set(guild.id, []);
  return { restored: restoredCount };
}

// snapshots a single guild's channels and roles into memory, redis, and local json
async function backupGuild(
  guild: Guild,
  backups: Map<string, GuildBackupSnapshot>,
): Promise<{ channels?: number; roles?: number; error?: string }> {
  try {
    const channels: BackupChannelData[] = guild.channels.cache
      .map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type,
        position: 'position' in c && typeof c.position === 'number' ? c.position : 0,
        parentId: c.parentId ?? null,
      }))
      .slice(0, 200);

    const roles: BackupRoleData[] = guild.roles.cache
      .filter((r) => !r.managed && r.id !== guild.id)
      .map((r) => ({
        id: r.id,
        name: r.name,
        color: r.colors.primaryColor,
        permissions: r.permissions.bitfield.toString(),
        position: r.position,
        hoist: r.hoist,
        mentionable: r.mentionable,
      }))
      .slice(0, 100);

    const backupData: GuildBackupSnapshot = {
      channels,
      roles,
      updated: Date.now(),
    };

    backups.set(guild.id, backupData);
    await saveBackupAsync(guild.id, channels, roles);
    return {
      channels: channels.length,
      roles: roles.length,
    };
  } catch (err: unknown) {
    logger.error(`[AntiNuke] backup failed for ${guild.id}: ${formatError(err)}`);
    return { error: formatError(err) };
  }
}

// backs up enabled guilds asynchronously with bounded concurrency (5), skipping guilds with fresh (< 30m) redis backups
async function backupAllGuilds(
  client: ExtendedClient | null,
  backups: Map<string, GuildBackupSnapshot>,
  getConfig: (guildId: string) => Partial<AntiNukeSettings>,
): Promise<number> {
  if (client === null) return 0;

  const eligibleGuilds: Guild[] = [];
  for (const guild of client.guilds.cache.values()) {
    const config = getConfig(guild.id);
    if (config.enabled === true && config.tryRestore !== false) {
      eligibleGuilds.push(guild);
    }
  }

  let backedUpCount = 0;
  let index = 0;

  async function worker(): Promise<void> {
    while (index < eligibleGuilds.length) {
      const currentIdx = index;
      index += 1;
      const guild = eligibleGuilds[currentIdx];

      const memBackup = backups.get(guild.id);
      if (memBackup !== undefined && Date.now() - memBackup.updated < BACKUP_FRESH_MS) {
        continue;
      }

      const freshInRedis = await isRedisBackupFresh(guild.id, BACKUP_FRESH_MS);
      if (freshInRedis) {
        continue;
      }

      const res = await backupGuild(guild, backups);
      if (res.error === undefined) {
        backedUpCount += 1;
      }
    }
  }

  const workerCount = Math.min(BACKUP_CONCURRENCY, Math.max(1, eligibleGuilds.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  logger.info(`[AntiNuke] backed up ${String(backedUpCount)} guilds (skipped fresh backups)`);
  return backedUpCount;
}

export { batchRestoreChannels, backupGuild, backupAllGuilds };
export default {
  batchRestoreChannels,
  backupGuild,
  backupAllGuilds,
};
