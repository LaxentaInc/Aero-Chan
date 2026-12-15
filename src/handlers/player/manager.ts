import { Client } from 'discord.js';
import { LavalinkManager, LavalinkNode, Player } from 'lavalink-client';
import { logger } from '../../utils/logger';
import { isLocalLavalinkActive } from './localLavalink';

// builds lavalink node list at init time so LocalLavalink is only registered when actually active
function buildNodes() {
  return [
    ...(process.env.ENABLE_LOCAL_LAVALINK === 'true' && isLocalLavalinkActive()
      ? [
          {
            id: 'LocalLavalink',
            host: '127.0.0.1',
            port: 2333,
            authorization: process.env.LOCAL_LAVALINK_PASSWORD || 'aero-local-lava',
            secure: false,
            retryAmount: 1,
            retryDelay: 60000,
          },
        ]
      : []),
    {
      id: 'Jirayu',
      host: 'freelavalinkvinster.in',
      port: 443,
      authorization: 'youshallnotpass',
      secure: true,
      retryAmount: 2,
      retryDelay: 30000,
    },
    {
      id: 'Kasawa',
      host: 'lavalink-v4.triniumhost.com',
      port: 443,
      authorization: 'free',
      secure: true,
      retryAmount: 2,
      retryDelay: 30000,
    },
        {
      id: 'lavalinkv4.serenetia.com',
      host: 'lavalinkv4.serenetia.com',
      port: 443,
      authorization: 'https://seretia.link/discord',
      secure: true,
      retryAmount: 2,
      retryDelay: 30000,
    },
        {
      id: 'trinium',
      host: 'nodelink-02.triniumhost.com',
      port: 443,
      authorization: 'youshallnotpass',
      secure: true,
      retryAmount: 2,
      retryDelay: 30000,
    },
            {
      id: 'lavalink.naig.me',
      host: 'lavalink.naig.me',
      port: 443,
      authorization: 'naig1229',
      secure: true,
      retryAmount: 2,
      retryDelay: 30000,
    },
            {
      id: 'freelavalinkvinster.in',
      host: 'freelavalinkvinster.in',
      port: 443,
      authorization: 'trinium',
      secure: true,
      retryAmount: 2,
      retryDelay: 30000,
    },
    {
      id: 'MilloHost',
      host: 'lava-v4.millohost.my.id',
      port: 443,
      authorization: 'https://discord.gg/mjS5J2K3ep',
      secure: true,
      retryAmount: 2,
      retryDelay: 30000,
    },
  ];
}

interface VoiceGatewayPacket {
  t?: string;
  d?: {
    guild_id?: string;
    user_id?: string;
  };
}

interface PendingVoiceUpdateEntry {
  packet: VoiceGatewayPacket;
  receivedAt: number;
}

export interface LavalinkClientExtensions extends Client {
  lavalink?: LavalinkManager;
  lavalinkReconnectAttempts?: Record<string, number>;
}

const VOICE_BUFFER_TTL_MS = 60_000;
const VOICE_BUFFER_MAX_SIZE = 200;

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
const rateLimitedUntil = new Map<string, number>();

// triggers node.connect() and catches both synchronous throws and async open/fetchInfo rejections
function safeReconnectNode(node: LavalinkNode, contextLabel: string): void {
  if (node.connected) {
    return;
  }
  const cooldownExpiry = rateLimitedUntil.get(node.id);
  if (cooldownExpiry !== undefined && Date.now() < cooldownExpiry) {
    return;
  }

  try {
    void Promise.resolve(node.connect()).catch((err: unknown) => {
      logger.warn(
        `[Lavalink] ${contextLabel} async connect failed for node "${node.id}": ${formatErrorMessage(err)}`,
      );
    });
  } catch (err: unknown) {
    logger.error(
      `[Lavalink] ${contextLabel} threw synchronously for node "${node.id}": ${formatErrorMessage(err)}`,
    );
  }
}

// initializes LavalinkManager, attaches node health monitoring, and bridges raw voice gateway packets
function initializeManager(client: LavalinkClientExtensions): LavalinkManager {
  const clientId = client.user?.id ?? 'temp';
  const clientUsername = client.user?.username ?? 'Aero';

  const manager = new LavalinkManager({
    nodes: buildNodes(),
    sendToShard: (guildId, payload) => {
      const guild = client.guilds.cache.get(guildId);
      if (guild?.shard !== undefined) {
        guild.shard.send(payload);
      }
    },
    client: {
      id: clientId,
      username: clientUsername,
    },
    autoSkip: true,
    playerOptions: {
      clientBasedPositionUpdateInterval: 100,
      defaultSearchPlatform: 'spotify',
      volumeDecrementer: 0.75,
      onDisconnect: {
        autoReconnect: true,
        destroyPlayer: false,
      },
      onEmptyQueue: {
        destroyAfterMs: 30_000,
        autoPlayFunction: async (player, lastTrack) => {
          if (player.getData('autoplay') !== true) {
            return;
          }
          const sourceName = lastTrack.info.sourceName;
          if (sourceName === 'spotify' || sourceName === 'youtube') {
            try {
              const query = `${sourceName === 'spotify' ? 'sprec' : 'ytrec'}:${lastTrack.info.identifier}`;
              const res = await player.search({ query }, lastTrack.requester);
              if (res.tracks.length > 0) {
                await player.queue.add(res.tracks[0]);
                await player.play();
              }
            } catch (err: unknown) {
              logger.error(
                `[Lavalink] autoplay search failed for guild ${player.guildId}: ${formatErrorMessage(err)}`,
              );
            }
          }
        },
      },
      useUnresolvedData: true,
    },
    queueOptions: {
      maxPreviousTracks: 25,
    },
  });

  client.lavalink = manager;

  manager.nodeManager
    .on('connect', (node) => {
      if (client.lavalinkReconnectAttempts !== undefined) {
        client.lavalinkReconnectAttempts[node.id] = 0;
      }
      rateLimitedUntil.delete(node.id);
      const pending = reconnectTimers.get(node.id);
      if (pending !== undefined) {
        clearTimeout(pending);
        reconnectTimers.delete(node.id);
      }
      logger.info(`[Lavalink] node "${node.id}" connected`);
    })
    .on('disconnect', (node, reason) => {
      const reasonText =
        typeof reason === 'object' && 'reason' in reason
          ? String(reason.reason ?? 'unknown')
          : 'unknown';
      logger.warn(`[Lavalink] node "${node.id}" disconnected: ${reasonText}`);

      client.lavalinkReconnectAttempts ??= {};
      const attempts = (client.lavalinkReconnectAttempts[node.id] ?? 0) + 1;
      client.lavalinkReconnectAttempts[node.id] = attempts;

      const isRateLimited = reasonText.toLowerCase().includes('too many websocket connections');
      if (isRateLimited) {
        const cooldownMs = 5 * 60 * 1000;
        rateLimitedUntil.set(node.id, Date.now() + cooldownMs);
        logger.warn(
          `[Lavalink] node "${node.id}" rate-limited; pausing manual reconnects for 5 minutes`,
        );
      }

      if (attempts > 5 && !reconnectTimers.has(node.id)) {
        const backoffMs = isRateLimited
          ? 5 * 60 * 1000
          : Math.min(300_000, 15_000 * Math.pow(2, Math.min(attempts - 6, 4)));
        logger.warn(
          `[Lavalink] node "${node.id}" failed ${String(attempts)}x, scheduling backoff reconnect in ${String(Math.round(backoffMs / 1000))}s`,
        );
        const timer = setTimeout(() => {
          reconnectTimers.delete(node.id);
          safeReconnectNode(node, 'manual-backoff');
        }, backoffMs);
        timer.unref();
        reconnectTimers.set(node.id, timer);
      }
    })
    .on('error', (node, error) => {
      logger.error(`[Lavalink] node "${node.id}" error: ${error.message}`);
    })
    .on('reconnecting', (node) => {
      logger.info(`[Lavalink] node "${node.id}" reconnecting...`);
    });

  try {
    void Promise.resolve(
      manager.init({
        id: clientId,
        username: clientUsername,
      }),
    ).catch((initErr: unknown) => {
      logger.error(`[Lavalink] manager.init failed: ${formatErrorMessage(initErr)}`);
    });
    logger.info('[Lavalink] LavalinkManager initialized');
  } catch (err: unknown) {
    logger.error(`[Lavalink] synchronous manager.init error: ${formatErrorMessage(err)}`);
  }

  // periodic node health check every 5 minutes
  const healthCheckInterval = setInterval(() => {
    const nodes = Array.from(manager.nodeManager.nodes.values());
    let connected = 0;
    let disconnected = 0;

    for (const node of nodes) {
      if (node.connected) {
        connected += 1;
      } else {
        disconnected += 1;
        logger.warn(`[Lavalink] health check: node "${node.id}" disconnected, reconnecting`);
        safeReconnectNode(node, 'health-check');
      }
    }

    if (connected === 0 && disconnected > 0) {
      logger.error('[Lavalink] all nodes disconnected; triggering emergency reconnect');
      for (const node of nodes) {
        const timer = setTimeout(() => {
          safeReconnectNode(node, 'emergency');
        }, 1000);
        timer.unref();
      }
    }
  }, 5 * 60 * 1000);
  healthCheckInterval.unref();

  client.on('shardDisconnect', () => {
    clearInterval(healthCheckInterval);
    logger.info('[Lavalink] health check stopped on shardDisconnect');
  });

  // bounded buffer for voice_server_update packets arriving before voice_state_update
  const pendingVoiceServerUpdates = new Map<string, PendingVoiceUpdateEntry>();

  client.on('raw', (rawPacket: unknown) => {
    const packet = rawPacket as VoiceGatewayPacket;
    if (packet.t !== 'VOICE_STATE_UPDATE' && packet.t !== 'VOICE_SERVER_UPDATE') {
      return;
    }

    void (async () => {
      try {
        const guildId = packet.d?.guild_id;
        if (packet.t === 'VOICE_SERVER_UPDATE' && guildId !== undefined) {
          // evict expired entries to keep voice handshake buffer bounded
          const now = Date.now();
          if (pendingVoiceServerUpdates.size >= VOICE_BUFFER_MAX_SIZE) {
            for (const [k, entry] of pendingVoiceServerUpdates.entries()) {
              if (now - entry.receivedAt > VOICE_BUFFER_TTL_MS) {
                pendingVoiceServerUpdates.delete(k);
              }
            }
            if (pendingVoiceServerUpdates.size >= VOICE_BUFFER_MAX_SIZE) {
              const oldestKey = pendingVoiceServerUpdates.keys().next().value;
              if (oldestKey !== undefined) {
                pendingVoiceServerUpdates.delete(oldestKey);
              }
            }
          }
          pendingVoiceServerUpdates.set(guildId, { packet, receivedAt: now });
        }

        await manager.sendRawData(
          rawPacket as Parameters<LavalinkManager['sendRawData']>[0],
        );

        if (
          packet.t === 'VOICE_STATE_UPDATE' &&
          guildId !== undefined &&
          packet.d?.user_id === client.user?.id
        ) {
          const pending = pendingVoiceServerUpdates.get(guildId);
          if (pending !== undefined) {
            await manager.sendRawData(
              pending.packet as Parameters<LavalinkManager['sendRawData']>[0],
            );
            pendingVoiceServerUpdates.delete(guildId);
          }
        }
      } catch (err: unknown) {
        logger.error(`[Lavalink] voice handshake error: ${formatErrorMessage(err)}`);
      }
    })();
  });

  return manager;
}

// selects the healthiest connected lavalink node available
function getNode(client: LavalinkClientExtensions): LavalinkNode | null {
  const manager = client.lavalink;
  if (manager === undefined) {
    return null;
  }
  const nodeManager = manager.nodeManager;

  const nodesList = Array.from(nodeManager.nodes.values());
  const fullyConnected = nodesList.filter((n) => n.connected && n.info !== null);
  if (fullyConnected.length > 0) {
    return fullyConnected[0];
  }

  const leastUsed = nodeManager.leastUsedNodes('calls');
  if (leastUsed.length > 0) {
    return leastUsed[0];
  }

  const connected = nodesList.filter((n) => n.connected);
  if (connected.length > 0) {
    return connected[0];
  }

  logger.warn('[Lavalink] no connected nodes available');
  return null;
}

// creates or returns an existing lavalink player for a guild (preferring the node that resolved the track)
async function createPlayer(
  client: LavalinkClientExtensions,
  guildId: string,
  voiceChannelId: string,
  textChannelId: string,
  preferredNodeId?: string,
): Promise<Player> {
  const manager = client.lavalink;
  if (manager === undefined) {
    throw new Error('LavalinkManager is not initialized');
  }

  try {
    const existing = manager.getPlayer(guildId);
    if (existing !== undefined) {
      return existing;
    }

    const preferredNode =
      typeof preferredNodeId === 'string' && preferredNodeId.length > 0
        ? manager.nodeManager.nodes.get(preferredNodeId)
        : undefined;
    const node =
      preferredNode !== undefined && preferredNode.connected
        ? preferredNode
        : getNode(client);
    const player = manager.createPlayer({
      guildId,
      voiceChannelId,
      textChannelId,
      selfDeaf: true,
      selfMute: false,
      volume: 100,
      node: node?.id,
    });
    await player.connect();

    const extendedPlayer = player as Player & {
      loop?: string;
      skipInProgress?: boolean;
    };
    extendedPlayer.loop = 'off';
    extendedPlayer.skipInProgress = false;

    logger.info(
      `[Lavalink] player created for guild ${guildId} on node ${node?.id ?? 'default'}`,
    );
    return player;
  } catch (error: unknown) {
    logger.error(
      `[Lavalink] failed to create player for guild ${guildId}: ${formatErrorMessage(error)}`,
    );
    throw error;
  }
}

// retrieves an active lavalink player for a guild if present
function getPlayer(
  client: LavalinkClientExtensions,
  guildId: string,
): Player | undefined {
  return client.lavalink?.getPlayer(guildId);
}

export { initializeManager, getNode, createPlayer, getPlayer, buildNodes };
export default {
  initializeManager,
  getNode,
  createPlayer,
  getPlayer,
  buildNodes,
};
