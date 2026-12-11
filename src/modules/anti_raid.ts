import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  EmbedBuilder,
  Guild,
  GuildMember,
  MessageActionRowComponentBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import type { AnyBulkWriteOperation, Collection, Document } from 'mongodb';
import { REDIS_KEYS, REDIS_TTL, writeThrough } from '../cache/redisCache';
import { registerButtonPrefix, replySafe } from '../handlers/buttonHandler';
import { AntiRaidModuleInterface } from '../types/antiraid';
import { ExtendedClient } from '../types/client';
import { getCollection } from '../utils/CloudDB';
import { logger } from '../utils/logger';
import { createPlainEmbed } from '../utils/plainEmbed';
import { getRedisClient } from '../utils/redisClient';

import AgeVerify from './ageVerify';
import AMA from './AMA';
import AntiNuke from './AntiNuke';
import AntiSpam from './AntiSpam';
import APA from './APA';
import BotProtection from './bot-protection';
import MassJoin from './massJoin';

export interface GuildSettingsCache {
  antiRaidEnabled: boolean;
  lastUpdated?: Date;
}

export interface AntiRaidDocument extends Document {
  guildId: string;
  antiRaidEnabled: boolean;
  lastUpdated?: Date;
  guildName?: string;
  createdAt?: Date;
}

interface RedisAntiRaidMain {
  guildId: string;
  antiRaidEnabled: boolean;
  lastUpdated: string;
}

export const MODULE_BUTTON_KEYS = [
  { key: 'AntiNuke', slug: 'antinuke', label: 'AntiNuke' },
  { key: 'AntiSpam', slug: 'antispam', label: 'AntiSpam' },
  { key: 'APA', slug: 'apa', label: 'APA' },
  { key: 'AMA', slug: 'ama', label: 'AMA' },
  { key: 'bot-protection', slug: 'bot-protection', label: 'BotProt' },
  { key: 'AgeVerify', slug: 'ageverify', label: 'AgeVerify' },
  { key: 'MassJoin', slug: 'massjoin', label: 'MassJoin' },
] as const;

const MODULE_ALIAS_MAP: Record<string, string> = {
  antinuke: 'AntiNuke',
  'anti-nuke': 'AntiNuke',
  nuke: 'AntiNuke',
  antispam: 'AntiSpam',
  'anti-spam': 'AntiSpam',
  spam: 'AntiSpam',
  apa: 'APA',
  ama: 'AMA',
  'bot-protection': 'bot-protection',
  botprotection: 'bot-protection',
  bot_protection: 'bot-protection',
  bot: 'bot-protection',
  ageverify: 'AgeVerify',
  'age-verify': 'AgeVerify',
  age: 'AgeVerify',
  massjoin: 'MassJoin',
  'mass-join': 'MassJoin',
  join: 'MassJoin',
};

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fmtVal(value: unknown, fallback: string): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return fallback;
}

// coordinates all seven protection modules, master guild switches, redis-first hydration, and panel buttons
class AntiRaidManager {
  public modules = new Map<string, AntiRaidModuleInterface>();
  public guildSettings = new Map<string, GuildSettingsCache>();
  public collection: Collection<AntiRaidDocument> | null = null;
  public client: ExtendedClient | null = null;

  private syncInterval: NodeJS.Timeout | null = null;
  private lastSyncTime: Date = new Date(0);
  private panelRouterRegistered = false;

  constructor() {
    this.registerModules();
    this.registerPanelRouter();

    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.initMongoDB();
      this.syncInterval = setInterval(() => {
        void this.syncMainSettings();
        for (const mod of this.modules.values()) {
          if (typeof mod.syncConfigs === 'function') {
            void Promise.resolve(mod.syncConfigs());
          }
        }
      }, 1_800_000);
      this.syncInterval.unref();
    }
  }

  private registerModules(): void {
    try {
      this.modules.set('AntiSpam', AntiSpam);
      this.modules.set('AntiNuke', AntiNuke);
      this.modules.set('APA', APA);
      this.modules.set('AMA', AMA);
      this.modules.set('bot-protection', BotProtection);
      this.modules.set('AgeVerify', AgeVerify);
      this.modules.set('MassJoin', MassJoin);
    } catch (error: unknown) {
      logger.error(`[AntiRaid] module registration failed: ${formatError(error)}`);
    }
  }

  public registerPanelRouter(): void {
    if (this.panelRouterRegistered) return;
    this.panelRouterRegistered = true;
    registerButtonPrefix('antiraid:', async (interaction) => {
      await this.handlePanelButtonInteraction(interaction);
    });
  }

  public resolveModuleKey(name: string): string | null {
    if (this.modules.has(name)) return name;
    const normalized = name.trim().toLowerCase();
    return MODULE_ALIAS_MAP[normalized] ?? null;
  }

  public async initMongoDB(): Promise<void> {
    try {
      this.collection = await getCollection<AntiRaidDocument>('antiraid_main_settings', 'antiraid');
      logger.info('[AntiRaid] connected to MongoDB (shared pool)');
      await this.syncMainSettings();
    } catch (error: unknown) {
      logger.error(`[AntiRaid] mongodb connection failed: ${formatError(error)}`);
    }
  }

  public async syncMainSettings(): Promise<void> {
    if (this.collection === null) return;
    try {
      const dbSettings = await this.collection
        .find({ lastUpdated: { $gt: this.lastSyncTime } })
        .toArray();

      if (dbSettings.length > 0) {
        this.lastSyncTime = new Date();
      }

      const redis = getRedisClient();
      for (const setting of dbSettings) {
        const guildId = setting.guildId;
        const cachedSetting = this.guildSettings.get(guildId);
        if (cachedSetting?.antiRaidEnabled !== setting.antiRaidEnabled) {
          this.guildSettings.set(guildId, {
            antiRaidEnabled: setting.antiRaidEnabled,
            lastUpdated: setting.lastUpdated,
          });
        }
        if (redis.isAvailable()) {
          const payload: RedisAntiRaidMain = {
            guildId,
            antiRaidEnabled: setting.antiRaidEnabled,
            lastUpdated: (setting.lastUpdated ?? new Date()).toISOString(),
          };
          void redis
            .set(REDIS_KEYS.antiraidMain(guildId), JSON.stringify(payload), REDIS_TTL.GUILD)
            .catch((err: unknown) => {
              logger.warn(
                `[AntiRaid] failed populating redis for ${guildId}: ${formatError(err)}`,
              );
            });
        }
      }
    } catch (error: unknown) {
      logger.error(`[AntiRaid] main settings sync failed: ${formatError(error)}`);
    }
  }

  public isAntiRaidEnabled(guildId: string): boolean {
    const setting = this.guildSettings.get(guildId);
    return setting !== undefined ? setting.antiRaidEnabled : true;
  }

  // resolves master anti-raid enabled flag via l1 -> redis -> mongodb without resetting disabled guilds
  public async isAntiRaidEnabledAsync(guildId: string): Promise<boolean> {
    const l1 = this.guildSettings.get(guildId);
    if (l1 !== undefined) {
      return l1.antiRaidEnabled;
    }

    const redis = getRedisClient();
    if (redis.isAvailable()) {
      try {
        const raw = await redis.get(REDIS_KEYS.antiraidMain(guildId));
        if (raw !== null) {
          const parsed = JSON.parse(raw) as Partial<RedisAntiRaidMain>;
          if (typeof parsed.antiRaidEnabled === 'boolean') {
            this.guildSettings.set(guildId, {
              antiRaidEnabled: parsed.antiRaidEnabled,
              lastUpdated:
                parsed.lastUpdated !== undefined ? new Date(parsed.lastUpdated) : new Date(),
            });
            return parsed.antiRaidEnabled;
          }
        }
      } catch (err: unknown) {
        logger.error(`[AntiRaid] redis read failed for ${guildId}: ${formatError(err)}`);
      }
    }

    if (this.collection !== null) {
      try {
        const doc = await this.collection.findOne({ guildId });
        if (doc !== null) {
          this.guildSettings.set(guildId, {
            antiRaidEnabled: doc.antiRaidEnabled,
            lastUpdated: doc.lastUpdated,
          });
          if (redis.isAvailable()) {
            const payload: RedisAntiRaidMain = {
              guildId,
              antiRaidEnabled: doc.antiRaidEnabled,
              lastUpdated: (doc.lastUpdated ?? new Date()).toISOString(),
            };
            await redis.set(
              REDIS_KEYS.antiraidMain(guildId),
              JSON.stringify(payload),
              REDIS_TTL.GUILD,
            );
          }
          return doc.antiRaidEnabled;
        }
      } catch (err: unknown) {
        logger.error(`[AntiRaid] mongodb read failed for ${guildId}: ${formatError(err)}`);
      }
    }

    return true;
  }

  public async toggleAntiRaid(guildId: string, enabled: boolean): Promise<boolean> {
    const now = new Date();
    this.guildSettings.set(guildId, {
      antiRaidEnabled: enabled,
      lastUpdated: now,
    });

    const payload: RedisAntiRaidMain = {
      guildId,
      antiRaidEnabled: enabled,
      lastUpdated: now.toISOString(),
    };

    return writeThrough<RedisAntiRaidMain>(
      REDIS_KEYS.antiraidMain(guildId),
      REDIS_TTL.GUILD,
      payload,
      async (val) => {
        if (this.collection === null) {
          return true;
        }
        try {
          await this.collection.updateOne(
            { guildId },
            {
              $set: {
                guildId,
                antiRaidEnabled: val.antiRaidEnabled,
                lastUpdated: now,
              },
            },
            { upsert: true },
          );
          return true;
        } catch (error: unknown) {
          logger.error(`[AntiRaid] failed to toggle anti-raid in mongo: ${formatError(error)}`);
          return false;
        }
      },
    );
  }

  public async toggleModule(
    guildId: string,
    moduleNameOrAlias: string,
    enabled: boolean,
  ): Promise<boolean> {
    const resolvedKey = this.resolveModuleKey(moduleNameOrAlias);
    if (resolvedKey === null) return false;
    const mod = this.modules.get(resolvedKey);
    if (mod === undefined) return false;

    if (typeof mod.toggleModule === 'function') {
      const res: unknown = mod.toggleModule(guildId, enabled);
      const awaited: unknown = res instanceof Promise ? await res : res;
      return typeof awaited === 'boolean' ? awaited : true;
    }

    if (typeof mod.updateConfig === 'function') {
      const res: unknown = mod.updateConfig(guildId, { enabled });
      const awaited: unknown = res instanceof Promise ? await res : res;
      return typeof awaited === 'boolean' ? awaited : true;
    }

    return false;
  }

  // initializes a guild using $setOnInsert for antiRaidEnabled so restarts never overwrite disabled guilds
  public async initializeGuild(guildId: string, guildName: string): Promise<void> {
    try {
      const redis = getRedisClient();
      if (redis.isAvailable()) {
        try {
          const cachedRaw = await redis.get(REDIS_KEYS.antiraidMain(guildId));
          if (cachedRaw !== null) {
            const parsed = JSON.parse(cachedRaw) as Partial<RedisAntiRaidMain>;
            if (typeof parsed.antiRaidEnabled === 'boolean') {
              this.guildSettings.set(guildId, {
                antiRaidEnabled: parsed.antiRaidEnabled,
                lastUpdated:
                  parsed.lastUpdated !== undefined ? new Date(parsed.lastUpdated) : new Date(),
              });
              return;
            }
          }
        } catch (redisErr: unknown) {
          logger.warn(
            `[AntiRaid] redis check failed during initializeGuild for ${guildId}: ${formatError(redisErr)}`,
          );
        }
      }

      let enabledState = this.guildSettings.get(guildId)?.antiRaidEnabled ?? true;
      const now = new Date();

      if (this.collection !== null) {
        await this.collection.updateOne(
          { guildId },
          {
            $setOnInsert: {
              antiRaidEnabled: true,
              createdAt: now,
            },
            $set: {
              guildId,
              guildName,
              lastUpdated: now,
            },
          },
          { upsert: true },
        );

        const doc = await this.collection.findOne({ guildId });
        if (doc !== null) {
          enabledState = doc.antiRaidEnabled;
        }
      }

      this.guildSettings.set(guildId, {
        antiRaidEnabled: enabledState,
        lastUpdated: now,
      });

      if (redis.isAvailable()) {
        const payload: RedisAntiRaidMain = {
          guildId,
          antiRaidEnabled: enabledState,
          lastUpdated: now.toISOString(),
        };
        await redis.set(REDIS_KEYS.antiraidMain(guildId), JSON.stringify(payload), REDIS_TTL.GUILD);
      }
    } catch (error: unknown) {
      logger.error(`[AntiRaid] failed to initialize guild ${guildId}: ${formatError(error)}`);
    }
  }

  // hydrates all guilds on ready using single redis mget and bulkWrite only for missing guilds
  public async hydrateGuildsBulk(guilds: { id: string; name: string }[]): Promise<void> {
    if (guilds.length === 0) return;

    const redis = getRedisClient();
    const missingGuilds: { id: string; name: string }[] = [];

    if (redis.isAvailable()) {
      try {
        const keys = guilds.map((g) => REDIS_KEYS.antiraidMain(g.id));
        const values = await redis.mget(keys);
        for (let i = 0; i < guilds.length; i += 1) {
          const guildInfo = guilds[i];
          const raw = values[i];
          if (typeof raw === 'string' && raw.length > 0) {
            try {
              const parsed = JSON.parse(raw) as Partial<RedisAntiRaidMain>;
              if (typeof parsed.antiRaidEnabled === 'boolean') {
                this.guildSettings.set(guildInfo.id, {
                  antiRaidEnabled: parsed.antiRaidEnabled,
                  lastUpdated:
                    parsed.lastUpdated !== undefined ? new Date(parsed.lastUpdated) : new Date(),
                });
                continue;
              }
            } catch (parseErr: unknown) {
              logger.warn(
                `[AntiRaid] corrupt redis payload for ${guildInfo.id}: ${formatError(parseErr)}`,
              );
            }
          }
          missingGuilds.push(guildInfo);
        }
      } catch (err: unknown) {
        logger.error(`[AntiRaid] bulk redis mget failed: ${formatError(err)}`);
        missingGuilds.push(...guilds);
      }
    } else {
      missingGuilds.push(...guilds);
    }

    if (missingGuilds.length === 0) {
      return;
    }

    const now = new Date();
    const resolvedMap = new Map<string, boolean>();

    if (this.collection !== null) {
      try {
        const missingIds = missingGuilds.map((g) => g.id);
        const existingDocs = await this.collection
          .find({ guildId: { $in: missingIds } })
          .toArray();
        for (const doc of existingDocs) {
          resolvedMap.set(doc.guildId, doc.antiRaidEnabled);
        }

        const guildsToInsert = missingGuilds.filter((g) => !resolvedMap.has(g.id));
        if (guildsToInsert.length > 0) {
          const ops: AnyBulkWriteOperation<AntiRaidDocument>[] = guildsToInsert.map((g) => ({
            updateOne: {
              filter: { guildId: g.id },
              update: {
                $setOnInsert: { antiRaidEnabled: true, createdAt: now },
                $set: { guildId: g.id, guildName: g.name, lastUpdated: now },
              },
              upsert: true,
            },
          }));
          await this.collection.bulkWrite(ops, { ordered: false });
          for (const g of guildsToInsert) {
            resolvedMap.set(g.id, true);
          }
        }
      } catch (dbErr: unknown) {
        logger.error(`[AntiRaid] bulk hydration from mongodb failed: ${formatError(dbErr)}`);
      }
    }

    for (const g of missingGuilds) {
      const enabled = resolvedMap.get(g.id) ?? true;
      this.guildSettings.set(g.id, {
        antiRaidEnabled: enabled,
        lastUpdated: now,
      });
      if (redis.isAvailable()) {
        const payload: RedisAntiRaidMain = {
          guildId: g.id,
          antiRaidEnabled: enabled,
          lastUpdated: now.toISOString(),
        };
        void redis
          .set(REDIS_KEYS.antiraidMain(g.id), JSON.stringify(payload), REDIS_TTL.GUILD)
          .catch((setErr: unknown) => {
            logger.warn(
              `[AntiRaid] failed populating redis during bulk hydration for ${g.id}: ${formatError(setErr)}`,
            );
          });
      }
    }
  }

  public getGuildStatus(guildId: string): {
    antiRaidEnabled: boolean;
    moduleCount: number;
    modules: Record<string, { enabled?: unknown; config?: Record<string, unknown>; error?: string }>;
    isConnectedToMongoDB: boolean;
  } {
    const mainEnabled = this.isAntiRaidEnabled(guildId);
    const moduleStatuses: Record<
      string,
      { enabled?: unknown; config?: Record<string, unknown>; error?: string }
    > = {};

    for (const [moduleName, mod] of this.modules) {
      try {
        if (typeof mod.getStatus === 'function') {
          const status = mod.getStatus(guildId);
          if (typeof status === 'object' && status !== null) {
            moduleStatuses[moduleName] = status as {
              enabled?: unknown;
              config?: Record<string, unknown>;
            };
          } else {
            moduleStatuses[moduleName] = { enabled: status };
          }
        } else if (typeof mod.getConfig === 'function') {
          const config = mod.getConfig(guildId);
          moduleStatuses[moduleName] = {
            enabled: config.enabled,
            config,
          };
        } else {
          moduleStatuses[moduleName] = { enabled: 'unknown', error: 'No status method' };
        }
      } catch (error: unknown) {
        moduleStatuses[moduleName] = {
          enabled: 'error',
          error: formatError(error),
        };
      }
    }

    return {
      antiRaidEnabled: mainEnabled,
      moduleCount: this.modules.size,
      modules: moduleStatuses,
      isConnectedToMongoDB: this.collection !== null,
    };
  }

  public getLoadedModules(): string[] {
    return Array.from(this.modules.keys());
  }

  public async handleGuildJoin(guild: Guild): Promise<void> {
    await this.initializeGuild(guild.id, guild.name);
  }

  public async handleGuildLeave(guild: Guild): Promise<void> {
    this.guildSettings.delete(guild.id);
    for (const [moduleName, mod] of this.modules) {
      try {
        if (typeof mod.disable === 'function') {
          const result = mod.disable(guild.id);
          if (result instanceof Promise) {
            await result;
          }
        }
      } catch (error: unknown) {
        logger.error(
          `[AntiRaid] error disabling ${moduleName} for left guild ${guild.id}: ${formatError(error)}`,
        );
      }
    }
  }

  public shouldModuleProcess(guildId: string, moduleName: string): boolean {
    if (!this.isAntiRaidEnabled(guildId)) {
      return false;
    }
    const mod = this.modules.get(moduleName);
    if (mod === undefined) return false;
    try {
      if (typeof mod.getConfig === 'function') {
        const config = mod.getConfig(guildId);
        return config.enabled;
      }
      return true;
    } catch (error: unknown) {
      logger.error(`[AntiRaid] error checking module ${moduleName} status: ${formatError(error)}`);
      return false;
    }
  }

  public getFilteredGuildStatus(guildId: string): Record<string, unknown> {
    const globalEnabled = this.isAntiRaidEnabled(guildId);
    const moduleStatuses: Record<string, unknown> = {};

    for (const [moduleName, mod] of this.modules) {
      const shouldProcess = this.shouldModuleProcess(guildId, moduleName);
      try {
        if (typeof mod.getStatus === 'function') {
          const status = mod.getStatus(guildId);
          moduleStatuses[moduleName] = {
            ...(typeof status === 'object' && status !== null ? status : { status }),
            shouldProcess,
            effectivelyEnabled: shouldProcess,
          };
        } else {
          moduleStatuses[moduleName] = {
            shouldProcess,
            effectivelyEnabled: shouldProcess,
            error: 'No status method',
          };
        }
      } catch (error: unknown) {
        moduleStatuses[moduleName] = {
          shouldProcess: false,
          effectivelyEnabled: false,
          error: formatError(error),
        };
      }
    }

    return {
      antiRaidEnabled: globalEnabled,
      moduleCount: this.modules.size,
      modules: moduleStatuses,
      isConnectedToMongoDB: this.collection !== null,
    };
  }

  public async emergencyDisable(guildId: string): Promise<void> {
    await this.toggleAntiRaid(guildId, false);

    for (const [moduleName, mod] of this.modules) {
      try {
        if (typeof mod.toggleModule === 'function') {
          const result = mod.toggleModule(guildId, false);
          if (result instanceof Promise) {
            await result;
          }
        } else if (typeof mod.disable === 'function') {
          const result = mod.disable(guildId);
          if (result instanceof Promise) {
            await result;
          }
        }
      } catch (error: unknown) {
        logger.error(
          `[AntiRaid] failed to emergency disable ${moduleName} in ${guildId}: ${formatError(error)}`,
        );
      }
    }
  }

  public getSystemStats(): {
    totalModules: number;
    moduleNames: string[];
    totalGuilds: number;
    enabledGuilds: number;
    disabledGuilds: number;
    mongoConnected: boolean;
  } {
    const totalGuilds = this.guildSettings.size;
    const enabledGuilds = Array.from(this.guildSettings.values()).filter(
      (s) => s.antiRaidEnabled,
    ).length;

    return {
      totalModules: this.modules.size,
      moduleNames: this.getLoadedModules(),
      totalGuilds,
      enabledGuilds,
      disabledGuilds: totalGuilds - enabledGuilds,
      mongoConnected: this.collection !== null,
    };
  }

  public setClient(client: ExtendedClient): void {
    this.client = client;
    this.registerPanelRouter();

    for (const [moduleName, mod] of this.modules) {
      try {
        if (typeof mod.setClient === 'function') {
          mod.setClient(client);
        }
      } catch (error: unknown) {
        logger.error(
          `[AntiRaid] failed to set client for ${moduleName}: ${formatError(error)}`,
        );
      }
    }
  }

  // builds monochrome interactive antiraid control panel embed and button rows for discord-only management
  public buildPanelPayload(
    guildId: string,
    ownerUserId: string,
    page = 0,
  ): {
    embeds: EmbedBuilder[];
    components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
  } {
    const status = this.getGuildStatus(guildId);
    const masterEnabled = status.antiRaidEnabled;

    const getModEnabled = (key: string): boolean => {
      const entry = status.modules[key];
      if (entry === undefined) return true;
      if (typeof entry.enabled === 'boolean') return entry.enabled;
      if (typeof entry.config?.enabled === 'boolean') return entry.config.enabled;
      return true;
    };

    const getModConfig = (key: string): Record<string, unknown> => {
      const entry = status.modules[key];
      return entry?.config ?? {};
    };

    const makeId = (action: string, target: string): string =>
      `antiraid:${guildId}:${ownerUserId}:${action}:${target}`;

    if (page === 1) {
      const antiNukeCfg = getModConfig('AntiNuke');
      const antiSpamCfg = getModConfig('AntiSpam');
      const apaCfg = getModConfig('APA');
      const amaCfg = getModConfig('AMA');
      const botCfg = getModConfig('bot-protection');
      const ageCfg = getModConfig('AgeVerify');
      const massCfg = getModConfig('MassJoin');

      const embed = createPlainEmbed({
        title: 'Anti-Raid Control Panel (Page 2 / Details)',
        description: [
          `**Master Protection:** ${masterEnabled ? 'Enabled' : 'Disabled'}`,
          'All settings are managed directly in Discord (no separate bot website for now; visit https://colorwall.xyz for product info).',
        ].join('\n'),
        fields: [
          {
            name: 'AntiNuke & APA',
            value: [
              `AntiNuke: ${getModEnabled('AntiNuke') ? 'ON' : 'OFF'} | User Action: ${fmtVal(antiNukeCfg.userAction, 'timeout')} | Restore: ${antiNukeCfg.tryRestore !== false ? 'Yes' : 'No'}`,
              `APA: ${getModEnabled('APA') ? 'ON' : 'OFF'} | Action: ${fmtVal(apaCfg.punishment, 'timeout')} | Strip: ${apaCfg.stripExecutorRoles !== false ? 'Yes' : 'No'}`,
            ].join('\n'),
            inline: false,
          },
          {
            name: 'AMA & AntiSpam',
            value: [
              `AMA: ${getModEnabled('AMA') ? 'ON' : 'OFF'} | Kick Limit: ${fmtVal(amaCfg.kickThreshold, '3')} | Ban Limit: ${fmtVal(amaCfg.banThreshold, '3')}`,
              `AntiSpam: ${getModEnabled('AntiSpam') ? 'ON' : 'OFF'} | Action: ${fmtVal(antiSpamCfg.punishmentType, 'timeout')} | Link Mode: ${fmtVal(antiSpamCfg.linkAction, 'warn')}`,
            ].join('\n'),
            inline: false,
          },
          {
            name: 'Join & Bot Protections',
            value: [
              `BotProtection: ${getModEnabled('bot-protection') ? 'ON' : 'OFF'} | Min Age: ${fmtVal(botCfg.minAccountAge, '168')}h`,
              `AgeVerify: ${getModEnabled('AgeVerify') ? 'ON' : 'OFF'} | Min Age: ${fmtVal(ageCfg.minAccountAge, '7')}d | Action: ${fmtVal(ageCfg.action, 'none')}`,
              `MassJoin: ${getModEnabled('MassJoin') ? 'ON' : 'OFF'} | Limit: ${fmtVal(massCfg.joinsLimit, '10')} / ${fmtVal(massCfg.timeWindow, '10')}s | Action: ${fmtVal(massCfg.action, 'kick')}`,
            ].join('\n'),
            inline: false,
          },
          {
            name: 'Configuration Commands',
            value: [
              '`/antiraid config <module> <setting> <value>` - Tune thresholds & punishments',
              '`/antiraid whitelist <add|remove|list> <module> [user]` - Manage trusted bypasses',
              '`!antiraid module <name> <on|off>` - Quick prefix toggle',
            ].join('\n'),
            inline: false,
          },
        ],
        footer: 'Anti-Raid Panel | Page 2 of 2 | Controls inside Discord only',
        timestamp: true,
      });

      const row = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(makeId('page', '0'))
          .setLabel('Back to Modules')
          .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(makeId('toggle', 'master'))
          .setLabel(masterEnabled ? 'Master: ON' : 'Master: OFF')
          .setStyle(masterEnabled ? ButtonStyle.Success : ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(makeId('emergency', 'disable'))
          .setLabel('Emergency Disable All')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(makeId('refresh', 'panel'))
          .setLabel('Refresh')
          .setStyle(ButtonStyle.Primary),
      );

      return { embeds: [embed], components: [row] };
    }

    const moduleLines = MODULE_BUTTON_KEYS.map((item) => {
      const enabled = getModEnabled(item.key);
      return `${item.label}: **${enabled ? 'Enabled' : 'Disabled'}**`;
    }).join('\n');

    const embed = createPlainEmbed({
      title: 'Anti-Raid Control Panel',
      description: [
        `**Master System:** ${masterEnabled ? 'Enabled' : 'Disabled'}`,
        'Use the buttons below to toggle protection modules or open detailed controls.',
      ].join('\n'),
      fields: [
        {
          name: 'Protection Modules',
          value: moduleLines,
          inline: false,
        },
        {
          name: 'Controls',
          value:
            'Click a module button to toggle it on/off, or switch to Page 2 for thresholds, emergency stop, and command tips. Product info: https://colorwall.xyz',
          inline: false,
        },
      ],
      footer: 'Anti-Raid Panel | Page 1 of 2 | Discord-only controls',
      timestamp: true,
    });

    const row1 = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'master'))
        .setLabel(`Master: ${masterEnabled ? 'ON' : 'OFF'}`)
        .setStyle(masterEnabled ? ButtonStyle.Success : ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'antinuke'))
        .setLabel(`AntiNuke: ${getModEnabled('AntiNuke') ? 'ON' : 'OFF'}`)
        .setStyle(getModEnabled('AntiNuke') ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'antispam'))
        .setLabel(`AntiSpam: ${getModEnabled('AntiSpam') ? 'ON' : 'OFF'}`)
        .setStyle(getModEnabled('AntiSpam') ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'apa'))
        .setLabel(`APA: ${getModEnabled('APA') ? 'ON' : 'OFF'}`)
        .setStyle(getModEnabled('APA') ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'ama'))
        .setLabel(`AMA: ${getModEnabled('AMA') ? 'ON' : 'OFF'}`)
        .setStyle(getModEnabled('AMA') ? ButtonStyle.Success : ButtonStyle.Secondary),
    );

    const row2 = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'bot-protection'))
        .setLabel(`BotProt: ${getModEnabled('bot-protection') ? 'ON' : 'OFF'}`)
        .setStyle(getModEnabled('bot-protection') ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'ageverify'))
        .setLabel(`AgeVerify: ${getModEnabled('AgeVerify') ? 'ON' : 'OFF'}`)
        .setStyle(getModEnabled('AgeVerify') ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(makeId('toggle', 'massjoin'))
        .setLabel(`MassJoin: ${getModEnabled('MassJoin') ? 'ON' : 'OFF'}`)
        .setStyle(getModEnabled('MassJoin') ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(makeId('page', '1'))
        .setLabel('Page 2')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(makeId('refresh', 'panel'))
        .setLabel('Refresh')
        .setStyle(ButtonStyle.Secondary),
    );

    return { embeds: [embed], components: [row1, row2] };
  }

  // handles stateless antiraid:{guildId}:{ownerUserId}:{action}:{target} button interactions
  public async handlePanelButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    if (interaction.guild === null) {
      await replySafe(interaction, 'Anti-Raid panel controls can only be used inside a server.');
      return;
    }

    const parts = interaction.customId.split(':');
    if (parts.length < 5 || parts[0] !== 'antiraid') {
      await replySafe(interaction, 'Invalid Anti-Raid panel button.');
      return;
    }

    const guildId = parts[1] ?? interaction.guild.id;
    const ownerUserId = parts[2] ?? interaction.user.id;
    const action = parts[3] ?? '';
    const target = parts[4] ?? '';

    if (guildId !== interaction.guild.id) {
      await replySafe(interaction, 'This panel belongs to a different server.');
      return;
    }

    const member: GuildMember | null =
      interaction.guild.members.cache.get(interaction.user.id) ??
      (await interaction.guild.members.fetch(interaction.user.id).catch(() => null));

    const hasPerm =
      member !== null &&
      (member.permissions.has(PermissionFlagsBits.Administrator) ||
        member.permissions.has(PermissionFlagsBits.ManageGuild));
    if (!hasPerm) {
      await replySafe(
        interaction,
        'You need Administrator or Manage Server permission to use Anti-Raid panel controls.',
      );
      return;
    }

    let nextPage = 0;

    if (action === 'toggle') {
      if (target === 'master') {
        const current = await this.isAntiRaidEnabledAsync(guildId);
        await this.toggleAntiRaid(guildId, !current);
      } else {
        const modKey = this.resolveModuleKey(target);
        if (modKey === null) {
          await replySafe(interaction, `Unknown protection module "${target}".`);
          return;
        }
        const mod = this.modules.get(modKey);
        const currentCfg = mod?.getConfig?.(guildId);
        const currentEnabled = currentCfg?.enabled ?? true;
        await this.toggleModule(guildId, modKey, !currentEnabled);
      }
    } else if (action === 'page') {
      nextPage = target === '1' ? 1 : 0;
    } else if (action === 'emergency' && target === 'disable') {
      await this.emergencyDisable(guildId);
      nextPage = 1;
    } else if (action === 'refresh') {
      const footerText = interaction.message.embeds[0]?.footer?.text ?? '';
      nextPage = footerText.includes('Page 2') ? 1 : 0;
    } else {
      await replySafe(interaction, 'Unknown Anti-Raid panel action.');
      return;
    }

    const updatedPayload = this.buildPanelPayload(guildId, ownerUserId, nextPage);
    try {
      await interaction.update(updatedPayload);
    } catch (err: unknown) {
      logger.warn(`[AntiRaid] panel update failed, replying safely: ${formatError(err)}`);
      await replySafe(interaction, 'Panel updated, but the original message could not be edited.');
    }
  }

  public async shutdown(): Promise<void> {
    if (this.syncInterval !== null) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }

    for (const [moduleName, mod] of this.modules) {
      try {
        if (typeof mod.shutdown === 'function') {
          const result = mod.shutdown();
          if (result instanceof Promise) {
            await result;
          }
        }
      } catch (error: unknown) {
        logger.error(`[AntiRaid] error shutting down ${moduleName}: ${formatError(error)}`);
      }
    }
  }
}

export default new AntiRaidManager();
export { AntiRaidManager };
