import fs from 'fs';
import path from 'path';
import { logger } from '../../utils/logger';
import { getRedisClient } from '../../utils/redisClient';
import { REDIS_KEYS, REDIS_TTL } from '../../cache/redisCache';
import type { ButtonMetadata } from '../../types/client';

// base directory for per-module local json fallback storage of persistent buttons
const BASE_DATA_DIR = path.join(process.cwd(), 'data');

export type StoredButtonRecord = Partial<ButtonMetadata> & {
  type: string;
  guildId?: string;
  customId?: string;
  targetId?: string;
  memberId?: string;
  punishmentType?: string;
  module?: string;
  createdAt?: number;
  expiresAt?: number;
};

interface ModuleGuildButtonFile {
  buttons?: Record<string, StoredButtonRecord>;
  [key: string]: unknown;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ensures data/{moduleName} exists before reading or writing local json fallback files
function ensureModuleDir(moduleName: string): string {
  const dir = path.join(BASE_DATA_DIR, moduleName);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

// resolves the local json file path for a module and guild
function getFilePath(moduleName: string, guildId: string): string {
  const dir = ensureModuleDir(moduleName);
  return path.join(dir, `${guildId}.json`);
}

// loads all persisted buttons for a module across guild json files (fallback helper, avoided during startup)
function loadAllButtons(moduleName: string): Map<string, Record<string, StoredButtonRecord>> {
  const dir = ensureModuleDir(moduleName);
  const result = new Map<string, Record<string, StoredButtonRecord>>();

  try {
    if (!fs.existsSync(dir)) return result;
    const files = fs.readdirSync(dir);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const guildId = file.replace('.json', '');
      try {
        const content = fs.readFileSync(path.join(dir, file), 'utf8');
        const data = JSON.parse(content) as ModuleGuildButtonFile;
        if (data.buttons !== undefined) {
          result.set(guildId, data.buttons);
        }
      } catch (err: unknown) {
        logger.error(`[GlobalStorage] failed to load ${moduleName}/${file}: ${formatError(err)}`);
      }
    }
  } catch (err: unknown) {
    logger.error(`[GlobalStorage] failed to read dir ${moduleName}: ${formatError(err)}`);
  }
  return result;
}

// loads persisted button metadata for a single guild from local json fallback
function loadGuildButtons(
  moduleName: string,
  guildId: string,
): Record<string, StoredButtonRecord> {
  const filePath = getFilePath(moduleName, guildId);
  try {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(content) as ModuleGuildButtonFile;
    return data.buttons ?? {};
  } catch (err: unknown) {
    logger.error(
      `[GlobalStorage] failed to load buttons for ${moduleName}/${guildId}: ${formatError(err)}`,
    );
    return {};
  }
}

// resolves a single button metadata record from redis first, falling back to local json for the guild
async function getButtonMeta(
  moduleName: string,
  guildId: string | null,
  customId: string,
): Promise<StoredButtonRecord | null> {
  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(REDIS_KEYS.button(customId));
      if (raw !== null) {
        const parsed = JSON.parse(raw) as StoredButtonRecord;
        if (typeof parsed.expiresAt === 'number' && parsed.expiresAt < Date.now()) {
          await redis.del(REDIS_KEYS.button(customId));
          return null;
        }
        return parsed;
      }
    } catch (err: unknown) {
      logger.error(
        `[GlobalStorage] failed reading redis button "${customId}": ${formatError(err)}`,
      );
    }
  }

  if (guildId !== null && guildId.length > 0) {
    const guildButtons = loadGuildButtons(moduleName, guildId);
    const localMeta: StoredButtonRecord | undefined = guildButtons[customId];
    if (localMeta !== undefined) {
      if (typeof localMeta.expiresAt === 'number' && localMeta.expiresAt < Date.now()) {
        return null;
      }
      return { ...localMeta, guildId: localMeta.guildId ?? guildId, customId };
    }
  }

  return null;
}

// writes button metadata to redis (aero:btn:{customId}) and local json fallback for restart durability
function saveButtons(
  moduleName: string,
  guildId: string,
  newButtons: Record<string, StoredButtonRecord>,
): boolean {
  const filePath = getFilePath(moduleName, guildId);
  let data: ModuleGuildButtonFile = {};
  try {
    if (fs.existsSync(filePath)) {
      data = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ModuleGuildButtonFile;
    }
  } catch (err: unknown) {
    logger.warn(
      `[GlobalStorage] corrupt json at ${moduleName}/${guildId}, resetting file: ${formatError(err)}`,
    );
    data = {};
  }

  data.buttons = {
    ...(data.buttons ?? {}),
    ...newButtons,
  };

  const now = Date.now();
  const redis = getRedisClient();
  for (const [id, meta] of Object.entries(data.buttons)) {
    if (typeof meta.expiresAt === 'number' && meta.expiresAt < now) {
      Reflect.deleteProperty(data.buttons, id);
    }
  }

  for (const [customId, meta] of Object.entries(newButtons)) {
    const expiresAt = typeof meta.expiresAt === 'number' ? meta.expiresAt : now + REDIS_TTL.BUTTON_MAX * 1000;
    const ttlSeconds = Math.max(
      1,
      Math.min(REDIS_TTL.BUTTON_MAX, Math.ceil((expiresAt - now) / 1000)),
    );
    const payload: StoredButtonRecord = {
      ...meta,
      customId,
      guildId: meta.guildId ?? guildId,
      createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : now,
      expiresAt,
    };
    if (redis.isAvailable()) {
      void redis.set(REDIS_KEYS.button(customId), JSON.stringify(payload), ttlSeconds).catch((err: unknown) => {
        logger.error(
          `[GlobalStorage] redis write failed for button "${customId}": ${formatError(err)}`,
        );
      });
    }
  }

  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (err: unknown) {
    logger.error(`[GlobalStorage] failed to save ${moduleName}/${guildId}: ${formatError(err)}`);
    return false;
  }
}

// returns non-expired buttons across all guilds in local json storage
function getValidButtons(moduleName: string): StoredButtonRecord[] {
  const all = loadAllButtons(moduleName);
  const valid: StoredButtonRecord[] = [];
  const now = Date.now();
  for (const [guildId, buttons] of all.entries()) {
    for (const [customId, meta] of Object.entries(buttons)) {
      if (typeof meta.expiresAt !== 'number' || meta.expiresAt > now) {
        valid.push({
          ...meta,
          guildId,
          customId,
        });
      }
    }
  }
  return valid;
}

export { saveButtons, loadAllButtons, loadGuildButtons, getButtonMeta, getValidButtons };
export default {
  saveButtons,
  loadAllButtons,
  loadGuildButtons,
  getButtonMeta,
  getValidButtons,
};
