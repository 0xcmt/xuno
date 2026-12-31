import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';

process.env.DISCORD_TOKEN ||= 'test-token';
process.env.CLIENT_ID ||= '123456789012345678';
process.env.LOG_LEVEL = 'error';
// Simulate Termux environment path var
process.env.PREFIX = '/data/data/com.termux/files/usr';

const { getDefaultPrefix, isValidPrefix, getPrefixesForConfig, matchPrefixCommand, splitArgs } = await import('../src/core/prefixes.js');
const { resolveText, interpolate, setGlobalTextOverrides, getGlobalTextOverrides, normalizeTextKey, isValidTextKey, sanitizeTextMap, getTextCatalog } = await import('../src/core/textCatalog.js');
const { DEFAULT_TEXTS, DEFAULT_BRANDING } = await import('../src/core/defaults.js');
const { runInScope } = await import('../src/core/context.js');
const { getBrandingForConfig, isValidHexColor, normalizeHexColor } = await import('../src/core/branding.js');
const {
  isValidCommandName, isProtectedCommandName, normalizeCommandOverride, buildInvocationIndex,
  resolveCanonicalCommand, getEffectiveCommandMeta, isCommandEnabledForConfig,
  evaluateCommandAccess, validateCommandOverridePatch,
} = await import('../src/core/commandConfig.js');
const { validateGuildConfigOrThrow, GuildConfigSchema } = await import('../src/utils/schemas.js');
const { PROTECTED_COMMANDS } = await import('../src/config/commands/commandCategories.js');
const { TELEGRAM_COMMANDS } = await import('../src/platforms/telegram/commands.js');

beforeEach(() => {
  delete process.env.COMMAND_PREFIX;
  delete process.env.BOT_PREFIX;
  setGlobalTextOverrides({});
});

after(() => {
  setGlobalTextOverrides({});
});

// ---------------- Prefixes ----------------

test('getDefaultPrefix never reads POSIX/Termux PREFIX env var', () => {
  process.env.PREFIX = '/data/data/com.termux/files/usr';
  assert.equal(getDefaultPrefix(), '!');
  process.env.BOT_PREFIX = '>>';
  assert.equal(getDefaultPrefix(), '>>');
  process.env.COMMAND_PREFIX = '?';
  assert.equal(getDefaultPrefix(), '?');
});

test('isValidPrefix accepts safe tokens and rejects unsafe or reserved prefixes', () => {
  for (const good of ['!', '?', '!!', 'xuno', 'xuno!', 'x', 'ab cd'.replace(' ', ''), '🚀']) {
    assert.equal(isValidPrefix(good), true, `expected valid: ${good}`);
  }
  for (const bad of ['', '   ', 'a b', '/ping', '<@123>', '@everyone', 'everyone', 'here', 'a'.repeat(11), 'a`b', 'a\nb', null, 5]) {
    assert.equal(isValidPrefix(bad), false, `expected invalid: ${JSON.stringify(bad)}`);
  }
});

test('getPrefixesForConfig merges primary + additional prefixes (deduped, max 10)', () => {
  const cfg = { prefix: '!', prefixes: ['?', '!', '!!', 'bad prefix', '.'] };
  assert.deepEqual(getPrefixesForConfig(cfg), ['!', '?', '!!', '.']);

  const many = { prefix: 'p1', prefixes: ['p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11', 'p12'] };
  assert.equal(getPrefixesForConfig(many).length, 10);
  assert.deepEqual(getPrefixesForConfig({}), ['!']);
});

test('matchPrefixCommand matches longest prefix first, mentions, and ignores non-prefix chatter', () => {
  const cfg = { prefix: '!', prefixes: ['!!', '?'] };
  assert.deepEqual(matchPrefixCommand('!!ping a b', cfg), {
    matchedPrefix: '!!', commandName: 'ping', argsString: 'a b', args: ['a', 'b'],
  });
  assert.equal(matchPrefixCommand('!ping "hello world" 42', cfg).args[0], 'hello world');
  assert.equal(matchPrefixCommand('hello world', cfg), null);
  assert.equal(matchPrefixCommand('!', cfg), null);

  const mention = matchPrefixCommand('<@123456> Ping 1', cfg, '123456');
  assert.equal(mention.commandName, 'ping');
  assert.equal(mention.matchedPrefix, '<@123456>');
  const mentionBang = matchPrefixCommand('<@!123456> help', cfg, '123456');
  assert.equal(mentionBang.commandName, 'help');
});

test('splitArgs handles quotes and empty input', () => {
  assert.deepEqual(splitArgs(''), []);
  assert.deepEqual(splitArgs(`a "b c" 'd e' f`), ['a', 'b c', 'd e', 'f']);
});

// ---------------- Texts ----------------

test('resolveText resolution order: scope texts > global override > legacy > DEFAULT_TEXTS', () => {
  const key = 'messages.noPermission';
  const legacyResolved = resolveText(key);

  setGlobalTextOverrides({ [key]: 'Global override text' });
  assert.equal(resolveText(key), 'Global override text');

  const scopeCfg = { texts: { [key]: 'Scope override {custom}' }, prefix: '?' };
  assert.equal(resolveText(key, { custom: 'X' }, scopeCfg), 'Scope override X');

  assert.deepEqual(getGlobalTextOverrides(), { [key]: 'Global override text' });
  setGlobalTextOverrides({});
  assert.equal(resolveText(key), legacyResolved);
});

test('bare legacy text keys map to messages.* and built-in vars (prefix, botName) interpolate', () => {
  assert.equal(normalizeTextKey('noPermission'), 'messages.noPermission');
  assert.equal(normalizeTextKey('cooldownActive'), 'messages.cooldownActive');
  assert.equal(resolveText('noPermission'), resolveText('messages.noPermission'));
  // With no scope/global override, resolves a non-empty permission message
  assert.ok(resolveText('noPermission').length > 5);

  const cfg = { prefix: '?', texts: { 'custom.hello': 'Hi from {botName} — use {prefix}help (unknown: {mystery})' } };
  assert.equal(
    resolveText('custom.hello', {}, cfg),
    'Hi from Xuno — use ?help (unknown: {mystery})',
  );
  // Brand name from scope branding
  const branded = { prefix: '!', branding: { name: 'My Custom Bot' }, texts: { 'brand.name': '{botName}' } };
  assert.equal(resolveText('brand.name', {}, branded), 'My Custom Bot');
});

test('runInScope makes resolveText and getBrandingForConfig scope-aware inside AsyncLocalStorage', () => {
  runInScope({
    platform: 'telegram',
    guildId: '-1001',
    config: { prefix: '>>', texts: { 'messages.noPermission': 'Scoped nope' }, branding: { colors: { primary: '#111111' } } },
  }, () => {
    assert.equal(resolveText('noPermission'), 'Scoped nope');
    assert.equal(resolveText('custom.ping', { x: 1 }, { texts: { 'custom.ping': 'x={x}' } }), 'x=1');
    assert.equal(getBrandingForConfig().colors.primary, '#111111');
    assert.equal(getPrefixesForConfig()[0], '>>');
  });
});

test('interpolate preserves unknown placeholders and text key validation blocks prototype pollution', () => {
  assert.equal(interpolate('a {x} b {y}', { x: 10 }), 'a 10 b {y}');
  assert.equal(interpolate(null, {}), '');
  assert.equal(interpolate(123, {}), '');
  assert.equal(isValidTextKey('__proto__.polluted'), false);
  assert.equal(isValidTextKey('constructor.x'), false);
  assert.equal(isValidTextKey('a'), false);
  assert.equal(isValidTextKey('my.custom-key_1'), true);

  const polluted = JSON.parse('{"__proto__": "bad", "ok.key": "good", "short": 123}');
  const clean = sanitizeTextMap(polluted);
  assert.deepEqual(clean, { 'ok.key': 'good' });
  assert.equal({}.polluted, undefined);

  const cat = getTextCatalog({ texts: { 'ping.message': 'Custom ping' } });
  const pingEntry = cat.find((e) => e.key === 'ping.message');
  assert.ok(pingEntry && pingEntry.customized === true && pingEntry.value === 'Custom ping');
});

// ---------------- Branding ----------------

test('branding colors validate hex, normalize case, and merge overrides over defaults', () => {
  assert.equal(isValidHexColor('#aabbcc'), true);
  assert.equal(isValidHexColor('112233'), true);
  assert.equal(isValidHexColor('red'), false);
  assert.equal(normalizeHexColor('a1b2c3'), '#A1B2C3');
  const merged = getBrandingForConfig({ branding: { name: 'Guild Bot', footerText: '', colors: { primary: 'ff0000' } } });
  assert.equal(merged.name, 'Guild Bot');
  assert.equal(merged.footerText, '');
  assert.equal(merged.colors.primary, '#FF0000');
  assert.equal(merged.colors.success, DEFAULT_BRANDING.colors.success);
});

// ---------------- Command overrides & access ----------------

test('command name and protected command helpers', () => {
  assert.equal(isValidCommandName('my-cmd_1'), true);
  assert.equal(isValidCommandName('bad name'), false);
  assert.equal(isValidCommandName('a'.repeat(33)), false);
  assert.equal(PROTECTED_COMMANDS.has('cmds'), true);
  assert.equal(PROTECTED_COMMANDS.has('rc'), true);
  assert.equal(PROTECTED_COMMANDS.has('dashboard'), true);
  for (const p of ['cmds', 'rc', 'dashboard']) assert.equal(isProtectedCommandName(p), true);
  assert.equal(isProtectedCommandName('ping'), false);
});

test('resolveCanonicalCommand resolves custom name, canonical, custom alias, descriptor alias, and static alias', () => {
  assert.equal(resolveCanonicalCommand('rc', TELEGRAM_COMMANDS, {}), 'dashboard');
  assert.equal(resolveCanonicalCommand('cmds', TELEGRAM_COMMANDS, {}), 'help');
  assert.equal(resolveCanonicalCommand('xp', TELEGRAM_COMMANDS, {}), 'rank');
  assert.equal(resolveCanonicalCommand('/commands', TELEGRAM_COMMANDS, {}), 'help');

  const cfg = {
    commandOverrides: {
      ping: { name: 'pong', aliases: ['lat', 'latency2'] },
      help: { name: 'assistance', aliases: ['ping'] }, // alias 'ping' must NOT steal canonical name of ping unless released
    },
  };
  assert.equal(resolveCanonicalCommand('pong', TELEGRAM_COMMANDS, cfg), 'ping');
  assert.equal(resolveCanonicalCommand('ping', TELEGRAM_COMMANDS, cfg), 'ping'); // canonical still reserved
  assert.equal(resolveCanonicalCommand('lat', TELEGRAM_COMMANDS, cfg), 'ping');
  assert.equal(resolveCanonicalCommand('assistance', TELEGRAM_COMMANDS, cfg), 'help');

  // disableOriginalName releases canonical name
  const hidden = { commandOverrides: { ping: { name: 'pong', disableOriginalName: true } } };
  assert.equal(resolveCanonicalCommand('ping', TELEGRAM_COMMANDS, hidden), null);
  assert.equal(resolveCanonicalCommand('pong', TELEGRAM_COMMANDS, hidden), 'ping');
});

test('validateCommandOverridePatch enforces validation rules and protected commands', () => {
  const run = (cmd, patch) => validateCommandOverridePatch(cmd, patch, TELEGRAM_COMMANDS, {});

  assert.equal(run('ping', { name: 'Not Valid!' }).valid, false);
  assert.equal(run('ping', { name: 'ban' }).valid, false); // collides with another command's canonical name
  assert.equal(run('ping', { name: 'dashboard' }).valid, false); // protected canonical
  assert.equal(run('ping', { name: 'help' }).valid, false); // custom name collision
  assert.equal(run('ping', { aliases: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'] }).valid, false);
  assert.equal(run('ping', { aliases: ['ban'] }).valid, false); // alias collides with canonical
  assert.equal(run('ping', { cooldown: 3601 }).valid, false);
  assert.equal(run('ping', { cooldown: -1 }).valid, false);
  assert.equal(run('ping', { cooldown: 0 }).valid, true);
  assert.equal(run('ping', { permissionLevel: 'superuser' }).valid, false);
  assert.equal(run('ping', { description: 'x'.repeat(101) }).valid, false);
  assert.equal(run('unknowncmd', { name: 'abc' }).valid, false);

  const refs = run('ping', { allowedUsers: ['<@123456789>', '@Alice', 'bob_1'] });
  assert.equal(refs.valid, true);
  assert.deepEqual(refs.value.allowedUsers, ['123456789', 'alice', 'bob_1']);

  // Protected canonical commands reject disable attempts with a clear error
  const protDisable = run('dashboard', { enabled: false });
  assert.equal(protDisable.valid, false);
  assert.match(protDisable.errors.join(' '), /protected/i);
  // Other commands cannot claim 'rc' or 'cmds' as custom aliases on Telegram
  assert.equal(run('ping', { aliases: ['rc'] }).valid, false);
  assert.equal(run('ping', { aliases: ['cmds'] }).valid, false);
});

test('getEffectiveCommandMeta and isCommandEnabledForConfig reflect overrides, protected commands, and legacy disabledCommands', () => {
  const cfg = {
    commandOverrides: {
      ping: { name: 'pong', aliases: ['p'], cooldown: 12, permissionLevel: 'moderator', description: 'Custom pong' },
      cmds: { enabled: false },
    },
    disabledCommands: { uptime: true },
    disabledCategories: { moderation: true },
  };
  const m = getEffectiveCommandMeta('ping', TELEGRAM_COMMANDS, cfg);
  assert.equal(m.primaryName, 'pong');
  assert.equal(m.cooldown, 12);
  assert.equal(m.permissionLevel, 'moderator');
  assert.equal(m.description, 'Custom pong');
  assert.ok(m.invocableNames.includes('pong') && m.invocableNames.includes('p') && m.invocableNames.includes('ping'));

  assert.equal(isCommandEnabledForConfig(cfg, 'uptime', 'Core'), false);
  assert.equal(isCommandEnabledForConfig(cfg, 'ban', 'Moderation'), false);
  assert.equal(isCommandEnabledForConfig(cfg, 'dashboard', 'Core'), true);
});

test('evaluateCommandAccess handles bot owner, block/allow lists, admin bypass, and explicit levels', () => {
  const cfg = {
    commandOverrides: {
      ping: { permissionLevel: 'admin', allowedUsers: ['100'], blockedUsers: ['666'] },
      kick: { permissionLevel: 'moderator' },
    },
  };
  // Bot owner bypasses
  assert.equal(evaluateCommandAccess({ config: cfg, canonicalName: 'ping', userId: '999', isBotOwner: true }).allowed, true);
  // Blocked user cannot use even if in allowlist
  const cfgBlocked = { commandOverrides: { ping: { allowedUsers: ['666'], blockedUsers: ['666'] } } };
  assert.equal(evaluateCommandAccess({ config: cfgBlocked, canonicalName: 'ping', userId: '666' }).allowed, false);

  // allowedUsers restricts non-admins; admins bypass allowlist; explicit level still applies
  assert.equal(evaluateCommandAccess({ config: cfg, canonicalName: 'ping', userId: '101', isAdmin: true }).allowed, true);
  assert.equal(evaluateCommandAccess({ config: cfg, canonicalName: 'ping', userId: '100', isAdmin: false }).allowed, false);
  assert.equal(evaluateCommandAccess({ config: cfg, canonicalName: 'ping', userId: '100', isAdmin: true }).allowed, true);
  const onlyAllow = { commandOverrides: { ping: { allowedUsers: ['100'] } } };
  assert.equal(evaluateCommandAccess({ config: onlyAllow, canonicalName: 'ping', userId: '100' }).allowed, true);
  assert.equal(evaluateCommandAccess({ config: onlyAllow, canonicalName: 'ping', userId: '101' }).allowed, false);
  assert.equal(evaluateCommandAccess({ config: onlyAllow, canonicalName: 'ping', userId: '101', isAdmin: true }).allowed, true);

  assert.equal(evaluateCommandAccess({ config: cfg, canonicalName: 'kick', userId: '1', isModerator: true }).allowed, true);
  assert.equal(evaluateCommandAccess({ config: cfg, canonicalName: 'kick', userId: '1', isModerator: false, isAdmin: false }).allowed, false);

  const ownerCfg = { commandOverrides: { sinfo: { permissionLevel: 'owner' } } };
  assert.equal(evaluateCommandAccess({ config: ownerCfg, canonicalName: 'sinfo', userId: '1', isServerOwner: false, isAdmin: true }).allowed, false);
  assert.equal(evaluateCommandAccess({ config: ownerCfg, canonicalName: 'sinfo', userId: '1', isServerOwner: true }).allowed, true);
});

test('normalizeCommandOverride returns safe defaults for malformed input', () => {
  const n = normalizeCommandOverride(null);
  assert.equal(n.enabled, true);
  assert.deepEqual(n.aliases, []);
  assert.equal(n.permissionLevel, 'default');
});

// ---------------- Schema validation ----------------

test('GuildConfigSchema / validateGuildConfigOrThrow validates new configuration sections', () => {
  const valid = validateGuildConfigOrThrow({
    prefix: '?',
    prefixes: ['?', '!'],
    texts: { 'ping.message': 'Pong {ping}' },
    branding: { name: 'Custom', colors: { primary: '#123456' } },
    commandOverrides: {
      ping: { name: 'pong', aliases: ['p'], cooldown: 5, permissionLevel: 'everyone', allowedUsers: ['123'], enabled: true, disableOriginalName: false, description: 'hi' },
    },
    welcomeChannel: null,
    modRole: null,
  });
  assert.equal(valid.prefix, '?');
  assert.equal(valid.commandOverrides.ping.name, 'pong');

  assert.equal(GuildConfigSchema.safeParse({ prefix: 'x'.repeat(11) }).success, false);
  assert.equal(GuildConfigSchema.safeParse({ commandOverrides: { ping: { name: 'bad name!' } } }).success, false);
  assert.equal(GuildConfigSchema.safeParse({ commandOverrides: { ping: { cooldown: 99999 } } }).success, false);
  assert.throws(() => validateGuildConfigOrThrow({ prefix: '' }));
  // Unknown future keys pass through safely (passthrough)
  assert.equal(validateGuildConfigOrThrow({ leveling: { enabled: true, xpMin: 20 } }).leveling.xpMin, 20);
});
