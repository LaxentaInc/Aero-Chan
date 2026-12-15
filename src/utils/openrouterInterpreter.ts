import axios from 'axios';
import { logger } from './logger';
import {
  type CommandCandidateMatch,
  type CommandCatalogEntry,
  findCommandCandidates,
  formatCommandCatalogPrompt,
  fuzzyMatchCommand,
} from './commandIndex';

export const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_PRIMARY_MODEL = 'meta/muse-ember-1.1:free';
export const DEFAULT_FALLBACK_MODELS: readonly string[] = [
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'liquid/lfm-3-1.7b:free',
];
export const DEFAULT_TIMEOUT_MS = 4500;
export const DEFAULT_TEMPERATURE = 0.1;
export const DEFAULT_MAX_TOKENS = 256;

export interface InterpretAction {
  command?: string;
  args?: string[];
  chat?: string;
  error?: string;
}

export interface InterpretResult {
  ok: boolean;
  modelUsed: string | null;
  usedFallbackModel: boolean;
  actions: InterpretAction[];
  fallbackMessage?: string;
}

export interface OpenRouterChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenRouterRequestBody {
  model: string;
  messages: OpenRouterChatMessage[];
  temperature: number;
  max_tokens: number;
}

export interface OpenRouterRequestConfig {
  headers: Record<string, string>;
  timeout: number;
  signal?: AbortSignal;
}

export interface OpenRouterHttpResponse {
  data?: {
    choices?: {
      message?: {
        content?: string | null;
      };
    }[];
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
    };
  };
  status?: number;
}

export type OpenRouterHttpPost = (
  url: string,
  body: OpenRouterRequestBody,
  config: OpenRouterRequestConfig,
) => Promise<OpenRouterHttpResponse>;

export interface InterpretOptions {
  apiKey?: string;
  primaryModel?: string;
  fallbackModels?: string[];
  timeoutMs?: number;
  httpPost?: OpenRouterHttpPost;
  endpoint?: string;
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// parses comma-separated fallback model lists from env or explicit options
export function resolveFallbackModels(override?: string[]): string[] {
  if (override !== undefined) {
    return override.map((model) => model.trim()).filter((model) => model.length > 0);
  }
  const envValue = process.env.OPENROUTER_FALLBACK_MODELS;
  if (typeof envValue === 'string' && envValue.trim().length > 0) {
    const parsed = envValue
      .split(',')
      .map((model) => model.trim())
      .filter((model) => model.length > 0);
    if (parsed.length > 0) {
      return parsed;
    }
  }
  return [...DEFAULT_FALLBACK_MODELS];
}

// resolves the ordered deduplicated model chain starting with the primary model
export function buildModelChain(options: InterpretOptions = {}): {
  primaryModel: string;
  models: string[];
} {
  const envPrimary = process.env.OPENROUTER_PRIMARY_MODEL;
  const primaryModel =
    typeof options.primaryModel === 'string' && options.primaryModel.trim().length > 0
      ? options.primaryModel.trim()
      : typeof envPrimary === 'string' && envPrimary.trim().length > 0
        ? envPrimary.trim()
        : DEFAULT_PRIMARY_MODEL;

  const fallbacks = resolveFallbackModels(options.fallbackModels).filter(
    (model) => model !== primaryModel,
  );

  return {
    primaryModel,
    models: [primaryModel, ...fallbacks],
  };
}

// constructs a compact system prompt keeping the total prompt compact (< 4000 chars) for fast inference
export function buildInterpreterSystemPrompt(catalog: CommandCatalogEntry[]): string {
  const catalogSummary = formatCommandCatalogPrompt(catalog, 2900);
  return [
    'you are Aero command router. output ONLY a compact json array, no markdown or prose.',
    'item shapes: {"command":"<id>","args":["..."]} or {"chat":"..."} or {"error":"..."}.',
    'use slash:<cmd>:<sub> for slash subcommands, slash:<cmd> for top-level slash, <cmd> for prefix, or control ids (automod:panel, antiraid:panel).',
    'preserve mentions (<@123>, <#123>, <@&123>) and durations (5m,1h,1d). prefer commands over chat.',
    catalogSummary,
  ].join('\n');
}

// builds a tiny focused prompt containing only matching candidate commands and their descriptions
export function buildCandidateDisambiguationPrompt(
  candidates: CommandCandidateMatch[],
): string {
  const lines = candidates.map(({ entry }) => {
    const opts =
      entry.options.length > 0
        ? ` (options: ${entry.options.map((o) => `${o.name}:${String(o.type)}`).join(', ')})`
        : '';
    return `- ${entry.id}: ${entry.description || entry.name}${opts}`;
  });

  return [
    'Based on this message to the Discord bot, which of the following commands is the most accurate?',
    'Output ONLY a compact JSON array, no markdown or prose.',
    'Item shapes: {"command":"<id>","args":["..."]} or {"chat":"..."} or {"error":"..."}.',
    'Preserve mentions (<@123>, <#123>, <@&123>) and durations (5m,1h,1d).',
    'Candidate commands:',
    ...lines,
  ].join('\n');
}
// validates and normalizes a raw parsed json element into a typed InterpretAction
function normalizeActionItem(item: unknown): InterpretAction | null {
  if (typeof item !== 'object' || item === null) {
    return null;
  }
  const record = item as Record<string, unknown>;
  const command = typeof record.command === 'string' ? record.command.trim() : '';
  const chat = typeof record.chat === 'string' ? record.chat.trim() : '';
  const errorText = typeof record.error === 'string' ? record.error.trim() : '';

  if (command.length === 0 && chat.length === 0 && errorText.length === 0) {
    return null;
  }

  const normalized: InterpretAction = {};
  if (command.length > 0) {
    normalized.command = command;
  }
  if (Array.isArray(record.args)) {
    normalized.args = record.args.map((arg) => String(arg)).filter((arg) => arg.length > 0);
  }
  if (chat.length > 0) {
    normalized.chat = chat;
  }
  if (errorText.length > 0) {
    normalized.error = errorText;
  }
  return normalized;
}

// extracts a validated array of InterpretAction values from raw llm text output
export function parseInterpreterResponse(rawContent: string | null | undefined): InterpretAction[] | null {
  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) {
    return null;
  }

  let cleaned = rawContent.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }

  const tryNormalize = (candidate: string): InterpretAction[] | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const actions = list
        .map((item) => normalizeActionItem(item))
        .filter((item): item is InterpretAction => item !== null);
      return actions.length > 0 ? actions : null;
    } catch {
      return null;
    }
  };

  const direct = tryNormalize(cleaned);
  if (direct !== null) {
    return direct;
  }

  // extract the first balanced json array when the model surrounds json with commentary
  const arrStart = cleaned.indexOf('[');
  if (arrStart === -1) {
    return null;
  }

  let depth = 0;
  let arrEnd = -1;
  let inString = false;
  let escaped = false;

  for (let i = arrStart; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) {
        arrEnd = i;
        break;
      }
    }
  }

  if (arrEnd === -1) {
    return null;
  }

  return tryNormalize(cleaned.slice(arrStart, arrEnd + 1));
}

// extracts positional arguments from natural language for deterministic offline fallback execution
function extractLocalFallbackArgs(userInput: string, entry: CommandCatalogEntry): string[] {
  const args: string[] = [];
  const mentions = userInput.match(/<@!?\d+>|<#\d+>|<@&\d+>/g);
  if (mentions !== null) {
    for (const mention of mentions) {
      args.push(mention);
    }
  }

  if (entry.name === 'wallpaper') {
    const cleaned = userInput
      .replace(
        /\b(?:uh+|um+|please|pls|can|you|could|give|me|find|show|get|send|a|an|the|wallpaper|wallpapers|wp|background|backgrounds|for)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned.length > 0 ? [cleaned] : [];
  }

  if (entry.name === 'googlesearch') {
    const cleaned = userInput
      .replace(
        /\b(?:uh+|um+|please|pls|can|you|could|google|search|websearch|lookup|look\s+up|find|for|about|on\s+google|on\s+the\s+web)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned.length > 0 ? [cleaned] : [];
  }

  if (entry.name === 'channel' && entry.subcommand === 'delete') {
    const channelMention = /<#(\d+)>/.exec(userInput);
    if (channelMention?.[1] !== undefined) {
      return [channelMention[1]];
    }
    const idMatch = /\b(\d{17,21})\b/.exec(userInput);
    if (idMatch?.[1] !== undefined) {
      return [idMatch[1]];
    }
    const cleaned = userInput
      .replace(
        /\b(?:uh+|um+|please|pls|can|you|could|would|just|the|this|that|a|an|delete|remove|del|destroy|drop|channel|thing|stuff|called|named)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned.length > 0 ? [cleaned] : [];
  }

  if (entry.name === 'channel' && entry.subcommand === 'create') {
    let type = 'text';
    if (/\b(?:voice|vc)\b/i.test(userInput)) {
      type = 'voice';
    } else if (/\bannouncement\b/i.test(userInput)) {
      type = 'announcement';
    }

    let working = userInput;
    let category: string | undefined;
    let createCategory = false;

    const catMatch =
      /\b(?:in|under|into)\s+(?:(?:a|the)\s+)?(new\s+)?category\s+["']?([a-zA-Z0-9 _-]+?)["']?$/i.exec(
        working,
      );
    if (catMatch !== null) {
      createCategory = Boolean(catMatch[1]);
      category = (catMatch[2] ?? '').trim();
      working = working.slice(0, catMatch.index).trim();
    }

    const name = working
      .replace(
        /\b(?:uh+|um+|please|pls|can|you|create|make|add|new|a|an|the|text|voice|vc|announcement|channel|called|named)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();

    const resolvedName = name.length > 0 ? name : 'new-channel';
    if (category !== undefined && category.length > 0) {
      return [resolvedName, type, category, createCategory ? 'true' : 'false'];
    }
    return [resolvedName, type];
  }

  if (entry.name === 'clear' || entry.name === 'purgeuser') {
    const numMatch = /\b(\d{1,3})\b/.exec(userInput);
    if (numMatch?.[1] !== undefined) {
      args.push(numMatch[1]);
    }
    return args;
  }

  if (entry.name === 'timeout' || entry.name === 'tempban') {
    const durMatch = /\b(\d+\s*(?:s|sec|m|min|h|hr|d|day|w))\b/i.exec(userInput);
    if (durMatch?.[1] !== undefined) {
      args.push(durMatch[1].replace(/\s+/g, ''));
    }
    return args;
  }

  if (entry.name === 'music' && entry.subcommand === 'play') {
    const stripped = userInput
      .replace(/^(?:please\s+)?(?:play|stream|listen(?:\s+to)?)\s+/i, '')
      .trim();
    if (stripped.length > 0) {
      return [stripped];
    }
  }

  return args;
}

// attempts deterministic local fuzzy matching when openrouter cannot respond
function resolveLocallyOrFail(
  userInput: string,
  catalog: CommandCatalogEntry[],
  reason: string,
): InterpretResult {
  const fuzzy = fuzzyMatchCommand(userInput, catalog);
  if (fuzzy !== null && fuzzy.confidence >= 0.75) {
    logger.info(
      `[OpenRouterInterpreter] resolved locally via fuzzy match (${fuzzy.method}, confidence=${String(fuzzy.confidence)}) -> ${fuzzy.entry.id} (${reason})`,
    );
    return {
      ok: true,
      modelUsed: null,
      usedFallbackModel: false,
      actions: [
        {
          command: fuzzy.entry.id,
          args: extractLocalFallbackArgs(userInput, fuzzy.entry),
        },
      ],
    };
  }

  return {
    ok: false,
    modelUsed: null,
    usedFallbackModel: false,
    actions: [],
    fallbackMessage:
      'I could not interpret that request right now. Try a direct command like /help, /automod panel, or /antiraid panel.',
  };
}

// executes a single openrouter completion call with strict timeout enforcement
async function postWithTimeout(
  httpPost: OpenRouterHttpPost,
  url: string,
  body: OpenRouterRequestBody,
  apiKey: string,
  timeoutMs: number,
): Promise<OpenRouterHttpResponse> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => {
    controller.abort(new Error(`OpenRouter request timed out after ${String(timeoutMs)}ms`));
  }, timeoutMs);

  let raceTimerHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    raceTimerHandle = setTimeout(() => {
      reject(new Error(`OpenRouter request timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);
  });

  try {
    const config: OpenRouterRequestConfig = {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://colorwall.xyz',
        'X-Title': 'Aero Discord Bot',
      },
      timeout: timeoutMs,
      signal: controller.signal,
    };

    return await Promise.race([httpPost(url, body, config), timeoutPromise]);
  } finally {
    clearTimeout(timeoutHandle);
    clearTimeout(raceTimerHandle);
  }
}

const defaultHttpPost: OpenRouterHttpPost = async (url, body, config) => {
  return axios.post(url, body, config);
};

// interprets a natural-language user request into structured bot actions via openrouter with model fallback and local fuzzy recovery
export async function interpretCommand(
  userInput: string,
  catalog: CommandCatalogEntry[],
  options: InterpretOptions = {},
): Promise<InterpretResult> {
  const trimmedInput = userInput.trim();
  if (trimmedInput.length === 0) {
    return {
      ok: false,
      modelUsed: null,
      usedFallbackModel: false,
      actions: [],
      fallbackMessage: 'Please tell me what command or setting you want to run.',
    };
  }

  const directFuzzy = fuzzyMatchCommand(trimmedInput, catalog);
  const candidates = findCommandCandidates(trimmedInput, catalog, 8);

  // step 1: resolve unambiguous local commands in 0ms without calling openrouter
  const isDirectUnambiguous =
    directFuzzy !== null &&
    directFuzzy.confidence >= 0.95 &&
    (directFuzzy.method === 'exact-id' ||
      directFuzzy.method === 'exact-prefix' ||
      directFuzzy.method === 'exact-slash' ||
      directFuzzy.method === 'control-phrase' ||
      directFuzzy.method === 'channel-phrase') &&
    (candidates.length <= 1 ||
      (candidates[0] !== undefined &&
        candidates[1] !== undefined &&
        candidates[0].score - candidates[1].score >= 0.15));

  if (isDirectUnambiguous && directFuzzy !== null && options.httpPost === undefined) {
    logger.info(
      `[OpenRouterInterpreter] resolved locally without LLM (${directFuzzy.method}, confidence=${String(directFuzzy.confidence)}) -> ${directFuzzy.entry.id}`,
    );
    return {
      ok: true,
      modelUsed: null,
      usedFallbackModel: false,
      actions: [
        {
          command: directFuzzy.entry.id,
          args: extractLocalFallbackArgs(trimmedInput, directFuzzy.entry),
        },
      ],
    };
  }

  const apiKey = (options.apiKey ?? process.env.OPENROUTER_API_KEY ?? '').trim();
  if (apiKey.length === 0) {
    logger.warn(
      '[OpenRouterInterpreter] OPENROUTER_API_KEY is missing; attempting local fuzzy resolution',
    );
    return resolveLocallyOrFail(trimmedInput, catalog, 'missing api key');
  }

  const endpoint = options.endpoint ?? OPENROUTER_ENDPOINT;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const httpPost = options.httpPost ?? defaultHttpPost;
  const { primaryModel, models } = buildModelChain(options);

  // step 2: when local search found candidate commands, ask the llm a focused disambiguation question with only those candidates
  const systemPrompt =
    candidates.length > 0
      ? buildCandidateDisambiguationPrompt(candidates)
      : buildInterpreterSystemPrompt(catalog);
  const messages: OpenRouterChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: trimmedInput },
  ];

  const failureReasons: string[] = [];

  for (const [index, model] of models.entries()) {
    const usedFallbackModel = index > 0 || model !== primaryModel;
    try {
      const response = await postWithTimeout(
        httpPost,
        endpoint,
        {
          model,
          messages,
          temperature: DEFAULT_TEMPERATURE,
          max_tokens: DEFAULT_MAX_TOKENS,
        },
        apiKey,
        timeoutMs,
      );

      const content = response.data?.choices?.[0]?.message?.content ?? null;
      const actions = parseInterpreterResponse(content);
      if (actions === null || actions.length === 0) {
        const parseErr = 'malformed or empty json response';
        failureReasons.push(`${model}: ${parseErr}`);
        logger.warn(
          `[OpenRouterInterpreter] model "${model}" returned invalid JSON output; trying next fallback`,
        );
        continue;
      }

      return {
        ok: true,
        modelUsed: model,
        usedFallbackModel,
        actions,
      };
    } catch (error: unknown) {
      const errMsg = formatErrorMessage(error);
      failureReasons.push(`${model}: ${errMsg}`);
      logger.warn(
        `[OpenRouterInterpreter] model "${model}" failed (${errMsg}); trying next fallback`,
      );
    }
  }

  logger.error(
    `[OpenRouterInterpreter] all OpenRouter models failed (${failureReasons.join(' | ')})`,
  );
  return resolveLocallyOrFail(trimmedInput, catalog, 'all models failed');
}
