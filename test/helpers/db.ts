import type { DbClient } from '../../src/core/db/client.js';

/** Empty all tables and reset ID counters (equivalent to TRUNCATE ... RESTART IDENTITY). */
export async function resetTestDb(client: DbClient): Promise<void> {
  client.raw.exec(`
    DELETE FROM app_setting; DELETE FROM received_signal; DELETE FROM signal_event_log; DELETE FROM signal_position;
    DELETE FROM signal_bot; DELETE FROM api_key; DELETE FROM sqlite_sequence;
  `);
}
