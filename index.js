// entry file
require('tsx/cjs');
const bootStartTime = performance.now();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client, GatewayIntentBits, Partials, Options, Collection } = require('discord.js');
const { loadAllCommands } = require('./src/handlers/commandHandler');
const { loadEvents } = require('./src/handlers/eventHandler');
const {
    syncAllGuilds,
    syncSingleGuild,
    removeGuildFromDB,
    startGuildSync,
    stopGuildSync
} = require('./src/handlers/guildSync');
const { initButtonHandler, stopButtonHandler } = require('./src/handlers/buttonHandler');
const { logger } = require('./src/utils/logger');
const { updateBotStatus } = require('./src/utils/status');
const { getClient, closeConnection } = require('./src/utils/CloudDB');
const { getRedisClient, resetRedisClient } = require('./src/utils/redisClient');
const { getOrHydrate, writeThrough, invalidate } = require('./src/cache/redisCache');
const afkModelModule = require('./src/models/Afk');
const guildPrefixModelModule = require('./src/models/GuildPrefix');
const mongoose = require('mongoose');
const axios = require('axios');
require('dotenv').config();

const AFK = afkModelModule.default || afkModelModule;
const GuildPrefix = guildPrefixModelModule.default || guildPrefixModelModule;

// configure global axios default headers so outgoing http requests include a valid user-agent
axios.defaults.headers.common['User-Agent'] = 'AeroBot/1.0 (https://colorwall.xyz)';

// global error handlers so unhandled rejections and uncaught exceptions are always logged
process.on('unhandledRejection', (reason, promise) => {
    logger.error('unhandled promise rejection:', {
        reason: reason && reason.message ? reason.message : reason,
        stack: reason && reason.stack ? reason.stack : undefined,
        promise
    });
});

process.on('uncaughtException', (error) => {
    console.error('uncaught exception:', error);
    logger.error('uncaught exception:', {
        message: error && error.message ? error.message : String(error),
        stack: error && error.stack ? error.stack : undefined,
        name: error && error.name ? error.name : undefined
    });
});

let client;
let statusCleanup;
let cacheRefreshInterval = null;
let quoteCleanupInterval = null;

// loads l1 afk and prefix caches from mongodb only when redis is unavailable
async function warmLocalCachesFromMongo(targetClient) {
    const startLoad = Date.now();
    const [allAfk, allPrefixes] = await Promise.all([
        AFK.find({}),
        GuildPrefix.find({})
    ]);

    targetClient.afkCache.clear();
    allAfk.forEach((doc) => {
        targetClient.afkCache.set(`${doc.guildId}-${doc.userId}`, doc);
    });

    targetClient.prefixCache.clear();
    allPrefixes.forEach((doc) => {
        targetClient.prefixCache.set(doc.guildId, doc.prefix);
    });

    logger.info(`caches loaded from mongodb in ${Date.now() - startLoad}ms | afk: ${allAfk.length}, prefixes: ${allPrefixes.length}`);
}

// initializes the discord client, backing stores, redis cache handle, handlers, and login flow
async function initializeBot() {
    if (!process.env.DISCORD_TOKEN) {
        const tokenError = new Error('DISCORD_TOKEN is not defined in environment variables');
        logger.error(tokenError.message);
        throw tokenError;
    }

    try {
        logger.info('starting bot initialization...');

        client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.GuildVoiceStates,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.GuildMembers,
                GatewayIntentBits.AutoModerationExecution,
                GatewayIntentBits.GuildPresences,
                GatewayIntentBits.GuildExpressions
            ],
            partials: [Partials.Channel],
            makeCache: Options.cacheWithLimits({
                ...Options.defaultMakeCacheSettings,
                MessageManager: 25,
                PresenceManager: 0,
                GuildMemberManager: {
                    maxSize: 200,
                    keepOverLimit: (member) => Boolean(client.user && member.id === client.user.id)
                },
                UserManager: 200,
                VoiceStateManager: Infinity,
                ThreadManager: 0,
                GuildEmojiManager: 0,
                GuildStickerManager: 0,
                ReactionManager: 0,
                GuildScheduledEventManager: 0,
                StageInstanceManager: 0,
                GuildInviteManager: 0
            })
        });

        // raise listener limits on client, ws manager, and shards so gateway reconnects do not trigger AsyncEventEmitter warnings
        client.setMaxListeners(50);
        if (client.ws && typeof client.ws.setMaxListeners === 'function') {
            client.ws.setMaxListeners(50);
        }
        client.on('shardReady', (shardId) => {
            const shard = client.ws && client.ws.shards ? client.ws.shards.get(shardId) : null;
            if (shard && typeof shard.setMaxListeners === 'function') {
                shard.setMaxListeners(50);
            }
        });

        // initialize shared mongodb pool
        const mongoClient = await getClient();
        logger.info('shared mongodb pool connected');

        try {
            const mongooseUri = process.env.MONGODB_URI || process.env.MONGO_URI;
            if (mongooseUri) {
                await mongoose.connect(mongooseUri);
                logger.info('mongoose connected');
            }
        } catch (err) {
            logger.error('mongoose connection failed:', err);
        }

        // attach redis cache helpers for handlers, commands, and events
        client.redisCache = {
            getOrHydrate,
            writeThrough,
            invalidate
        };

        // initialize anti-raid system early
        const antiRaid = require('./src/modules/anti_raid');
        (antiRaid.default || antiRaid).setClient(client);
        logger.info('anti-raid system initialized');

        // guard optional automod module load so startup works both before and after milestone 3
        const automodTsPath = path.join(__dirname, 'src', 'modules', 'automod.ts');
        const automodJsPath = path.join(__dirname, 'src', 'modules', 'automod.js');
        if (fs.existsSync(automodTsPath) || fs.existsSync(automodJsPath)) {
            try {
                const automodMod = require('./src/modules/automod');
                const automod = automodMod.default || automodMod;
                if (typeof automod.setClient === 'function') {
                    automod.setClient(client);
                }
                client.automod = automod;
                logger.info('automod system initialized');
            } catch (automodErr) {
                logger.error('failed to initialize automod system:', {
                    message: automodErr && automodErr.message ? automodErr.message : String(automodErr),
                    stack: automodErr && automodErr.stack ? automodErr.stack : undefined
                });
            }
        }

        client.prefixCommands = new Map();
        client.slashCommands = new Map();
        client.pendingAuth = new Map();

        // l1 caches backed by redis and mongodb
        client.afkCache = new Collection();
        client.prefixCache = new Map();

        // load gateway events
        await loadEvents(client);

        client.on('error', (err) => {
            logger.error('[client error]:', {
                message: err.message,
                stack: err.stack
            });
        });

        client.on('warn', (warning) => {
            logger.warn('[client warning]:', warning);
        });

        // guild join/leave events for real-time sync
        client.on('guildCreate', async (guild) => {
            try {
                logger.info(`bot joined guild: ${guild.name} (${guild.id})`);
                await syncSingleGuild(guild, mongoClient);
            } catch (err) {
                logger.error(`guildCreate sync failed for ${guild.id}:`, err);
            }
        });

        client.on('guildDelete', async (guild) => {
            if (!guild.available && guild.name === undefined) {
                // discord server outage rather than a bot removal; do not wipe database state
                return;
            }
            try {
                logger.info(`bot left guild: ${guild.name} (${guild.id})`);
                await removeGuildFromDB(guild.id, mongoClient);
            } catch (err) {
                logger.error(`guildDelete sync failed for ${guild.id}:`, err);
            }
        });

        client.once('ready', async () => {
            try {
                logger.info(`${client.user.tag} is online`);
                logger.info(`connected to ${client.guilds.cache.size} guilds`);

                // initialize persistent button handler once mongodb is connected
                await initButtonHandler();

                // skip full-collection afk/prefix scans when redis is available for lazy cache-aside reads
                const redis = getRedisClient();
                if (redis.isAvailable()) {
                    logger.info('redis available: skipping full-collection afk and guildprefix boot scans');
                } else {
                    logger.info('redis unavailable: pre-loading afk and prefix l1 caches from mongodb...');
                    await warmLocalCachesFromMongo(client);
                }

                // periodic fallback l1 refresh only when redis is unavailable
                if (cacheRefreshInterval) {
                    clearInterval(cacheRefreshInterval);
                }
                cacheRefreshInterval = setInterval(async () => {
                    try {
                        if (getRedisClient().isAvailable()) {
                            return;
                        }
                        await warmLocalCachesFromMongo(client);
                    } catch (e) {
                        logger.error('cache refresh failed:', e);
                    }
                }, 3600000);
                if (typeof cacheRefreshInterval.unref === 'function') {
                    cacheRefreshInterval.unref();
                }

                // start local lavalink v4 if java 17+ and Lavalink.jar are available, then initialize lavalink manager
                try {
                    const { startLocalLavalinkIfAvailable } = require('./src/handlers/player/localLavalink');
                    await startLocalLavalinkIfAvailable();
                    logger.info('initializing lavalink...');
                    const lavalinkInit = require('./src/handlers/lavalink');
                    (lavalinkInit.default || lavalinkInit)(client);
                    logger.info('lavalink initialized successfully');
                } catch (err) {
                    logger.error('failed to initialize lavalink:', {
                        message: err && err.message ? err.message : String(err),
                        stack: err && err.stack ? err.stack : undefined,
                        name: err && err.name ? err.name : undefined
                    });
                }

                const preCmdTime = performance.now();
                await loadAllCommands(client);
                logger.info(`[boot trace] loadAllCommands took ${((performance.now() - preCmdTime) / 1000).toFixed(2)}s`);
                logger.info(`prefix commands loaded: ${client.prefixCommands.size}`);
                logger.info(`slash commands loaded: ${client.slashCommands.size}`);

                statusCleanup = updateBotStatus(client, client.manager);
                logger.info('status rotation started');

                // initial guild sync runs in background so boot readiness is not blocked
                const preSyncTime = performance.now();
                syncAllGuilds(client, mongoClient).then(() => {
                    logger.info(`[boot trace] background syncAllGuilds finished in ${((performance.now() - preSyncTime) / 1000).toFixed(2)}s`);
                }).catch((err) => logger.error('background sync failed:', err));

                // start periodic sync (every 30 minutes)
                startGuildSync(client, mongoClient);

                // initialize quote cleanup
                try {
                    const { cleanupExpiredQuotes } = require('./src/handlers/quote/storage');
                    await cleanupExpiredQuotes(client);
                    if (quoteCleanupInterval) {
                        clearInterval(quoteCleanupInterval);
                    }
                    quoteCleanupInterval = setInterval(() => {
                        cleanupExpiredQuotes(client).catch((cleanupErr) => {
                            logger.error('quote cleanup interval failed:', cleanupErr);
                        });
                    }, 24 * 60 * 60 * 1000);
                    if (typeof quoteCleanupInterval.unref === 'function') {
                        quoteCleanupInterval.unref();
                    }
                    logger.info('quote cleanup initialized');
                } catch (err) {
                    logger.warn('quote handler not found or failed to initialize:', err && err.message ? err.message : String(err));
                }

                // initialize timer restoration
                try {
                    const { restoreTimers } = require('./src/utils/timerRestore');
                    await restoreTimers(client);
                    logger.info('timers restored');
                } catch (err) {
                    logger.warn('timer restoration failed:', err && err.message ? err.message : String(err));
                }

                const bootEndTime = performance.now();
                logger.info(`bot fully initialized and ready in ${((bootEndTime - bootStartTime) / 1000).toFixed(2)} seconds`);

                // system telemetry
                const memory = process.memoryUsage();
                const memUsed = Math.round(memory.rss / 1024 / 1024);
                let priority = 'unknown';
                try {
                    priority = os.getPriority(process.pid);
                } catch (e) {
                    logger.debug('unable to read process priority:', e && e.message ? e.message : String(e));
                }

                logger.info(`[system telemetry] ram: ${memUsed}MB | cpu: ${os.cpus().length} cores | os priority: ${priority} | discord api ping: ${client.ws.ping}ms`);
            } catch (error) {
                logger.error('error during ready event:', {
                    message: error && error.message ? error.message : String(error),
                    stack: error && error.stack ? error.stack : undefined
                });
            }
        });

        client.on('disconnect', () => {
            logger.warn('bot disconnected from discord');
        });

        client.on('reconnecting', () => {
            logger.info('bot reconnecting to discord...');
        });

        logger.info('logging in to discord...');
        await client.login(process.env.DISCORD_TOKEN);
        logger.info('login successful, waiting for ready event...');
        return client;
    } catch (error) {
        logger.error('critical error during bot initialization:', {
            message: error && error.message ? error.message : String(error),
            stack: error && error.stack ? error.stack : undefined,
            code: error && error.code ? error.code : undefined,
            name: error && error.name ? error.name : undefined
        });

        if (statusCleanup) {
            try {
                statusCleanup();
            } catch (cleanupErr) {
                logger.error('error during cleanup:', cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr));
            }
        }

        throw error;
    }
}

// gracefully tears down intervals, guild sync, button cleanup, mongodb, redis, and the discord client
async function gracefulShutdown(options) {
    const shouldExit = options === 'SIGTERM' || options === 'SIGINT' || Boolean(options && options.exit === true);
    logger.info('shutting down...');

    stopGuildSync();
    stopButtonHandler();
    try {
        const { stopLocalLavalink } = require('./src/handlers/player/localLavalink');
        stopLocalLavalink();
    } catch (e) {
        logger.warn('error stopping local lavalink:', e && e.message ? e.message : String(e));
    }

    if (cacheRefreshInterval) {
        clearInterval(cacheRefreshInterval);
        cacheRefreshInterval = null;
    }

    if (quoteCleanupInterval) {
        clearInterval(quoteCleanupInterval);
        quoteCleanupInterval = null;
    }

    if (statusCleanup) {
        logger.info('cleaning up status rotation...');
        try {
            statusCleanup();
        } catch (e) {
            logger.warn('error cleaning up status rotation:', e && e.message ? e.message : String(e));
        }
        statusCleanup = null;
    }

    if (client) {
        logger.info('destroying client...');
        try {
            client.destroy();
        } catch (e) {
            logger.warn('error destroying discord client:', e && e.message ? e.message : String(e));
        }
        client = null;
    }

    try {
        await resetRedisClient();
    } catch (err) {
        logger.error('error closing redis:', err && err.message ? err.message : String(err));
    }

    try {
        await closeConnection();
    } catch (err) {
        logger.error('error closing mongodb:', err && err.message ? err.message : String(err));
    }

    logger.info('shutdown complete');
    if (shouldExit) {
        process.exit(0);
    }
}

if (require.main === module && process.env.AERO_SKIP_AUTOSTART !== '1') {
    process.on('SIGTERM', () => {
        void gracefulShutdown({ exit: true });
    });
    process.on('SIGINT', () => {
        void gracefulShutdown({ exit: true });
    });

    initializeBot().catch((error) => {
        logger.error('fatal error starting bot:', {
            message: error && error.message ? error.message : String(error),
            stack: error && error.stack ? error.stack : undefined
        });
        process.exit(1);
    });
}

module.exports = {
    initializeBot,
    gracefulShutdown
};
