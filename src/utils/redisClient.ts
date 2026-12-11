import Redis, { RedisOptions } from 'ioredis';
import { Redis as UpstashRedis } from '@upstash/redis';
import { logger } from './logger';

// unified redis client contract shared by cache helpers, handlers, and test mocks
export interface IRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<boolean>;
  del(key: string): Promise<boolean>;
  mget(keys: string[]): Promise<(string | null)[]>;
  incr(key: string, ttlSeconds?: number): Promise<number | null>;
  scanKeys(pattern: string): Promise<string[]>;
  ping(): Promise<boolean>;
  isAvailable(): boolean;
  close(): Promise<void>;
}

// minimal structural interface for the tcp client so tests can inject doubles without casting to any
export interface TcpTransportLike {
  status: string;
  connect(): Promise<void>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  scan(
    cursor: string | number,
    ...args: (string | number)[]
  ): Promise<[string, string[]]>;
  ping(): Promise<string>;
  quit(): Promise<string>;
  disconnect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

// minimal structural interface for the upstash rest client
export interface RestTransportLike {
  get<TData = string>(key: string): Promise<TData | null>;
  set(key: string, value: string, opts?: { ex?: number }): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  mget<TData extends unknown[] = (string | null)[]>(...keys: string[]): Promise<TData>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  scan(
    cursor: string | number,
    opts?: { match?: string; count?: number },
  ): Promise<[string, string[]]>;
  ping(): Promise<string>;
}

export interface AeroRedisClientOptions {
  redisUrl?: string;
  restUrl?: string;
  restToken?: string;
  circuitCooldownMs?: number;
  failureThreshold?: number;
  tcpCooldownMs?: number;
  tcpClient?: TcpTransportLike | null;
  restClient?: RestTransportLike | null;
}

const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
const DEFAULT_TCP_COOLDOWN_MS = 60_000;
const DEFAULT_FAILURE_THRESHOLD = 2;

// formats unknown caught errors safely without losing context
function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// dual-transport redis client: ioredis tcp primary with upstash rest fallback and 30s circuit breaker
export class AeroRedisClient implements IRedisClient {
  private tcpClient: TcpTransportLike | null = null;
  private restClient: RestTransportLike | null = null;
  private readonly circuitCooldownMs: number;
  private readonly tcpCooldownMs: number;
  private readonly failureThreshold: number;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private tcpCooldownUntil = 0;
  private circuitWarned = false;
  private missingConfigWarned = false;
  private connectPromise: Promise<TcpTransportLike | null> | null = null;

  constructor(options: AeroRedisClientOptions = {}) {
    this.circuitCooldownMs = options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.tcpCooldownMs = options.tcpCooldownMs ?? DEFAULT_TCP_COOLDOWN_MS;
    this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;

    if (options.tcpClient !== undefined) {
      this.tcpClient = options.tcpClient;
    } else {
      const redisUrl = options.redisUrl ?? process.env.REDIS_URL;
      if (typeof redisUrl === 'string' && redisUrl.trim().length > 0) {
        this.tcpClient = this.createTcpClient(redisUrl.trim());
      }
    }

    if (options.restClient !== undefined) {
      this.restClient = options.restClient;
    } else {
      const restUrl = options.restUrl ?? process.env.UPSTASH_REDIS_REST_URL;
      const restToken = options.restToken ?? process.env.UPSTASH_REDIS_REST_TOKEN;
      if (
        typeof restUrl === 'string' &&
        restUrl.trim().length > 0 &&
        typeof restToken === 'string' &&
        restToken.trim().length > 0
      ) {
        this.restClient = new UpstashRedis({
          url: restUrl.trim(),
          token: restToken.trim(),
          automaticDeserialization: false,
        });
      }
    }
  }

  private createTcpClient(redisUrl: string): TcpTransportLike {
    const isTls = redisUrl.startsWith('rediss://');
    const ioredisOptions: RedisOptions = {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      commandTimeout: 1000,
      retryStrategy: () => null,
      ...(isTls ? { tls: {} } : {}),
    };

    const client = new Redis(redisUrl, ioredisOptions);
    client.on('error', (err: Error) => {
      logger.warn(`[Redis:TCP] socket error: ${err.message}`);
    });
    return client as unknown as TcpTransportLike;
  }

  public isAvailable(): boolean {
    if (this.tcpClient === null && this.restClient === null) {
      if (!this.missingConfigWarned) {
        this.missingConfigWarned = true;
        logger.warn('[Redis] no REDIS_URL or UPSTASH_REDIS_REST_URL configured; operating in degraded mode');
      }
      return false;
    }

    const now = Date.now();
    if (this.circuitOpenUntil > now) {
      return false;
    }
    return true;
  }

  private canUseTcp(): boolean {
    return this.tcpClient !== null && Date.now() >= this.tcpCooldownUntil;
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.circuitWarned = false;
  }

  private recordTransportFailure(operation: string, error: unknown): void {
    this.consecutiveFailures += 1;
    logger.error(
      `[Redis] operation "${operation}" failed across transports (attempt ${String(this.consecutiveFailures)}): ${formatErrorMessage(error)}`,
    );

    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitOpenUntil = Date.now() + this.circuitCooldownMs;
      if (!this.circuitWarned) {
        this.circuitWarned = true;
        logger.warn(
          `[Redis] circuit breaker opened for ${String(this.circuitCooldownMs)}ms after ${String(this.consecutiveFailures)} consecutive transport errors`,
        );
      }
    }
  }

  private async ensureTcpReady(): Promise<TcpTransportLike | null> {
    if (!this.canUseTcp() || this.tcpClient === null) {
      return null;
    }
    if (this.tcpClient.status === 'ready') {
      return this.tcpClient;
    }
    // share a single in-flight handshake so concurrent startup calls do not write while connecting
    if (this.connectPromise !== null) {
      return this.connectPromise;
    }
    if (this.tcpClient.status === 'wait') {
      const tcp = this.tcpClient;
      this.connectPromise = (async () => {
        try {
          await tcp.connect();
          return tcp.status === 'ready' ? tcp : null;
        } catch (error: unknown) {
          this.tcpCooldownUntil = Date.now() + this.tcpCooldownMs;
          logger.warn(
            `[Redis:TCP] connect failed, falling back to REST for ${String(this.tcpCooldownMs)}ms: ${formatErrorMessage(error)}`,
          );
          return null;
        } finally {
          this.connectPromise = null;
        }
      })();
      return this.connectPromise;
    }
    if (this.tcpClient.status === 'end' || this.tcpClient.status === 'close') {
      this.tcpCooldownUntil = Date.now() + this.tcpCooldownMs;
      return null;
    }
    // status is connecting/connect/reconnecting without our promise; use rest for this call without benching tcp
    return null;
  }

  private async executeWithFallback<T>(
    operation: string,
    fallbackValue: T,
    tcpFn: (tcp: TcpTransportLike) => Promise<T>,
    restFn: (rest: RestTransportLike) => Promise<T>,
  ): Promise<T> {
    if (!this.isAvailable()) {
      return fallbackValue;
    }

    let lastError: unknown = null;
    const tcp = await this.ensureTcpReady();
    if (tcp !== null) {
      try {
        const result = await tcpFn(tcp);
        this.recordSuccess();
        return result;
      } catch (error: unknown) {
        lastError = error;
        this.tcpCooldownUntil = Date.now() + this.tcpCooldownMs;
        logger.warn(
          `[Redis:TCP] ${operation} failed (${formatErrorMessage(error)}), trying REST fallback`,
        );
      }
    }

    if (this.restClient !== null) {
      try {
        const result = await restFn(this.restClient);
        this.recordSuccess();
        return result;
      } catch (error: unknown) {
        lastError = error;
      }
    }

    if (lastError !== null) {
      this.recordTransportFailure(operation, lastError);
    }
    return fallbackValue;
  }

  public async get(key: string): Promise<string | null> {
    return this.executeWithFallback<string | null>(
      'get',
      null,
      async (tcp) => tcp.get(key),
      async (rest) => {
        const raw = await rest.get<unknown>(key);
        if (raw === null || raw === undefined) return null;
        return typeof raw === 'string' ? raw : JSON.stringify(raw);
      },
    );
  }

  public async set(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
    return this.executeWithFallback<boolean>(
      'set',
      false,
      async (tcp) => {
        if (ttlSeconds !== undefined && ttlSeconds > 0) {
          await tcp.set(key, value, 'EX', Math.ceil(ttlSeconds));
        } else {
          await tcp.set(key, value);
        }
        return true;
      },
      async (rest) => {
        if (ttlSeconds !== undefined && ttlSeconds > 0) {
          await rest.set(key, value, { ex: Math.ceil(ttlSeconds) });
        } else {
          await rest.set(key, value);
        }
        return true;
      },
    );
  }

  public async del(key: string): Promise<boolean> {
    return this.executeWithFallback<boolean>(
      'del',
      false,
      async (tcp) => {
        await tcp.del(key);
        return true;
      },
      async (rest) => {
        await rest.del(key);
        return true;
      },
    );
  }

  public async mget(keys: string[]): Promise<(string | null)[]> {
    if (keys.length === 0) return [];
    const empty = keys.map(() => null);
    return this.executeWithFallback<(string | null)[]>(
      'mget',
      empty,
      async (tcp) => tcp.mget(...keys),
      async (rest) => {
        const values = await rest.mget<unknown[]>(...keys);
        return values.map((val) => {
          if (val === null || val === undefined) return null;
          return typeof val === 'string' ? val : JSON.stringify(val);
        });
      },
    );
  }

  public async incr(key: string, ttlSeconds?: number): Promise<number | null> {
    return this.executeWithFallback<number | null>(
      'incr',
      null,
      async (tcp) => {
        const count = await tcp.incr(key);
        if (count === 1 && ttlSeconds !== undefined && ttlSeconds > 0) {
          await tcp.expire(key, Math.ceil(ttlSeconds));
        }
        return count;
      },
      async (rest) => {
        const count = await rest.incr(key);
        if (count === 1 && ttlSeconds !== undefined && ttlSeconds > 0) {
          await rest.expire(key, Math.ceil(ttlSeconds));
        }
        return count;
      },
    );
  }

  public async scanKeys(pattern: string): Promise<string[]> {
    return this.executeWithFallback<string[]>(
      'scanKeys',
      [],
      async (tcp) => {
        const found: string[] = [];
        let cursor = '0';
        do {
          const [nextCursor, batch] = await tcp.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
          found.push(...batch);
          cursor = nextCursor;
        } while (cursor !== '0');
        return found;
      },
      async (rest) => {
        const found: string[] = [];
        let cursor = '0';
        do {
          const [nextCursor, batch] = await rest.scan(cursor, { match: pattern, count: 100 });
          found.push(...batch);
          cursor = nextCursor;
        } while (cursor !== '0');
        return found;
      },
    );
  }

  public async ping(): Promise<boolean> {
    return this.executeWithFallback<boolean>(
      'ping',
      false,
      async (tcp) => {
        const res = await tcp.ping();
        return res.toUpperCase() === 'PONG';
      },
      async (rest) => {
        const res = await rest.ping();
        return res.toUpperCase() === 'PONG';
      },
    );
  }

  public async close(): Promise<void> {
    if (this.tcpClient !== null) {
      try {
        if (this.tcpClient.status === 'ready' || this.tcpClient.status === 'connecting') {
          await this.tcpClient.quit();
        } else {
          this.tcpClient.disconnect();
        }
      } catch (error: unknown) {
        logger.warn(`[Redis:TCP] error during close: ${formatErrorMessage(error)}`);
        this.tcpClient.disconnect();
      }
    }
  }
}

let activeRedisClient: IRedisClient | null = null;

// returns the active singleton redis client, instantiating AeroRedisClient lazily on first use
export function getRedisClient(): IRedisClient {
  activeRedisClient ??= new AeroRedisClient();
  return activeRedisClient;
}

// injects a mock or custom IRedisClient for deterministic unit testing
export function setRedisClientForTesting(client: IRedisClient | null): void {
  activeRedisClient = client;
}

// closes and resets the active redis client during graceful bot shutdown or test teardown
export async function resetRedisClient(): Promise<void> {
  if (activeRedisClient !== null) {
    await activeRedisClient.close();
    activeRedisClient = null;
  }
}
