/**
 * Stateless wire protocol and read-only session discovery for Claude Code.
 *
 * Mirrors claude_chatter/wire.py (claude-chatter 0.6.0): session descriptor
 * parsing from ~/.claude/sessions, process liveness verification via
 * /proc/<pid>/stat, and NDJSON frame serialization over UNIX domain sockets.
 *
 * DEVIATIONS (platform-level, all marked inline with "DEVIATION:"):
 *  - psutil is replaced by direct /proc reads plus process.kill(pid, 0) probes.
 *  - asyncio.open_unix_connection is replaced by a net.connect wrapper.
 *  - SO_PEERCRED has no Node binding; peer_pid() delegates to a pluggable
 *    resolver that defaults to the so-peercred add-on (see ClaudeWire.peerPidResolver).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import * as crypto from "node:crypto";
import { peerPid } from "so-peercred";
import { logger } from "./logging";
import type { PeerRecord } from "./exceptions";

const IS_LINUX = process.platform.startsWith("linux");

export const DEFAULT_AGENT = "claude-chatter";

/** DEVIATION: importlib.metadata.version("claude-chatter") becomes the version in this package's own package.json. */
export function library_version(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf-8"));
    return typeof pkg.version === "string" && pkg.version ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** `<tool version>/<library version>`; `na` stands in for a tool that gave no version. */
export function client_version(agent_version?: string | null): string {
  return `${agent_version || "na"}/${library_version()}`;
}

/**
 * DEVIATION: minimal stand-in for glob.glob(pattern). Supports a single
 * directory component with `*` wildcards in the basename (the only patterns
 * the Python code uses: "*.json", "<pid>.*.key", "bridge-*.json"). Results are
 * sorted, unlike Python's OS-order glob; sorting only makes discovery
 * deterministic, it does not change which files match.
 */
export function glob(pattern: string): string[] {
  const dir = path.dirname(pattern);
  const base = path.basename(pattern);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const re = new RegExp(
    "^" + base.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$"
  );
  return names.filter((n) => re.test(n)).map((n) => path.join(dir, n)).sort();
}

/** Mirrors dict.get(key, default): JSON null is a value, undefined means absent. */
function pyget(obj: any, key: string, dflt: any): any {
  const v = obj?.[key];
  return v === undefined ? dflt : v;
}

/** DEVIATION: replaces asyncio.open_unix_connection(socket_path). */
export function open_unix_connection(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ path: socketPath });
    const onError = (err: Error) => {
      sock.removeListener("connect", onConnect);
      reject(err);
    };
    const onConnect = () => {
      sock.removeListener("error", onError);
      // Without a listener a later EPIPE/ECONNRESET is an uncaught 'error' event; callers read sock.errored.
      sock.on("error", () => undefined);
      resolve(sock);
    };
    sock.once("error", onError);
    sock.once("connect", onConnect);
  });
}

/** Half-closes sock and resolves once it is closed; resolves at once if the peer already closed it. */
export function end_and_wait_closed(sock: net.Socket): Promise<void> {
  if (sock.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    sock.once("close", () => resolve());
    sock.end();
  });
}

/** DEVIATION: replaces asyncio.wait_for(coro, timeout). */
export function with_timeout<T>(p: Promise<T>, timeoutSec: number | null): Promise<T> {
  if (timeoutSec == null) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })),
      timeoutSec * 1000
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** Resolves with the first chunk of data, or rejects after timeoutSec. */
function first_data_or_timeout(sock: net.Socket, timeoutSec: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.removeListener("data", onData);
      reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
    }, timeoutSec * 1000);
    const onData = (chunk: Buffer) => {
      clearTimeout(timer);
      sock.removeListener("data", onData);
      resolve(chunk);
    };
    sock.once("data", onData);
  });
}

/** Reads a session key file and returns its peer token ('' when unreadable). */
function read_key_token(file_path: string): string {
  // The Python source duplicates this block inline at both discovery sites;
  // here it is one helper called from the same places.
  try {
    const key_raw = fs.readFileSync(file_path, "utf-8").trim();
    try {
      const key_data = JSON.parse(key_raw);
      if (key_data && typeof key_data === "object" && !Array.isArray(key_data) && "peerToken" in key_data) {
        return key_data.peerToken;
      }
      return key_raw;
    } catch {
      // json.JSONDecodeError: the file is a bare token string.
      return key_raw;
    }
  } catch (kerr: any) {
    logger.error(`Failed to read key file ${file_path}: ${kerr}`);
    return "";
  }
}

/** Field of /proc/<pid>/stat after the comm field, 0-based index. */
function proc_stat_fields(pid: number): string[] | null {
  try {
    const content = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const idx = content.lastIndexOf(")");
    if (idx < 0) return null;
    return content.slice(idx + 1).trim().split(/\s+/);
  } catch {
    return null;
  }
}

export class ClaudeWire {
  /** Stateless wire protocol operations and read-only session discovery. */

  /**
   * Hook standing in for Linux SO_PEERCRED (py: struct.unpack("3i", getsockopt(...))).
   * DEVIATION: Node.js exposes no SO_PEERCRED binding, so the default is the
   * so-peercred add-on, which returns null where it cannot read credentials
   * (inbound senders are then reported with sender_verified=false). Tests or
   * other bindings can replace it; null disables resolution.
   */
  static peerPidResolver: ((sock: net.Socket) => number | null) | null = peerPid;

  /**
   * Verifies if a process PID is currently alive.
   *
   * On Linux, when proc_start is provided and /proc/<pid>/stat exists,
   * verifies that field 22 (starttime) matches proc_start to guard against
   * PID reuse. Fallback: process.kill(pid, 0) plus a zombie check on the stat
   * state field (DEVIATION: replaces psutil.pid_exists + status() != ZOMBIE).
   */
  static is_pid_alive(pid?: number | null, proc_start?: string | null): boolean {
    if (!pid || !Number.isInteger(pid)) return false;

    if (IS_LINUX && proc_start) {
      const fields = proc_stat_fields(pid);
      if (fields) {
        // Field 22 of /proc/<pid>/stat is starttime: index 19 after comm.
        const actual_start = fields[19];
        if (actual_start !== String(proc_start)) return false;
      }
    }

    try {
      process.kill(pid, 0);
    } catch (err: any) {
      // EPERM means the process exists but belongs to another user.
      return err?.code === "EPERM";
    }
    if (IS_LINUX) {
      const fields = proc_stat_fields(pid);
      // Field 3 (index 2) is the run-state char; 'Z' == psutil.STATUS_ZOMBIE.
      if (fields && fields[2] === "Z") return false;
    }
    return true;
  }

  /** This process's pidDomain, or null where descriptors' pidDomain can't be compared (non-Linux). */
  static local_pid_domain(): string | null {
    return IS_LINUX ? ClaudeWire.compute_pid_domain(process.pid) : null;
  }

  /** True for a descriptor whose PID belongs to another PID namespace or machine. */
  static in_foreign_pid_domain(meta: Record<string, any>, local_domain: string | null): boolean {
    const domain = meta?.pidDomain;
    return Boolean(local_domain && domain && domain !== local_domain);
  }

  /**
   * PID of the process on the other end of a connected unix socket.
   * DEVIATION: see ClaudeWire.peerPidResolver - null when the resolver is unset or cannot read credentials.
   */
  static peer_pid(sock: net.Socket | null): number | null {
    if (sock == null || !ClaudeWire.peerPidResolver) return null;
    try {
      const pid = ClaudeWire.peerPidResolver(sock);
      return pid || null;
    } catch {
      return null;
    }
  }

  /** The live session that is, or is an ancestor of, the given process. */
  static match_session_by_pid(pid: number, sessions: Record<string, PeerRecord>): PeerRecord | null {
    const by_pid = new Map<number, PeerRecord>();
    for (const s of Object.values(sessions)) by_pid.set(s.pid, s);
    if (by_pid.has(pid)) return by_pid.get(pid)!;

    // DEVIATION: replaces psutil.Process(pid).parents() - walks the /proc ppid
    // chain instead (Linux only; elsewhere there is no ancestor information).
    if (!IS_LINUX) return null;
    const seen = new Set<number>([pid]);
    let cur = ClaudeWire.parent_pid(pid);
    while (cur && !seen.has(cur)) {
      if (by_pid.has(cur)) return by_pid.get(cur)!;
      seen.add(cur);
      cur = ClaudeWire.parent_pid(cur);
    }
    return null;
  }

  /** DEVIATION helper: ppid of a pid via /proc/<pid>/stat field 4, or null. */
  private static parent_pid(pid: number): number | null {
    const fields = proc_stat_fields(pid);
    if (!fields) return null;
    const ppid = parseInt(fields[1], 10); // field 4 (ppid) is index 1 after comm
    return Number.isFinite(ppid) && ppid > 0 ? ppid : null;
  }

  /** Keys peers by name; a name shared by several sessions is keyed name#pid for each. */
  static index_peers(peers: Iterable<PeerRecord>): Record<string, PeerRecord> {
    const list = [...peers];
    const counts = new Map<string, number>();
    for (const p of list) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    const out: Record<string, PeerRecord> = {};
    for (const p of list) {
      const key = counts.get(p.name) === 1 ? p.name : `${p.name}#${p.pid}`;
      out[key] = p;
    }
    return out;
  }

  /** The descriptor's `agent`, else `claude` for Claude Code's shape (version and peerProtocol), else `unknown`. */
  static resolve_agent(meta: Record<string, any>): string {
    const agent = meta.agent;
    if (typeof agent === "string" && agent) return agent;
    if ("version" in meta && "peerProtocol" in meta) return "claude";
    return "unknown";
  }

  /** The descriptor fields that say what kind of session this is, for the peer dict. */
  static descriptor_identity(meta: Record<string, any>): Record<string, any> {
    return {
      agent: ClaudeWire.resolve_agent(meta),
      version: meta.version ?? null,
      clientVersion: meta.clientVersion ?? null,
      entrypoint: meta.entrypoint ?? null,
      peerProtocol: meta.peerProtocol ?? null,
      peerFeatures: meta.peerFeatures ?? null,
    };
  }

  /**
   * Read-only scan of session descriptors in ~/.claude/sessions.
   * Validates process liveness without unlinking or modifying any files.
   */
  static scan_sessions(sessions_dir?: string | null): Record<string, PeerRecord> {
    if (!sessions_dir) {
      sessions_dir = path.join(os.homedir(), ".claude", "sessions");
    }

    if (!fs.existsSync(sessions_dir)) return {};

    const live_by_pid = new Map<number, PeerRecord>();
    const local_domain = ClaudeWire.local_pid_domain();
    for (const file_path of glob(path.join(sessions_dir, "*.json"))) {
      try {
        const meta = JSON.parse(fs.readFileSync(file_path, "utf-8"));

        if (ClaudeWire.in_foreign_pid_domain(meta, local_domain)) continue;

        const pid = meta.pid;
        const proc_start = meta.procStart;

        if (pid && !live_by_pid.has(pid) && ClaudeWire.is_pid_alive(pid, proc_start)) {
          const name = pyget(meta, "name", `session-${pid}`);
          const discovered_keys = glob(path.join(sessions_dir, `${pid}.*.key`));

          let token = "";
          if (discovered_keys.length) {
            token = read_key_token(discovered_keys[0]);
          }

          live_by_pid.set(pid, {
            name,
            pid,
            sessionId: pyget(meta, "sessionId", ""),
            socket: meta.messagingSocketPath ?? null,
            token,
            cwd: pyget(meta, "cwd", ""),
            kind: pyget(meta, "kind", "interactive"),
            ...ClaudeWire.descriptor_identity(meta),
            updatedAt: meta.updatedAt ?? null,
            status: pyget(meta, "status", "active"),
            jobId: meta.jobId ?? null,
            parkedJobId: meta.parkedJobId ?? null,
            descriptorFile: file_path,
          });
        }
      } catch (e: any) {
        logger.error(`Error reading session file ${file_path}: ${e}`);
      }
    }

    return ClaudeWire.index_peers(live_by_pid.values());
  }

  /** Returns a copy of peers without authentication tokens. */
  static redact_peers(peers: Record<string, PeerRecord>): Record<string, PeerRecord> {
    const out: Record<string, PeerRecord> = {};
    for (const [n, p] of Object.entries(peers)) {
      const copy: PeerRecord = { ...p };
      delete copy.token;
      out[n] = copy;
    }
    return out;
  }

  /**
   * Builds the pidDomain field matching real Claude Code descriptors:
   * linux:<machine-id>:pid:[<namespace-inode>]
   */
  static compute_pid_domain(pid: number): string {
    let machine_id = "local";
    try {
      machine_id = fs.readFileSync("/etc/machine-id", "utf-8").trim();
    } catch {
      /* OSError in Python */
    }
    let ns_part = `[${pid}]`;
    try {
      const ns_link = fs.readlinkSync(`/proc/${pid}/ns/pid`);
      const colon = ns_link.indexOf(":");
      ns_part = colon >= 0 ? ns_link.slice(colon + 1) : `[${pid}]`;
    } catch {
      /* OSError in Python */
    }
    return `linux:${machine_id}:pid:${ns_part}`;
  }

  /** Extracts field 22 (starttime) from /proc/<pid>/stat. */
  static compute_proc_start(pid: number): string {
    const fields = proc_stat_fields(pid);
    if (fields && fields.length > 19) return fields[19];
    return String(pid);
  }

  /**
   * Registers session descriptor and key files in sessions_dir.
   * Returns [json_path, key_path, named_descriptor_path, peer_token].
   */
  static register_descriptor(
    sessions_dir: string,
    session_name: string,
    pid: number,
    socket_path: string,
    kind = "bg",
    project_path?: string | null,
    cwd_digest?: string | null,
    session_id?: string | null,
    agent?: string | null,
    agent_version?: string | null
  ): [string, string, string, string] {
    fs.mkdirSync(sessions_dir, { recursive: true });
    const now = Math.floor(Date.now()); // int(time.time() * 1000)
    const token = crypto.randomUUID().replace(/-/g, ""); // uuid.uuid4().hex
    const sid = session_id || crypto.randomUUID();
    const sanitized_name = session_name.replace(/\//g, "-");

    const json_path = path.join(sessions_dir, `${pid}.json`);
    const socket_digest = crypto.createHash("sha256").update(socket_path, "utf-8").digest("hex");
    const key_path = path.join(sessions_dir, `${pid}.${socket_digest}.key`);
    const named_path = path.join(sessions_dir, `bridge-${sanitized_name}-${pid}.json`);

    const proc_start = ClaudeWire.compute_proc_start(pid);
    const pid_domain = ClaudeWire.compute_pid_domain(pid);

    const session_data: Record<string, any> = {
      pid,
      sessionId: sid,
      cwd: process.cwd(),
      projectPath: project_path || process.cwd(),
      cwdDigest: cwd_digest || "",
      startedAt: now,
      procStart: proc_start,
      version: "2.1.353",
      peerProtocol: 1,
      peerFeatures: ["notify_idle", "reply_across_default_dirs", "artifact_yield"],
      kind,
      entrypoint: "cli",
      agent: agent || DEFAULT_AGENT,
      clientVersion: client_version(agent_version),
      pidDomain: pid_domain,
      messagingSocketPath: socket_path,
      name: session_name,
      nameSource: "user",
      nameSince: now,
      status: "idle",
      updatedAt: now,
      statusUpdatedAt: now,
    };

    const key_data = {
      peerToken: token,
      procStart: proc_start,
      pidDomain: pid_domain,
    };

    fs.writeFileSync(json_path, JSON.stringify(session_data, null, 2));
    fs.writeFileSync(named_path, JSON.stringify(session_data, null, 2));
    // os.open(..., O_WRONLY | O_CREAT | O_TRUNC, 0o600): mode applies to new files.
    const fd = fs.openSync(key_path, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(key_data, null, 2));
    } finally {
      fs.closeSync(fd);
    }

    return [json_path, key_path, named_path, token];
  }

  /** Removes descriptor and key files if they exist. */
  static cleanup_descriptor(...paths: Array<string | null | undefined>): void {
    for (const p of paths) {
      if (p && fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch (e: any) {
          logger.error(`Failed to remove descriptor file ${p}: ${e}`);
        }
      }
    }
  }

  /**
   * Dispatches an NDJSON frame to target UNIX domain socket.
   * Does not expect or wait for in-band reply bytes.
   */
  static async send_frame(socket_path: string, frame: Record<string, any>, timeout = 10.0): Promise<void> {
    const writer = await with_timeout(open_unix_connection(socket_path), timeout);
    try {
      writer.write(JSON.stringify(frame) + "\n");
      // Python awaits writer.drain() then tries reader.readline() for up to 1s,
      // ignoring any reply. Node sockets buffer writes internally; the 1s wait
      // for a first data event mirrors the readline attempt.
      await first_data_or_timeout(writer, 1.0).catch(() => undefined);
    } finally {
      await end_and_wait_closed(writer);
    }
    if (writer.errored) throw writer.errored;
  }
}
