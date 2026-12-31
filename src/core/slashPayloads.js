// Pure builders for Discord slash command registration payloads with overrides applied.

import { normalizeCommandsSource, getCommandOverride, isProtectedCommandName } from './commandConfig.js';

export const DISCORD_MAX_SLASH_COMMANDS = 100;

export function loadGlobalCommandOverrides(env = process.env) {
  if (!env.BOT_COMMAND_OVERRIDES) return {};
  try {
    const parsed = JSON.parse(env.BOT_COMMAND_OVERRIDES);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Build guild-specific slash command payloads reflecting commandOverrides.
 * - Custom names and custom aliases become real slash commands (with original options/subcommands).
 * - Original names that were renamed with disableOriginalName (or disabled commands) are added as
 *   guild overrides with default_member_permissions = '0' so they no longer appear to members.
 * - Returns only changed names so unchanged global commands remain untouched by Discord.
 */
export function buildGuildSlashPayloads(commandsSource, guildConfig = {}, options = {}) {
  const descriptors = normalizeCommandsSource(commandsSource);
  const maxCommands = Math.min(options.maxCommands || DISCORD_MAX_SLASH_COMMANDS, DISCORD_MAX_SLASH_COMMANDS);
  const payloads = [];
  const usedNames = new Set();
  const stats = { customNames: 0, aliases: 0, hidden: 0, truncated: 0 };

  for (const [canonical, desc] of descriptors) {
    if (!desc.command?.data?.toJSON) continue;
    const ov = getCommandOverride(guildConfig, canonical);
    const baseJson = desc.command.data.toJSON();

    const wantsCustomName = Boolean(ov.name) && ov.name !== canonical;
    const wantsAliases = Array.isArray(ov.aliases) && ov.aliases.length > 0;
    const wantsHidden = !isProtectedCommandName(canonical) && (!ov.enabled || (wantsCustomName && ov.disableOriginalName));

    if (!wantsCustomName && !wantsAliases && !wantsHidden) continue;

    if (wantsHidden) {
      if (!usedNames.has(canonical) && payloads.length < maxCommands) {
        usedNames.add(canonical);
        payloads.push({
          ...baseJson,
          name: canonical,
          default_member_permissions: '0',
        });
        stats.hidden += 1;
      } else if (!usedNames.has(canonical)) {
        stats.truncated += 1;
      }
    }

    if (wantsCustomName && ov.enabled !== false) {
      if (!usedNames.has(ov.name) && payloads.length < maxCommands) {
        usedNames.add(ov.name);
        payloads.push({
          ...baseJson,
          name: ov.name,
          description: (ov.description || baseJson.description || 'Custom command').slice(0, 100),
          ...(ov.description ? {} : {}),
        });
        stats.customNames += 1;
      } else if (!usedNames.has(ov.name)) {
        stats.truncated += 1;
      }
    }

    if (wantsAliases && ov.enabled !== false) {
      for (const alias of ov.aliases) {
        if (alias === canonical || usedNames.has(alias)) continue;
        if (descriptors.has(alias)) continue; // never shadow an unrelated built-in slash command
        if (payloads.length >= maxCommands) {
          stats.truncated += 1;
          break;
        }
        usedNames.add(alias);
        payloads.push({
          ...baseJson,
          name: alias,
          description: (ov.description || baseJson.description || 'Command alias').slice(0, 100),
        });
        stats.aliases += 1;
      }
    }
  }

  return { payloads, stats };
}

/**
 * Apply global overrides (BOT_COMMAND_OVERRIDES env or provided config) to global registration list.
 */
export function applyGlobalSlashOverrides(commandsJsonList, globalConfig = {}, maxCommands = DISCORD_MAX_SLASH_COMMANDS) {
  const byName = new Map(commandsJsonList.map((c) => [c.name, c]));
  const descriptors = new Map(commandsJsonList.map((c) => [c.name, {
    canonicalName: c.name,
    description: c.description,
    category: 'Core',
    defaultPermissionLevel: 'everyone',
    cooldown: 0,
    data: { toJSON: () => c },
  }]));
  const result = [];
  const seen = new Set();
  const overrides = globalConfig?.commandOverrides || globalConfig || {};

  for (const [canonical, json] of byName) {
    const raw = overrides[canonical];
    if (raw && raw.enabled === false && !isProtectedCommandName(canonical)) {
      continue; // omit disabled command from global registration
    }
    if (seen.has(json.name)) continue;
    seen.add(json.name);
    result.push(json);

    if (raw && typeof raw === 'object') {
      const ov = getCommandOverride({ commandOverrides: { [canonical]: raw } }, canonical);
      if (ov.name && ov.name !== canonical && !seen.has(ov.name) && !byName.has(ov.name)) {
        seen.add(ov.name);
        result.push({
          ...json,
          name: ov.name,
          description: (ov.description || json.description || 'Command').slice(0, 100),
        });
      }
      for (const alias of ov.aliases) {
        if (seen.has(alias) || byName.has(alias)) continue;
        seen.add(alias);
        result.push({
          ...json,
          name: alias,
          description: (ov.description || json.description || 'Command alias').slice(0, 100),
        });
      }
    }
  }

  // Trim from the end (extras/aliases) to stay within Discord's limit
  return result.slice(0, maxCommands);
}
