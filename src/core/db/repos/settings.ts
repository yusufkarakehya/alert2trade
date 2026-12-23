import type { Db } from '../client.js';
import { appSetting } from '../schema.js';

export interface AppSettings {
  /** "Stop new trades" blocks new entries while closing and protection remain active. */
  tradingStopped: boolean;
  /** Futures default to off. Users must acknowledge the risk warning to enable them. */
  futuresEnabled: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = { tradingStopped: false, futuresEnabled: false };

export async function getSettings(db: Db): Promise<AppSettings> {
  const rows = await db.select().from(appSetting);
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return {
    tradingStopped: map.get('tradingStopped') === true,
    futuresEnabled: map.get('futuresEnabled') === true,
  };
}

export async function setSetting<K extends keyof AppSettings>(db: Db, key: K, value: AppSettings[K]): Promise<void> {
  await db.insert(appSetting).values({ key, value }).onConflictDoUpdate({ target: appSetting.key, set: { value } });
}
