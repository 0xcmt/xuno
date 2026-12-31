import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';

process.env.DISCORD_TOKEN ||= 'test-token';
process.env.LOG_LEVEL = 'error';

const sc = await import('../src/core/scopeConfig.js');
const { TELEGRAM_COMMANDS } = await import('../src/platforms/telegram/commands.js');
const {
  getDashboardView, executeDashboardAction, selectValueToAction, describePromptInput,
} = await import('../src/services/dashboard/controlCenterCore.js');
const { renderTelegramDashboard } = await import('../src/platforms/telegram/dashboard.js');
const { getBrandingForConfig } = await import('../src/core/branding.js');
const { resolveText } = await import('../src/core/textCatalog.js');

const store = new Map();
let seedCounter = 0;

function nextScopeId(prefix = '-10090') {
  seedCounter += 1;
  return `${prefix}${String(seedCounter).padStart(4, '0')}`;
}

const adapter = {
  async get(key, fallback = null) {
    return store.has(key) ? structuredClone(store.get(key)) : fallback;
  },
  async set(key, value) {
    store.set(key, structuredClone(value));
    return true;
  },
  async delete(key) {
    store.delete(key);
    return true;
  },
};

sc.setScopeConfigStorageAdapter(adapter);

beforeEach(() => {
  sc.clearScopeConfigCache();
});

after(() => {
  sc.setScopeConfigStorageAdapter(null);
  sc.clearScopeConfigCache();
});

test('storage keys are platform-namespaced: Discord keeps legacy guild:<id>:config, Telegram uses guild:tg_<id>:config', () => {
  assert.equal(sc.getScopeStorageKey('discord', '123456'), 'guild:123456:config');
  assert.equal(sc.getScopeStorageKey('telegram', '-100123456'), 'guild:tg_-100123456:config');
  // Passing raw chat ID string never double-prefixes
  assert.notEqual(sc.getScopeStorageKey('telegram', '123456'), 'guild:123456:config');
  assert.equal(sc.getScopeStorageKey('tg', '42'), 'guild:tg_42:config');
});

test('Discord guild and Telegram chat with identical numeric ID never collide in storage', async () => {
  const id = '99887766';
  await sc.setScopePrefixes('discord', id, { primary: 'D!', additional: [] });
  await sc.setScopePrefixes('telegram', id, { primary: 'T!', additional: [] });
  const d = await sc.getScopeConfig('discord', id, { fresh: true });
  const t = await sc.getScopeConfig('telegram', id, { fresh: true });
  assert.equal(d.prefix, 'D!');
  assert.equal(t.prefix, 'T!');
});

test('scope prefix CRUD: set, add (max 10), remove (promotes or falls back to default)', async () => {
  const id = nextScopeId();
  let cfg = await sc.setScopePrefixes('telegram', id, { primary: '?', additional: ['!!', '.'] });
  assert.equal(cfg.prefix, '?');
  assert.deepEqual(cfg.prefixes, ['!!', '.']);

  cfg = await sc.addScopePrefix('telegram', id, '>>');
  assert.deepEqual(cfg.prefixes, ['!!', '.', '>>']);

  // Removing primary promotes next remaining prefix
  cfg = await sc.removeScopePrefix('telegram', id, '?');
  assert.equal(cfg.prefix, '!!');
  assert.ok(!cfg.prefixes.includes('!!'));

  // Removing non-existent prefix throws a typed validation error
  await assert.rejects(() => sc.removeScopePrefix('telegram', id, 'notthere'), /prefix not found/i);

  // Invalid prefix rejected
  await assert.rejects(() => sc.setScopePrefixes('telegram', id, { primary: '/bad' }), /invalid prefix/i);
});

test('texts, commands, categories CRUD and precise reset semantics (deleted keys stay deleted)', async () => {
  const id = nextScopeId();

  await sc.setScopeText('telegram', id, 'ping.message', 'Custom {ping}', {});
  await sc.setScopeText('telegram', id, 'my.custom.key', 'Custom key value', {});
  let cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  assert.equal(cfg.texts['ping.message'], 'Custom {ping}');
  assert.equal(resolveText('ping.message', { ping: 5 }, cfg), 'Custom 5');

  await sc.resetScopeText('telegram', id, 'ping.message', {});
  cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  assert.equal('ping.message' in cfg.texts, false);
  assert.equal(cfg.texts['my.custom.key'], 'Custom key value');

  // Invalid text key rejected
  await assert.rejects(() => sc.setScopeText('telegram', id, '__proto__.x', 'bad', {}), /key/i);

  // Command overrides sync disabledCommands and reset deletes override keys
  await sc.updateScopeCommand('telegram', id, 'ping', { name: 'pong', aliases: ['p'], cooldown: 9, enabled: false }, TELEGRAM_COMMANDS);
  cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  assert.equal(cfg.commandOverrides.ping.name, 'pong');
  assert.equal(cfg.commandOverrides.ping.enabled, false);
  assert.equal(cfg.disabledCommands.ping, true);

  await sc.resetScopeCommand('telegram', id, 'ping', TELEGRAM_COMMANDS, {});
  cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  assert.equal('ping' in cfg.commandOverrides, false);
  assert.equal('ping' in cfg.disabledCommands, false);

  // Protected command cannot be disabled
  await assert.rejects(() => sc.setScopeCommandEnabled('telegram', id, 'dashboard', false, TELEGRAM_COMMANDS), /protected/i);

  // Category disable + enable normalizes category key
  await sc.setScopeCategoryEnabled('telegram', id, 'Moderation', false);
  cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  const catKeys = Object.keys(cfg.disabledCategories).filter((k) => cfg.disabledCategories[k]);
  assert.equal(catKeys.length, 1);
  await sc.setScopeCategoryEnabled('telegram', id, 'Moderation', true);
  cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  assert.equal(Object.values(cfg.disabledCategories).filter(Boolean).length, 0);
});

test('branding updates validate colors/URLs and support resetting name and individual colors', async () => {
  const id = nextScopeId();
  await sc.updateScopeBranding('telegram', id, { name: 'Group Bot', footerText: 'Custom Footer', colors: { primary: 'abcdef' } });
  let cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  let brand = getBrandingForConfig(cfg);
  assert.equal(brand.name, 'Group Bot');
  assert.equal(brand.footerText, 'Custom Footer');
  assert.equal(brand.colors.primary, '#ABCDEF');

  await sc.updateScopeBranding('telegram', id, { name: null, colors: { primary: null } });
  cfg = await sc.getScopeConfig('telegram', id, { fresh: true });
  brand = getBrandingForConfig(cfg);
  assert.equal(brand.name, 'Xuno');
  assert.equal(brand.colors.primary, '#5865F2');

  await assert.rejects(() => sc.updateScopeBranding('telegram', id, { colors: { primary: 'not-a-color' } }));
  await assert.rejects(() => sc.updateScopeBranding('telegram', id, { thumbnail: 'javascript:alert(1)' }));
  await assert.rejects(() => sc.updateScopeBranding('telegram', id, { colors: { unknownColor: '#ffffff' } }));
});

test('scope config history records changes with actor and section', async () => {
  const id = nextScopeId();
  await sc.setScopePrefixes('telegram', id, { primary: '#' }, { actorId: '42', section: 'prefixes' });
  const hist = sc.getScopeConfigHistory('telegram', id);
  assert.ok(hist.length >= 1);
  assert.equal(hist[0].actorId, '42');
});

// ---------------- Control Center engine ----------------

test('getDashboardView returns valid views for every section on both platforms, renderable on Telegram', async () => {
  const scopeId = nextScopeId();
  await sc.setScopeText('telegram', scopeId, 'ping.message', '<script>alert("x")</script> Pong');
  const sections = [
    { section: 'home' },
    { section: 'prefixes' },
    { section: 'branding' },
    { section: 'commands', page: 1 },
    { section: 'commands', page: 2 },
    { section: 'command', command: 'ping' },
    { section: 'command', command: 'nonexistent-cmd' },
    { section: 'categories' },
    { section: 'texts', page: 1 },
    { section: 'texts', page: 2 },
    { section: 'text', key: 'ping.message' },
    { section: 'text', key: 'nonexistent.key' },
    { section: 'welcome' },
    { section: 'backup' },
  ];

  for (const platform of ['telegram', 'discord']) {
    for (const params of sections) {
      const view = await getDashboardView(params, { platform, scopeId, commandsSource: TELEGRAM_COMMANDS });
      assert.ok(view && typeof view.title === 'string', `missing title for ${JSON.stringify(params)}`);
      assert.ok(typeof view.text === 'string', `missing text for ${JSON.stringify(params)}`);
      assert.ok(Array.isArray(view.actions), `missing actions for ${JSON.stringify(params)}`);

      const rendered = renderTelegramDashboard(view);
      assert.ok(rendered.text.length <= 4096, `Telegram text exceeds 4096: ${rendered.text.length}`);
      assert.ok(rendered.payload.reply_markup.inline_keyboard.length <= 48);
      for (const row of rendered.payload.reply_markup.inline_keyboard) {
        for (const btn of row) {
          assert.ok(btn.callback_data && Buffer.byteLength(btn.callback_data, 'utf8') <= 64, `callback_data too long: ${btn.callback_data}`);
        }
      }
      if (platform === 'telegram') {
        assert.ok(!rendered.text.includes('<script>'), 'unescaped <script> leaked into Telegram HTML');
      }
    }
  }
});

test('selectValueToAction maps dropdown values to navigation actions', () => {
  assert.equal(selectValueToAction('command', 'ping'), 'nav:cmd:ping');
  assert.equal(selectValueToAction('commandCategoryFilter', 'moderation'), 'nav:commands:1:moderation');
  assert.equal(selectValueToAction('textItem', 'ping.message'), 'nav:text:ping.message');
  assert.equal(selectValueToAction('textCategoryFilter', 'messages'), 'nav:texts:1:messages');
  assert.equal(selectValueToAction('navSection', 'branding'), 'nav:branding');
  assert.equal(selectValueToAction('unknown', 'x'), null);
});

test('describePromptInput produces targeted hints for commands, colors, and text keys', () => {
  assert.match(describePromptInput('prompt:cmd:name:ping').hint, /`ping`/);
  assert.doesNotMatch(describePromptInput('prompt:cmd:name:ping').hint, /`name`/);
  assert.match(describePromptInput('prompt:brand:color:success').hint, /"success"/);
  assert.match(describePromptInput('prompt:text:edit:ping.message').hint, /ping\.message/);
});

test('executeDashboardAction: navigation, prompt input flow, command rename/orig/cooldown/level, protected rejection', async () => {
  const scopeId = nextScopeId();
  const context = { platform: 'telegram', scopeId, commandsSource: TELEGRAM_COMMANDS };

  const nav = await executeDashboardAction({ actionId: 'nav:prefixes' }, context);
  assert.equal(nav.ok, true);
  assert.ok(nav.view.title);

  // Prompt without value asks for input
  const needs = await executeDashboardAction({ actionId: 'prompt:prefix:primary' }, context);
  assert.equal(needs.needsInput, true);
  assert.equal(needs.ok, false);

  // Prompt with value updates prefix
  const setP = await executeDashboardAction({ actionId: 'prompt:prefix:primary', value: '?' }, context);
  assert.equal(setP.ok, true);
  assert.equal((await sc.getScopeConfig('telegram', scopeId, { fresh: true })).prefix, '?');

  // Color prompt
  const col = await executeDashboardAction({ actionId: 'prompt:brand:color:primary', value: '#112233' }, context);
  assert.equal(col.ok, true);
  assert.equal(getBrandingForConfig(await sc.getScopeConfig('telegram', scopeId, { fresh: true })).colors.primary, '#112233');

  // Rename command -> custom name + alias + cooldown + permission level via prompts/actions
  assert.equal((await executeDashboardAction({ actionId: 'prompt:cmd:name:ping', value: 'pong' }, context)).ok, true);
  assert.equal((await executeDashboardAction({ actionId: 'prompt:cmd:aliases:ping', value: 'p, fastping' }, context)).ok, true);
  assert.equal((await executeDashboardAction({ actionId: 'prompt:cmd:cooldown:ping', value: '15' }, context)).ok, true);
  assert.equal((await executeDashboardAction({ actionId: 'cmd:level:ping:moderator' }, context)).ok, true);

  let cfg = await sc.getScopeConfig('telegram', scopeId, { fresh: true });
  assert.equal(cfg.commandOverrides.ping.name, 'pong');
  assert.deepEqual(cfg.commandOverrides.ping.aliases, ['p', 'fastping']);
  assert.equal(cfg.commandOverrides.ping.cooldown, 15);
  assert.equal(cfg.commandOverrides.ping.permissionLevel, 'moderator');

  // Hide original name toggle
  assert.equal((await executeDashboardAction({ actionId: 'cmd:orig:ping' }, context)).ok, true);
  cfg = await sc.getScopeConfig('telegram', scopeId, { fresh: true });
  assert.equal(cfg.commandOverrides.ping.disableOriginalName, true);

  // Protected toggle via dashboard returns ok:false instead of disabling
  const prot = await executeDashboardAction({ actionId: 'cmd:toggle:dashboard' }, context);
  assert.equal(prot.ok, false);
  assert.match(prot.message, /protected|cannot be disabled/i);

  // Text edit + reset prompts
  assert.equal((await executeDashboardAction({ actionId: 'prompt:text:edit:ping.message', value: 'Custom ping!' }, context)).ok, true);
  assert.equal((await sc.getScopeConfig('telegram', scopeId, { fresh: true })).texts['ping.message'], 'Custom ping!');
  assert.equal((await executeDashboardAction({ actionId: 'text:reset:ping.message' }, context)).ok, true);
  assert.equal('ping.message' in (await sc.getScopeConfig('telegram', scopeId, { fresh: true })).texts, false);

  // Custom text key prompt (`key | value`)
  assert.equal((await executeDashboardAction({ actionId: 'prompt:text:new', value: 'my.greet | Hello {user}' }, context)).ok, true);
  assert.equal((await sc.getScopeConfig('telegram', scopeId, { fresh: true })).texts['my.greet'], 'Hello {user}');

  // Export then import into a different scope
  const exported = await executeDashboardAction({ actionId: 'backup:export' }, context);
  assert.equal(exported.ok, true);
  assert.equal(exported.exportData.version, 1);
  assert.equal(exported.exportData.config.prefix, '?');

  const targetScope = nextScopeId();
  const imp = await executeDashboardAction(
    { actionId: 'prompt:backup:import', value: JSON.stringify(exported.exportData) },
    { ...context, scopeId: targetScope },
  );
  assert.equal(imp.ok, true, imp.message);
  const targetCfg = await sc.getScopeConfig('telegram', targetScope, { fresh: true });
  assert.equal(targetCfg.prefix, '?');
  assert.equal(targetCfg.commandOverrides.ping.name, 'pong');
  assert.equal(targetCfg.texts['my.greet'], 'Hello {user}');

  // Command reset & section reset & factory reset
  assert.equal((await executeDashboardAction({ actionId: 'cmd:reset:ping' }, context)).ok, true);
  assert.equal('ping' in (await sc.getScopeConfig('telegram', scopeId, { fresh: true })).commandOverrides, false);

  const sectionReset = await executeDashboardAction({ actionId: 'reset:section:texts' }, context);
  assert.equal(sectionReset.ok, true);
  assert.deepEqual((await sc.getScopeConfig('telegram', scopeId, { fresh: true })).texts, {});

  const allReset = await executeDashboardAction({ actionId: 'reset:all' }, context);
  assert.equal(allReset.ok, true);
  const fresh = await sc.getScopeConfig('telegram', scopeId, { fresh: true });
  assert.equal(fresh.commandOverrides.ping, undefined);
  assert.equal(fresh.texts['my.greet'], undefined);
});
