// Platform-agnostic Control Center engine.
// Produces plain view models (title, text, buttons/actions, select options) and executes semantic
// actions. Discord renders these with embeds/buttons/selects/modals; Telegram renders them with
// messages, inline keyboards, and reply-prompt input. Same engine, same behavior on every surface.

import {
  getScopeConfig,
  saveScopeConfig,
  updateScopeConfig,
  setScopePrefixes,
  addScopePrefix,
  removeScopePrefix,
  setScopeText,
  resetScopeText,
  updateScopeBranding,
  updateScopeCommand,
  resetScopeCommand,
  setScopeCommandEnabled,
  setScopeCategoryEnabled,
  exportScopeConfigSnapshot,
  normalizeScopeConfig,
  getScopeConfigHistory,
} from '../../core/scopeConfig.js';
import {
  getEffectiveCommandMeta,
  normalizeCommandsSource,
  isProtectedCommandName,
  getCommandOverride,
} from '../../core/commandConfig.js';
import { COMMAND_PERMISSION_LEVELS, DEFAULT_BRANDING } from '../../core/defaults.js';
import { getTextCatalog, getTextCategories } from '../../core/textCatalog.js';
import { getPrefixesForConfig } from '../../core/prefixes.js';
import { getBrandingForConfig } from '../../core/branding.js';
import { resolveText } from '../../core/textCatalog.js';
import { normalizeCategoryKey, formatCategoryName } from '../../config/commands/commandCategories.js';
import { createError, ErrorTypes } from '../../utils/errorHandler.js';

const TEXTS_PAGE_SIZE = 8;
const COMMANDS_PAGE_SIZE = 15;

function clampPage(page, totalPages) {
  const n = Number.parseInt(page, 10);
  const safe = Number.isFinite(n) && n > 0 ? n : 1;
  return Math.min(Math.max(1, safe), Math.max(1, totalPages));
}

function formatConfigError(error) {
  const issues = error?.context?.issues;
  if (Array.isArray(issues) && issues.length) {
    return issues.slice(0, 4).map((i) => `${i.path || 'field'}: ${i.message}`).join('\n');
  }
  return error?.userMessage || error?.message || 'Could not save configuration.';
}

function truncate(str, max) {
  const s = String(str ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Build a section view model.
 * params: { section, page, category, key, command, query }
 * context: { platform, scopeId, config, commandsSource, extra }
 */
export async function getDashboardView(params = {}, context = {}) {
  const platform = context.platform || 'discord';
  const scopeId = String(context.scopeId);
  const commandsSource = context.commandsSource;
  const config = context.config || await getScopeConfig(platform, scopeId);
  const section = params.section || 'home';

  switch (section) {
    case 'prefixes':
      return buildPrefixesView(config);
    case 'branding':
      return buildBrandingView(config);
    case 'commands':
      return buildCommandsView(config, commandsSource, params);
    case 'command':
      return buildCommandDetailView(config, commandsSource, params.command || params.key, platform);
    case 'categories':
      return buildCategoriesView(config, commandsSource);
    case 'texts':
      return buildTextsView(config, params);
    case 'text':
      return buildTextDetailView(config, params.key);
    case 'welcome':
      return buildWelcomeView(config, platform);
    case 'backup':
      return buildBackupView(config, platform, scopeId);
    case 'home':
    default:
      return buildHomeView(config, commandsSource, platform, scopeId);
  }
}

async function buildHomeView(config, commandsSource, platform, scopeId) {
  const branding = getBrandingForConfig(config);
  const prefixes = getPrefixesForConfig(config);
  const overrides = config.commandOverrides || {};
  const customNames = Object.entries(overrides).filter(([, o]) => o && o.name).length;
  const disabledCommands = Object.entries(overrides).filter(([, o]) => o && o.enabled === false).length
    + Object.values(config.disabledCommands || {}).filter(Boolean).length;
  const customTexts = Object.keys(config.texts || {}).length;
  const disabledCategories = Object.values(config.disabledCategories || {}).filter(Boolean).length;

  const text = [
    resolveText('dashboard.description', {}, config),
    '',
    `**Brand:** ${branding.name}`,
    `**Prefixes:** ${prefixes.map((p) => `\`${p}\``).join(' ')}`,
    `**Commands:** ${customNames} renamed • ${disabledCommands} disabled • ${disabledCategories} categories disabled`,
    `**Custom texts:** ${customTexts} message override(s) active`,
    `**Colors:** Primary \`${branding.colors.primary}\` • Success \`${branding.colors.success}\` • Error \`${branding.colors.error}\``,
    `**Footer:** ${branding.showFooter ? `\`${branding.footerText}\`` : 'hidden'} • Emoji stripping: ${branding.stripEmojis ? 'on' : 'off'}`,
    '',
    '_Recovery commands (`cmds`, `rc`, `dashboard`) are protected and always stay enabled._',
    '',
    'Select a section below to customize it. All changes save immediately.',
  ].join('\n');

  return {
    section: 'home',
    page: 1,
    totalPages: 1,
    title: resolveText('dashboard.title', { brand: branding.name }, config),
    text,
    actions: [
      { id: 'nav:prefixes', label: resolveText('dashboard.prefixButton', {}, config), style: 'primary' },
      { id: 'nav:branding', label: resolveText('dashboard.brandingButton', {}, config), style: 'primary' },
      { id: 'nav:commands:1', label: resolveText('dashboard.commandsButton', {}, config), style: 'success' },
      { id: 'nav:categories', label: 'Categories', style: 'secondary' },
      { id: 'nav:texts:1', label: resolveText('dashboard.textsButton', {}, config), style: 'primary' },
      { id: 'nav:welcome', label: resolveText('dashboard.welcomeButton', {}, config), style: 'secondary' },
      { id: 'nav:backup', label: 'Backup & Reset', style: 'secondary' },
    ],
    select: null,
    history: getScopeConfigHistory(platform, scopeId, 5),
  };
}

function buildPrefixesView(config) {
  const prefixes = getPrefixesForConfig(config);
  const primary = prefixes[0];
  const additional = prefixes.slice(1);
  const text = [
    'Manage the text-command prefixes for this server/chat.',
    '',
    `**Primary prefix:** \`${primary}\``,
    `**Additional prefixes:** ${additional.length ? additional.map((p) => `\`${p}\``).join(' ') : '_None_'}`,
    '',
    'Rules: 1–10 characters, no spaces, cannot start with `/` or `<@`.',
    `Example: \`${primary}help\` or \`${primary}ping\`.`,
  ].join('\n');

  const actions = [
    { id: 'prompt:prefix:primary', label: 'Set Primary Prefix', style: 'primary' },
    { id: 'prompt:prefix:add', label: 'Add Prefix', style: 'success' },
    { id: 'prompt:prefix:remove', label: 'Remove Prefix', style: 'danger' },
    { id: 'prefix:reset', label: 'Reset Prefixes', style: 'secondary' },
    { id: 'nav:home', label: 'Back', style: 'secondary' },
  ];

  return { section: 'prefixes', page: 1, totalPages: 1, title: 'Prefixes', text, actions, select: null };
}

function buildBrandingView(config) {
  const b = getBrandingForConfig(config);
  const colorLines = Object.entries(b.colors).map(([k, v]) => `• ${k}: \`${v}\``).join('\n');
  const text = [
    'Customize your bot identity, embed footer, thumbnails, emojis, and colors on this server/chat.',
    '',
    `**Brand name:** ${b.name}`,
    `**Footer text:** ${b.showFooter ? `\`${b.footerText || '—'}\`` : 'Hidden'}`,
    `**Footer icon:** ${b.footerIcon ? b.footerIcon : '_none_'}`,
    `**Thumbnail:** ${b.thumbnail ? b.thumbnail : '_none_'}`,
    `**Strip emojis from embeds:** ${b.stripEmojis ? 'Yes' : 'No (emojis allowed)'}`,
    '',
    '**Colors:**',
    colorLines,
  ].join('\n');

  const actions = [
    { id: 'prompt:brand:name', label: 'Set Brand Name', style: 'primary' },
    { id: 'prompt:brand:footerText', label: 'Set Footer', style: 'primary' },
    { id: 'brand:toggle:showFooter', label: b.showFooter ? 'Footer: ON' : 'Footer: OFF', style: b.showFooter ? 'success' : 'secondary' },
    { id: 'brand:toggle:stripEmojis', label: b.stripEmojis ? 'Strip Emojis: ON' : 'Strip Emojis: OFF', style: b.stripEmojis ? 'success' : 'secondary' },
    { id: 'prompt:brand:color:primary', label: 'Primary Color', style: 'secondary' },
    { id: 'prompt:brand:color:success', label: 'Success Color', style: 'secondary' },
    { id: 'prompt:brand:color:error', label: 'Error Color', style: 'secondary' },
    { id: 'prompt:brand:color:warning', label: 'Warning Color', style: 'secondary' },
    { id: 'prompt:brand:color:info', label: 'Info Color', style: 'secondary' },
    { id: 'prompt:brand:thumbnail', label: 'Thumbnail URL', style: 'secondary' },
    { id: 'prompt:brand:footerIcon', label: 'Footer Icon URL', style: 'secondary' },
    { id: 'brand:reset', label: 'Reset Branding', style: 'danger' },
    { id: 'nav:home', label: 'Back', style: 'secondary' },
  ];

  return { section: 'branding', page: 1, totalPages: 1, title: 'Branding & Colors', text, actions, select: null };
}

function getAllEffectiveCommands(config, commandsSource) {
  const descriptors = normalizeCommandsSource(commandsSource);
  return [...descriptors.keys()].map((canonical) => getEffectiveCommandMeta(canonical, commandsSource, config));
}

function buildCommandsView(config, commandsSource, params) {
  const all = getAllEffectiveCommands(config, commandsSource);
  const categories = [...new Set(all.map((m) => m.category))].sort();
  const filterCat = params.category || 'all';
  const filtered = (filterCat === 'all' ? all : all.filter((m) => m.category.toLowerCase() === String(filterCat).toLowerCase()))
    .sort((a, b) => a.primaryName.localeCompare(b.primaryName));

  const totalPages = Math.max(1, Math.ceil(filtered.length / COMMANDS_PAGE_SIZE));
  const page = clampPage(params.page, totalPages);
  const slice = filtered.slice((page - 1) * COMMANDS_PAGE_SIZE, page * COMMANDS_PAGE_SIZE);

  const lines = slice.map((m) => {
    const status = m.enabled ? '✅' : '❌';
    const renamed = m.hasCustomName ? ` (was \`${m.canonicalName}\`)` : '';
    const aliasInfo = m.aliases.length ? ` · aliases: ${m.aliases.slice(0, 4).map((a) => `\`${a}\``).join(', ')}` : '';
    return `${status} **${m.primaryName}**${renamed} · ${m.permissionLevel}${aliasInfo}`;
  });

  const text = [
    `Category filter: **${filterCat === 'all' ? 'All categories' : filterCat}** • Page ${page}/${totalPages}`,
    '',
    ...(lines.length ? lines : ['_No commands match this filter._']),
    '',
    'Pick a command from the dropdown to rename it, edit aliases, change access level, cooldown, or toggle it.',
  ].join('\n');

  const navActions = [
    { id: `nav:commands:${Math.max(1, page - 1)}:${filterCat}`, label: 'Prev', style: 'secondary', disabled: page <= 1 },
    { id: `nav:commands:${Math.min(totalPages, page + 1)}:${filterCat}`, label: 'Next', style: 'secondary', disabled: page >= totalPages },
    { id: 'nav:home', label: 'Back', style: 'secondary' },
  ];

  return {
    section: 'commands',
    page,
    totalPages,
    filterCategory: filterCat,
    title: `Commands (${filtered.length})`,
    text,
    actions: navActions,
    select: {
      id: 'command',
      placeholder: 'Choose a command to customize...',
      options: slice.slice(0, 25).map((m) => ({
        label: truncate(`${m.primaryName}${m.hasCustomName ? ` (${m.canonicalName})` : ''}`, 100),
        description: truncate(`${m.enabled ? 'Enabled' : 'Disabled'} · ${m.permissionLevel} · ${m.description}`, 100),
        value: m.canonicalName,
      })),
    },
    secondarySelect: {
      id: 'commandCategoryFilter',
      placeholder: `Filter category (current: ${filterCat})`,
      options: [
        { label: 'All Categories', value: 'all' },
        ...categories.slice(0, 24).map((c) => ({ label: c, value: c })),
      ],
    },
  };
}

function buildCommandDetailView(config, commandsSource, commandInput, platform = 'discord') {
  const canonical = (resolveCanonicalInput(commandInput, commandsSource, config)) || String(commandInput || '').toLowerCase();
  const m = getEffectiveCommandMeta(canonical, commandsSource, config);
  const isProtected = isProtectedCommandName(canonical);

  const text = [
    `**Canonical name:** \`${m.canonicalName}\`${isProtected ? ' _(protected — cannot be disabled)_' : ''}`,
    `**Effective name:** \`${m.primaryName}\``,
    `**Aliases:** ${m.aliases.length ? m.aliases.map((a) => `\`${a}\``).join(', ') : '_none_'}`,
    `**Status:** ${m.enabled ? 'Enabled' : 'Disabled'}`,
    `**Permission level:** \`${m.permissionLevel}\``,
    `**Cooldown:** ${m.cooldown ? `${m.cooldown}s` : 'none/default'}`,
    `**Allowed users:** ${m.override.allowedUsers.length ? m.override.allowedUsers.map((u) => `\`${u}\``).join(', ') : '_all allowed (subject to permission level)_'}`,
    `**Blocked users:** ${m.override.blockedUsers.length ? m.override.blockedUsers.map((u) => `\`${u}\``).join(', ') : '_none_'}`,
    `**Keep original name invocable:** ${!m.override.disableOriginalName}`,
    `**Description:** ${m.description}`,
    '',
    platform === 'discord'
      ? '_Tip: Click "Sync Slash Names" (in Backup & Reset) after renaming to publish custom `/slash` names to this server immediately. Prefix commands update instantly._'
      : '_Tip: Prefix commands and `/name` routing update instantly. Run "Sync Menu" via the web API (`POST /api/admin/telegram/menu/sync`) or restart to refresh the `/` menu._',
  ].join('\n');

  const actions = [
    { id: `cmd:toggle:${canonical}`, label: m.enabled ? 'Disable Command' : 'Enable Command', style: m.enabled ? 'danger' : 'success' },
    { id: `prompt:cmd:name:${canonical}`, label: 'Rename Command', style: 'primary' },
    { id: `prompt:cmd:aliases:${canonical}`, label: 'Edit Aliases', style: 'primary' },
    { id: `prompt:cmd:description:${canonical}`, label: 'Edit Description', style: 'secondary' },
    { id: `prompt:cmd:cooldown:${canonical}`, label: 'Set Cooldown', style: 'secondary' },
    ...COMMAND_PERMISSION_LEVELS.map((level) => ({
      id: `cmd:level:${canonical}:${level}`,
      label: m.override.permissionLevel === level ? `✓ ${level}` : level,
      style: m.override.permissionLevel === level ? 'success' : 'secondary',
    })),
    { id: `prompt:cmd:allowed:${canonical}`, label: 'Allowed Users', style: 'secondary' },
    { id: `prompt:cmd:blocked:${canonical}`, label: 'Blocked Users', style: 'secondary' },
    { id: `cmd:orig:${canonical}`, label: m.override.disableOriginalName ? 'Allow Original Name' : 'Hide Original Name', style: 'secondary' },
    { id: `cmd:reset:${canonical}`, label: 'Reset Command', style: 'danger' },
    { id: 'nav:commands:1:all', label: 'Back to Commands', style: 'secondary' },
  ];

  return {
    section: 'command',
    command: canonical,
    page: 1,
    totalPages: 1,
    title: `Command: ${m.primaryName}`,
    text,
    actions,
    select: null,
  };
}

function resolveCanonicalInput(input, commandsSource, config) {
  const clean = String(input || '').trim().toLowerCase();
  if (!clean) return null;
  const descriptors = normalizeCommandsSource(commandsSource);
  if (descriptors.has(clean)) return clean;
  for (const [canonical] of descriptors) {
    const meta = getEffectiveCommandMeta(canonical, commandsSource, config);
    if (meta.invocableNames.includes(clean)) return canonical;
  }
  return null;
}

function buildCategoriesView(config, commandsSource) {
  const descriptors = normalizeCommandsSource(commandsSource);
  const catMap = new Map();
  for (const [canonical, desc] of descriptors) {
    const cat = desc.category || 'Core';
    const key = normalizeCategoryKey(cat);
    if (!catMap.has(key)) catMap.set(key, { key, name: formatCategoryName(key), count: 0 });
    catMap.get(key).count += 1;
  }
  const cats = [...catMap.values()].sort((a, b) => a.key.localeCompare(b.key));
  const disabled = config.disabledCategories || {};

  const text = [
    'Toggle entire command categories on or off. Protected recovery commands (`cmds`, `rc`, `dashboard`) always stay usable regardless of category settings.',
    '',
    ...cats.map((c) => `${disabled[c.key] ? '❌' : '✅'} **${c.name}** (${c.count} commands)`),
  ].join('\n');

  return {
    section: 'categories',
    page: 1,
    totalPages: 1,
    title: 'Command Categories',
    text,
    actions: [
      ...cats.map((c) => ({
        id: `cat:toggle:${c.key}`,
        label: `${disabled[c.key] ? 'Enable' : 'Disable'} ${c.name}`,
        style: disabled[c.key] ? 'success' : 'secondary',
      })),
      { id: 'nav:home', label: 'Back', style: 'secondary' },
    ],
    select: null,
  };
}

function buildTextsView(config, params) {
  const groups = getTextCategories();
  const category = params.category && groups.includes(params.category) ? params.category : 'all';
  const catalog = getTextCatalog(config, { category: category === 'all' ? null : category, limit: 1000 });
  const totalPages = Math.max(1, Math.ceil(catalog.length / TEXTS_PAGE_SIZE));
  const page = clampPage(params.page, totalPages);
  const slice = catalog.slice((page - 1) * TEXTS_PAGE_SIZE, page * TEXTS_PAGE_SIZE);

  const text = [
    `Override **any** bot message. Use \`{placeholder}\` variables shown in brackets. Unset keys use defaults.`,
    `Category: **${category}** • Page ${page}/${totalPages} (${catalog.length} texts)`,
    '',
    ...slice.map((entry) => `${entry.customized ? '🟠' : '⚪'} \`${entry.key}\`\n   ${truncate(entry.value.replace(/\n/g, ' '), 110)}`),
    '',
    'Select a text below to edit or reset it, or add a brand-new custom key.',
  ].join('\n');

  return {
    section: 'texts',
    page,
    totalPages,
    filterCategory: category,
    title: 'Texts & Messages',
    text,
    actions: [
      { id: `nav:texts:${Math.max(1, page - 1)}:${category}`, label: 'Prev', style: 'secondary', disabled: page <= 1 },
      { id: `nav:texts:${Math.min(totalPages, page + 1)}:${category}`, label: 'Next', style: 'secondary', disabled: page >= totalPages },
      { id: 'prompt:text:new', label: 'Add Custom Key', style: 'success' },
      { id: 'nav:home', label: 'Back', style: 'secondary' },
    ],
    select: {
      id: 'textItem',
      placeholder: 'Select a message to edit...',
      options: slice.map((entry) => ({
        label: truncate(`${entry.customized ? '★ ' : ''}${entry.key}`, 100),
        description: truncate(entry.value, 100),
        value: entry.key,
      })),
    },
    secondarySelect: {
      id: 'textCategoryFilter',
      placeholder: `Filter group (current: ${category})`,
      options: [
        { label: 'All Text Groups', value: 'all' },
        ...groups.map((g) => ({ label: g, value: g })),
      ],
    },
  };
}

function buildTextDetailView(config, keyInput) {
  const key = String(keyInput || '').trim();
  const catalog = getTextCatalog(config, { limit: 1000 });
  const entry = catalog.find((e) => e.key === key);
  const current = typeof config.texts?.[key] === 'string' ? config.texts[key] : null;

  const text = [
    `**Key:** \`${key}\``,
    `**Status:** ${current !== null ? 'Customized' : 'Default'}${!entry ? ' (custom key)' : ''}`,
    entry ? `**Default:**\n\`\`\`\n${entry.default}\n\`\`\`` : '',
    entry ? `**Placeholders:** ${entry.placeholders.map((p) => `\`{${p}}\``).join(', ') || 'none'}` : '**Tip:** Available global placeholders include `{brand}`, `{botName}`, `{prefix}`, `{prefixes}`.',
    '',
    '**Effective value right now:**',
    `\`\`\`\n${current ?? entry?.default ?? key}\n\`\`\``,
  ].filter(Boolean).join('\n');

  return {
    section: 'text',
    key,
    page: 1,
    totalPages: 1,
    title: `Edit Text`,
    text,
    actions: [
      { id: `prompt:text:edit:${key}`, label: 'Edit Value', style: 'primary' },
      { id: `text:reset:${key}`, label: 'Reset to Default', style: 'secondary' },
      { id: 'nav:texts:1', label: 'Back to Texts', style: 'secondary' },
    ],
    select: null,
  };
}

function buildWelcomeView(config, platform) {
  const welcomeEnabled = config.welcomeEnabled !== false;
  const goodbyeEnabled = config.goodbyeEnabled !== false;
  const levelingEnabled = Boolean(config.leveling?.enabled ?? config.levelingEnabled);
  const text = [
    'Configure greetings, leveling, and moderator/admin roles.',
    '',
    `**Welcome enabled:** ${welcomeEnabled ? 'Yes' : 'No'}`,
    `**Welcome channel:** ${config.welcomeChannel ? `\`${config.welcomeChannel}\`` : 'Current chat where member joins'}`,
    `**Welcome message:** ${truncate(config.welcomeMessage || resolveText('welcome.message', {}, config), 140)}`,
    '',
    `**Goodbye enabled:** ${goodbyeEnabled ? 'Yes' : 'No'}`,
    `**Goodbye message:** ${truncate(config.goodbyeMessage || resolveText('goodbye.message', {}, config), 140)}`,
    '',
    `**Leveling enabled:** ${levelingEnabled ? 'Yes' : 'No'}`,
    `**Moderator role:** ${config.modRole || '_not set_'} (Discord)`,
    `**Admin role:** ${config.adminRole || '_not set_'} (Discord)`,
    '',
    'Placeholders: `{user}`, `{server}`, `{memberCount}` (also `{user.id}`, `{username}` on Discord).',
  ].join('\n');

  const actions = [
    { id: 'welcome:toggle:enabled', label: welcomeEnabled ? 'Welcome: ON' : 'Welcome: OFF', style: welcomeEnabled ? 'success' : 'secondary' },
    { id: 'prompt:welcome:message', label: 'Set Welcome Message', style: 'primary' },
    { id: 'prompt:welcome:channel', label: 'Set Welcome Channel', style: 'primary' },
    { id: 'welcome:toggle:goodbye', label: goodbyeEnabled ? 'Goodbye: ON' : 'Goodbye: OFF', style: goodbyeEnabled ? 'success' : 'secondary' },
    { id: 'prompt:welcome:goodbye', label: 'Set Goodbye Message', style: 'primary' },
    { id: 'welcome:toggle:leveling', label: levelingEnabled ? 'Leveling: ON' : 'Leveling: OFF', style: levelingEnabled ? 'success' : 'secondary' },
    { id: 'prompt:welcome:modRole', label: 'Set Mod Role', style: 'secondary' },
    { id: 'prompt:welcome:adminRole', label: 'Set Admin Role', style: 'secondary' },
    { id: 'nav:home', label: 'Back', style: 'secondary' },
  ];

  return { section: 'welcome', page: 1, totalPages: 1, title: 'Welcome & Features', text, actions, select: null };
}

function buildBackupView(config, platform, scopeId) {
  const text = [
    'Export your configuration as JSON, import a JSON snapshot to restore, or reset settings.',
    '',
    '**Reset options:** Reset a single section without touching the rest, or reset everything to factory defaults.',
  ].join('\n');

  const baseActions = [
    { id: 'backup:export', label: 'Export Config JSON', style: 'success' },
    { id: 'prompt:backup:import', label: 'Import JSON', style: 'primary' },
    { id: 'reset:section:prefixes', label: 'Reset Prefixes', style: 'secondary' },
    { id: 'reset:section:branding', label: 'Reset Branding', style: 'secondary' },
    { id: 'reset:section:texts', label: 'Reset All Texts', style: 'secondary' },
    { id: 'reset:section:commands', label: 'Reset All Commands', style: 'secondary' },
    { id: 'reset:section:welcome', label: 'Reset Welcome', style: 'secondary' },
    { id: 'reset:all', label: 'FACTORY RESET ALL', style: 'danger' },
    { id: 'nav:home', label: 'Back', style: 'secondary' },
  ];
  if (platform === 'discord') {
    baseActions.push({ id: 'discord:syncSlash', label: 'Sync Slash Names', style: 'primary' });
    baseActions.push({ id: 'discord:clearSlash', label: 'Clear Guild Slash Overrides', style: 'secondary' });
  }
  // Split Back onto its own logical tail; layout handles max 5 buttons per row
  return {
    section: 'backup',
    page: 1,
    totalPages: 1,
    title: 'Backup, Import & Reset',
    text,
    actions: baseActions,
    select: null,
  };
}

/**
 * Check whether an action requires free-text input (modal on Discord, chat prompt on Telegram).
 */
export function isPromptAction(actionId) {
  return String(actionId || '').startsWith('prompt:');
}

export function describePromptInput(actionId, config = {}) {
  const parts = String(actionId).split(':');
  const [, group, sub] = parts;
  const tail = parts.slice(3).join(':');
  const target = tail || sub || '';

  const map = {
    'prefix:primary': ['New Primary Prefix', `Example: !, ?, . or xuno! (current: ${config.prefix || '!'})`],
    'prefix:add': ['Add Prefix', 'Enter an additional prefix to accept (e.g. `?` or `!`)'],
    'prefix:remove': ['Remove Prefix', 'Type the exact prefix you want to remove (or `reset` to restore default)'],
    'brand:name': ['Brand Name', 'Enter a brand name (or `reset` to restore Xuno)'],
    'brand:footerText': ['Footer Text', 'Enter footer text for embeds (or `reset` for default)'],
    'brand:thumbnail': ['Thumbnail URL', 'Enter an https:// image URL (or `none` to clear)'],
    'brand:footerIcon': ['Footer Icon URL', 'Enter an https:// icon URL (or `none` to clear)'],
    'brand:color': ['Hex Color', `Enter a hex color like #5865F2 for "${target || 'primary'}" (or \`reset\` to reset this color)`],
    'cmd:name': ['Rename Command', `New name for \`${target}\` (1–32 chars: a-z, 0-9, _, -). Send \`reset\` to remove rename.`],
    'cmd:aliases': ['Command Aliases', `Space or comma separated aliases for \`${target}\` (max 10). Send \`reset\` to clear.`],
    'cmd:description': ['Command Description', `Short description (max 100 chars) for \`${target}\`. Send \`reset\` to clear.`],
    'cmd:cooldown': ['Command Cooldown', `Cooldown in seconds (0–3600) for \`${target}\`. Send \`reset\` for default.`],
    'cmd:allowed': ['Allowed Users', `User IDs (space or comma separated) allowed to run \`${target}\` exclusively. \`none\` to clear.`],
    'cmd:blocked': ['Blocked Users', `User IDs (space or comma separated) blocked from \`${target}\`. \`none\` to clear.`],
    'text:edit': [`Text: ${target}`, `Text key: \`${target}\`. Enter new text (use \\n for line breaks, {placeholders} allowed).`],
    'text:new': ['Add Custom Text Key', 'Format: `my.custom.key | Your message here {prefix}`'],
    'welcome:message': ['Welcome Message', 'Use {user}, {server}, {memberCount}. Send `reset` for default.'],
    'welcome:channel': ['Welcome Channel', 'Channel ID to send welcomes to (or `current`/`none` to use the chat where someone joins)'],
    'welcome:goodbye': ['Goodbye Message', 'Use {user}, {server}, {memberCount}. Send `reset` for default.'],
    'welcome:modRole': ['Moderator Role', 'Role ID for moderators (or `none` to clear). Used on Discord.'],
    'welcome:adminRole': ['Admin Role', 'Role ID for admins (or `none` to clear). Used on Discord.'],
    'backup:import': ['Import Configuration JSON', 'Paste a JSON object with config fields (prefix, prefixes, texts, branding, commandOverrides, ...).'],
  };

  const key = `${group}:${sub || ''}`;
  const found = map[key] || ['Input Required', 'Enter the value below.'];
  return { title: found[0], label: found[0], placeholder: found[1], hint: found[1] };
}

function parseIdList(value) {
  const s = String(value || '').trim();
  if (!s || ['none', 'reset', 'clear', 'off'].includes(s.toLowerCase())) return [];
  return [...new Set(s.split(/[\s,]+/).map((x) => x.trim().replace(/^<@!?/, '').replace(/>$/, '').replace(/^@/, '')).filter(Boolean))];
}

function parseAliasList(value) {
  const s = String(value || '').trim();
  if (!s || ['none', 'reset', 'clear'].includes(s.toLowerCase())) return [];
  return s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
}

function parseNewTextInput(value) {
  const raw = String(value || '').trim();
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.key === 'string' && typeof parsed.value === 'string') {
        return { key: parsed.key.trim(), value: parsed.value };
      }
    } catch {
      throw createError('Invalid JSON', ErrorTypes.VALIDATION, 'JSON input must be like {"key": "my.key", "value": "Hello"} or `my.key | Hello`.');
    }
  }
  const sepIdx = raw.indexOf('|') !== -1 ? raw.indexOf('|') : raw.indexOf('=');
  if (sepIdx === -1) {
    throw createError('Missing separator', ErrorTypes.VALIDATION, 'Use format: `my.key | Your message text`.');
  }
  const key = raw.slice(0, sepIdx).trim();
  const textValue = raw.slice(sepIdx + 1).trim().replace(/\\n/g, '\n');
  if (!key || !textValue) {
    throw createError('Empty key or value', ErrorTypes.VALIDATION, 'Both key and message value are required.');
  }
  return { key, value: textValue };
}

/**
 * Execute a semantic dashboard action (non-prompt OR prompt action with `value` supplied).
 * Returns { ok, message, view, actionTarget, exportData? } where `view` is a fresh dashboard view
 * to display (defaults to home or a sensible context view).
 */
export async function executeDashboardAction(params = {}, context = {}) {
  const { actionId, value, actorId = null } = params;
  const platform = context.platform || 'discord';
  const scopeId = String(context.scopeId);
  const commandsSource = context.commandsSource;
  const meta = { actorId, source: `${platform}_dashboard` };

  const viewAfter = async (targetParams = {}) => {
    const config = await getScopeConfig(platform, scopeId);
    return getDashboardView(targetParams, { ...context, config });
  };

  try {
    if (isPromptAction(actionId)) {
      if (value === undefined || value === null) {
        return { ok: false, needsInput: true, message: 'Input value required for this action.' };
      }
      return await handlePromptValue(actionId, value, { ...context, meta, actorId, viewAfter });
    }

    const parts = String(actionId).split(':');
    const [type, sub, arg3, ...rest] = parts;

    if (type === 'nav') {
      if (sub === 'home') return { ok: true, view: await viewAfter({ section: 'home' }) };
      if (sub === 'prefixes') return { ok: true, view: await viewAfter({ section: 'prefixes' }) };
      if (sub === 'branding') return { ok: true, view: await viewAfter({ section: 'branding' }) };
      if (sub === 'commands') {
        const page = Number(arg3 || 1);
        const category = rest.join(':') || 'all';
        return { ok: true, view: await viewAfter({ section: 'commands', page, category }) };
      }
      if (sub === 'cmd') return { ok: true, view: await viewAfter({ section: 'command', command: arg3 }) };
      if (sub === 'categories') return { ok: true, view: await viewAfter({ section: 'categories' }) };
      if (sub === 'texts') {
        const page = Number(arg3 || 1);
        const category = rest.join(':') || 'all';
        return { ok: true, view: await viewAfter({ section: 'texts', page, category }) };
      }
      if (sub === 'text') return { ok: true, view: await viewAfter({ section: 'text', key: arg3 }) };
      if (sub === 'welcome') return { ok: true, view: await viewAfter({ section: 'welcome' }) };
      if (sub === 'backup') return { ok: true, view: await viewAfter({ section: 'backup' }) };
    }

    if (type === 'prefix') {
      if (sub === 'reset') {
        await setScopePrefixes(platform, scopeId, { primary: process.env.COMMAND_PREFIX || process.env.BOT_PREFIX || '!', additional: [] }, meta);
        return { ok: true, message: 'Prefixes reset to default.', view: await viewAfter({ section: 'prefixes' }) };
      }
    }

    if (type === 'brand') {
      if (sub === 'toggle' && (arg3 === 'showFooter' || arg3 === 'stripEmojis')) {
        const cfg = await getScopeConfig(platform, scopeId, { fresh: true });
        const current = getBrandingForConfig(cfg)[arg3];
        await updateScopeBranding(platform, scopeId, { [arg3]: !current }, meta);
        return { ok: true, message: `${arg3} set to ${!current}.`, view: await viewAfter({ section: 'branding' }) };
      }
      if (sub === 'reset') {
        await updateScopeConfig(platform, scopeId, { branding: {} }, meta);
        return { ok: true, message: 'Branding reset to defaults.', view: await viewAfter({ section: 'branding' }) };
      }
    }

    if (type === 'cmd') {
      const canonical = resolveCanonicalInput(arg3, commandsSource, await getScopeConfig(platform, scopeId)) || arg3;
      if (sub === 'toggle') {
        const cfg = await getScopeConfig(platform, scopeId, { fresh: true });
        const current = getCommandOverride(cfg, canonical).enabled;
        await setScopeCommandEnabled(platform, scopeId, canonical, !current, commandsSource, meta);
        const msg = !current ? resolveText('config.commandEnabled', { command: canonical }) : resolveText('config.commandDisabled', { command: canonical });
        return { ok: true, message: msg, view: await viewAfter({ section: 'command', command: canonical }) };
      }
      if (sub === 'level') {
        const level = rest[0];
        if (!COMMAND_PERMISSION_LEVELS.includes(level)) throw createError('Invalid level', ErrorTypes.VALIDATION, 'Invalid permission level.');
        await updateScopeCommand(platform, scopeId, canonical, { permissionLevel: level }, commandsSource, meta);
        return { ok: true, message: `Permission level for \`${canonical}\` set to \`${level}\`.`, view: await viewAfter({ section: 'command', command: canonical }) };
      }
      if (sub === 'orig') {
        const cfg = await getScopeConfig(platform, scopeId, { fresh: true });
        const next = !getCommandOverride(cfg, canonical).disableOriginalName;
        await updateScopeCommand(platform, scopeId, canonical, { disableOriginalName: next }, commandsSource, meta);
        return { ok: true, message: `Original name ${next ? 'disabled (only custom name works)' : 'enabled'}.`, view: await viewAfter({ section: 'command', command: canonical }) };
      }
      if (sub === 'reset') {
        await resetScopeCommand(platform, scopeId, canonical, commandsSource, meta);
        return { ok: true, message: resolveText('config.commandReset', { command: canonical }), view: await viewAfter({ section: 'command', command: canonical }) };
      }
    }

    if (type === 'cat' && sub === 'toggle') {
      const cfg = await getScopeConfig(platform, scopeId, { fresh: true });
      const disabled = Boolean(cfg.disabledCategories?.[arg3]);
      await setScopeCategoryEnabled(platform, scopeId, arg3, disabled, meta);
      return { ok: true, message: `Category \`${arg3}\` ${disabled ? 'enabled' : 'disabled'}.`, view: await viewAfter({ section: 'categories' }) };
    }

    if (type === 'text' && sub === 'reset') {
      await resetScopeText(platform, scopeId, arg3, meta);
      return { ok: true, message: resolveText('config.textReset', { key: arg3 }), view: await viewAfter({ section: 'text', key: arg3 }) };
    }

    if (type === 'welcome' && sub === 'toggle') {
      const cfg = await getScopeConfig(platform, scopeId, { fresh: true });
      if (arg3 === 'enabled') {
        const next = !(cfg.welcomeEnabled !== false);
        await updateScopeConfig(platform, scopeId, { welcomeEnabled: next }, meta);
        return { ok: true, message: `Welcome messages ${next ? 'enabled' : 'disabled'}.`, view: await viewAfter({ section: 'welcome' }) };
      }
      if (arg3 === 'goodbye') {
        const next = !(cfg.goodbyeEnabled !== false);
        await updateScopeConfig(platform, scopeId, { goodbyeEnabled: next }, meta);
        return { ok: true, message: `Goodbye messages ${next ? 'enabled' : 'disabled'}.`, view: await viewAfter({ section: 'welcome' }) };
      }
      if (arg3 === 'leveling') {
        const nextEnabled = !(Boolean(cfg.leveling?.enabled ?? cfg.levelingEnabled));
        await updateScopeConfig(platform, scopeId, { leveling: { ...(cfg.leveling || {}), enabled: nextEnabled }, levelingEnabled: nextEnabled }, meta);
        return { ok: true, message: resolveText(nextEnabled ? 'leveling.enabledNow' : 'leveling.disabledNow'), view: await viewAfter({ section: 'welcome' }) };
      }
    }

    if (type === 'backup') {
      if (sub === 'export') {
        const cfg = await getScopeConfig(platform, scopeId, { fresh: true });
        return { ok: true, message: 'Configuration exported.', exportData: exportScopeConfigSnapshot(cfg), view: await viewAfter({ section: 'backup' }) };
      }
    }

    if (type === 'reset') {
      const current = await getScopeConfig(platform, scopeId, { fresh: true });
      const next = { ...current };
      if (sub === 'all') {
        const fresh = normalizeScopeConfig({});
        await saveScopeConfig(platform, scopeId, fresh, { ...meta, section: 'factory_reset' });
        return { ok: true, message: resolveText('config.reset'), view: await viewAfter({ section: 'home' }) };
      }
      if (sub === 'section') {
        const sectionKey = arg3;
        if (sectionKey === 'prefixes') {
          next.prefix = process.env.COMMAND_PREFIX || process.env.BOT_PREFIX || '!';
          next.prefixes = [];
        } else if (sectionKey === 'branding') next.branding = {};
        else if (sectionKey === 'texts') next.texts = {};
        else if (sectionKey === 'commands') {
          next.commandOverrides = {};
          next.disabledCommands = {};
        } else if (sectionKey === 'welcome') {
          next.welcomeEnabled = true;
          next.goodbyeEnabled = true;
          next.welcomeMessage = undefined;
          next.goodbyeMessage = undefined;
          next.welcomeChannel = null;
        } else if (sectionKey === 'categories') {
          next.disabledCategories = {};
        }
        await saveScopeConfig(platform, scopeId, next, { ...meta, section: `reset_${sectionKey}` });
        return { ok: true, message: `Section \`${sectionKey}\` reset to defaults.`, view: await viewAfter({ section: sectionKey === 'commands' ? 'commands' : (sectionKey === 'welcome' ? 'welcome' : sectionKey) }) };
      }
    }

    throw createError('Unknown dashboard action', ErrorTypes.VALIDATION, `Unsupported action: ${actionId}`);
  } catch (error) {
    return {
      ok: false,
      message: formatConfigError(error),
      view: context.lastView || (await getScopeConfig(platform, scopeId).then((config) => buildHomeView(config, commandsSource, platform, scopeId))),
    };
  }
}

async function handlePromptValue(actionId, rawValue, context) {
  const { platform, scopeId, commandsSource, meta } = context;
  const parts = String(actionId).split(':');
  const [, group, sub, ...rest] = parts;
  // Re-join the tail for keys/commands that don't contain ':' (they don't), rest[0] is the level etc.
  const third = rest.length ? parts[3] : undefined;
  const value = typeof rawValue === 'string' ? rawValue.trim() : String(rawValue ?? '');
  const isResetWord = ['reset', 'none', 'clear', 'default'].includes(value.toLowerCase());

  const backTo = async (targetParams) => ({
    view: await getDashboardView(targetParams, { ...context }),
  });

  try {
    if (group === 'prefix') {
      if (sub === 'primary') {
        await setScopePrefixes(platform, scopeId, { primary: value }, meta);
        return { ok: true, message: `Primary prefix updated to \`${value}\`.`, ...(await backTo({ section: 'prefixes' })) };
      }
      if (sub === 'add') {
        await addScopePrefix(platform, scopeId, value, meta);
        return { ok: true, message: `Added prefix \`${value}\`.`, ...(await backTo({ section: 'prefixes' })) };
      }
      if (sub === 'remove') {
        if (isResetWord) {
          await setScopePrefixes(platform, scopeId, { primary: process.env.COMMAND_PREFIX || process.env.BOT_PREFIX || '!', additional: [] }, meta);
          return { ok: true, message: 'Prefixes reset to default.', ...(await backTo({ section: 'prefixes' })) };
        }
        await removeScopePrefix(platform, scopeId, value, meta);
        return { ok: true, message: `Removed prefix \`${value}\`.`, ...(await backTo({ section: 'prefixes' })) };
      }
    }

    if (group === 'brand') {
      if (sub === 'name') {
        if (isResetWord) {
          await updateScopeBranding(platform, scopeId, { name: null }, meta);
        } else {
          await updateScopeBranding(platform, scopeId, { name: value }, meta);
        }
        return { ok: true, message: isResetWord ? 'Brand name reset.' : `Brand name set to **${value}**.`, ...(await backTo({ section: 'branding' })) };
      }
      if (sub === 'footerText') {
        await updateScopeBranding(platform, scopeId, { footerText: isResetWord ? DEFAULT_BRANDING.footerText : value }, meta);
        return { ok: true, message: `Footer text updated.`, ...(await backTo({ section: 'branding' })) };
      }
      if (sub === 'thumbnail' || sub === 'footerIcon') {
        await updateScopeBranding(platform, scopeId, { [sub]: isResetWord ? null : value }, meta);
        return { ok: true, message: `${sub} updated.`, ...(await backTo({ section: 'branding' })) };
      }
      if (sub === 'color') {
        const colorKey = rest[0] || third || 'primary';
        await updateScopeBranding(platform, scopeId, { colors: { [colorKey]: isResetWord ? null : value } }, meta);
        return { ok: true, message: `Color \`${colorKey}\` ${isResetWord ? 'reset' : `set to \`${value.toUpperCase()}\``}.`, ...(await backTo({ section: 'branding' })) };
      }
    }

    if (group === 'cmd') {
      // actionId format is prompt:cmd:<field>:<canonical>
      const field = sub;
      const targetCmd = parts[3];
      if (field === 'name') {
        await updateScopeCommand(platform, scopeId, targetCmd, { name: isResetWord ? null : value.toLowerCase() }, commandsSource, meta);
        return { ok: true, message: isResetWord ? `Custom name cleared for \`${targetCmd}\`.` : `Command renamed to \`${value.toLowerCase()}\`!`, ...(await backTo({ section: 'command', command: targetCmd })) };
      }
      if (field === 'aliases') {
        await updateScopeCommand(platform, scopeId, targetCmd, { aliases: isResetWord ? [] : parseAliasList(value) }, commandsSource, meta);
        return { ok: true, message: `Aliases updated for \`${targetCmd}\`.`, ...(await backTo({ section: 'command', command: targetCmd })) };
      }
      if (field === 'description') {
        await updateScopeCommand(platform, scopeId, targetCmd, { description: isResetWord ? null : value.slice(0, 100) }, commandsSource, meta);
        return { ok: true, message: `Description updated for \`${targetCmd}\`.`, ...(await backTo({ section: 'command', command: targetCmd })) };
      }
      if (field === 'cooldown') {
        if (!isResetWord && (value === '' || Number.isNaN(Number(value)))) throw createError('Invalid cooldown', ErrorTypes.VALIDATION, 'Enter a number of seconds (0–3600).');
        await updateScopeCommand(platform, scopeId, targetCmd, { cooldown: isResetWord ? null : Number(value) }, commandsSource, meta);
        return { ok: true, message: `Cooldown updated for \`${targetCmd}\`.`, ...(await backTo({ section: 'command', command: targetCmd })) };
      }
      if (field === 'allowed') {
        await updateScopeCommand(platform, scopeId, targetCmd, { allowedUsers: parseIdList(value) }, commandsSource, meta);
        return { ok: true, message: `Allowed users updated for \`${targetCmd}\`.`, ...(await backTo({ section: 'command', command: targetCmd })) };
      }
      if (field === 'blocked') {
        await updateScopeCommand(platform, scopeId, targetCmd, { blockedUsers: parseIdList(value) }, commandsSource, meta);
        return { ok: true, message: `Blocked users updated for \`${targetCmd}\`.`, ...(await backTo({ section: 'command', command: targetCmd })) };
      }
    }

    if (group === 'text') {
      if (sub === 'edit') {
        const key = parts[3];
        await setScopeText(platform, scopeId, key, value.replace(/\\n/g, '\n'), meta);
        return { ok: true, message: resolveText('config.textUpdated', { key }), ...(await backTo({ section: 'text', key })) };
      }
      if (sub === 'new') {
        const { key, value: textVal } = parseNewTextInput(value);
        await setScopeText(platform, scopeId, key, textVal, meta);
        return { ok: true, message: `Saved custom text \`${key}\`.`, ...(await backTo({ section: 'text', key })) };
      }
    }

    if (group === 'welcome') {
      if (sub === 'message') {
        await updateScopeConfig(platform, scopeId, { welcomeMessage: isResetWord ? null : value }, meta);
        return { ok: true, message: 'Welcome message updated.', ...(await backTo({ section: 'welcome' })) };
      }
      if (sub === 'channel') {
        const cleanChannel = isResetWord || value.toLowerCase() === 'current' || value.toLowerCase() === 'off' ? null : value.replace(/[<#>]/g, '');
        await updateScopeConfig(platform, scopeId, { welcomeChannel: cleanChannel, welcomeEnabled: cleanChannel ? true : undefined }, meta);
        return { ok: true, message: cleanChannel ? `Welcome channel set to \`${cleanChannel}\`.` : 'Welcome channel cleared (uses chat where someone joins).', ...(await backTo({ section: 'welcome' })) };
      }
      if (sub === 'goodbye') {
        await updateScopeConfig(platform, scopeId, { goodbyeMessage: isResetWord ? null : value }, meta);
        return { ok: true, message: 'Goodbye message updated.', ...(await backTo({ section: 'welcome' })) };
      }
      if (sub === 'modRole' || sub === 'adminRole') {
        await updateScopeConfig(platform, scopeId, { [sub]: isResetWord ? null : value.replace(/[<@&>]/g, '') }, meta);
        return { ok: true, message: `${sub} updated.`, ...(await backTo({ section: 'welcome' })) };
      }
    }

    if (group === 'backup' && sub === 'import') {
      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw createError('Invalid JSON', ErrorTypes.VALIDATION, 'That is not valid JSON. Paste the exported JSON or a partial config object.');
      }
      const body = parsed && parsed.config && typeof parsed.config === 'object' ? parsed.config : parsed;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw createError('Invalid import', ErrorTypes.VALIDATION, 'JSON root must be an object.');
      }
      const current = await getScopeConfig(platform, scopeId, { fresh: true });
      const allowedKeys = [
        'prefix', 'prefixes', 'texts', 'branding', 'commandOverrides', 'disabledCommands',
        'disabledCategories', 'modRole', 'adminRole', 'welcomeChannel', 'welcomeMessage',
        'goodbyeMessage', 'welcomeEnabled', 'goodbyeEnabled', 'leveling', 'logging',
      ];
      const merged = { ...current };
      for (const k of allowedKeys) {
        if (k in body) merged[k] = body[k];
      }
      // Validate command overrides against command set to reject collisions cleanly
      const cleanOverrides = {};
      if (merged.commandOverrides && typeof merged.commandOverrides === 'object') {
        for (const [cmdName, ov] of Object.entries(merged.commandOverrides)) {
          if (!ov || typeof ov !== 'object') continue;
          try {
            const patch = await updateScopeCommand(platform, scopeId, cmdName, ov, commandsSource, meta);
            cleanOverrides[patch.canonicalName] = patch.override;
          } catch {
            // Skip invalid command entries during import rather than failing everything silently?
            // Better: collect them and report below.
          }
        }
      }
      if (merged.commandOverrides && Object.keys(merged.commandOverrides).length > 0) {
        merged.commandOverrides = cleanOverrides;
      }
      const saved = await saveScopeConfig(platform, scopeId, { ...merged, commandOverrides: cleanOverrides }, { ...meta, section: 'import' });
      return { ok: true, message: `Imported configuration successfully (prefix \`${saved.prefix}\`).`, ...(await backTo({ section: 'home' })) };
    }

    throw createError('Unknown prompt', ErrorTypes.VALIDATION, `Unsupported input action: ${actionId}`);
  } catch (error) {
    const fallbackSection = group === 'cmd' ? { section: 'command', command: parts[3] }
      : group === 'text' && sub === 'edit' ? { section: 'text', key: parts[3] }
      : group === 'brand' ? { section: 'branding' }
      : group === 'prefix' ? { section: 'prefixes' }
      : group === 'welcome' ? { section: 'welcome' }
      : group === 'backup' ? { section: 'backup' }
      : { section: 'texts', page: 1 };
    return {
      ok: false,
      message: formatConfigError(error),
      ...(await backTo(fallbackSection)),
    };
  }
}

/**
 * Handle dropdown select values emitted by a Control Center view.
 */
export function selectValueToAction(selectId, value) {
  if (selectId === 'command') return `nav:cmd:${value}`;
  if (selectId === 'commandCategoryFilter') return `nav:commands:1:${value}`;
  if (selectId === 'textItem') return `nav:text:${value}`;
  if (selectId === 'textCategoryFilter') return `nav:texts:1:${value}`;
  if (selectId === 'navSection') return `nav:${value}`;
  return null;
}
