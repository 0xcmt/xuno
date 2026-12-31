import { getScopeConfig } from './context.js';

export const MAX_PREFIX_LENGTH = 10;
export const MAX_PREFIXES_PER_SCOPE = 10;

/**
 * Global default prefix. NOTE: `process.env.PREFIX` is intentionally NOT used
 * because Unix systems (and Termux) set PREFIX to an install directory path.
 */
export function getDefaultPrefix() {
  const candidate = process.env.COMMAND_PREFIX || process.env.BOT_PREFIX || '!';
  return isValidPrefix(candidate) ? candidate.trim() : '!';
}

export function isValidPrefix(prefix) {
  if (typeof prefix !== 'string') return false;
  const p = prefix.trim();
  if (p.length < 1 || p.length > MAX_PREFIX_LENGTH) return false;
  if (/\s/.test(p)) return false;
  if (p.startsWith('/') || p.startsWith('<@')) return false;
  if (/^@?(everyone|here)$/i.test(p)) return false;
  if (p.includes('`') || p.includes('\n') || p.includes('\r')) return false;
  return true;
}

/**
 * Resolve all active prefixes for a config: primary `prefix` plus additional `prefixes`.
 */
export function getPrefixesForConfig(config = null) {
  const cfg = getScopeConfig(config) || {};
  const primary = typeof cfg.prefix === 'string' && isValidPrefix(cfg.prefix)
    ? cfg.prefix.trim()
    : getDefaultPrefix();

  const list = [primary];
  if (Array.isArray(cfg.prefixes)) {
    for (const item of cfg.prefixes) {
      if (typeof item === 'string' && isValidPrefix(item)) {
        const trimmed = item.trim();
        if (!list.includes(trimmed)) list.push(trimmed);
      }
      if (list.length >= MAX_PREFIXES_PER_SCOPE) break;
    }
  }

  // Legacy global prefix as a fallback prefix when scope prefix differs? Keep explicit only.
  return list;
}

export function getPrimaryPrefix(config = null) {
  return getPrefixesForConfig(config)[0] || getDefaultPrefix();
}

/**
 * Match message content against all configured prefixes (and bot mentions on Discord).
 * Longest prefixes are matched first so `!!` beats `!`.
 */
export function matchPrefixCommand(content, config = null, botId = null) {
  if (typeof content !== 'string' || !content) return null;

  const prefixes = getPrefixesForConfig(config);
  if (botId) {
    const mentionPrefixes = [`<@${botId}>`, `<@!${botId}>`];
    for (const mention of mentionPrefixes) {
      if (content.startsWith(mention)) {
        const rest = content.slice(mention.length).trimStart();
        if (rest) {
          return buildParsed(rest, mention);
        }
      }
    }
  }

  const sorted = [...prefixes].sort((a, b) => b.length - a.length);
  for (const prefix of sorted) {
    if (content.startsWith(prefix)) {
      const rest = content.slice(prefix.length);
      if (!rest || !rest.trim()) return null;
      return buildParsed(rest, prefix);
    }
  }
  return null;
}

function buildParsed(rest, matchedPrefix) {
  const trimmed = rest.trimStart();
  const spaceIdx = trimmed.search(/\s/);
  const rawName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const argsString = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();
  if (!rawName) return null;
  return {
    matchedPrefix,
    commandName: rawName.toLowerCase(),
    argsString,
    args: splitArgs(argsString),
  };
}

/**
 * Quote-aware argument splitter supporting "double" and 'single' quoted strings.
 */
export function splitArgs(input) {
  if (!input) return [];
  const args = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && input[i + 1] === quote) {
        current += quote;
        i++;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (current || hasToken) {
        args.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
    }
  }
  if (current || hasToken) args.push(current);
  return args;
}
