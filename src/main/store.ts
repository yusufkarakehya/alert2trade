/** Store app state in the settings table. Write secrets only in encrypted form. */
import { eq } from 'drizzle-orm';
import type { Db } from '../core/db/client.js';
import type { SecretBox } from '../core/db/repos/apiKeys.js';
import { appSetting } from '../core/db/schema.js';
import type { Language } from '../shared/languages.js';

export interface TelegramChat {
  id: string;
  title: string;
  kind: 'private' | 'channel';
}

interface Values {
  riskAcceptedAt: number;
  accountKind: 'keypair' | 'hmac';
  telegramChats: TelegramChat[];
  telegramDefaultBot: number;
  language: Language;
  keepAwake: boolean;
}

type SecretName = 'pendingPrivateKey' | 'ngrokToken' | 'telegramToken';

export function createStore(db: Db, box: SecretBox) {
  const read = async (key: string): Promise<unknown> =>
    (await db.select().from(appSetting).where(eq(appSetting.key, key)).limit(1))[0]?.value;
  const write = async (key: string, value: unknown): Promise<void> => {
    await db.insert(appSetting).values({ key, value }).onConflictDoUpdate({ target: appSetting.key, set: { value } });
  };
  const remove = async (key: string): Promise<void> => {
    await db.delete(appSetting).where(eq(appSetting.key, key));
  };
  return {
    delete: (key: keyof Values) => remove(key),
    get: async <K extends keyof Values>(key: K) => (await read(key)) as Values[K] | undefined,
    set: <K extends keyof Values>(key: K, value: Values[K]) => write(key, value),
    async getSecret(name: SecretName): Promise<string | null> {
      const v = await read(`secret:${name}`);
      return typeof v === 'string' ? box.open(Buffer.from(v, 'base64')) : null;
    },
    setSecret: (name: SecretName, plain: string) => write(`secret:${name}`, box.seal(plain).toString('base64')),
    deleteSecret: (name: SecretName) => remove(`secret:${name}`),
  };
}

export type Store = ReturnType<typeof createStore>;
