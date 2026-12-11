import fs from 'fs';
import path from 'path';
import { logger } from '../../../utils/logger';
import { getRedisClient } from '../../../utils/redisClient';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { AntiNukeSettings } from './config';

const DATA_DIR = path.join(process.cwd(), 'data', 'antinuke');

export interface BackupChannelData {
  id: string;
  name: string;
  type: number;
  position: number;
  parentId: string | null;
}

export interface BackupRoleData {
  id: string;
  name: string;
  color: number;
  permissions: string;
  position: number;
  hoist: boolean;
  mentionable: boolean;
}

export interface GuildBackupSnapshot {
  channels: BackupChannelData[];
  roles: BackupRoleData[];
  updated: number;
}

export interface StrippedRoleEntry {
  id: string;
  name: string;
  managed: boolean;
  permissions: string;
  type: 'managed' | 'role';
}

export interface AntiNukeStripSnapshot {
  strippedRoles: StrippedRoleEntry[];
  strippedCount: number;
  failedManagedRoles: number;
  updated?: number;
}

export interface AntiNukeButtonRecord {
  customId?: string;
  type: string;
  userId: string;
  guildId: string;
  ownerId: string | null;
  createdAt: number;
  expiresAt: number;
}

interface GuildStorageFile {
  backup?: GuildBackupSnapshot;
  userStrips?: Record<string, AntiNukeStripSnapshot>;
  buttons?: Record<string, AntiNukeButtonRecord>;
  buttonsUpdated?: number;
  config?: Partial<AntiNukeSettings>;
  configUpdated?: number;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ensures data/antinuke directory exists for local json fallback storage
function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function getGuildFilePath(guildId: string): string {
  return path.join(DATA_DIR, `${guildId}.json`);
}

function loadGuildData(guildId: string): GuildStorageFile | null {
  ensureDataDir();
  const filePath = getGuildFilePath(guildId);
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(raw) as GuildStorageFile;
    }
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to load guild data for ${guildId}: ${formatError(err)}`);
  }
  return null;
}

function saveGuildData(guildId: string, data: GuildStorageFile): boolean {
  ensureDataDir();
  const filePath = getGuildFilePath(guildId);
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to save guild data for ${guildId}: ${formatError(err)}`);
    return false;
  }
}

// saves a guild backup synchronously to local json
function saveBackup(
  guildId: string,
  channels: BackupChannelData[],
  roles: BackupRoleData[],
): boolean {
  const existing = loadGuildData(guildId) ?? {};
  const data: GuildStorageFile = {
    ...existing,
    backup: {
      channels,
      roles,
      updated: Date.now(),
    },
  };
  return saveGuildData(guildId, data);
}

// writes a guild backup through to redis (aero:antinuke:backup:{guildId}) and local json
async function saveBackupAsync(
  guildId: string,
  channels: BackupChannelData[],
  roles: BackupRoleData[],
): Promise<boolean> {
  const snapshot: GuildBackupSnapshot = {
    channels,
    roles,
    updated: Date.now(),
  };
  return writeThrough<GuildBackupSnapshot>(
    REDIS_KEYS.antinukeBackup(guildId),
    REDIS_TTL.BACKUP,
    snapshot,
    async (val) => Promise.resolve(saveBackup(guildId, val.channels, val.roles)),
  );
}

// reads a guild backup lazily from redis first, falling back to local json
async function loadBackupAsync(guildId: string): Promise<GuildBackupSnapshot | null> {
  return getOrHydrate<GuildBackupSnapshot>(
    REDIS_KEYS.antinukeBackup(guildId),
    REDIS_TTL.BACKUP,
    async () => Promise.resolve(loadBackup(guildId)),
  );
}

// checks redis backup timestamp without reading local disk, used to skip fresh backups (< 30m)
async function isRedisBackupFresh(guildId: string, maxAgeMs: number): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis.isAvailable()) {
    return false;
  }
  try {
    const raw = await redis.get(REDIS_KEYS.antinukeBackup(guildId));
    if (raw === null) return false;
    const parsed = JSON.parse(raw) as Partial<GuildBackupSnapshot>;
    return typeof parsed.updated === 'number' && Date.now() - parsed.updated < maxAgeMs;
  } catch (err: unknown) {
    logger.warn(
      `[AntiNuke] failed checking redis backup freshness for ${guildId}: ${formatError(err)}`,
    );
    return false;
  }
}

// saves user strip snapshot to local json
function saveUserStrip(
  guildId: string,
  userId: string,
  stripData: AntiNukeStripSnapshot,
): boolean {
  const existing = loadGuildData(guildId) ?? {};
  const userStrips: Record<string, AntiNukeStripSnapshot> = {
    ...(existing.userStrips ?? {}),
    [userId]: {
      ...stripData,
      updated: Date.now(),
    },
  };
  return saveGuildData(guildId, {
    ...existing,
    userStrips,
  });
}

// writes user strip snapshot through to redis (aero:antinuke:strip:{guildId}:{userId}) and local json
async function saveUserStripAsync(
  guildId: string,
  userId: string,
  stripData: AntiNukeStripSnapshot,
): Promise<boolean> {
  const snapshot: AntiNukeStripSnapshot = {
    ...stripData,
    updated: Date.now(),
  };
  return writeThrough<AntiNukeStripSnapshot>(
    REDIS_KEYS.antinukeStrip(guildId, userId),
    REDIS_TTL.STRIP,
    snapshot,
    async (val) => Promise.resolve(saveUserStrip(guildId, userId, val)),
  );
}

function loadUserStrip(guildId: string, userId: string): AntiNukeStripSnapshot | null {
  const data = loadGuildData(guildId);
  return data?.userStrips?.[userId] ?? null;
}

// reads user strip snapshot lazily from redis first, falling back to local json
async function loadUserStripAsync(
  guildId: string,
  userId: string,
): Promise<AntiNukeStripSnapshot | null> {
  return getOrHydrate<AntiNukeStripSnapshot>(
    REDIS_KEYS.antinukeStrip(guildId, userId),
    REDIS_TTL.STRIP,
    async () => Promise.resolve(loadUserStrip(guildId, userId)),
  );
}

function saveButtons(guildId: string, buttons: Record<string, AntiNukeButtonRecord>): boolean {
  const existing = loadGuildData(guildId) ?? {};
  return saveGuildData(guildId, {
    ...existing,
    buttons,
    buttonsUpdated: Date.now(),
  });
}

function loadButtons(guildId: string): Record<string, AntiNukeButtonRecord> {
  const data = loadGuildData(guildId);
  return data?.buttons ?? {};
}

function loadAllButtons(): Map<string, Record<string, AntiNukeButtonRecord>> {
  ensureDataDir();
  const buttonsMap = new Map<string, Record<string, AntiNukeButtonRecord>>();
  try {
    const files = fs.readdirSync(DATA_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const guildId = file.replace('.json', '');
      const data = loadGuildData(guildId);
      if (data?.buttons !== undefined && Object.keys(data.buttons).length > 0) {
        buttonsMap.set(guildId, data.buttons);
      }
    }
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to load button metadata from files: ${formatError(err)}`);
  }
  return buttonsMap;
}

function loadBackup(guildId: string): GuildBackupSnapshot | null {
  const data = loadGuildData(guildId);
  return data?.backup ?? null;
}

function saveConfig(guildId: string, config: Partial<AntiNukeSettings>): boolean {
  const existing = loadGuildData(guildId) ?? {};
  return saveGuildData(guildId, {
    ...existing,
    config,
    configUpdated: Date.now(),
  });
}

function loadConfig(guildId: string): Partial<AntiNukeSettings> | null {
  const data = loadGuildData(guildId);
  return data?.config ?? null;
}

function loadAllConfigs(): Map<string, Partial<AntiNukeSettings>> {
  ensureDataDir();
  const configs = new Map<string, Partial<AntiNukeSettings>>();
  try {
    const files = fs.readdirSync(DATA_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const guildId = file.replace('.json', '');
      const data = loadGuildData(guildId);
      if (data?.config !== undefined) {
        configs.set(guildId, data.config);
      }
    }
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to load configs from files: ${formatError(err)}`);
  }
  return configs;
}

function loadAllBackups(): Map<string, GuildBackupSnapshot> {
  ensureDataDir();
  const backups = new Map<string, GuildBackupSnapshot>();
  try {
    const files = fs.readdirSync(DATA_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const guildId = file.replace('.json', '');
      const data = loadGuildData(guildId);
      if (data?.backup !== undefined) {
        backups.set(guildId, data.backup);
      }
    }
  } catch (err: unknown) {
    logger.error(`[AntiNuke] failed to load backups from files: ${formatError(err)}`);
  }
  return backups;
}

export {
  ensureDataDir,
  loadGuildData,
  saveGuildData,
  saveBackup,
  saveBackupAsync,
  loadBackup,
  loadBackupAsync,
  isRedisBackupFresh,
  saveConfig,
  loadConfig,
  loadAllConfigs,
  loadAllBackups,
  saveUserStrip,
  saveUserStripAsync,
  loadUserStrip,
  loadUserStripAsync,
  saveButtons,
  loadButtons,
  loadAllButtons,
  DATA_DIR,
};

export default {
  ensureDataDir,
  loadGuildData,
  saveGuildData,
  saveBackup,
  saveBackupAsync,
  loadBackup,
  loadBackupAsync,
  isRedisBackupFresh,
  saveConfig,
  loadConfig,
  loadAllConfigs,
  loadAllBackups,
  saveUserStrip,
  saveUserStripAsync,
  loadUserStrip,
  loadUserStripAsync,
  saveButtons,
  loadButtons,
  loadAllButtons,
  DATA_DIR,
};
