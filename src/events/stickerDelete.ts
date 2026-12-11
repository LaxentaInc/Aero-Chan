import { Sticker } from 'discord.js';
import antiNuke from '../modules/AntiNuke';
import { logger } from '../utils/logger';

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// forwards guild sticker deletion events to antinuke threshold tracking
export default {
  name: 'stickerDelete',
  execute(sticker: Sticker): Promise<void> {
    try {
      if (sticker.guild === null) return Promise.resolve();
      antiNuke.handleStickerDelete(sticker);
    } catch (error: unknown) {
      logger.error(`[ANTI-NUKE] error in stickerDelete event: ${formatError(error)}`);
    }
    return Promise.resolve();
  },
};
