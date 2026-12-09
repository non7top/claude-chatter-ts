/**
 * SQLite message persistence for claude-chatter: preserves inbound and outbound
 * messages across bridge restarts, tracking read/unread status.
 *
 * Mirrors claude_chatter/storage.py (claude-chatter 0.5.0). The SQL schema and
 * every statement are kept byte-identical to the Python source so a database
 * written by either implementation is interchangeable.
 *
 * DEVIATIONS:
 *  - sqlite3 (stdlib) is replaced by node:sqlite's DatabaseSync (Node >= 22.5,
 *    zero dependencies). The synchronous API maps almost 1:1 onto Python's.
 *  - Python's `with conn:` transaction context manager becomes an explicit
 *    BEGIN IMMEDIATE / COMMIT / ROLLBACK helper (tx()).
 *  - uuid.uuid5(NAMESPACE_DNS, name) has no Node equivalent; a small RFC 4122
 *    implementation is provided below (only used by the v1 -> v2 migration).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { logger } from "./logging";

export const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        current_name TEXT NOT NULL,
        cwd_digest TEXT,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS session_aliases (
        alias_name TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at REAL NOT NULL,
        PRIMARY KEY (alias_name, session_id)
    )`,
  `CREATE TABLE IF NOT EXISTS messages (
        msg_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        session_name TEXT NOT NULL,
        cwd_digest TEXT,
        direction TEXT NOT NULL,
        read INTEGER NOT NULL DEFAULT 0,
        sender TEXT,
        target_session TEXT,
        target_pid INTEGER,
        content TEXT,
        status TEXT,
        timestamp REAL NOT NULL,
        entry_json TEXT NOT NULL,
        PRIMARY KEY (session_id, msg_id)
    )`,
  "CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages (session_id, direction, read)",
  "CREATE INDEX IF NOT EXISTS idx_messages_session_name ON messages (session_name, direction, read)",
  "CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages (timestamp)",
  "CREATE INDEX IF NOT EXISTS idx_sessions_name ON sessions (current_name)",
  "CREATE INDEX IF NOT EXISTS idx_session_aliases_name ON session_aliases (alias_name)",
];

/** DEVIATION helper: RFC 4122 UUIDv5 (SHA-1), matching uuid.uuid5(NAMESPACE_DNS, name). */
export function uuid5(namespace_hex: string, name: string): string {
  const ns = Buffer.from(namespace_hex.replace(/-/g, ""), "hex");
  const hash = crypto.createHash("sha1").update(Buffer.concat([ns, Buffer.from(name, "utf8")])).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8]! & 0x3f) | 0x80; // RFC 4122 variant
  const h = hash.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const NAMESPACE_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

/** One persisted message record (the JSON blob in messages.entry_json). */
export interface MessageEntry {
  [key: string]: any;
}

export class MessageStore {
  db_path: string;
  read_only: boolean;
  private _conn: DatabaseSync | null = null;
  private _disabled = false;
  last_error: string | null = null;
  private _last_prune_time = 0.0;

  constructor(db_path?: string | null, read_only = false) {
    if (db_path) {
      this.db_path = path.resolve(expandUser(db_path));
    } else {
      const env_path = process.env.CHATTER_DB_PATH;
      if (env_path) {
        this.db_path = path.resolve(expandUser(env_path));
      } else {
        this.db_path = path.join(os.homedir(), ".claude", "chatter-messages.db");
      }
    }

    this.read_only = read_only;
    if (!this.read_only) {
      this._init_db();
    }
  }

  is_disabled(): boolean {
    return this._disabled;
  }

  /**
   * DEVIATION helper: replaces Python's `with conn:` transaction blocks.
   * Like the Python context manager, the callback's return value is produced
   * before COMMIT runs but only handed back after it succeeds.
   */
  private tx<T>(fn: () => T): T {
    const conn = this._get_connection()!;
    let result: T;
    conn.exec("BEGIN IMMEDIATE");
    try {
      result = fn();
      conn.exec("COMMIT");
    } catch (e) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        /* connection may already be gone */
      }
      throw e;
    }
    return result;
  }

  private _init_db(): void {
    try {
      const db_dir = path.dirname(this.db_path);
      if (db_dir) fs.mkdirSync(db_dir, { recursive: true });
      const is_new = !fs.existsSync(this.db_path);
      const conn = this._get_connection()!;
      if (is_new && fs.existsSync(this.db_path)) {
        try {
          fs.chmodSync(this.db_path, 0o600); // stat.S_IRUSR | stat.S_IWUSR
        } catch {
          /* ignore */
        }
      }

      const cur_old = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages_old'").get();
      if (cur_old) {
        logger.warning("Found orphaned messages_old table from an interrupted migration; recovering...");
        this.tx(() => {
          for (const stmt of SCHEMA_STATEMENTS) conn.exec(stmt);
          conn.prepare(
            `
            INSERT OR IGNORE INTO messages (
                msg_id, session_id, session_name, cwd_digest, direction, read,
                sender, target_session, target_pid, content, status,
                timestamp, entry_json
            )
            SELECT
                m.msg_id,
                COALESCE(s.session_id, m.session_name),
                m.session_name,
                m.cwd_digest,
                m.direction,
                m.read,
                m.sender,
                m.target_session,
                m.target_pid,
                m.content,
                m.status,
                m.timestamp,
                m.entry_json
            FROM messages_old m
            LEFT JOIN sessions s ON m.session_name = s.current_name
            `
          ).run();
          conn.exec("DROP TABLE messages_old");
          conn.exec("PRAGMA user_version = 2;");
        });
      }

      const cur = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get();
      if (cur) {
        const info = conn.prepare("PRAGMA table_info(messages)").all() as Array<Record<string, any>>;
        const col_names = new Set(info.map((row) => row.name));
        if (!col_names.has("session_id")) {
          logger.info("Migrating messages table to schema v2 with stable session_id");
          this.tx(() => {
            conn.exec(SCHEMA_STATEMENTS[0]);
            conn.exec(SCHEMA_STATEMENTS[1]);
            const s_cur = conn.prepare("SELECT DISTINCT session_name, cwd_digest FROM messages").all() as Array<Record<string, any>>;
            const now = Date.now() / 1000;
            for (const s_row of s_cur) {
              const sname = s_row.session_name as string;
              const cdigest = (s_row.cwd_digest as string) || "";
              const sid = uuid5(NAMESPACE_DNS, sname);
              conn.prepare("INSERT OR IGNORE INTO sessions VALUES (?, ?, ?, ?, ?)").run(sid, sname, cdigest, now, now);
              conn.prepare("INSERT OR IGNORE INTO session_aliases VALUES (?, ?, ?)").run(sname, sid, now);
            }
            conn.exec("ALTER TABLE messages RENAME TO messages_old");
            for (const stmt of SCHEMA_STATEMENTS.slice(2)) conn.exec(stmt);
            conn.prepare(
              `
              INSERT OR IGNORE INTO messages (
                  msg_id, session_id, session_name, cwd_digest, direction, read,
                  sender, target_session, target_pid, content, status,
                  timestamp, entry_json
              )
              SELECT
                  m.msg_id,
                  COALESCE(s.session_id, m.session_name),
                  m.session_name,
                  m.cwd_digest,
                  m.direction,
                  m.read,
                  m.sender,
                  m.target_session,
                  m.target_pid,
                  m.content,
                  m.status,
                  m.timestamp,
                  m.entry_json
              FROM messages_old m
              LEFT JOIN sessions s ON m.session_name = s.current_name
              `
            ).run();
            conn.exec("DROP TABLE messages_old");
            conn.exec("PRAGMA user_version = 2;");
          });
        } else {
          this.tx(() => {
            for (const stmt of SCHEMA_STATEMENTS) conn.exec(stmt);
            conn.exec("PRAGMA user_version = 2;");
          });
        }
      } else {
        this.tx(() => {
          for (const stmt of SCHEMA_STATEMENTS) conn.exec(stmt);
          conn.exec("PRAGMA user_version = 2;");
        });
      }
    } catch (e: any) {
      logger.error(`Failed to initialize SQLite store at ${this.db_path}: ${e}`);
      process.stderr.write(`Warning: Failed to initialize SQLite store at ${this.db_path}: ${e}\n`);
      this._disabled = true;
      this.last_error = String(e?.message ?? e);
      this.close();
    }
  }

  private _get_connection(): DatabaseSync | null {
    if (this._conn == null) {
      if (this.read_only) {
        try {
          // DEVIATION: Python opens "file:<abs>?mode=ro" URIs; node:sqlite takes
          // the equivalent { readOnly: true } option. WAL read-only connections
          // may still create empty .db-wal / .db-shm files (same as Python).
          this._conn = new DatabaseSync(this.db_path, { readOnly: true });
        } catch (e: any) {
          logger.error(`Failed to open SQLite store in read-only mode at ${this.db_path}: ${e}`);
          this._disabled = true;
          this.last_error = String(e?.message ?? e);
          throw e;
        }
      } else {
        this._conn = new DatabaseSync(this.db_path);
        this._conn.exec("PRAGMA journal_mode=WAL;");
        this._conn.exec("PRAGMA busy_timeout=5000;");
        this._conn.exec("PRAGMA synchronous=NORMAL;");
      }
    }
    return this._conn;
  }

  ensure_session(session_name: string, cwd_digest = "", session_id?: string | null): string {
    if (this._disabled || this.read_only) return session_id || session_name;
    const now = Date.now() / 1000;
    try {
      const conn = this._get_connection()!;
      // Mirrors Python's `with conn:` block: returns are produced inside the
      // transaction and surfaced after COMMIT.
      return this.tx((): string => {
        if (session_id) {
          let row = conn.prepare("SELECT session_id, current_name FROM sessions WHERE session_id = ?").get(session_id) as any;
          if (row) {
            if (row.current_name !== session_name) {
              conn
                .prepare("INSERT OR REPLACE INTO session_aliases (alias_name, session_id, created_at) VALUES (?, ?, ?)")
                .run(row.current_name, session_id, now);
              conn.prepare("DELETE FROM session_aliases WHERE alias_name = ?").run(session_name);
              conn.prepare("INSERT INTO session_aliases (alias_name, session_id, created_at) VALUES (?, ?, ?)").run(
                session_name,
                session_id,
                now
              );
              conn
                .prepare(
                  "UPDATE sessions SET current_name = ?, cwd_digest = COALESCE(NULLIF(?, ''), cwd_digest), updated_at = ? WHERE session_id = ?"
                )
                .run(session_name, cwd_digest, now, session_id);
            }
            return session_id;
          }

          const existing = conn.prepare("SELECT session_id FROM sessions WHERE current_name = ?").get(session_name) as any;
          if (existing) return existing.session_id as string;

          conn.prepare("DELETE FROM session_aliases WHERE alias_name = ?").run(session_name);
          conn
            .prepare("INSERT INTO sessions (session_id, current_name, cwd_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
            .run(session_id, session_name, cwd_digest, now, now);
          conn.prepare("INSERT INTO session_aliases (alias_name, session_id, created_at) VALUES (?, ?, ?)").run(
            session_name,
            session_id,
            now
          );
          return session_id;
        }

        let row = conn.prepare("SELECT session_id FROM sessions WHERE current_name = ?").get(session_name) as any;
        if (row) return row.session_id as string;

        const sid = crypto.randomUUID();
        conn.prepare("DELETE FROM session_aliases WHERE alias_name = ?").run(session_name);
        conn
          .prepare("INSERT INTO sessions (session_id, current_name, cwd_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
          .run(sid, session_name, cwd_digest, now, now);
        conn.prepare("INSERT INTO session_aliases (alias_name, session_id, created_at) VALUES (?, ?, ?)").run(session_name, sid, now);
        return sid;
      });
    } catch (e: any) {
      logger.error(`Failed to ensure session ${session_name}: ${e}`);
      return session_id || session_name;
    }
  }

  resolve_session_id(name_or_id: string): string | null {
    if (this._disabled || !name_or_id) return null;
    try {
      const conn = this._get_connection()!;
      let row = conn.prepare("SELECT session_id FROM sessions WHERE session_id = ?").get(name_or_id) as any;
      if (row) return row.session_id;

      row = conn.prepare("SELECT session_id FROM sessions WHERE current_name = ?").get(name_or_id) as any;
      if (row) return row.session_id;

      row = conn
        .prepare("SELECT session_id FROM session_aliases WHERE alias_name = ? ORDER BY created_at DESC LIMIT 1")
        .get(name_or_id) as any;
      if (row) return row.session_id;
    } catch (e: any) {
      logger.error(`Failed to resolve session id for ${name_or_id}: ${e}`);
    }
    return null;
  }

  resolve_session_by_cwd_digest(cwd_digest: string): string | null {
    if (this._disabled || !cwd_digest) return null;
    try {
      const conn = this._get_connection()!;
      const row = conn
        .prepare("SELECT current_name FROM sessions WHERE cwd_digest = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1")
        .get(cwd_digest) as any;
      if (row && row.current_name) return row.current_name;
    } catch (e: any) {
      logger.error(`Failed to resolve session by cwd_digest ${cwd_digest}: ${e}`);
    }
    return null;
  }

  save_message(msg_id: string, entry: MessageEntry, session_name: string, cwd_digest = "", session_id?: string | null): void {
    if (this._disabled || this.read_only) return;
    const now = Date.now() / 1000;
    if (now - this._last_prune_time >= 3600) {
      this.prune();
    }
    try {
      const sess_id = session_id || this.ensure_session(session_name, cwd_digest);
      const conn = this._get_connection()!;
      const direction = entry.direction ?? "inbound";
      const read_val = entry.read ? 1 : 0;
      const sender = entry.sender ?? null;
      const target_session = entry.target_session ?? null;
      const target_pid = entry.target_pid ?? null;
      const content = entry.content ?? "";
      const status = entry.status ?? "";
      const ts = Number(entry.timestamp ?? now);
      const entry_json = JSON.stringify(entry);

      this.tx(() => {
        conn
          .prepare(
            `
            INSERT INTO messages (
                msg_id, session_id, session_name, cwd_digest, direction, read,
                sender, target_session, target_pid, content, status,
                timestamp, entry_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id, msg_id) DO UPDATE SET
                session_name = excluded.session_name,
                cwd_digest = excluded.cwd_digest,
                direction = excluded.direction,
                read = excluded.read,
                sender = excluded.sender,
                target_session = excluded.target_session,
                target_pid = excluded.target_pid,
                content = excluded.content,
                status = excluded.status,
                timestamp = excluded.timestamp,
                entry_json = excluded.entry_json
            `
          )
          .run(msg_id, sess_id, session_name, cwd_digest, direction, read_val, sender, target_session, target_pid, content, status, ts, entry_json);
      });
    } catch (e: any) {
      logger.error(`Failed to persist message ${msg_id} for ${session_name}: ${e}`);
    }
  }

  mark_read(session_name_or_id: string, msg_ids: string[]): void {
    if (this._disabled || this.read_only || !msg_ids.length) return;
    try {
      const sess_id = this.resolve_session_id(session_name_or_id);
      const conn = this._get_connection()!;
      this.tx(() => {
        for (const msg_id of msg_ids) {
          let row: any;
          if (sess_id) {
            row = conn.prepare("SELECT entry_json FROM messages WHERE session_id = ? AND msg_id = ?").get(sess_id, msg_id);
          } else {
            row = conn.prepare("SELECT entry_json FROM messages WHERE session_name = ? AND msg_id = ?").get(
              session_name_or_id,
              msg_id
            );
          }
          if (row) {
            let new_json: string;
            try {
              const data = JSON.parse(row.entry_json as string);
              data.read = true;
              new_json = JSON.stringify(data);
            } catch {
              new_json = row.entry_json as string;
            }
            if (sess_id) {
              conn.prepare("UPDATE messages SET read = 1, entry_json = ? WHERE session_id = ? AND msg_id = ?").run(
                new_json,
                sess_id,
                msg_id
              );
            } else {
              conn.prepare("UPDATE messages SET read = 1, entry_json = ? WHERE session_name = ? AND msg_id = ?").run(
                new_json,
                session_name_or_id,
                msg_id
              );
            }
          } else {
            if (sess_id) {
              conn.prepare("UPDATE messages SET read = 1 WHERE session_id = ? AND msg_id = ?").run(sess_id, msg_id);
            } else {
              conn.prepare("UPDATE messages SET read = 1 WHERE session_name = ? AND msg_id = ?").run(
                session_name_or_id,
                msg_id
              );
            }
          }
        }
      });
    } catch (e: any) {
      logger.error(`Failed to mark messages read for ${session_name_or_id}: ${e}`);
    }
  }

  load_session_messages(session_name_or_id: string): Record<string, MessageEntry> {
    if (this._disabled) return {};
    const messages: Record<string, MessageEntry> = {};
    try {
      const sess_id = this.resolve_session_id(session_name_or_id);
      const conn = this._get_connection()!;
      let rows: Array<Record<string, any>> = [];
      if (sess_id) {
        rows = conn
          .prepare(
            `
            SELECT msg_id, read, entry_json
            FROM messages
            WHERE session_id = ?
            ORDER BY timestamp ASC
            `
          )
          .all(sess_id) as Array<Record<string, any>>;
      }
      if (!rows.length) {
        rows = conn
          .prepare(
            `
            SELECT msg_id, read, entry_json
            FROM messages
            WHERE session_name = ?
            ORDER BY timestamp ASC
            `
          )
          .all(session_name_or_id) as Array<Record<string, any>>;
      }

      for (const row of rows) {
        try {
          const entry = JSON.parse(row.entry_json as string);
          entry.read = Boolean(row.read);
          messages[row.msg_id as string] = entry;
        } catch (e: any) {
          logger.warning(`Failed to decode message ${row.msg_id}: ${e}`);
        }
      }
    } catch (e: any) {
      logger.error(`Failed to load messages from store: ${e}`);
    }
    return messages;
  }

  rename_session(old_name: string, new_name: string, session_id?: string | null): string {
    if (this._disabled || this.read_only) {
      // Python raises RuntimeError here.
      throw new Error(`MessageStore is read-only or disabled: ${this.last_error}`);
    }
    let sess_id = session_id || this.resolve_session_id(old_name);
    if (!sess_id) sess_id = this.ensure_session(old_name);

    const conn = this._get_connection()!;
    const now = Date.now() / 1000;
    this.tx(() => {
      const target = conn.prepare("SELECT session_id FROM sessions WHERE current_name = ?").get(new_name) as any;
      if (target && target.session_id !== sess_id) {
        const other_id = target.session_id as string;
        conn
          .prepare(
            `
            INSERT INTO messages (
                msg_id, session_id, session_name, cwd_digest, direction, read,
                sender, target_session, target_pid, content, status,
                timestamp, entry_json
            )
            SELECT
                msg_id, ?, ?, cwd_digest, direction, read,
                sender, target_session, target_pid, content, status,
                timestamp, entry_json
            FROM messages
            WHERE session_id = ?
            ON CONFLICT(session_id, msg_id) DO NOTHING
            `
          )
          .run(sess_id, new_name, other_id);
        conn.prepare("DELETE FROM messages WHERE session_id = ?").run(other_id);
        conn.prepare("UPDATE session_aliases SET session_id = ? WHERE session_id = ?").run(sess_id, other_id);
        conn.prepare("DELETE FROM sessions WHERE session_id = ?").run(other_id);
      }

      conn
        .prepare("INSERT OR REPLACE INTO session_aliases (alias_name, session_id, created_at) VALUES (?, ?, ?)")
        .run(old_name, sess_id, now);
      conn.prepare("DELETE FROM session_aliases WHERE alias_name = ?").run(new_name);
      conn.prepare("INSERT INTO session_aliases (alias_name, session_id, created_at) VALUES (?, ?, ?)").run(
        new_name,
        sess_id,
        now
      );
      conn.prepare("UPDATE sessions SET current_name = ?, updated_at = ? WHERE session_id = ?").run(new_name, now, sess_id);
      conn.prepare("UPDATE messages SET session_name = ? WHERE session_id = ?").run(new_name, sess_id);
    });
    return sess_id!;
  }

  delete_message(session_name_or_id: string, msg_id: string): void {
    if (this._disabled || this.read_only) return;
    try {
      const sess_id = this.resolve_session_id(session_name_or_id);
      const conn = this._get_connection()!;
      this.tx(() => {
        if (sess_id) {
          conn.prepare("DELETE FROM messages WHERE session_id = ? AND msg_id = ?").run(sess_id, msg_id);
        } else {
          conn.prepare("DELETE FROM messages WHERE session_name = ? AND msg_id = ?").run(session_name_or_id, msg_id);
        }
      });
    } catch (e: any) {
      logger.error(`Failed to delete message ${msg_id} for ${session_name_or_id}: ${e}`);
    }
  }

  clear_session_messages(session_name_or_id: string): void {
    if (this._disabled || this.read_only) return;
    try {
      const sess_id = this.resolve_session_id(session_name_or_id);
      const conn = this._get_connection()!;
      this.tx(() => {
        if (sess_id) {
          conn.prepare("DELETE FROM messages WHERE session_id = ?").run(sess_id);
        } else {
          conn.prepare("DELETE FROM messages WHERE session_name = ?").run(session_name_or_id);
        }
      });
    } catch (e: any) {
      logger.error(`Failed to clear session messages for ${session_name_or_id}: ${e}`);
    }
  }

  prune(max_age_days = 30, max_messages_per_session = 1000, max_unread_age_days = 90): void {
    if (this._disabled || this.read_only) return;
    try {
      const conn = this._get_connection()!;
      const now = Date.now() / 1000;
      const cutoff = now - max_age_days * 86400;
      const unread_cutoff = now - max_unread_age_days * 86400;
      this.tx(() => {
        conn.prepare("DELETE FROM messages WHERE (read = 1 OR direction = 'outbound') AND timestamp < ?").run(cutoff);
        conn
          .prepare("DELETE FROM messages WHERE read = 0 AND direction = 'inbound' AND timestamp < ?")
          .run(unread_cutoff);
        const cur = conn.prepare("SELECT DISTINCT session_id FROM messages").all() as Array<Record<string, any>>;
        for (const r of cur) {
          const sid = r.session_id as string;
          conn
            .prepare(
              `
              DELETE FROM messages
              WHERE session_id = ?
                AND (read = 1 OR direction = 'outbound')
                AND msg_id NOT IN (
                    SELECT msg_id FROM messages
                    WHERE session_id = ?
                    ORDER BY timestamp DESC
                    LIMIT ?
                )
              `
            )
            .run(sid, sid, max_messages_per_session);
        }
      });
      this._last_prune_time = now;
    } catch (e: any) {
      logger.error(`Error during message store pruning: ${e}`);
    }
  }

  close(): void {
    if (this._conn) {
      try {
        this._conn.close();
      } catch {
        /* ignore */
      }
      this._conn = null;
    }
  }
}

/** Expand a leading ~ like os.path.expanduser. */
function expandUser(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * In-memory map that automatically persists additions and removals to a
 * MessageStore. Mirrors the Python `class ResponseStore(dict)` whose
 * __setitem__/__delitem__/clear hooks write through to SQLite.
 */
export class ResponseStore extends Map<string, MessageEntry> {
  private _store: MessageStore | null;
  private _session_name: string;
  private _session_id: string;
  private _cwd_digest: string;

  constructor(opts?: {
    store?: MessageStore | null;
    session_name?: string;
    session_id?: string;
    cwd_digest?: string;
    initial?: Record<string, MessageEntry> | null;
  }) {
    // DEVIATION: Python takes keyword arguments; TypeScript uses an options object.
    super(opts?.initial ? Object.entries(opts.initial) : undefined);
    this._store = opts?.store ?? null;
    this._session_name = opts?.session_name ?? "";
    this._session_id = opts?.session_id ?? "";
    this._cwd_digest = opts?.cwd_digest ?? "";
  }

  set_session_name(session_name: string, session_id?: string | null): void {
    this._session_name = session_name;
    if (session_id) this._session_id = session_id;
  }

  override set(key: string, value: MessageEntry): this {
    super.set(key, value);
    if (this._store) {
      this._store.save_message(key, value, this._session_name, this._cwd_digest, this._session_id || null);
    }
    return this;
  }

  override delete(key: string): boolean {
    const deleted = super.delete(key);
    if (this._store) {
      this._store.delete_message(this._session_id || this._session_name, key);
    }
    return deleted;
  }

  override clear(): void {
    super.clear();
    if (this._store) {
      this._store.clear_session_messages(this._session_id || this._session_name);
    }
  }

  mark_read(msg_ids: string[]): void {
    for (const mid of msg_ids) {
      const entry = this.get(mid);
      if (entry && typeof entry === "object") {
        entry.read = true;
      }
    }
    if (this._store) {
      this._store.mark_read(this._session_id || this._session_name, msg_ids);
    }
  }
}
