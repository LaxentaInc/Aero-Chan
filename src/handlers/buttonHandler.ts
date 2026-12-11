import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ChannelType,
  Collection,
  GuildMember,
  Message,
  MessageActionRowComponentBuilder,
  MessageFlags,
  PermissionFlagsBits,
  RepliableInteraction,
} from 'discord.js';
import mongoose, { Document, Model } from 'mongoose';
import { logger } from '../utils/logger';
import { getRedisClient } from '../utils/redisClient';
import { REDIS_KEYS, REDIS_TTL } from '../cache/redisCache';
import type { ButtonMetadata } from '../types/client';

export type ButtonCallback = (interaction: ButtonInteraction) => unknown;

export type PrefixButtonHandler = (
  interaction: ButtonInteraction,
  meta: ButtonMetadata | null,
) => Promise<void>;

export interface StoredHandlerData {
  type: string;
  options: Record<string, unknown>;
}

export interface RegisteredButtonEntry {
  callback: ButtonCallback;
  authorizedIds: string[];
  handlerData: StoredHandlerData;
  createdAt: number;
}

interface InteractionDocument extends Document {
  customId: string;
  userIds: string[];
  createdAt: Date;
  handlerData: StoredHandlerData;
}

const interactionSchema = new mongoose.Schema<InteractionDocument>({
  customId: {
    type: String,
    required: true,
    unique: true,
  },
  userIds: [String],
  createdAt: {
    type: Date,
    default: Date.now,
  },
  handlerData: {
    type: {
      type: String,
      enum: ['basic', 'custom'],
      default: 'basic',
    },
    options: mongoose.Schema.Types.Mixed,
  },
});

const Interaction: Model<InteractionDocument> =
  (mongoose.models.Interaction as Model<InteractionDocument> | undefined) ??
  mongoose.model<InteractionDocument>('Interaction', interactionSchema);

const handlers = new Collection<string, RegisteredButtonEntry>();
const prefixRouters = new Map<string, PrefixButtonHandler>();
const cooldowns = new Collection<string, number>();

const COOLDOWN_DURATION = 10;
const EXPIRY_DURATION = 8 * 60 * 60 * 1000;
const CLEANUP_INTERVAL = 10 * 60 * 1000;

let cleanupIntervalHandle: ReturnType<typeof setInterval> | null = null;
let initialized = false;

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getDiscordErrorCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'number' ? code : undefined;
  }
  return undefined;
}

function isMongoReady(): boolean {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}

// utility helpers for dm message edits and deletes with explicit discord permission warnings
const DMChannelUtils = {
  async safeMessageEdit(
    message: Message,
    data: { components: ActionRowBuilder<MessageActionRowComponentBuilder>[] },
  ): Promise<Message | null> {
    try {
      return await message.edit(data);
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code === 50001 || code === 10008) {
        logger.warn(
          `[ButtonHandler] skipped dm message edit (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return null;
      }
      throw error;
    }
  },

  async safeMessageDelete(message: Message): Promise<Message | null> {
    try {
      return await message.delete();
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code === 50001 || code === 10008) {
        logger.warn(
          `[ButtonHandler] skipped dm message delete (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return null;
      }
      throw error;
    }
  },
};

// safely replies, follows up, or edits an interaction without double-reply errors
async function replySafe(
  interaction: RepliableInteraction,
  content: string,
  ephemeral = true,
): Promise<void> {
  const flags = ephemeral ? MessageFlags.Ephemeral : undefined;
  try {
    if (!interaction.deferred && !interaction.replied) {
      await interaction.reply({ content, flags });
    } else if (interaction.deferred && !interaction.replied) {
      await interaction.followUp({ content, flags });
    } else {
      await interaction.followUp({ content, flags });
    }
  } catch (error: unknown) {
    const code = getDiscordErrorCode(error);
    if (code === 10008 || code === 10062) {
      logger.warn(
        `[ButtonHandler] reply skipped for interaction ${interaction.id} (code ${String(code)}): ${formatErrorMessage(error)}`,
      );
      return;
    }
    logger.error(
      `[ButtonHandler] replySafe failed for interaction ${interaction.id}: ${formatErrorMessage(error)}`,
    );
  }
}

// finds the longest matching registered prefix router for a customId
function findPrefixHandler(
  customId: string,
): { prefix: string; handler: PrefixButtonHandler } | null {
  let matchedPrefix = '';
  let matchedHandler: PrefixButtonHandler | null = null;

  for (const [prefix, handler] of prefixRouters.entries()) {
    if (customId.startsWith(prefix) && prefix.length > matchedPrefix.length) {
      matchedPrefix = prefix;
      matchedHandler = handler;
    }
  }

  if (matchedHandler === null) {
    return null;
  }
  return { prefix: matchedPrefix, handler: matchedHandler };
}

// registers a prefix-based router for modular panel and alert buttons (automod:, antiraid:, antinuke_, etc.)
function registerButtonPrefix(prefix: string, handler: PrefixButtonHandler): void {
  prefixRouters.set(prefix, handler);
}

// returns true if a customId maps to a registered exact handler, prefix router, or quote handler
function hasButtonHandler(customId: string): boolean {
  if (handlers.has(customId)) {
    return true;
  }
  if (customId.startsWith('quote_')) {
    return true;
  }
  return findPrefixHandler(customId) !== null;
}

// writes button metadata to redis (aero:btn:{customId}) with expiry ttl and optional mongo fallback
async function savePersistentButton(meta: ButtonMetadata): Promise<boolean> {
  const now = Date.now();
  const normalizedMeta: ButtonMetadata = {
    ...meta,
    createdAt: meta.createdAt > 0 ? meta.createdAt : now,
    expiresAt: meta.expiresAt > 0 ? meta.expiresAt : now + REDIS_TTL.BUTTON * 1000,
  };
  const ttlSeconds = Math.max(
    1,
    Math.min(REDIS_TTL.BUTTON_MAX, Math.ceil((normalizedMeta.expiresAt - now) / 1000)),
  );

  let redisSaved = false;
  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      redisSaved = await redis.set(
        REDIS_KEYS.button(normalizedMeta.customId),
        JSON.stringify(normalizedMeta),
        ttlSeconds,
      );
      if (!redisSaved) {
        logger.warn(
          `[ButtonHandler] redis.set returned false for button "${normalizedMeta.customId}"`,
        );
      }
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] failed to persist button "${normalizedMeta.customId}" to redis: ${formatErrorMessage(error)}`,
      );
    }
  }

  let mongoSaved = false;
  if (isMongoReady()) {
    try {
      await Interaction.findOneAndUpdate(
        { customId: normalizedMeta.customId },
        {
          customId: normalizedMeta.customId,
          userIds: normalizedMeta.authorizedIds ?? [],
          handlerData: {
            type: 'custom',
            options: { buttonMeta: normalizedMeta },
          },
          createdAt: new Date(normalizedMeta.createdAt),
        },
        { upsert: true },
      );
      mongoSaved = true;
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] failed to persist button "${normalizedMeta.customId}" to mongodb: ${formatErrorMessage(error)}`,
      );
    }
  }

  return redisSaved || mongoSaved;
}

// retrieves button metadata from redis first, falling back to mongodb when connected
async function getPersistentButton(customId: string): Promise<ButtonMetadata | null> {
  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      const raw = await redis.get(REDIS_KEYS.button(customId));
      if (raw !== null) {
        const parsed = JSON.parse(raw) as ButtonMetadata;
        if (typeof parsed.expiresAt === 'number' && parsed.expiresAt < Date.now()) {
          await redis.del(REDIS_KEYS.button(customId));
          return null;
        }
        return parsed;
      }
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] failed reading button "${customId}" from redis: ${formatErrorMessage(error)}`,
      );
    }
  }

  if (isMongoReady()) {
    try {
      const doc = await Interaction.findOne({ customId });
      if (doc !== null) {
        const maybeMeta = doc.handlerData.options.buttonMeta as ButtonMetadata | undefined;
        if (maybeMeta !== undefined) {
          if (maybeMeta.expiresAt < Date.now()) {
            return null;
          }
          return maybeMeta;
        }
      }
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] failed reading button "${customId}" from mongodb: ${formatErrorMessage(error)}`,
      );
    }
  }

  return null;
}

// registers an exact-match button handler in memory and persists it when mongodb is connected
async function registerButton(
  customId: string,
  callback: ButtonCallback,
  options?: Record<string, unknown>,
): Promise<string>;
async function registerButton(
  customId: string,
  authorizedIds: string[],
  callback: ButtonCallback,
  options?: Record<string, unknown>,
): Promise<string>;
async function registerButton(
  customId: string,
  authorizedIdsOrCallback: string[] | ButtonCallback,
  callbackOrOptions?: ButtonCallback | Record<string, unknown>,
  options: Record<string, unknown> = {},
): Promise<string> {
  let authorizedIds: string[];
  let callback: ButtonCallback;
  let resolvedOptions: Record<string, unknown>;

  if (typeof authorizedIdsOrCallback === 'function') {
    callback = authorizedIdsOrCallback;
    authorizedIds = [];
    resolvedOptions =
      typeof callbackOrOptions === 'object' ? callbackOrOptions : {};
  } else {
    authorizedIds = authorizedIdsOrCallback;
    if (typeof callbackOrOptions !== 'function') {
      throw new Error(`[ButtonHandler] missing callback for button "${customId}"`);
    }
    callback = callbackOrOptions;
    resolvedOptions = options;
  }

  const handlerData: StoredHandlerData = {
    type: typeof resolvedOptions.type === 'string' ? resolvedOptions.type : 'basic',
    options: resolvedOptions,
  };

  handlers.set(customId, {
    callback,
    authorizedIds,
    handlerData,
    createdAt: Date.now(),
  });

  if (isMongoReady()) {
    try {
      await Interaction.findOneAndUpdate(
        { customId },
        {
          customId,
          userIds: authorizedIds,
          handlerData,
          createdAt: new Date(),
        },
        { upsert: true },
      );
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] error persisting button "${customId}" to mongodb: ${formatErrorMessage(error)}`,
      );
      throw error;
    }
  }

  return customId;
}

// removes a button handler from memory, redis, and mongodb (used by ticket close and cleanup flows)
async function unregisterButton(customId: string): Promise<void> {
  handlers.delete(customId);

  const redis = getRedisClient();
  if (redis.isAvailable()) {
    try {
      await redis.del(REDIS_KEYS.button(customId));
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] error deleting button "${customId}" from redis: ${formatErrorMessage(error)}`,
      );
    }
  }

  if (isMongoReady()) {
    try {
      await Interaction.deleteOne({ customId });
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] error deleting button "${customId}" from mongodb: ${formatErrorMessage(error)}`,
      );
    }
  }
}

// disables an expired or unknown button on the original discord message cleanly across guilds and dms
async function updateMessageButtons(
  message: Message,
  targetCustomId: string,
): Promise<boolean> {
  try {
    const updatedComponents = message.components.map((row) => {
      const newRow = new ActionRowBuilder<MessageActionRowComponentBuilder>();
      if (!('components' in row) || !Array.isArray(row.components)) {
        return newRow;
      }
      const updatedButtons = row.components.map((component) => {
        const button = ButtonBuilder.from(
          component as unknown as Parameters<typeof ButtonBuilder.from>[0],
        );
        if ('customId' in component && component.customId === targetCustomId) {
          button.setDisabled(true);
        }
        return button;
      });
      return newRow.addComponents(updatedButtons);
    });

    if (message.channel.type === ChannelType.DM) {
      if (message.interactionMetadata !== null || message.webhookId !== null) {
        await DMChannelUtils.safeMessageEdit(message, {
          components: updatedComponents,
        });
      } else {
        await DMChannelUtils.safeMessageEdit(message, {
          components: updatedComponents,
        });
      }
    } else {
      await message.edit({
        components: updatedComponents,
      });
    }
    return true;
  } catch (error: unknown) {
    const code = getDiscordErrorCode(error);
    if (code === 50001 || code === 10008) {
      logger.warn(
        `[ButtonHandler] skipped button disable edit (code ${String(code)}): ${formatErrorMessage(error)}`,
      );
      return false;
    }
    logger.error(
      `[ButtonHandler] failed to update message buttons: ${formatErrorMessage(error)}`,
    );
    return false;
  }
}

async function safeDeferUpdate(interaction: ButtonInteraction): Promise<void> {
  if (!interaction.deferred && !interaction.replied) {
    try {
      await interaction.deferUpdate();
    } catch (error: unknown) {
      const code = getDiscordErrorCode(error);
      if (code === 10062 || code === 10008) {
        logger.warn(
          `[ButtonHandler] deferUpdate skipped (code ${String(code)}): ${formatErrorMessage(error)}`,
        );
        return;
      }
      logger.error(
        `[ButtonHandler] deferUpdate failed for "${interaction.customId}": ${formatErrorMessage(error)}`,
      );
    }
  }
}

// handles expired or unknown legacy buttons by disabling the button and clearing persisted state
async function handleExpiredButton(interaction: ButtonInteraction): Promise<void> {
  try {
    await updateMessageButtons(interaction.message, interaction.customId);
    await safeDeferUpdate(interaction);
    await unregisterButton(interaction.customId);
  } catch (error: unknown) {
    logger.error(
      `[ButtonHandler] failed to handle expired button "${interaction.customId}": ${formatErrorMessage(error)}`,
    );
    await safeDeferUpdate(interaction);
  }
}

// resolves the current guild member for panel permission verification, never bypassing revoked permissions
async function resolveGuildMember(
  interaction: ButtonInteraction,
): Promise<GuildMember | null> {
  if (interaction.guild === null) {
    return null;
  }

  try {
    const fetched = await interaction.guild.members.fetch(interaction.user.id);
    return fetched;
  } catch (error: unknown) {
    logger.warn(
      `[ButtonHandler] guild.members.fetch failed for user ${interaction.user.id} in guild ${interaction.guild.id}: ${formatErrorMessage(error)}`,
    );
  }

  const cached = interaction.guild.members.cache.get(interaction.user.id);
  if (cached !== undefined) {
    return cached;
  }

  if (interaction.member !== null && 'permissions' in interaction.member) {
    const memberObj = interaction.member as GuildMember;
    if (typeof memberObj.permissions !== 'string') {
      return memberObj;
    }
  }

  return null;
}

// enforces administrator or manage-guild permissions on interactive automod and antiraid panel buttons
async function verifyPanelAuthorization(interaction: ButtonInteraction): Promise<boolean> {
  if (interaction.guild === null) {
    await replySafe(interaction, 'Panel controls can only be used inside a server.');
    return false;
  }

  const member = await resolveGuildMember(interaction);
  if (member === null) {
    await replySafe(
      interaction,
      'Unable to verify your server permissions for this control panel.',
    );
    return false;
  }

  const hasPermission =
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild);

  if (!hasPermission) {
    await replySafe(
      interaction,
      'You need Administrator or Manage Server permission to use this control panel.',
    );
    return false;
  }

  return true;
}

function checkAndApplyCooldown(customId: string, userId: string): boolean {
  const key = `${customId}-${userId}`;
  if (cooldowns.has(key)) {
    return true;
  }
  cooldowns.set(key, Date.now());
  setTimeout(() => {
    cooldowns.delete(key);
  }, COOLDOWN_DURATION);
  return false;
}

// global button dispatcher: checks prefix routers first (without mongo scans), then legacy exact-id handlers
async function handleButton(interaction: ButtonInteraction): Promise<void> {
  if (!interaction.isButton()) return;
  const customId = interaction.customId;

  // step 1: check registered prefix routers before Interaction.findOne or handleExpiredButton
  const prefixMatch = findPrefixHandler(customId);
  if (prefixMatch !== null) {
    if (customId.startsWith('automod:') || customId.startsWith('antiraid:')) {
      const authorized = await verifyPanelAuthorization(interaction);
      if (!authorized) {
        return;
      }
    }

    if (checkAndApplyCooldown(customId, interaction.user.id)) {
      await safeDeferUpdate(interaction);
      return;
    }

    try {
      const meta = await getPersistentButton(customId);
      await prefixMatch.handler(interaction, meta);
    } catch (error: unknown) {
      logger.error(
        `[ButtonHandler] prefix button error "${customId}": ${formatErrorMessage(error)}`,
      );
      await replySafe(interaction, 'An error occurred while processing your request.');
    }
    return;
  }

  // step 2: legacy exact-id persistent buttons
  let createdAtMs: number | null = null;
  if (isMongoReady()) {
    try {
      const interactionDoc = await Interaction.findOne({ customId });
      if (interactionDoc !== null) {
        createdAtMs = new Date(interactionDoc.createdAt).getTime();
      }
    } catch (dbError: unknown) {
      logger.error(
        `[ButtonHandler] db error while fetching interaction "${customId}": ${formatErrorMessage(dbError)}`,
      );
    }
  } else {
    const inMemory = handlers.get(customId);
    if (inMemory !== undefined) {
      createdAtMs = inMemory.createdAt;
    }
  }

  if (createdAtMs === null || Date.now() - createdAtMs > EXPIRY_DURATION) {
    await handleExpiredButton(interaction);
    return;
  }

  const handlerData = handlers.get(customId);
  if (handlerData === undefined) {
    await handleExpiredButton(interaction);
    return;
  }

  const { callback, authorizedIds } = handlerData;
  const validAuthorizedIds = Array.isArray(authorizedIds) ? authorizedIds : [];

  if (validAuthorizedIds.length > 0 && !validAuthorizedIds.includes(interaction.user.id)) {
    await replySafe(
      interaction,
      "You cannot click someone else's command button. Run the command yourself to use these buttons.",
    );
    return;
  }

  if (checkAndApplyCooldown(customId, interaction.user.id)) {
    await safeDeferUpdate(interaction);
    return;
  }

  try {
    await callback(interaction);
  } catch (error: unknown) {
    logger.error(
      `[ButtonHandler] button error "${customId}": ${formatErrorMessage(error)}`,
    );
    await replySafe(interaction, 'An error occurred while processing your request.');
  }
}

// reloads legacy persisted button handlers from mongodb once the database is connected
async function reloadHandlers(): Promise<void> {
  if (!isMongoReady()) {
    logger.warn('[ButtonHandler] reloadHandlers skipped because mongodb is not connected');
    return;
  }

  try {
    const interactions = await Interaction.find({});
    for (const interactionDoc of interactions) {
      const { customId, userIds, handlerData, createdAt } = interactionDoc;
      const callback: ButtonCallback = async (interaction: ButtonInteraction) => {
        await safeDeferUpdate(interaction);
      };

      if (!handlers.has(customId)) {
        handlers.set(customId, {
          callback,
          authorizedIds: Array.isArray(userIds) ? userIds : [],
          handlerData,
          createdAt: new Date(createdAt).getTime(),
        });
      }
    }
    logger.info(`[ButtonHandler] reloaded ${String(interactions.length)} button handlers from mongodb`);
  } catch (error: unknown) {
    logger.error(
      `[ButtonHandler] error reloading button handlers: ${formatErrorMessage(error)}`,
    );
  }
}

// initializes legacy mongo reload and background expiry cleanup safely on bot ready instead of import time
async function initButtonHandler(): Promise<void> {
  if (initialized) {
    return;
  }
  initialized = true;

  await reloadHandlers();

  if (cleanupIntervalHandle === null) {
    cleanupIntervalHandle = setInterval(() => {
      if (!isMongoReady()) {
        return;
      }
      const expiryDate = new Date(Date.now() - EXPIRY_DURATION);
      void Interaction.deleteMany({ createdAt: { $lt: expiryDate } })
        .then((result) => {
          if (result.deletedCount > 0) {
            logger.info(
              `[ButtonHandler] cleaned up ${String(result.deletedCount)} expired interactions`,
            );
          }
        })
        .catch((error: unknown) => {
          logger.error(
            `[ButtonHandler] cleanup error: ${formatErrorMessage(error)}`,
          );
        });
    }, CLEANUP_INTERVAL);
    cleanupIntervalHandle.unref();
  }
}

// clears cleanup timer and resets initialization flag for clean shutdown or test isolation
function stopButtonHandler(): void {
  if (cleanupIntervalHandle !== null) {
    clearInterval(cleanupIntervalHandle);
    cleanupIntervalHandle = null;
  }
  initialized = false;
}

export {
  registerButton,
  unregisterButton,
  registerButtonPrefix,
  hasButtonHandler,
  savePersistentButton,
  getPersistentButton,
  handleButton,
  initButtonHandler,
  stopButtonHandler,
  reloadHandlers,
  replySafe,
  handlers,
  Interaction,
  DMChannelUtils,
};

export default {
  registerButton,
  unregisterButton,
  registerButtonPrefix,
  hasButtonHandler,
  savePersistentButton,
  getPersistentButton,
  handleButton,
  initButtonHandler,
  stopButtonHandler,
  reloadHandlers,
  replySafe,
  handlers,
  Interaction,
};
