import fs from 'fs';
import path from 'path';
import { Client } from 'discord.js';
import { logger } from '../utils/logger';

interface EventModule {
  name?: string;
  once?: boolean;
  execute?: (...args: unknown[]) => unknown;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorStack(error: unknown): string | undefined {
  return error instanceof Error ? error.stack : undefined;
}

function unwrapEventModule(rawModule: unknown): EventModule | null {
  if (typeof rawModule === 'object' && rawModule !== null && 'default' in rawModule) {
    const inner = rawModule.default;
    if (typeof inner === 'object' && inner !== null) {
      return inner;
    }
  }
  if (typeof rawModule === 'object' && rawModule !== null) {
    return rawModule;
  }
  return null;
}

// loads all .ts event handlers from src/events and catches both sync throws and async promise rejections
function loadEvents(client: Client): Promise<void> {
  try {
    logger.info('[EventHandler] loading events...');

    const eventsPath = path.join(__dirname, '..', 'events');
    if (!fs.existsSync(eventsPath)) {
      logger.warn(`[EventHandler] events directory not found: ${eventsPath}`);
      return Promise.resolve();
    }

    const eventFiles = fs.readdirSync(eventsPath).filter((file) => file.endsWith('.ts'));
    if (eventFiles.length === 0) {
      logger.warn('[EventHandler] no event files found in events directory');
      return Promise.resolve();
    }

    let loadedCount = 0;
    let errorCount = 0;

    for (const file of eventFiles) {
      try {
        const eventPath = path.join(eventsPath, file);
        const resolved = require.resolve(eventPath);
        Reflect.deleteProperty(require.cache, resolved);
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const rawEvent: unknown = require(eventPath);
        const event = unwrapEventModule(rawEvent);

        if (
          event === null ||
          typeof event.name !== 'string' ||
          event.name.trim().length === 0 ||
          typeof event.execute !== 'function'
        ) {
          logger.warn(
            `[EventHandler] skipping invalid event file: ${file} (missing name or execute function)`,
          );
          continue;
        }

        const eventName = event.name;
        const executeFn = event.execute;

        const handler = (...args: unknown[]): void => {
          try {
            const result =
              eventName === 'ready'
                ? executeFn(client)
                : executeFn(...args, client);

            // attach rejection handler so async event failures are always logged instead of leaking
            void Promise.resolve(result).catch((asyncError: unknown) => {
              logger.error(`[EventHandler] async error executing event ${eventName} (${file}):`, {
                message: formatErrorMessage(asyncError),
                stack: getErrorStack(asyncError),
                file,
                eventName,
              });
            });
          } catch (syncError: unknown) {
            logger.error(`[EventHandler] sync error executing event ${eventName} (${file}):`, {
              message: formatErrorMessage(syncError),
              stack: getErrorStack(syncError),
              file,
              eventName,
            });
          }
        };

        if (event.once === true) {
          client.once(eventName, handler);
          logger.info(`[EventHandler] loaded event (once): ${eventName} (${file})`);
        } else {
          client.on(eventName, handler);
          logger.info(`[EventHandler] loaded event: ${eventName} (${file})`);
        }
        loadedCount += 1;
      } catch (loadError: unknown) {
        errorCount += 1;
        logger.error(`[EventHandler] failed to load event ${file}:`, {
          message: formatErrorMessage(loadError),
          stack: getErrorStack(loadError),
        });
      }
    }

    logger.info(
      `[EventHandler] loading complete: ${String(loadedCount)} loaded, ${String(errorCount)} failed`,
    );
    return Promise.resolve();
  } catch (error: unknown) {
    logger.error('[EventHandler] critical error loading events:', {
      message: formatErrorMessage(error),
      stack: getErrorStack(error),
    });
    return Promise.reject(error instanceof Error ? error : new Error(formatErrorMessage(error)));
  }
}

export { loadEvents };
export default {
  loadEvents,
};
