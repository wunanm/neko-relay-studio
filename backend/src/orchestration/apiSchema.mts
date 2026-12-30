import type { SqlStore } from '../contracts.mjs'
import { installLedger } from './ledger.mts'

export function installCoreSchema(connection: SqlStore) {
  // Keep FULL durability but share one WAL commit per group of plain DDL.
  // Channels, storage migration and search own separate transactions.
  connection.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS desktop_preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS core_tasks(id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS core_index_queue(
      task_id TEXT PRIMARY KEY REFERENCES core_tasks(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS core_screenshots(
      task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
      image_id TEXT NOT NULL, jpeg BLOB NOT NULL, PRIMARY KEY(task_id, image_id)
    );
    CREATE TABLE IF NOT EXISTS core_writebacks(
      task_id TEXT PRIMARY KEY REFERENCES core_tasks(id), token TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS core_commands(
      scope TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL
    );
  `)
  installLedger(connection)
  connection.exec('COMMIT')
}
