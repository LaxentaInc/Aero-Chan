import fs from 'fs';
import path from 'path';
import {
  getOrHydrate,
  invalidate,
  REDIS_KEYS,
  REDIS_TTL,
  writeThrough,
} from '../../../cache/redisCache';
import { savePersistentButton } from '../../../handlers/buttonHandler';
import type { ButtonMetadata } from '../../../types/client';
import { logger } from '../../../utils/logger';

const DATA_DIR = path.join(process.cwd(), 'data', 'apa');
const BUTTON_EXPIRY_MS = 24 * 60 * 60 * 1000;

export interface APAStrippedRole {
  id: string;
  name: string;
  permissions: string;
}

export interface APAUserStripSnapshot {
  strippedRoles: APAStrippedRole[];
  strippedCount: number;
  timestamp?: number;
}

export interface APARoleNeutralizationSnapshot {
  originalPerms: string;
  removedPerms: string[];
  roleName: string;
  timestamp?: number;
}

export interface APAButtonRecord {
  customId?: string;
  type: string;
  userId?: string | null;
  roleId?: string | null;
  guildId: string;
  ownerId?: string | null;
  relatedMessages?: { channelId: string; messageId: string }[];
  createdAt?: number;
  expiresAt?: number;
}

interface APAGuildStorageFile {
  userStrips?: Record<string, APAUserStripSnapshot>;
  roleNeutralizations?: Record<string, APARoleNeutralizationSnapshot>;
  buttons?: Record<string, APAButtonRecord>;
  buttonsUpdated?: number;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function getGuildFilePath(guildId: string): string {
  return path.join(DATA_DIR, `${guildId}.json`);
}

function loadGuildData(guildId: string): APAGuildStorageFile | null {
  ensureDataDir();
  const filePath = getGuildFilePath(guildId);
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(data) as APAGuildStorageFile;
    }
  } catch (err: unknown) {
    logger.error(`[APA] failed to load guild data for ${guildId}: ${formatError(err)}`);
  }
  return null;
}

function saveGuildData(guildId: string, data: APAGuildStorageFile): boolean {
  ensureDataDir();
  const filePath = getGuildFilePath(guildId);
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err: unknown) {
    logger.error(`[APA] failed to save guild data for ${guildId}: ${formatError(err)}`);
    return false;
  }
}

function saveUserStrip(
  guildId: string,
  userId: string,
  stripData: APAUserStripSnapshot,
): boolean {
  const existing = loadGuildData(guildId) ?? {};
  const userStrips: Record<string, APAUserStripSnapshot> = {
    ...(existing.userStrips ?? {}),
    [userId]: {
      ...stripData,
      timestamp: Date.now(),
    },
  };
  return saveGuildData(guildId, {
    ...existing,
    userStrips,
  });
}

// writes user strip snapshot through to redis (aero:apa:strip:{guildId}:{userId}) and local json
async function saveUserStripAsync(
  guildId: string,
  userId: string,
  stripData: APAUserStripSnapshot,
): Promise<boolean> {
  const payload: APAUserStripSnapshot = {
    ...stripData,
    timestamp: Date.now(),
  };
  return writeThrough<APAUserStripSnapshot>(
    REDIS_KEYS.apaStrip(guildId, userId),
    REDIS_TTL.STRIP,
    payload,
    async (val) => Promise.resolve(saveUserStrip(guildId, userId, val)),
  );
}

function loadUserStrip(guildId: string, userId: string): APAUserStripSnapshot | null {
  const data = loadGuildData(guildId);
  return data?.userStrips?.[userId] ?? null;
}

// reads user strip snapshot from redis first, falling back to local json
async function loadUserStripAsync(
  guildId: string,
  userId: string,
): Promise<APAUserStripSnapshot | null> {
  return getOrHydrate<APAUserStripSnapshot>(
    REDIS_KEYS.apaStrip(guildId, userId),
    REDIS_TTL.STRIP,
    async () => Promise.resolve(loadUserStrip(guildId, userId)),
  );
}

function clearUserStrip(guildId: string, userId: string): boolean {
  const existing = loadGuildData(guildId);
  if (existing?.userStrips?.[userId] === undefined) return false;
  Reflect.deleteProperty(existing.userStrips, userId);
  return saveGuildData(guildId, existing);
}

async function clearUserStripAsync(guildId: string, userId: string): Promise<boolean> {
  await invalidate(REDIS_KEYS.apaStrip(guildId, userId));
  return clearUserStrip(guildId, userId);
}

function saveRoleNeutralization(
  guildId: string,
  roleId: string,
  neutralizationData: APARoleNeutralizationSnapshot,
): boolean {
  const existing = loadGuildData(guildId) ?? {};
  const roleNeutralizations: Record<string, APARoleNeutralizationSnapshot> = {
    ...(existing.roleNeutralizations ?? {}),
    [roleId]: {
      ...neutralizationData,
      timestamp: Date.now(),
    },
  };
  return saveGuildData(guildId, {
    ...existing,
    roleNeutralizations,
  });
}

// writes role neutralization snapshot through to redis (aero:apa:role_neut:{guildId}:{roleId}) and local json
async function saveRoleNeutralizationAsync(
  guildId: string,
  roleId: string,
  neutralizationData: APARoleNeutralizationSnapshot,
): Promise<boolean> {
  const payload: APARoleNeutralizationSnapshot = {
    ...neutralizationData,
    timestamp: Date.now(),
  };
  return writeThrough<APARoleNeutralizationSnapshot>(
    REDIS_KEYS.apaRoleNeut(guildId, roleId),
    REDIS_TTL.STRIP,
    payload,
    async (val) => Promise.resolve(saveRoleNeutralization(guildId, roleId, val)),
  );
}

function loadRoleNeutralization(
  guildId: string,
  roleId: string,
): APARoleNeutralizationSnapshot | null {
  const data = loadGuildData(guildId);
  return data?.roleNeutralizations?.[roleId] ?? null;
}

// reads role neutralization snapshot from redis first, falling back to local json
async function loadRoleNeutralizationAsync(
  guildId: string,
  roleId: string,
): Promise<APARoleNeutralizationSnapshot | null> {
  return getOrHydrate<APARoleNeutralizationSnapshot>(
    REDIS_KEYS.apaRoleNeut(guildId, roleId),
    REDIS_TTL.STRIP,
    async () => Promise.resolve(loadRoleNeutralization(guildId, roleId)),
  );
}

function clearRoleNeutralization(guildId: string, roleId: string): boolean {
  const existing = loadGuildData(guildId);
  if (existing?.roleNeutralizations?.[roleId] === undefined) return false;
  Reflect.deleteProperty(existing.roleNeutralizations, roleId);
  return saveGuildData(guildId, existing);
}

async function clearRoleNeutralizationAsync(guildId: string, roleId: string): Promise<boolean> {
  await invalidate(REDIS_KEYS.apaRoleNeut(guildId, roleId));
  return clearRoleNeutralization(guildId, roleId);
}

function saveButtons(guildId: string, buttons: Record<string, APAButtonRecord>): boolean {
  const existing = loadGuildData(guildId) ?? {};
  return saveGuildData(guildId, {
    ...existing,
    buttons,
    buttonsUpdated: Date.now(),
  });
}

function loadButtons(guildId: string): Record<string, APAButtonRecord> {
  const data = loadGuildData(guildId);
  return data?.buttons ?? {};
}

function loadAllButtons(): Map<string, Record<string, APAButtonRecord>> {
  ensureDataDir();
  const buttonsMap = new Map<string, Record<string, APAButtonRecord>>();
  try {
    const files = fs.readdirSync(DATA_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const guildId = file.replace('.json', '');
      const data = loadGuildData(guildId);
      if (data?.buttons !== undefined && Object.keys(data.buttons).length > 0) {
        const now = Date.now();
        const validButtons: Record<string, APAButtonRecord> = {};
        for (const [customId, meta] of Object.entries(data.buttons)) {
          if (meta.expiresAt === undefined || meta.expiresAt > now) {
            validButtons[customId] = meta;
          }
        }
        if (Object.keys(validButtons).length > 0) {
          buttonsMap.set(guildId, validButtons);
        }
      }
    }
  } catch (err: unknown) {
    logger.error(`[APA] failed to load button metadata from files: ${formatError(err)}`);
  }
  return buttonsMap;
}

// merges new button metadata into local json and redis while preserving relatedMessages for cross-message edits
function persistButtons(guildId: string, buttonMetas: APAButtonRecord[]): void {
  const existing = loadButtons(guildId);
  const now = Date.now();
  const merged: Record<string, APAButtonRecord> = { ...existing };

  for (const item of buttonMetas) {
    const customId = item.customId;
    if (customId === undefined || customId.length === 0) continue;

    const existingMeta = merged[customId];
    const resolvedRelated =
      Array.isArray(item.relatedMessages) && item.relatedMessages.length > 0
        ? item.relatedMessages
        : existingMeta?.relatedMessages;

    const record: APAButtonRecord = {
      customId,
      type: item.type,
      userId: item.userId ?? null,
      roleId: item.roleId ?? null,
      guildId: item.guildId.length > 0 ? item.guildId : guildId,
      ownerId: item.ownerId ?? null,
      relatedMessages: resolvedRelated,
      createdAt: item.createdAt ?? now,
      expiresAt: item.expiresAt ?? now + BUTTON_EXPIRY_MS,
    };

    merged[customId] = record;

    const redisPayload: ButtonMetadata = {
      customId,
      type: record.type,
      guildId: record.guildId,
      userId: record.userId ?? undefined,
      roleId: record.roleId ?? undefined,
      ownerId: record.ownerId ?? null,
      relatedMessages: record.relatedMessages,
      createdAt: record.createdAt ?? now,
      expiresAt: record.expiresAt ?? now + BUTTON_EXPIRY_MS,
    };
    void savePersistentButton(redisPayload).catch((err: unknown) => {
      logger.error(`[APA] failed persisting button "${customId}" to redis: ${formatError(err)}`);
    });
  }

  saveButtons(guildId, merged);
}

export {
  ensureDataDir,
  loadGuildData,
  saveGuildData,
  saveUserStrip,
  saveUserStripAsync,
  loadUserStrip,
  loadUserStripAsync,
  clearUserStrip,
  clearUserStripAsync,
  saveRoleNeutralization,
  saveRoleNeutralizationAsync,
  loadRoleNeutralization,
  loadRoleNeutralizationAsync,
  clearRoleNeutralization,
  clearRoleNeutralizationAsync,
  saveButtons,
  loadButtons,
  loadAllButtons,
  persistButtons,
  DATA_DIR,
  BUTTON_EXPIRY_MS,
};

export default {
  ensureDataDir,
  loadGuildData,
  saveGuildData,
  saveUserStrip,
  saveUserStripAsync,
  loadUserStrip,
  loadUserStripAsync,
  clearUserStrip,
  clearUserStripAsync,
  saveRoleNeutralization,
  saveRoleNeutralizationAsync,
  loadRoleNeutralization,
  loadRoleNeutralizationAsync,
  clearRoleNeutralization,
  clearRoleNeutralizationAsync,
  saveButtons,
  loadButtons,
  loadAllButtons,
  persistButtons,
  DATA_DIR,
  BUTTON_EXPIRY_MS,
};
