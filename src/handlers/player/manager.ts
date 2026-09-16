import { LavalinkManager } from "lavalink-client";
// lavalink node configuration with verified v4 nodes supporting discord voice gateway and dave e2ee protocol
const NODES = [{
  id: 'Kasawa',
  host: 'lava2.kasawa.pro',
  port: 2334,
  authorization: 'youshallnotpass',
  secure: false,
  retryAmount: 5,
  retryDelay: 3000
}, {
  id: 'Jirayu',
  host: 'lavalink.jirayu.net',
  port: 13592,
  authorization: 'youshallnotpass',
  secure: false,
  retryAmount: 5,
  retryDelay: 3000
}, {
  id: 'lavalink-backup-2',
  host: 'lavalinkv4.serenetia.com',
  port: 443,
  authorization: 'https://seretia.link/discord',
  secure: true,
  retryAmount: 5,
  retryDelay: 3000
}, {
  id: 'MilloHost',
  host: 'lava-v4.millohost.my.id',
  port: 443,
  authorization: 'https://discord.gg/mjS5J2K3ep',
  secure: true,
  retryAmount: 5,
  retryDelay: 3000
}];

/**
 * Initialize LavalinkManager and attach to client
 */
function initializeManager(client: any) {
  client.lavalink = new LavalinkManager({
    nodes: NODES,
    sendToShard: (guildId: any, payload: any) => {
      const guild = client.guilds.cache.get(guildId) as any;
      if (guild) guild.shard.send(payload);
    },
    client: {
      id: client.user?.id || 'temp',
      username: client.user?.username || 'Bot'
    },
    autoSkip: true,
    playerOptions: {
      clientBasedPositionUpdateInterval: 100,
      defaultSearchPlatform: 'spotify',
      volumeDecrementer: 0.75,
      onDisconnect: {
        autoReconnect: true,
        destroyPlayer: false
      },
      onEmptyQueue: {
        destroyAfterMs: 30_000,
        autoPlayFunction: async (player: any, lastTrack: any) => {
          if (!player.get("autoplay")) return;
          if (lastTrack.sourceName === "spotify" || lastTrack.sourceName === "youtube") {
            try {
              const query = `${lastTrack.sourceName === 'spotify' ? 'sprec' : 'ytrec'}:${lastTrack.identifier || lastTrack.info?.identifier}`;
              const res = await player.search({ query }, lastTrack.requester);
              if (res.tracks.length) {
                player.queue.add(res.tracks[0]);
                await player.play();
              }
            } catch (e) {
              console.error("Autoplay search error:", e);
            }
          }
        }
      },
      useUnresolvedData: true
    },
    queueOptions: {
      maxPreviousTracks: 25
    }
  });

  // Node event handlers
  client.lavalink.nodeManager.on('connect', (node: any) => {
    console.log(`✅ Lavalink Node "${node.id}" connected!`);
  }).on('disconnect', (node: any, reason: any) => {
    console.log(`⚠️ Lavalink Node "${node.id}" disconnected: ${reason.reason || reason}`);
    console.log(`   Will attempt automatic reconnection...`);

    // Track reconnection attempts
    if (!client.lavalinkReconnectAttempts) client.lavalinkReconnectAttempts = {};
    client.lavalinkReconnectAttempts[node.id] = (client.lavalinkReconnectAttempts[node.id] || 0) + 1;

    // Manual reconnect after multiple failures
    if (client.lavalinkReconnectAttempts[node.id] > 5) {
      console.log(`   ⚠️ Node "${node.id}" failed ${client.lavalinkReconnectAttempts[node.id]}x, manual reconnect...`);
      setTimeout(() => {
        try {
          node.connect();
        } catch (e: any) { }
      }, 5000);
    }
  }).on('error', (node: any, error: any) => {
    console.error(`❌ Lavalink Node "${node.id}" error:`, error.message);
    console.log(`   Node will auto-reconnect if disconnected`);
  }).on('reconnecting', (node: any) => {
    console.log(`Lavalink Node "${node.id}" reconnecting...`);
  });

  // initialize immediately since this is called from the ready handler
  // (clientReady has already fired by this point)
  client.lavalink.init({
    id: client.user.id,
    username: client.user.username
  });
  console.log('✅ LavalinkManager initialized');

  // start health check - every 5 minutes
  const healthCheckInterval = setInterval(() => {
    const nodes = [...(client.lavalink.nodeManager.nodes?.values() || [])];
    let connected = 0,
      disconnected = 0;
    nodes.forEach((node: any) => {
      if (node.connected) {
        connected++;
      } else {
        disconnected++;
        console.log(`   ⚠️ Health check: Node "${node.id}" disconnected, reconnecting...`);
        try {
          node.connect();
        } catch (e: any) { }
      }
    });
    if (connected === 0 && disconnected > 0) {
      console.error(`⚠️ CRITICAL: All nodes disconnected! Emergency reconnect...`);
      nodes.forEach((n: any) => setTimeout(() => {
        try {
          n.connect();
        } catch (e: any) { }
      }, 1000));
    }
  }, 5 * 60 * 1000); // 5min

  console.log('Lavalink health check started (5min interval)');

  // Cleanup on shutdown
  client.on('shardDisconnect', () => {
    if (healthCheckInterval) {
      clearInterval(healthCheckInterval);
      console.log('Lavalink health check stopped');
    }
  });

  // map to buffer pending voice server update payloads when discord sends them before voice state update
  const pendingVoiceServerUpdates = new Map<string, any>();

  // handle raw voice gateway events from discord and synchronize them with lavalink
  client.on('raw', async (d: any) => {
    if (!['VOICE_STATE_UPDATE', 'VOICE_SERVER_UPDATE'].includes(d.t)) return;

    try {
      // cache the voice_server_update packet so if session id is missing, we replay it once voice_state_update arrives
      if (d.t === 'VOICE_SERVER_UPDATE' && d.d?.guild_id) {
        pendingVoiceServerUpdates.set(d.d.guild_id, d);
      }

      await client.lavalink.sendRawData(d);

      // when voice_state_update arrives for our bot user, replay buffered voice_server_update to guarantee handshake completion
      if (d.t === 'VOICE_STATE_UPDATE' && d.d?.guild_id && d.d?.user_id === client.user?.id) {
        const pending = pendingVoiceServerUpdates.get(d.d.guild_id);
        if (pending) {
          await client.lavalink.sendRawData(pending);
          pendingVoiceServerUpdates.delete(d.d.guild_id);
        }
      }
    } catch (err: any) {
      // intercept socket or timeout exceptions during voice gateway authentication to prevent unhandled rejections
      console.error('[lavalink voice handshake error]:', err?.message || err);
    }
  });
  return client.lavalink;
}

/**
 * Get a connected Lavalink node
 */
function getNode(client: any) {
  const nodeManager = client.lavalink.nodeManager;

  // Try connected nodes from map that have populated info (meaning /v4/info succeeded)
  if (nodeManager.nodes) {
    const fullyConnected = [...nodeManager.nodes.values()].filter((n: any) => {
      console.log(`[getNode] Checking node ${n.id} | connected: ${n.connected} | info present: ${!!n.info}`);
      return n.connected && !!n.info;
    });
    if (fullyConnected.length > 0) return fullyConnected[0];
  }

  // Try leastUsedNodes as fallback
  if (nodeManager.leastUsedNodes?.length > 0) {
    console.log(`[getNode] Falling back to leastUsedNodes[0]`);
    return nodeManager.leastUsedNodes[0];
  }

  // Try usableNodes
  if (nodeManager.usableNodes?.length > 0) {
    console.log(`[getNode] Falling back to usableNodes[0]`);
    return nodeManager.usableNodes[0];
  }

  // Last resort: any connected node
  if (nodeManager.nodes) {
    const connected = [...nodeManager.nodes.values()].filter((n: any) => n.connected);
    if (connected.length > 0) {
      console.log(`[getNode] Last resort: returning connected node ${connected[0].id}`);
      return connected[0];
    }
  }

  console.log(`[getNode] No nodes available at all!`);
  return null;
}

/**
 * Create a player for a guild
 */
async function createPlayer(client: any, guildId: any, voiceChannelId: any, textChannelId: any) {
  console.log(`\n🎵 CREATING PLAYER for guild ${guildId}`);
  try {
    let player = client.lavalink.getPlayer(guildId);
    if (player) {
      console.log(`✅ Player already exists for guild ${guildId}`);
      return player;
    }
    const node = getNode(client);
    player = client.lavalink.createPlayer({
      guildId: guildId,
      voiceChannelId: voiceChannelId,
      textChannelId: textChannelId,
      selfDeaf: true,
      selfMute: false,
      volume: 100,
      node: node?.id
    });
    await player.connect();

    // custom properties
    player.loop = 'off';
    player.skipInProgress = false;
    console.log(`✅ Player created and connected for guild ${guildId} on node ${node?.id || 'default'}`);
    return player;
  } catch (error: any) {
    console.error(`❌ Failed to create player:`, error.message);
    throw error;
  }
}

/**
 * Get existing player for a guild
 */
function getPlayer(client: any, guildId: any) {
  return client.lavalink.getPlayer(guildId);
}
export { initializeManager, getNode, createPlayer, getPlayer, NODES };
export default {
  initializeManager,
  getNode,
  createPlayer,
  getPlayer,
  NODES
};