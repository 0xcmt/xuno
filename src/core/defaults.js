// Canonical defaults for Xuno branding, colors, and user-facing text catalog.
// This module is intentionally dependency-free so any platform adapter can import it safely.

export const BRAND_NAME = 'Xuno';

export const DEFAULT_BRANDING = Object.freeze({
  name: 'Xuno',
  footerText: 'Xuno',
  footerIcon: null,
  thumbnail: null,
  authorName: null,
  showFooter: true,
  stripEmojis: true,
  colors: Object.freeze({
    primary: '#5865F2',
    secondary: '#2B2D31',
    success: '#2ECC71',
    error: '#E74C3C',
    warning: '#F39C12',
    info: '#3498DB',
  }),
});

export const COMMAND_PERMISSION_LEVELS = Object.freeze([
  'default',
  'everyone',
  'moderator',
  'admin',
  'owner',
]);

/**
 * Every entry here can be overridden per guild/chat via `config.texts[key]`
 * or globally via `BOT_TEXT_OVERRIDES` (JSON) / config file.
 * Placeholders use {curlyBrace} syntax and are interpolated safely.
 */
export const DEFAULT_TEXTS = Object.freeze({
  // Branding & identity
  'brand.name': 'Xuno',
  'brand.footer': 'Xuno',
  'brand.tagline': 'Moderation, community, leveling, tools and fun — fully yours to configure.',

  // Core system messages (messages.* mirrors legacy botConfig.messages keys)
  'messages.noPermission': "You don't have permission to use this command.",
  'messages.cooldownActive': 'Please wait {time} before using this command again.',
  'messages.errorOccurred': 'Something went wrong while running that command. Please try again.',
  'messages.missingPermissions': 'I am missing the permissions needed to do that.',
  'messages.commandDisabled': 'This command is currently disabled on this server.',
  'messages.categoryDisabled': 'This command category is currently disabled on this server.',
  'messages.maintenanceMode': 'Xuno is currently under maintenance. Please try again shortly.',
  'messages.commandNotFound': 'Unknown command `{command}`. Use `{prefix}help` to see available commands.',
  'messages.missingArguments': 'Missing required arguments. Usage: `{usage}`',
  'messages.invalidArguments': 'Invalid arguments provided. Usage: `{usage}`',
  'messages.guildOnly': 'This command can only be used inside a server/group.',
  'messages.ownerOnly': 'Only the bot owner can use this command.',
  'messages.adminOnly': 'Only administrators can use this command.',
  'messages.moderatorOnly': 'Only moderators can use this command.',
  'messages.accessRestricted': 'You are not allowed to use this command.',
  'messages.userBlocked': 'You are blocked from using this command.',
  'messages.rateLimited': 'Slow down! You are doing that too fast.',

  // Configuration confirmations
  'config.saved': 'Configuration saved.',
  'config.reset': 'Configuration reset to defaults.',
  'config.prefixUpdated': 'Prefix updated. Primary prefix is now `{prefix}`.',
  'config.prefixAdded': 'Added prefix `{prefix}`. Active prefixes: `{prefixes}`.',
  'config.prefixRemoved': 'Removed prefix `{prefix}`. Active prefixes: `{prefixes}`.',
  'config.textUpdated': 'Updated text `{key}`.',
  'config.textReset': 'Reset text `{key}` to its default.',
  'config.commandEnabled': 'Enabled command `{command}`.',
  'config.commandDisabled': 'Disabled command `{command}`.',
  'config.commandUpdated': 'Updated settings for `{command}`.',
  'config.commandReset': 'Reset all custom settings for `{command}`.',
  'config.categoryEnabled': 'Enabled category `{category}`.',
  'config.categoryDisabled': 'Disabled category `{category}`.',
  'config.brandingUpdated': 'Branding settings updated.',
  'config.exportReady': 'Here is your exported configuration.',

  // Dashboard UI labels
  'dashboard.title': '{brand} Control Center',
  'dashboard.description': 'Configure prefixes, branding, commands, access and every bot message below.',
  'dashboard.homeButton': 'Home',
  'dashboard.backButton': 'Back',
  'dashboard.closeButton': 'Close',
  'dashboard.prefixButton': 'Prefixes',
  'dashboard.brandingButton': 'Branding & Colors',
  'dashboard.commandsButton': 'Commands',
  'dashboard.accessButton': 'Access Control',
  'dashboard.textsButton': 'Texts & Messages',
  'dashboard.welcomeButton': 'Welcome & Verification',
  'dashboard.exportButton': 'Export / Import',
  'dashboard.resetButton': 'Reset Section',
  'dashboard.enabledLabel': 'Enabled',
  'dashboard.disabledLabel': 'Disabled',
  'dashboard.customTag': 'custom',
  'dashboard.pageIndicator': 'Page {page}/{pages}',

  // Help & info
  'help.title': '{brand} Help',
  'help.description': 'Use `{prefix}command` or `/command` to run a command. Prefixes here: `{prefixes}`.\nUse `/dashboard` or `{prefix}rc` to customize everything.',
  'help.categoryDescription': 'Commands in **{category}**:',
  'help.emptyCategory': 'No enabled commands in this category.',
  'help.commandLabel': '`{command}` — {description}',
  'help.aliasesLabel': 'Aliases: {aliases}',
  'help.customizedTag': '(customized)',
  'ping.title': 'Pong!',
  'ping.message': 'Latency: **{ping}ms** | API: **{apiPing}ms**',
  'uptime.title': 'Uptime',
  'uptime.message': '{brand} has been online for **{uptime}**.',
  'stats.title': '{brand} Statistics',
  'stats.message': 'Servers: **{guilds}** | Users: **{users}** | Commands: **{commands}** | Memory: **{memory} MB**',

  // Welcome / goodbye / verification
  'welcome.title': 'Welcome!',
  'welcome.message': 'Welcome {user} to {server}! We now have {memberCount} members.',
  'goodbye.title': 'Goodbye',
  'goodbye.message': '{user} has left {server}. We now have {memberCount} members.',
  'verification.message': 'Click the button below to verify yourself and gain access to the server!',
  'verification.buttonText': 'Verify',
  'verification.success': 'You have been verified successfully!',
  'verification.alreadyVerified': 'You are already verified.',
  'verification.failed': 'Verification could not be completed. Please contact a moderator.',

  // Moderation messages
  'moderation.banSuccess': 'Banned **{target}**. Reason: {reason}',
  'moderation.unbanSuccess': 'Unbanned **{target}**. Reason: {reason}',
  'moderation.kickSuccess': 'Kicked **{target}**. Reason: {reason}',
  'moderation.warnSuccess': 'Warned **{target}** (warning #{count}). Reason: {reason}',
  'moderation.muteSuccess': 'Timed out **{target}** for {duration}. Reason: {reason}',
  'moderation.unmuteSuccess': 'Removed timeout for **{target}**.',
  'moderation.purgeSuccess': 'Deleted **{count}** messages.',
  'moderation.lockSuccess': 'Locked this channel.',
  'moderation.unlockSuccess': 'Unlocked this channel.',
  'moderation.reasonDefault': 'No reason provided',
  'moderation.dmSent': 'Sent DM to **{target}**.',
  'moderation.noWarnings': '**{target}** has no warnings.',
  'moderation.cannotModerate': 'I cannot moderate **{target}** (check role hierarchy and bot permissions).',
  'moderation.banDm': 'You were banned from **{server}**. Reason: {reason}',
  'moderation.kickDm': 'You were kicked from **{server}**. Reason: {reason}',
  'moderation.warnDm': 'You were warned in **{server}**. Reason: {reason}',

  // Leveling
  'leveling.levelUp': 'GG {user}! You reached **level {level}**!',
  'leveling.rankTitle': '{userTag} — Rank #{rank}',
  'leveling.rankBody': 'Level: **{level}** | XP: **{xp}/{xpNeeded}** (Total: {totalXp})',
  'leveling.leaderboardTitle': '{server} Leaderboard',
  'leveling.disabled': 'Leveling is disabled on this server.',
  'leveling.enabledNow': 'Leveling is now enabled.',
  'leveling.disabledNow': 'Leveling is now disabled.',

  // Giveaways & Polls
  'giveaway.title': '{prize}',
  'giveaway.description': 'React with 🎉 to enter!\nWinners: **{winners}**\nEnds: {ends}\nHosted by: {host}',
  'giveaway.endedTitle': '{prize} (Ended)',
  'giveaway.winners': 'Winners: {winners}\nHosted by: {host}',
  'giveaway.noWinners': 'No valid winners.',
  'giveaway.endedAnnounce': '🎉 Giveaway ended! Winners: {winners}',
  'giveaway.rerollSuccess': 'New winners: {winners}',
  'poll.title': '📊 {question}',
  'poll.footer': 'React to vote!',

  // Tickets
  'ticket.welcome': 'Welcome {user}! Support will be with you shortly. Describe your issue below.',
  'ticket.closed': 'Ticket closed.',
  'ticket.claimed': 'Ticket claimed by {moderator}.',
  'ticket.buttonLabel': 'Create Ticket',

  // Fun & tools
  'fun.flipHeads': 'Heads',
  'fun.flipTails': 'Tails',
  'fun.flipResult': 'The coin landed on **{result}**.',
  'fun.rollResult': 'Rolling `{notation}` → **{total}** ({rolls})',
  'tools.calcResult': 'Result: **{result}**',
  'tools.resultTitle': 'Result',
  'todo.added': 'Added to-do #{id}: {text}',
  'todo.listTitle': 'Your To-Do List',
  'todo.empty': 'Your to-do list is empty. Add one with `{prefix}todo add <task>`.',
  'todo.cleared': 'Cleared all {count} to-do item(s).',
  'todo.removed': 'Removed to-do #{id}.',
  'leveling.gaveXp': 'Gave **{amount} XP** to {target}. New total: **{totalXp} XP** (level {level}).',
});
