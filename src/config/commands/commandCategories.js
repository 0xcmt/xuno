/**
 * Command category metadata and ordering.
 */

/** Explicit display order for command categories across help and dashboards. */
export const CATEGORY_ORDER = [
  'Core',
  'Moderation',
  'Server',
  'Community',
  'Leveling',
  'Music',
  'Utility',
  'Tools',
  'Fun',
];

const CATEGORY_ORDER_INDEX = new Map(
  CATEGORY_ORDER.map((name, index) => [normalizeCategoryKey(name), index]),
);

/** Commands that always stay available so admins can recover access. */
export const PROTECTED_COMMANDS = new Set(['cmds', 'rc', 'dashboard']);

export function normalizeCategoryKey(category) {
  return String(category || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

export function formatCategoryName(rawCategory) {
  return String(rawCategory || '')
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function sortCategories(categories) {
  return [...categories].sort((a, b) => {
    const keyA = normalizeCategoryKey(typeof a === 'string' ? a : a?.key || a?.displayName);
    const keyB = normalizeCategoryKey(typeof b === 'string' ? b : b?.key || b?.displayName);
    const indexA = CATEGORY_ORDER_INDEX.has(keyA) ? CATEGORY_ORDER_INDEX.get(keyA) : Number.MAX_SAFE_INTEGER;
    const indexB = CATEGORY_ORDER_INDEX.has(keyB) ? CATEGORY_ORDER_INDEX.get(keyB) : Number.MAX_SAFE_INTEGER;

    if (indexA !== indexB) {
      return indexA - indexB;
    }

    return keyA.localeCompare(keyB);
  });
}
