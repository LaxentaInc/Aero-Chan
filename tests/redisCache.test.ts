import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import dotenv from 'dotenv';
import { Collection, MongoClient } from 'mongodb';
import {
  getOrHydrate,
  invalidate,
  REDIS_KEYS,
  REDIS_TTL,
  writeThrough,
} from '../src/cache/redisCache';
import {
  AeroRedisClient,
  IRedisClient,
  RestTransportLike,
  setRedisClientForTesting,
  TcpTransportLike,
} from '../src/utils/redisClient';
import { closeConnection, getClient, getCollection, setMockClient } from '../src/utils/CloudDB';
import { assertPlainEmbed, createPlainEmbed } from '../src/utils/plainEmbed';
import {
  getPersistentButton,
  hasButtonHandler,
  registerButtonPrefix,
  savePersistentButton,
  stopButtonHandler,
  unregisterButton,
} from '../src/handlers/buttonHandler';

interface RedisCallLog {
  gets: string[];
  sets: { key: string; value: string; ttlSeconds?: number }[];
  dels: string[];
}

// builds an in-memory IRedisClient double so cache and button tests never hit live upstash
function createMockRedisClient(options?: {
  available?: boolean;
  failGet?: boolean;
  failSet?: boolean;
  failDel?: boolean;
  returnFalseOnSet?: boolean;
  initialEntries?: Record<string, string>;
}): { client: IRedisClient; store: Map<string, string>; calls: RedisCallLog } {
  const store = new Map<string, string>(Object.entries(options?.initialEntries ?? {}));
  const calls: RedisCallLog = { gets: [], sets: [], dels: [] };
  const available = options?.available ?? true;

  const client: IRedisClient = {
    async get(key: string): Promise<string | null> {
      calls.gets.push(key);
      if (options?.failGet === true) {
        throw new Error('simulated redis get failure');
      }
      return await Promise.resolve(store.get(key) ?? null);
    },
    async set(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
      calls.sets.push({ key, value, ttlSeconds });
      if (options?.failSet === true) {
        throw new Error('simulated redis set failure');
      }
      if (options?.returnFalseOnSet === true) {
        return await Promise.resolve(false);
      }
      store.set(key, value);
      return await Promise.resolve(true);
    },
    async del(key: string): Promise<boolean> {
      calls.dels.push(key);
      if (options?.failDel === true) {
        throw new Error('simulated redis del failure');
      }
      store.delete(key);
      return await Promise.resolve(true);
    },
    async mget(keys: string[]): Promise<(string | null)[]> {
      return await Promise.resolve(keys.map((k) => store.get(k) ?? null));
    },
    async incr(key: string): Promise<number | null> {
      const current = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(current));
      return await Promise.resolve(current);
    },
    async scanKeys(pattern: string): Promise<string[]> {
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      return await Promise.resolve(
        Array.from(store.keys()).filter((k) => k.startsWith(prefix)),
      );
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

  return { client, store, calls };
}

// creates a failing or succeeding tcp transport double for AeroRedisClient circuit breaker tests
function createMockTcpTransport(handlers?: {
  status?: string;
  onConnect?: () => Promise<void>;
  onGet?: (key: string) => Promise<string | null>;
  onSet?: (key: string, value: string) => Promise<unknown>;
  onPing?: () => Promise<string>;
}): TcpTransportLike {
  return {
    status: handlers?.status ?? 'ready',
    async connect(): Promise<void> {
      if (handlers?.onConnect !== undefined) {
        await handlers.onConnect();
        return;
      }
      await Promise.resolve();
    },
    async get(key: string): Promise<string | null> {
      if (handlers?.onGet !== undefined) {
        return await handlers.onGet(key);
      }
      return await Promise.resolve(null);
    },
    async set(key: string, value: string): Promise<unknown> {
      if (handlers?.onSet !== undefined) {
        return await handlers.onSet(key, value);
      }
      return await Promise.resolve('OK');
    },
    async del(): Promise<number> {
      return await Promise.resolve(1);
    },
    async mget(...keys: string[]): Promise<(string | null)[]> {
      return await Promise.resolve(keys.map(() => null));
    },
    async incr(): Promise<number> {
      return await Promise.resolve(1);
    },
    async expire(): Promise<number> {
      return await Promise.resolve(1);
    },
    async scan(): Promise<[string, string[]]> {
      return await Promise.resolve(['0', []]);
    },
    async ping(): Promise<string> {
      if (handlers?.onPing !== undefined) {
        return await handlers.onPing();
      }
      return await Promise.resolve('PONG');
    },
    async quit(): Promise<string> {
      return await Promise.resolve('OK');
    },
    disconnect(): void {
      // no-op for mock transport
    },
    on(): unknown {
      return undefined;
    },
  };
}

// creates an upstash rest transport double for AeroRedisClient fallback and circuit tests
function createMockRestTransport(handlers?: {
  onGet?: (key: string) => Promise<string | null>;
  onSet?: (key: string, value: string) => Promise<unknown>;
  onPing?: () => Promise<string>;
}): RestTransportLike {
  return {
    async get<TData = string>(key: string): Promise<TData | null> {
      if (handlers?.onGet !== undefined) {
        return (await handlers.onGet(key)) as TData | null;
      }
      return await Promise.resolve(null);
    },
    async set(key: string, value: string): Promise<unknown> {
      if (handlers?.onSet !== undefined) {
        return await handlers.onSet(key, value);
      }
      return await Promise.resolve('OK');
    },
    async del(): Promise<number> {
      return await Promise.resolve(1);
    },
    async mget<TData extends unknown[] = (string | null)[]>(...keys: string[]): Promise<TData> {
      return await Promise.resolve(keys.map(() => null) as unknown as TData);
    },
    async incr(): Promise<number> {
      return await Promise.resolve(1);
    },
    async expire(): Promise<number> {
      return await Promise.resolve(1);
    },
    async scan(): Promise<[string, string[]]> {
      return await Promise.resolve(['0', []]);
    },
    async ping(): Promise<string> {
      if (handlers?.onPing !== undefined) {
        return await handlers.onPing();
      }
      return await Promise.resolve('PONG');
    },
  };
}

void describe('Milestone 1: Foundation (Redis cache, CloudDB, env, plainEmbed, buttonHandler)', () => {
  const originalMongoUri = process.env.MONGODB_URI;
  const originalLegacyMongoUri = process.env.MONGO_URI;

  afterEach(async () => {
    // restore global test seams after every test case so suites stay isolated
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

    await Promise.resolve();
  });

  void it('verifies required .env keys for Redis and OpenRouter without exposing secrets', () => {
    const envPath = path.resolve(process.cwd(), '.env');
    assert.equal(fs.existsSync(envPath), true, '.env file must exist at workspace root');

    const parsed: Partial<Record<string, string>> = dotenv.parse(
      fs.readFileSync(envPath, 'utf8'),
    );

    const redisUrl = parsed.REDIS_URL ?? '';
    const restUrl = parsed.UPSTASH_REDIS_REST_URL ?? '';
    const restToken = parsed.UPSTASH_REDIS_REST_TOKEN ?? '';
    const openRouterKey = parsed.OPENROUTER_API_KEY ?? '';
    const primaryModel = parsed.OPENROUTER_PRIMARY_MODEL ?? '';
    const fallbackModels = parsed.OPENROUTER_FALLBACK_MODELS ?? '';

    assert.equal(redisUrl.length > 0, true, 'REDIS_URL must be non-empty');
    assert.equal(
      redisUrl.startsWith('rediss://') || redisUrl.startsWith('redis://'),
      true,
      'REDIS_URL must use redis:// or rediss:// scheme',
    );
    assert.equal(restUrl.startsWith('https://'), true, 'UPSTASH_REDIS_REST_URL must use https://');
    assert.equal(restToken.length > 0, true, 'UPSTASH_REDIS_REST_TOKEN must be non-empty');
    assert.equal(openRouterKey.startsWith('sk-or-'), true, 'OPENROUTER_API_KEY must be configured');
    assert.equal(
      primaryModel,
      'meta/muse-ember-1.1:free',
      'OPENROUTER_PRIMARY_MODEL must match spec',
    );
    assert.equal(fallbackModels.length > 0, true, 'OPENROUTER_FALLBACK_MODELS must be non-empty');
  });

  void it('getOrHydrate returns L1 hit without touching Redis or hydrateFn', async () => {
    const { client, calls } = createMockRedisClient();
    setRedisClientForTesting(client);

    interface PrefixConfig {
      prefix: string;
    }
    const key = REDIS_KEYS.prefix('guild-l1');
    const l1 = new Map<string, PrefixConfig>([[key, { prefix: '?' }]]);
    let hydrateCount = 0;

    const result = await getOrHydrate<PrefixConfig>(
      key,
      REDIS_TTL.PREFIX,
      async () => {
        hydrateCount += 1;
        return await Promise.resolve({ prefix: '!' });
      },
      l1,
    );

    assert.deepEqual(result, { prefix: '?' });
    assert.equal(calls.gets.length, 0);
    assert.equal(calls.sets.length, 0);
    assert.equal(hydrateCount, 0);
  });

  void it('getOrHydrate resolves Redis hit and skips hydrateFn (backing store counter remains 0)', async () => {
    const key = REDIS_KEYS.cfg('automod', 'guild-redis-hit');
    const expected = { enabled: true, maxMentions: 5 };
    const { client, calls } = createMockRedisClient({
      initialEntries: { [key]: JSON.stringify(expected) },
    });
    setRedisClientForTesting(client);

    const l1 = new Map<string, typeof expected>();
    let mongoLookupCount = 0;

    const result = await getOrHydrate<typeof expected>(
      key,
      REDIS_TTL.CONFIG,
      async () => {
        mongoLookupCount += 1;
        return await Promise.resolve({ enabled: false, maxMentions: 10 });
      },
      l1,
    );

    assert.deepEqual(result, expected);
    assert.deepEqual(calls.gets, [key]);
    assert.equal(mongoLookupCount, 0);
    assert.deepEqual(l1.get(key), expected);
  });

  void it('getOrHydrate hydrates on cold miss and populates Redis with TTL plus L1 cache', async () => {
    const key = REDIS_KEYS.guild('guild-cold');
    const hydratedDoc = { guildId: 'guild-cold', name: 'Aero Guild', hash: 'abc123' };
    const { client, store, calls } = createMockRedisClient();
    setRedisClientForTesting(client);

    const l1 = new Map<string, typeof hydratedDoc>();
    let hydrateCount = 0;

    const result = await getOrHydrate<typeof hydratedDoc>(
      key,
      REDIS_TTL.GUILD,
      async () => {
        hydrateCount += 1;
        return await Promise.resolve(hydratedDoc);
      },
      l1,
    );

    assert.deepEqual(result, hydratedDoc);
    assert.equal(hydrateCount, 1);
    assert.equal(calls.sets.length, 1);
    assert.equal(calls.sets[0]?.key, key);
    assert.equal(calls.sets[0]?.ttlSeconds, REDIS_TTL.GUILD);
    assert.equal(store.get(key), JSON.stringify(hydratedDoc));
    assert.deepEqual(l1.get(key), hydratedDoc);
  });

  void it('getOrHydrate degrades cleanly to hydrateFn when Redis throws or is unavailable', async () => {
    const key = REDIS_KEYS.afk('guild-1', 'user-1');
    const fallbackValue = { guildId: 'guild-1', userId: 'user-1', reason: 'brb' };

    const throwingRedis = createMockRedisClient({ failGet: true, failSet: true });
    setRedisClientForTesting(throwingRedis.client);

    const l1 = new Map<string, typeof fallbackValue>();
    const fromThrowing = await getOrHydrate<typeof fallbackValue>(
      key,
      REDIS_TTL.AFK,
      async () => await Promise.resolve(fallbackValue),
      l1,
    );
    assert.deepEqual(fromThrowing, fallbackValue);
    assert.deepEqual(l1.get(key), fallbackValue);

    const unavailableRedis = createMockRedisClient({ available: false });
    setRedisClientForTesting(unavailableRedis.client);
    const l1Second = new Map<string, typeof fallbackValue>();
    const fromUnavailable = await getOrHydrate<typeof fallbackValue>(
      key,
      REDIS_TTL.AFK,
      async () => await Promise.resolve(fallbackValue),
      l1Second,
    );
    assert.deepEqual(fromUnavailable, fallbackValue);
    assert.equal(unavailableRedis.calls.gets.length, 0);
  });

  void it('writeThrough updates L1, writes Redis, persists backing store, and handles Redis failure safely', async () => {
    const key = REDIS_KEYS.cfg('antispam', 'guild-wt');
    const payload = { enabled: true, maxMessages: 6 };
    const { client, store, calls } = createMockRedisClient();
    setRedisClientForTesting(client);

    const l1 = new Map<string, typeof payload>();
    const persisted: (typeof payload)[] = [];

    const ok = await writeThrough<typeof payload>(
      key,
      REDIS_TTL.CONFIG,
      payload,
      async (val) => {
        persisted.push(val);
        return await Promise.resolve(true);
      },
      l1,
    );

    assert.equal(ok, true);
    assert.deepEqual(l1.get(key), payload);
    assert.equal(store.get(key), JSON.stringify(payload));
    assert.equal(calls.sets[0]?.ttlSeconds, REDIS_TTL.CONFIG);
    assert.deepEqual(persisted, [payload]);

    // when redis throws during writeThrough, persistFn must still execute and dictate return status
    const failingRedis = createMockRedisClient({ failSet: true });
    setRedisClientForTesting(failingRedis.client);
    const nextPayload = { enabled: false, maxMessages: 10 };

    const persistTrue = await writeThrough<typeof nextPayload>(
      key,
      REDIS_TTL.CONFIG,
      nextPayload,
      async (val) => {
        persisted.push(val);
        return await Promise.resolve(true);
      },
      l1,
    );
    assert.equal(persistTrue, true);
    assert.equal(persisted.length, 2);

    const persistFalse = await writeThrough<typeof nextPayload>(
      key,
      REDIS_TTL.CONFIG,
      nextPayload,
      async () => await Promise.resolve(false),
      l1,
    );
    assert.equal(persistFalse, false);
  });

  void it('invalidate clears both L1 cache and Redis', async () => {
    const key = REDIS_KEYS.antiraidMain('guild-inv');
    const { client, store, calls } = createMockRedisClient({
      initialEntries: { [key]: JSON.stringify({ antiRaidEnabled: true }) },
    });
    setRedisClientForTesting(client);

    const l1 = new Map<string, { antiRaidEnabled: boolean }>([
      [key, { antiRaidEnabled: true }],
    ]);

    await invalidate(key, l1);

    assert.equal(l1.has(key), false);
    assert.equal(store.has(key), false);
    assert.deepEqual(calls.dels, [key]);
  });

  void it('AeroRedisClient falls back from TCP to REST and opens circuit breaker after consecutive errors', async () => {
    let tcpPingCalls = 0;
    let restPingCalls = 0;

    // first verify tcp failure falls back cleanly to upstash rest
    const fallbackClient = new AeroRedisClient({
      tcpClient: createMockTcpTransport({
        onPing: async () => {
          tcpPingCalls += 1;
          return await Promise.reject(new Error('tcp socket timeout'));
        },
      }),
      restClient: createMockRestTransport({
        onPing: async () => {
          restPingCalls += 1;
          return await Promise.resolve('PONG');
        },
      }),
      failureThreshold: 2,
      circuitCooldownMs: 50,
      tcpCooldownMs: 50,
    });

    const fallbackPong = await fallbackClient.ping();
    assert.equal(fallbackPong, true);
    assert.equal(tcpPingCalls, 1);
    assert.equal(restPingCalls, 1);
    assert.equal(fallbackClient.isAvailable(), true);

    // now verify consecutive dual-transport failures open circuit and short-circuit subsequent calls
    let failingTcpGets = 0;
    let failingRestGets = 0;

    const circuitClient = new AeroRedisClient({
      tcpClient: createMockTcpTransport({
        onGet: async () => {
          failingTcpGets += 1;
          return await Promise.reject(new Error('tcp unreachable'));
        },
      }),
      restClient: createMockRestTransport({
        onGet: async () => {
          failingRestGets += 1;
          return await Promise.reject(new Error('rest unreachable'));
        },
      }),
      failureThreshold: 2,
      circuitCooldownMs: 40,
      tcpCooldownMs: 40,
    });

    assert.equal(await circuitClient.get('k1'), null);
    assert.equal(circuitClient.isAvailable(), true);

    assert.equal(await circuitClient.get('k2'), null);
    assert.equal(circuitClient.isAvailable(), false, 'circuit must open after threshold failures');

    const tcpCountAtOpen = failingTcpGets;
    const restCountAtOpen = failingRestGets;

    // subsequent calls while circuit is open must short-circuit without hitting transports or throwing
    assert.equal(await circuitClient.get('k3'), null);
    assert.equal(await circuitClient.set('k3', 'v3', 10), false);
    assert.equal(await circuitClient.ping(), false);
    assert.equal(failingTcpGets, tcpCountAtOpen);
    assert.equal(failingRestGets, restCountAtOpen);

    // after cooldown elapses, circuit allows recovery probe
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(circuitClient.isAvailable(), true);
  });

  void it('CloudDB does not throw on import with unset env, validates lazily in getClient, and supports setMockClient', async () => {
    // verify fresh import of CloudDB with empty mongo env vars does not throw synchronously
    execFileSync(
      process.execPath,
      ['-e', "require('tsx/cjs'); require('./src/utils/CloudDB.ts');"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MONGODB_URI: '',
          MONGO_URI: '',
        },
        stdio: 'pipe',
      },
    );

    delete process.env.MONGODB_URI;
    delete process.env.MONGO_URI;
    setMockClient(null);

    await assert.rejects(
      async () => await getClient(),
      /MONGODB_URI or MONGO_URI must be set in environment/,
    );

    let closed = false;
    let requestedDbName: string | undefined;
    let requestedCollectionName: string | undefined;

    const fakeCollection = { collectionName: 'guild_configs' } as unknown as Collection;
    const fakeClient = {
      db(dbName?: string) {
        requestedDbName = dbName;
        return {
          collection(name: string) {
            requestedCollectionName = name;
            return fakeCollection;
          },
        };
      },
      async close(): Promise<void> {
        closed = true;
        await Promise.resolve();
      },
    } as unknown as MongoClient;

    setMockClient(fakeClient);

    const resolvedClient = await getClient();
    assert.equal(resolvedClient, fakeClient);

    const resolvedCol = await getCollection('guild_configs', 'aero_test');
    assert.equal(resolvedCol, fakeCollection);
    assert.equal(requestedDbName, 'aero_test');
    assert.equal(requestedCollectionName, 'guild_configs');

    await closeConnection();
    assert.equal(closed, true);
  });

  void it('plainEmbed creates monochrome embeds and buttonHandler routes prefix buttons via Redis', async () => {
    const embed = createPlainEmbed({
      title: 'System Status',
      description: 'Redis-first architecture operational.',
      fields: [{ name: 'Status', value: 'Enabled', inline: true }],
      footer: 'Aero',
      timestamp: true,
    });

    assert.equal(embed.data.color, undefined);
    assert.equal(assertPlainEmbed(embed), true);
    assert.equal(assertPlainEmbed({ title: 'Test', color: 0x00ff00 }), false);

    const { client, store } = createMockRedisClient();
    setRedisClientForTesting(client);

    const customId = 'automod:guild-1:user-1:toggle:master';
    registerButtonPrefix('automod:', async () => {
      await Promise.resolve();
    });

    assert.equal(hasButtonHandler(customId), true);

    const saved = await savePersistentButton({
      customId,
      type: 'automod_panel',
      guildId: 'guild-1',
      authorizedIds: ['user-1'],
      data: { action: 'toggle:master' },
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });

    assert.equal(saved, true);
    assert.equal(store.has(REDIS_KEYS.button(customId)), true);

    const loaded = await getPersistentButton(customId);
    assert.notEqual(loaded, null);
    if (loaded === null) {
      throw new Error('expected persisted button metadata to resolve');
    }
    assert.equal(loaded.type, 'automod_panel');
    assert.equal(loaded.guildId, 'guild-1');

    await unregisterButton(customId);
    assert.equal(store.has(REDIS_KEYS.button(customId)), false);
  });
});
