// commandAccessService.js

import { getGuildConfig, updateGuildConfig } from './config/guildConfig.js';
import {
  normalizeCategoryKey,
  formatCategoryName,
  PROTECTED_COMMANDS,
} from '../config/commands/commandCategories.js';

function normalizeToggleRecord(raw) {
  if (!raw) {
    return {};
  }

  if (Array.isArray(raw)) {
    return Object.fromEntries(raw.map((entry) => [String(entry).toLowerCase(), true]));
  }

  if (typeof raw === 'object') {
    return Object.fromEntries(
      Object.entries(raw).map(([key, value]) => [String(key).toLowerCase(), Boolean(value)]),
    );
  }

  return {};
}

export function buildCommandRegistry(client) {
  const categories = new Map();

  for (const command of client.commands.values()) {
    if (!command?.data?.name) {
      continue;
    }

    const category = command.category || 'Core';
    const categoryKey = normalizeCategoryKey(category);

    if (!categories.has(categoryKey)) {
      categories.set(categoryKey, {
        key: categoryKey,
        folder: category,
        displayName: formatCategoryName(category),
        commands: [],
      });
    }

    // Add the main command
    categories.get(categoryKey).commands.push({
      name: command.data.name,
      description: command.data.description || 'No description',
      protected: PROTECTED_COMMANDS.has(command.data.name.toLowerCase()),
      isSubcommand: false,
    });

    // Add subcommands if they exist
    const commandJson = command.data.toJSON?.() || {};

    for (const option of commandJson.options || []) {
      if (option.type === 1) {
        const subcommandName = `${command.data.name} ${option.name}`;
        categories.get(categoryKey).commands.push({
          name: subcommandName,
          description: option.description || 'No description',
          protected: false,
          isSubcommand: true,
          parentCommand: command.data.name,
        });
      }

      if (option.type === 2) {
        for (const sub of option.options || []) {
          if (sub.type === 1) {
            const subcommandName = `${command.data.name} ${option.name} ${sub.name}`;
            categories.get(categoryKey).commands.push({
              name: subcommandName,
              description: sub.description || 'No description',
              protected: false,
              isSubcommand: true,
              parentCommand: command.data.name,
            });
          }
        }
      }
    }
  }

  for (const category of categories.values()) {
    category.commands.sort((a, b) => a.name.localeCompare(b.name));
  }

  return categories;
}

export function getCategoryRegistry(client, categoryKey = null) {
  const registry = buildCommandRegistry(client);

  if (!categoryKey) {
    return registry;
  }

  return registry.get(normalizeCategoryKey(categoryKey)) || null;
}

export function isProtectedCommand(commandName) {
  return PROTECTED_COMMANDS.has(String(commandName || '').toLowerCase());
}

import { isCommandEnabledForConfig, resolveCanonicalCommand } from '../core/commandConfig.js';

export function isCommandEnabledInConfig(config, commandName, category) {
  return isCommandEnabledForConfig(config, commandName, category || 'Core');
}

export async function isCommandEnabled(client, guildId, commandName, category = null) {
  const config = await getGuildConfig(client, guildId);
  let resolvedCategory = category;

  if (!resolvedCategory) {
    const command = client.commands.get(commandName);
    resolvedCategory = command?.category || 'Core';
  }

  return isCommandEnabledInConfig(config, commandName, resolvedCategory);
}

export function getCommandAccessSnapshot(client, config) {
  const registry = buildCommandRegistry(client);
  const disabledCommands = normalizeToggleRecord(config?.disabledCommands);
  const disabledCategories = normalizeToggleRecord(config?.disabledCategories);

  const categories = [];

  for (const category of registry.values()) {
    const categoryDisabled = Boolean(disabledCategories[category.key]);
    const enabledCommands = [];
    const disabledCommandNames = [];

    for (const command of category.commands) {
      const enabled = isCommandEnabledInConfig(config, command.name, category.folder);
      if (enabled) {
        enabledCommands.push(command.name);
      } else {
        disabledCommandNames.push(command.name);
      }
    }

    categories.push({
      ...category,
      categoryDisabled,
      enabledCount: enabledCommands.length,
      disabledCount: disabledCommandNames.length,
      totalCount: category.commands.length,
      enabledCommands,
      disabledCommandNames,
    });
  }

  categories.sort((a, b) => a.displayName.localeCompare(b.displayName));

  const totalCommands = categories.reduce((sum, category) => sum + category.totalCount, 0);
  const enabledTotal = categories.reduce((sum, category) => sum + category.enabledCount, 0);

  return {
    categories,
    disabledCommands,
    disabledCategories,
    totalCommands,
    enabledTotal,
    disabledTotal: totalCommands - enabledTotal,
  };
}

async function persistAccessConfig(client, guildId, updates, context = {}) {
  return updateGuildConfig(client, guildId, updates, context);
}

export function resolveCommandTarget(client, commandName, config = null) {
  const normalizedName = String(commandName || '').toLowerCase().trim();
  const registry = buildCommandRegistry(client);

  for (const category of registry.values()) {
    const match = category.commands.find((command) => command.name.toLowerCase() === normalizedName);
    if (match) {
      return match;
    }
  }

  // Fall back to custom rename / custom alias resolution (top-level commands)
  if (!normalizedName.includes(' ') && client?.commands && config) {
    const canonical = resolveCanonicalCommand(normalizedName, client.commands, config);
    if (canonical) {
      for (const category of registry.values()) {
        const match = category.commands.find((command) => !command.isSubcommand && command.name.toLowerCase() === canonical);
        if (match) return match;
      }
    }
  }

  return null;
}

export async function disableCommand(client, guildId, commandName, context = {}) {
  const normalizedName = String(commandName || '').toLowerCase().trim();
  const currentConfig = await getGuildConfig(client, guildId, context);
  const canonicalBase = !normalizedName.includes(' ')
    ? (resolveCanonicalCommand(normalizedName, client?.commands, currentConfig) || normalizedName)
    : normalizedName;
  const target = resolveCommandTarget(client, canonicalBase, currentConfig);

  if (!target) {
    throw new Error(`Unknown command: \`${normalizedName}\`.`);
  }

  const isProtectedTarget = isProtectedCommand(target.name) || (target.isSubcommand && isProtectedCommand(target.parentCommand));
  if (isProtectedTarget) {
    throw new Error(`The \`${target.name}\` command cannot be disabled.`);
  }

  const disabledCommands = normalizeToggleRecord(currentConfig?.disabledCommands);
  disabledCommands[target.name] = true;
  const commandOverrides = { ...(currentConfig?.commandOverrides || {}) };
  if (!target.isSubcommand) {
    commandOverrides[target.name] = { ...(commandOverrides[target.name] || {}), enabled: false };
  }

  await persistAccessConfig(client, guildId, { disabledCommands, commandOverrides }, context);
  return { commandName: target.name, enabled: false };
}

export async function enableCommand(client, guildId, commandName, context = {}) {
  const normalizedName = String(commandName || '').toLowerCase().trim();
  const currentConfig = await getGuildConfig(client, guildId, context);
  const canonicalBase = !normalizedName.includes(' ')
    ? (resolveCanonicalCommand(normalizedName, client?.commands, currentConfig) || normalizedName)
    : normalizedName;
  const target = resolveCommandTarget(client, canonicalBase, currentConfig);

  if (!target) {
    throw new Error(`Unknown command: \`${normalizedName}\`.`);
  }

  const disabledCommands = normalizeToggleRecord(currentConfig?.disabledCommands);
  delete disabledCommands[target.name];
  const commandOverrides = { ...(currentConfig?.commandOverrides || {}) };
  if (!target.isSubcommand) {
    commandOverrides[target.name] = { ...(commandOverrides[target.name] || {}), enabled: true };
  }

  await persistAccessConfig(client, guildId, { disabledCommands, commandOverrides }, context);
  return { commandName: target.name, enabled: true };
}

export async function disableCategory(client, guildId, categoryKey, context = {}) {
  const normalizedKey = normalizeCategoryKey(categoryKey);
  const category = getCategoryRegistry(client, normalizedKey);

  if (!category) {
    throw new Error(`Unknown category: \`${categoryKey}\`.`);
  }

  const config = await getGuildConfig(client, guildId, context);
  const disabledCategories = normalizeToggleRecord(config?.disabledCategories);
  disabledCategories[normalizedKey] = true;

  await persistAccessConfig(client, guildId, { disabledCategories }, context);
  return { categoryKey: normalizedKey, displayName: category.displayName, enabled: false };
}

export async function enableCategory(client, guildId, categoryKey, context = {}) {
  const normalizedKey = normalizeCategoryKey(categoryKey);
  const category = getCategoryRegistry(client, normalizedKey);

  if (!category) {
    throw new Error(`Unknown category: \`${categoryKey}\`.`);
  }

  const config = await getGuildConfig(client, guildId, context);
  const disabledCategories = normalizeToggleRecord(config?.disabledCategories);
  delete disabledCategories[normalizedKey];

  await persistAccessConfig(client, guildId, { disabledCategories }, context);
  return { categoryKey: normalizedKey, displayName: category.displayName, enabled: true };
}

export async function resetCategoryCommands(client, guildId, categoryKey, context = {}) {
  const normalizedKey = normalizeCategoryKey(categoryKey);
  const category = getCategoryRegistry(client, normalizedKey);

  if (!category) {
    throw new Error(`Unknown category: \`${categoryKey}\`.`);
  }

  const config = await getGuildConfig(client, guildId, context);
  const disabledCommands = normalizeToggleRecord(config?.disabledCommands);

  for (const command of category.commands) {
    delete disabledCommands[command.name.toLowerCase()];
  }

  await persistAccessConfig(client, guildId, { disabledCommands }, context);
  return { categoryKey: normalizedKey, displayName: category.displayName };
}

export function resolveCategoryChoice(client, input) {
  if (!input) {
    return null;
  }

  const registry = buildCommandRegistry(client);
  const normalizedInput = normalizeCategoryKey(input);

  for (const [key, category] of registry.entries()) {
    if (
      key === normalizedInput ||
      normalizeCategoryKey(category.folder) === normalizedInput ||
      normalizeCategoryKey(category.displayName) === normalizedInput
    ) {
      return category;
    }
  }

  return null;
}
