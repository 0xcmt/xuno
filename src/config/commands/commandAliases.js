/**
 * Command Aliases Configuration
 * Maps shortcut and legacy command names to canonical command names.
 */

export const commandAliases = {
    // Core
    'ping': 'ping',
    'help': 'help',
    'h': 'help',
    'info': 'help',
    'commands': 'cmds',
    'cmds': 'cmds',
    'stats': 'stats',
    'uptime': 'uptime',

    // Moderation
    'ban': 'ban',
    'unban': 'unban',
    'mban': 'mban',
    'massban': 'mban',
    'kick': 'kick',
    'mkick': 'mkick',
    'masskick': 'mkick',
    'mute': 'mute',
    'timeout': 'mute',
    'unmute': 'unmute',
    'untimeout': 'unmute',
    'warn': 'warn',
    'warns': 'warns',
    'warnings': 'warns',
    'cases': 'cases',
    'notes': 'notes',
    'usernotes': 'notes',
    'clear': 'purge',
    'purge': 'purge',
    'lock': 'lock',
    'unlock': 'unlock',
    'say': 'say',
    'dm': 'dm',

    // Server
    'logs': 'logs',
    'logging': 'logs',
    'welcome': 'welcome',
    'goodbye': 'goodbye',
    'greet': 'greet',
    'ar': 'ar',
    'autorole': 'ar',
    'rr': 'rr',
    'reactroles': 'rr',
    'reactionroles': 'rr',
    'jtc': 'jtc',
    'jointocreate': 'jtc',
    'sstats': 'sstats',
    'serverstats': 'sstats',
    'ss': 'sstats',
    'verify': 'verify',
    'ver': 'verify',
    'vadmin': 'vadmin',
    'verification': 'vadmin',
    'averify': 'averify',
    'autoverify': 'averify',
    'av': 'av',
    'ticket': 'ticket',
    't': 'ticket',
    'new': 'ticket',
    'claim': 'claim',
    'close': 'close',
    'prio': 'prio',
    'priority': 'prio',

    // Community
    'ann': 'ann',
    'announcement': 'ann',
    'apply': 'apply',
    'appadmin': 'appadmin',
    'app-admin': 'appadmin',
    'bday': 'bday',
    'birthday': 'bday',
    'bd': 'bday',
    'b': 'bday',
    'gcreate': 'gcreate',
    'gstart': 'gcreate',
    'gend': 'gend',
    'gstop': 'gend',
    'gdel': 'gdel',
    'gdelete': 'gdel',
    'greroll': 'greroll',
    'groll': 'greroll',

    // Leveling
    'rank': 'rank',
    'xp': 'rank',
    'lb': 'lb',
    'leaderboard': 'lb',
    'top': 'lb',
    'lvl': 'lvl',
    'level': 'lvl',
    'lvladd': 'lvladd',
    'leveladd': 'lvladd',
    'lvlrm': 'lvlrm',
    'levelremove': 'lvlrm',
    'lvlset': 'lvlset',
    'levelset': 'lvlset',

    // Music
    'play': 'play',
    'np': 'np',
    'now': 'np',
    'nowplaying': 'np',
    'queue': 'queue',
    'join': 'join',
    'music': 'music',

    // Utility
    'sinfo': 'sinfo',
    'serverinfo': 'sinfo',
    'uinfo': 'uinfo',
    'userinfo': 'uinfo',
    'user': 'uinfo',
    'whois': 'uinfo',
    'ui': 'uinfo',
    'avatar': 'av',
    'pfp': 'av',
    'icon': 'av',
    'fmsg': 'fmsg',
    'firstmsg': 'fmsg',
    'search': 'search',
    'weather': 'weather',
    'report': 'report',
    'todo': 'todo',

    // Tools
    'calc': 'calc',
    'calculate': 'calc',
    'math': 'calc',
    'base': 'base',
    'baseconvert': 'base',
    'cd': 'cd',
    'countdown': 'cd',
    'pass': 'pass',
    'generatepassword': 'pass',
    'hex': 'hex',
    'hexcolor': 'hex',
    'poll': 'poll',
    'ruser': 'ruser',
    'randomuser': 'ruser',
    'short': 'short',
    'shorten': 'short',
    'time': 'time',
    'unix': 'unix',
    'unixtime': 'unix',

    // Fun
    'count': 'count',
    'fight': 'fight',
    'flip': 'flip',
    'coin': 'flip',
    'roll': 'roll',
    'dice': 'roll',
};

export const subcommandAliases = {
    'l': 'list',
    'ls': 'list',
    's': 'set',
    'i': 'info',
    'r': 'remove',
    'rm': 'remove',
    'del': 'remove',
    'n': 'next',
    'sc': 'setchannel',

    'a': 'add',
    'c': 'complete',
    'done': 'complete',
    'd': 'complete',

    'start': 'create',
    'stop': 'end',
    'roll': 'reroll',

    'add': 'add',
    'remove': 'remove',
    'list': 'list',
};

/**
 * Resolve a command alias to its full command name
 * @param {string} commandName - The command name (could be an alias)
 * @returns {string} - The full command name, or the original if not an alias
 */
export function resolveCommandAlias(commandName) {
    const normalized = commandName.toLowerCase();
    return commandAliases[normalized] || commandName;
}

/**
 * Resolve a subcommand alias to its full subcommand name
 * @param {string} subcommandName - The subcommand name (could be an alias)
 * @returns {string} - The full subcommand name, or the original if not an alias
 */
export function resolveSubcommandAlias(subcommandName) {
    const normalized = subcommandName.toLowerCase();
    return subcommandAliases[normalized] || subcommandName;
}
