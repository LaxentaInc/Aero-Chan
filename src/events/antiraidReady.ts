import antiRaid from '../modules/anti_raid';
import type { ExtendedClient } from '../types/client';
import { logger } from '../utils/logger';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// initializes antiraid guild state on ready using a single redis mget + bulk missing-guild hydration
export default {
  name: 'ready',
  once: true,
  async execute(client: ExtendedClient): Promise<void> {
    try {
      logger.info('[AntiRaid] initializing anti-raid system...');

      const guilds = Array.from(client.guilds.cache.values()).map((guild) => ({
        id: guild.id,
        name: guild.name,
      }));

      await antiRaid.hydrateGuildsBulk(guilds);

      logger.info(
        `[AntiRaid] system active on ${String(client.guilds.cache.size)} guilds (${antiRaid.getLoadedModules().join(', ')})`,
      );
    } catch (error: unknown) {
      logger.error(`[AntiRaid] critical error during initialization: ${formatError(error)}`);
    }
  },
};
