// Platform-agnostic command configuration engine:
// per-command renames, aliases, toggles, descriptions, cooldowns, and access rules.

import { COMMAND_PERMISSION_LEVELS } from './defaults.js';
import { PROTECTED_COMMANDS } from '../config/commands/commandCategories.js';
import { commandAliases as STATIC_COMMAND_ALIASES } from '../config/commands/commandAliases.js';

const COMMAND_NAME_RE = /^[a-z0-9_-]{1,32}$/;
const USER_REF_RE = /^[a-zA-Z0-9_@-]{1,64}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const PERMISSION_BITS = {
  ADMINISTRATOR: 1n << 3n,
  BAN_MEMBERS: 1n << 2n,
  KICK_MEMBERS: 1n << 1n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_GUILD: 1n << 5n,
  VIEW_AUDIT_LOG: 1n << 7n,
  MANAGE_MESSAGES: 1n << 13n,
  MODERATE_MEMBERS: 1n << 40n,
  MANAGE_ROLES: 1n << 28n,
};

export function isValidCommandName(name) {
  return typeof name === 'string' && COMMAND_NAME_RE.test(name.toLowerCase()) && name.trim().length > 0;
}

export function isProtectedCommandName(name) {
  return PROTECTED_COMMANDS.has(String(name || '').toLowerCase());
}

/**
 * Derive a logical permission level from Discord default_member_permissions.
 */
export function derivePermissionLevelFromBitfield(bitfield) {
  if (bitfield === null || bitfield === undefined) return 'everyone';
  let bits;
  try {
    bits = BigInt(bitfield);
  } catch {
    return 'everyone';
  }
  if (bits === 0n) return 'everyone';
  if (bits & PERMISSION_BITS.ADMINISTRATOR || bits & PERMISSION_BITS.MANAGE_GUILD) return 'admin';
  if (
    bits & PERMISSION_BITS.BAN_MEMBERS ||
    bits & PERMISSION_BITS.KICK_MEMBERS ||
    bits & PERMISSION_BITS.MANAGE_CHANNELS ||
    bits & PERMISSION_BITS.VIEW_AUDIT_LOG ||
    bits & PERMISSION_BITS.MANAGE_MESSAGES ||
    bits & PERMISSION_BITS.MODERATE_MEMBERS ||
    bits & PERMISSION_BITS.MANAGE_ROLES
  ) {
    return 'moderator';
  }
  return 'everyone';
}

function normalizeAliases(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().toLowerCase().replace(/^[@/!]+/, '');
    if (!isValidCommandName(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

function cleanUserRef(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^<@!?/, '')
    .replace(/>$/, '')
    .replace(/^@/, '')
    .toLowerCase();
}

function normalizeUserRefs(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = cleanUserRef(item);
    if (!USER_REF_RE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 100) break;
  }
  return out;
}

export function normalizeCommandOverride(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const name = typeof src.name === 'string' && isValidCommandName(src.name.trim().toLowerCase())
    ? src.name.trim().toLowerCase()
    : null;
  const description = typeof src.description === 'string' && src.description.trim()
    ? src.description.trim().slice(0, 100)
    : null;
  const cooldown = src.cooldown === null || src.cooldown === undefined || src.cooldown === ''
    ? null
    : Number.isFinite(Number(src.cooldown)) && Number(src.cooldown) >= 0 && Number(src.cooldown) <= 3600
      ? Number(src.cooldown)
      : null;

  return {
    enabled: src.enabled !== false,
    name,
    description,
    aliases: normalizeAliases(src.aliases),
    cooldown,
    permissionLevel: COMMAND_PERMISSION_LEVELS.includes(src.permissionLevel) ? src.permissionLevel : 'default',
    allowedUsers: normalizeUserRefs(src.allowedUsers),
    blockedUsers: normalizeUserRefs(src.blockedUsers),
    disableOriginalName: Boolean(src.disableOriginalName),
  };
}

export function getCommandOverridesMap(config) {
  const raw = config?.commandOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(key)) continue;
    out[key.toLowerCase()] = normalizeCommandOverride(value);
  }
  return out;
}

export function getCommandOverride(config, canonicalName) {
  const key = String(canonicalName || '').toLowerCase();
  const map = getCommandOverridesMap(config);
  const base = normalizeCommandOverride(map[key] || {});
  const legacyDisabled = config?.disabledCommands && config.disabledCommands[key] === true;
  if (legacyDisabled && !isProtectedCommandName(key)) {
    base.enabled = false;
  }
  if (isProtectedCommandName(key)) {
    base.enabled = true;
  }
  return base;
}

/**
 * Normalize any commands container (Discord Collection, Map, array, plain object)
 * into descriptors keyed by canonical lowercase name.
 */
export function normalizeCommandsSource(commandsSource) {
  const result = new Map();
  if (!commandsSource) return result;

  let entries;
  if (typeof commandsSource.values === 'function' && typeof commandsSource.get === 'function') {
    entries = [...commandsSource.entries()];
  } else if (Array.isArray(commandsSource)) {
    entries = commandsSource.map((c) => [c.data?.name || c.name, c]);
  } else if (typeof commandsSource === 'object') {
    entries = Object.entries(commandsSource);
  } else {
    return result;
  }

  for (const [key, cmd] of entries) {
    if (!cmd) continue;
    const json = typeof cmd.data?.toJSON === 'function' ? cmd.data.toJSON() : (cmd.data || {});
    const canonical = String(json.name || cmd.name || key || '').toLowerCase();
    if (!canonical || result.has(canonical)) continue;

    const rawPerms = json.default_member_permissions ?? cmd.data?.default_member_permissions ?? null;
    let perms = null;
    if (rawPerms !== null && rawPerms !== undefined) {
      try { perms = BigInt(rawPerms); } catch { perms = null; }
    }

    const rawAliases = Array.isArray(cmd.aliases) ? cmd.aliases : (Array.isArray(json.aliases) ? json.aliases : []);
    result.set(canonical, {
      canonicalName: canonical,
      command: cmd,
      data: json,
      description: cmd.description || json.description || '',
      category: cmd.category || 'Core',
      defaultPermissions: perms,
      defaultPermissionLevel: cmd.permissionLevel || derivePermissionLevelFromBitfield(perms),
      cooldown: Number(cmd.cooldown ?? json.cooldown ?? 3) || 0,
      guildOnly: json.dm_permission === false || cmd.guildOnly === true,
      staticDescriptorAliases: rawAliases.map((a) => String(a).toLowerCase().trim()).filter(isValidCommandName),
    });
  }
  return result;
}

/**
 * Build fast lookup tables for a given command set + config.
 */
export function buildInvocationIndex(commandsSource, config = {}) {
  const descriptors = normalizeCommandsSource(commandsSource);
  const overrides = getCommandOverridesMap(config);

  const customNameMap = new Map();      // override.name -> canonical
  const canonicalMap = new Map();       // canonical -> canonical (when invocable)
  const customAliasMap = new Map();     // custom alias -> canonical
  const staticAliasMap = new Map();     // built-in alias -> canonical
  const descriptorAliasMap = new Map(); // per-descriptor static aliases -> canonical

  const releasedCanonicals = new Set();

  // Reserve canonical names (that aren't explicitly released by disableOriginalName)
  for (const [canonical] of descriptors) {
    const ov = overrides[canonical];
    const released = Boolean(!isProtectedCommandName(canonical) && ov?.disableOriginalName && ov?.name);
    if (released) releasedCanonicals.add(canonical);
    else canonicalMap.set(canonical, canonical);
  }

  // Custom renames claim their name (cannot steal protected command canonical names)
  for (const [canonical, ovRaw] of Object.entries(overrides)) {
    const ov = normalizeCommandOverride(ovRaw);
    if (!descriptors.has(canonical) || !ov.name) continue;
    if (isProtectedCommandName(ov.name) && ov.name !== canonical) continue;
    if (canonicalMap.has(ov.name) && canonicalMap.get(ov.name) !== canonical) {
      // Collision with another command's canonical name — skip custom name claim
      continue;
    }
    customNameMap.set(ov.name, canonical);
  }

  // Custom aliases (cannot override canonical or custom names of other commands)
  for (const [canonical, ovRaw] of Object.entries(overrides)) {
    const ov = normalizeCommandOverride(ovRaw);
    if (!descriptors.has(canonical)) continue;
    for (const alias of ov.aliases) {
      if (releasedCanonicals.has(alias) || (isProtectedCommandName(alias) && alias !== canonical)) continue;
      if (canonicalMap.has(alias) || customNameMap.has(alias)) continue;
      if (!customAliasMap.has(alias)) customAliasMap.set(alias, canonical);
    }
  }

  // Static aliases from config/commands/commandAliases.js
  for (const [aliasRaw, targetRaw] of Object.entries(STATIC_COMMAND_ALIASES)) {
    const alias = String(aliasRaw).toLowerCase();
    const target = String(targetRaw).toLowerCase();
    if (alias === target || releasedCanonicals.has(alias)) continue;
    if (!descriptors.has(target)) continue;
    if (canonicalMap.has(alias) || customNameMap.has(alias) || customAliasMap.has(alias)) continue;
    staticAliasMap.set(alias, target);
  }

  // Per-descriptor aliases (e.g. Telegram command descriptors declaring aliases: ['xp', 'level'])
  for (const [canonical, desc] of descriptors.entries()) {
    for (const alias of desc.staticDescriptorAliases || []) {
      if (alias === canonical || releasedCanonicals.has(alias)) continue;
      if (canonicalMap.has(alias) || customNameMap.has(alias) || customAliasMap.has(alias) || staticAliasMap.has(alias)) continue;
      if (!descriptorAliasMap.has(alias)) descriptorAliasMap.set(alias, canonical);
    }
  }

  return { descriptors, overrides, canonicalMap, customNameMap, customAliasMap, staticAliasMap, descriptorAliasMap };
}

/**
 * Resolve user-typed input (custom name, canonical name, custom alias, or built-in alias)
 * to a canonical command name.
 */
export function resolveCanonicalCommand(inputName, commandsSource, config = {}) {
  const clean = String(inputName || '').trim().toLowerCase().replace(/^[@/]+/, '');
  if (!clean) return null;
  const index = buildInvocationIndex(commandsSource, config);

  return (
    index.customNameMap.get(clean) ||
    index.canonicalMap.get(clean) ||
    index.customAliasMap.get(clean) ||
    index.staticAliasMap.get(clean) ||
    index.descriptorAliasMap.get(clean) ||
    null
  );
}

/**
 * Compute all invocable names and display metadata for one command in a scope.
 */
export function getEffectiveCommandMeta(canonicalName, commandsSource, config = {}) {
  const index = buildInvocationIndex(commandsSource, config);
  const canonical = String(canonicalName).toLowerCase();
  const desc = index.descriptors.get(canonical);
  const override = getCommandOverride(config, canonical);

  const invocable = new Set();
  if (override.name) invocable.add(override.name);
  if (!override.name || !override.disableOriginalName) invocable.add(canonical);

  for (const a of override.aliases) invocable.add(a);
  for (const [alias, target] of index.staticAliasMap.entries()) {
    if (target === canonical) invocable.add(alias);
  }
  for (const [alias, target] of (index.descriptorAliasMap || new Map()).entries()) {
    if (target === canonical) invocable.add(alias);
  }

  const primaryName = override.name || canonical;
  const aliases = [...invocable].filter((n) => n !== primaryName).sort();

  return {
    canonicalName: canonical,
    primaryName,
    description: override.description || desc?.description || 'No description',
    category: desc?.category || 'Core',
    invocableNames: [...invocable],
    aliases,
    hasCustomName: Boolean(override.name),
    enabled: isCommandEnabledForConfig(config, canonical, desc?.category || 'Core'),
    cooldown: override.cooldown !== null ? override.cooldown : (desc?.cooldown ?? 3),
    permissionLevel: override.permissionLevel !== 'default' ? override.permissionLevel : (desc?.defaultPermissionLevel || 'everyone'),
    override,
  };
}

/**
 * Unified enabled/disabled check honoring commandOverrides, legacy disabledCommands,
 * disabledCategories and protected recovery commands.
 */
export function isCommandEnabledForConfig(config, commandName, category = 'Core') {
  const normalized = String(commandName || '').toLowerCase().trim();
  if (!normalized) return false;

  const baseCommand = normalized.split(' ')[0];
  if (isProtectedCommandName(baseCommand)) return true;

  const disabledCategories = config?.disabledCategories || {};
  const catKey = String(category || 'Core').toLowerCase().replace(/\s+/g, '_');
  if (disabledCategories[catKey] === true) return false;

  const disabledCommands = config?.disabledCommands || {};
  if (disabledCommands[normalized] === true || disabledCommands[baseCommand] === true) return false;

  const overrides = getCommandOverridesMap(config);
  const baseOverride = overrides[baseCommand];
  if (baseOverride && baseOverride.enabled === false) return false;

  if (normalized.includes(' ')) {
    const subOverride = overrides[normalized];
    if (subOverride && subOverride.enabled === false) return false;
  }

  return true;
}

/**
 * Evaluate access rules for a user on a command. Platform adapters perform the final
 * native permission check when `needsNativePermissionCheck` is true.
 */
export function evaluateCommandAccess({
  config = {},
  canonicalName,
  descriptor = null,
  userId,
  isBotOwner = false,
  isServerOwner = false,
  isAdmin = false,
  isModerator = false,
}) {
  const cleanUserId = userId !== undefined && userId !== null ? String(userId) : '';
  const override = getCommandOverride(config, canonicalName);

  if (isBotOwner) {
    return { allowed: true, reason: 'bot_owner', permissionLevel: override.permissionLevel, needsNativePermissionCheck: false };
  }

  if (override.blockedUsers.length > 0 && override.blockedUsers.includes(cleanUserId)) {
    return { allowed: false, reason: 'blocked_users', permissionLevel: override.permissionLevel, needsNativePermissionCheck: false };
  }

  if (override.allowedUsers.length > 0 && !override.allowedUsers.includes(cleanUserId) && !isAdmin) {
    return { allowed: false, reason: 'allowed_users', permissionLevel: override.permissionLevel, needsNativePermissionCheck: false };
  }

  const effectiveLevel = override.permissionLevel !== 'default'
    ? override.permissionLevel
    : (descriptor?.defaultPermissionLevel || 'everyone');

  // If admin explicitly set an override level (or user allowlist/blockedUsers configured),
  // enforce access declaratively instead of native bitfield.
  if (override.permissionLevel !== 'default') {
    switch (override.permissionLevel) {
      case 'everyone':
        return { allowed: true, reason: 'level_everyone', permissionLevel: 'everyone', needsNativePermissionCheck: false };
      case 'moderator':
        return { allowed: Boolean(isModerator || isAdmin || isServerOwner), reason: 'level_moderator', permissionLevel: 'moderator', needsNativePermissionCheck: false };
      case 'admin':
        return { allowed: Boolean(isAdmin || isServerOwner), reason: 'level_admin', permissionLevel: 'admin', needsNativePermissionCheck: false };
      case 'owner':
        return { allowed: Boolean(isServerOwner), reason: 'level_owner', permissionLevel: 'owner', needsNativePermissionCheck: false };
      default:
        break;
    }
  }

  // Default: platform checks native permissions (Discord bitfield / Telegram admin rights)
  return {
    allowed: effectiveLevel === 'everyone' ? true : null,
    reason: 'native_default',
    permissionLevel: effectiveLevel,
    needsNativePermissionCheck: true,
  };
}

/**
 * Validate a partial command override update against the current command set and config.
 * Prevents name/alias collisions and protects recovery commands from being disabled.
 */
export function validateCommandOverridePatch(canonicalName, patch, commandsSource, currentConfig = {}) {
  const canonical = String(canonicalName || '').toLowerCase().trim();
  const descriptors = normalizeCommandsSource(commandsSource);
  const errors = [];

  if (!descriptors.has(canonical)) {
    // Also allow resolving custom name/alias to canonical
    const resolved = resolveCanonicalCommand(canonical, commandsSource, currentConfig);
    if (!resolved) {
      return { valid: false, errors: [`Unknown command: ${canonicalName}`], value: null, canonicalName: canonical };
    }
    return validateCommandOverridePatch(resolved, patch, commandsSource, currentConfig);
  }

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { valid: false, errors: ['Patch must be an object.'], value: null, canonicalName: canonical };
  }

  const current = getCommandOverride(currentConfig, canonical);
  const next = { ...current };
  const index = buildInvocationIndex(commandsSource, currentConfig);

  const checkNameAvailable = (candidate, fieldLabel) => {
    const val = String(candidate).toLowerCase();
    if (isProtectedCommandName(val) && val !== canonical) {
      errors.push(`${fieldLabel} \`${val}\` is reserved for a protected command.`);
      return;
    }
    // Check if another command's canonical name is held by this value
    if (descriptors.has(val) && val !== canonical) {
      const otherOv = index.overrides[val];
      const releasedByOther = Boolean(otherOv?.disableOriginalName && otherOv?.name);
      if (!releasedByOther) {
        errors.push(`${fieldLabel} \`${val}\` conflicts with the built-in command \`${val}\`.`);
        return;
      }
    }
    // Check if another command's custom name claims it
    if (index.customNameMap.has(val) && index.customNameMap.get(val) !== canonical) {
      errors.push(`${fieldLabel} \`${val}\` is already used as a custom name by \`${index.customNameMap.get(val)}\`.`);
      return;
    }
    // Check if another command's custom alias claims it
    if (index.customAliasMap.has(val) && index.customAliasMap.get(val) !== canonical) {
      errors.push(`${fieldLabel} \`${val}\` is already used as an alias for \`${index.customAliasMap.get(val)}\`.`);
    }
  };

  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') {
      errors.push('`enabled` must be true or false.');
    } else if (!patch.enabled && isProtectedCommandName(canonical)) {
      errors.push(`\`${canonical}\` is protected and cannot be disabled (it is needed to manage settings).`);
    } else {
      next.enabled = patch.enabled;
    }
  }

  if ('name' in patch) {
    if (patch.name === null || patch.name === '' || patch.name === canonical) {
      next.name = null;
    } else {
      const proposed = String(patch.name).trim().toLowerCase();
      if (!isValidCommandName(proposed)) {
        errors.push('Custom name must be 1–32 characters using only a–z, 0–9, `_` or `-`.');
      } else if (isProtectedCommandName(proposed) && proposed !== canonical) {
        errors.push(`\`${proposed}\` is reserved for a protected command.`);
      } else {
        checkNameAvailable(proposed, 'Name');
        next.name = proposed === canonical ? null : proposed;
      }
    }
  }

  if ('disableOriginalName' in patch) {
    if (patch.disableOriginalName && isProtectedCommandName(canonical)) {
      errors.push(`\`${canonical}\` is protected and must keep its original name.`);
    } else {
      next.disableOriginalName = Boolean(patch.disableOriginalName);
    }
  }

  if ('aliases' in patch) {
    if (!Array.isArray(patch.aliases)) {
      errors.push('`aliases` must be an array of command names.');
    } else {
      const cleaned = normalizeAliases(patch.aliases);
      if (cleaned.length !== new Set(patch.aliases.map((a) => String(a).trim().toLowerCase()).filter(Boolean)).size) {
        errors.push('Some aliases were invalid, duplicated, or exceeded the limit of 10 (use 1–32 chars: a–z, 0–9, `_`, `-`).');
      }
      for (const a of cleaned) {
        checkNameAvailable(a, 'Alias');
      }
      next.aliases = cleaned.filter((a) => a !== canonical && a !== next.name);
    }
  }

  if ('description' in patch) {
    if (patch.description === null || patch.description === '') {
      next.description = null;
    } else if (typeof patch.description !== 'string' || patch.description.length > 100) {
      errors.push('`description` must be a string of at most 100 characters.');
    } else {
      next.description = patch.description.trim();
    }
  }

  if ('cooldown' in patch) {
    if (patch.cooldown === null || patch.cooldown === '') {
      next.cooldown = null;
    } else {
      const n = Number(patch.cooldown);
      if (!Number.isFinite(n) || n < 0 || n > 3600) {
        errors.push('`cooldown` must be between 0 and 3600 seconds (or null for default).');
      } else {
        next.cooldown = n;
      }
    }
  }

  if ('permissionLevel' in patch) {
    if (!COMMAND_PERMISSION_LEVELS.includes(patch.permissionLevel)) {
      errors.push(`\`permissionLevel\` must be one of: ${COMMAND_PERMISSION_LEVELS.join(', ')}.`);
    } else {
      next.permissionLevel = patch.permissionLevel;
    }
  }

  for (const field of ['allowedUsers', 'blockedUsers']) {
    if (field in patch) {
      if (!Array.isArray(patch[field])) {
        errors.push(`\`${field}\` must be an array of user IDs or usernames.`);
      } else if (patch[field].length > 100) {
        errors.push(`\`${field}\` cannot exceed 100 entries.`);
      } else {
        const invalid = patch[field].filter((u) => !USER_REF_RE.test(cleanUserRef(u)));
        if (invalid.length > 0) {
          errors.push(`Invalid user entries in \`${field}\`: ${invalid.slice(0, 5).join(', ')}`);
        }
        next[field] = normalizeUserRefs(patch[field]);
      }
    }
  }

  if (isProtectedCommandName(canonical)) {
    next.enabled = true;
  }

  return { valid: errors.length === 0, errors, value: next, canonicalName: canonical };
}
