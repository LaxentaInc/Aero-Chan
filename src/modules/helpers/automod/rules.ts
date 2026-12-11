import { PermissionFlagsBits } from 'discord.js';
import type { AutoModAction, AutoModConfig } from '../../../types/antiraid';

// canonical rule identifiers emitted by message evaluation and logged by automod.ts
export type AutoModRuleName =
  | 'bad_words'
  | 'invite_links'
  | 'caps_filter'
  | 'mention_spam'
  | 'zalgo';

// structured output returned by pure message evaluation before enforcement
export interface AutoModEvaluationResult {
  violated: boolean;
  rule?: AutoModRuleName;
  reason?: string;
  matched?: string;
}

// structural member contract compatible with discord.js guild member and lightweight unit test doubles
export interface AutoModMemberLike {
  permissions?: {
    has: (permission: bigint) => boolean;
  } | null;
  roles?: {
    cache?: {
      has: (roleId: string) => boolean;
    } | null;
  } | null;
}

// structural message contract compatible with discord.js message (including null member on webhooks)
export interface AutoModMessageLike {
  id?: string;
  content: string;
  channelId: string;
  guildId?: string | null;
  webhookId?: string | null;
  author: {
    id: string;
    bot?: boolean;
    tag?: string;
    username?: string;
  };
  member?: AutoModMemberLike | null;
  mentions?: {
    users?: { size: number } | null;
    roles?: { size: number } | null;
    everyone?: boolean;
  } | null;
}

// baseline guild configuration aligned with spec section 4.5
export const DEFAULT_AUTOMOD_CONFIG: AutoModConfig = {
  enabled: true,
  badWordsEnabled: true,
  badWords: [],
  inviteLinksEnabled: true,
  capsFilterEnabled: false,
  capsThresholdPercent: 75,
  mentionSpamEnabled: true,
  maxMentions: 5,
  zalgoEnabled: false,
  action: 'timeout',
  timeoutSeconds: 300,
  exemptRoles: [],
  exemptChannels: [],
  logChannelId: null,
};

const VALID_ACTIONS = new Set<AutoModAction>(['delete', 'warn', 'timeout', 'kick']);
const INVITE_LINK_REGEX =
  /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([a-zA-Z0-9-]{2,32})/i;
const DISCORD_MARKUP_REGEX = /<a?:[a-zA-Z0-9_]+:\d+>|<[@#][!&]?\d+>|https?:\/\/\S+/g;
const INLINE_MENTION_REGEX = /<@[!&]?\d+>|@everyone|@here/g;
const COMBINING_CHAR_REGEX = /\p{Mn}/gu;
const ZALGO_STACK_REGEX = /\p{Mn}{3,}/u;
const MIN_CAPS_ALPHA_CHARS = 8;
const MIN_ZALGO_TOTAL_MARKS = 15;
const MIN_ZALGO_RATIO = 0.3;

// escapes user-supplied blocked words so regex compilation never throws or triggers unintended patterns
function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// deduplicates and trims string arrays for blocked words, exempt roles, and exempt channels
function normalizeStringList(
  values: unknown,
  options: { lowercase?: boolean; maxItems: number; maxLength: number },
): string[] {
  if (!Array.isArray(values)) {
    return [];
  }

  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of values) {
    if (typeof entry !== 'string') {
      continue;
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const normalized =
      options.lowercase === true ? trimmed.toLowerCase() : trimmed;
    const bounded = normalized.slice(0, options.maxLength);
    if (!seen.has(bounded)) {
      seen.add(bounded);
      result.push(bounded);
      if (result.length >= options.maxItems) {
        break;
      }
    }
  }

  return result;
}

function clampInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

// merges partial or legacy storage documents with canonical defaults and enforces safe bounds
export function normalizeAutoModConfig(
  raw?: Partial<AutoModConfig> | null,
): AutoModConfig {
  const source = raw ?? {};

  const action: AutoModAction =
    typeof source.action === 'string' && VALID_ACTIONS.has(source.action)
      ? source.action
      : DEFAULT_AUTOMOD_CONFIG.action;

  const logChannelId =
    typeof source.logChannelId === 'string' && source.logChannelId.trim().length > 0
      ? source.logChannelId.trim()
      : null;

  return {
    enabled:
      typeof source.enabled === 'boolean'
        ? source.enabled
        : DEFAULT_AUTOMOD_CONFIG.enabled,
    badWordsEnabled:
      typeof source.badWordsEnabled === 'boolean'
        ? source.badWordsEnabled
        : DEFAULT_AUTOMOD_CONFIG.badWordsEnabled,
    badWords: normalizeStringList(source.badWords, {
      lowercase: true,
      maxItems: 500,
      maxLength: 100,
    }),
    inviteLinksEnabled:
      typeof source.inviteLinksEnabled === 'boolean'
        ? source.inviteLinksEnabled
        : DEFAULT_AUTOMOD_CONFIG.inviteLinksEnabled,
    capsFilterEnabled:
      typeof source.capsFilterEnabled === 'boolean'
        ? source.capsFilterEnabled
        : DEFAULT_AUTOMOD_CONFIG.capsFilterEnabled,
    capsThresholdPercent: clampInteger(
      source.capsThresholdPercent,
      DEFAULT_AUTOMOD_CONFIG.capsThresholdPercent,
      1,
      100,
    ),
    mentionSpamEnabled:
      typeof source.mentionSpamEnabled === 'boolean'
        ? source.mentionSpamEnabled
        : DEFAULT_AUTOMOD_CONFIG.mentionSpamEnabled,
    maxMentions: clampInteger(
      source.maxMentions,
      DEFAULT_AUTOMOD_CONFIG.maxMentions,
      1,
      100,
    ),
    zalgoEnabled:
      typeof source.zalgoEnabled === 'boolean'
        ? source.zalgoEnabled
        : DEFAULT_AUTOMOD_CONFIG.zalgoEnabled,
    action,
    timeoutSeconds: clampInteger(
      source.timeoutSeconds,
      DEFAULT_AUTOMOD_CONFIG.timeoutSeconds,
      10,
      2_419_200,
    ),
    exemptRoles: normalizeStringList(source.exemptRoles, {
      maxItems: 200,
      maxLength: 32,
    }),
    exemptChannels: normalizeStringList(source.exemptChannels, {
      maxItems: 200,
      maxLength: 32,
    }),
    logChannelId,
  };
}

// checks admin/mod permissions and exempt role membership while safely guarding null webhook members
function isMemberExempt(
  message: AutoModMessageLike,
  config: AutoModConfig,
): boolean {
  const member = message.member;
  if (member === null || member === undefined) {
    return false;
  }

  const permissions = member.permissions;
  if (permissions !== null && permissions !== undefined) {
    if (
      permissions.has(PermissionFlagsBits.Administrator) ||
      permissions.has(PermissionFlagsBits.ManageGuild) ||
      permissions.has(PermissionFlagsBits.ManageMessages) ||
      permissions.has(PermissionFlagsBits.ModerateMembers)
    ) {
      return true;
    }
  }

  const roleCache = member.roles?.cache;
  if (roleCache !== null && roleCache !== undefined && config.exemptRoles.length > 0) {
    for (const roleId of config.exemptRoles) {
      if (roleCache.has(roleId)) {
        return true;
      }
    }
  }

  return false;
}

// builds boundary-aware case-insensitive matcher for blocked words and multi-word phrases
function findBlockedWordMatch(
  content: string,
  badWords: string[],
): string | null {
  for (const word of badWords) {
    const trimmed = word.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const escaped = escapeRegExp(trimmed);
    const prefix = /^\w/.test(trimmed) ? '(?<!\\w)' : '';
    const suffix = /\w$/.test(trimmed) ? '(?!\\w)' : '';
    const regex = new RegExp(`${prefix}${escaped}${suffix}`, 'i');
    if (regex.test(content)) {
      return trimmed;
    }
  }
  return null;
}

// computes uppercase percentage across alphabetic characters after stripping discord markup and urls
function measureCapsViolation(
  content: string,
  thresholdPercent: number,
): number | null {
  const cleaned = content.replace(DISCORD_MARKUP_REGEX, ' ');
  let upperCount = 0;
  let lowerCount = 0;

  for (const ch of cleaned) {
    if (ch >= 'A' && ch <= 'Z') {
      upperCount += 1;
    } else if (ch >= 'a' && ch <= 'z') {
      lowerCount += 1;
    }
  }

  const totalAlpha = upperCount + lowerCount;
  if (totalAlpha < MIN_CAPS_ALPHA_CHARS) {
    return null;
  }

  const percent = Math.round((upperCount / totalAlpha) * 100);
  return percent >= thresholdPercent ? percent : null;
}

// counts user, role, and @everyone/@here mentions from both discord metadata and raw inline tokens
function countTotalMentions(message: AutoModMessageLike): number {
  const userCount = message.mentions?.users?.size ?? 0;
  const roleCount = message.mentions?.roles?.size ?? 0;
  const everyoneCount = message.mentions?.everyone === true ? 1 : 0;
  const structuredCount = userCount + roleCount + everyoneCount;

  const inlineMatches = message.content.match(INLINE_MENTION_REGEX);
  const inlineCount = inlineMatches !== null ? inlineMatches.length : 0;

  return Math.max(structuredCount, inlineCount);
}

// detects stacked combining diacritical marks indicative of zalgo text abuse
function countZalgoViolation(content: string): number | null {
  if (content.length === 0) {
    return null;
  }

  const marks = content.match(COMBINING_CHAR_REGEX);
  const totalMarks = marks !== null ? marks.length : 0;
  if (totalMarks === 0) {
    return null;
  }

  if (ZALGO_STACK_REGEX.test(content)) {
    return totalMarks;
  }

  if (
    totalMarks >= MIN_ZALGO_TOTAL_MARKS &&
    totalMarks / content.length > MIN_ZALGO_RATIO
  ) {
    return totalMarks;
  }

  return null;
}

// pure evaluation function consumed by automod manager message handling and unit tests
export function evaluateMessage(
  message: AutoModMessageLike,
  config: AutoModConfig,
): AutoModEvaluationResult {
  if (!config.enabled) {
    return { violated: false };
  }

  if (message.author.bot === true) {
    return { violated: false };
  }

  if (config.exemptChannels.includes(message.channelId)) {
    return { violated: false };
  }

  if (isMemberExempt(message, config)) {
    return { violated: false };
  }

  const content = message.content;

  if (config.badWordsEnabled && config.badWords.length > 0 && content.length > 0) {
    const matchedWord = findBlockedWordMatch(content, config.badWords);
    if (matchedWord !== null) {
      return {
        violated: true,
        rule: 'bad_words',
        reason: 'Message contained a blocked word or phrase',
        matched: matchedWord,
      };
    }
  }

  if (config.inviteLinksEnabled && content.length > 0) {
    const inviteMatch = INVITE_LINK_REGEX.exec(content);
    if (inviteMatch !== null) {
      return {
        violated: true,
        rule: 'invite_links',
        reason: 'Discord invite links are not allowed',
        matched: inviteMatch[0],
      };
    }
  }

  if (config.capsFilterEnabled && content.length > 0) {
    const capsPercent = measureCapsViolation(content, config.capsThresholdPercent);
    if (capsPercent !== null) {
      return {
        violated: true,
        rule: 'caps_filter',
        reason: `Excessive uppercase characters (${String(capsPercent)}% >= ${String(config.capsThresholdPercent)}%)`,
        matched: `${String(capsPercent)}%`,
      };
    }
  }

  if (config.mentionSpamEnabled) {
    const mentionCount = countTotalMentions(message);
    if (mentionCount > config.maxMentions) {
      return {
        violated: true,
        rule: 'mention_spam',
        reason: `Too many mentions (${String(mentionCount)} > ${String(config.maxMentions)})`,
        matched: String(mentionCount),
      };
    }
  }

  if (config.zalgoEnabled && content.length > 0) {
    const zalgoMarks = countZalgoViolation(content);
    if (zalgoMarks !== null) {
      return {
        violated: true,
        rule: 'zalgo',
        reason: 'Excessive combining diacritical marks (zalgo text)',
        matched: `${String(zalgoMarks)} combining marks`,
      };
    }
  }

  return { violated: false };
}
