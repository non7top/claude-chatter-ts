/**
 * Plain-text table output for the CLI.
 *
 * Mirrors claude_chatter/render.py (claude-chatter 0.6.0). Column tuples are
 * [header, getter] or [header, getter, drop_rank]; on a narrow terminal
 * columns with a rank are dropped, highest rank first. The last column is
 * never dropped.
 */
import * as os from "node:os";
import * as path from "node:path";

export type ColumnGetter = (row: any) => any;
export type Column = [string, ColumnGetter] | [string, ColumnGetter, number];

const _MAX_CELL = 40;
const _MIN_LAST = 12;
const _GAP = "  ";

export function cell(value: any): string {
  if (value == null || value === "") return "-";
  // " ".join(str(value).split()): collapse whitespace runs, trim ends.
  const s = String(value).replace(/\s+/g, " ").trim();
  return s === "" ? "" : s;
}

/** Epoch seconds from seconds, milliseconds or an ISO string; null if unreadable. */
function _epoch(value: any): number | null {
  if (typeof value === "boolean" || value == null || value === "") return null;
  if (typeof value === "number") {
    return value > 1e11 ? value / 1000 : value;
  }
  // DEVIATION: datetime.fromisoformat -> Date parsing. JS Date accepts the ISO
  // 8601 forms Claude Code writes, including a trailing Z (Python rewrites it
  // to +00:00 first for fromisoformat).
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.getTime() / 1000;
}

/** Epoch seconds or milliseconds, or an ISO string, as 'YYYY-MM-DD HH:MM:SS'. */
export function fmt_time(value: any): string {
  if (value == null || value === "") return "-";
  if (typeof value === "number") {
    const epoch = _epoch(value);
    if (epoch == null) return String(value);
    try {
      const d = new Date(epoch * 1000);
      const pad = (n: number) => String(n).padStart(2, "0");
      return (
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
        `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
      );
    } catch {
      return String(value);
    }
  }
  return String(value).slice(0, 19).replace("T", " ");
}

/** Age as '5s ago', '3m ago', '2h ago' or '4d ago'; '-' when there is no readable time. */
export function fmt_ago(value: any, now?: number | null): string {
  const then = _epoch(value);
  if (then == null) return "-";
  const age = Math.floor((now ?? Date.now() / 1000) - then);
  if (age < 1) return "now";
  for (const [unit, size] of [["d", 86400], ["h", 3600], ["m", 60]] as Array<[string, number]>) {
    if (age >= size) return `${Math.floor(age / size)}${unit} ago`;
  }
  return `${age}s ago`;
}

export function home_to_tilde(file_path: string): string {
  const home = os.homedir().replace(/[\\/]+$/, "");
  if (home && file_path === home) return "~";
  if (home && file_path.startsWith(home + path.sep)) return "~" + file_path.slice(home.length);
  return file_path;
}

function _clip(text: string, width: number): string {
  if (text.length <= width) return text;
  // Python: text[:max(width - 3, 0)] + "..." if width > 3 else text[:width]
  return width > 3 ? text.slice(0, Math.max(width - 3, 0)) + "..." : text.slice(0, width);
}

/**
 * Header plus one line per row, no wider than the terminal. The last column
 * takes the remaining width. When the table is too wide: shorten_last is
 * applied to the last column first, then ranked columns are dropped until the
 * last column (up to 40 characters) fits whole, then the others are narrowed
 * and the last column is clipped with '...'.
 */
export function render_table(
  columns: Column[],
  rows: any[],
  width?: number | null,
  shorten_last?: ((s: string) => string) | null
): string {
  if (width == null) {
    // DEVIATION: shutil.get_terminal_size(fallback=(120, 24)).columns.
    width = process.stdout.columns ?? 120;
  }
  const cells: string[][] = rows.map((row) => columns.map((col) => cell(col[1](row))));
  const headers = columns.map((col) => col[0]);
  const ranks = columns.map((col) => ((col as any).length > 2 ? (col as any)[2] : 0));
  let keep = columns.map((_, i) => i);
  const tail = keep[keep.length - 1];

  const natural = (i: number): number =>
    Math.max(headers[i].length, ...cells.map((r) => r[i].length), 0);
  const gaps = (idx: number[]): number => _GAP.length * (idx.length - 1);

  if (
    shorten_last &&
    keep.slice(0, -1).reduce((s, i) => s + Math.min(natural(i), _MAX_CELL), 0) + gaps(keep) + natural(tail) > width
  ) {
    for (const r of cells) {
      r[tail] = shorten_last(r[tail]);
    }
  }

  const fits = (idx: number[]): boolean =>
    idx.slice(0, -1).reduce((s, i) => s + Math.min(natural(i), _MAX_CELL), 0) +
      gaps(idx) +
      Math.min(natural(tail), _MAX_CELL) <= width;

  while (!fits(keep)) {
    const droppable = keep.slice(0, -1).filter((i) => ranks[i]);
    if (!droppable.length) break;
    // Python: keep.remove(max(droppable, key=ranks)) - first max wins.
    let worst = droppable[0];
    for (const i of droppable) if (ranks[i] > ranks[worst]) worst = i;
    keep.splice(keep.indexOf(worst), 1);
  }

  const widths = new Map<number, number>();
  for (const i of keep.slice(0, -1)) widths.set(i, Math.min(natural(i), _MAX_CELL));
  let total = [...widths.values()].reduce((a, b) => a + b, 0);
  while (widths.size && total + gaps(keep) + _MIN_LAST > width) {
    let widest = -1;
    for (const [i, w] of widths) if (widest < 0 || w > widths.get(widest)!) widest = i;
    if (widths.get(widest)! <= _GAP.length) break;
    widths.set(widest, widths.get(widest)! - 1);
    total -= 1;
  }
  const room = width - total - gaps(keep);
  widths.set(tail, Math.max(Math.min(natural(tail), room), _MIN_LAST));

  const line = (values: string[]): string =>
    keep.map((i) => _clip(values[i], widths.get(i)!).padEnd(widths.get(i)!)).join(_GAP).replace(/\s+$/, "");

  return [line(headers), ...cells.map(line)].join("\n");
}

export function sessions_table(peers: Record<string, any>, width?: number | null): string {
  const values = Object.values(peers);
  if (!values.length) return "(no active sessions)";
  const columns: Column[] = [
    ["NAME", (p) => p.name],
    ["PID", (p) => p.pid],
    ["AGENT", (p) => p.agent, 2],
    ["KIND", (p) => p.kind, 2],
    ["STATUS", (p) => p.status],
    ["SID", (p) => String(p.sessionId ?? "").slice(0, 4), 3],
    ["UPDATED", (p) => fmt_ago(p.updatedAt), 1],
    ["CWD", (p) => p.cwd],
  ];
  const rows = [...values].sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
  return render_table(columns, rows, width, home_to_tilde);
}

export function jobs_table(jobs: Array<Record<string, any>>, width?: number | null): string {
  if (!jobs.length) return "(no jobs)";
  const columns: Column[] = [
    ["ID", (j) => j.id],
    ["NAME", (j) => j.name],
    ["STATE", (j) => j.state],
    ["RUNNING", (j) => (j.running ? "yes" : "no"), 2],
    ["PID", (j) => (j.live ?? {}).pid, 3],
    ["UPDATED", (j) => fmt_ago(j.updatedAt), 1],
    ["DETAIL", (j) => j.detail],
  ];
  return render_table(columns, jobs, width);
}

/** One line per stored message, in the order given. */
export function messages_table(messages: Record<string, any>, width?: number | null): string {
  const entries = Object.entries(messages);
  if (!entries.length) return "(no messages)";
  const inbound = (m: any) => m.direction === "inbound";
  const columns: Column[] = [
    ["TIME", (m) => fmt_time(m.timestamp)],
    ["DIR", (m) => (inbound(m) ? "in" : "out")],
    ["PEER", (m) => (inbound(m) ? m.sender : m.target_session)],
    ["STATUS", (m) => m.status, 1],
    ["READ", (m) => (inbound(m) ? (m.read ? "yes" : "no") : null), 2],
    ["ID", (m) => m.msg_id, 3],
    ["CONTENT", (m) => m.content],
  ];
  const rows = entries.map(([k, m]) => ({ ...m, msg_id: m.msg_id ?? k }));
  return render_table(columns, rows, width);
}
