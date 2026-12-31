import assert from 'node:assert/strict';
import test, { beforeEach, after } from 'node:test';
import { PermissionFlagsBits } from 'discord.js';

process.env.DISCORD_TOKEN ||= 'test-token';
process.env.CLIENT_ID ||= '123456789012345678';
process.env.LOG_LEVEL = 'error';

const { db } = await import('../src/utils/database/wrapper.js');
const { MemoryStorage } = await import('../src/utils/memoryStorage.js');
db.db = new MemoryStorage();
db.initialized = true;
db.useFallback = true;
db.connectionType = 'memory';

const sc = await import('../src/core/scopeConfig.js');
// Share the same `db` wrapper storage with scopeConfig, matching production.
sc.setScopeConfigStorageAdapter({
  async get(key, fallback = null) {
    const val = await db.get(key, fallback);
    return val === undefined || val === null ? fallback : structuredClone(val);
  },
  async set(key, value) { return db.set(key, structuredClone(value)); },
  async delete(key) { return db.delete(key); },
});

const { clearCooldowns } = await import('../src/core/cooldowns.js');
const messageCreate = (await import('../src/events/messageCreate.js')).default;
const interactionCreate = (await import('../src/events/interactionCreate.js')).default;

let idCounter = 100;
function nextGuildId() {
  idCounter += 1;
  return `777000${String(idCounter).padStart(8, '0')}`;
}
function nextUserId() {
  idCounter += 1;
  return `555000${String(idCounter).padStart(8, '0')}`;
}

function makeCommand(name, { description = `${name} desc`, category = 'Utility', cooldown = 0, defaultPerms = null, aliases = [] } = {}) {
  const calls = [];
  const json = () => ({
    name,
    description,
    options: [],
    ...(defaultPerms !== null ? { default_member_permissions: String(defaultPerms) } : {}),
  });
  return {
    category,
    cooldown,
    aliases,
    calls,
    data: { name, description, options: [], toJSON: json },
    execute: async (interaction, guildConfig, client) => {
      calls.push({ interaction, guildConfig, client });
      if (typeof interaction.reply === 'function') {
        await interaction.reply({ content: `${name} executed` });
      }
    },
  };
}

function buildClient() {
  return {
    user: { id: '123456789012345678' },
    commands: new Map(),
    db,
  };
}

function permsObj(allowedFlags = []) {
  const set = new Set(allowedFlags.map((f) => String(f)));
  return {
    has: (flags) => {
      if (Array.isArray(flags)) return flags.some((f) => set.has(String(f)));
      return set.has(String(flags));
    },
  };
}

function makeMessage({ guildId, content, userId = nextUserId(), isAdmin = false, memberRoleIds = [] }) {
  const channelSent = [];
  const author = { id: userId, bot: false, tag: `user${userId}` };
  const member = {
    id: userId,
    user: author,
    permissions: permsObj(isAdmin ? [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild] : []),
    roles: { cache: new Map(memberRoleIds.map((r) => [r, { id: r }])) },
  };
  const message = {
    id: `msg${Math.random().toString(36).slice(2, 10)}`,
    content,
    author,
    member,
    guild: {
      id: guildId,
      name: `Guild ${guildId}`,
      ownerId: userId === '999999' ? userId : '888888888888888888',
      members: { cache: new Map(), fetch: async () => null },
      channels: { fetch: async () => null, cache: new Map() },
      roles: { fetch: async () => null, cache: new Map() },
    },
    channel: {
      id: `chan${guildId}`,
      send: async (payload) => {
        channelSent.push(payload);
        return { id: `sent${channelSent.length}`, content: payload?.content || '', deletable: false };
      },
    },
    createdTimestamp: Date.now(),
    createdAt: new Date(),
    deletable: false,
    delete: async () => {},
    channelSent,
  };
  message.client = message;
  return message;
}

function makeInteraction({ guildId, commandName, userId = nextUserId(), isAdmin = false, isOwner = false, autocomplete = false, defaultPerms = null }) {
  const replies = [];
  const followUps = [];
  const edits = [];
  const channelSent = [];
  const member = {
    id: userId,
    permissions: permsObj(isAdmin ? [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild] : []),
    roles: { cache: new Map() },
  };
  const interaction = {
    id: `int${Math.random().toString(36).slice(2, 10)}`,
    commandName,
    commandId: 'cmd1',
    guildId,
    channelId: `chan${guildId}`,
    user: { id: userId, tag: `user${userId}`, bot: false },
    member,
    guild: { id: guildId, ownerId: isOwner ? userId : '888888888888888888' },
    channel: { id: `chan${guildId}`, send: async (p) => { channelSent.push(p); return { id: 'm1' }; } },
    options: {
      data: [],
      getSubcommandGroup: (_required) => null,
      getSubcommand: (_required) => null,
      getString: () => null,
      getUser: () => null,
    },
    deferred: false,
    replied: false,
    createdTimestamp: Date.now(),
    isChatInputCommand: () => !autocomplete,
    isAutocomplete: () => autocomplete,
    isButton: () => false,
    isAnySelectMenu: () => false,
    isStringSelectMenu: () => false,
    isUserSelectMenu: () => false,
    isRoleSelectMenu: () => false,
    isChannelSelectMenu: () => false,
    isMentionableSelectMenu: () => false,
    isModalSubmit: () => false,
    isContextMenuCommand: () => false,
    isUserContextMenuCommand: () => false,
    isMessageContextMenuCommand: () => false,
    isRepliable: () => true,
    isCommand: () => !autocomplete,
    reply: async (payload) => { interaction.replied = true; replies.push(payload); return { id: 'm1' }; },
    editReply: async (payload) => { edits.push(payload); return { id: 'm1' }; },
    followUp: async (payload) => { followUps.push(payload); return { id: 'm1' }; },
    deferReply: async () => { interaction.deferred = true; return {}; },
    fetchReply: async () => ({ id: 'm1' }),
    deleteReply: async () => ({}),
    replies,
    followUps,
    edits,
    channelSent,
  };
  return interaction;
}

beforeEach(() => {
  clearCooldowns();
});

after(() => {
  sc.setScopeConfigStorageAdapter(null);
  sc.clearScopeConfigCache();
  clearCooldowns();
});

// ---------------- Prefix dispatch ----------------

test('Discord prefix dispatch: primary prefix, additional prefixes, mention prefix, and non-command pass-through', async () => {
  const guildId = nextGuildId();
  await sc.setScopePrefixes('discord', guildId, { primary: '!', additional: ['?', '>>'] });

  const client = buildClient();
  const ping = makeCommand('ping');
  client.commands.set('ping', ping);

  for (const content of ['!ping', '?ping arg1', '>>ping', `<@${client.user.id}> ping`, `<@!${client.user.id}> ping`]) {
    const msg = makeMessage({ guildId, content });
    msg.client = client;
    await messageCreate.execute(msg, client);
  }
  assert.equal(ping.calls.length, 5);
  assert.ok(ping.calls.every((c) => c.interaction._isPrefixCommand === true));
  assert.equal(ping.calls[1].interaction.options.getString('arg0') ?? null, null); // options mapped by schema (no arg0 option declared)

  // Unknown prefix command does not throw or execute anything
  const unknown = makeMessage({ guildId, content: '!totallyunknownxyz' });
  await messageCreate.execute(unknown, client);
  assert.equal(ping.calls.length, 5);
});

test('Discord prefix dispatch: custom rename, custom alias, disableOriginalName notice, disabled & cooldown', async () => {
  const guildId = nextGuildId();
  const client = buildClient();
  const ping = makeCommand('ping');
  const uptime = makeCommand('uptime');
  client.commands.set('ping', ping);
  client.commands.set('uptime', uptime);

  await sc.updateScopeCommand('discord', guildId, 'ping', { name: 'pong', aliases: ['lat'], cooldown: 0 }, client.commands);

  // Custom name and custom alias execute canonical `ping`
  let m = makeMessage({ guildId, content: '!pong' });
  await messageCreate.execute(m, client);
  m = makeMessage({ guildId, content: '!lat' });
  await messageCreate.execute(m, client);
  assert.equal(ping.calls.length, 2);
  // Canonical still works while disableOriginalName is false
  await messageCreate.execute(makeMessage({ guildId, content: '!ping' }), client);
  assert.equal(ping.calls.length, 3);

  // disableOriginalName hides `!ping` with a commandNotFound message, keeps `!pong` working
  await sc.updateScopeCommand('discord', guildId, 'ping', { disableOriginalName: true }, client.commands);
  const hiddenMsg = makeMessage({ guildId, content: '!ping' });
  await messageCreate.execute(hiddenMsg, client);
  assert.equal(ping.calls.length, 3, 'hidden original must not execute');
  assert.ok(hiddenMsg.channelSent.length >= 1, 'hidden original sends an explanatory reply');

  await messageCreate.execute(makeMessage({ guildId, content: '!pong' }), client);
  assert.equal(ping.calls.length, 4);

  // Disabled command -> embed titled Command Disabled, no execution
  await sc.setScopeCommandEnabled('discord', guildId, 'uptime', false, client.commands);
  const disMsg = makeMessage({ guildId, content: '!uptime' });
  await messageCreate.execute(disMsg, client);
  assert.equal(uptime.calls.length, 0);
  assert.ok(disMsg.channelSent.some((p) => p.embeds?.some((e) => (e.data?.title || e.title) === 'Command Disabled')));

  // Protected command `dashboard` cannot be disabled via scopeConfig
  const dash = makeCommand('dashboard');
  client.commands.set('dashboard', dash);
  await assert.rejects(() => sc.setScopeCommandEnabled('discord', guildId, 'dashboard', false, client.commands));

  // Custom cooldown: first succeeds, second from same user blocked with cooldown embed
  await sc.updateScopeCommand('discord', guildId, 'ping', { disableOriginalName: false, cooldown: 30 }, client.commands);
  clearCooldowns();
  const cdUser = nextUserId();
  await messageCreate.execute(makeMessage({ guildId, content: '!ping', userId: cdUser }), client);
  const secondMsg = makeMessage({ guildId, content: '!ping', userId: cdUser });
  await messageCreate.execute(secondMsg, client);
  assert.equal(ping.calls.length, 5);
  assert.ok(secondMsg.channelSent.some((p) => p.embeds?.some((e) => (e.data?.title || e.title) === 'Command Cooldown')));
});

test('Discord prefix permissions: override permissionLevel, allowedUsers/blockedUsers, native default_member_permissions', async () => {
  const guildId = nextGuildId();
  const client = buildClient();
  const ping = makeCommand('ping');
  const ban = makeCommand('ban', { defaultPerms: PermissionFlagsBits.BanMembers, category: 'Moderation' });
  client.commands.set('ping', ping);
  client.commands.set('ban', ban);

  await sc.updateScopeCommand('discord', guildId, 'ping', { permissionLevel: 'admin' }, client.commands);
  // Plain member denied by permission level override
  const memberMsg = makeMessage({ guildId, content: '!ping', userId: nextUserId() });
  await messageCreate.execute(memberMsg, client);
  assert.equal(ping.calls.length, 0);
  assert.ok(memberMsg.channelSent.length >= 1, 'denied prefix user receives a permission reply');

  // Admin member passes
  await messageCreate.execute(makeMessage({ guildId, content: '!ping', isAdmin: true }), client);
  assert.equal(ping.calls.length, 1);

  // blockedUsers denies even an allowed user
  const blockedId = nextUserId();
  await sc.updateScopeCommand('discord', guildId, 'ping', { permissionLevel: 'everyone', blockedUsers: [blockedId] }, client.commands);
  const blockedMsg = makeMessage({ guildId, content: '!ping', userId: blockedId });
  await messageCreate.execute(blockedMsg, client);
  assert.equal(ping.calls.length, 1);
  assert.ok(blockedMsg.channelSent.length >= 1);

  // Native default_member_permissions enforced on prefix commands
  const plainBanMsg = makeMessage({ guildId, content: '!ban', userId: nextUserId() });
  await messageCreate.execute(plainBanMsg, client);
  assert.equal(ban.calls.length, 0);
  assert.ok(plainBanMsg.channelSent.length >= 1);

  // Configured modRole grants moderation access even without native BanMembers bitfield
  const modRoleId = '777888999000111222';
  const modUserId = nextUserId();
  await sc.updateScopeConfig('discord', guildId, { modRole: modRoleId });
  const modMsg = makeMessage({ guildId, content: '!ban', userId: modUserId, memberRoleIds: [modRoleId] });
  await messageCreate.execute(modMsg, client);
  assert.equal(ban.calls.length, 1);
});

// ---------------- Slash / interaction dispatch ----------------

test('Discord slash dispatch: canonical, custom slash name, disableOriginalName block, disabled & cooldown', async () => {
  const guildId = nextGuildId();
  const client = buildClient();
  const ping = makeCommand('ping');
  const uptime = makeCommand('uptime');
  client.commands.set('ping', ping);
  client.commands.set('uptime', uptime);

  // Canonical slash command
  const i1 = makeInteraction({ guildId, commandName: 'ping' });
  await interactionCreate.execute(i1, client);
  assert.equal(ping.calls.length, 1);
  assert.equal(i1.canonicalCommandName, 'ping');
  assert.equal(i1.replies.length + i1.edits.length + i1.followUps.length >= 1, true);

  // Custom slash name invokes canonical command
  await sc.updateScopeCommand('discord', guildId, 'ping', { name: 'pong', aliases: ['pongalias'], cooldown: 0 }, client.commands);
  const i2 = makeInteraction({ guildId, commandName: 'pong' });
  await interactionCreate.execute(i2, client);
  assert.equal(ping.calls.length, 2);
  assert.equal(i2.canonicalCommandName, 'ping');

  const iAlias = makeInteraction({ guildId, commandName: 'pongalias' });
  await interactionCreate.execute(iAlias, client);
  assert.equal(ping.calls.length, 3);

  // disableOriginalName: canonical slash invocation rejected with error embed, custom name works
  await sc.updateScopeCommand('discord', guildId, 'ping', { disableOriginalName: true }, client.commands);
  const iBlocked = makeInteraction({ guildId, commandName: 'ping' });
  await interactionCreate.execute(iBlocked, client);
  assert.equal(ping.calls.length, 3, 'hidden original slash must not execute');
  assert.ok(iBlocked.replies.length + iBlocked.followUps.length + iBlocked.edits.length >= 1, 'error response sent');

  await interactionCreate.execute(makeInteraction({ guildId, commandName: 'pong' }), client);
  assert.equal(ping.calls.length, 4);

  // Disabled slash command rejected
  await sc.setScopeCommandEnabled('discord', guildId, 'uptime', false, client.commands);
  const iDis = makeInteraction({ guildId, commandName: 'uptime' });
  await interactionCreate.execute(iDis, client);
  assert.equal(uptime.calls.length, 0);
  assert.ok(iDis.replies.length + iDis.followUps.length + iDis.edits.length >= 1);

  // Cooldown on slash
  await sc.updateScopeCommand('discord', guildId, 'ping', { cooldown: 30 }, client.commands);
  clearCooldowns();
  const cdUser = nextUserId();
  await interactionCreate.execute(makeInteraction({ guildId, commandName: 'pong', userId: cdUser }), client);
  const iCd = makeInteraction({ guildId, commandName: 'pong', userId: cdUser });
  await interactionCreate.execute(iCd, client);
  assert.equal(ping.calls.length, 5);
  assert.ok(iCd.replies.length + iCd.followUps.length + iCd.edits.length >= 1);
});

test('Discord slash permissions: override permissionLevel (admin), allowedUsers/blockedUsers, owner level', async () => {
  const guildId = nextGuildId();
  const client = buildClient();
  const ping = makeCommand('ping');
  client.commands.set('ping', ping);

  await sc.updateScopeCommand('discord', guildId, 'ping', { permissionLevel: 'admin' }, client.commands);
  const nonAdmin = makeInteraction({ guildId, commandName: 'ping' });
  await interactionCreate.execute(nonAdmin, client);
  assert.equal(ping.calls.length, 0);
  assert.ok(nonAdmin.replies.length + nonAdmin.followUps.length + nonAdmin.edits.length >= 1);

  await interactionCreate.execute(makeInteraction({ guildId, commandName: 'ping', isAdmin: true }), client);
  assert.equal(ping.calls.length, 1);

  // Owner level requires guild owner
  await sc.updateScopeCommand('discord', guildId, 'ping', { permissionLevel: 'owner' }, client.commands);
  await interactionCreate.execute(makeInteraction({ guildId, commandName: 'ping', isAdmin: true }), client);
  assert.equal(ping.calls.length, 1, 'admin (non-owner) cannot run owner-level command');
  await interactionCreate.execute(makeInteraction({ guildId, commandName: 'ping', isOwner: true }), client);
  assert.equal(ping.calls.length, 2);

  // allowedUsers restriction for non-admins
  const vipId = nextUserId();
  await sc.updateScopeCommand('discord', guildId, 'ping', { permissionLevel: 'everyone', allowedUsers: [vipId], blockedUsers: [] }, client.commands);
  await interactionCreate.execute(makeInteraction({ guildId, commandName: 'ping', userId: nextUserId() }), client);
  assert.equal(ping.calls.length, 2);
  await interactionCreate.execute(makeInteraction({ guildId, commandName: 'ping', userId: vipId }), client);
  assert.equal(ping.calls.length, 3);
});

test('Discord autocomplete maps custom slash names back to canonical command autocomplete handler', async () => {
  const guildId = nextGuildId();
  const client = buildClient();
  const ping = makeCommand('ping');
  const autoCalls = [];
  ping.autocomplete = async (interaction, cl) => { autoCalls.push({ interaction, cl }); };
  client.commands.set('ping', ping);

  await sc.updateScopeCommand('discord', guildId, 'ping', { name: 'pong' }, client.commands);
  const auto = makeInteraction({ guildId, commandName: 'pong', autocomplete: true });
  await interactionCreate.execute(auto, client);
  assert.equal(autoCalls.length, 1);
});
