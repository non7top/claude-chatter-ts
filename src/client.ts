/**
 * Claude Code messaging client: session discovery (~/.claude/sessions),
 * Unix-domain-socket transport (auth + message framing), session identity
 * persistence, and the send/receive primitives used to communicate with
 * other Claude Code sessions.
 *
 * Mirrors claude_chatter/client.py (claude-chatter 0.6.0). Method names, wire
 * formats and result dictionaries are kept identical for tracing.
 *
 * DEVIATIONS:
 *  - Python keyword arguments become a single options object (see
 *    ClaudeClientOptions) and keyword-only send_message extras become an
 *    options parameter; all other signatures map 1:1.
 *  - asyncio futures become Promise resolvers stored in _idle_waiters.
 *  - time.sleep() polling becomes Atomics.wait-based sleepSync() so the
 *    constructor can stay synchronous like the Python one.
 *  - asyncio.start_unix_server becomes net.createServer().listen(path).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import * as crypto from "node:crypto";
import { ClaudeWire, end_and_wait_closed, glob, open_unix_connection, with_timeout } from "./wire";
import { MessageStore, ResponseStore, type MessageEntry } from "./storage";
import { AmbiguousSessionError, SessionNameInUseError, StorageError, type PeerRecord } from "./exceptions";
import { logger } from "./logging";

/** DEVIATION helper: blocking sleep so sync code paths (constructor) can poll. */
function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, ms);
}

/** os.access(p, W_OK): fs.accessSync throws instead of returning false. */
function is_writable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** os.path.realpath that never throws (Python's realpath is lenient). */
function realpath_safe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

const CHARSETS = "abcdefghijklmnopqrstuvwxyz0123456789"; // string.ascii_lowercase + string.digits

/** Mirrors the event dict passed to on_inbound_message. */
export interface InboundEvent {
  msg_id: string;
  sender: string;
  content: string;
  timestamp: number;
  payload: Record<string, any>;
  claimed_sender: any;
  sender_verified: boolean;
  peer_pid: number | null;
  from_mode: string | null;
}

interface IdleSubscriber {
  msg_id: string;
  reply: string;
  from_mode: string | null;
  subscribed_at: number;
}

export interface ClaudeClientOptions {
  bridge_socket_path?: string | null;
  session_name?: string | null;
  on_inbound_message?: (event: InboundEvent) => any;
  db_path?: string | null;
  enable_storage?: boolean;
  session_id?: string | null;
  as_bridge?: boolean;
  read_only?: boolean;
  project_path?: string | null;
  require_auth?: boolean;
}

export class ClaudeClient {
  // Covers the documented ~1M-character message cap even when JSON-escaped to 6 bytes per character.
  static MAX_FRAME_BYTES = 8 * 1024 * 1024;
  // Claude Code drops its own idle subscriptions after 12 hours without a notice.
  static IDLE_SUBSCRIPTION_TTL = 12 * 60 * 60;

  pid: number;
  home_dir: string;
  sessions_dir: string;
  on_inbound_message?: (event: InboundEvent) => any;
  as_bridge: boolean;
  read_only: boolean;
  project_path: string;
  session_name: string;
  bridge_socket_path: string;
  store: MessageStore | null = null;
  response_store: ResponseStore | Map<string, MessageEntry>;
  session_id?: string;
  active_peers: Record<string, PeerRecord> = {};
  session_json_path: string | null = null;
  session_key_path: string | null = null;
  named_descriptor_path: string | null = null;
  registered_token: string | null = null;
  registered_pid?: number;
  require_auth: boolean;
  listener_error: string | null = null;
  agent?: string | null;
  agent_version?: string | null;

  private _socket_identity: [number, number] | null = null;
  private _background_tasks = new Set<Promise<any>>();
  private _listening = false;
  // DEVIATION: asyncio.Future -> stored promise resolvers keyed by msg_id.
  private _idle_waiters = new Map<string, (value: any) => void>();
  private _idle_subscribers = new Map<string, IdleSubscriber>();
  private _is_clashing = false;
  private _server: net.Server | null = null;

  constructor(opts?: ClaudeClientOptions) {
    // DEVIATION: Python keyword arguments become one options object. Field
    // semantics are identical to claude_chatter/client.py __init__.
    opts = opts ?? {};
    this.pid = process.pid;
    this.home_dir = os.homedir();
    this.sessions_dir = path.join(this.home_dir, ".claude", "sessions");
    this.on_inbound_message = opts.on_inbound_message;
    this.as_bridge = opts.as_bridge ?? true;
    this.read_only = opts.read_only ?? false;
    this.project_path = opts.project_path || process.env.CHATTER_PROJECT_PATH || process.cwd();
    this.require_auth = opts.require_auth ?? false;

    const env_name = process.env.CHATTER_SESSION_NAME;
    const explicit_name = opts.session_name || env_name;
    this.session_name = explicit_name || this._derive_default_session_name();

    const env_socket = process.env.CHATTER_BRIDGE_SOCKET;
    if (opts.bridge_socket_path) {
      this.bridge_socket_path = opts.bridge_socket_path;
    } else if (env_socket) {
      this.bridge_socket_path = env_socket;
    } else {
      this.bridge_socket_path = this._get_default_socket_path(this.pid, this.session_name);
    }

    const enable_storage = opts.enable_storage ?? true;
    if (enable_storage) {
      this.store = new MessageStore(
        opts.db_path || process.env.CHATTER_DB_PATH || path.join(this.home_dir, ".claude", "chatter-messages.db"),
        this.read_only
      );
      if (!this.read_only) {
        this.store.prune();
      }
      if (opts.session_id) {
        this.session_id = opts.session_id;
      } else if (this._is_clashing) {
        this.session_id = crypto.randomUUID();
      } else {
        const existing_id = this.store.resolve_session_id(this.session_name);
        if (existing_id) {
          this.session_id = existing_id;
        } else {
          this.session_id = this._pick_session_id(explicit_name);
        }
      }
      if (!this.read_only) {
        this.store.ensure_session(this.session_name, this._cwd_digest(), this.session_id);
        if (this.as_bridge && !this._is_clashing && !explicit_name) {
          this.persist_default_session_name(this.session_name);
          this.persist_session_id(this.session_id!);
        }
      }
      const initial_messages = this.store.load_session_messages(this.session_id || this.session_name);
      this.response_store = new ResponseStore({
        store: this.store,
        session_name: this.session_name,
        session_id: this.session_id,
        cwd_digest: this._cwd_digest(),
        initial: initial_messages,
      });
    } else {
      this.store = null;
      this.session_id = opts.session_id || this._pick_session_id(explicit_name);
      this.response_store = new Map();
    }
  }

  get persistence_error(): string | null {
    if (this.store && this.store.is_disabled()) {
      return this.store.last_error || "MessageStore is disabled";
    }
    return null;
  }

  private _find_project_path(): string {
    return this.project_path || process.env.CHATTER_PROJECT_PATH || process.cwd();
  }

  static read_persisted_session_name(project_path?: string | null): string {
    const p = project_path || process.env.CHATTER_PROJECT_PATH || process.cwd();
    const digest = sha1_prefix8(p);
    const name_path = path.join(os.homedir(), ".claude", "chatter-session-names", `${digest}.name`);
    try {
      return fs.readFileSync(name_path, "utf-8").trim();
    } catch {
      return "";
    }
  }

  static resolve_session_name(explicit_name?: string | null, project_path?: string | null, db_path?: string | null): string {
    if (explicit_name) return explicit_name;
    const env_name = process.env.CHATTER_SESSION_NAME;
    if (env_name) return env_name;

    const p = project_path || process.env.CHATTER_PROJECT_PATH || process.cwd();
    const digest = sha1_prefix8(p);

    const sessions_dir = path.join(os.homedir(), ".claude", "sessions");
    const live_candidates = new Set<string>();
    if (fs.existsSync(sessions_dir)) {
      for (const desc_file of glob(path.join(sessions_dir, "bridge-*.json"))) {
        try {
          const data = JSON.parse(fs.readFileSync(desc_file, "utf-8"));
          const raw_pid = data.pid;
          if (!raw_pid || !ClaudeWire.is_pid_alive(raw_pid, data.procStart)) continue;
          if (data.kind === "interactive") continue;
          const desc_proj = data.projectPath || data.cwd || "";
          const desc_digest = data.cwdDigest || "";
          if (desc_digest === digest || (desc_proj && fs.realpathSync(desc_proj) === fs.realpathSync(p))) {
            const name = data.name;
            if (name) live_candidates.add(name);
          }
        } catch {
          continue;
        }
      }
    }

    if (live_candidates.size === 1) {
      return [...live_candidates][0];
    } else if (live_candidates.size > 1) {
      const candidates_str = [...live_candidates].sort().join(", ");
      process.stderr.write(
        `Multiple live bridge sessions found for this workspace (${candidates_str}). Please specify --name to disambiguate.\n`
      );
      return "";
    }

    const db_file = db_path || process.env.CHATTER_DB_PATH || path.join(os.homedir(), ".claude", "chatter-messages.db");
    if (fs.existsSync(db_file)) {
      try {
        // DEVIATION: Python opens the sqlite file with a mode=ro URI; here a
        // read-only MessageStore runs the identical query.
        const store = new MessageStore(db_file, true);
        try {
          const found = store.resolve_session_by_cwd_digest(digest);
          if (found) return found;
        } finally {
          store.close();
        }
      } catch {
        /* pass */
      }
    }

    const persisted = ClaudeClient.read_persisted_session_name(p);
    if (persisted) return persisted;

    return "";
  }

  private _project_path(): string {
    return this._find_project_path();
  }

  private _cwd_digest(): string {
    return sha1_prefix8(this._project_path());
  }

  private _ensure_names_dir(): string {
    const d = path.join(this.home_dir, ".claude", "chatter-session-names");
    try {
      fs.mkdirSync(d, { recursive: true });
    } catch {
      /* OSError in Python */
    }
    return d;
  }

  private _persisted_name_path(cwd_digest: string): string {
    return path.join(this._ensure_names_dir(), `${cwd_digest}.name`);
  }

  private _persisted_id_path(cwd_digest: string): string {
    return path.join(this._ensure_names_dir(), `${cwd_digest}.id`);
  }

  private _pick_session_id(explicit_name?: string | null): string {
    if (this._is_clashing) return crypto.randomUUID();
    if (!explicit_name || explicit_name === ClaudeClient.read_persisted_session_name(this.project_path)) {
      return this._derive_session_id();
    }
    return crypto.randomUUID();
  }

  private _derive_session_id(): string {
    const id_path = this._persisted_id_path(this._cwd_digest());
    try {
      const sid = fs.readFileSync(id_path, "utf-8").trim();
      if (sid) return sid;
    } catch {
      /* OSError in Python */
    }
    const sid = crypto.randomUUID();
    if (this.as_bridge && !this.read_only) {
      try {
        fs.writeFileSync(id_path, sid);
      } catch {
        /* ignore */
      }
    }
    return sid;
  }

  private _derive_default_session_name(): string {
    let persisted = "";
    try {
      persisted = fs.readFileSync(this._persisted_name_path(this._cwd_digest()), "utf-8").trim();
    } catch {
      persisted = "";
    }
    if (!persisted) {
      persisted = this._random_session_name();
      if (this.as_bridge && !this.read_only) {
        this.persist_default_session_name(persisted);
      }
    }
    if (this._session_name_in_use(persisted, this.as_bridge)) {
      this._is_clashing = true;
      return this._random_session_name();
    }
    return persisted;
  }

  private _random_session_name(): string {
    const basename = path.basename(this._project_path()).replace(/[^A-Za-z0-9._-]/g, "-") || "root";
    let suffix = "";
    for (let i = 0; i < 2; i++) {
      // secrets.choice over ascii_lowercase + digits.
      suffix += CHARSETS[crypto.randomInt(CHARSETS.length)];
    }
    return `${basename}-${suffix}`;
  }

  static _static_is_pid_alive(pid?: number | null, proc_start?: string | null): boolean {
    return ClaudeWire.is_pid_alive(pid, proc_start);
  }

  private _is_pid_alive(pid?: number | null, proc_start?: string | null): boolean {
    return ClaudeWire.is_pid_alive(pid, proc_start);
  }

  /**
   * DEVIATION: Python blocks with time.sleep(); Node is single-threaded, so
   * sleepSync() (Atomics.wait) keeps this method synchronous and the
   * constructor call graph identical to the Python one.
   */
  private _session_name_in_use(name: string, wait_if_same_cwd = false, max_wait = 1.5, poll_interval = 0.1): boolean {
    const start_time = Date.now() / 1000;
    for (;;) {
      let in_use_by_other = false;
      let same_cwd = false;
      for (const file_path of glob(path.join(this.sessions_dir, "*.json"))) {
        let meta: any;
        try {
          meta = JSON.parse(fs.readFileSync(file_path, "utf-8"));
        } catch {
          continue;
        }
        const pid = meta.pid;
        const proc_start = meta.procStart;
        if (meta.name === name && pid !== this.pid && this._is_pid_alive(pid, proc_start)) {
          in_use_by_other = true;
          const desc_proj = meta.projectPath || meta.cwd || "";
          const desc_digest = meta.cwdDigest || "";
          if ((desc_digest && desc_digest === this._cwd_digest()) ||
              (desc_proj && fs.realpathSync(desc_proj) === fs.realpathSync(this._project_path()))) {
            same_cwd = true;
          }
          break;
        }
      }

      if (!in_use_by_other) return false;

      if (!wait_if_same_cwd || !same_cwd || Date.now() / 1000 - start_time >= max_wait) {
        return true;
      }

      sleepSync(poll_interval * 1000);
    }
  }

  persist_default_session_name(name: string): void {
    try {
      fs.writeFileSync(this._persisted_name_path(this._cwd_digest()), name);
      logger.info(`Persisted '${name}' as this workspace's default session name.`);
    } catch (e: any) {
      logger.error(`Failed to persist session name '${name}': ${e}`);
    }
  }

  persist_session_id(session_id: string): void {
    try {
      fs.writeFileSync(this._persisted_id_path(this._cwd_digest()), session_id);
      logger.info(`Persisted '${session_id}' as this workspace's session id.`);
    } catch (e: any) {
      logger.error(`Failed to persist session id '${session_id}': ${e}`);
    }
  }

  private _get_default_socket_path(pid: number, session_name?: string | null): string {
    const sname = (session_name || this.session_name || "bridge").replace(/\//g, "-");
    try {
      const uid = process.getuid!(); // DEVIATION: os.getuid() is POSIX-only; Windows throws and falls through.
      const cc_socks_dir = `/run/user/${uid}/cc-socks`;
      if (is_writable(cc_socks_dir)) {
        return path.join(cc_socks_dir, `bridge-${sname}-${pid}.sock`);
      }

      const fallback_dir = "/tmp/cc-socks";
      fs.mkdirSync(fallback_dir, { recursive: true });
      return path.join(fallback_dir, `bridge-${sname}-${pid}.sock`);
    } catch {
      /* ignore */
    }
    return `/tmp/bridge_${sname}-${pid}.sock`;
  }

  /**
   * Scans workspace configurations, checks if tracking PIDs are alive,
   * and systematically cleans up orphaned or dead sockets and key files.
   */
  async verify_and_purge_sessions(): Promise<Record<string, PeerRecord>> {
    logger.info("Running proactive session structural analysis...");
    if (!fs.existsSync(this.sessions_dir)) {
      logger.warning(`Sessions directory does not exist: ${this.sessions_dir}`);
      this.active_peers = {};
      return {};
    }

    const live_by_pid = new Map<number, PeerRecord>();
    const json_files = glob(path.join(this.sessions_dir, "*.json"));
    let purged_count = 0;
    const local_domain = ClaudeWire.local_pid_domain();

    for (const file_path of json_files) {
      try {
        const meta = JSON.parse(fs.readFileSync(file_path, "utf-8"));

        if (ClaudeWire.in_foreign_pid_domain(meta, local_domain)) continue;

        const pid = meta.pid;
        const proc_start = meta.procStart;
        const sock_path = meta.messagingSocketPath ?? null;
        const name = meta.name ?? `session-${pid}`;
        const session_id = meta.sessionId ?? "";
        const cwd = meta.cwd ?? "";

        if (pid && this._is_pid_alive(pid, proc_start)) {
          const discovered_keys = glob(path.join(this.sessions_dir, `${pid}.*.key`));

          let token = "";
          if (discovered_keys.length) {
            try {
              const key_raw = fs.readFileSync(discovered_keys[0], "utf-8").trim();
              try {
                const key_data = JSON.parse(key_raw);
                if (key_data && typeof key_data === "object" && !Array.isArray(key_data) && "peerToken" in key_data) {
                  token = key_data.peerToken;
                } else {
                  token = key_raw;
                }
              } catch {
                token = key_raw;
              }
            } catch (kerr: any) {
              logger.error(`Failed to read key file ${discovered_keys[0]}: ${kerr}`);
            }
          }

          live_by_pid.set(pid, {
            name,
            pid,
            sessionId: session_id,
            socket: sock_path,
            token,
            cwd,
            kind: meta.kind ?? "interactive",
            ...ClaudeWire.descriptor_identity(meta),
            updatedAt: meta.updatedAt ?? null,
            status: meta.status ?? "active",
            jobId: meta.jobId ?? null,
            parkedJobId: meta.parkedJobId ?? null,
          });
        } else {
          logger.warning(`Purging dead session files for PID ${pid}`);
          try {
            fs.unlinkSync(file_path);
            purged_count += 1;
          } catch (e: any) {
            logger.error(`Failed to remove stale session file ${file_path}: ${e}`);
          }

          if (pid) {
            for (const key_file of glob(path.join(this.sessions_dir, `${pid}.*.key`))) {
              try {
                fs.unlinkSync(key_file);
                logger.info(`Purged stale key file: ${key_file}`);
              } catch (e: any) {
                logger.error(`Failed to remove stale key file ${key_file}: ${e}`);
              }
            }
          }
        }
      } catch (e: any) {
        logger.error(`Error checking session file ${file_path}: ${e}`);
      }
    }

    const current_sessions = ClaudeWire.index_peers(live_by_pid.values());
    this.active_peers = current_sessions;
    logger.info(`Session analysis complete. Active peers: ${Object.keys(current_sessions).length}, Purged: ${purged_count}`);
    return this.active_peers;
  }

  list_sessions(redact_tokens = true): Record<string, PeerRecord> {
    const peers = ClaudeWire.scan_sessions(this.sessions_dir);
    if (redact_tokens) {
      return ClaudeWire.redact_peers(peers);
    }
    return peers;
  }

  static redact_peers(peers: Record<string, PeerRecord>): Record<string, PeerRecord> {
    return ClaudeWire.redact_peers(peers);
  }

  private _resolve_session(session_identifier: string): PeerRecord | null {
    if (!this.active_peers || !Object.keys(this.active_peers).length) return null;

    if (session_identifier in this.active_peers) {
      return this.active_peers[session_identifier];
    }

    for (const peer of Object.values(this.active_peers)) {
      if (String(peer.pid) === String(session_identifier)) return peer;
    }

    for (const peer of Object.values(this.active_peers)) {
      if (peer.sessionId === session_identifier) return peer;
    }

    const same_name = Object.values(this.active_peers).filter((p) => p.name === session_identifier);
    if (same_name.length > 1) {
      throw new AmbiguousSessionError(session_identifier, same_name);
    }

    const session_lower = session_identifier.toLowerCase();
    const partial = Object.values(this.active_peers).filter((p) => p.name.toLowerCase().includes(session_lower));
    if (partial.length > 1) {
      throw new AmbiguousSessionError(session_identifier, partial);
    }
    return partial.length ? partial[0] : null;
  }

  /** Returns [peer, null] for a reachable target, or [null, error_result]. */
  private async _resolve_live_target(target: string): Promise<[PeerRecord | null, Record<string, any> | null]> {
    if (this.as_bridge) {
      await this.verify_and_purge_sessions();
    } else {
      this.active_peers = ClaudeWire.scan_sessions(this.sessions_dir);
    }

    let peer: PeerRecord | null;
    try {
      peer = this._resolve_session(target);
    } catch (e: any) {
      if (e instanceof AmbiguousSessionError) {
        return [
          null,
          {
            success: false,
            error:
              `Target '${target}' matches ${e.candidates.length} live sessions; address one by pid or sessionId.`,
            candidates: e.candidates.map((c) => ({ name: c.name, pid: c.pid, sessionId: c.sessionId ?? null, cwd: c.cwd ?? null })),
          },
        ];
      }
      throw e;
    }
    if (!peer) {
      logger.error(`Target session '${target}' is not reachable.`);
      return [
        null,
        {
          success: false,
          error: `Target session '${target}' not found among active sessions: ${Object.keys(this.active_peers).join(", ")}`,
        },
      ];
    }

    const socket_path = peer.socket;
    if (!socket_path || !fs.existsSync(socket_path)) {
      logger.error(`Socket path for '${peer.name}' does not exist: ${socket_path}`);
      return [
        null,
        {
          success: false,
          error: `Socket path '${socket_path}' for session '${peer.name}' does not exist on disk.`,
        },
      ];
    }
    return [peer, null];
  }

  /**
   * Subscribes to a one-shot notice for when `target` next goes idle and waits
   * for it. The notice is sent to this client's reply address, so a listener
   * must be bound.
   */
  async notify_when_idle(target: string, timeout?: number | null): Promise<Record<string, any>> {
    if (!this._listening) {
      return {
        success: false,
        error: "A bound listener is required: the idle notice is sent to this client's reply address.",
      };
    }
    const [peer, error] = await this._resolve_live_target(target);
    if (error) return error;

    const msg_id = crypto.randomUUID();
    const frame = {
      type: "control",
      msgV: 1,
      action: "notify_when_idle",
      from: `uds:${this.bridge_socket_path}`,
      msg_id,
      from_mode: "prompting",
    };
    // DEVIATION: asyncio.Future -> promise whose resolver is parked in the map.
    const waiter = new Promise<any>((resolve) => {
      this._idle_waiters.set(msg_id, resolve);
    });
    try {
      const writer = await open_unix_connection(peer!.socket);
      try {
        if (peer!.token) {
          writer.write(JSON.stringify({ type: "auth", token: peer!.token }) + "\n");
        }
        writer.write(JSON.stringify(frame) + "\n");
      } finally {
        await end_and_wait_closed(writer);
      }
      if (writer.errored) throw writer.errored;
      const notice = await with_timeout(waiter, timeout ?? null);
      return { success: true, target: peer!.name, msg_id, notice };
    } catch (e: any) {
      if (e?.name === "TimeoutError") {
        return { success: false, error: `No idle notice from '${peer!.name}' within ${timeout} seconds.` };
      }
      logger.error(`Failed to subscribe to idle notice from ${peer!.socket}: ${e}`);
      return { success: false, error: `Failed to send the subscription to ${peer!.socket}: ${e}` };
    } finally {
      this._idle_waiters.delete(msg_id);
    }
  }

  private _handle_control_frame(payload: Record<string, any>): void {
    const action = payload.action;
    if (action === "peer_idle_notice") {
      const resolve = this._idle_waiters.get(payload.orig_msg_id);
      if (resolve) {
        // DEVIATION: Future.set_result -> stored resolver call.
        resolve(payload);
        this._idle_waiters.delete(payload.orig_msg_id);
      } else {
        logger.info("Ignoring a peer_idle_notice that matches no pending subscription");
      }
    } else if (action === "notify_when_idle") {
      this._remember_idle_subscriber(payload);
    } else {
      logger.info(`Ignoring control frame with action ${JSON.stringify(action)}`);
    }
  }

  private _remember_idle_subscriber(payload: Record<string, any>): void {
    const reply = payload.from;
    const sub_id = payload.msg_id;
    if (typeof reply !== "string" || !reply.startsWith("uds:") || reply.length <= "uds:".length) {
      logger.info("Ignoring a notify_when_idle frame without a uds: reply address");
      return;
    }
    if (typeof sub_id !== "string" || !sub_id) {
      logger.info("Ignoring a notify_when_idle frame without a msg_id");
      return;
    }
    this._idle_subscribers.set(sub_id, {
      msg_id: sub_id,
      reply,
      from_mode: payload.from_mode ?? null,
      subscribed_at: Date.now() / 1000,
    });
    logger.info(`Remembered idle subscriber ${reply}`);
  }

  private _prune_idle_subscribers(): void {
    const cutoff = Date.now() / 1000 - ClaudeClient.IDLE_SUBSCRIPTION_TTL;
    for (const [sub_id, v] of [...this._idle_subscribers.entries()]) {
      if (v.subscribed_at < cutoff) this._idle_subscribers.delete(sub_id);
    }
  }

  pending_idle_subscriptions(): number {
    this._prune_idle_subscribers();
    return this._idle_subscribers.size;
  }

  /** The token a subscriber published in <pid>.<sha256 of its socket path>.key, or ''. */
  private _subscriber_token(reply_path: string): string {
    const digest = crypto.createHash("sha256").update(reply_path, "utf-8").digest("hex");
    for (const key_file of glob(path.join(this.sessions_dir, `*.${digest}.key`))) {
      try {
        const data = JSON.parse(fs.readFileSync(key_file, "utf-8"));
        const token = data && typeof data === "object" ? data.peerToken : null;
        if (typeof token === "string") return token;
      } catch {
        continue;
      }
    }
    return "";
  }

  /**
   * Sends one peer_idle_notice to every pending subscriber and drops each
   * subscription (one-shot). Returns {notified, failed: [{msg_id, reply, error}], pending}.
   */
  async publish_idle(finished_at_ms?: number | null, detail?: string | null): Promise<Record<string, any>> {
    this._prune_idle_subscribers();
    const subscribers = [...this._idle_subscribers.values()];
    this._idle_subscribers.clear();
    const finished_at = finished_at_ms != null ? finished_at_ms : Math.floor(Date.now());

    let notified = 0;
    const failed: Array<Record<string, any>> = [];
    for (const sub of subscribers) {
      const notice: Record<string, any> = {
        type: "control",
        msgV: 1,
        action: "peer_idle_notice",
        orig_msg_id: sub.msg_id,
        state: "idle",
        finished_at,
        from: `uds:${this.bridge_socket_path}`,
        from_mode: "prompting",
        msg_id: crypto.randomUUID(),
      };
      if (detail) notice.detail = detail;
      const reply_path = sub.reply.slice("uds:".length);
      try {
        const writer = await with_timeout(open_unix_connection(reply_path), 5.0);
        try {
          const token = this._subscriber_token(reply_path);
          if (token) {
            writer.write(JSON.stringify({ type: "auth", token }) + "\n");
          }
          writer.write(JSON.stringify(notice) + "\n");
        } finally {
          await end_and_wait_closed(writer);
        }
        if (writer.errored) throw writer.errored;
        notified += 1;
      } catch (e: any) {
        logger.error(`Failed to send an idle notice to ${sub.reply}: ${e}`);
        failed.push({ msg_id: sub.msg_id, reply: sub.reply, error: String(e?.message ?? e) || e?.name });
      }
    }
    return { notified, failed, pending: this._idle_subscribers.size };
  }

  /**
   * Dispatches a message frame to a verified target session via UNIX socket.
   * DEVIATION: Python's keyword-only `session_identifier` / `priority` become
   * fields of the third options object; everything else maps 1:1.
   */
  async send_message(
    target_session?: string | null,
    message_content?: string | null,
    opts?: { session_identifier?: string | null; priority?: string }
  ): Promise<Record<string, any>> {
    const target = target_session || opts?.session_identifier;
    if (!target) return { success: false, error: "Target session identifier required." };
    if (message_content == null) return { success: false, error: "Message content required." };

    const priority = opts?.priority ?? "next";
    const [peer, error] = await this._resolve_live_target(target);
    if (error) return error;
    const socket_path = peer!.socket as string;

    const msg_id = crypto.randomUUID();
    const from_uri = this._listening ? `uds:${this.bridge_socket_path}` : null;
    const from_attr = from_uri ? `from="${from_uri}" ` : "";
    const wrapped_content =
      `<cross-session-message ${from_attr}from-name="${this.session_name}" ` +
      `from-mode="prompting">\n${message_content}\n</cross-session-message>`;
    const message_frame: Record<string, any> = {
      msgV: 1,
      msg_id,
      type: "user",
      message: { role: "user", content: wrapped_content },
      priority,
    };
    if (from_uri) message_frame.from = from_uri;

    const frame_bytes = Buffer.from(JSON.stringify(message_frame) + "\n", "utf-8");
    if (frame_bytes.length > ClaudeClient.MAX_FRAME_BYTES) {
      return {
        success: false,
        error: `Message too large: the frame is ${frame_bytes.length} bytes, the limit is ${ClaudeClient.MAX_FRAME_BYTES} bytes.`,
      };
    }

    try {
      const writer = await open_unix_connection(socket_path);
      const peer_token = peer!.token;
      if (peer_token) {
        writer.write(JSON.stringify({ type: "auth", token: peer_token }) + "\n");
      }
      writer.write(frame_bytes);

      try {
        // Wait up to 2s for an instant ACK line; its content is only logged.
        const ack = await first_line(writer, 2.0);
        if (ack) {
          logger.info(`Received instant ACK from ${peer!.name}: ${ack.trim()}`);
        }
      } catch {
        /* asyncio.TimeoutError and friends are swallowed in Python too */
      }

      await end_and_wait_closed(writer);
      if (writer.errored) throw writer.errored;

      const entry: MessageEntry = {
        direction: "outbound",
        status: "dispatched",
        msg_id,
        target_session: peer!.name,
        target_pid: peer!.pid,
        content: message_content,
        response: "",
        timestamp: Date.now() / 1000,
      };
      if (realpath_safe(socket_path) !== realpath_safe(this.bridge_socket_path)) {
        // A self-send reuses msg_id for the inbound entry; storing this one would overwrite it.
        (this.response_store as ResponseStore).set(msg_id, entry);
      }
      logger.info(`Successfully dispatched message ${msg_id} to ${peer!.name}`);

      return {
        success: true,
        msg_id,
        target: peer!.name,
        status: "dispatched",
        detail: entry,
      };
    } catch (e: any) {
      logger.error(`IPC injection crash sending to ${socket_path}: ${e}`);
      return {
        success: false,
        error: `Failed to send message over Unix socket to ${socket_path}: ${e}`,
      };
    }
  }

  /** Alias kept from the Python class body (`send_to_claude = send_message`). */
  async send_to_claude(
    target_session?: string | null,
    message_content?: string | null,
    opts?: { session_identifier?: string | null; priority?: string }
  ): Promise<Record<string, any>> {
    return this.send_message(target_session, message_content, opts);
  }

  register_session_descriptor(
    session_name = "bridge",
    kind = "bg",
    agent?: string | null,
    agent_version?: string | null
  ): void {
    this.agent = agent || this.agent || process.env.CHATTER_AGENT || null;
    this.agent_version = agent_version || this.agent_version || process.env.CHATTER_AGENT_VERSION || null;
    const sanitized = session_name || this.session_name || "bridge";
    const [json_p, key_p, named_p, tok] = ClaudeWire.register_descriptor(
      this.sessions_dir,
      sanitized,
      this.pid,
      this.bridge_socket_path,
      kind,
      this._project_path(),
      this._cwd_digest(),
      this.session_id ?? null,
      this.agent,
      this.agent_version
    );
    this.session_json_path = json_p;
    this.session_key_path = key_p;
    this.named_descriptor_path = named_p;
    this.registered_token = tok;
    this.registered_pid = this.pid;
    logger.info(`Registered session descriptor '${sanitized}' (PID ${this.pid}) in ${this.sessions_dir}`);
  }

  cleanup_session_descriptor(): void {
    ClaudeWire.cleanup_descriptor(this.session_json_path, this.session_key_path, this.named_descriptor_path);
  }

  private _auth_token_valid(payload: Record<string, any>): boolean {
    if (!this.registered_token) return !this.require_auth;
    const presented = payload.token ?? payload.peerToken;
    if (typeof presented !== "string") return false;
    // secrets.compare_digest -> crypto.timingSafeEqual with a length guard.
    const a = Buffer.from(presented, "utf-8");
    const b = Buffer.from(this.registered_token, "utf-8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /**
   * DEVIATION: Python takes (reader, writer) asyncio streams; Node hands the
   * net.Socket to the connection callback, so this takes the socket and does
   * its own NDJSON line buffering (including the MAX_FRAME_BYTES overflow
   * guard that asyncio's StreamReader limit provides in Python).
   */
  async handle_inbound_client(socket: net.Socket): Promise<void> {
    let authenticated = false;
    try {
      const peer_pid = ClaudeWire.peer_pid(socket);
      let peer_session: PeerRecord | null = null;
      if (peer_pid) {
        peer_session = ClaudeWire.match_session_by_pid(peer_pid, ClaudeWire.scan_sessions(this.sessions_dir));
      }

      await new Promise<void>((resolve) => {
        // Raw bytes: decoding per chunk would corrupt multibyte characters split across chunks.
        let buf: Buffer = Buffer.alloc(0);
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          socket.removeListener("data", onData);
          socket.removeListener("end", onEnd);
          socket.removeListener("close", onClose);
          socket.removeListener("error", onError);
          resolve();
        };

        const process_line = (line_str: string): boolean => {
          // Returns false when the connection must close (Python `break`).
          line_str = line_str.trim();
          if (!line_str) return true;

          let payload: any;
          try {
            payload = JSON.parse(line_str);
          } catch {
            logger.error("Received invalid JSON payload over inbound bridge socket");
            return true;
          }
          const frame_type = payload.type;

          if (frame_type === "auth") {
            if (!this._auth_token_valid(payload)) {
              logger.warning("Inbound peer sent an invalid auth token; closing connection");
              return false;
            }
            authenticated = true;
            logger.info("Inbound peer authenticated successfully.");
            return true;
          }

          if (this.require_auth && !authenticated) {
            logger.warning("Inbound frame before authentication; closing connection");
            return false;
          }

          if (frame_type === "control") {
            this._handle_control_frame(payload);
            return true;
          }

          try {
            const msg_id = payload.msg_id ?? `inbound_${crypto.randomUUID()}`;

            let msg_obj = payload.message ?? {};
            let content_val: any;
            if (msg_obj && typeof msg_obj === "object" && !Array.isArray(msg_obj)) {
              content_val = msg_obj.content ?? payload.content ?? "";
            } else {
              content_val = payload.content ?? String(msg_obj);
            }

            let sender = payload.sender ?? null;
            let from_mode: string | null = null;
            const wrapper_match = /^<cross-session-message\s+([^>]*)>\n([\s\S]*)\n<\/cross-session-message>$/.exec(
              content_val
            );
            if (wrapper_match) {
              const [, attrs, inner_text] = wrapper_match;
              if (sender == null) {
                const name_match = /from-name="([^"]*)"/.exec(attrs);
                sender = name_match ? name_match[1] : payload.from ?? "unknown";
              }
              const mode_match = /from-mode="([^"]*)"/.exec(attrs);
              from_mode = mode_match ? mode_match[1] : null;
              content_val = inner_text;
            }
            if (sender == null) sender = payload.from ?? "unknown";

            const claimed_sender = sender;
            const sender_verified = peer_session != null;
            if (sender_verified) {
              sender = peer_session!.name;
            }

            const now = Date.now() / 1000;
            const provenance = {
              claimed_sender,
              sender_verified,
              peer_pid,
              from_mode,
            };
            const event: InboundEvent = {
              msg_id,
              sender,
              content: content_val,
              timestamp: now,
              payload,
              ...provenance,
            };

            (this.response_store as ResponseStore).set(msg_id, {
              direction: "inbound",
              read: false,
              status: payload.status ?? "received",
              sender,
              content: content_val,
              payload,
              timestamp: now,
              ...provenance,
            });
            logger.info(`Buffered inbound response frame: ${msg_id}`);

            if (this.on_inbound_message) {
              try {
                const res = this.on_inbound_message(event);
                // DEVIATION: asyncio.ensure_future background task -> fire-and-forget
                // promise with error logging; Node promises are not cancellable.
                if (res && typeof res.then === "function") {
                  const task = (res as Promise<any>).catch((cb_err: any) => {
                    logger.error(`Inbound callback task failed: ${cb_err}`);
                  });
                  this._background_tasks.add(task);
                  task.finally(() => this._background_tasks.delete(task));
                }
              } catch (cb_err: any) {
                logger.error(`Inbound callback exception: ${cb_err}`);
              }
            }
          } catch (ex: any) {
            logger.error(`Error processing inbound frame payload: ${ex}`);
          }
          return true;
        };

        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length > ClaudeClient.MAX_FRAME_BYTES) {
            // Mirrors asyncio StreamReader limit -> ValueError on readline.
            logger.error(`Inbound frame exceeds ${ClaudeClient.MAX_FRAME_BYTES} bytes; closing connection`);
            socket.destroy();
            finish();
            return;
          }
          let idx;
          while ((idx = buf.indexOf(0x0a)) !== -1) {
            const line = buf.subarray(0, idx).toString("utf-8");
            buf = buf.subarray(idx + 1);
            if (!process_line(line)) {
              socket.end();
              finish();
              return;
            }
          }
        };
        const onEnd = () => finish();
        const onClose = () => finish();
        const onError = (err: any) => {
          if (err?.code === "ECONNRESET" || err?.code === "EPIPE" || err?.code === "ERR_STREAM_PREMATURE_CLOSE") {
            logger.info("Inbound peer connection closed.");
          } else {
            logger.error(`Error handling inbound traffic: ${err}`);
          }
          finish();
        };

        socket.on("data", onData);
        socket.once("end", onEnd);
        socket.once("close", onClose);
        socket.once("error", onError);
      });
    } catch (e: any) {
      logger.error(`Error handling inbound traffic: ${e}`);
    } finally {
      try {
        socket.end();
      } catch {
        /* ignore */
      }
    }
  }

  get_unread_messages(mark_read = true): Record<string, MessageEntry> {
    const unread: Record<string, MessageEntry> = {};
    for (const [msg_id, entry] of this.response_store.entries()) {
      if (entry.direction === "inbound" && !entry.read) {
        unread[msg_id] = entry;
      }
    }
    const sorted: Array<[string, MessageEntry]> = Object.entries(unread).sort(
      (a, b) => (a[1].timestamp ?? 0) - (b[1].timestamp ?? 0)
    );
    const result: Record<string, MessageEntry> = {};
    for (const [k, v] of sorted) result[k] = v;

    if (mark_read) {
      const to_mark = Object.keys(result);
      for (const msg_id of to_mark) {
        result[msg_id].read = true;
      }
      if (to_mark.length && this.response_store instanceof ResponseStore) {
        this.response_store.mark_read(to_mark);
      }
    }
    return result;
  }

  get_history(msg_id?: string | null, limit?: number | null, offset = 0): Record<string, any> {
    if (msg_id) {
      const entry = (this.response_store as ResponseStore).get(msg_id);
      const data: Record<string, MessageEntry> = entry ? { [msg_id]: entry } : {};
      const res: Record<string, any> = { history: data };
      if (this.persistence_error) res.persistence_error = this.persistence_error;
      return res;
    }

    let items = [...this.response_store.entries()];
    items.sort((a, b) => (b[1].timestamp ?? 0) - (a[1].timestamp ?? 0));
    if (offset > 0) items = items.slice(offset);
    if (limit != null) items = items.slice(0, limit);
    const history_dict: Record<string, MessageEntry> = {};
    for (const [k, v] of items) history_dict[k] = v;
    const res: Record<string, any> = { history: history_dict };
    if (this.persistence_error) res.persistence_error = this.persistence_error;
    return res;
  }

  rename_session_in_store(old_name: string, new_name: string): string | undefined {
    if (this.store) {
      this.session_id = this.store.rename_session(old_name, new_name, this.session_id ?? null);
    }
    this.persist_default_session_name(new_name);
    if (this.session_id) {
      this.persist_session_id(this.session_id);
    }
    if (this.response_store instanceof ResponseStore) {
      this.response_store.set_session_name(new_name, this.session_id ?? null);
    }
    return this.session_id;
  }

  rename_session(new_name: string): Record<string, any> {
    if (this.session_name === new_name) {
      return {
        success: true,
        message: `Session is already named '${new_name}'`,
        previous_name: this.session_name,
        new_name,
        pid: this.pid,
        descriptor_file: this.session_json_path ?? "",
      };
    }
    if (this._session_name_in_use(new_name)) {
      throw new SessionNameInUseError(
        `Cannot rename: session name '${new_name}' is currently in use by an active session.`
      );
    }

    const old_name = this.session_name;
    try {
      this.rename_session_in_store(old_name, new_name);
    } catch (e: any) {
      throw new StorageError(`Failed to rename session in storage: ${e}`);
    }

    this.cleanup_session_descriptor();
    this.session_name = new_name;
    this.register_session_descriptor(new_name);
    return {
      success: true,
      previous_name: old_name,
      new_name,
      pid: this.pid,
      descriptor_file: this.session_json_path ?? "",
    };
  }

  /** Blocks like Python's serve_forever(): resolves when the server closes. */
  async start_bridge_listener(): Promise<void> {
    if (fs.existsSync(this.bridge_socket_path)) {
      if (await this._socket_has_listener()) {
        const msg = `Something is already listening on ${this.bridge_socket_path}`;
        logger.error(`Bridge listener server error: ${msg}`);
        this.listener_error = msg;
        return;
      }
      try {
        fs.unlinkSync(this.bridge_socket_path);
      } catch (e: any) {
        logger.error(`Failed to remove stale bridge socket ${this.bridge_socket_path}: ${e}`);
      }
    }

    try {
      const server = net.createServer((sock) => {
        void this.handle_inbound_client(sock);
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.bridge_socket_path, () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      this._server = server;
      const created = fs.statSync(this.bridge_socket_path);
      this._socket_identity = [created.dev, created.ino];
      fs.chmodSync(this.bridge_socket_path, 0o600); // stat.S_IRUSR | stat.S_IWUSR
      logger.info(`Bridge server operational on: ${this.bridge_socket_path}`);
      this._listening = true;

      try {
        // Mirrors Python's `await server.serve_forever()`: block until the
        // server is closed from outside (stop_bridge_listener / signals).
        await new Promise<void>((resolve) => {
          server.once("close", () => resolve());
        });
      } finally {
        this._server = null;
      }
    } catch (e: any) {
      logger.error(`Bridge listener server error: ${e}`);
      this.listener_error = String(e?.message ?? e) || (e?.name ?? "Error");
    } finally {
      this._listening = false;
    }
  }

  private async _socket_has_listener(): Promise<boolean> {
    let sock: net.Socket;
    try {
      sock = await with_timeout(open_unix_connection(this.bridge_socket_path), 1.0);
    } catch {
      return false;
    }
    await end_and_wait_closed(sock).catch(() => undefined);
    return true;
  }

  /** Alias kept from the Python class body (`start_listener = start_bridge_listener`). */
  async start_listener(): Promise<void> {
    return this.start_bridge_listener();
  }

  /**
   * DEVIATION helper: asyncio cancels the listener task from outside; Node has
   * no task handle, so run_standalone() calls this to stop the server it owns.
   */
  async stop_bridge_listener(): Promise<void> {
    const server = this._server;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  cleanup_socket(): void {
    // DEVIATION: Python cancels pending asyncio tasks here. Node promises are
    // not cancellable, so the tracking set is only dropped; in-flight callback
    // promises settle on their own and log through their catch handlers.
    this._background_tasks.clear();

    if (this.store) {
      this.store.close();
    }
    const identity = this._socket_identity;
    this._socket_identity = null;
    if (identity === null) return;
    try {
      const current = fs.statSync(this.bridge_socket_path);
      if (current.dev === identity[0] && current.ino === identity[1]) {
        fs.unlinkSync(this.bridge_socket_path);
        logger.info(`Cleaned up socket file ${this.bridge_socket_path}`);
      }
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        logger.error(`Error removing socket file ${this.bridge_socket_path}: ${e}`);
      }
    }
  }
}

/** Resolves with the first received line, or rejects after timeoutSec. */
function first_line(sock: net.Socket, timeoutSec: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    }, timeoutSec * 1000);
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        cleanup();
        resolve(buf.slice(0, idx));
      }
    };
    const onClose = () => {
      cleanup();
      reject(Object.assign(new Error("closed"), { name: "Error" }));
    };
    function cleanup() {
      clearTimeout(timer);
      sock.removeListener("data", onData);
      sock.removeListener("close", onClose);
    }
    sock.on("data", onData);
    sock.once("close", onClose);
  });
}

function sha1_prefix8(text: string): string {
  return crypto.createHash("sha1").update(text, "utf-8").digest("hex").slice(0, 8);
}
