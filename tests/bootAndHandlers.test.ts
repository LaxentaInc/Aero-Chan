import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, describe, it } from 'node:test';
import {
  ButtonInteraction,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  Collection,
  Guild,
  Interaction,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { Collection as MongoCollection, MongoClient } from 'mongodb';
import { REDIS_KEYS, REDIS_TTL } from '../src/cache/redisCache';
import slashHelpCmd from '../src/commands/slash/General/help';
import slashReloadCmd from '../src/commands/slash/Moderation/reload';
import interactionCreateEvent from '../src/events/interactionCreate';
import {
  handleButton,
  handlers,
  hasButtonHandler,
  registerButton,
  registerButtonPrefix,
  savePersistentButton,
  stopButtonHandler,
  unregisterButton,
} from '../src/handlers/buttonHandler';
import { handleCommand, loadAllCommands } from '../src/handlers/commandHandler';
import { loadEvents } from '../src/handlers/eventHandler';
import {
  clearGuildSyncCache,
  computeGuildHash,
  GuildSyncRedisRecord,
  stopGuildSync,
  syncAllGuilds,
  syncSingleGuild,
} from '../src/handlers/guildSync';
import type { ExtendedClient, PrefixCommandEntry, SlashCommandEntry } from '../src/types/client';
import { setMockClient } from '../src/utils/CloudDB';
import { IRedisClient, setRedisClientForTesting } from '../src/utils/redisClient';

interface MockReplyPayload {
  content?: string;
  embeds?: unknown[];
  components?: unknown[];
  flags?: number;
}

function createMockRedis(initial?: Record<string, string>): {
  client: IRedisClient;
  store: Map<string, string>;
  mgetCalls: string[][];
  setCalls: { key: string; ttl?: number }[];
  delCalls: string[];
} {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  const mgetCalls: string[][] = [];
  const setCalls: { key: string; ttl?: number }[] = [];
  const delCalls: string[] = [];

  const client: IRedisClient = {
    async get(key: string): Promise<string | null> {
      return await Promise.resolve(store.get(key) ?? null);
    },
    async set(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
      setCalls.push({ key, ttl: ttlSeconds });
      store.set(key, value);
      return await Promise.resolve(true);
    },
    async del(key: string): Promise<boolean> {
      delCalls.push(key);
      store.delete(key);
      return await Promise.resolve(true);
    },
    async mget(keys: string[]): Promise<(string | null)[]> {
      mgetCalls.push(keys);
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
      return await Promise.resolve(true);
    },
    isAvailable(): boolean {
      return true;
    },
    async close(): Promise<void> {
      await Promise.resolve();
    },
  };

  return { client, store, mgetCalls, setCalls, delCalls };
}

function createGuildSyncMockMongo(): {
  mongoClient: MongoClient;
  bulkWriteCalls: () => number;
  updateOneCalls: () => number;
  deleteManyCalls: () => number;
} {
  let bulkWrites = 0;
  let updateOnes = 0;
  let deleteManys = 0;

  const fakeCol = {
    async bulkWrite(): Promise<{ acknowledged: boolean }> {
      bulkWrites += 1;
      return await Promise.resolve({ acknowledged: true });
    },
    async updateOne(): Promise<{ acknowledged: boolean }> {
      updateOnes += 1;
      return await Promise.resolve({ acknowledged: true });
    },
    async deleteMany(): Promise<{ acknowledged: boolean }> {
      deleteManys += 1;
      return await Promise.resolve({ acknowledged: true });
    },
    async deleteOne(): Promise<{ acknowledged: boolean }> {
      return await Promise.resolve({ acknowledged: true });
    },
    async findOne(): Promise<null> {
      return await Promise.resolve(null);
    },
  } as unknown as MongoCollection;

  const mongoClient = {
    db() {
      return {
        collection() {
          return fakeCol;
        },
      };
    },
    async close(): Promise<void> {
      await Promise.resolve();
    },
  } as unknown as MongoClient;

  return {
    mongoClient,
    bulkWriteCalls: () => bulkWrites,
    updateOneCalls: () => updateOnes,
    deleteManyCalls: () => deleteManys,
  };
}

function makeMockGuildForSync(options: {
  id: string;
  name: string;
  ownerId: string;
  memberCount: number;
  hasAdmin?: boolean;
  features?: string[];
}): Guild {
  const hasAdmin = options.hasAdmin ?? true;
  return {
    id: options.id,
    name: options.name,
    ownerId: options.ownerId,
    memberCount: options.memberCount,
    features: options.features ?? [],
    joinedAt: new Date('2025-01-01T00:00:00Z'),
    iconURL: (): string | null => null,
    members: {
      cache: new Collection(),
      me: {
        permissions: {
          has: (bit: bigint): boolean => {
            if (bit === PermissionFlagsBits.Administrator) return hasAdmin;
            if (bit === PermissionFlagsBits.ManageGuild) return hasAdmin;
            return false;
          },
        },
      },
    },
  } as unknown as Guild;
}

void describe('Milestone 2: Boot, Handlers, GuildSync, and Button Routing', () => {
  const originalClientId = process.env.CLIENT_ID;
  const originalDiscordToken = process.env.DISCORD_TOKEN;

  afterEach(() => {
    clearGuildSyncCache();
    stopGuildSync();
    stopButtonHandler();
    setRedisClientForTesting(null);
    setMockClient(null);

    if (originalClientId !== undefined) process.env.CLIENT_ID = originalClientId;
    else delete process.env.CLIENT_ID;

    if (originalDiscordToken !== undefined) process.env.DISCORD_TOKEN = originalDiscordToken;
    else delete process.env.DISCORD_TOKEN;
  });

  void it('index.js with AERO_SKIP_AUTOSTART=1 does not connect or exit and exports initializeBot and gracefulShutdown', () => {
    const out = execFileSync(
      process.execPath,
      [
        '-e',
        "const entry = require('./index.js'); console.log(JSON.stringify({ init: typeof entry.initializeBot, shutdown: typeof entry.gracefulShutdown }));",
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          AERO_SKIP_AUTOSTART: '1',
          DISCORD_TOKEN: '',
        },
        encoding: 'utf8',
      },
    );

    const parsed = JSON.parse(out.trim()) as { init: string; shutdown: string };
    assert.equal(parsed.init, 'function');
    assert.equal(parsed.shutdown, 'function');
  });

  void it('commandHandler loads prefix/slash .ts commands cleanly and handles missing commands safely', async () => {
    delete process.env.CLIENT_ID;

    const extClient = {
      prefixCommands: new Map<string, PrefixCommandEntry>(),
      slashCommands: new Map<string, SlashCommandEntry>(),
    } as unknown as ExtendedClient;

    await loadAllCommands(extClient);

    assert.equal(extClient.prefixCommands.size > 0, true);
    assert.equal(extClient.slashCommands.size > 0, true);
    assert.equal(extClient.prefixCommands.has('ping'), true);
    assert.equal(extClient.slashCommands.has('help'), true);
    assert.equal(extClient.slashCommands.has('reload'), true);

    // verify handleCommand executes a registered slash command and catches missing ones
    let executed = false;
    extClient.slashCommands.set('mock_test_cmd', {
      data: { name: 'mock_test_cmd' },
      execute: async (): Promise<void> => {
        executed = true;
        await Promise.resolve();
      },
    });

    const okInteraction = {
      commandName: 'mock_test_cmd',
      client: extClient,
      replied: false,
      deferred: false,
      async reply(): Promise<void> {
        await Promise.resolve();
      },
    } as unknown as ChatInputCommandInteraction;

    await handleCommand(okInteraction);
    assert.equal(executed, true);

    const missingReplies: MockReplyPayload[] = [];
    const missingInteraction = {
      commandName: 'nonexistent_slash_cmd',
      client: extClient,
      replied: false,
      deferred: false,
      async reply(payload: MockReplyPayload): Promise<void> {
        missingReplies.push(payload);
        await Promise.resolve();
      },
    } as unknown as ChatInputCommandInteraction;

    await handleCommand(missingInteraction);
    assert.equal(missingReplies.length, 1);
    assert.equal(missingReplies[0]?.flags, MessageFlags.Ephemeral);
  });

  void it('eventHandler loads .ts events and catches async event rejections without unhandledRejection', async () => {
    const emitterClient = new EventEmitter() as unknown as Client;
    await loadEvents(emitterClient);

    const emitter = emitterClient as unknown as EventEmitter;
    assert.equal(emitter.listenerCount('interactionCreate') > 0, true);
    assert.equal(emitter.listenerCount('guildCreate') > 0, true);
    assert.equal(emitter.listenerCount('messageCreate') > 0, true);

    let unhandledCount = 0;
    const onUnhandled = (): void => {
      unhandledCount += 1;
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // emit a malformed interaction whose .type getter throws inside interactionCreate's async execute()
      const badInteraction = {
        get type(): number {
          throw new Error('simulated async event failure');
        },
      };
      emitter.emit('interactionCreate', badInteraction);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
      assert.equal(unhandledCount, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  void it('guildSync skips MongoDB bulkWrite/updateOne when Redis hashes match and writes on misses or changes', async () => {
    clearGuildSyncCache();

    const g1 = makeMockGuildForSync({
      id: 'sync-g1',
      name: 'Unchanged Guild',
      ownerId: 'owner-1',
      memberCount: 50,
    });
    const g2 = makeMockGuildForSync({
      id: 'sync-g2',
      name: 'New Guild',
      ownerId: 'owner-2',
      memberCount: 25,
    });

    const g1Hash = computeGuildHash({
      guildId: 'sync-g1',
      name: 'Unchanged Guild',
      ownerId: 'owner-1',
      memberCount: 50,
      botHasPermissions: true,
      features: [],
    });

    const g1Record: GuildSyncRedisRecord = {
      guildId: 'sync-g1',
      name: 'Unchanged Guild',
      ownerId: 'owner-1',
      memberCount: 50,
      botHasPermissions: true,
      features: [],
      hash: g1Hash,
    };

    // 1. all cached guilds match redis hash -> 0 bulkWrites
    const redisHit = createMockRedis({
      [REDIS_KEYS.guild('sync-g1')]: JSON.stringify(g1Record),
    });
    setRedisClientForTesting(redisHit.client);
    const mongoHit = createGuildSyncMockMongo();

    const clientOneGuild = {
      guilds: { cache: new Collection<string, Guild>([['sync-g1', g1]]) },
    } as unknown as Client;

    await syncAllGuilds(clientOneGuild, mongoHit.mongoClient);
    assert.equal(redisHit.mgetCalls.length, 1);
    assert.equal(mongoHit.bulkWriteCalls(), 0);
    assert.equal(mongoHit.deleteManyCalls(), 1);

    // 2. second guild missing from redis -> triggers bulkWrite + populates redis with TTL
    clearGuildSyncCache();
    const clientTwoGuilds = {
      guilds: {
        cache: new Collection<string, Guild>([
          ['sync-g1', g1],
          ['sync-g2', g2],
        ]),
      },
    } as unknown as Client;

    await syncAllGuilds(clientTwoGuilds, mongoHit.mongoClient);
    assert.equal(mongoHit.bulkWriteCalls(), 1);
    assert.equal(redisHit.store.has(REDIS_KEYS.guild('sync-g2')), true);
    assert.equal(
      redisHit.setCalls.some(
        (call) => call.key === REDIS_KEYS.guild('sync-g2') && call.ttl === REDIS_TTL.GUILD,
      ),
      true,
    );

    // 3. syncSingleGuild skips updateOne when unchanged in redis, writes when changed
    clearGuildSyncCache();
    await syncSingleGuild(g1, mongoHit.mongoClient);
    assert.equal(mongoHit.updateOneCalls(), 0);

    const g1Renamed = makeMockGuildForSync({
      id: 'sync-g1',
      name: 'Renamed Guild',
      ownerId: 'owner-1',
      memberCount: 51,
    });
    await syncSingleGuild(g1Renamed, mongoHit.mongoClient);
    assert.equal(mongoHit.updateOneCalls(), 1);
  });

  void it('buttonHandler & interactionCreate route prefix buttons before Interaction.findOne, clean up with unregisterButton, and handle DM/unauthorized/expired clicks safely', async () => {
    const mockRedis = createMockRedis();
    setRedisClientForTesting(mockRedis.client);

    // 1. prefix routing through interactionCreate without mongo connection
    let prefixInvoked = false;
    let receivedCustomId = '';
    registerButtonPrefix('boot_test_prefix:', async (interaction, meta) => {
      prefixInvoked = true;
      receivedCustomId = interaction.customId;
      assert.equal(meta?.type, 'test_meta');
      await interaction.reply({ content: 'Handled prefix', flags: MessageFlags.Ephemeral });
    });

    await savePersistentButton({
      customId: 'boot_test_prefix:item1',
      type: 'test_meta',
      guildId: 'g-btn',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    assert.equal(hasButtonHandler('boot_test_prefix:item1'), true);
    assert.equal(hasButtonHandler('automod:g:u:toggle:master'), true);
    assert.equal(hasButtonHandler('antiraid:g:u:toggle:master'), true);
    assert.equal(hasButtonHandler('nonexistent_button_id'), false);

    const prefixReplies: MockReplyPayload[] = [];
    const prefixInteraction = {
      id: 'int-prefix-1',
      type: 3,
      customId: 'boot_test_prefix:item1',
      deferred: false,
      replied: false,
      user: { id: 'u-1', tag: 'u1#0001' },
      guild: { id: 'g-btn', name: 'Btn Guild' },
      channel: { id: 'c-1', name: 'general' },
      isButton: (): boolean => true,
      isStringSelectMenu: (): boolean => false,
      isContextMenuCommand: (): boolean => false,
      isChatInputCommand: (): boolean => false,
      isAutocomplete: (): boolean => false,
      async reply(payload: MockReplyPayload): Promise<void> {
        (prefixInteraction as unknown as { replied: boolean }).replied = true;
        prefixReplies.push(payload);
        await Promise.resolve();
      },
    } as unknown as Interaction;

    const dummyClient = {
      slashCommands: new Collection(),
      prefixCommands: new Collection(),
    } as unknown as ExtendedClient;

    await interactionCreateEvent.execute(prefixInteraction, dummyClient);
    assert.equal(prefixInvoked, true);
    assert.equal(receivedCustomId, 'boot_test_prefix:item1');
    assert.equal(prefixReplies[0]?.content, 'Handled prefix');

    // 2. unregisterButton cleans up both in-memory handlers and redis
    const exactId = 'exact_cleanup_btn';
    await registerButton(exactId, ['allowed-user'], async () => {
      await Promise.resolve();
    });
    await savePersistentButton({
      customId: exactId,
      type: 'custom',
      guildId: 'g-btn',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    assert.equal(handlers.has(exactId), true);
    assert.equal(mockRedis.store.has(REDIS_KEYS.button(exactId)), true);

    await unregisterButton(exactId);
    assert.equal(handlers.has(exactId), false);
    assert.equal(mockRedis.store.has(REDIS_KEYS.button(exactId)), false);

    // 3. unauthorized exact button click replies ephemerally without running callback
    let secretRan = false;
    await registerButton('restricted_btn', ['owner-only'], async () => {
      secretRan = true;
      await Promise.resolve();
    });
    const unauthReplies: MockReplyPayload[] = [];
    const unauthBtn = {
      id: 'int-unauth-1',
      customId: 'restricted_btn',
      deferred: false,
      replied: false,
      user: { id: 'intruder-user' },
      isButton: (): boolean => true,
      async reply(payload: MockReplyPayload): Promise<void> {
        unauthBtn.replied = true;
        unauthReplies.push(payload);
        await Promise.resolve();
      },
    } as unknown as ButtonInteraction;

    await handleButton(unauthBtn);
    assert.equal(secretRan, false);
    assert.equal(unauthReplies.length, 1);
    assert.equal(unauthReplies[0]?.flags, MessageFlags.Ephemeral);
    await unregisterButton('restricted_btn');

    // 4. DM expired button click handles Discord code 50001 on message.edit without throwing
    let deferCalled = false;
    const expiredDmBtn = {
      id: 'int-dm-expired',
      customId: 'expired_unknown_btn',
      deferred: false,
      replied: false,
      user: { id: 'dm-user' },
      guild: null,
      message: {
        channel: { type: ChannelType.DM },
        interactionMetadata: null,
        webhookId: null,
        components: [],
        async edit(): Promise<void> {
          const err = new Error('Missing Access') as Error & { code: number };
          err.code = 50001;
          await Promise.reject(err);
        },
      },
      isButton: (): boolean => true,
      async deferUpdate(): Promise<void> {
        deferCalled = true;
        expiredDmBtn.deferred = true;
        await Promise.resolve();
      },
      async reply(): Promise<void> {
        await Promise.resolve();
      },
    } as unknown as ButtonInteraction;

    await assert.doesNotReject(async () => {
      await handleButton(expiredDmBtn);
    });
    assert.equal(deferCalled, true);
  });

  void it('slash/General/help and slash/Moderation/reload discover and load .ts command files cleanly', async () => {
    const replies: MockReplyPayload[] = [];
    const helpMsg = {
      id: 'slash-help-test-msg',
      createMessageComponentCollector: () => ({
        on: (): void => undefined,
      }),
      async edit(): Promise<void> {
        await Promise.resolve();
      },
    };
    const fakeBotClient = {
      user: {
        displayAvatarURL: (): string => 'https://cdn.discordapp.com/embed/avatars/0.png',
      },
      prefixCommands: new Map<string, PrefixCommandEntry>(),
      slashCommands: new Map<string, SlashCommandEntry>(),
    } as unknown as ExtendedClient;

    const helpInteraction = {
      id: 'int-slash-help',
      deferred: false,
      replied: false,
      client: fakeBotClient,
      user: { id: 'u-help' },
      async reply(payload: MockReplyPayload): Promise<void> {
        helpInteraction.replied = true;
        replies.push(payload);
        await Promise.resolve();
      },
      async fetchReply(): Promise<typeof helpMsg> {
        return await Promise.resolve(helpMsg);
      },
    } as unknown as ChatInputCommandInteraction;

    await slashHelpCmd.execute(helpInteraction);
    assert.equal(replies.length, 1);
    assert.equal((replies[0]?.embeds?.length ?? 0) > 0, true);

    // slash/Moderation/reload rejects non-owner and hot-reloads .ts prefix command for OWNER_ID
    const nonOwnerReplies: MockReplyPayload[] = [];
    const nonOwnerReload = {
      id: 'int-reload-unauth',
      user: { id: 'not-the-owner', tag: 'user#0001' },
      async reply(payload: MockReplyPayload): Promise<void> {
        nonOwnerReplies.push(payload);
        await Promise.resolve();
      },
    } as unknown as ChatInputCommandInteraction;
    await slashReloadCmd.execute(nonOwnerReload);
    assert.equal(nonOwnerReplies[0]?.flags, MessageFlags.Ephemeral);

    const ownerId = process.env.OWNER_ID ?? '953527567808356404';
    const reloadEdits: MockReplyPayload[] = [];
    const ownerReload = {
      id: 'int-reload-owner',
      deferred: false,
      replied: false,
      client: fakeBotClient,
      user: { id: ownerId, tag: 'owner#0001' },
      options: {
        getString: (name: string): string => (name === 'type' ? 'prefix' : 'ping'),
      },
      async deferReply(): Promise<void> {
        ownerReload.deferred = true;
        await Promise.resolve();
      },
      async editReply(payload: MockReplyPayload): Promise<void> {
        reloadEdits.push(payload);
        await Promise.resolve();
      },
    } as unknown as ChatInputCommandInteraction;

    await slashReloadCmd.execute(ownerReload);
    assert.equal(fakeBotClient.prefixCommands.has('ping'), true);
    assert.equal(reloadEdits[0]?.content?.includes('Successfully reloaded prefix command'), true);
  });
});
