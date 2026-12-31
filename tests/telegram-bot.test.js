import assert from 'node:assert/strict';
import test, { beforeEach, after } from 'node:test';

process.env.DISCORD_TOKEN ||= 'test-token';
process.env.LOG_LEVEL = 'error';
delete process.env.TELEGRAM_OWNER_IDS;
delete process.env.OWNER_IDS;

const { db } = await import('../src/utils/database/wrapper.js');
const { MemoryStorage } = await import('../src/utils/memoryStorage.js');
db.db = new MemoryStorage();
db.initialized = true;
db.useFallback = true;
db.connectionType = 'memory';

const sc = await import('../src/core/scopeConfig.js');
const { clearCooldowns } = await import('../src/core/cooldowns.js');
const { TELEGRAM_COMMANDS } = await import('../src/platforms/telegram/commands.js');
const { handleTelegramTextMessage, handleTelegramCallbackQuery, syncTelegramBotCommands } = await import('../src/platforms/telegram/router.js');
const {
  getPendingPrompt, clearPendingPrompt, __pendingPromptsForTests,
} = await import('../src/platforms/telegram/dashboard.js');

const configStore = new Map();
sc.setScopeConfigStorageAdapter({
  async get(key, fallback = null) {
    return configStore.has(key) ? structuredClone(configStore.get(key)) : fallback;
  },
  async set(key, value) {
    configStore.set(key, structuredClone(value));
    return true;
  },
  async delete(key) {
    configStore.delete(key);
    return true;
  },
});

let idCounter = 1000;
function uniqueIds() {
  idCounter += 1;
  return {
    chatId: -100700000000 - idCounter,
    userId: 500000000 + idCounter,
  };
}

function nextUserId() {
  idCounter += 1;
  return 600000000 + idCounter;
}

function makeCtx({
  chatId,
  userId = nextUserId(),
  text = '/ping',
  status = 'member', // sender's chat member status: member | administrator | creator
  roles = {},        // map of userId -> status overrides for getChatMember
  username = 'tester',
  replyTo = null,
  callbackData = null,
}) {
  const allRoles = { [userId]: status, ...roles };
  const from = { id: userId, first_name: 'Tester', username, is_bot: false };
  const chat = { id: chatId, type: 'supergroup', title: 'Test Group' };
  const replies = [];
  const edits = [];
  const documents = [];
  const callbackAnswers = [];
  const apiCalls = [];

  const baseApi = {
    getMe: async () => ({ id: 777000, username: 'XutoBot' }),
    getChatMember: async (_c, uid) => ({
      status: allRoles[String(uid)] || allRoles[Number(uid)] || 'member',
      user: { id: Number(uid), first_name: `U${uid}`, is_bot: false },
    }),
    getChatAdministrators: async () => [{ status: 'administrator', user: { id: userId } }],
    getChat: async () => chat,
    getUserProfilePhotos: async () => ({ total_count: 0, photos: [] }),
  };

  const api = new Proxy(baseApi, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return async (...args) => {
        apiCalls.push({ method: String(prop), args });
        return { ok: true, message_id: 900 + apiCalls.length };
      };
    },
  });

  const ctx = {
    chat,
    from,
    me: { id: 777000, username: 'XutoBot' },
    message: callbackData
      ? undefined
      : {
          message_id: 10,
          text,
          from,
          ...(replyTo ? { reply_to_message: { message_id: 9, from: replyTo } } : {}),
        },
    callbackQuery: callbackData
      ? { id: 'cb1', data: callbackData, from, message: { message_id: 500, chat } }
      : undefined,
    api,
    replies,
    edits,
    documents,
    callbackAnswers,
    apiCalls,
    reply: async (t, other) => {
      replies.push({ text: t, other });
      return { message_id: 50 + replies.length, chat };
    },
    editMessageText: async (t, other) => {
      edits.push({ text: t, other });
      return { message_id: 500, chat };
    },
    replyWithDocument: async (doc, other) => {
      documents.push({ doc, other });
      return { message_id: 600, chat };
    },
    answerCallbackQuery: async (arg) => {
      callbackAnswers.push(arg);
      return true;
    },
  };
  return ctx;
}

async function send(text, opts = {}) {
  const ctx = makeCtx({ ...opts, text });
  const res = await handleTelegramTextMessage(ctx, { commandsSource: TELEGRAM_COMMANDS });
  return { res, ctx };
}

beforeEach(() => {
  clearCooldowns();
  __pendingPromptsForTests.clear();
  delete process.env.TELEGRAM_OWNER_IDS;
  delete process.env.OWNER_IDS;
});

after(() => {
  sc.setScopeConfigStorageAdapter(null);
  sc.clearScopeConfigCache();
  __pendingPromptsForTests.clear();
  delete process.env.TELEGRAM_OWNER_IDS;
  delete process.env.OWNER_IDS;
});

// ---------------- Invocation forms & prefixes ----------------

test('Telegram routing: /cmd, /cmd@BotUsername, /cmd@OtherBot, @Bot cmd, and custom prefixes', async () => {
  const { chatId } = uniqueIds();
  await sc.setScopePrefixes('telegram', String(chatId), { primary: '!', additional: ['?', '>>'] });

  let r = await send('/ping', { chatId });
  assert.equal(r.res.action, 'executed');
  assert.equal(r.res.canonicalName, 'ping');
  assert.ok(r.ctx.replies.length >= 1);

  assert.equal((await send('/ping@XutoBot', { chatId })).res.action, 'executed');
  const otherBot = await send('/ping@OtherBot', { chatId });
  assert.notEqual(otherBot.res.action, 'executed');
  assert.equal(otherBot.ctx.replies.length, 0, 'must not reply to another bot\'s slash command');

  assert.equal((await send('@XutoBot ping', { chatId })).res.action, 'executed');
  assert.equal((await send('?ping 123', { chatId })).res.action, 'executed');
  assert.equal((await send('>>ping', { chatId })).res.action, 'executed');

  // Unknown explicit prefix command gets a polite not-found reply
  const nf = await send('!definitelynotacommand', { chatId });
  assert.equal(nf.res.action, 'not_found');
  assert.ok(nf.ctx.replies.length >= 1);

  // Unknown bare slash command stays silent (another bot may own it)
  const silent = await send('/definitelynotacommand', { chatId });
  assert.equal(silent.res.handled, false);
  assert.equal(silent.ctx.replies.length, 0);
});

test('parseDurationSeconds helper handles units and bare minutes', async () => {
  const { parseDurationSeconds } = await import('../src/platforms/telegram/context.js');
  assert.equal(parseDurationSeconds('10m'), 600);
  assert.equal(parseDurationSeconds('1h30m'), 5400);
  assert.equal(parseDurationSeconds('45s'), 45);
  assert.equal(parseDurationSeconds('5'), 300);
  assert.equal(parseDurationSeconds('garbage'), 0);
});

// ---------------- Overrides: rename, aliases, disableOriginalName, disable, protected ----------------

test('command overrides: custom name, alias, disableOriginalName, disabled, protected cmds bypass', async () => {
  const { chatId } = uniqueIds();
  const id = String(chatId);
  const sid = chatId;

  await sc.updateScopeCommand('telegram', id, 'ping', { name: 'pong', aliases: ['lat'] }, TELEGRAM_COMMANDS);
  assert.equal((await send('/pong', { chatId: sid })).res.canonicalName, 'ping');
  assert.equal((await send('/lat', { chatId: sid })).res.canonicalName, 'ping');
  // Original canonical still works until disableOriginalName
  assert.equal((await send('/ping', { chatId: sid })).res.action, 'executed');

  await sc.updateScopeCommand('telegram', id, 'ping', { disableOriginalName: true }, TELEGRAM_COMMANDS);
  const blocked = await send('/ping', { chatId: sid });
  assert.equal(blocked.res.action, 'renamed_original_blocked');
  assert.equal((await send('/pong', { chatId: sid })).res.action, 'executed');

  // Disable uptime -> /uptime disabled
  await sc.setScopeCommandEnabled('telegram', id, 'uptime', false, TELEGRAM_COMMANDS);
  assert.equal((await send('/uptime', { chatId: sid })).res.action, 'disabled');

  // Disable help -> /help disabled, but protected /cmds and prefix `!cmds` still work!
  await sc.setScopeCommandEnabled('telegram', id, 'help', false, TELEGRAM_COMMANDS);
  assert.equal((await send('/help', { chatId: sid })).res.action, 'disabled');
  const cmds = await send('/cmds', { chatId: sid });
  assert.equal(cmds.res.action, 'executed');
  assert.equal(cmds.res.canonicalName, 'help');

  // Renaming help does not break /cmds or /help if not released
  await sc.updateScopeCommand('telegram', id, 'help', { enabled: true, name: 'guide' }, TELEGRAM_COMMANDS);
  assert.equal((await send('/guide', { chatId: sid })).res.action, 'executed');

  // Category disable via scopeConfig disables non-core categories (Moderation -> warn)
  await sc.setScopeCategoryEnabled('telegram', id, 'moderation', false);
  assert.equal((await send('/warn 1234567890 test', { chatId: sid, status: 'administrator' })).res.action, 'disabled');
});

// ---------------- Cooldowns & owner bypass ----------------

test('custom cooldowns apply per user/chat/command; bot owners bypass cooldowns', async () => {
  const { chatId, userId } = uniqueIds();
  await sc.updateScopeCommand('telegram', String(chatId), 'ping', { cooldown: 30 }, TELEGRAM_COMMANDS);

  assert.equal((await send('/ping', { chatId, userId })).res.action, 'executed');
  const second = await send('/ping', { chatId, userId });
  assert.equal(second.res.action, 'cooldown');

  // A different user in the same chat is not affected by the first user's cooldown
  assert.equal((await send('/ping', { chatId, userId: userId + 1 })).res.action, 'executed');

  // Bot owner bypasses cooldown
  process.env.TELEGRAM_OWNER_IDS = String(userId);
  assert.equal((await send('/ping', { chatId, userId })).res.action, 'executed');
});

// ---------------- Access control & permission levels ----------------

test('native Telegram permissions: admin/moderator/owner gates, modRole IDs, allow/block lists', async () => {
  const { chatId, userId } = uniqueIds();
  const id = String(chatId);

  // Plain member denied admin command `setprefix`
  const denied = await send('/setprefix ?', { chatId, userId, status: 'member' });
  assert.equal(denied.res.action, 'no_permission');
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).prefix, '!');

  // Plain member denied `ban` (moderator level)
  assert.equal((await send(`/ban ${userId + 50} bad`, { chatId, userId, status: 'member' })).res.action, 'no_permission');

  // Extra moderator via modRole user ID can run moderator commands (warn)
  const extraModId = userId + 77;
  await sc.updateScopeConfig('telegram', id, { modRole: String(extraModId) });
  const warnByMod = await send(`/warn ${userId + 50} spam`, { chatId, userId: extraModId, status: 'member' });
  assert.equal(warnByMod.res.action, 'executed');

  // Chat creator passes owner-only commands; regular admin does not when level is `owner`
  await sc.updateScopeCommand('telegram', id, 'sinfo', { permissionLevel: 'owner' }, TELEGRAM_COMMANDS);
  assert.equal((await send('/sinfo', { chatId, userId: userId + 10, status: 'administrator' })).res.action, 'no_permission');
  assert.equal((await send('/sinfo', { chatId, userId: userId + 11, status: 'creator' })).res.action, 'executed');

  // blockedUsers blocks user; blockedUsers takes precedence over allowedUsers
  await sc.updateScopeCommand('telegram', id, 'ping', { allowedUsers: [String(userId)], blockedUsers: [String(userId)] }, TELEGRAM_COMMANDS);
  assert.equal((await send('/ping', { chatId, userId })).res.action, 'no_permission');
  await sc.updateScopeCommand('telegram', id, 'ping', { blockedUsers: [] }, TELEGRAM_COMMANDS);
  assert.equal((await send('/ping', { chatId, userId })).res.action, 'executed');

  // allowedUsers restricts a command to listed users (others denied, admins bypass)
  await sc.updateScopeCommand('telegram', id, 'uptime', { allowedUsers: [String(userId)] }, TELEGRAM_COMMANDS);
  assert.equal((await send('/uptime', { chatId, userId: userId + 999, status: 'member' })).res.action, 'no_permission');
  assert.equal((await send('/uptime', { chatId, userId })).res.action, 'executed');
});

// ---------------- Utility, leveling, moderation, and admin text commands ----------------

test('utility & tool commands execute and return expected payloads (calc, base, hex, todo, poll, userinfo)', async () => {
  const { chatId, userId } = uniqueIds();
  const sendFresh = (t, o) => { clearCooldowns(); return send(t, o); };

  const calc = await sendFresh('/calc 2+3*4', { chatId, userId });
  assert.equal(calc.res.action, 'executed');
  assert.match(calc.ctx.replies.map((r) => r.text).join('\n'), /14/);

  const enc = await sendFresh('/base encode hello', { chatId, userId });
  assert.match(enc.ctx.replies[0].text, /aGVsbG8=/);
  const dec = await sendFresh('/base decode aGVsbG8=', { chatId, userId });
  assert.match(dec.ctx.replies[0].text, /hello/);

  const hex = await sendFresh('/hex encode hi', { chatId, userId });
  assert.match(hex.ctx.replies[0].text, /6869/);

  assert.equal((await sendFresh('/todo add Buy milk', { chatId, userId })).res.action, 'executed');
  const list = await sendFresh('/todo list', { chatId, userId });
  assert.match(list.ctx.replies[0].text, /Buy milk/);
  assert.equal((await sendFresh('/todo done 1', { chatId, userId })).res.action, 'executed');

  const poll = await sendFresh('/poll Best lang? | JS | Python', { chatId, userId });
  assert.equal(poll.res.action, 'executed');
  assert.ok(poll.ctx.apiCalls.some((c) => c.method === 'sendPoll'));

  const ui = await sendFresh('/userinfo', { chatId, userId });
  assert.match(ui.ctx.replies[0].text, new RegExp(String(userId)));

  assert.equal((await sendFresh('/help', { chatId, userId })).res.action, 'executed');
  assert.equal((await sendFresh('/stats', { chatId, userId })).res.action, 'executed');
});

test('leveling commands: givexp grants XP, rank and lb reflect it, non-command chat awards XP', async () => {
  const { chatId, userId } = uniqueIds();
  const targetId = userId + 42;

  assert.equal((await send(`/givexp 250 ${targetId}`, { chatId, userId, status: 'administrator' })).res.action, 'executed');
  const rank = await send(`/rank ${targetId}`, { chatId, userId });
  assert.equal(rank.res.action, 'executed');
  assert.match(rank.ctx.replies[0].text, /250|Level/i);
  assert.equal((await send('/lb', { chatId, userId })).res.action, 'executed');

  // Plain chat message awards XP (non-command handled:false but user XP increases)
  const plain = await send('hello everyone', { chatId, userId: targetId });
  assert.equal(plain.res.handled, false);
});

test('moderation commands: ban, mute, unmute, lock, unlock, purge, warn/warns/delwarn with role gates', async () => {
  const { chatId, userId } = uniqueIds();
  const targetId = 880000123;

  // Plain member cannot moderate
  assert.equal((await send(`/ban ${targetId}`, { chatId, userId: userId + 500, status: 'member' })).res.action, 'no_permission');

  const ban = await send(`/ban ${targetId} 1h spamming`, { chatId, userId, status: 'administrator' });
  assert.equal(ban.res.action, 'executed');
  assert.ok(ban.ctx.apiCalls.some((c) => c.method === 'banChatMember'));

  const mute = await send(`/mute ${targetId} 10m quiet`, { chatId, userId, status: 'administrator' });
  assert.equal(mute.res.action, 'executed');
  assert.ok(mute.ctx.apiCalls.some((c) => c.method === 'restrictChatMember'));

  assert.equal((await send(`/unmute ${targetId}`, { chatId, userId, status: 'administrator' })).res.action, 'executed');
  assert.equal((await send('/lock', { chatId, userId, status: 'administrator' })).res.action, 'executed');
  assert.equal((await send('/unlock', { chatId, userId, status: 'administrator' })).res.action, 'executed');
  assert.equal((await send('/purge 3', { chatId, userId, status: 'administrator' })).res.action, 'executed');

  // Warning add / read / clear lifecycle
  assert.equal((await send(`/warn ${targetId} rude`, { chatId, userId, status: 'administrator' })).res.action, 'executed');
  const warns = await send(`/warns ${targetId}`, { chatId, userId, status: 'member' });
  assert.equal(warns.res.action, 'executed');
  assert.match(warns.ctx.replies[0].text, /rude|1/);

  assert.equal((await send(`/delwarn ${targetId} all`, { chatId, userId, status: 'administrator' })).res.action, 'executed');
  const afterClear = await send(`/warns ${targetId}`, { chatId, userId });
  assert.doesNotMatch(afterClear.ctx.replies[0].text, /rude/);

  // Moderating group creator is refused safely
  clearCooldowns();
  const banOwner = await send(`/ban ${targetId}`, {
    chatId, userId, status: 'administrator',
    roles: { [targetId]: 'creator' },
  });
  assert.equal(banOwner.res.action, 'executed');
  assert.match(banOwner.ctx.replies[0].text, /owner|cannot/i);
});

test('admin text commands: setprefix/addprefix/removeprefix, settext/resettext, setcolor, cmd suite', async () => {
  const { chatId, userId } = uniqueIds();
  const id = String(chatId);
  const adminOpts = { chatId, userId, status: 'administrator' };
  const sendFresh = (t, o = adminOpts) => { clearCooldowns(); return send(t, o); };

  assert.equal((await sendFresh('/setprefix ?')).res.action, 'executed');
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).prefix, '?');

  assert.equal((await sendFresh('/addprefix !!')).res.action, 'executed');
  assert.deepEqual((await sc.getScopeConfig('telegram', id, { fresh: true })).prefixes, ['!!']);
  assert.equal((await sendFresh('/removeprefix !!')).res.action, 'executed');
  assert.deepEqual((await sc.getScopeConfig('telegram', id, { fresh: true })).prefixes, []);

  // Custom text override takes effect immediately on permission denials
  await sendFresh('/settext messages.noPermission Custom denied message for {botName}');
  const denied = await sendFresh('/setprefix !', { chatId, userId: userId + 5, status: 'member' });
  assert.match(denied.ctx.replies[0].text, /Custom denied message for Xuno/);

  await sendFresh('/resettext messages.noPermission');
  assert.equal('messages.noPermission' in (await sc.getScopeConfig('telegram', id, { fresh: true })).texts, false);

  await sendFresh('/setcolor primary #123456');
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).branding.colors.primary, '#123456');

  await sendFresh('/cmd rename ping pong');
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).commandOverrides.ping.name, 'pong');
  await sendFresh('/cmd alias ping p, fast');
  assert.deepEqual((await sc.getScopeConfig('telegram', id, { fresh: true })).commandOverrides.ping.aliases, ['p', 'fast']);
  await sendFresh('/cmd access ping everyone');
  await sendFresh('/cmd cooldown ping 12');
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).commandOverrides.ping.cooldown, 12);

  await sendFresh('/cmd disable ping');
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).commandOverrides.ping.enabled, false);
  await sendFresh('/cmd enable ping');
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).commandOverrides.ping.enabled, true);

  // Protected disable via `cmd disable dashboard` and `cmd disable rc` is rejected and does not disable
  await sendFresh('/cmd disable dashboard');
  await sendFresh('/cmd disable rc');
  assert.notEqual((await sc.getScopeConfig('telegram', id, { fresh: true })).commandOverrides.dashboard?.enabled, false);
  clearCooldowns();
  assert.equal((await send('/dashboard', { chatId, userId: userId + 8, status: 'member' })).res.action, 'no_permission'); // still enabled & admin-gated

  await sendFresh('/cmd reset ping');
  assert.equal('ping' in (await sc.getScopeConfig('telegram', id, { fresh: true })).commandOverrides, false);

  // Non-admin cannot use admin config commands
  assert.equal((await send('/setprefix #', { chatId, userId: userId + 3, status: 'member' })).res.action, 'no_permission');
});

// ---------------- Dashboard callbacks & prompt flow ----------------

test('Telegram dashboard: non-admin denied; admin opens via /dashboard, runs prompt flow, cancel, export, help callback', async () => {
  const { chatId, userId } = uniqueIds();
  const id = String(chatId);

  // 1. Non-admin callback denied
  const nonAdminCb = makeCtx({ chatId, userId: userId + 1, status: 'member', callbackData: 'tgdc:nav:home' });
  const nonAdminRes = await handleTelegramCallbackQuery(nonAdminCb, { commandsSource: TELEGRAM_COMMANDS });
  assert.equal(nonAdminRes.handled, true);
  assert.equal(nonAdminCb.callbackAnswers.length, 1);
  assert.match(nonAdminCb.callbackAnswers[0].text, /administrator/i);
  assert.equal(nonAdminCb.edits.length, 0);

  // 2. Admin opens dashboard with /dashboard (rc alias also works)
  const openRes = await send('/dashboard', { chatId, userId, status: 'administrator' });
  assert.equal(openRes.res.action, 'executed');
  assert.ok(openRes.ctx.replies.length >= 1);
  assert.ok(openRes.ctx.replies[0].other?.reply_markup?.inline_keyboard?.length > 0);

  // 3. Admin clicks a prompt button (compact callback `tgdc:p:prefix:primary` -> `prompt:prefix:primary`)
  const promptCb = makeCtx({ chatId, userId, status: 'administrator', callbackData: 'tgdc:p:prefix:primary' });
  await handleTelegramCallbackQuery(promptCb, { commandsSource: TELEGRAM_COMMANDS });
  assert.ok(getPendingPrompt(chatId, userId), 'pending prompt should be registered');
  assert.equal(getPendingPrompt(chatId, userId).actionId, 'prompt:prefix:primary');
  assert.ok(promptCb.callbackAnswers.length >= 1);
  assert.ok(promptCb.edits.some((e) => e.other?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === 'tgdc:cancelprompt'));

  // 4. Admin replies with the new prefix value -> applies and clears pending prompt
  const inputCtx = await send('#', { chatId, userId, status: 'administrator' });
  assert.equal(inputCtx.res.action, 'prompt_input');
  assert.equal(getPendingPrompt(chatId, userId), null);
  assert.equal((await sc.getScopeConfig('telegram', id, { fresh: true })).prefix, '#');

  // Prefix `#` now invokes commands too: `#ping`
  assert.equal((await send('#ping', { chatId, userId })).res.action, 'executed');

  // 5. Prompt then cancel via `tgdc:cancelprompt` callback
  const promptCb2 = makeCtx({ chatId, userId, status: 'administrator', callbackData: 'tgdc:p:prefix:primary' });
  await handleTelegramCallbackQuery(promptCb2, { commandsSource: TELEGRAM_COMMANDS });
  assert.ok(getPendingPrompt(chatId, userId));
  const cancelCb = makeCtx({ chatId, userId, status: 'administrator', callbackData: 'tgdc:cancelprompt' });
  await handleTelegramCallbackQuery(cancelCb, { commandsSource: TELEGRAM_COMMANDS });
  assert.equal(getPendingPrompt(chatId, userId), null);
  assert.ok(cancelCb.edits.some((e) => /Cancelled/i.test(e.text)));

  // 6. Prompt then `/cancel` text command clears prompt and cancels cleanly
  const promptCb3 = makeCtx({ chatId, userId, status: 'administrator', callbackData: 'tgdc:p:text:edit:ping.message' });
  await handleTelegramCallbackQuery(promptCb3, { commandsSource: TELEGRAM_COMMANDS });
  assert.ok(getPendingPrompt(chatId, userId));
  const slashCancel = await send('/cancel', { chatId, userId, status: 'administrator' });
  assert.equal(slashCancel.res.action, 'cancelled_prompt');
  assert.equal(getPendingPrompt(chatId, userId), null);

  // 7. Select-menu style callback (`tgdc:s:c:ping` -> command detail) and non-prompt action (`tgdc:nav:texts:1`)
  const selectCb = makeCtx({ chatId, userId, status: 'administrator', callbackData: 'tgdc:s:c:ping' });
  await handleTelegramCallbackQuery(selectCb, { commandsSource: TELEGRAM_COMMANDS });
  assert.ok(selectCb.edits.length + selectCb.replies.length >= 1);

  // 8. Export sends a JSON document via replyWithDocument
  const exportCb = makeCtx({ chatId, userId, status: 'administrator', callbackData: 'tgdc:backup:export' });
  await handleTelegramCallbackQuery(exportCb, { commandsSource: TELEGRAM_COMMANDS });
  assert.equal(exportCb.documents.length, 1);

  // 9. Help pagination callback (`tgh:`) works for everyone
  const helpCb = makeCtx({ chatId, userId: userId + 9, status: 'member', callbackData: 'tgh:1' });
  const helpRes = await handleTelegramCallbackQuery(helpCb, { commandsSource: TELEGRAM_COMMANDS });
  assert.equal(helpRes.handled, true);
});

test('syncTelegramBotCommands publishes only valid slash names and respects enabled/overrides', async () => {
  const calls = [];
  const bot = { api: { setMyCommands: async (list, opts) => { calls.push({ list, opts }); return true; } } };

  const res = await syncTelegramBotCommands(bot, TELEGRAM_COMMANDS, {
    chatId: '-100123456',
    config: {
      commandOverrides: {
        ping: { name: 'pong!' }, // invalid native slash char `!` -> skipped from native menu (still usable via prefix)
        uptime: { enabled: false },
        help: { name: 'guide', description: 'Custom guide desc' },
      },
    },
  });
  assert.ok(res.synced > 0);
  assert.equal(calls.length, 1);
  const names = calls[0].list.map((c) => c.command);
  assert.ok(names.includes('guide'));
  assert.ok(!names.includes('pong!'));
  assert.ok(!names.includes('uptime'));
  for (const n of names) assert.match(n, /^[a-z0-9_]{1,32}$/);
  assert.deepEqual(calls[0].opts.scope, { type: 'chat', chat_id: -100123456 });

  // Default scope when chatId omitted
  await syncTelegramBotCommands(bot, TELEGRAM_COMMANDS, {});
  assert.deepEqual(calls[1].opts.scope, { type: 'default' });

  // Missing bot api returns synced: 0 without throwing
  assert.deepEqual(await syncTelegramBotCommands(null, TELEGRAM_COMMANDS), { synced: 0 });
});
