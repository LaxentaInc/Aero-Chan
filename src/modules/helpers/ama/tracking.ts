import type NodeCache from 'node-cache';
import type { AMASettings } from './config';
import type { AMATrackedAction } from './detection';

// cleans up expired action records in nodecache keyed by `${guildId}-${executorId}`
function cleanupOldActions(
  actionTracking: NodeCache,
  getConfig: (guildId: string) => AMASettings,
): void {
  const now = Date.now();
  const keys = actionTracking.keys();

  for (const key of keys) {
    const sepIndex = key.indexOf('-');
    if (sepIndex === -1) continue;
    const guildId = key.slice(0, sepIndex);
    const config = getConfig(guildId);
    const timeWindowMs = config.timeWindow * 1000;
    const actions = actionTracking.get<AMATrackedAction[]>(key) ?? [];
    const recentActions = actions.filter((action) => now - action.timestamp < timeWindowMs);
    if (recentActions.length === 0) {
      actionTracking.del(key);
    } else if (recentActions.length !== actions.length) {
      actionTracking.set(key, recentActions);
    }
  }
}

export { cleanupOldActions };
export default {
  cleanupOldActions,
};
