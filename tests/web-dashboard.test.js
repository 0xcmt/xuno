import assert from 'node:assert/strict';
import test, { before, after, beforeEach } from 'node:test';
import express from 'express';

process.env.DISCORD_TOKEN ||= 'test-token';
process.env.CLIENT_ID ||= '123456789012345678';
process.env.LOG_LEVEL = 'error';
delete process.env.DASHBOARD_ADMIN_KEY;

const { db } = await import('../src/utils/database/wrapper.js');
const { MemoryStorage } = await import('../src/utils/memoryStorage.js');
db.db = new MemoryStorage();
db.initialized = true;
db.useFallback = true;
db.connectionType = 'memory';

const sc = await import('../src/core/scopeConfig.js');
const { createDashboardRouter } = await import('../src/web/dashboard.js');
const { TELEGRAM_COMMANDS } = await import('../src/platforms/telegram/commands.js');

// Delegate scopeConfig storage to the same `db` wrapper used by readGuildConfig/getGuildConfig
// (mirrors production where both read/write `guild:<id>:config` in the database).
sc.setScopeConfigStorageAdapter({
  async get(key, fallback = null) {
    const val = await db.get(key, fallback);
    return val === undefined || val === null ? fallback : structuredClone(val);
  },
  async set(key, value) {
    return db.set(key, structuredClone(value));
  },
  async delete(key) {
    return db.delete(key);
  },
});

const ADMIN_KEY = 'test-admin-key-9f8e7d6c5b';

function makeDiscordCommand(name, description = `${name} command`) {
  return {
    category: 'Core',
    data: {
      name,
      description,
      toJSON() { return { name, description, options: [] }; },
    },
    execute: async () => {},
  };
}
const mockDiscordCommands = new Map([
  ['ping', makeDiscordCommand('ping', 'Ping Discord')],
  ['help', makeDiscordCommand('help', 'Help menu')],
  ['ban', makeDiscordCommand('ban', 'Ban member')],
  ['dashboard', makeDiscordCommand('dashboard', 'Control Center')],
  ['rc', makeDiscordCommand('rc', 'Recovery center')],
]);

let server;
let baseUrl;
let adminKeyValue = ADMIN_KEY;
let telegramBotMock = null;
const restCalls = [];
let discordReady = false;

const discordClientMock = {
  user: { id: '123456789012345678' },
  application: { id: '123456789012345678' },
  commands: mockDiscordCommands,
  guilds: { cache: new Map([['111222333444555666', { name: 'Guild One', memberCount: 42 }]]) },
  isReady: () => discordReady,
  rest: { put: async (route, { body }) => { restCalls.push({ route, body }); return body; } },
};

before(async () => {
  const app = express();
  app.use(createDashboardRouter({
    getAdminKey: () => adminKeyValue,
    getDiscordClient: () => discordClientMock,
    getTelegramInfo: () => ({ active: true, chats: 3 }),
    getTelegramBot: () => telegramBotMock,
    getCommandsSource: async (platform) => (platform === 'discord' ? mockDiscordCommands : TELEGRAM_COMMANDS),
  }));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  sc.setScopeConfigStorageAdapter(null);
  sc.clearScopeConfigCache();
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  adminKeyValue = ADMIN_KEY;
  discordReady = false;
  telegramBotMock = null;
  restCalls.length = 0;
});

async function req(method, path, { body, key = ADMIN_KEY, headers = {}, rawAuth = null } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (rawAuth !== null) h.authorization = rawAuth;
  else if (key !== null) h['x-admin-key'] = key;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: h,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, data, contentType };
}

// ---------------- Public pages & auth ----------------

test('public legal pages, SPA dashboard, and catalog are reachable without admin key', async () => {
  const ppHtml = await req('GET', '/privacy', { key: null });
  assert.equal(ppHtml.status, 200);
  assert.match(ppHtml.contentType, /text\/html/);
  assert.match(ppHtml.data, /Xuno/);
  assert.match(ppHtml.data, /Telegram/);
  assert.doesNotMatch(ppHtml.data, /<script>/i, 'legal markdown must not inject raw <script>');

  const ppMd = await req('GET', '/privacy?format=md', { key: null });
  assert.equal(ppMd.status, 200);
  assert.match(ppMd.contentType, /text\/markdown/);
  assert.match(ppMd.data, /^#\s/m);

  const tosHtml = await req('GET', '/terms', { key: null });
  assert.equal(tosHtml.status, 200);
  assert.match(tosHtml.data, /Terms/i);
  const tosMd = await req('GET', '/terms?format=md', { key: null });
  assert.equal(tosMd.status, 200);

  const dash = await req('GET', '/dashboard', { key: null });
  assert.equal(dash.status, 200);
  assert.match(dash.contentType, /text\/html/);
  assert.match(dash.data, /Xuno/);

  const cat = await req('GET', '/api/public/catalog', { key: null });
  assert.equal(cat.status, 200);
  assert.equal(cat.data.brand, 'Xuno');
  assert.ok(cat.data.texts && typeof cat.data.texts === 'object');
  assert.ok(Array.isArray(cat.data.permissionLevels));
  assert.deepEqual(cat.data.docs, { privacy: '/privacy', terms: '/terms' });
});

test('admin API auth: 503 when unconfigured, 401 on wrong/missing key, Bearer and X-Admin-Key accepted', async () => {
  adminKeyValue = '';
  const disabled = await req('GET', '/api/admin/status', { key: null });
  assert.equal(disabled.status, 503);
  assert.equal(disabled.data.code, 'ADMIN_KEY_NOT_CONFIGURED');

  adminKeyValue = ADMIN_KEY;
  assert.equal((await req('GET', '/api/admin/status', { key: null })).status, 401);
  assert.equal((await req('GET', '/api/admin/status', { key: 'wrong-key' })).status, 401);
  assert.equal((await req('GET', '/api/admin/status', { key: ADMIN_KEY.slice(0, -1) })).status, 401);
  // Public endpoints still work while admin key wrong
  assert.equal((await req('GET', '/api/public/catalog', { key: null })).status, 200);

  const viaHeader = await req('GET', '/api/admin/status', { key: ADMIN_KEY });
  assert.equal(viaHeader.status, 200);
  assert.equal(viaHeader.data.brand, 'Xuno');
  assert.equal(viaHeader.data.platforms.telegram.active, true);

  const viaBearer = await req('GET', '/api/admin/status', { rawAuth: `Bearer ${ADMIN_KEY}` });
  assert.equal(viaBearer.status, 200);
});

test('admin status and scope listing include Discord guilds, cached Telegram chats, and persisted scopes', async () => {
  await db.set('guild:tg_-100424242424:config', { prefix: '?', prefixes: [] });
  await db.set('guild:111222333444555666:config', { prefix: '!', prefixes: [] });

  const tgScopes = await req('GET', '/api/admin/scopes?platform=telegram');
  assert.equal(tgScopes.status, 200);
  assert.ok(tgScopes.data.scopes.some((s) => s.scopeId === '-100424242424' && s.platform === 'telegram'));

  const dcScopes = await req('GET', '/api/admin/scopes?platform=discord');
  assert.equal(dcScopes.status, 200);
  assert.ok(dcScopes.data.scopes.some((s) => s.scopeId === '111222333444555666' && s.label === 'Guild One'));
});

// ---------------- Prefixes, branding, texts CRUD ----------------

test('REST prefixes CRUD + validation errors (400 on invalid prefix)', async () => {
  const scope = '-100111222333';
  const base = `/api/admin/prefixes/telegram/${scope}`;

  assert.deepEqual((await req('GET', base)).data, { primary: '!', additional: [], all: ['!'] });

  const put = await req('PUT', base, { body: { primary: '?', additional: ['!!', '?', '.'] } });
  assert.equal(put.status, 200);
  assert.equal(put.data.primary, '?');
  assert.deepEqual(put.data.additional, ['!!', '.']);

  const post = await req('POST', base, { body: { prefix: '>>' } });
  assert.equal(post.status, 200);
  assert.ok(post.data.all.includes('>>'));

  const del = await req('DELETE', `${base}?prefix=${encodeURIComponent('>>')}`);
  assert.equal(del.status, 200);
  assert.ok(!del.data.all.includes('>>'));

  assert.equal((await req('PUT', base, { body: { primary: '/slash' } })).status, 400);
  assert.equal((await req('PUT', base, { body: { primary: 'has space' } })).status, 400);
});

test('REST branding CRUD + color validation + reset', async () => {
  const base = '/api/admin/branding/telegram/-100555000111';
  const patch = await req('PATCH', base, { body: { name: 'My Guild Bot', footerText: 'Custom FT', colors: { primary: '#ABCDEF' } } });
  assert.equal(patch.status, 200);
  assert.equal(patch.data.branding.name, 'My Guild Bot');
  assert.equal(patch.data.branding.colors.primary, '#ABCDEF');

  const get = await req('GET', base);
  assert.equal(get.data.branding.footerText, 'Custom FT');

  assert.equal((await req('PATCH', base, { body: { colors: { primary: 'nothex' } } })).status, 400);

  const del = await req('DELETE', base);
  assert.equal(del.status, 200);
  assert.equal(del.data.branding.name, 'Xuno');
});

test('REST texts CRUD (including custom keys and dot-key DELETE) + catalog filtering', async () => {
  const scope = '-100777888999';
  const base = `/api/admin/texts/telegram/${scope}`;

  const put = await req('PUT', base, { body: { key: 'ping.message', value: 'Pong from REST in {ms}ms' } });
  assert.equal(put.status, 200);

  await req('PUT', base, { body: { key: 'custom.welcome', value: 'Welcome!' } });

  const get = await req('GET', base);
  assert.equal(get.status, 200);
  const pingEntry = get.data.entries.find((e) => e.key === 'ping.message');
  assert.equal(pingEntry.value, 'Pong from REST in {ms}ms');
  assert.equal(pingEntry.customized, true);
  assert.ok(get.data.entries.some((e) => e.key === 'custom.welcome'));

  const query = await req('GET', `${base}?q=Pong from REST`);
  assert.ok(query.data.entries.some((e) => e.key === 'ping.message'));

  // Dot-key path parameter works directly in Express 5
  const del = await req('DELETE', `${base}/${encodeURIComponent('ping.message')}`);
  assert.equal(del.status, 200);
  const after = await req('GET', base);
  assert.equal(after.data.entries.find((e) => e.key === 'ping.message').customized, false);
  assert.ok(after.data.entries.some((e) => e.key === 'custom.welcome'));

  assert.equal((await req('PUT', base, { body: { key: '__proto__.bad', value: 'x' } })).status, 400);
});

// ---------------- Commands & config CRUD ----------------

test('REST commands list, PATCH override (rename, cooldown, level, aliases), invalid patches -> 400, protected rules, reset', async () => {
  const scope = '-100121212121';
  const base = `/api/admin/commands/telegram/${scope}`;

  const list = await req('GET', base);
  assert.equal(list.status, 200);
  assert.ok(list.data.commands.length >= 40);
  const pingBefore = list.data.commands.find((c) => c.canonicalName === 'ping');
  assert.equal(pingBefore.primaryName, 'ping');
  assert.equal(pingBefore.enabled, true);

  const patch = await req('PATCH', `${base}/ping`, {
    body: { name: 'pong', aliases: ['pg'], cooldown: 7, permissionLevel: 'moderator', description: 'Custom pong description' },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.data.effective.primaryName, 'pong');
  assert.ok(patch.data.effective.invocableNames.includes('pg'));

  // Rename by canonical and by current custom name both work
  const byAliasTarget = await req('PATCH', `${base}/pong`, { body: { cooldown: 20 } });
  assert.equal(byAliasTarget.status, 200);
  assert.equal(byAliasTarget.data.override.cooldown, 20);

  // Invalid patches -> 400 with error details
  assert.equal((await req('PATCH', `${base}/ping`, { body: { name: 'bad name!!' } })).status, 400);
  assert.equal((await req('PATCH', `${base}/ping`, { body: { cooldown: 99999 } })).status, 400);
  assert.equal((await req('PATCH', `${base}/ping`, { body: { permissionLevel: 'god' } })).status, 400);
  assert.equal((await req('PATCH', `${base}/unknowncmdxyz`, { body: { cooldown: 5 } })).status, 400);

  // Protected commands cannot be disabled
  const prot = await req('PATCH', `${base}/dashboard`, { body: { enabled: false } });
  assert.equal(prot.status, 400);
  assert.match(JSON.stringify(prot.data), /protected|cannot be disabled/i);

  // Category toggle
  const catOff = await req('POST', `${base}/category`, { body: { category: 'Moderation', enabled: false } });
  assert.equal(catOff.status, 200);
  assert.equal(catOff.data.disabledCategories.moderation, true);
  assert.equal((await req('POST', `${base}/category`, { body: { category: '' } })).status, 400);

  // DELETE resets command override
  const del = await req('DELETE', `${base}/ping`);
  assert.equal(del.status, 200);
  assert.equal(del.data.config.commandOverrides.ping, undefined);

  // Discord scope commands use Discord command source
  const dcList = await req('GET', '/api/admin/commands/discord/111222333444555666');
  assert.equal(dcList.status, 200);
  assert.ok(dcList.data.commands.some((c) => c.canonicalName === 'ping' && c.description === 'Ping Discord'));
  const dcPatch = await req('PATCH', '/api/admin/commands/discord/111222333444555666/ping', { body: { name: 'dping' } });
  assert.equal(dcPatch.status, 200);
  assert.equal(dcPatch.data.effective.primaryName, 'dping');
});

test('REST config PATCH (general settings + nested overrides), export/import round-trip, section/full reset, history', async () => {
  const scope = '-100343434343';
  const cfgUrl = `/api/admin/config/telegram/${scope}`;

  const patch = await req('PATCH', cfgUrl, {
    body: {
      prefix: '?',
      prefixes: ['!!'],
      welcomeEnabled: true,
      welcomeMessage: 'Hello {user}!',
      welcomeChannel: '-100999888777',
      levelingEnabled: true,
      branding: { name: 'ImportedBot' },
      texts: { 'ping.message': 'Custom ping' },
      commandOverrides: { ping: { name: 'pong' } },
    },
  });
  assert.equal(patch.status, 200);
  assert.equal(patch.data.config.prefix, '?');
  assert.deepEqual(patch.data.config.prefixes, ['!!']);
  assert.equal(patch.data.config.welcomeMessage, 'Hello {user}!');
  assert.equal(patch.data.config.commandOverrides.ping.name, 'pong');
  assert.deepEqual(patch.data.effective.prefixes, ['?', '!!']);

  // Invalid PATCH section (prefix with space) -> 400
  assert.equal((await req('PATCH', cfgUrl, { body: { prefix: 'bad prefix' } })).status, 400);

  // GET config
  const get = await req('GET', cfgUrl);
  assert.equal(get.status, 200);
  assert.equal(get.data.config.prefix, '?');

  // Export -> import into another scope
  const exp = await req('GET', `${cfgUrl}/export`);
  assert.equal(exp.status, 200);
  assert.equal(exp.data.version, 1);
  assert.equal(exp.data.config.prefix, '?');

  const targetUrl = '/api/admin/config/telegram/-100565656565';
  const imp = await req('POST', `${targetUrl}/import`, { body: exp.data });
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  assert.equal(imp.data.config.prefix, '?');
  assert.equal(imp.data.config.welcomeMessage, 'Hello {user}!');
  assert.equal(imp.data.config.commandOverrides.ping.name, 'pong');

  assert.equal((await req('POST', `${targetUrl}/import`, { body: [1, 2, 3] })).status, 400);

  // History recorded
  const hist = await req('GET', `${cfgUrl}/history`);
  assert.equal(hist.status, 200);
  assert.ok(Array.isArray(hist.data.history));
  assert.ok(hist.data.history.length >= 1);

  // Section reset (texts) leaves other sections intact
  const secReset = await req('POST', `${cfgUrl}/reset`, { body: { section: 'texts' } });
  assert.equal(secReset.status, 200);
  assert.deepEqual(secReset.data.config.texts, {});
  assert.equal(secReset.data.config.prefix, '?');
  assert.equal(secReset.data.config.commandOverrides.ping.name, 'pong');

  // Unknown section -> 400
  assert.equal((await req('POST', `${cfgUrl}/reset`, { body: { section: 'nope' } })).status, 400);

  // Full reset restores defaults
  const allReset = await req('POST', `${cfgUrl}/reset`, { body: { section: 'all' } });
  assert.equal(allReset.status, 200);
  assert.equal(allReset.data.config.prefix, '!');
  assert.deepEqual(allReset.data.config.commandOverrides, {});
});

test('Telegram native menu sync and Discord slash sync/clear REST triggers', async () => {
  // Telegram bot not connected -> 409
  assert.equal((await req('POST', '/api/admin/telegram/menu/sync', { body: {} })).status, 409);

  // Connect mock bot -> syncs with custom names and chat scope
  let syncedList = null;
  telegramBotMock = { api: { setMyCommands: async (list) => { syncedList = list; return true; } } };
  const tgScope = '-100998877665';
  await req('PATCH', `/api/admin/commands/telegram/${tgScope}/ping`, { body: { name: 'pong' } });
  const syncRes = await req('POST', '/api/admin/telegram/menu/sync', { body: { scopeId: tgScope } });
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.data.ok, true);
  assert.ok(syncRes.data.synced > 0);
  assert.ok(syncedList.some((c) => c.command === 'pong'));

  // Discord slash sync: 409 while not ready, 200 when ready, DELETE clears
  const dcGuild = '111222333444555666';
  assert.equal((await req('POST', `/api/admin/slash/${dcGuild}/sync`)).status, 409);
  assert.equal((await req('DELETE', `/api/admin/slash/${dcGuild}`)).status, 409);

  discordReady = true;
  await req('PATCH', `/api/admin/commands/discord/${dcGuild}/ping`, { body: { name: 'dping' } });
  const dcSync = await req('POST', `/api/admin/slash/${dcGuild}/sync`);
  assert.equal(dcSync.status, 200, JSON.stringify(dcSync.data));
  assert.equal(dcSync.data.ok, true);
  assert.ok(restCalls.some((c) => c.route.includes(`/guilds/${dcGuild}/commands`) && c.body.some((b) => b.name === 'dping')));

  const dcClear = await req('DELETE', `/api/admin/slash/${dcGuild}`);
  assert.equal(dcClear.status, 200);
  assert.deepEqual(restCalls.at(-1).body, []);
});
