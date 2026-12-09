/**
 * Read-only view of Claude Code background/daemon jobs (~/.claude/jobs/<id>/).
 *
 * Mirrors claude_chatter/jobs.py (claude-chatter 0.5.0). This is the data
 * behind the fleet list: done and blocked jobs have no live process, so they
 * are invisible to the session scan in protocol.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PeerRecord } from "./exceptions";

// Dropped on purpose: respawnFlags/providerEnv can carry launch settings, linkScanOffset is an internal cursor (linkScanPath is exposed as transcript_path).
const _JOB_FIELDS = [
  "name", "state", "detail", "output", "needs", "tempo", "intent", "cwd", "template",
  "sessionId", "createdAt", "updatedAt", "firstTerminalAt", "lastTerminalAt",
  "worktreePath", "worktreeBranch", "originCwd", "tokens", "suggestedReply",
] as const;

function _read_json(file_path: string): Record<string, any> | null {
  try {
    const data = JSON.parse(fs.readFileSync(file_path, "utf-8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function _last_timeline_entry(file_path: string): Record<string, any> | null {
  let tail: Buffer;
  try {
    const buf = fs.readFileSync(file_path);
    // Python seeks to max(0, size - 65536) and decodes with errors="replace";
    // Buffer.toString("utf-8") replaces invalid sequences the same way.
    tail = buf.subarray(Math.max(0, buf.length - 65536));
  } catch {
    return null;
  }
  const lines = tail.toString("utf-8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        delete entry.text;
        return entry;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/** True if the roster worker's pid exists and has the recorded start time (pid reuse guard). */
function _worker_alive(worker: Record<string, any>): boolean {
  try {
    const content = fs.readFileSync(`/proc/${parseInt(worker.pid, 10)}/stat`, "utf-8");
    const after_comm = content.slice(content.lastIndexOf(")") + 1).trim().split(/\s+/);
    return after_comm[19] === String(worker.procStart);
  } catch {
    return false;
  }
}

function _mtime(file_path?: string | null): number | null {
  try {
    // DEVIATION: os.stat().st_mtime is float seconds; Node's mtimeMs is ms.
    return file_path ? fs.statSync(file_path).mtimeMs / 1000 : null;
  } catch {
    return null;
  }
}

/**
 * One entry per job dir, newest update first. `running` is true when the daemon
 * roster has a worker for the job whose pid is alive with the recorded start
 * time; PR `pr_state` comes from Claude Code's own gh-pr-status-cache.json (may
 * be stale or absent). `live_sessions` is the verify_and_purge_sessions()
 * result; matching it by jobId/parkedJobId adds the live pid/kind/status of
 * the job's process, if any.
 */
export function list_jobs(claude_dir?: string | null, live_sessions?: Record<string, PeerRecord> | null): Array<Record<string, any>> {
  claude_dir = claude_dir || path.join(os.homedir(), ".claude");

  const live_by_job = new Map<string, PeerRecord>();
  for (const [, peer] of Object.entries(live_sessions ?? {})) {
    for (const key of ["jobId", "parkedJobId"]) {
      const job_id = peer[key];
      if (job_id) live_by_job.set(job_id, peer);
    }
  }

  const roster = _read_json(path.join(claude_dir, "daemon", "roster.json")) ?? {};
  const workers = roster.workers && typeof roster.workers === "object" ? roster.workers : {};
  const pr_cache = _read_json(path.join(claude_dir, "gh-pr-status-cache.json")) ?? {};

  const jobs: Array<Record<string, any>> = [];
  const jobs_root = path.join(claude_dir, "jobs");
  // Python globs claude_dir/jobs/*/state.json; iterate job dirs directly.
  let job_dirs: string[] = [];
  try {
    job_dirs = fs
      .readdirSync(jobs_root)
      .map((n) => path.join(jobs_root, n))
      .filter((p) => {
        try {
          return fs.statSync(p).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    job_dirs = [];
  }

  for (const job_dir of job_dirs) {
    const state_path = path.join(job_dir, "state.json");
    const state = _read_json(state_path);
    if (state == null) continue;
    const job_id = state.daemonShort || path.basename(job_dir);

    const job: Record<string, any> = { id: job_id };
    for (const field of _JOB_FIELDS) {
      if (field in state) job[field] = state[field];
    }
    const children: Array<Record<string, any>> = [];
    for (const c of state.children ?? []) {
      if (!c || typeof c !== "object") continue;
      const cached = c.kind === "pr" ? pr_cache[c.href] : undefined;
      children.push({
        id: c.id ?? null,
        kind: c.kind ?? null,
        href: c.href ?? null,
        pr_state: cached && typeof cached === "object" ? cached.state ?? null : null,
      });
    }
    job.children = children;
    const worker = workers[job_id];
    job.running = Boolean(worker && typeof worker === "object") && _worker_alive(worker);
    job.last_timeline = _last_timeline_entry(path.join(job_dir, "timeline.jsonl"));
    job.transcript_path = state.linkScanPath ?? null;
    job.transcript_mtime = _mtime(state.linkScanPath);

    const live = live_by_job.get(job_id);
    job.live = live == null ? null : {
      pid: live.pid ?? null,
      kind: live.kind ?? null,
      status: live.status ?? null,
    };
    jobs.push(job);
  }

  // Python sorts by `j.get("updatedAt") or ""` descending; plain string compare.
  jobs.sort((a, b) => {
    const av = (a.updatedAt as string) || "";
    const bv = (b.updatedAt as string) || "";
    return av < bv ? 1 : av > bv ? -1 : 0;
  });
  return jobs;
}
