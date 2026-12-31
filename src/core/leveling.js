// Lightweight cross-platform leveling engine backed by the shared `db` wrapper.
// Uses `temp:leveling:{platform}:{scopeId}` keys so no schema migration is required.

import { db } from '../utils/database/wrapper.js';

const MAX_LEVEL = 200;

export function xpForNextLevel(level) {
  const l = Math.max(0, Math.floor(Number(level) || 0));
  return 5 * l * l + 50 * l + 50;
}

export function computeLevelState(totalXpInput) {
  let remaining = Math.max(0, Math.floor(Number(totalXpInput) || 0));
  let level = 0;
  while (level < MAX_LEVEL) {
    const needed = xpForNextLevel(level);
    if (remaining < needed) break;
    remaining -= needed;
    level++;
  }
  return {
    level,
    currentXp: remaining,
    xpNeeded: xpForNextLevel(level),
    totalXp: Math.max(0, Math.floor(Number(totalXpInput) || 0)),
  };
}

function boardKey(platform, scopeId) {
  return `temp:leveling:${platform}:${scopeId}`;
}

function displayNameFromUser(user = {}) {
  return user.username || user.first_name || user.firstName || user.globalName || user.name || `User ${user.id}`;
}

export async function getScopeLeaderboard(platform, scopeId) {
  if (!db.initialized) await db.initialize();
  const raw = await db.get(boardKey(platform, scopeId), {});
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

export async function getUserLevelEntry(platform, scopeId, userId, username = null) {
  const board = await getScopeLeaderboard(platform, scopeId);
  const entry = board[String(userId)] || { totalXp: 0, lastAwardAt: 0 };
  return {
    userId: String(userId),
    username: username || entry.username || `User ${userId}`,
    ...computeLevelState(entry.totalXp || 0),
    lastAwardAt: entry.lastAwardAt || 0,
  };
}

export async function awardMessageXp({ platform, scopeId, user, config = {} }) {
  const levelingCfg = config.leveling || {};
  const enabled = Boolean(levelingCfg.enabled ?? config.levelingEnabled ?? true);
  if (!enabled || !user?.id) return { leveledUp: false, skipped: true };

  const now = Date.now();
  const cooldownSec = Number(levelingCfg.cooldown ?? levelingCfg.cooldownSeconds ?? 60);
  const board = await getScopeLeaderboard(platform, scopeId);
  const key = String(user.id);
  const prev = board[key] || { totalXp: 0, lastAwardAt: 0 };

  if (cooldownSec > 0 && now - (prev.lastAwardAt || 0) < cooldownSec * 1000) {
    return { leveledUp: false, onCooldown: true };
  }

  const xpMin = Number(levelingCfg.xpMin ?? levelingCfg.minXp ?? 15);
  const xpMax = Number(levelingCfg.xpMax ?? levelingCfg.maxXp ?? 25);
  const gained = Math.max(1, Math.floor(xpMin + Math.random() * Math.max(0, xpMax - xpMin + 1)));
  const prevState = computeLevelState(prev.totalXp || 0);
  const nextTotal = (prev.totalXp || 0) + gained;
  const nextState = computeLevelState(nextTotal);

  board[key] = {
    totalXp: nextTotal,
    lastAwardAt: now,
    username: displayNameFromUser(user),
    lastUpdated: now,
  };
  if (!db.initialized) await db.initialize();
  await db.set(boardKey(platform, scopeId), board);

  return {
    leveledUp: nextState.level > prevState.level,
    level: nextState.level,
    gained,
    ...nextState,
  };
}

export async function addXpToUser(platform, scopeId, userId, amount, username = null) {
  const board = await getScopeLeaderboard(platform, scopeId);
  const key = String(userId);
  const prev = board[key] || { totalXp: 0, lastAwardAt: 0 };
  const prevLevel = computeLevelState(prev.totalXp || 0).level;
  const nextTotal = Math.max(0, (prev.totalXp || 0) + Math.floor(Number(amount) || 0));
  board[key] = {
    ...prev,
    totalXp: nextTotal,
    username: username || prev.username || `User ${userId}`,
    lastUpdated: Date.now(),
  };
  if (!db.initialized) await db.initialize();
  await db.set(boardKey(platform, scopeId), board);
  const state = computeLevelState(nextTotal);
  return { ...state, leveledUp: state.level > prevLevel };
}

export async function getUserRank(platform, scopeId, userId, username = null) {
  const board = await getScopeLeaderboard(platform, scopeId);
  const sorted = Object.entries(board)
    .map(([id, val]) => ({
      userId: id,
      totalXp: Number(val?.totalXp || 0),
      username: val?.username || `User ${id}`,
    }))
    .sort((a, b) => b.totalXp - a.totalXp);

  const index = sorted.findIndex((e) => e.userId === String(userId));
  const rank = index === -1 ? sorted.length + 1 : index + 1;
  const entry = await getUserLevelEntry(platform, scopeId, userId, username);
  return { entry, rank, totalUsers: sorted.length };
}

export async function getTopUsers(platform, scopeId, limit = 10) {
  const board = await getScopeLeaderboard(platform, scopeId);
  return Object.entries(board)
    .map(([id, val]) => ({
      userId: id,
      totalXp: Number(val?.totalXp || 0),
      username: val?.username || `User ${id}`,
      ...computeLevelState(val?.totalXp || 0),
    }))
    .sort((a, b) => b.totalXp - a.totalXp)
    .slice(0, limit);
}
