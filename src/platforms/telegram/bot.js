import { Bot } from 'grammy';
import { logger } from '../../utils/logger.js';
import { registerTelegramHandlers, syncTelegramBotCommands } from './router.js';
import { TELEGRAM_COMMANDS } from './commands.js';
import { knownTelegramChats } from './context.js';

/**
 * Create and start a grammy Telegram bot instance with all Xuno handlers.
 * Does not block on polling forever — starts long polling in background and resolves once initialized.
 */
export async function startTelegramPlatform({ token, client = null, onReady = null } = {}) {
  const botToken = token || process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) throw new Error('TELEGRAM_BOT_TOKEN is required to start the Telegram platform.');

  const bot = new Bot(botToken);
  registerTelegramHandlers(bot, { commandsSource: TELEGRAM_COMMANDS });

  let stopping = false;

  // Initialize bot info (getMe) so command parsing can filter @BotUsername mentions accurately
  await bot.init();
  logger.info(`Telegram bot connected as @${bot.botInfo?.username} (${bot.botInfo?.id})`);

  if (process.env.TELEGRAM_SYNC_MENU !== 'false') {
    await syncTelegramBotCommands(bot, TELEGRAM_COMMANDS).catch(() => {});
  }

  // Start polling without awaiting (long-running loop)
  const pollingPromise = bot.start({
    drop_pending_updates: process.env.TELEGRAM_DROP_PENDING === 'true',
    onStart: (me) => {
      logger.info(`Telegram polling started for @${me.username}`);
      onReady?.(bot);
    },
  }).catch((err) => {
    if (!stopping) logger.error('Telegram polling stopped unexpectedly:', err);
  });

  // Graceful stop handle
  const handle = {
    bot,
    get active() {
      return !stopping && Boolean(bot.botInfo?.id);
    },
    info() {
      return {
        active: !stopping && Boolean(bot.botInfo?.id),
        username: bot.botInfo?.username || null,
        id: bot.botInfo?.id || null,
        chats: knownTelegramChats.size,
        commands: TELEGRAM_COMMANDS.length,
      };
    },
    async stop() {
      stopping = true;
      try {
        await bot.stop();
      } catch { /* already stopped */ }
      await Promise.race([
        pollingPromise,
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      logger.info('Telegram bot stopped cleanly.');
    },
  };

  return handle;
}

export default { startTelegramPlatform };
