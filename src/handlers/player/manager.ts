import { Client } from 'discord.js';
import { LavalinkManager, LavalinkNode, Player } from 'lavalink-client';
import { logger } from '../../utils/logger';

// lavalink node configuration with v4 nodes supporting discord voice gateway and dave e2ee protocol
const NODES = [
  {
    id: 'Kasawa',
    host: 'lavalink-v4.triniumhost.com',
    port: 443,
    authorization: 'free',
    secure: true,
    retryAmount: 5,
    retryDelay: 3000,
  },
  {
    id: 'Jirayu',
    host: 'freelavalinkvinster.in',
    port: 443,
    authorization: 'youshallnotpass',
    secure: true,
    retryAmount: 5,
    retryDelay: 3000,
  },
  {
    id: 'lavalink-backup-2',
    host: 'lavalinkv4.serenetia.com',
    port: 443,
    authorization: 'https://seretia.link/discord',
    secure: true,
    retryAmount: 5,
    retryDelay: 3000,
  },
  {
    id: 'MilloHost',
    host: 'lava-v4.millohost.my.id',
    port: 443,
    authorization: 'https://discord.gg/mjS5J2K3ep',
    secure: true,
    retryAmount: 5,
    retryDelay: 3000,
  },
];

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

// triggers node.connect() and logs synchronous reconnect errors cleanly
function safeReconnectNode(node: LavalinkNode, contextLabel: string): void {
  try {
    node.connect();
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
    nodes: NODES,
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
      logger.info(`[Lavalink] node "${node.id}" connected`);
    })
    .on('disconnect', (node, reason) => {
      const reasonText =
        typeof reason === 'object' && 'reason' in reason
          ? (reason.reason ?? 'unknown')
          : 'unknown';
      logger.warn(`[Lavalink] node "${node.id}" disconnected: ${reasonText}`);

      client.lavalinkReconnectAttempts ??= {};
      const attempts = (client.lavalinkReconnectAttempts[node.id] ?? 0) + 1;
      client.lavalinkReconnectAttempts[node.id] = attempts;

      if (attempts > 5) {
        logger.warn(
          `[Lavalink] node "${node.id}" failed ${String(attempts)}x, scheduling manual reconnect`,
        );
        const timer = setTimeout(() => {
          safeReconnectNode(node, 'manual-backoff');
        }, 5000);
        timer.unref();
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

// creates or returns an existing lavalink player for a guild
async function createPlayer(
  client: LavalinkClientExtensions,
  guildId: string,
  voiceChannelId: string,
  textChannelId: string,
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

    const node = getNode(client);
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

export { initializeManager, getNode, createPlayer, getPlayer, NODES };
export default {
  initializeManager,
  getNode,
  createPlayer,
  getPlayer,
  NODES,
};
