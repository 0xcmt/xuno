import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getScopeConfig,
  saveScopeConfig,
  updateScopeConfig,
  setScopePrefixes,
  addScopePrefix,
  removeScopePrefix,
  setScopeText,
  resetScopeText,
  updateScopeBranding,
  updateScopeCommand,
  resetScopeCommand,
  setScopeCategoryEnabled,
  exportScopeConfigSnapshot,
  normalizeScopeConfig,
  normalizePlatform,
  getScopeConfigHistory,
} from '../core/scopeConfig.js';
import { getTextCatalog, getTextCategories, resolveText } from '../core/textCatalog.js';
import { getBrandingForConfig } from '../core/branding.js';
import { getPrefixesForConfig } from '../core/prefixes.js';
import { COMMAND_PERMISSION_LEVELS, DEFAULT_TEXTS, BRAND_NAME } from '../core/defaults.js';
import {
  normalizeCommandsSource,
  getEffectiveCommandMeta,
  validateCommandOverridePatch,
  resolveCanonicalCommand,
} from '../core/commandConfig.js';
import { logger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');

let cachedDocFiles = null;
let cachedFallbackDiscordCommands = null;

async function readDoc(fileName) {
  if (!cachedDocFiles) cachedDocFiles = new Map();
  if (cachedDocFiles.has(fileName)) return cachedDocFiles.get(fileName);
  const content = await fs.readFile(path.join(ROOT_DIR, fileName), 'utf8');
  cachedDocFiles.set(fileName, content);
  return content;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function markdownToHtml(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  const inline = (text) => escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\[(.+?)\]\((.+?)\)/g, (_, label, href) => {
      const safeHref = /^(https?:\/\/|\.\/|\/)/i.test(href) ? href : '#';
      return `<a href="${escapeHtml(safeHref)}">${label}</a>`;
    });

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('# ')) { closeList(); out.push(`<h1>${inline(trimmed.slice(2))}</h1>`); }
    else if (trimmed.startsWith('## ')) { closeList(); out.push(`<h2>${inline(trimmed.slice(3))}</h2>`); }
    else if (trimmed.startsWith('### ')) { closeList(); out.push(`<h3>${inline(trimmed.slice(4))}</h3>`); }
    else if (trimmed.startsWith('- ')) { if (!inList) { out.push('<ul>'); inList = true; } out.push(`<li>${inline(trimmed.slice(2))}</li>`); }
    else if (trimmed === '' || /^---+$/.test(trimmed)) { closeList(); }
    else if (trimmed.startsWith('_') && trimmed.endsWith('_')) { closeList(); out.push(`<p class="muted">${inline(trimmed.slice(1, -1))}</p>`); }
    else { closeList(); out.push(`<p>${inline(trimmed)}</p>`); }
  }
  closeList();
  return out.join('\n');
}

function renderDocPage(title, markdown) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Xuto</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0f1117;color:#e6e8ef;max-width:820px;margin:0 auto;padding:32px 20px;line-height:1.6}
h1{color:#fff;border-bottom:2px solid #5865F2;padding-bottom:10px}h2{color:#c9d1ff;margin-top:28px}
a{color:#8ab4ff;text-decoration:none}a:hover{text-decoration:underline}
code{background:#1b1f2a;padding:2px 6px;border-radius:4px;color:#a5d6ff}
.muted{color:#9aa3b2;font-size:0.92rem}
.nav{margin-bottom:24px;font-size:0.95rem}
</style></head><body>
<div class="nav"><a href="/">← Home</a> &nbsp;|&nbsp; <a href="/privacy">Privacy Policy</a> &nbsp;|&nbsp; <a href="/terms">Terms of Service</a> &nbsp;|&nbsp; <a href="/dashboard">Dashboard</a></div>
${markdownToHtml(markdown)}
</body></html>`;
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

async function loadFallbackDiscordCommands() {
  if (cachedFallbackDiscordCommands) return cachedFallbackDiscordCommands;
  const commandsDir = path.join(ROOT_DIR, 'src/commands');
  const dirs = await fs.readdir(commandsDir, { withFileTypes: true });
  const list = [];
  for (const entry of dirs) {
    if (!entry.isDirectory() || entry.name === 'modules') continue;
    const catDir = path.join(commandsDir, entry.name);
    const files = (await fs.readdir(catDir)).filter((f) => f.endsWith('.js'));
    for (const file of files) {
      try {
        const mod = await import(path.join(catDir, file));
        if (mod?.default?.data && mod?.default?.execute) list.push(mod.default);
      } catch {
        // skip modules with heavy optional side effects on load
      }
    }
  }
  cachedFallbackDiscordCommands = list;
  return list;
}

function errorStatus(error) {
  const t = error?.type;
  if (t === 'VALIDATION' || error?.context?.errorCode === 'VALIDATION_FAILED') return 400;
  if (t === 'PERMISSION') return 403;
  return 500;
}

export function createDashboardRouter(options = {}) {
  const router = express.Router();
  const getAdminKey = options.getAdminKey || (() => process.env.DASHBOARD_ADMIN_KEY || '');
  const getDiscordClient = options.getDiscordClient || (() => null);
  const getTelegramInfo = options.getTelegramInfo || (() => null);
  const getTelegramBot = options.getTelegramBot || (() => null);

  const getCommandsSource = options.getCommandsSource || (async (platform) => {
    if (platform === 'telegram') {
      const mod = await import('../platforms/telegram/commands.js');
      return mod.TELEGRAM_COMMANDS;
    }
    const dc = getDiscordClient();
    if (dc?.commands?.size) return dc.commands;
    return loadFallbackDiscordCommands();
  });

  // JSON body parsing for this router (bounded size)
  router.use(express.json({ limit: '512kb' }));

  // ---------- Public endpoints (no key needed) ----------

  router.get('/privacy', async (req, res) => {
    try {
      const md = await readDoc('PP.md');
      if (req.query.format === 'md' || (req.headers.accept || '').includes('text/markdown')) {
        return res.type('text/markdown; charset=utf-8').send(md);
      }
      return res.type('html').send(renderDocPage('Privacy Policy', md));
    } catch (err) {
      return res.status(500).send('Privacy policy file unavailable.');
    }
  });

  router.get('/terms', async (req, res) => {
    try {
      const md = await readDoc('TOS.md');
      if (req.query.format === 'md' || (req.headers.accept || '').includes('text/markdown')) {
        return res.type('text/markdown; charset=utf-8').send(md);
      }
      return res.type('html').send(renderDocPage('Terms of Service', md));
    } catch (err) {
      return res.status(500).send('Terms of service file unavailable.');
    }
  });

  router.get('/dashboard', (req, res) => {
    res.type('html').send(renderDashboardHtml());
  });

  router.get('/api/public/catalog', (req, res) => {
    res.json({
      brand: BRAND_NAME,
      texts: DEFAULT_TEXTS,
      categories: getTextCategories(),
      permissionLevels: COMMAND_PERMISSION_LEVELS,
      docs: { privacy: '/privacy', terms: '/terms' },
      support: process.env.SUPPORT_URL || null,
    });
  });

  // ---------- Authenticated API ----------

  router.use('/api/admin', (req, res, next) => {
    const expected = getAdminKey();
    if (!expected) {
      return res.status(503).json({
        error: 'Dashboard API is disabled because DASHBOARD_ADMIN_KEY is not configured on the server.',
        code: 'ADMIN_KEY_NOT_CONFIGURED',
      });
    }
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const keyHeader = String(req.headers['x-admin-key'] || '');
    const supplied = bearer || keyHeader;
    if (!supplied || !safeEqual(supplied, expected)) {
      return res.status(401).json({ error: 'Invalid or missing admin API key.', code: 'UNAUTHORIZED' });
    }
    next();
  });

  router.get('/api/admin/status', (req, res) => {
    const dc = getDiscordClient();
    res.json({
      brand: 'Xuto',
      platforms: {
        discord: { active: Boolean(dc?.isReady?.()), guilds: dc?.guilds?.cache?.size || 0, commands: dc?.commands?.size || 0 },
        telegram: { active: Boolean(getTelegramInfo()?.active), chatsCached: getTelegramInfo()?.chats || 0 },
      },
      docs: { privacy: '/privacy', terms: '/terms' },
      permissionLevels: COMMAND_PERMISSION_LEVELS,
    });
  });

  router.get('/api/admin/scopes', async (req, res) => {
    try {
      const platform = normalizePlatform(req.query.platform || 'discord');
      const scopes = new Map();

      if (platform === 'discord') {
        const dc = getDiscordClient();
        if (dc?.guilds?.cache) {
          for (const [id, guild] of dc.guilds.cache) {
            scopes.set(String(id), { platform, scopeId: String(id), label: guild.name || String(id), members: guild.memberCount });
          }
        }
      }

      // Also list scopes persisted in database
      try {
        const { db } = await import('../utils/database/wrapper.js');
        if (!db.initialized) await db.initialize();
        const prefix = platform === 'telegram' ? 'guild:tg_' : 'guild:';
        const keys = await db.list(prefix);
        for (const key of Array.isArray(keys) ? keys : []) {
          const m = String(typeof key === 'string' ? key : key?.key || '').match(/^guild:([^:]+):config$/);
          if (!m) continue;
          let rawId = m[1];
          if (platform === 'telegram' && rawId.startsWith('tg_')) rawId = rawId.slice(3);
          if (platform === 'telegram' && !rawId.startsWith('-')) continue;
          if (!scopes.has(rawId)) scopes.set(rawId, { platform, scopeId: rawId, label: rawId });
        }
      } catch (err) {
        logger.debug('Could not list persisted scope keys:', err.message);
      }

      res.json({ scopes: [...scopes.values()] });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/admin/config/:platform/:scopeId', async (req, res) => {
    try {
      const { platform, scopeId } = req.params;
      const config = await getScopeConfig(platform, scopeId, { fresh: true });
      res.json({
        platform: normalizePlatform(platform),
        scopeId: String(scopeId),
        config,
        effective: {
          prefixes: getPrefixesForConfig(config),
          branding: getBrandingForConfig(config),
        },
      });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message, details: err.context?.issues || err.context?.errors });
    }
  });

  const ALLOWED_PATCH_KEYS = new Set([
    'prefix', 'prefixes', 'texts', 'branding', 'commandOverrides', 'disabledCommands', 'disabledCategories',
    'modRole', 'adminRole', 'welcomeChannel', 'welcomeMessage', 'goodbyeMessage', 'welcomeEnabled',
    'goodbyeEnabled', 'leveling', 'levelingEnabled', 'verification', 'logging', 'autoRole', 'logChannelId',
  ]);

  async function applyConfigPatch(platform, scopeId, rawBody, headers = {}) {
    const commandsSource = await getCommandsSource(normalizePlatform(platform));
    const body = rawBody?.patch && typeof rawBody.patch === 'object' ? rawBody.patch : (rawBody || {});
    const actorId = String(headers['x-actor-id'] || 'web_dashboard');

    if (body.prefix !== undefined || body.prefixes !== undefined) {
      const primary = body.prefix;
      const additional = body.prefixes !== undefined
        ? (Array.isArray(body.prefixes) ? body.prefixes : String(body.prefixes).split(',').map((s) => s.trim()).filter(Boolean))
        : null;
      await setScopePrefixes(platform, scopeId, { primary, additional }, { actorId, source: 'web' });
    }
    if (body.branding !== undefined) {
      await updateScopeBranding(platform, scopeId, body.branding || {}, { actorId, source: 'web' });
    }
    if (body.texts && typeof body.texts === 'object') {
      for (const [k, v] of Object.entries(body.texts)) {
        if (v === null) await resetScopeText(platform, scopeId, k, { actorId, source: 'web' });
        else await setScopeText(platform, scopeId, k, String(v), { actorId, source: 'web' });
      }
    }
    if (body.commandOverrides && typeof body.commandOverrides === 'object') {
      for (const [cmdName, ov] of Object.entries(body.commandOverrides)) {
        if (ov === null) await resetScopeCommand(platform, scopeId, cmdName, commandsSource, { actorId, source: 'web' });
        else await updateScopeCommand(platform, scopeId, cmdName, ov, commandsSource, { actorId, source: 'web' });
      }
    }

    const rest = {};
    for (const [k, v] of Object.entries(body)) {
      if (!ALLOWED_PATCH_KEYS.has(k)) continue;
      if (['prefix', 'prefixes', 'branding', 'texts', 'commandOverrides'].includes(k)) continue;
      rest[k] = v;
    }
    if (Object.keys(rest).length > 0) {
      await updateScopeConfig(platform, scopeId, rest, { actorId, source: 'web', section: 'config_patch' });
    }

    const config = await getScopeConfig(platform, scopeId, { fresh: true });
    return { ok: true, config, effective: { prefixes: getPrefixesForConfig(config), branding: getBrandingForConfig(config) } };
  }

  router.patch('/api/admin/config/:platform/:scopeId', async (req, res) => {
    try {
      const result = await applyConfigPatch(req.params.platform, req.params.scopeId, req.body, req.headers);
      res.json(result);
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message, details: err.context?.issues || err.context?.errors || null });
    }
  });

  router.post('/api/admin/config/:platform/:scopeId/reset', async (req, res) => {
    try {
      const { platform, scopeId } = req.params;
      const section = req.body?.section || 'all';
      const current = await getScopeConfig(platform, scopeId, { fresh: true });
      const meta = { actorId: String(req.headers['x-actor-id'] || 'web_dashboard'), source: 'web', section: `reset_${section}` };
      let next = { ...current };
      if (section === 'all') next = normalizeScopeConfig({});
      else if (section === 'prefixes') { next.prefix = process.env.COMMAND_PREFIX || process.env.BOT_PREFIX || '!'; next.prefixes = []; }
      else if (section === 'branding') next.branding = {};
      else if (section === 'texts') next.texts = {};
      else if (section === 'commands') { next.commandOverrides = {}; next.disabledCommands = {}; next.disabledCategories = {}; }
      else if (section === 'welcome') { next.welcomeMessage = null; next.goodbyeMessage = null; next.welcomeEnabled = true; next.goodbyeEnabled = true; next.welcomeChannel = null; }
      else return res.status(400).json({ error: 'Unknown reset section.' });

      // Remove deleted welcome keys cleanly
      if (next.welcomeMessage === null) delete next.welcomeMessage;
      if (next.goodbyeMessage === null) delete next.goodbyeMessage;

      const saved = await saveScopeConfig(platform, scopeId, next, meta);
      res.json({ ok: true, config: saved });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message, details: err.context?.issues });
    }
  });

  router.get('/api/admin/config/:platform/:scopeId/export', async (req, res) => {
    const config = await getScopeConfig(req.params.platform, req.params.scopeId, { fresh: true });
    res.json(exportScopeConfigSnapshot(config));
  });

  router.post('/api/admin/config/:platform/:scopeId/import', async (req, res) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ error: 'Request body must be a JSON config object.' });
      }
      const patch = req.body.config && typeof req.body.config === 'object' ? req.body.config : req.body;
      const result = await applyConfigPatch(req.params.platform, req.params.scopeId, patch, req.headers);
      res.json(result);
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message, details: err.context?.issues || err.context?.errors || null });
    }
  });

  router.get('/api/admin/config/:platform/:scopeId/history', (req, res) => {
    res.json({ history: getScopeConfigHistory(req.params.platform, req.params.scopeId, 50) });
  });

  // Texts endpoints
  router.get('/api/admin/texts/:platform/:scopeId', async (req, res) => {
    try {
      const config = await getScopeConfig(req.params.platform, req.params.scopeId, { fresh: true });
      const entries = getTextCatalog(config, {
        category: req.query.category && req.query.category !== 'all' ? String(req.query.category) : null,
        query: req.query.q || null,
      });
      // Include any custom keys that aren't in DEFAULT_TEXTS
      const customOnly = Object.entries(config.texts || {})
        .filter(([k]) => !Object.prototype.hasOwnProperty.call(DEFAULT_TEXTS, k))
        .map(([key, value]) => ({ key, category: key.split('.')[0], default: '', value, customized: true, placeholders: [] }));
      res.json({ entries: [...entries, ...customOnly], categories: getTextCategories() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.put('/api/admin/texts/:platform/:scopeId', async (req, res) => {
    try {
      const { key, value } = req.body || {};
      await setScopeText(req.params.platform, req.params.scopeId, String(key || ''), String(value ?? ''), { source: 'web' });
      res.json({ ok: true, key, value });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  router.delete('/api/admin/texts/:platform/:scopeId/:key', async (req, res) => {
    try {
      await resetScopeText(req.params.platform, req.params.scopeId, req.params.key, { source: 'web' });
      res.json({ ok: true, key: req.params.key });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  // Branding endpoints
  router.get('/api/admin/branding/:platform/:scopeId', async (req, res) => {
    const config = await getScopeConfig(req.params.platform, req.params.scopeId, { fresh: true });
    res.json({ branding: getBrandingForConfig(config) });
  });

  router.patch('/api/admin/branding/:platform/:scopeId', async (req, res) => {
    try {
      const config = await updateScopeBranding(req.params.platform, req.params.scopeId, req.body || {}, { source: 'web' });
      res.json({ ok: true, branding: getBrandingForConfig(config) });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  router.delete('/api/admin/branding/:platform/:scopeId', async (req, res) => {
    try {
      const current = await getScopeConfig(req.params.platform, req.params.scopeId, { fresh: true });
      const config = await saveScopeConfig(req.params.platform, req.params.scopeId, { ...current, branding: {} }, { source: 'web', section: 'branding_reset' });
      res.json({ ok: true, branding: getBrandingForConfig(config) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Prefix endpoints
  router.get('/api/admin/prefixes/:platform/:scopeId', async (req, res) => {
    const config = await getScopeConfig(req.params.platform, req.params.scopeId, { fresh: true });
    const all = getPrefixesForConfig(config);
    res.json({ primary: all[0], additional: all.slice(1), all });
  });

  router.put('/api/admin/prefixes/:platform/:scopeId', async (req, res) => {
    try {
      const { primary, additional } = req.body || {};
      const config = await setScopePrefixes(req.params.platform, req.params.scopeId, { primary, additional }, { source: 'web' });
      const all = getPrefixesForConfig(config);
      res.json({ ok: true, primary: all[0], additional: all.slice(1), all });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  router.post('/api/admin/prefixes/:platform/:scopeId', async (req, res) => {
    try {
      const config = await addScopePrefix(req.params.platform, req.params.scopeId, req.body?.prefix, { source: 'web' });
      const all = getPrefixesForConfig(config);
      res.json({ ok: true, primary: all[0], additional: all.slice(1), all });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  router.delete('/api/admin/prefixes/:platform/:scopeId', async (req, res) => {
    try {
      const prefix = req.query.prefix || req.body?.prefix;
      const config = await removeScopePrefix(req.params.platform, req.params.scopeId, prefix, { source: 'web' });
      const all = getPrefixesForConfig(config);
      res.json({ ok: true, primary: all[0], additional: all.slice(1), all });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  // Command endpoints
  router.get('/api/admin/commands/:platform/:scopeId', async (req, res) => {
    try {
      const p = normalizePlatform(req.params.platform);
      const config = await getScopeConfig(p, req.params.scopeId, { fresh: true });
      const commandsSource = await getCommandsSource(p);
      const descriptors = normalizeCommandsSource(commandsSource);
      const commands = [...descriptors.keys()].map((canonical) => {
        const m = getEffectiveCommandMeta(canonical, commandsSource, config);
        return {
          canonicalName: canonical,
          primaryName: m.primaryName,
          name: m.override.name || null,
          enabled: m.enabled,
          category: m.category,
          description: m.description,
          defaultDescription: descriptors.get(canonical)?.description || '',
          aliases: m.aliases,
          overrideAliases: m.override.aliases,
          invocableNames: m.invocableNames,
          cooldown: m.override.cooldown,
          effectiveCooldown: m.cooldown,
          permissionLevel: m.override.permissionLevel,
          effectivePermissionLevel: m.permissionLevel,
          allowedUsers: m.override.allowedUsers,
          blockedUsers: m.override.blockedUsers,
          disableOriginalName: m.override.disableOriginalName,
        };
      });
      res.json({ commands, permissionLevels: COMMAND_PERMISSION_LEVELS });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.patch('/api/admin/commands/:platform/:scopeId/:commandName', async (req, res) => {
    try {
      const p = normalizePlatform(req.params.platform);
      const commandsSource = await getCommandsSource(p);
      const result = await updateScopeCommand(p, req.params.scopeId, req.params.commandName, req.body || {}, commandsSource, { source: 'web' });
      const m = getEffectiveCommandMeta(result.canonicalName, commandsSource, result.config);
      res.json({
        ok: true,
        canonicalName: result.canonicalName,
        override: result.override,
        effective: { primaryName: m.primaryName, enabled: m.enabled, aliases: m.aliases, invocableNames: m.invocableNames },
      });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message, details: err.context?.errors || err.context?.issues || null });
    }
  });

  router.delete('/api/admin/commands/:platform/:scopeId/:commandName', async (req, res) => {
    try {
      const p = normalizePlatform(req.params.platform);
      const commandsSource = await getCommandsSource(p);
      const config = await resetScopeCommand(p, req.params.scopeId, req.params.commandName, commandsSource, { source: 'web' });
      res.json({ ok: true, config });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  router.post('/api/admin/commands/:platform/:scopeId/category', async (req, res) => {
    try {
      const { category, enabled } = req.body || {};
      if (!category || typeof enabled !== 'boolean') {
        return res.status(400).json({ error: '`category` (string) and `enabled` (boolean) are required.' });
      }
      const config = await setScopeCategoryEnabled(req.params.platform, req.params.scopeId, category, enabled, { source: 'web' });
      res.json({ ok: true, disabledCategories: config.disabledCategories });
    } catch (err) {
      res.status(errorStatus(err)).json({ error: err.userMessage || err.message });
    }
  });

  // Telegram native /command menu sync trigger (BotFather setMyCommands)
  router.post('/api/admin/telegram/menu/sync', async (req, res) => {
    try {
      const bot = getTelegramBot();
      if (!bot?.api?.setMyCommands) return res.status(409).json({ error: 'Telegram bot is not connected.' });
      const scopeId = req.body?.scopeId ? String(req.body.scopeId) : null;
      const mod = await import('../platforms/telegram/router.js');
      let config = {};
      if (scopeId) config = await getScopeConfig('telegram', scopeId, { fresh: true });
      else config = { commandOverrides: {} };
      const result = await mod.syncTelegramBotCommands(bot, null, { chatId: scopeId, config });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Discord slash override sync trigger
  router.post('/api/admin/slash/:scopeId/sync', async (req, res) => {
    try {
      const dc = getDiscordClient();
      if (!dc?.isReady?.()) return res.status(409).json({ error: 'Discord client is not connected.' });
      const { syncGuildSlashCommands } = await import('../handlers/loaders/commandLoader.js');
      const result = await syncGuildSlashCommands(dc, req.params.scopeId);
      res.json({ ok: true, count: result.count, stats: result.stats });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.delete('/api/admin/slash/:scopeId', async (req, res) => {
    try {
      const dc = getDiscordClient();
      if (!dc?.isReady?.()) return res.status(409).json({ error: 'Discord client is not connected.' });
      const { clearGuildSlashCommands } = await import('../handlers/loaders/commandLoader.js');
      await clearGuildSlashCommands(dc, req.params.scopeId);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

function renderDashboardHtml() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Xuto — Web Control Center</title>
<style>
:root{--bg:#0e1016;--panel:#171b26;--panel2:#1f2533;--border:#2b3346;--text:#e8ebf3;--muted:#99a3b8;--accent:#5865F2;--green:#2ecc71;--red:#e74c3c;--amber:#f39c12}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--text);font-size:14px}
header{background:var(--panel);border-bottom:1px solid var(--border);padding:14px 20px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between}
.brand{font-weight:700;font-size:18px;color:#fff}.brand span{color:var(--accent)}
.conn{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
input,select,textarea{background:var(--panel2);border:1px solid var(--border);color:var(--text);padding:8px 10px;border-radius:6px;font-family:inherit;font-size:13px}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent)}
button{background:var(--accent);color:#fff;border:none;padding:8px 13px;border-radius:6px;cursor:pointer;font-weight:600;font-size:13px}
button:hover{filter:brightness(1.12)}button.secondary{background:var(--panel2);border:1px solid var(--border);color:var(--text)}
button.danger{background:var(--red)}button.success{background:var(--green);color:#062312}
nav.tabs{display:flex;flex-wrap:wrap;gap:6px;padding:12px 20px;background:var(--panel);border-bottom:1px solid var(--border)}
nav.tabs button{background:transparent;color:var(--muted);border:1px solid transparent}
nav.tabs button.active{background:var(--panel2);color:#fff;border-color:var(--accent)}
main{padding:20px;max-width:1280px;margin:0 auto}
.card{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:18px;margin-bottom:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px}
label{display:block;color:var(--muted);font-size:12px;margin-bottom:5px}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.muted{color:var(--muted)}.small{font-size:12px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--border);vertical-align:middle}
th{color:var(--muted);font-weight:600;font-size:12px}
code{background:var(--panel2);padding:2px 6px;border-radius:4px;color:#a5c8ff;font-size:12px}
.pill{padding:2px 8px;border-radius:999px;font-size:11px;background:var(--panel2);border:1px solid var(--border)}
.pill.on{color:var(--green);border-color:var(--green)}.pill.off{color:var(--red);border-color:var(--red)}
textarea.full{width:100%;min-height:80px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
#toast{position:fixed;bottom:20px;right:20px;max-width:440px;z-index:99;display:flex;flex-direction:column;gap:8px}
.toast{background:#232a3a;border-left:4px solid var(--green);padding:12px 16px;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.4);white-space:pre-wrap}
.toast.err{border-left-color:var(--red)}
a{color:#8ab4ff}
input[type="color"]{padding:2px;height:38px;width:52px;cursor:pointer}
</style></head><body>
<header>
  <div class="brand"><span>Xuto</span> Web Control Center <span class="muted small" id="statusLine"></span></div>
  <div class="conn">
    <select id="platform"><option value="discord">Discord</option><option value="telegram">Telegram</option></select>
    <input id="scopeId" placeholder="Server / Chat ID" list="scopeList" style="width:190px">
    <datalist id="scopeList"></datalist>
    <input id="adminKey" type="password" placeholder="DASHBOARD_ADMIN_KEY" style="width:210px">
    <button class="secondary" id="connectBtn">Connect / Load</button>
  </div>
</header>
<nav class="tabs" id="tabs">
  <button data-tab="overview" class="active">Overview &amp; Branding</button>
  <button data-tab="prefixes">Prefixes</button>
  <button data-tab="commands">Commands</button>
  <button data-tab="texts">Texts &amp; Messages</button>
  <button data-tab="welcome">Welcome &amp; Features</button>
  <button data-tab="backup">JSON &amp; Backup</button>
  <button onclick="window.open('/privacy','_blank')">Privacy</button>
  <button onclick="window.open('/terms','_blank')">Terms</button>
</nav>
<main id="content"><div class="card muted">Enter a Scope ID (Discord server ID or Telegram chat ID) and your <code>DASHBOARD_ADMIN_KEY</code>, then click <b>Connect / Load</b>.<br><br>Useful IDs: on Discord enable Developer Mode → right-click server → Copy Server ID. On Telegram, forward a message to an ID bot or use your chat's numeric ID (groups usually start with <code>-100...</code>).</div></main>
<div id="toast"></div>
<script>
let currentTab = 'overview';
let state = { config: null, commands: [], texts: [], categories: [], cmdFilter: '', cmdCat: 'all', textFilter: '', textCat: 'all' };
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const keySaved = localStorage.getItem('xuto_admin_key');
if (keySaved) $('adminKey').value = keySaved;

function toast(msg, isErr = false) {
  const el = document.createElement('div');
  el.className = 'toast' + (isErr ? ' err' : '');
  el.textContent = msg;
  $('toast').appendChild(el);
  setTimeout(() => el.remove(), 5500);
}

async function api(path, opts = {}) {
  const key = $('adminKey').value.trim();
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + key,
      ...(opts.headers || {})
    }
  });
  let data;
  try { data = await res.json(); } catch { data = { error: 'Non-JSON response' }; }
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status) + (data.details ? '\\n' + JSON.stringify(data.details, null, 2) : ''));
  return data;
}

function ctx() {
  return { p: $('platform').value, s: $('scopeId').value.trim() };
}

async function loadAll() {
  const { p, s } = ctx();
  if (!s) return toast('Please enter a Scope ID (server or chat ID).', true);
  if (!$('adminKey').value.trim()) return toast('Please enter DASHBOARD_ADMIN_KEY.', true);
  try {
    localStorage.setItem('xuto_admin_key', $('adminKey').value.trim());
    const cfg = await api('/api/admin/config/' + p + '/' + encodeURIComponent(s));
    state.config = cfg.config;
    const [cmds, texts, scopes] = await Promise.all([
      api('/api/admin/commands/' + p + '/' + encodeURIComponent(s)),
      api('/api/admin/texts/' + p + '/' + encodeURIComponent(s)),
      api('/api/admin/scopes?platform=' + p).catch(() => ({ scopes: [] }))
    ]);
    state.commands = cmds.commands;
    state.permissionLevels = cmds.permissionLevels;
    state.texts = texts.entries;
    state.categories = texts.categories;
    $('scopeList').innerHTML = (scopes.scopes || []).map(x => '<option value="' + esc(x.scopeId) + '">' + esc(x.label) + '</option>').join('');
    render();
  } catch (e) {
    toast('Load failed: ' + e.message, true);
  }
}

function render() {
  document.querySelectorAll('#tabs button[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === currentTab));
  const el = $('content');
  if (!state.config) return;
  const c = state.config;
  const b = Object.assign({ name: 'Xuto', footerText: 'Xuto', showFooter: true, stripEmojis: true, colors: {} }, c.branding || {});
  b.colors = Object.assign({ primary: '#5865F2', secondary: '#2B2D31', success: '#2ECC71', error: '#E74C3C', warning: '#F39C12', info: '#3498DB' }, b.colors || {});

  if (currentTab === 'overview') {
    el.innerHTML = '<div class="card"><h2>Branding &amp; Colors</h2><div class="grid">' +
      field('Brand Name', '<input id="b_name" value="' + esc(b.name || '') + '">') +
      field('Footer Text', '<input id="b_footer" value="' + esc(b.footerText || '') + '">') +
      field('Thumbnail URL', '<input id="b_thumb" placeholder="https://..." value="' + esc(b.thumbnail || '') + '">') +
      field('Footer Icon URL', '<input id="b_ficon" placeholder="https://..." value="' + esc(b.footerIcon || '') + '">') +
      '</div><div class="row" style="margin-top:12px">' +
      '<label style="margin:0"><input type="checkbox" id="b_show" ' + (b.showFooter !== false ? 'checked' : '') + '> Show footer</label>' +
      '<label style="margin:0"><input type="checkbox" id="b_strip" ' + (b.stripEmojis !== false ? 'checked' : '') + '> Strip emojis in embeds</label>' +
      '</div><h3>Colors</h3><div class="grid">' +
      ['primary','secondary','success','error','warning','info'].map(k =>
        '<div><label>' + k + '</label><div class="row"><input type="color" id="col_' + k + '" value="' + esc(b.colors[k]) + '"><input id="hex_' + k + '" value="' + esc(b.colors[k]) + '" style="width:100px"></div></div>'
      ).join('') +
      '</div><div class="row" style="margin-top:16px"><button onclick="saveBranding()">Save Branding</button><button class="danger" onclick="resetSection(\\'branding\\')">Reset Branding</button></div></div>' +
      '<div class="card"><h3>Sync Discord Slash Names</h3><p class="muted small">Publishes custom names/aliases from command overrides as instant guild slash commands on Discord.</p><button class="secondary" onclick="syncSlash()">Sync Slash Commands Now</button></div>';
  } else if (currentTab === 'prefixes') {
    const additional = Array.isArray(c.prefixes) ? c.prefixes.join(', ') : '';
    el.innerHTML = '<div class="card"><h2>Prefixes</h2><p class="muted">Supports multiple prefixes simultaneously (up to 10). Primary prefix cannot be removed without setting a new one.</p><div class="grid">' +
      field('Primary Prefix', '<input id="p_main" value="' + esc(c.prefix || '!') + '">') +
      field('Additional Prefixes (comma-separated)', '<input id="p_extra" value="' + esc(additional) + '" placeholder="?, .">') +
      '</div><div class="row" style="margin-top:14px"><button onclick="savePrefixes()">Save Prefixes</button><button class="danger" onclick="resetSection(\\'prefixes\\')">Reset Prefixes</button></div></div>';
  } else if (currentTab === 'commands') {
    const cats = [...new Set(state.commands.map(x => x.category))].sort();
    const q = state.cmdFilter.toLowerCase();
    const filtered = state.commands.filter(x =>
      (state.cmdCat === 'all' || x.category === state.cmdCat) &&
      (!q || x.canonicalName.includes(q) || x.primaryName.includes(q) || (x.description||'').toLowerCase().includes(q))
    );
    el.innerHTML = '<div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Commands (' + filtered.length + ')</h2><div class="row">' +
      '<select onchange="state.cmdCat=this.value;render()"><option value="all">All categories</option>' + cats.map(x => '<option value="' + esc(x) + '" ' + (state.cmdCat===x?'selected':'') + '>' + esc(x) + '</option>').join('') + '</select>' +
      '<input placeholder="Search..." value="' + esc(state.cmdFilter) + '" oninput="state.cmdFilter=this.value;render()">' +
      '</div></div>' +
      '<p class="muted small">Rename, set aliases, toggle enabled, cooldown, access level, and allowed/blocked users. Protected commands (<code>cmds</code>, <code>rc</code>, <code>dashboard</code>) cannot be disabled.</p>' +
      '<div style="overflow-x:auto"><table><thead><tr><th>On</th><th>Command</th><th>Custom Name</th><th>Aliases</th><th>Access</th><th>Cooldown(s)</th><th>Actions</th></tr></thead><tbody>' +
      filtered.slice(0, 100).map(x => {
        const i = 'cmd_' + x.canonicalName;
        return '<tr><td><input type="checkbox" id="' + i + '_on" ' + (x.enabled ? 'checked' : '') + '></td>' +
          '<td><b>' + esc(x.primaryName) + '</b><br><span class="muted small">' + esc(x.canonicalName) + ' · ' + esc(x.category) + '</span></td>' +
          '<td><input id="' + i + '_name" style="width:120px" value="' + esc(x.name || '') + '" placeholder="' + esc(x.canonicalName) + '"></td>' +
          '<td><input id="' + i + '_al" style="width:140px" value="' + esc((x.overrideAliases||[]).join(', ')) + '" placeholder="a, b"></td>' +
          '<td><select id="' + i + '_lvl">' + (state.permissionLevels||['default','everyone','moderator','admin','owner']).map(l => '<option value="' + l + '" ' + (x.permissionLevel===l?'selected':'') + '>' + l + '</option>').join('') + '</select></td>' +
          '<td><input id="' + i + '_cd" type="number" min="0" max="3600" style="width:80px" value="' + (x.cooldown ?? '') + '" placeholder="def"></td>' +
          '<td><div class="row"><button onclick="saveCmd(\\'' + esc(x.canonicalName) + '\\')">Save</button><button class="secondary" onclick="moreCmd(\\'' + esc(x.canonicalName) + '\\')">Users…</button><button class="secondary" onclick="resetCmd(\\'' + esc(x.canonicalName) + '\\')">Reset</button></div></td></tr>';
      }).join('') + '</tbody></table></div></div>';
  } else if (currentTab === 'texts') {
    const q = state.textFilter.toLowerCase();
    const filtered = state.texts.filter(t =>
      (state.textCat === 'all' || t.category === state.textCat) &&
      (!q || t.key.toLowerCase().includes(q) || String(t.value).toLowerCase().includes(q))
    );
    el.innerHTML = '<div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Texts &amp; Messages</h2><div class="row">' +
      '<select onchange="state.textCat=this.value;render()"><option value="all">All groups</option>' + state.categories.map(x => '<option value="' + esc(x) + '" ' + (state.textCat===x?'selected':'') + '>' + esc(x) + '</option>').join('') + '</select>' +
      '<input placeholder="Search keys or text..." value="' + esc(state.textFilter) + '" oninput="state.textFilter=this.value;render()">' +
      '</div></div><p class="muted small">Showing first 40 matches. Placeholders like {brand}, {prefix}, {user} are replaced at runtime.</p>' +
      filtered.slice(0, 40).map(t => '<div style="margin-bottom:12px;padding:10px;background:var(--panel2);border-radius:8px">' +
        '<div class="row" style="justify-content:space-between"><code>' + esc(t.key) + '</code><span class="pill ' + (t.customized?'off':'on') + '">' + (t.customized?'customized':'default') + '</span></div>' +
        '<textarea id="txt_' + encodeURIComponent(t.key) + '" style="width:100%;margin-top:6px" rows="2">' + esc(t.value) + '</textarea>' +
        '<div class="muted small">Placeholders: ' + (t.placeholders||[]).map(p => '<code>{'+esc(p)+'}</code>').join(' ') + '</div>' +
        '<div class="row" style="margin-top:6px"><button onclick="saveText(\\'' + esc(t.key) + '\\')">Save</button>' + (t.customized ? '<button class="secondary" onclick="resetText(\\'' + esc(t.key) + '\\')">Reset to Default</button>' : '') + '</div></div>').join('') +
      '</div>' +
      '<div class="card"><h3>Add Custom Text Key</h3><div class="grid">' + field('Key (e.g. custom.greeting)', '<input id="newTxtKey" placeholder="custom.greeting">') + field('Value', '<input id="newTxtVal" placeholder="Hello {user}!">') + '</div><div style="margin-top:10px"><button onclick="addCustomText()">Add Text</button></div></div>';
  } else if (currentTab === 'welcome') {
    el.innerHTML = '<div class="card"><h2>Welcome &amp; Features</h2><div class="row" style="gap:18px;margin-bottom:12px">' +
      '<label style="margin:0"><input type="checkbox" id="w_on" ' + (c.welcomeEnabled !== false ? 'checked' : '') + '> Welcome enabled</label>' +
      '<label style="margin:0"><input type="checkbox" id="g_on" ' + (c.goodbyeEnabled !== false ? 'checked' : '') + '> Goodbye enabled</label>' +
      '<label style="margin:0"><input type="checkbox" id="l_on" ' + ((c.leveling && c.leveling.enabled) ? 'checked' : '') + '> Leveling enabled</label></div>' +
      '<div class="grid">' +
      field('Welcome Channel ID (optional)', '<input id="w_ch" value="' + esc(c.welcomeChannel || '') + '">') +
      field('Moderator Role ID (Discord)', '<input id="w_mod" value="' + esc(c.modRole || '') + '">') +
      field('Admin Role ID (Discord)', '<input id="w_adm" value="' + esc(c.adminRole || '') + '">') +
      '</div><div style="margin-top:12px">' + field('Welcome Message ({user}, {server}, {memberCount})', '<textarea class="full" id="w_msg">' + esc(c.welcomeMessage || '') + '</textarea>') + '</div>' +
      '<div style="margin-top:12px">' + field('Goodbye Message', '<textarea class="full" id="g_msg">' + esc(c.goodbyeMessage || '') + '</textarea>') + '</div>' +
      '<div class="row" style="margin-top:14px"><button onclick="saveWelcome()">Save Welcome &amp; Features</button></div></div>';
  } else if (currentTab === 'backup') {
    el.innerHTML = '<div class="card"><h2>Raw Configuration JSON</h2><p class="muted small">Edit any config fields below and save (validated on server).</p>' +
      '<textarea class="full" id="rawJson" style="min-height:320px">' + esc(JSON.stringify(c, null, 2)) + '</textarea>' +
      '<div class="row" style="margin-top:12px"><button onclick="saveRaw()">Save JSON</button><button class="secondary" onclick="exportJson()">Download Export JSON</button><button class="secondary" onclick="importFile()">Import from File</button><input type="file" id="importFileInput" accept=".json,application/json" style="display:none" onchange="handleImportFile(this)"></div></div>' +
      '<div class="card"><h3>Danger Zone</h3><button class="danger" onclick="resetSection(\\'all\\')">Factory Reset All Settings</button></div>';
  }
}

function field(label, html) { return '<div><label>' + label + '</label>' + html + '</div>'; }

$('tabs').addEventListener('click', (e) => {
  const t = e.target.dataset && e.target.dataset.tab;
  if (t) { currentTab = t; render(); }
});
$('connectBtn').addEventListener('click', loadAll);
$('platform').addEventListener('change', () => { if ($('scopeId').value.trim() && $('adminKey').value.trim()) loadAll(); });

async function saveBranding() {
  try {
    const colors = {};
    for (const k of ['primary','secondary','success','error','warning','info']) colors[k] = $('hex_' + k).value.trim();
    await api('/api/admin/branding/' + ctx().p + '/' + encodeURIComponent(ctx().s), {
      method: 'PATCH',
      body: JSON.stringify({ name: $('b_name').value.trim(), footerText: $('b_footer').value, thumbnail: $('b_thumb').value.trim() || null, footerIcon: $('b_ficon').value.trim() || null, showFooter: $('b_show').checked, stripEmojis: $('b_strip').checked, colors })
    });
    toast('Branding saved'); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function syncSlash() {
  try {
    const r = await api('/api/admin/slash/' + encodeURIComponent(ctx().s) + '/sync', { method: 'POST', body: '{}' });
    toast('Synced ' + r.count + ' guild slash overrides to Discord');
  } catch (e) { toast(e.message, true); }
}

async function savePrefixes() {
  try {
    const additional = $('p_extra').value.split(',').map(s => s.trim()).filter(Boolean);
    await api('/api/admin/prefixes/' + ctx().p + '/' + encodeURIComponent(ctx().s), {
      method: 'PUT', body: JSON.stringify({ primary: $('p_main').value.trim(), additional })
    });
    toast('Prefixes saved'); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function saveCmd(name) {
  try {
    const i = 'cmd_' + name;
    const cdVal = $(i + '_cd').value;
    const aliases = $(i + '_al').value.split(',').map(s => s.trim()).filter(Boolean);
    await api('/api/admin/commands/' + ctx().p + '/' + encodeURIComponent(ctx().s) + '/' + encodeURIComponent(name), {
      method: 'PATCH',
      body: JSON.stringify({ enabled: $(i + '_on').checked, name: $(i + '_name').value.trim() || null, aliases, permissionLevel: $(i + '_lvl').value, cooldown: cdVal === '' ? null : Number(cdVal) })
    });
    toast('Saved ' + name); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function moreCmd(name) {
  const cmd = state.commands.find(x => x.canonicalName === name);
  if (!cmd) return;
  const allowed = prompt('Allowed user IDs (comma-separated, leave blank for all):', (cmd.allowedUsers || []).join(', '));
  if (allowed === null) return;
  const blocked = prompt('Blocked user IDs (comma-separated):', (cmd.blockedUsers || []).join(', '));
  if (blocked === null) return;
  const description = prompt('Custom description (optional):', cmd.description || '');
  try {
    await api('/api/admin/commands/' + ctx().p + '/' + encodeURIComponent(ctx().s) + '/' + encodeURIComponent(name), {
      method: 'PATCH',
      body: JSON.stringify({
        allowedUsers: allowed.split(',').map(s => s.trim()).filter(Boolean),
        blockedUsers: blocked.split(',').map(s => s.trim()).filter(Boolean),
        description: description || null
      })
    });
    toast('Updated users/description for ' + name); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function resetCmd(name) {
  try {
    await api('/api/admin/commands/' + ctx().p + '/' + encodeURIComponent(ctx().s) + '/' + encodeURIComponent(name), { method: 'DELETE' });
    toast('Reset command ' + name); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function saveText(key) {
  try {
    const val = $('txt_' + encodeURIComponent(key)).value;
    await api('/api/admin/texts/' + ctx().p + '/' + encodeURIComponent(ctx().s), { method: 'PUT', body: JSON.stringify({ key, value: val }) });
    toast('Updated ' + key); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function resetText(key) {
  try {
    await api('/api/admin/texts/' + ctx().p + '/' + encodeURIComponent(ctx().s) + '/' + encodeURIComponent(key), { method: 'DELETE' });
    toast('Reset ' + key); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function addCustomText() {
  const key = $('newTxtKey').value.trim();
  const value = $('newTxtVal').value;
  if (!key || !value) return toast('Key and value required', true);
  try {
    await api('/api/admin/texts/' + ctx().p + '/' + encodeURIComponent(ctx().s), { method: 'PUT', body: JSON.stringify({ key, value }) });
    toast('Added custom text ' + key); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function saveWelcome() {
  try {
    await api('/api/admin/config/' + ctx().p + '/' + encodeURIComponent(ctx().s), {
      method: 'PATCH',
      body: JSON.stringify({
        welcomeEnabled: $('w_on').checked,
        goodbyeEnabled: $('g_on').checked,
        leveling: { ...(state.config.leveling || {}), enabled: $('l_on').checked },
        levelingEnabled: $('l_on').checked,
        welcomeChannel: $('w_ch').value.trim() || null,
        modRole: $('w_mod').value.trim() || null,
        adminRole: $('w_adm').value.trim() || null,
        welcomeMessage: $('w_msg').value.trim() || null,
        goodbyeMessage: $('g_msg').value.trim() || null
      })
    });
    toast('Welcome settings saved'); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function resetSection(section) {
  if (!confirm('Reset section "' + section + '" to defaults?')) return;
  try {
    await api('/api/admin/config/' + ctx().p + '/' + encodeURIComponent(ctx().s) + '/reset', { method: 'POST', body: JSON.stringify({ section }) });
    toast('Reset ' + section); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function saveRaw() {
  try {
    const patch = JSON.parse($('rawJson').value);
    await api('/api/admin/config/' + ctx().p + '/' + encodeURIComponent(ctx().s), { method: 'PATCH', body: JSON.stringify(patch) });
    toast('Saved JSON config'); loadAll();
  } catch (e) { toast(e.message, true); }
}

async function exportJson() {
  try {
    const data = await api('/api/admin/config/' + ctx().p + '/' + encodeURIComponent(ctx().s) + '/export');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'xuto-config-' + ctx().s + '.json';
    a.click();
  } catch (e) { toast(e.message, true); }
}

function importFile() { $('importFileInput').click(); }

function handleImportFile(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const parsed = JSON.parse(String(reader.result));
      const patch = parsed.config || parsed;
      await api('/api/admin/config/' + ctx().p + '/' + encodeURIComponent(ctx().s), { method: 'PATCH', body: JSON.stringify(patch) });
      toast('Imported configuration'); loadAll();
    } catch (e) { toast(e.message, true); }
  };
  reader.readAsText(file);
}
</script>
</body></html>`;
}

export default { createDashboardRouter };
