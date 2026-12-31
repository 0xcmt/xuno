// Shared lightweight in-memory command cooldown tracker (platform-agnostic).

const buckets = new Map();
let lastCleanup = Date.now();
const CLEANUP_INTERVAL_MS = 60_000;

function cleanup(now) {
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = now;
  for (const [key, expiresAt] of buckets) {
    if (expiresAt <= now) buckets.delete(key);
  }
}

export function checkCooldown({ platform = 'discord', scopeId = 'dm', userId, commandKey, cooldownSec = 3, bypass = false }) {
  const now = Date.now();
  cleanup(now);

  if (bypass || !cooldownSec || cooldownSec <= 0) {
    return { allowed: true, remainingMs: 0, remainingSec: 0 };
  }

  const key = `${platform}:${scopeId}:${userId}:${commandKey}`;
  const expiresAt = buckets.get(key) || 0;
  if (expiresAt > now) {
    const remainingMs = expiresAt - now;
    return { allowed: false, remainingMs, remainingSec: Math.ceil(remainingMs / 1000) };
  }

  buckets.set(key, now + cooldownSec * 1000);
  return { allowed: true, remainingMs: 0, remainingSec: 0 };
}

export function clearCooldowns() {
  buckets.clear();
}
