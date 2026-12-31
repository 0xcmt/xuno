import assert from 'node:assert/strict';
import test from 'node:test';
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';

process.env.DISCORD_TOKEN ||= 'test-token';
process.env.LOG_LEVEL = 'error';

const {
  buildGuildSlashPayloads, applyGlobalSlashOverrides, loadGlobalCommandOverrides, DISCORD_MAX_SLASH_COMMANDS,
} = await import('../src/core/slashPayloads.js');
const { syncGuildSlashCommands, clearGuildSlashCommands } = await import('../src/handlers/loaders/commandLoader.js');

function makeCmd(name, description = `${name} description`, perms = null) {
  const builder = new SlashCommandBuilder().setName(name).setDescription(description);
  if (perms !== null) builder.setDefaultMemberPermissions(perms);
  return {
    category: 'Core',
    data: builder,
    execute: async () => {},
  };
}

const commands = [
  makeCmd('ping', 'Ping the bot'),
  makeCmd('help', 'Help menu'),
  makeCmd('ban', 'Ban a member', PermissionFlagsBits.BanMembers),
  makeCmd('cmds', 'Toggle commands'),
  makeCmd('dashboard', 'Open dashboard'),
];

test('buildGuildSlashPayloads builds custom name, aliases, hidden originals, and hides disabled commands', () => {
  const config = {
    commandOverrides: {
      ping: { name: 'pong', aliases: ['p', 'lat'], disableOriginalName: true, description: 'Custom pong desc' },
      ban: { enabled: false },
      help: { name: 'guide' }, // disableOriginalName false -> original stays invocable, not hidden
      dashboard: { name: 'panel', disableOriginalName: true }, // protected canonical must NOT be hidden via permissions '0'
    },
  };
  const { payloads, stats } = buildGuildSlashPayloads(commands, config);
  const byName = new Map(payloads.map((p) => [p.name, p]));

  // Renamed ping: hidden original + custom name + two aliases
  assert.ok(byName.has('pong'));
  assert.equal(byName.get('pong').description, 'Custom pong desc');
  assert.ok(byName.has('p') && byName.has('lat'));
  assert.equal(byName.get('ping').default_member_permissions, '0');

  // Disabled ban hidden (default_member_permissions '0')
  assert.equal(byName.get('ban').default_member_permissions, '0');

  // help custom alias added, original help NOT hidden (not in payloads since unchanged)
  assert.ok(byName.has('guide'));
  assert.equal(byName.has('help'), false);

  // Protected dashboard canonical never hidden with permissions '0'
  assert.equal(byName.has('dashboard'), false);
  assert.ok(byName.has('panel'));
  assert.equal(stats.customNames, 3);
});

test('buildGuildSlashPayloads never shadows unrelated built-in names and respects maxCommands limit', () => {
  const config = {
    commandOverrides: {
      ping: { aliases: ['help', 'ban', 'myalias'] }, // 'help' and 'ban' are other canonical commands
    },
  };
  const { payloads } = buildGuildSlashPayloads(commands, config);
  assert.deepEqual(payloads.map((p) => p.name), ['myalias']);

  const bigConfig = { commandOverrides: { ping: { aliases: Array.from({ length: 10 }, (_, i) => `alias${i}`), name: 'pong' } } };
  const capped = buildGuildSlashPayloads(commands, bigConfig, { maxCommands: 3 });
  assert.equal(capped.payloads.length, 3);
  assert.ok(DISCORD_MAX_SLASH_COMMANDS === 100);
});

test('syncGuildSlashCommands / clearGuildSlashCommands push guild overrides via REST and validate guild ID', async () => {
  const calls = [];
  const client = {
    user: { id: '123456789012345678' },
    commands: new Map(commands.map((c) => [c.data.name, c])),
    rest: { put: async (route, { body }) => { calls.push({ route, body }); return body; } },
  };
  await assert.rejects(() => syncGuildSlashCommands(client, 'not-a-guild', {}), /valid Discord guild ID/i);

  const res = await syncGuildSlashCommands(client, '987654321098765432', {
    commandOverrides: { ping: { name: 'pong', disableOriginalName: true } },
  });
  assert.equal(res.count, res.payloads.length);
  assert.ok(res.payloads.some((p) => p.name === 'pong'));
  assert.equal(calls[0].route, '/applications/123456789012345678/guilds/987654321098765432/commands');

  const cleared = await clearGuildSlashCommands(client, '987654321098765432');
  assert.equal(cleared.cleared, true);
  assert.deepEqual(calls.at(-1).body, []);
});

test('loadGlobalCommandOverrides parses BOT_COMMAND_OVERRIDES JSON safely', () => {
  assert.deepEqual(loadGlobalCommandOverrides({}), {});
  assert.deepEqual(loadGlobalCommandOverrides({ BOT_COMMAND_OVERRIDES: 'not-json' }), {});
  assert.deepEqual(loadGlobalCommandOverrides({ BOT_COMMAND_OVERRIDES: '[1,2]' }), {});
  assert.deepEqual(
    loadGlobalCommandOverrides({ BOT_COMMAND_OVERRIDES: '{"ping":{"name":"pong"}}' }),
    { ping: { name: 'pong' } },
  );
});

test('applyGlobalSlashOverrides renames/adds aliases and omits disabled non-protected commands from global list', () => {
  const base = commands.map((c) => c.data.toJSON());
  const globalConfig = {
    commandOverrides: {
      ping: { name: 'pong', aliases: ['p'], description: 'Pong global' },
      ban: { enabled: false },
      cmds: { enabled: false }, // protected -> kept
    },
  };
  const out = applyGlobalSlashOverrides(base, globalConfig);
  const names = out.map((c) => c.name);
  assert.ok(names.includes('pong'));
  assert.ok(names.includes('p'));
  assert.ok(names.includes('ping'));
  assert.ok(!names.includes('ban'));
  assert.ok(names.includes('cmds'));
  assert.ok(names.includes('dashboard'));
  assert.equal(out.find((c) => c.name === 'pong').description, 'Pong global');
  // Never duplicates canonical names
  assert.equal(new Set(names).size, names.length);
  // Respects maxCommands cap
  assert.equal(applyGlobalSlashOverrides(base, {}, 2).length, 2);
});
