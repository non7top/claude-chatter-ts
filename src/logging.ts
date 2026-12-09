/**
 * DEVIATION (module-level): replaces Python's `logging` package plus
 * `logging.handlers.RotatingFileHandler`.
 *
 * The Python code does `logger = logging.getLogger("claude_chatter")` in every
 * module and configures a stderr StreamHandler plus a RotatingFileHandler at
 * ~/.claude/logs/claude-chatter.log (5 MiB x 3 backups) in cli.py. Node has no
 * built-in equivalent, so this small shim provides the same surface:
 * `logger.info/warning/error(msg)` writing to stderr and, once
 * setup_cli_logging() has run (as cli.py does at import time), to the rotating
 * file as well. Log line format matches _LOG_FORMAT in cli.py:
 *   "%(asctime)s [%(levelname)s] [pid=%(process)d] %(message)s"
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MAX_BYTES = 5 * 1024 * 1024;
const BACKUP_COUNT = 3;

function asctime(): string {
  // Mirrors Python logging's default "%(asctime)s": "YYYY-MM-DD HH:MM:SS,mmm".
  const d = new Date();
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())},${pad(d.getMilliseconds(), 3)}`
  );
}

class RotatingFileHandler {
  private filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  write(line: string): void {
    try {
      let size = 0;
      try {
        size = fs.statSync(this.filePath).size;
      } catch {
        size = 0;
      }
      if (size >= MAX_BYTES) {
        // Rotate oldest-first: .2 -> .3, .1 -> .2, current -> .1.
        for (let i = BACKUP_COUNT - 1; i >= 1; i--) {
          const from = `${this.filePath}.${i}`;
          const to = `${this.filePath}.${i + 1}`;
          try {
            if (fs.existsSync(from)) fs.renameSync(from, to);
          } catch {
            /* ignore rotation errors like Python's raiseExceptions=False path */
          }
        }
        try {
          if (fs.existsSync(this.filePath)) {
            fs.renameSync(this.filePath, `${this.filePath}.1`);
          }
        } catch {
          /* ignore */
        }
      }
      fs.appendFileSync(this.filePath, line + "\n");
    } catch {
      // A broken log sink must never break the caller (Python: handleError swallows).
    }
  }
}

class ChatterLogger {
  private fileHandler: RotatingFileHandler | null = null;

  /** Mirrors cli.py's attempt to add a RotatingFileHandler at import time. */
  setup_cli_logging(): void {
    try {
      const logDir = path.join(os.homedir(), ".claude", "logs");
      fs.mkdirSync(logDir, { recursive: true });
      this.fileHandler = new RotatingFileHandler(path.join(logDir, "claude-chatter.log"));
    } catch {
      // OSError in Python: skip the file handler, keep stderr only.
    }
  }

  private emit(level: string, msg: string): void {
    const line = `${asctime()} [${level}] [pid=${process.pid}] ${msg}`;
    try {
      process.stderr.write(line + "\n");
    } catch {
      /* ignore */
    }
    this.fileHandler?.write(line);
  }

  info(msg: string): void {
    this.emit("INFO", msg);
  }

  warning(msg: string): void {
    this.emit("WARNING", msg);
  }

  error(msg: string): void {
    this.emit("ERROR", msg);
  }
}

/** Singleton standing in for logging.getLogger("claude_chatter"). */
export const logger = new ChatterLogger();
