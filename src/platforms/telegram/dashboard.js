import {
  getDashboardView,
  executeDashboardAction,
  isPromptAction,
  describePromptInput,
  selectValueToAction,
} from '../../services/dashboard/controlCenterCore.js';
import { getEffectiveCommandMeta, normalizeCommandsSource } from '../../core/commandConfig.js';
import { getPrefixesForConfig } from '../../core/prefixes.js';
import { getBrandingForConfig } from '../../core/branding.js';
import { resolveText } from '../../core/textCatalog.js';
import {
  escapeHtml,
  toTelegramHtml,
  safeEditTelegram,
  replyTelegram,
} from './context.js';

export const TG_DASH_CB_PREFIX = 'tgdc:';
export const TG_HELP_CB_PREFIX = 'tgh:';
const PROMPT_TTL_MS = 3 * 60 * 1000;

// pendingPrompts: `${chatId}:${userId}` -> { actionId, chatId, userId, expiresAt }
const pendingPrompts = new Map();

const SELECT_CODE_TO_ID = {
  c: 'command',
  cc: 'commandCategoryFilter',
  t: 'textItem',
  tc: 'textCategoryFilter',
  n: 'navSection',
};
const SELECT_ID_TO_CODE = Object.fromEntries(Object.entries(SELECT_CODE_TO_ID).map(([k, v]) => [v, k]));

function cleanCallbackData(data) {
  return Buffer.byteLength(data, 'utf8') <= 64 ? data : null;
}

function actionToCallbackData(actionId) {
  // Compact common prefixes to save bytes
  const compact = actionId
    .replace(/^nav:commands:/, 'nc:')
    .replace(/^nav:texts:/, 'nt:')
    .replace(/^prompt:/, 'p:')
    .replace(/^cmd:level:/, 'cl:');
  return cleanCallbackData(`${TG_DASH_CB_PREFIX}${compact}`);
}

function expandCallbackAction(shortId) {
  if (shortId.startsWith('nc:')) return `nav:commands:${shortId.slice(3)}`;
  if (shortId.startsWith('nt:')) return `nav:texts:${shortId.slice(3)}`;
  if (shortId.startsWith('p:')) return `prompt:${shortId.slice(2)}`;
  if (shortId.startsWith('cl:')) return `cmd:level:${shortId.slice(3)}`;
  return shortId;
}

function buttonLabel(label) {
  const s = String(label || 'Option').replace(/\s+/g, ' ').trim();
  return s.length > 42 ? `${s.slice(0, 41)}…` : s;
}

/**
 * Render a Control Center view model into a Telegram HTML string + reply_markup object.
 */
export function renderTelegramDashboard(view, notice = null) {
  let text = '';
  if (notice) {
    text += `<blockquote>${toTelegramHtml(notice)}</blockquote>\n`;
  }
  text += `<b>${escapeHtml(view.title || 'Control Center')}</b>\n\n`;
  text += toTelegramHtml(view.text || '');
  if (text.length > 4000) text = `${text.slice(0, 3990)}\n…`;

  const nonNavButtons = [];
  const navButtons = [];
  for (const action of view.actions || []) {
    if (action.disabled) continue;
    if (action.id.startsWith('discord:')) continue;
    const cb = actionToCallbackData(action.id);
    if (!cb) continue;
    const btn = { text: buttonLabel(action.label), callback_data: cb };
    if (action.id.startsWith('nav:')) navButtons.push(btn);
    else nonNavButtons.push(btn);
  }

  const makeRows = (buttons, cols = 2) => {
    const out = [];
    for (let i = 0; i < buttons.length; i += cols) out.push(buttons.slice(i, i + cols));
    return out;
  };

  const selectRows = [];
  const renderSelectButtons = (select) => {
    if (!select?.options?.length) return;
    const code = SELECT_ID_TO_CODE[select.id];
    if (!code) return;
    const buf = [];
    for (const opt of select.options) {
      const rawCb = cleanCallbackData(`${TG_DASH_CB_PREFIX}s:${code}:${encodeURIComponent(String(opt.value))}`);
      if (!rawCb) continue;
      const prefix = select.id === 'command' || select.id === 'textItem' ? '' : '» ';
      const label = `${prefix}${opt.label}`.slice(0, 38);
      buf.push({ text: label, callback_data: rawCb });
    }
    selectRows.push(...makeRows(buf, 2));
  };

  renderSelectButtons(view.secondarySelect);
  renderSelectButtons(view.select);

  // Layout: primary actions -> category filter / item pickers -> Back / Home navigation
  const allRows = [...makeRows(nonNavButtons), ...selectRows, ...makeRows(navButtons)];
  const cappedRows = [];
  let totalButtons = 0;
  for (const row of allRows) {
    if (totalButtons + row.length > 96 || cappedRows.length >= 48) break;
    cappedRows.push(row);
    totalButtons += row.length;
  }

  const payload = { inline_keyboard: cappedRows };
  return { text, payload: { reply_markup: payload }, keyboard: payload };
}

export async function openTelegramDashboard(ctx, session, commandsSource, targetParams = { section: 'home' }) {
  const view = await getDashboardView(targetParams, {
    platform: 'telegram',
    scopeId: session.scopeId,
    config: session.config,
    commandsSource,
  });
  const { text, payload } = renderTelegramDashboard(view);
  return replyTelegram(ctx, text, { rawHtml: true, ...payload });
}

export function getPendingPrompt(chatId, userId) {
  const key = `${chatId}:${userId}`;
  const entry = pendingPrompts.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    pendingPrompts.delete(key);
    return null;
  }
  return entry;
}

export function clearPendingPrompt(chatId, userId) {
  pendingPrompts.delete(`${chatId}:${userId}`);
  return true;
}

function setPendingPrompt(chatId, userId, actionId) {
  pendingPrompts.set(`${chatId}:${userId}`, {
    actionId,
    chatId: String(chatId),
    userId: String(userId),
    expiresAt: Date.now() + PROMPT_TTL_MS,
  });
}

export async function handleTelegramDashboardCallback(ctx, session, commandsSource) {
  const rawData = ctx.callbackQuery?.data || '';
  if (!rawData.startsWith(TG_DASH_CB_PREFIX)) return false;

  const perms = await session.loadPerms();
  if (!perms.canManageDashboard) {
    await ctx.answerCallbackQuery({ text: 'Only chat administrators can use the Control Center.', show_alert: true }).catch(() => {});
    return true;
  }

  const encoded = rawData.slice(TG_DASH_CB_PREFIX.length);
  await ctx.answerCallbackQuery().catch(() => {});

  let actionId;
  if (encoded === 'cancelprompt') {
    clearPendingPrompt(session.scopeId, session.userId);
    await safeEditTelegram(ctx, 'Cancelled pending input.', {
      payload: undefined,
      reply_markup: { inline_keyboard: [[{ text: 'Open Control Center', callback_data: `${TG_DASH_CB_PREFIX}nav:home` }]] },
    });
    return true;
  }

  if (encoded.startsWith('s:')) {
    const rest = encoded.slice(2);
    const sep = rest.indexOf(':');
    const code = sep === -1 ? rest : rest.slice(0, sep);
    const rawVal = sep === -1 ? '' : rest.slice(sep + 1);
    let value = rawVal;
    try { value = decodeURIComponent(rawVal); } catch { /* keep raw */ }
    const selectId = SELECT_CODE_TO_ID[code];
    actionId = selectValueToAction(selectId, value) || 'nav:home';
  } else {
    actionId = expandCallbackAction(encoded);
  }

  session.config = (await getFreshTelegramConfig(session.scopeId)) || session.config;

  if (isPromptAction(actionId)) {
    const info = describePromptInput(actionId, session.config);
    setPendingPrompt(session.scopeId, session.userId, actionId);
    const promptText = [
      `<b>${escapeHtml(info.title)}</b>`,
      '',
      escapeHtml(info.hint || info.placeholder || 'Reply with the new value.'),
      '',
      '⏱️ You have <b>3 minutes</b>. Reply to this message with your input (plain text).',
      'Send /cancel or tap the button below to abort.',
    ].join('\n');
    await safeEditTelegram(ctx, promptText, {
      rawHtml: true,
      reply_markup: {
        inline_keyboard: [[{ text: 'Cancel Input', callback_data: `${TG_DASH_CB_PREFIX}cancelprompt` }]],
      },
    });
    return true;
  }

  const result = await executeDashboardAction(
    { actionId, actorId: session.userId },
    { platform: 'telegram', scopeId: session.scopeId, commandsSource, lastView: session.lastDashView || undefined },
  );

  session.config = (await getFreshTelegramConfig(session.scopeId)) || session.config;
  if (result.view) session.lastDashView = result.view;

  if (result.exportData) {
    const json = JSON.stringify(result.exportData, null, 2);
    const rendered = renderTelegramDashboard(result.view, result.message || 'Configuration exported.');
    await safeEditTelegram(ctx, rendered.text, { rawHtml: true, ...rendered.payload });
    try {
      const { InputFile } = await import('grammy');
      await ctx.replyWithDocument(
        new InputFile(Buffer.from(json, 'utf8'), `xuno-config-${session.scopeId}.json`),
        { caption: 'Xuno configuration export — import it from Backup & Reset or the web dashboard.' },
      );
    } catch {
      await replyTelegram(ctx, `<pre>${escapeHtml(json.slice(0, 3800))}</pre>`, { rawHtml: true });
    }
    return true;
  }

  const notice = result.ok
    ? (result.message && !actionId.startsWith('nav:') ? result.message : null)
    : `⚠️ ${result.message}`;
  const rendered = renderTelegramDashboard(result.view, notice);
  await safeEditTelegram(ctx, rendered.text, { rawHtml: true, ...rendered.payload });
  return true;
}

async function getFreshTelegramConfig(scopeId) {
  try {
    const { getScopeConfig } = await import('../../core/scopeConfig.js');
    return await getScopeConfig('telegram', scopeId, { fresh: true });
  } catch {
    return null;
  }
}

/**
 * Handle a pending prompt value submitted as a Telegram message.
 */
export async function handlePendingPromptMessage(ctx, session, commandsSource, pending) {
  clearPendingPrompt(session.scopeId, session.userId);
  const perms = await session.loadPerms();
  if (!perms.canManageDashboard) {
    await replyTelegram(ctx, resolveText('messages.noPermission', {}, session.config));
    return true;
  }

  const value = ctx.message?.text || '';
  const result = await executeDashboardAction(
    { actionId: pending.actionId, value, actorId: session.userId },
    { platform: 'telegram', scopeId: session.scopeId, commandsSource, lastView: session.lastDashView || undefined },
  );
  if (result.view) session.lastDashView = result.view;
  session.config = (await getFreshTelegramConfig(session.scopeId)) || session.config;

  const notice = result.ok ? `✅ ${result.message || 'Saved.'}` : `⚠️ ${result.message}`;
  const rendered = renderTelegramDashboard(result.view, notice);
  await replyTelegram(ctx, rendered.text, { rawHtml: true, ...rendered.payload });
  return true;
}

/**
 * Public paginated help view with effective names, aliases, and prefixes.
 */
export function renderTelegramHelp(page, session, commandsSource, filterCategory = null) {
  const cfg = session.config || {};
  const prefixes = getPrefixesForConfig(cfg);
  const brand = getBrandingForConfig(cfg);
  const descriptors = normalizeCommandsSource(commandsSource);

  const all = [];
  for (const canonical of descriptors.keys()) {
    const m = getEffectiveCommandMeta(canonical, commandsSource, cfg);
    if (!m.enabled) continue;
    if (filterCategory && m.category.toLowerCase() !== filterCategory.toLowerCase()) continue;
    all.push(m);
  }
  all.sort((a, b) => a.primaryName.localeCompare(b.primaryName));

  const perPage = 12;
  const totalPages = Math.max(1, Math.ceil(all.length / perPage));
  const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const slice = all.slice((safePage - 1) * perPage, safePage * perPage);

  const lines = [
    `<b>${escapeHtml(resolveText('help.title', { brand: brand.name }, cfg))}</b>`,
    `Prefixes: ${prefixes.map((p) => `<code>${escapeHtml(p)}</code>`).join(' ')} • Slash: <code>/command</code>`,
    `Page ${safePage}/${totalPages} • ${all.length} enabled commands${filterCategory ? ` in ${escapeHtml(filterCategory)}` : ''}`,
    '',
  ];

  for (const m of slice) {
    const renamedNote = m.hasCustomName ? ` <i>(${escapeHtml(m.canonicalName)})</i>` : '';
    const aliasNote = m.aliases.length ? `\n   aliases: ${m.aliases.slice(0, 6).map((a) => `<code>${escapeHtml(a)}</code>`).join(', ')}` : '';
    lines.push(
      `• <code>/${escapeHtml(m.primaryName)}</code> or <code>${escapeHtml(prefixes[0])}${escapeHtml(m.primaryName)}</code>${renamedNote} — ${escapeHtml(m.description)}${aliasNote}`,
    );
  }

  const rows = [];
  if (totalPages > 1) {
    const prevPage = safePage > 1 ? safePage - 1 : totalPages;
    const nextPage = safePage < totalPages ? safePage + 1 : 1;
    rows.push([
      { text: '⬅️ Prev', callback_data: `${TG_HELP_CB_PREFIX}${prevPage}` },
      { text: `${safePage}/${totalPages}`, callback_data: `${TG_HELP_CB_PREFIX}${safePage}` },
      { text: 'Next ➡️', callback_data: `${TG_HELP_CB_PREFIX}${nextPage}` },
    ]);
  }

  // Category quick filters (2 rows max)
  const categories = [...new Set([...descriptors.values()].map((d) => d.category || 'Core'))].sort();
  const catRow = [{ text: filterCategory ? 'All Categories' : '• All Categories', callback_data: `${TG_HELP_CB_PREFIX}all:1` }];
  rows.push(catRow);
  for (let i = 0; i < categories.length && i < 8; i++) {
    const cat = categories[i];
    const isSel = filterCategory && filterCategory.toLowerCase() === cat.toLowerCase();
    catRow.push({
      text: `${isSel ? '• ' : ''}${cat}`.slice(0, 24),
      callback_data: cleanCallbackData(`${TG_HELP_CB_PREFIX}cat:${encodeURIComponent(cat).slice(0, 30)}:1`) || `${TG_HELP_CB_PREFIX}1`,
    });
  }

  return {
    text: lines.join('\n'),
    payload: { reply_markup: { inline_keyboard: rows } },
  };
}

export async function handleTelegramHelpCallback(ctx, session, commandsSource) {
  const rawData = ctx.callbackQuery?.data || '';
  if (!rawData.startsWith(TG_HELP_CB_PREFIX)) return false;
  await ctx.answerCallbackQuery().catch(() => {});

  const rest = rawData.slice(TG_HELP_CB_PREFIX.length);
  let page = 1;
  let filterCategory = null;
  if (rest.startsWith('cat:')) {
    const m = rest.match(/^cat:([^:]+):(\d+)$/);
    if (m) {
      filterCategory = decodeURIComponent(m[1]);
      page = Number(m[2]) || 1;
    }
  } else if (rest.startsWith('all:')) {
    page = Number(rest.slice(4)) || 1;
  } else if (/^\d+$/.test(rest)) {
    page = Number(rest);
  }

  const help = renderTelegramHelp(page, session, commandsSource, filterCategory);
  await safeEditTelegram(ctx, help.text, { rawHtml: true, ...help.payload });
  return true;
}

export { pendingPrompts as __pendingPromptsForTests };
