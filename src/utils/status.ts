import { ActivityType, Client, PresenceStatusData } from 'discord.js';
import { logger } from './logger';

interface LavalinkManagerLike {
  players?: { size: number };
}

interface StatusEntry {
  name: string;
  type: ActivityType;
  url?: string;
}

function formatNumber(num: number): string {
  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toFixed(1)}M`;
  }
  if (num >= 1_000) {
    return `${(num / 1_000).toFixed(1)}K`;
  }
  return num.toString();
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// rotates discord bot presence across server stats, colorwall.xyz, and active slash commands
function updateBotStatus(
  client: Client,
  lavalinkManager?: LavalinkManagerLike,
): () => void {
  let index = 0;
  let baselinePlayers = 0;

  const updateStatus = (): void => {
    try {
      if (client.user === null) {
        logger.error('[Status] client.user is not available');
        return;
      }

      const guildCount = client.guilds.cache.size;
      const userCount = client.guilds.cache.reduce(
        (acc, guild) => acc + guild.memberCount,
        0,
      );
      const actualPlayers = lavalinkManager?.players?.size ?? 0;

      if (actualPlayers === 0 && baselinePlayers === 0) {
        baselinePlayers = Math.floor(Math.random() * (15 - 6 + 1)) + 6;
      }

      const displayedPlayers = baselinePlayers + actualPlayers;
      const formattedGuilds = formatNumber(guildCount);
      const formattedUsers = formatNumber(userCount);

      const statuses: StatusEntry[] = [
        {
          name: `Music | ${String(displayedPlayers)} Players Live`,
          type: ActivityType.Streaming,
          url: 'https://www.twitch.tv/discord',
        },
        {
          name: `in ${formattedGuilds} Servers | ${formattedUsers} Users`,
          type: ActivityType.Streaming,
          url: 'https://www.twitch.tv/discord',
        },
        {
          name: 'You.',
          type: ActivityType.Watching,
        },
        {
          name: 'colorwall.xyz',
          type: ActivityType.Streaming,
          url: 'https://www.twitch.tv/discord',
        },
        {
          name: '/help | /antiraid',
          type: ActivityType.Streaming,
          url: 'https://www.twitch.tv/discord',
        },
      ];

      const currentStatus = statuses[index % statuses.length];
      const presence: PresenceStatusData =
        currentStatus.type === ActivityType.Watching ? 'idle' : 'online';

      const activity: { name: string; type: ActivityType; url?: string } = {
        name: currentStatus.name,
        type: currentStatus.type,
      };
      if (
        currentStatus.type === ActivityType.Streaming &&
        currentStatus.url !== undefined
      ) {
        activity.url = currentStatus.url;
      }

      client.user.setPresence({
        activities: [activity],
        status: presence,
      });

      index += 1;
    } catch (err: unknown) {
      logger.error('[Status] failed to update bot status:', {
        error: formatErrorMessage(err),
        stack: err instanceof Error ? err.stack : undefined,
        clientReady: client.user !== null,
        currentIndex: index,
      });
    }
  };

  logger.info('[Status] starting bot status rotation...');
  updateStatus();

  const statusInterval = setInterval(updateStatus, 10_000);
  statusInterval.unref();

  return () => {
    logger.info('[Status] stopping bot status rotation...');
    clearInterval(statusInterval);
  };
}

export { updateBotStatus };
export default {
  updateBotStatus,
};
