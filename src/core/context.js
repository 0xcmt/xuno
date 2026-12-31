// AsyncLocalStorage-based execution scope for platform-agnostic branding, text and prefix resolution.
// Allows existing helpers (getBotMessage, createEmbed, getColor, getCommandPrefix) to automatically
// pick up per-guild / per-chat configuration on both Discord and Telegram without global mutable state.

import { AsyncLocalStorage } from 'node:async_hooks';

const scopeStorage = new AsyncLocalStorage();

/**
 * Scope shape:
 * {
 *   platform: 'discord' | 'telegram' | 'web',
 *   guildId?: string,          // Discord guild ID or Telegram chat ID as string
 *   userId?: string,
 *   channelId?: string,
 *   config?: object,           // Normalized scope configuration (prefix, texts, branding, ...)
 *   prefixes?: string[],       // Pre-resolved active prefixes
 *   commandName?: string,      // Canonical command being executed (if any)
 * }
 */
export function runInScope(scope, fn) {
  const parent = scopeStorage.getStore();
  const merged = { ...(parent || {}), ...scope };
  if (parent?.config && scope?.config && parent.config !== scope.config) {
    merged.config = { ...parent.config, ...scope.config };
  }
  return scopeStorage.run(merged, fn);
}

export function getScope() {
  return scopeStorage.getStore() || null;
}

export function getScopeConfig(overrideConfig = null) {
  return overrideConfig || scopeStorage.getStore()?.config || null;
}

export function getScopePlatform() {
  return scopeStorage.getStore()?.platform || null;
}
