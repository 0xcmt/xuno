import { DEFAULT_TEXTS } from './defaults.js';
import { getScopeConfig } from './context.js';
import { getBrandingForConfig } from './branding.js';
import { getPrimaryPrefix, getPrefixesForConfig } from './prefixes.js';

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

let globalTextOverrides = loadEnvTextOverrides();

function loadEnvTextOverrides() {
  try {
    if (!process.env.BOT_TEXT_OVERRIDES) return {};
    const parsed = JSON.parse(process.env.BOT_TEXT_OVERRIDES);
    return sanitizeTextMap(parsed);
  } catch {
    return {};
  }
}

export function sanitizeTextMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    if (UNSAFE_KEYS.has(k)) continue;
    if (typeof k !== 'string' || k.length < 2 || k.length > 120) continue;
    if (typeof v === 'string' && v.length <= 4000) {
      out[k] = v;
    }
  }
  return out;
}

export function setGlobalTextOverrides(overrides = {}) {
  globalTextOverrides = sanitizeTextMap(overrides);
}

export function getGlobalTextOverrides() {
  return { ...globalTextOverrides };
}

/**
 * Normalize a key so legacy callers using `getBotMessage('noPermission')` resolve `messages.noPermission`.
 */
export function normalizeTextKey(key) {
  if (typeof key !== 'string') return String(key || '');
  const trimmed = key.trim();
  if (Object.prototype.hasOwnProperty.call(DEFAULT_TEXTS, trimmed)) return trimmed;
  if (`messages.${trimmed}` && Object.prototype.hasOwnProperty.call(DEFAULT_TEXTS, `messages.${trimmed}`)) {
    return `messages.${trimmed}`;
  }
  // Legacy botConfig.messages aliases
  if (DEFAULT_TEXTS[`messages.${trimmed}`]) return `messages.${trimmed}`;
  return trimmed;
}

export function isValidTextKey(key) {
  if (typeof key !== 'string') return false;
  if (key.length < 2 || key.length > 120) return false;
  if (!/^[a-zA-Z0-9_.-]+$/.test(key)) return false;
  return key.split('.').every((seg) => !UNSAFE_KEYS.has(seg));
}

/**
 * Safely interpolate {placeholder} tokens. Unknown placeholders are preserved verbatim
 * so custom templates never lose meaningful tokens.
 */
export function interpolate(template, vars = {}) {
  if (typeof template !== 'string') return '';
  if (!vars || typeof vars !== 'object') return template;
  return template.replace(PLACEHOLDER_RE, (match, name) => {
    if (Object.prototype.hasOwnProperty.call(vars, name) && vars[name] !== undefined && vars[name] !== null) {
      return String(vars[name]);
    }
    return match;
  });
}

export function extractPlaceholders(template) {
  if (typeof template !== 'string') return [];
  const found = new Set();
  let m;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((m = PLACEHOLDER_RE.exec(template)) !== null) {
    found.add(m[1]);
  }
  return [...found];
}

function getLegacyGlobalText(normalizedKey) {
  // Read lazily to avoid static circular dependency with config/bot.js
  try {
    const globalMessages = globalThis.__XUTO_LEGACY_MESSAGES__;
    if (globalMessages && normalizedKey.startsWith('messages.')) {
      const shortKey = normalizedKey.slice('messages.'.length);
      if (typeof globalMessages[shortKey] === 'string') return globalMessages[shortKey];
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Resolve any text by catalog key with per-scope override -> global override -> legacy botConfig -> default.
 */
export function resolveText(key, vars = {}, config = null) {
  const cfg = getScopeConfig(config);
  const normalizedKey = normalizeTextKey(key);

  let template;
  if (cfg?.texts && Object.prototype.hasOwnProperty.call(cfg.texts, normalizedKey) && typeof cfg.texts[normalizedKey] === 'string') {
    template = cfg.texts[normalizedKey];
  } else if (Object.prototype.hasOwnProperty.call(globalTextOverrides, normalizedKey)) {
    template = globalTextOverrides[normalizedKey];
  } else {
    template = getLegacyGlobalText(normalizedKey);
    if (template === undefined) template = DEFAULT_TEXTS[normalizedKey] ?? key;
  }

  const branding = getBrandingForConfig(cfg);
  const builtins = {
    botName: branding.name,
    brand: branding.name,
    prefix: getPrimaryPrefix(cfg || {}),
    prefixes: getPrefixesForConfig(cfg || {}).join(', '),
  };

  return interpolate(template, { ...builtins, ...(vars || {}) });
}

/**
 * Build full catalog listing for dashboards and web UI.
 */
export function getTextCatalog(config = null, options = {}) {
  const cfg = getScopeConfig(config);
  const overrides = cfg?.texts || {};
  const { category = null, query = null, limit = 500 } = options;
  const q = query ? String(query).toLowerCase() : null;

  const entries = [];
  for (const [key, defaultValue] of Object.entries(DEFAULT_TEXTS)) {
    const group = key.split('.')[0];
    if (category && group !== category) continue;
    const effective = typeof overrides[key] === 'string' ? overrides[key] : defaultValue;
    if (q && !key.toLowerCase().includes(q) && !effective.toLowerCase().includes(q)) continue;
    entries.push({
      key,
      category: group,
      default: defaultValue,
      value: effective,
      customized: typeof overrides[key] === 'string' && overrides[key] !== defaultValue,
      placeholders: [...new Set([...extractPlaceholders(defaultValue), ...extractPlaceholders(effective)])],
    });
    if (entries.length >= limit) break;
  }

  return entries;
}

export function getTextCategories() {
  return [...new Set(Object.keys(DEFAULT_TEXTS).map((k) => k.split('.')[0]))].sort();
}
