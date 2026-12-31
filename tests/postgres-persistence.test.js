import assert from 'node:assert/strict';
import test, { before, after } from 'node:test';
import pg from 'pg';

process.env.DISCORD_TOKEN ||= 'test-token';
process.env.CLIENT_ID ||= '123456789012345678';
process.env.LOG_LEVEL = 'error';
process.env.POSTGRES_URL ||= 'postgresql://postgres:password@127.0.0.1:5432/xuto';
process.env.POSTGRES_SSL = 'false';

const { pgDb } = await import('../src/utils/postgresDatabase.js');
const { db } = await import('../src/utils/database/wrapper.js');
const sc = await import('../src/core/scopeConfig.js');
const { TELEGRAM_COMMANDS } = await import('../src/platforms/telegram/commands.js');

let postgresReady = false;
let WarningService;
let leveling;
let getUserLevelKey;
let getWarningsKey;

const suffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
const randDigits = String(Math.floor(100000000 + Math.random() * 899999999));
const tgScopeId = `-100${randDigits}`;
const guildStorageKey = `guild:tg_${tgScopeId}:config`;
const guildRowId = `tg_${tgScopeId}`;
// Structured Postgres tables (warnings/user_levels) key rows by numeric guild/user IDs parsed from storage keys
const warnGuildId = tgScopeId;
const warnUserId = `88${randDigits}`;
const modUserId = `99${randDigits}`;
const levelGuildId = tgScopeId;
const levelUserId = `77${randDigits}`;

before(async () => {
  // Fast reachability probe so environments without local Postgres skip quickly.
  const probe = new pg.Pool({ connectionString: process.env.POSTGRES_URL, ssl: false, connectionTimeoutMillis: 2500, max: 1 });
  try {
    await probe.query('SELECT 1');
    await probe.end();
  } catch {
    await probe.end().catch(() => {});
    return;
  }

  const connected = await pgDb.connect();
  if (!connected || !pgDb.pool) return;

  db.db = pgDb;
  db.initialized = true;
  db.useFallback = false;
  db.connectionType = 'postgresql';
  db.degradedReason = null;
  sc.setScopeConfigStorageAdapter(null);
  sc.clearScopeConfigCache();

  WarningService = (await import('../src/services/moderation/warningService.js')).WarningService;
  leveling = await import('../src/services/leveling/leveling.js');
  ({ getUserLevelKey, getWarningsKey } = await import('../src/utils/database/keys.js'));
  postgresReady = true;
});

after(async () => {
  if (postgresReady) {
    await db.delete(guildStorageKey).catch(() => {});
    await pgDb.pool.query('DELETE FROM guilds WHERE id = $1', [guildRowId]).catch(() => {});
    await db.delete(getWarningsKey(warnGuildId, warnUserId)).catch(() => {});
    await db.delete(getUserLevelKey(levelGuildId, levelUserId)).catch(() => {});
    await pgDb.pool.query('DELETE FROM user_levels WHERE guild_id = $1 AND user_id = $2', [levelGuildId, levelUserId]).catch(() => {});
  }
  sc.setScopeConfigStorageAdapter(null);
  sc.clearScopeConfigCache();
  if (pgDb.pool) await pgDb.disconnect().catch(() => {});
});

test('PostgreSQL persistence: scope config survives cache clear and reads directly from Postgres', async (t) => {
  if (!postgresReady) return t.skip('PostgreSQL not reachable at POSTGRES_URL');

  await sc.setScopePrefixes('telegram', tgScopeId, { primary: '%%', additional: ['@@'] });
  await sc.updateScopeCommand('telegram', tgScopeId, 'ping', {
    name: 'pgpong',
    aliases: ['pglat'],
    cooldown: 11,
    permissionLevel: 'moderator',
  }, TELEGRAM_COMMANDS);
  await sc.updateScopeConfig('telegram', tgScopeId, {
    texts: { 'messages.noPermission': 'PG custom deny for {botName}' },
    branding: { name: 'PG Bot', colors: { primary: '#102030' } },
  });

  // Clear in-memory cache and read fresh -> must come from PostgreSQL
  sc.clearScopeConfigCache();
  const fresh = await sc.getScopeConfig('telegram', tgScopeId, { fresh: true });
  assert.equal(fresh.prefix, '%%');
  assert.deepEqual(fresh.prefixes, ['@@']);
  assert.equal(fresh.commandOverrides.ping.name, 'pgpong');
  assert.deepEqual(fresh.commandOverrides.ping.aliases, ['pglat']);
  assert.equal(fresh.commandOverrides.ping.cooldown, 11);
  assert.equal(fresh.texts['messages.noPermission'], 'PG custom deny for {botName}');
  assert.equal(fresh.branding.colors.primary, '#102030');

  // Direct pgDb SQL-backed read (bypassing wrapper and scope cache) also returns persisted data
  const direct = await pgDb.get(guildStorageKey, null);
  assert.ok(direct, 'row readable directly from PostgreSQL via pgDb');
  assert.equal(direct.prefix, '%%');
  assert.equal(direct.commandOverrides.ping.name, 'pgpong');

  // Confirm the physical PostgreSQL row in `guilds` holds the persisted JSONB config
  const sqlRow = await pgDb.pool.query('SELECT config FROM guilds WHERE id = $1', [guildRowId]);
  assert.equal(sqlRow.rowCount, 1, 'exactly one guilds row for this Telegram scope');
  assert.equal(sqlRow.rows[0].config.prefix, '%%');
  assert.equal(sqlRow.rows[0].config.commandOverrides.ping.name, 'pgpong');
});

test('PostgreSQL persistence: warnings and leveling XP/levels survive re-reads from database', async (t) => {
  if (!postgresReady) return t.skip('PostgreSQL not reachable at POSTGRES_URL');

  // Warnings (uses getFromDb/setInDb -> db wrapper -> pgDb)
  const w1 = await WarningService.addWarning({
    guildId: warnGuildId,
    userId: warnUserId,
    moderatorId: modUserId,
    reason: 'pg persistence check',
  });
  assert.equal(w1.totalCount, 1);

  const warnings = await WarningService.getWarnings(warnGuildId, warnUserId);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].reason, 'pg persistence check');

  await WarningService.removeWarning(warnGuildId, warnUserId, warnings[0].id);
  assert.equal(await WarningService.getWarningCount(warnGuildId, warnUserId), 0);

  // Leveling (uses client.db -> pgDb -> user_levels table)
  const fakeClient = { db };
  await leveling.saveUserLevelData(fakeClient, levelGuildId, levelUserId, { xp: 250, level: 2, totalXp: 1250, lastMessage: 1700000000000 });
  const lvl = await leveling.getUserLevelData(fakeClient, levelGuildId, levelUserId);
  assert.equal(lvl.xp, 250);
  assert.equal(lvl.level, 2);
  assert.equal(lvl.totalXp, 1250);

  const lvlRow = await pgDb.pool.query('SELECT xp, level FROM user_levels WHERE guild_id = $1 AND user_id = $2', [levelGuildId, levelUserId]);
  assert.equal(lvlRow.rowCount, 1);

  await db.delete(getUserLevelKey(levelGuildId, levelUserId));
  assert.equal(await db.get(getUserLevelKey(levelGuildId, levelUserId), null), null);
});
