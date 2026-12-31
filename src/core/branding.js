import { DEFAULT_BRANDING } from './defaults.js';
import { getScopeConfig } from './context.js';

const HEX_COLOR_RE = /^#?([0-9a-f]{6})$/i;

export function isValidHexColor(value) {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim());
}

export function normalizeHexColor(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const match = value.trim().match(HEX_COLOR_RE);
  return match ? `#${match[1].toUpperCase()}` : fallback;
}

/**
 * Merge scope branding config over defaults. Accepts config.branding.
 */
export function getBrandingForConfig(config = null) {
  const cfg = getScopeConfig(config) || {};
  const b = cfg.branding && typeof cfg.branding === 'object' ? cfg.branding : {};
  const bColors = b.colors && typeof b.colors === 'object' ? b.colors : {};

  const colors = { ...DEFAULT_BRANDING.colors };
  for (const key of Object.keys(colors)) {
    const custom = normalizeHexColor(bColors[key]);
    if (custom) colors[key] = custom;
  }

  const envBrand = typeof process.env.BOT_NAME === 'string' && process.env.BOT_NAME.trim() ? process.env.BOT_NAME.trim() : null;
  return {
    name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : (envBrand || DEFAULT_BRANDING.name),
    footerText: typeof b.footerText === 'string' ? b.footerText : (envBrand || DEFAULT_BRANDING.footerText),
    footerIcon: typeof b.footerIcon === 'string' && b.footerIcon.trim() ? b.footerIcon.trim() : null,
    thumbnail: typeof b.thumbnail === 'string' && b.thumbnail.trim() ? b.thumbnail.trim() : null,
    authorName: typeof b.authorName === 'string' && b.authorName.trim() ? b.authorName.trim() : null,
    showFooter: b.showFooter !== undefined ? Boolean(b.showFooter) : DEFAULT_BRANDING.showFooter,
    stripEmojis: b.stripEmojis !== undefined ? Boolean(b.stripEmojis) : DEFAULT_BRANDING.stripEmojis,
    colors,
  };
}

/**
 * Resolve a color input ('primary', 'success', 'embeds.colors.primary', '#FF00AA', or integer)
 * to a hex string or integer suitable for discord.js `setColor`.
 */
export function resolveColorInput(color, config = null, fallback = '#5865F2') {
  const branding = getBrandingForConfig(config);

  if (typeof color === 'number' && Number.isFinite(color)) {
    return color;
  }
  if (typeof color !== 'string' || !color) {
    return branding.colors.primary || fallback;
  }

  const value = color.trim();
  if (HEX_COLOR_RE.test(value)) {
    return parseInt(value.replace('#', ''), 16);
  }

  const normalizedPath = value
    .replace(/^botConfig\.embeds\.colors\./i, '')
    .replace(/^embeds\.colors\./i, '')
    .replace(/^colors\./i, '')
    .replace(/^branding\.colors\./i, '');

  if (branding.colors[normalizedPath]) {
    return parseInt(branding.colors[normalizedPath].replace('#', ''), 16);
  }

  // Named palette fallbacks
  const named = {
    blurple: '#5865F2',
    grey: '#808080',
    gray: '#808080',
    white: '#FFFFFF',
    black: '#000000',
    purple: '#9B59B6',
    green: branding.colors.success,
    red: branding.colors.error,
    yellow: branding.colors.warning,
    blue: branding.colors.info,
    light: '#FFFFFF',
    dark: '#111111',
    fuchsia: '#9B59B6',
  };
  const lower = normalizedPath.toLowerCase();
  if (named[lower]) {
    return parseInt(named[lower].replace('#', ''), 16);
  }

  // Feature-specific palette paths from global botConfig.embeds.colors (e.g. giveaway.active, ticket.open)
  try {
    const legacyColors = globalThis.__XUTO_LEGACY_COLORS__;
    if (legacyColors) {
      const parts = normalizedPath.split('.');
      let cur = legacyColors;
      for (const part of parts) {
        cur = cur && typeof cur === 'object' ? cur[part] : undefined;
      }
      if (isValidHexColor(cur)) {
        return parseInt(String(cur).replace('#', ''), 16);
      }
    }
  } catch {
    // ignore
  }

  const fb = normalizeHexColor(fallback, branding.colors.primary);
  return parseInt(fb.replace('#', ''), 16);
}
