// Unified per-scope (Discord guild / Telegram chat) configuration service.
// Backed by the shared database wrapper (PostgreSQL with automatic memory fallback),
// with write-through TTL caching for fast reads and pluggable storage for tests.

import { normalizeGuildConfig, validateGuildConfigOrThrow } from '../utils/schemas.js';
import { GUILD_CONFIG_DEFAULTS } from '../config/guild/guildConfigDefaults.js';
import { createError, ErrorTypes } from '../utils/errorHandler.js';
import { isValidPrefix, getDefaultPrefix, MAX_PREFIXES_PER_SCOPE } from './prefixes.js';
import { isValidTextKey, sanitizeTextMap } from './textCatalog.js';
import { isValidHexColor, normalizeHexColor } from './branding.js';
import {
  resolveCanonicalCommand,
  buildInvocationIndex,
  validateCommandOverridePatch,
  getCommandOverride,
  isProtectedCommandName,
} from './commandConfig.js';
import { PROTECTED_COMMANDS, normalizeCategoryKey } from '../config/commands/commandCategories.js';

const DEFAULT_CACHE_TTL_MS = Number(process.env.SCOPE_CONFIG_CACHE_TTL_MS) || 5000;
const MAX_CACHE_ENTRIES = 5000;

const configCache = new Map();
const configHistory = new Map();
const HISTORY_LIMIT = 100;

let storageAdapter = null;
let defaultStoragePromise = null;

export function normalizePlatform(platform) {
  const p = String(platform || 'discord').toLowerCase();
  if (p === 'telegram' || p === 'tg') return 'telegram';
  return 'discord';
}

/**
 * Storage key for a scope. Discord keys keep legacy `guild:{id}:config` format
 * so existing Discord servers retain their configuration seamlessly.
 */
export function getScopeStorageKey(platform, scopeId) {
  const p = normalizePlatform(platform);
  const id = String(scopeId ?? '').trim();
  if (!id) throw new Error('scopeId is required');
  if (p === 'telegram') {
    return `guild:tg_${id}:config`;
  }
  return `guild:${id}:config`;
}

async function getStorageAdapter() {
  if (storageAdapter) return storageAdapter;
  if (!defaultStoragePromise) {
    defaultStoragePromise = (async () => {
      const { db } = await import('../utils/database/wrapper.js');
      if (!db.initialized) {
        await db.initialize();
      }
      return {
        get: (key, fallback) => db.get(key, fallback),
        set: (key, value) => db.set(key, value),
        delete: (key) => db.delete(key),
      };
    })().catch((err) => {
      defaultStoragePromise = null;
      throw err;
    });
  }
  return defaultStoragePromise;
}

export function setScopeConfigStorageAdapter(adapter) {
  storageAdapter = adapter;
  clearScopeConfigCache();
}

export function clearScopeConfigCache(platform = null, scopeId = null) {
  if (!platform) {
    configCache.clear();
    return;
  }
  if (scopeId !== null && scopeId !== undefined) {
    configCache.delete(`${normalizePlatform(platform)}:${scopeId}`);
  } else {
    const prefix = `${normalizePlatform(platform)}:`;
    for (const key of configCache.keys()) {
      if (key.startsWith(prefix)) configCache.delete(key);
    }
  }
}

function cacheGet(cacheKey) {
  const entry = configCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    configCache.delete(cacheKey);
    return null;
  }
  return entry.config;
}

function cacheSet(cacheKey, config) {
  if (configCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = configCache.keys().next().value;
    if (oldestKey) configCache.delete(oldestKey);
  }
  configCache.set(cacheKey, { config, expiresAt: Date.now() + DEFAULT_CACHE_TTL_MS });
}

export function normalizeScopeConfig(raw = {}) {
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const merged = { ...GUILD_CONFIG_DEFAULTS, ...base };
  if (!base.prefix) merged.prefix = getDefaultPrefix();
  merged.prefixes = Array.isArray(base.prefixes) ? base.prefixes : [];
  merged.texts = sanitizeTextMap(base.texts || {});
  merged.branding = base.branding && typeof base.branding === 'object' ? { ...base.branding } : {};
  merged.commandOverrides = base.commandOverrides && typeof base.commandOverrides === 'object' ? { ...base.commandOverrides } : {};
  return normalizeGuildConfig(merged, { ...GUILD_CONFIG_DEFAULTS, prefix: merged.prefix });
}

export async function getScopeConfig(platform, scopeId, options = {}) {
  const p = normalizePlatform(platform);
  const cacheKey = `${p}:${scopeId}`;
  if (!options.fresh) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }
  const adapter = await getStorageAdapter();
  const key = getScopeStorageKey(p, scopeId);
  const raw = await adapter.get(key, null);
  const config = normalizeScopeConfig(raw || {});
  cacheSet(cacheKey, config);
  return config;
}

function recordHistory(scopeKey, entry) {
  if (!configHistory.has(scopeKey)) configHistory.set(scopeKey, []);
  const list = configHistory.get(scopeKey);
  list.push({ ...entry, timestamp: new Date().toISOString() });
  if (list.length > HISTORY_LIMIT) list.shift();
}

export function getScopeConfigHistory(platform, scopeId, limit = 25) {
  const key = `${normalizePlatform(platform)}:${scopeId}`;
  return (configHistory.get(key) || []).slice(-limit).reverse();
}

function deepMergeSection(base, patch) {
  if (patch === null) return {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  return { ...(base || {}), ...patch };
}

export async function saveScopeConfig(platform, scopeId, nextConfig, meta = {}) {
  const p = normalizePlatform(platform);
  const validated = validateGuildConfigOrThrow(normalizeScopeConfig(nextConfig), {
    guildId: String(scopeId),
    platform: p,
  });
  const adapter = await getStorageAdapter();
  const storageKey = getScopeStorageKey(p, scopeId);
  const saved = await adapter.set(storageKey, validated);
  if (saved === false) {
    throw createError('Scope config write rejected', ErrorTypes.DATABASE, 'Failed to save configuration. Please try again.', { scopeId });
  }
  cacheSet(`${p}:${scopeId}`, validated);
  if (meta.section || meta.key) {
    recordHistory(`${p}:${scopeId}`, {
      section: meta.section || meta.key,
      actorId: meta.actorId || null,
      source: meta.source || 'api',
      summary: meta.summary || null,
    });
  }
  return validated;
}

export async function updateScopeConfig(platform, scopeId, updates, meta = {}) {
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const patch = typeof updates === 'function' ? await updates(current) : updates;
  if (!patch || typeof patch !== 'object') return current;

  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (key === 'texts' || key === 'commandOverrides') {
      next[key] = deepMergeSection(current[key], value);
    } else if (key === 'branding' && value && typeof value === 'object') {
      next.branding = {
        ...(current.branding || {}),
        ...value,
        colors: value.colors === null ? {} : deepMergeSection(current.branding?.colors, value.colors),
      };
    } else if (value === null && (key === 'welcomeMessage' || key === 'goodbyeMessage')) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return saveScopeConfig(platform, scopeId, next, meta);
}

// ---------------- Prefix operations ----------------

export async function setScopePrefixes(platform, scopeId, { primary, additional = null }, meta = {}) {
  const patch = {};
  if (primary !== undefined) {
    if (!isValidPrefix(primary)) {
      throw createError('Invalid prefix', ErrorTypes.VALIDATION, 'Prefix must be 1–10 non-space characters and cannot start with `/` or `<@`.');
    }
    patch.prefix = primary.trim();
  }
  if (additional !== null && additional !== undefined) {
    const clean = [...new Set(additional.map((p) => String(p || '').trim()))].filter(Boolean);
    for (const p of clean) {
      if (!isValidPrefix(p)) throw createError('Invalid prefix', ErrorTypes.VALIDATION, `Invalid additional prefix: "${p}"`);
    }
    const primaryValue = patch.prefix || (await getScopeConfig(platform, scopeId)).prefix;
    patch.prefixes = clean.filter((p) => p !== primaryValue).slice(0, MAX_PREFIXES_PER_SCOPE - 1);
  }
  const updated = await updateScopeConfig(platform, scopeId, patch, { ...meta, section: 'prefix' });
  return updated;
}

export async function addScopePrefix(platform, scopeId, prefix, meta = {}) {
  if (!isValidPrefix(prefix)) {
    throw createError('Invalid prefix', ErrorTypes.VALIDATION, 'Prefix must be 1–10 non-space characters.');
  }
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const list = [current.prefix, ...(current.prefixes || [])].filter(Boolean);
  if (!list.includes(prefix.trim())) list.push(prefix.trim());
  if (list.length > MAX_PREFIXES_PER_SCOPE) {
    throw createError('Too many prefixes', ErrorTypes.VALIDATION, `You can configure at most ${MAX_PREFIXES_PER_SCOPE} prefixes.`);
  }
  return setScopePrefixes(platform, scopeId, { primary: list[0], additional: list.slice(1) }, meta);
}

export async function removeScopePrefix(platform, scopeId, prefix, meta = {}) {
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const clean = String(prefix || '').trim();
  const all = [current.prefix, ...(current.prefixes || [])].filter(Boolean);
  const remaining = all.filter((p) => p !== clean);
  if (remaining.length === all.length) {
    throw createError('Prefix not found', ErrorTypes.VALIDATION, `Prefix \`${clean}\` is not configured.`);
  }
  const nextPrimary = remaining[0] || getDefaultPrefix();
  return setScopePrefixes(platform, scopeId, { primary: nextPrimary, additional: remaining.slice(1) }, meta);
}

// ---------------- Text operations ----------------

export async function setScopeText(platform, scopeId, key, value, meta = {}) {
  if (!isValidTextKey(key)) {
    throw createError('Invalid text key', ErrorTypes.VALIDATION, 'Text key may only contain letters, numbers, dots, `_` and `-` (max 120 chars).');
  }
  if (typeof value !== 'string' || value.length > 4000) {
    throw createError('Invalid text value', ErrorTypes.VALIDATION, 'Text value must be a string of at most 4000 characters.');
  }
  return updateScopeConfig(platform, scopeId, { texts: { [key]: value } }, { ...meta, section: `text:${key}` });
}

export async function resetScopeText(platform, scopeId, key, meta = {}) {
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const texts = { ...(current.texts || {}) };
  delete texts[key];
  return saveScopeConfig(platform, scopeId, { ...current, texts }, { ...meta, section: `text:${key}`, summary: 'reset' });
}

// ---------------- Branding operations ----------------

export function validateBrandingPatch(patch = {}) {
  const clean = {};
  const errors = [];

  if ('name' in patch) {
    if (patch.name === null || patch.name === '') clean.name = undefined;
    else if (typeof patch.name === 'string' && patch.name.trim().length <= 64) clean.name = patch.name.trim();
    else errors.push('Brand name must be 1–64 characters.');
  }
  if ('footerText' in patch) {
    if (patch.footerText === null || typeof patch.footerText === 'string') clean.footerText = String(patch.footerText ?? '').slice(0, 200);
    else errors.push('footerText must be a string up to 200 characters.');
  }
  for (const field of ['footerIcon', 'thumbnail']) {
    if (field in patch) {
      const v = patch[field];
      if (v === null || v === '') {
        clean[field] = null;
      } else if (typeof v === 'string' && /^https?:\/\//i.test(v) && v.length < 512) {
        clean[field] = v;
      } else {
        errors.push(`${field} must be a valid http(s) URL (or empty to clear).`);
      }
    }
  }
  if ('authorName' in patch) {
    clean.authorName = patch.authorName ? String(patch.authorName).slice(0, 128) : null;
  }
  for (const field of ['showFooter', 'stripEmojis']) {
    if (field in patch) clean[field] = Boolean(patch[field]);
  }
  if (patch.colors && typeof patch.colors === 'object') {
    clean.colors = {};
    const allowedColorKeys = new Set(['primary', 'secondary', 'success', 'error', 'warning', 'info']);
    for (const [ck, cv] of Object.entries(patch.colors)) {
      if (!allowedColorKeys.has(ck)) {
        errors.push(`Unknown color key "${ck}". Allowed: ${[...allowedColorKeys].join(', ')}.`);
        continue;
      }
      if (cv === null || cv === '') {
        clean.colors[ck] = undefined;
        continue;
      }
      if (!isValidHexColor(cv)) {
        errors.push(`Color "${ck}" must be a hex color like #5865F2.`);
      } else {
        clean.colors[ck] = normalizeHexColor(cv);
      }
    }
  }
  return { clean, errors };
}

export async function updateScopeBranding(platform, scopeId, patch, meta = {}) {
  const { clean, errors } = validateBrandingPatch(patch);
  if (errors.length) {
    throw createError('Invalid branding settings', ErrorTypes.VALIDATION, errors.join(' '));
  }
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const nextBranding = { ...(current.branding || {}) };
  for (const [k, v] of Object.entries(clean)) {
    if (k === 'colors') continue;
    if (v === undefined) delete nextBranding[k];
    else nextBranding[k] = v;
  }
  if (patch.colors && typeof patch.colors === 'object') {
    const nextColors = { ...(nextBranding.colors || {}) };
    for (const [ck, cv] of Object.entries(patch.colors)) {
      if (cv === null || cv === '' || cv === undefined) delete nextColors[ck];
      else nextColors[ck] = normalizeHexColor(cv);
    }
    nextBranding.colors = nextColors;
  }
  return saveScopeConfig(platform, scopeId, { ...current, branding: nextBranding }, { ...meta, section: 'branding' });
}

// ---------------- Command operations ----------------

/**
 * Resolve a command reference for configuration edits (rename, unhide, reset, toggle).
 * Unlike user-invocation lookup, this still resolves canonical names whose original
 * invocation name was hidden via `disableOriginalName`, so admins can always edit/reset them.
 */
function resolveScopeCommandTarget(inputName, commandsSource, config) {
  const clean = String(inputName || '').trim().toLowerCase().replace(/^[@/]+/, '');
  if (!clean) return null;
  const invoked = resolveCanonicalCommand(clean, commandsSource, config);
  if (invoked) return invoked;

  const index = buildInvocationIndex(commandsSource, config);
  if (index.descriptors.has(clean)) return clean;
  if (config?.commandOverrides && Object.prototype.hasOwnProperty.call(config.commandOverrides, clean)) return clean;
  return null;
}

export async function updateScopeCommand(platform, scopeId, commandName, patch, commandsSource, meta = {}) {
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const canonical = resolveScopeCommandTarget(commandName, commandsSource, current);
  if (!canonical || !buildInvocationIndex(commandsSource, current).descriptors.has(canonical)) {
    throw createError('Unknown command', ErrorTypes.VALIDATION, `No command matching \`${commandName}\` was found.`);
  }

  // Merge requested patch onto stored raw override so omitted fields are preserved cleanly
  const storedRaw = (current.commandOverrides && current.commandOverrides[canonical]) || {};
  const mergedInput = { ...storedRaw, ...patch };
  const validation = validateCommandOverridePatch(canonical, mergedInput, commandsSource, current);
  if (!validation.valid) {
    throw createError('Invalid command settings', ErrorTypes.VALIDATION, validation.errors.join('\n'), { errors: validation.errors });
  }

  const commandOverrides = { ...(current.commandOverrides || {}), [canonical]: validation.value };
  const disabledCommands = { ...(current.disabledCommands || {}) };
  if (validation.value.enabled === false && !isProtectedCommandName(canonical)) {
    disabledCommands[canonical] = true;
  } else {
    delete disabledCommands[canonical];
  }

  const updated = await updateScopeConfig(
    platform,
    scopeId,
    { commandOverrides, disabledCommands },
    { ...meta, section: `command:${canonical}` },
  );
  return { canonicalName: canonical, override: getCommandOverride(updated, canonical), config: updated };
}

export async function resetScopeCommand(platform, scopeId, commandName, commandsSource, meta = {}) {
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const canonical = resolveScopeCommandTarget(commandName, commandsSource, current) || String(commandName).toLowerCase();
  const commandOverrides = { ...(current.commandOverrides || {}) };
  delete commandOverrides[canonical];
  const disabledCommands = { ...(current.disabledCommands || {}) };
  delete disabledCommands[canonical];
  const updated = await saveScopeConfig(platform, scopeId, { ...current, commandOverrides, disabledCommands }, { ...meta, section: `command:${canonical}`, summary: 'reset' });
  return updated;
}

export async function setScopeCommandEnabled(platform, scopeId, commandName, enabled, commandsSource, meta = {}) {
  const canonical = resolveScopeCommandTarget(commandName, commandsSource, await getScopeConfig(platform, scopeId));
  if (!canonical) throw createError('Unknown command', ErrorTypes.VALIDATION, `Unknown command \`${commandName}\`.`);
  if (!enabled && (isProtectedCommandName(canonical) || PROTECTED_COMMANDS.has(canonical))) {
    throw createError('Protected command', ErrorTypes.VALIDATION, `\`${canonical}\` cannot be disabled because it is needed to manage settings.`);
  }
  return updateScopeCommand(platform, scopeId, canonical, { enabled: Boolean(enabled) }, commandsSource, meta);
}

export async function setScopeCategoryEnabled(platform, scopeId, categoryName, enabled, meta = {}) {
  const current = await getScopeConfig(platform, scopeId, { fresh: true });
  const disabledCategories = { ...(current.disabledCategories || {}) };
  const key = normalizeCategoryKey(categoryName);
  if (enabled) delete disabledCategories[key];
  else disabledCategories[key] = true;
  return updateScopeConfig(platform, scopeId, { disabledCategories }, { ...meta, section: `category:${key}` });
}

/**
 * Export a clean configuration snapshot (useful for backup, import, and web UI).
 */
export function exportScopeConfigSnapshot(config) {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    config: {
      prefix: config.prefix,
      prefixes: config.prefixes || [],
      texts: config.texts || {},
      branding: config.branding || {},
      commandOverrides: config.commandOverrides || {},
      disabledCommands: config.disabledCommands || {},
      disabledCategories: config.disabledCategories || {},
      modRole: config.modRole || null,
      adminRole: config.adminRole || null,
      welcomeChannel: config.welcomeChannel || null,
      welcomeMessage: config.welcomeMessage || null,
      goodbyeMessage: config.goodbyeMessage || null,
      welcomeEnabled: config.welcomeEnabled !== false,
      goodbyeEnabled: config.goodbyeEnabled !== false,
      verification: config.verification || undefined,
      leveling: config.leveling || undefined,
      logging: config.logging || undefined,
    },
  };
}
