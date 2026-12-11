import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  Message,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { Collection, MongoClient } from 'mongodb';
import { REDIS_KEYS, REDIS_TTL } from '../src/cache/redisCache';
import prefixAutoModCommand from '../src/commands/prefix/moderations/automod';
import slashAutoModCommand from '../src/commands/slash/Moderation/automod';
import {
  handleButton,
  hasButtonHandler,
  stopButtonHandler,
} from '../src/handlers/buttonHandler';
import autoMod from '../src/modules/automod';
import { parseAutoModCustomId } from '../src/modules/helpers/automod/buttons';
import {
  AutoModMessageLike,
  DEFAULT_AUTOMOD_CONFIG,
  evaluateMessage,
  normalizeAutoModConfig,
} from '../src/modules/helpers/automod/rules';
import type { AutoModConfig } from '../src/types/antiraid';
import { setMockClient } from '../src/utils/CloudDB';
import { assertPlainEmbed } from '../src/utils/plainEmbed';
import { IRedisClient, setRedisClientForTesting } from '../src/utils/redisClient';

interface MockReplyPayload {
  content?: string;
  embeds?: EmbedBuilder[];
  components?: unknown[];
  flags?: number;
}

// builds an in-memory IRedisClient double so automod tests never hit live upstash
function createMockRedis(options?: {
  available?: boolean;
  failAll?: boolean;
  initial?: Record<string, string>;
}): { client: IRedisClient; store: Map<string, string>; gets: string[]; sets: { key: string; ttl?: number }[] } {
  const store = new Map<string, string>(Object.entries(options?.initial ?? {}));
  const gets: string[] = [];
  const sets: { key: string; ttl?: number }[] = [];
  const available = options?.available ?? true;

  const client: IRedisClient = {
    async get(key: string): Promise<string | null> {
      gets.push(key);
      if (options?.failAll === true) {
        throw new Error('simulated redis get failure');
      }
      return await Promise.resolve(store.get(key) ?? null);
    },
    async set(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
      sets.push({ key, ttl: ttlSeconds });
      if (options?.failAll === true) {
        throw new Error('simulated redis set failure');
      }
      store.set(key, value);
      return await Promise.resolve(true);
    },
    async del(key: string): Promise<boolean> {
      store.delete(key);
      return await Promise.resolve(true);
    },
    async mget(keys: string[]): Promise<(string | null)[]> {
      return await Promise.resolve(keys.map((k) => store.get(k) ?? null));
    },
    async incr(key: string): Promise<number | null> {
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return await Promise.resolve(next);
    },
    async scanKeys(): Promise<string[]> {
      return await Promise.resolve(Array.from(store.keys()));
    },
    async ping(): Promise<boolean> {
      return await Promise.resolve(available);
    },
    isAvailable(): boolean {
      return available;
    },
    async close(): Promise<void> {
      await Promise.resolve();
    },
  };

  return { client, store, gets, sets };
}

// injects a fake mongodb client through CloudDB.setMockClient to track cold-miss hydration and writes
function createMockMongo(options?: {
  doc?: Record<string, unknown> | null;
  fail?: boolean;
}): {
  client: MongoClient;
  findCount: () => number;
  updateCount: () => number;
  lastUpdatedConfig: () => Partial<AutoModConfig> | null;
} {
  let finds = 0;
  let updates = 0;
  let storedDoc: Record<string, unknown> | null = options?.doc ?? null;
  let lastConfig: Partial<AutoModConfig> | null = null;

  const fakeCollection = {
    async findOne(): Promise<Record<string, unknown> | null> {
      finds += 1;
      if (options?.fail === true) {
        throw new Error('simulated mongo findOne failure');
      }
      return await Promise.resolve(storedDoc);
    },
    async updateOne(
      _filter: Record<string, unknown>,
      update: { $set?: { config?: Partial<AutoModConfig>; guildId?: string } },
    ): Promise<{ acknowledged: boolean }> {
      updates += 1;
      if (options?.fail === true) {
        throw new Error('simulated mongo updateOne failure');
      }
      if (update.$set?.config !== undefined) {
        lastConfig = update.$set.config;
        storedDoc = {
          guildId: update.$set.guildId ?? 'guild',
          config: update.$set.config,
        };
      }
      return await Promise.resolve({ acknowledged: true });
    },
  } as unknown as Collection;

  const client = {
    db() {
      return {
        collection() {
          return fakeCollection;
        },
      };
    },
    async close(): Promise<void> {
      await Promise.resolve();
    },
  } as unknown as MongoClient;

  return {
    client,
    findCount: () => finds,
    updateCount: () => updates,
    lastUpdatedConfig: () => lastConfig,
  };
}

function createRuleMessage(overrides?: Partial<AutoModMessageLike>): AutoModMessageLike {
  return {
    id: 'msg-1',
    content: overrides?.content ?? 'hello world',
    channelId: overrides?.channelId ?? 'chan-1',
    guildId: overrides?.guildId ?? 'guild-1',
    webhookId: overrides?.webhookId ?? null,
    author: overrides?.author ?? { id: 'user-1', bot: false, tag: 'user#0001' },
    member:
      overrides !== undefined && 'member' in overrides
        ? overrides.member
        : {
            permissions: { has: () => false },
            roles: { cache: { has: () => false } },
          },
    mentions: overrides?.mentions ?? {
      users: { size: 0 },
      roles: { size: 0 },
      everyone: false,
    },
  };
}

interface MockButtonContext {
  interaction: ButtonInteraction;
  replies: MockReplyPayload[];
  updates: MockReplyPayload[];
  editReplies: MockReplyPayload[];
  followUps: MockReplyPayload[];
  deferredCount: () => number;
}

// builds a typed ButtonInteraction double supporting panel authorization, update, and replySafe
function createMockButtonInteraction(options: {
  customId: string;
  guildId?: string | null;
  userId?: string;
  hasAdmin?: boolean;
  hasManageGuild?: boolean;
  fetchThrows?: boolean;
}): MockButtonContext {
  const replies: MockReplyPayload[] = [];
  const updates: MockReplyPayload[] = [];
  const editReplies: MockReplyPayload[] = [];
  const followUps: MockReplyPayload[] = [];
  let deferCount = 0;

  const hasAdmin = options.hasAdmin ?? false;
  const hasManageGuild = options.hasManageGuild ?? false;
  const userId = options.userId ?? 'user-1';
  const memberObj = {
    id: userId,
    permissions: {
      has: (bit: bigint): boolean => {
        if (bit === PermissionFlagsBits.Administrator) return hasAdmin;
        if (bit === PermissionFlagsBits.ManageGuild) return hasManageGuild;
        return false;
      },
    },
  };

  const raw = {
    id: `btn-int-${options.customId}`,
    customId: options.customId,
    deferred: false,
    replied: false,
    user: { id: userId },
    member: memberObj,
    guild:
      options.guildId === null
        ? null
        : {
            id: options.guildId ?? 'guild-1',
            name: 'Aero Test Guild',
            members: {
              cache: new Map([[userId, memberObj]]),
              async fetch(): Promise<typeof memberObj> {
                if (options.fetchThrows === true) {
                  throw new Error('fetch failed');
                }
                return await Promise.resolve(memberObj);
              },
            },
          },
    isButton: (): boolean => true,
    async reply(payload: MockReplyPayload | string): Promise<void> {
      raw.replied = true;
      replies.push(typeof payload === 'string' ? { content: payload } : payload);
      await Promise.resolve();
    },
    async update(payload: MockReplyPayload): Promise<void> {
      raw.replied = true;
      updates.push(payload);
      await Promise.resolve();
    },
    async editReply(payload: MockReplyPayload): Promise<void> {
      editReplies.push(payload);
      await Promise.resolve();
    },
    async followUp(payload: MockReplyPayload | string): Promise<void> {
      followUps.push(typeof payload === 'string' ? { content: payload } : payload);
      await Promise.resolve();
    },
    async deferUpdate(): Promise<void> {
      raw.deferred = true;
      deferCount += 1;
      await Promise.resolve();
    },
  };

  return {
    interaction: raw as unknown as ButtonInteraction,
    replies,
    updates,
    editReplies,
    followUps,
    deferredCount: () => deferCount,
  };
}

interface SlashOptionsValues {
  subcommand: string;
  strings?: Record<string, string | null>;
  booleans?: Record<string, boolean | null>;
  integers?: Record<string, number | null>;
  channels?: Record<string, { id: string } | null>;
  roles?: Record<string, { id: string } | null>;
}

// builds a typed ChatInputCommandInteraction double for /automod subcommands
function createMockSlashInteraction(options: {
  guildId?: string | null;
  userId?: string;
  hasAdmin?: boolean;
  hasManageGuild?: boolean;
  opts: SlashOptionsValues;
}): { interaction: ChatInputCommandInteraction; replies: MockReplyPayload[] } {
  const replies: MockReplyPayload[] = [];
  const hasAdmin = options.hasAdmin ?? true;
  const hasManageGuild = options.hasManageGuild ?? false;
  const userId = options.userId ?? 'admin-1';

  const memberObj = {
    id: userId,
    permissions: {
      has: (bit: bigint): boolean => {
        if (bit === PermissionFlagsBits.Administrator) return hasAdmin;
        if (bit === PermissionFlagsBits.ManageGuild) return hasManageGuild;
        return false;
      },
    },
  };

  const raw = {
    id: 'slash-automod-1',
    deferred: false,
    replied: false,
    user: { id: userId },
    member: memberObj,
    guild:
      options.guildId === null
        ? null
        : {
            id: options.guildId ?? 'guild-slash',
            name: 'Slash Guild',
            members: {
              async fetch(): Promise<typeof memberObj> {
                return await Promise.resolve(memberObj);
              },
            },
          },
    options: {
      getSubcommand: (): string => options.opts.subcommand,
      getString: (name: string): string | null => options.opts.strings?.[name] ?? null,
      getBoolean: (name: string): boolean | null => options.opts.booleans?.[name] ?? null,
      getInteger: (name: string): number | null => options.opts.integers?.[name] ?? null,
      getChannel: (name: string): { id: string } | null =>
        options.opts.channels?.[name] ?? null,
      getRole: (name: string): { id: string } | null => options.opts.roles?.[name] ?? null,
    },
    async reply(payload: MockReplyPayload | string): Promise<void> {
      raw.replied = true;
      replies.push(typeof payload === 'string' ? { content: payload } : payload);
      await Promise.resolve();
    },
    async followUp(payload: MockReplyPayload | string): Promise<void> {
      replies.push(typeof payload === 'string' ? { content: payload } : payload);
      await Promise.resolve();
    },
  };

  return {
    interaction: raw as unknown as ChatInputCommandInteraction,
    replies,
  };
}

// builds a typed Message double for !automod prefix command tests
function createMockPrefixMessage(options: {
  guildId?: string | null;
  userId?: string;
  hasAdmin?: boolean;
  hasManageGuild?: boolean;
  roleIds?: string[];
  channelIds?: string[];
}): { message: Message; replies: MockReplyPayload[] } {
  const replies: MockReplyPayload[] = [];
  const hasAdmin = options.hasAdmin ?? true;
  const hasManageGuild = options.hasManageGuild ?? false;
  const roleSet = new Set(options.roleIds ?? []);
  const channelSet = new Set(options.channelIds ?? []);

  const raw = {
    id: 'prefix-msg-1',
    author: { id: options.userId ?? 'mod-1' },
    member:
      options.guildId === null
        ? null
        : {
            permissions: {
              has: (bit: bigint): boolean => {
                if (bit === PermissionFlagsBits.Administrator) return hasAdmin;
                if (bit === PermissionFlagsBits.ManageGuild) return hasManageGuild;
                return false;
              },
            },
          },
    guild:
      options.guildId === null
        ? null
        : {
            id: options.guildId ?? 'guild-prefix',
            name: 'Prefix Guild',
            roles: { cache: { has: (id: string): boolean => roleSet.has(id) } },
            channels: { cache: { has: (id: string): boolean => channelSet.has(id) } },
          },
    async reply(payload: MockReplyPayload | string): Promise<void> {
      replies.push(typeof payload === 'string' ? { content: payload } : payload);
      await Promise.resolve();
    },
  };

  return {
    message: raw as unknown as Message,
    replies,
  };
}

void describe('Milestone 3: AutoMod (rules, manager, buttons, commands)', () => {
  const originalMongoUri = process.env.MONGODB_URI;
  const originalLegacyMongoUri = process.env.MONGO_URI;

  afterEach(() => {
    autoMod.clearCache();
    setRedisClientForTesting(null);
    setMockClient(null);
    stopButtonHandler();

    if (originalMongoUri !== undefined) {
      process.env.MONGODB_URI = originalMongoUri;
    } else {
      delete process.env.MONGODB_URI;
    }

    if (originalLegacyMongoUri !== undefined) {
      process.env.MONGO_URI = originalLegacyMongoUri;
    } else {
      delete process.env.MONGO_URI;
    }
  });

  void it('evaluates bad words, invite links, caps filter, mention spam, and zalgo rules accurately', () => {
    const baseCfg = normalizeAutoModConfig({
      enabled: true,
      badWordsEnabled: true,
      badWords: ['badword', 'banned phrase'],
      inviteLinksEnabled: true,
      capsFilterEnabled: true,
      capsThresholdPercent: 75,
      mentionSpamEnabled: true,
      maxMentions: 3,
      zalgoEnabled: true,
    });

    // clean message passes all rules
    assert.equal(
      evaluateMessage(createRuleMessage({ content: 'hello friendly members' }), baseCfg).violated,
      false,
    );

    // bad words respect word boundaries and case-insensitivity
    assert.equal(
      evaluateMessage(createRuleMessage({ content: 'superbadwordish' }), baseCfg).violated,
      false,
    );
    const badWordHit = evaluateMessage(
      createRuleMessage({ content: 'This contains BADWORD here' }),
      baseCfg,
    );
    assert.equal(badWordHit.violated, true);
    assert.equal(badWordHit.rule, 'bad_words');

    // invite links
    const inviteHit = evaluateMessage(
      createRuleMessage({ content: 'join now https://discord.gg/aerotest' }),
      baseCfg,
    );
    assert.equal(inviteHit.violated, true);
    assert.equal(inviteHit.rule, 'invite_links');

    // caps filter requires >= 8 alpha chars and >= threshold
    assert.equal(
      evaluateMessage(createRuleMessage({ content: 'HI ALL' }), baseCfg).violated,
      false,
    );
    const capsHit = evaluateMessage(
      createRuleMessage({ content: 'STOP SHOUTING RIGHT NOW EVERYONE' }),
      baseCfg,
    );
    assert.equal(capsHit.violated, true);
    assert.equal(capsHit.rule, 'caps_filter');

    // mention spam checks structured and inline mentions > maxMentions
    const mentionHit = evaluateMessage(
      createRuleMessage({
        content: 'pinging <@1> <@2> <@3> <@4>',
        mentions: { users: { size: 4 }, roles: { size: 0 }, everyone: false },
      }),
      baseCfg,
    );
    assert.equal(mentionHit.violated, true);
    assert.equal(mentionHit.rule, 'mention_spam');

    // zalgo stacked combining diacritics
    const zalgoHit = evaluateMessage(
      createRuleMessage({ content: 'h\u0301\u0302\u0303\u0304ello' }),
      baseCfg,
    );
    assert.equal(zalgoHit.violated, true);
    assert.equal(zalgoHit.rule, 'zalgo');
  });

  void it('enforces exempt channels/roles, bot/admin bypass, and webhook null member safety', () => {
    const cfg = normalizeAutoModConfig({
      enabled: true,
      badWordsEnabled: true,
      badWords: ['spam'],
      exemptChannels: ['exempt-chan'],
      exemptRoles: ['exempt-role'],
    });

    // exempt channel bypasses
    assert.equal(
      evaluateMessage(
        createRuleMessage({ channelId: 'exempt-chan', content: 'spam' }),
        cfg,
      ).violated,
      false,
    );

    // exempt role bypasses
    assert.equal(
      evaluateMessage(
        createRuleMessage({
          content: 'spam',
          member: {
            permissions: { has: () => false },
            roles: { cache: { has: (id: string) => id === 'exempt-role' } },
          },
        }),
        cfg,
      ).violated,
      false,
    );

    // bot and admin/moderator bypass
    assert.equal(
      evaluateMessage(
        createRuleMessage({ content: 'spam', author: { id: 'bot-1', bot: true } }),
        cfg,
      ).violated,
      false,
    );
    assert.equal(
      evaluateMessage(
        createRuleMessage({
          content: 'spam',
          member: {
            permissions: { has: (perm) => perm === PermissionFlagsBits.ManageMessages },
            roles: { cache: { has: () => false } },
          },
        }),
        cfg,
      ).violated,
      false,
    );

    // webhook message with member === null must not throw and still evaluates rules
    const webhookRes = evaluateMessage(
      createRuleMessage({
        content: 'spam',
        webhookId: 'wh-123',
        member: null,
      }),
      cfg,
    );
    assert.equal(webhookRes.violated, true);
    assert.equal(webhookRes.rule, 'bad_words');
  });

  void it('AutoModManager uses Redis-first reads, cold-miss MongoDB hydration, and degrades cleanly when both are unavailable', async () => {
    const guildId = 'guild-hydrate';
    const redisKey = REDIS_KEYS.cfg('automod', guildId);
    const mongoDocConfig: Partial<AutoModConfig> = {
      enabled: true,
      badWords: ['forbidden'],
      action: 'kick',
    };

    // 1. cold miss in redis -> hydrates from mongodb via CloudDB.setMockClient -> writes redis
    const mockRedis = createMockRedis();
    setRedisClientForTesting(mockRedis.client);
    const mockMongo = createMockMongo({
      doc: { guildId, config: mongoDocConfig },
    });
    setMockClient(mockMongo.client);

    const hydrated = await autoMod.getConfigAsync(guildId);
    assert.equal(hydrated.action, 'kick');
    assert.deepEqual(hydrated.badWords, ['forbidden']);
    assert.equal(mockMongo.findCount(), 1);
    assert.equal(mockRedis.store.has(redisKey), true);
    assert.equal(mockRedis.sets[0]?.ttl, REDIS_TTL.CONFIG);

    // 2. redis hit after clearing l1 skips mongodb completely
    autoMod.clearCache(guildId);
    const fromRedis = await autoMod.getConfigAsync(guildId);
    assert.equal(fromRedis.action, 'kick');
    assert.equal(mockMongo.findCount(), 1);

    // 3. write-through updates l1, redis, and mongodb
    const updated = await autoMod.updateConfig(guildId, { action: 'warn', capsFilterEnabled: true });
    assert.equal(updated.action, 'warn');
    assert.equal(updated.capsFilterEnabled, true);
    assert.equal(mockMongo.updateCount(), 1);
    assert.equal(mockMongo.lastUpdatedConfig()?.action, 'warn');

    // 4. complete redis + mongo failure degrades cleanly to defaults without throwing
    autoMod.clearCache('guild-degraded');
    const failingRedis = createMockRedis({ failAll: true });
    setRedisClientForTesting(failingRedis.client);
    const failingMongo = createMockMongo({ fail: true });
    setMockClient(failingMongo.client);

    const degraded = await autoMod.getConfigAsync('guild-degraded');
    assert.equal(degraded.enabled, DEFAULT_AUTOMOD_CONFIG.enabled);
    assert.equal(degraded.action, DEFAULT_AUTOMOD_CONFIG.action);
  });

  void it('AutoModManager.handleMessage deletes violating messages, applies configured actions, and logs plain embeds', async () => {
    const guildId = 'guild-enforce';
    const mockRedis = createMockRedis();
    setRedisClientForTesting(mockRedis.client);
    const mockMongo = createMockMongo();
    setMockClient(mockMongo.client);

    const runAction = async (action: AutoModConfig['action']) => {
      await autoMod.updateConfig(guildId, {
        enabled: true,
        inviteLinksEnabled: true,
        action,
        timeoutSeconds: 120,
        logChannelId: 'log-chan-1',
      });

      let deleted = 0;
      const channelWarnings: MockReplyPayload[] = [];
      let timedOutMs: number | null = null;
      let kicked = 0;
      const logMessages: MockReplyPayload[] = [];

      const msg = {
        id: 'm-1',
        content: 'check discord.gg/badinvite',
        channelId: 'general-1',
        guildId,
        author: { id: 'offender-1', bot: false, tag: 'offender#0001' },
        guild: {
          id: guildId,
          name: 'Enforce Guild',
          channels: {
            cache: {
              get: (id: string) =>
                id === 'log-chan-1'
                  ? {
                      id: 'log-chan-1',
                      async send(payload: MockReplyPayload): Promise<void> {
                        logMessages.push(payload);
                        await Promise.resolve();
                      },
                    }
                  : undefined,
            },
          },
        },
        channel: {
          async send(payload: MockReplyPayload): Promise<void> {
            channelWarnings.push(payload);
            await Promise.resolve();
          },
        },
        member: {
          moderatable: true,
          kickable: true,
          permissions: { has: () => false },
          roles: { cache: { has: () => false } },
          async timeout(ms: number): Promise<void> {
            timedOutMs = ms;
            await Promise.resolve();
          },
          async kick(): Promise<void> {
            kicked += 1;
            await Promise.resolve();
          },
        },
        async delete(): Promise<void> {
          deleted += 1;
          await Promise.resolve();
        },
      };

      const handled = await autoMod.handleMessage(msg);
      return { handled, deleted, channelWarnings, timedOutMs, kicked, logMessages };
    };

    const deleteRes = await runAction('delete');
    assert.equal(deleteRes.handled, true);
    assert.equal(deleteRes.deleted, 1);
    assert.equal(deleteRes.channelWarnings.length, 0);
    assert.equal(deleteRes.timedOutMs, null);
    assert.equal(deleteRes.kicked, 0);
    assert.equal(deleteRes.logMessages.length, 1);
    const deleteLogEmbed = deleteRes.logMessages[0]?.embeds?.[0];
    assert.notEqual(deleteLogEmbed, undefined);
    if (deleteLogEmbed !== undefined) {
      assert.equal(assertPlainEmbed(deleteLogEmbed), true);
    }

    const warnRes = await runAction('warn');
    assert.equal(warnRes.deleted, 1);
    assert.equal(warnRes.channelWarnings.length, 1);
    const warnEmbed = warnRes.channelWarnings[0]?.embeds?.[0];
    assert.notEqual(warnEmbed, undefined);
    if (warnEmbed !== undefined) {
      assert.equal(assertPlainEmbed(warnEmbed), true);
    }

    const timeoutRes = await runAction('timeout');
    assert.equal(timeoutRes.deleted, 1);
    assert.equal(timeoutRes.timedOutMs, 120_000);

    const kickRes = await runAction('kick');
    assert.equal(kickRes.deleted, 1);
    assert.equal(kickRes.kicked, 1);
  });

  void it('buttonHandler routes automod: buttons, updates config with plain embeds, and rejects unauthorized or invalid clicks', async () => {
    const guildId = 'guild-btn';
    const ownerId = 'owner-1';
    const mockRedis = createMockRedis();
    setRedisClientForTesting(mockRedis.client);
    const mockMongo = createMockMongo();
    setMockClient(mockMongo.client);

    await autoMod.updateConfig(guildId, {
      enabled: true,
      badWordsEnabled: true,
      inviteLinksEnabled: true,
      capsFilterEnabled: false,
      mentionSpamEnabled: true,
      zalgoEnabled: false,
      action: 'delete',
    });

    assert.equal(hasButtonHandler(`automod:${guildId}:${ownerId}:toggle:master`), true);
    assert.equal(parseAutoModCustomId(`automod:${guildId}:${ownerId}:toggle:master`)?.action, 'toggle');
    assert.equal(parseAutoModCustomId('automod:broken'), null);

    const expectedAfterStep: {
      actionParam: string;
      check: (cfg: AutoModConfig) => boolean;
    }[] = [
      { actionParam: 'toggle:master', check: (cfg) => !cfg.enabled },
      { actionParam: 'toggle:badwords', check: (cfg) => !cfg.badWordsEnabled },
      { actionParam: 'toggle:invites', check: (cfg) => !cfg.inviteLinksEnabled },
      { actionParam: 'toggle:caps', check: (cfg) => cfg.capsFilterEnabled },
      { actionParam: 'toggle:mentions', check: (cfg) => !cfg.mentionSpamEnabled },
      { actionParam: 'toggle:zalgo', check: (cfg) => cfg.zalgoEnabled },
      { actionParam: 'cycle:action', check: (cfg) => cfg.action === 'warn' },
      { actionParam: 'refresh:panel', check: (cfg) => cfg.action === 'warn' },
    ];

    for (const step of expectedAfterStep) {
      const customId = `automod:${guildId}:${ownerId}:${step.actionParam}`;
      const ctx = createMockButtonInteraction({
        customId,
        guildId,
        userId: 'admin-clicker',
        hasManageGuild: true,
      });

      await handleButton(ctx.interaction);
      assert.equal(ctx.updates.length, 1, `expected update for ${step.actionParam}`);
      const panelEmbed = ctx.updates[0]?.embeds?.[0];
      assert.notEqual(panelEmbed, undefined);
      if (panelEmbed !== undefined) {
        assert.equal(assertPlainEmbed(panelEmbed), true);
      }

      const currentCfg = await autoMod.getConfigAsync(guildId);
      assert.equal(step.check(currentCfg), true, `config assertion failed for ${step.actionParam}`);
    }

    // unauthorized clicker (even matching ownerUserId) is rejected with ephemeral reply and does not mutate state
    const snapshotBeforeUnauth = await autoMod.getConfigAsync(guildId);
    const unauthCtx = createMockButtonInteraction({
      customId: `automod:${guildId}:${ownerId}:toggle:master`,
      guildId,
      userId: ownerId,
      hasAdmin: false,
      hasManageGuild: false,
    });
    await handleButton(unauthCtx.interaction);
    assert.equal(unauthCtx.updates.length, 0);
    assert.equal(unauthCtx.replies.length, 1);
    assert.equal(unauthCtx.replies[0]?.flags, MessageFlags.Ephemeral);
    const snapshotAfterUnauth = await autoMod.getConfigAsync(guildId);
    assert.equal(snapshotAfterUnauth.enabled, snapshotBeforeUnauth.enabled);

    // invalid or mismatched guild customId is handled cleanly without throwing
    const mismatchCtx = createMockButtonInteraction({
      customId: `automod:other-guild:${ownerId}:toggle:master`,
      guildId,
      userId: 'admin-2',
      hasAdmin: true,
    });
    await handleButton(mismatchCtx.interaction);
    assert.equal(mismatchCtx.updates.length, 0);
    assert.equal(mismatchCtx.replies.length, 1);
    assert.equal(mismatchCtx.replies[0]?.flags, MessageFlags.Ephemeral);

    const malformedCtx = createMockButtonInteraction({
      customId: 'automod:bad',
      guildId,
      userId: 'admin-3',
      hasAdmin: true,
    });
    await handleButton(malformedCtx.interaction);
    assert.equal(malformedCtx.updates.length, 0);
    assert.equal(malformedCtx.replies.length, 1);
  });

  void it('/automod and !automod commands handle panel, status, toggle, rule, action, words, and permission checks with plain embeds', async () => {
    const mockRedis = createMockRedis();
    setRedisClientForTesting(mockRedis.client);
    const mockMongo = createMockMongo();
    setMockClient(mockMongo.client);

    // slash unauthorized rejection
    const unauthSlash = createMockSlashInteraction({
      guildId: 'guild-cmd',
      hasAdmin: false,
      hasManageGuild: false,
      opts: { subcommand: 'panel' },
    });
    await slashAutoModCommand.execute(unauthSlash.interaction);
    assert.equal(unauthSlash.replies[0]?.flags, MessageFlags.Ephemeral);

    // slash panel, toggle, rule, action, words, status
    const slashPanel = createMockSlashInteraction({
      guildId: 'guild-cmd',
      opts: { subcommand: 'panel' },
    });
    await slashAutoModCommand.execute(slashPanel.interaction);
    assert.equal(slashPanel.replies[0]?.components?.length, 2);
    const slashPanelEmbed = slashPanel.replies[0]?.embeds?.[0];
    assert.notEqual(slashPanelEmbed, undefined);
    if (slashPanelEmbed !== undefined) {
      assert.equal(assertPlainEmbed(slashPanelEmbed), true);
    }

    const slashToggle = createMockSlashInteraction({
      guildId: 'guild-cmd',
      opts: { subcommand: 'toggle', booleans: { enabled: false } },
    });
    await slashAutoModCommand.execute(slashToggle.interaction);
    assert.equal((await autoMod.getConfigAsync('guild-cmd')).enabled, false);
    const slashToggleEmbed = slashToggle.replies[0]?.embeds?.[0];
    assert.notEqual(slashToggleEmbed, undefined);
    if (slashToggleEmbed !== undefined) {
      assert.equal(assertPlainEmbed(slashToggleEmbed), true);
    }

    const slashRule = createMockSlashInteraction({
      guildId: 'guild-cmd',
      opts: {
        subcommand: 'rule',
        strings: { name: 'caps' },
        booleans: { enabled: true },
        integers: { threshold: 85 },
      },
    });
    await slashAutoModCommand.execute(slashRule.interaction);
    const afterRule = await autoMod.getConfigAsync('guild-cmd');
    assert.equal(afterRule.capsFilterEnabled, true);
    assert.equal(afterRule.capsThresholdPercent, 85);

    const slashWordsAdd = createMockSlashInteraction({
      guildId: 'guild-cmd',
      opts: {
        subcommand: 'words',
        strings: { operation: 'add', word: 'alpha, beta' },
      },
    });
    await slashAutoModCommand.execute(slashWordsAdd.interaction);
    assert.deepEqual((await autoMod.getConfigAsync('guild-cmd')).badWords, ['alpha', 'beta']);

    const slashStatus = createMockSlashInteraction({
      guildId: 'guild-cmd',
      opts: { subcommand: 'status' },
    });
    await slashAutoModCommand.execute(slashStatus.interaction);
    const slashStatusEmbed = slashStatus.replies[0]?.embeds?.[0];
    assert.notEqual(slashStatusEmbed, undefined);
    if (slashStatusEmbed !== undefined) {
      assert.equal(assertPlainEmbed(slashStatusEmbed), true);
    }

    // prefix unauthorized rejection
    const unauthPrefix = createMockPrefixMessage({
      guildId: 'guild-cmd',
      hasAdmin: false,
      hasManageGuild: false,
    });
    await prefixAutoModCommand.execute(unauthPrefix.message, ['status']);
    assert.equal(
      typeof unauthPrefix.replies[0]?.content === 'string' &&
        unauthPrefix.replies[0].content.includes('Administrator or Manage Server'),
      true,
    );

    // prefix on, action, status, panel
    const prefixOn = createMockPrefixMessage({ guildId: 'guild-cmd' });
    await prefixAutoModCommand.execute(prefixOn.message, ['on']);
    assert.equal((await autoMod.getConfigAsync('guild-cmd')).enabled, true);
    const prefixOnEmbed = prefixOn.replies[0]?.embeds?.[0];
    assert.notEqual(prefixOnEmbed, undefined);
    if (prefixOnEmbed !== undefined) {
      assert.equal(assertPlainEmbed(prefixOnEmbed), true);
    }

    const prefixAction = createMockPrefixMessage({ guildId: 'guild-cmd' });
    await prefixAutoModCommand.execute(prefixAction.message, ['action', 'timeout', '180']);
    const afterPrefixAction = await autoMod.getConfigAsync('guild-cmd');
    assert.equal(afterPrefixAction.action, 'timeout');
    assert.equal(afterPrefixAction.timeoutSeconds, 180);

    const prefixPanel = createMockPrefixMessage({ guildId: 'guild-cmd' });
    await prefixAutoModCommand.execute(prefixPanel.message, ['panel']);
    assert.equal(prefixPanel.replies[0]?.components?.length, 2);
    const prefixPanelEmbed = prefixPanel.replies[0]?.embeds?.[0];
    assert.notEqual(prefixPanelEmbed, undefined);
    if (prefixPanelEmbed !== undefined) {
      assert.equal(assertPlainEmbed(prefixPanelEmbed), true);
    }
  });
});
