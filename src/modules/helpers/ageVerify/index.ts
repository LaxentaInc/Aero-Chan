import {
  EmbedBuilder,
  Guild,
  GuildMember,
  PermissionFlagsBits,
  User,
} from 'discord.js';
import type { Collection, Document } from 'mongodb';
import { getOrHydrate, REDIS_KEYS, REDIS_TTL, writeThrough } from '../../../cache/redisCache';
import { getCollection } from '../../../utils/CloudDB';
import { logger } from '../../../utils/logger';
import { createPlainEmbed } from '../../../utils/plainEmbed';
import { BaseModule, ModuleConfig } from '../BaseModule';
import logManager from '../logManager';

export interface AgeVerifyConfig extends ModuleConfig {
  minAccountAge: number;
  action: 'kick' | 'ban' | 'timeout' | 'none';
  timeoutDuration: number;
  logChannelId: string | null;
  trustedUsers: string[];
  trustedRoles: string[];
  bypassTrusted: boolean;
  logActions: boolean;
  debug: boolean;
}

interface AgeVerifyDoc extends Document {
  guildId: string;
  config: Partial<AgeVerifyConfig>;
  lastUpdated?: Date;
}

interface YoungAccountActionData {
  takeAction: boolean;
  reason?: string;
  reasons?: string[];
  accountAgeDays: number;
  action?: string;
  analysis?: {
    accountAgeDays: number;
    minRequired: number;
    hasAvatar: boolean;
    isTrusted: boolean;
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// account age verification module: flags or moderates newly created accounts on guild join
class AgeVerifyModule extends BaseModule<AgeVerifyConfig> {
  public collection: Collection<AgeVerifyDoc> | null = null;

  constructor() {
    super('account-age-protection');
    if (process.env.AERO_SKIP_AUTOINIT !== '1') {
      void this.initMongoDB();
    }
  }

  public async initMongoDB(): Promise<void> {
    try {
      this.collection = await getCollection<AgeVerifyDoc>('account_age_configs', 'antiraid');
      logger.info(`[${this.moduleName}] connected to MongoDB (shared pool)`);
      await this.syncConfigs();
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] mongodb connection failed: ${formatError(error)}`);
    }
  }

  public async syncConfigs(): Promise<void> {
    if (this.collection === null) return;
    try {
      const defaults = this.getDefaultConfig();
      const dbConfigs = await this.collection.find({}).toArray();
      for (const dbConfig of dbConfigs) {
        const guildId = dbConfig.guildId;
        const merged = this.validateConfig({ ...defaults, ...dbConfig.config });
        const cachedConfig = this.configs.get(guildId);
        if (cachedConfig === undefined || JSON.stringify(cachedConfig) !== JSON.stringify(merged)) {
          this.setCache(guildId, merged);
        }
      }
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] config sync failed: ${formatError(error)}`);
    }
  }

  private getDefaultConfig(): AgeVerifyConfig {
    return {
      enabled: true,
      minAccountAge: 7,
      action: 'none',
      timeoutDuration: 600,
      logChannelId: null,
      trustedUsers: [],
      trustedRoles: [],
      bypassTrusted: true,
      logActions: true,
      debug: false,
    };
  }

  public getConfig(guildId: string): AgeVerifyConfig {
    const cached = this.configs.get(guildId);
    const defaults = this.getDefaultConfig();
    if (cached === undefined) {
      this.setCache(guildId, defaults);
      void this.getConfigAsync(guildId).catch((err: unknown) => {
        logger.warn(
          `[${this.moduleName}] background config hydration failed for ${guildId}: ${formatError(err)}`,
        );
      });
      return defaults;
    }
    return { ...defaults, ...cached };
  }

  public override async getConfigAsync(guildId: string): Promise<AgeVerifyConfig> {
    const defaults = this.getDefaultConfig();
    const key = REDIS_KEYS.cfg('ageverify', guildId);

    const resolved = await getOrHydrate<AgeVerifyConfig>(
      key,
      REDIS_TTL.CONFIG,
      async () => {
        if (this.collection !== null) {
          try {
            const doc = await this.collection.findOne({ guildId });
            if (doc !== null) {
              return this.validateConfig({ ...defaults, ...doc.config });
            }
          } catch (error: unknown) {
            logger.error(
              `[${this.moduleName}] mongodb findOne failed for ${guildId}: ${formatError(error)}`,
            );
          }
        }
        return defaults;
      },
      {
        get: () => this.configs.get(guildId),
        set: (_k: string, val: AgeVerifyConfig) => {
          this.setCache(guildId, val);
        },
      },
    );

    const validated = this.validateConfig({ ...defaults, ...(resolved ?? {}) });
    this.setCache(guildId, validated);
    return validated;
  }

  // merges and persists config to l1, redis (aero:cfg:ageverify:{guildId}), and mongodb (account_age_configs)
  public async updateConfig(
    guildId: string,
    newConfig: Partial<AgeVerifyConfig>,
  ): Promise<boolean> {
    const current = this.getConfig(guildId);
    const validated = this.validateConfig({ ...current, ...newConfig });
    this.setCache(guildId, validated);

    const key = REDIS_KEYS.cfg('ageverify', guildId);
    return writeThrough<AgeVerifyConfig>(
      key,
      REDIS_TTL.CONFIG,
      validated,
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
                config: val,
                lastUpdated: new Date(),
              },
            },
            { upsert: true },
          );
          return true;
        } catch (error: unknown) {
          logger.error(
            `[${this.moduleName}] failed updating config in mongodb for ${guildId}: ${formatError(error)}`,
          );
          return false;
        }
      },
    );
  }

  private validateConfig(config: Partial<AgeVerifyConfig>): AgeVerifyConfig {
    const defaults = this.getDefaultConfig();
    const validated: AgeVerifyConfig = {
      ...defaults,
      ...config,
    };

    if (validated.minAccountAge < 1) validated.minAccountAge = 1;
    if (validated.minAccountAge > 365) validated.minAccountAge = 365;

    const validActions: AgeVerifyConfig['action'][] = ['none', 'kick', 'ban', 'timeout'];
    if (!validActions.includes(validated.action)) {
      validated.action = 'none';
    }

    if (validated.timeoutDuration < 60) validated.timeoutDuration = 60;
    if (validated.timeoutDuration > 2_419_200) validated.timeoutDuration = 2_419_200;

    if (!Array.isArray(validated.trustedUsers)) validated.trustedUsers = [];
    if (!Array.isArray(validated.trustedRoles)) validated.trustedRoles = [];

    return validated;
  }

  public async handleMemberJoin(member: GuildMember): Promise<void> {
    if (member.user.bot) return;
    const guildId = member.guild.id;
    const config = this.getConfig(guildId);

    if (!config.enabled) return;

    const accountAgeMs = Date.now() - member.user.createdTimestamp;
    const shouldTakeAction = this.shouldTakeAction(member, accountAgeMs, config);

    if (shouldTakeAction.takeAction) {
      await this.handleYoungAccount(member, shouldTakeAction, config);
    }
  }

  private shouldTakeAction(
    member: GuildMember,
    accountAgeMs: number,
    config: AgeVerifyConfig,
  ): YoungAccountActionData {
    const accountAgeDays = accountAgeMs / (1000 * 60 * 60 * 24);
    const trusted = this.isTrustedUser(member, member.guild, config);

    if (config.bypassTrusted && trusted) {
      return {
        takeAction: false,
        reason: 'Trusted user bypass',
        accountAgeDays: Math.round(accountAgeDays),
      };
    }

    if (accountAgeDays < config.minAccountAge) {
      return {
        takeAction: true,
        reasons: [
          `Account too young (${String(Math.round(accountAgeDays))}d < ${String(config.minAccountAge)}d)`,
        ],
        accountAgeDays: Math.round(accountAgeDays),
        action: config.action,
        analysis: {
          accountAgeDays: Math.round(accountAgeDays),
          minRequired: config.minAccountAge,
          hasAvatar: member.user.avatar !== null,
          isTrusted: trusted,
        },
      };
    }

    return {
      takeAction: false,
      reason: 'Account age acceptable',
      accountAgeDays: Math.round(accountAgeDays),
    };
  }

  private async handleYoungAccount(
    member: GuildMember,
    actionData: YoungAccountActionData,
    config: AgeVerifyConfig,
  ): Promise<void> {
    const guild = member.guild;
    const user = member.user;

    try {
      let actionTaken = false;
      let actionResult = 'No action taken';

      if (config.action !== 'none') {
        switch (config.action) {
          case 'kick':
            await member.kick(
              `Account too young (${String(actionData.accountAgeDays)}d < ${String(config.minAccountAge)}d)`,
            );
            actionTaken = true;
            actionResult = 'User kicked';
            break;
          case 'ban':
            await member.ban({
              reason: `Account too young (${String(actionData.accountAgeDays)}d < ${String(config.minAccountAge)}d)`,
              deleteMessageSeconds: 0,
            });
            actionTaken = true;
            actionResult = 'User banned';
            break;
          case 'timeout':
            await member.timeout(
              config.timeoutDuration * 1000,
              `Account too young (${String(actionData.accountAgeDays)}d < ${String(config.minAccountAge)}d)`,
            );
            actionTaken = true;
            actionResult = `User timed out for ${String(config.timeoutDuration)}s`;
            break;
        }
      }

      const fields = [
        { name: 'User', value: `${user.username} (\`${user.id}\`)`, inline: true },
        {
          name: 'Account Age',
          value: `**${String(actionData.accountAgeDays)}** days (min: ${String(config.minAccountAge)})`,
          inline: true,
        },
        {
          name: 'Created',
          value: `<t:${String(Math.floor(user.createdTimestamp / 1000))}:R>`,
          inline: true,
        },
        { name: 'Action Taken', value: actionResult, inline: true },
        { name: 'Avatar', value: actionData.analysis?.hasAvatar === true ? 'Yes' : 'No', inline: true },
      ];

      if (config.action === 'timeout') {
        fields.push({
          name: 'Timeout Duration',
          value: `${String(config.timeoutDuration)}s`,
          inline: true,
        });
      }

      if (actionData.reasons !== undefined && actionData.reasons.length > 0) {
        fields.push({
          name: 'Reason',
          value: actionData.reasons.join('\n'),
          inline: false,
        });
      }

      const alertEmbed = createPlainEmbed({
        title: 'Young Account Detected',
        description: `**${user.username}** joined with a newly created account. Configure via \`/antiraid panel\` (info: https://colorwall.xyz).`,
        fields,
        footer: 'Account Age Verification | Use /antiraid panel',
        timestamp: true,
      }).setThumbnail(user.displayAvatarURL({ forceStatic: false, size: 256 }));

      await logManager.log(guild, actionTaken ? 'ACCOUNT_ACTION' : 'YOUNG_ACCOUNT', {
        target: user,
        description: `Young account detected: **${user.username}** (${String(actionData.accountAgeDays)}d old)`,
        fields: [
          {
            name: 'Account Age',
            value: `${String(actionData.accountAgeDays)} days (min: ${String(config.minAccountAge)})`,
            inline: true,
          },
          {
            name: 'Created',
            value: `<t:${String(Math.floor(user.createdTimestamp / 1000))}:R>`,
            inline: true,
          },
          { name: 'Action', value: actionResult, inline: false },
        ],
      });

      await this.notifyAdmins(guild, alertEmbed);
      await this.notifyOwner(guild, alertEmbed);
    } catch (error: unknown) {
      logger.error(
        `[${this.moduleName}] error handling young account in ${guild.id}: ${formatError(error)}`,
      );
    }
  }

  // checks passed member's roles.cache directly so uncached guild.members.cache entries never bypass trusted roles
  public isTrustedUser(
    memberOrUser: GuildMember | User,
    guild: Guild,
    config: AgeVerifyConfig,
  ): boolean {
    const userId = memberOrUser.id;
    if (userId === guild.ownerId) return true;
    if (config.trustedUsers.includes(userId)) return true;

    const member =
      'roles' in memberOrUser ? memberOrUser : guild.members.cache.get(userId);
    if (
      member !== undefined &&
      config.trustedRoles.some((roleId) => member.roles.cache.has(roleId))
    ) {
      return true;
    }
    return false;
  }

  private async notifyAdmins(guild: Guild, alertEmbed: EmbedBuilder): Promise<void> {
    try {
      const alertChannel = await logManager.getAlertChannel(guild);
      if (alertChannel === null) return;

      const adminMentions: string[] = [];
      try {
        const members = guild.members.cache.filter(
          (m) =>
            !m.user.bot &&
            m.permissions.has(PermissionFlagsBits.Administrator) &&
            m.id !== guild.ownerId,
        );
        members.forEach((m) => adminMentions.push(`<@${m.id}>`));
      } catch (err: unknown) {
        logger.warn(`[${this.moduleName}] failed gathering admin mentions: ${formatError(err)}`);
      }

      const pingText =
        adminMentions.length > 0
          ? `**Server admins:** ${adminMentions.slice(0, 5).join(', ')}`
          : undefined;
      await alertChannel.send({ content: pingText, embeds: [alertEmbed] });
    } catch (error: unknown) {
      logger.error(`[${this.moduleName}] failed to notify admins: ${formatError(error)}`);
    }
  }

  private async notifyOwner(guild: Guild, alertEmbed: EmbedBuilder): Promise<void> {
    try {
      const owner = await guild.fetchOwner();
      const dmEmbed = new EmbedBuilder(alertEmbed.data)
        .setTitle(`Young Account Alert - ${guild.name}`)
        .setDescription(
          `A young account was detected in **${guild.name}**. Use \`/antiraid panel\` inside Discord to configure.`,
        )
        .setFooter({ text: 'Account Age Verification | /antiraid panel' });

      await owner.send({ embeds: [dmEmbed] }).catch((err: unknown) => {
        logger.warn(`[${this.moduleName}] could not dm owner of ${guild.id}: ${formatError(err)}`);
      });
    } catch (error: unknown) {
      logger.warn(`[${this.moduleName}] notifyOwner failed for ${guild.id}: ${formatError(error)}`);
    }
  }
}

export default new AgeVerifyModule();
export { AgeVerifyModule };
