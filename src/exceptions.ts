/**
 * Exceptions for the claude-chatter library.
 *
 * Mirrors claude_chatter/exceptions.py (claude-chatter 0.5.0). Class names and
 * hierarchy are kept identical for tracing; Python exceptions become Error
 * subclasses carrying the same attributes.
 */

/** Base exception for all claude-chatter errors. */
export class ChatterError extends Error {
  constructor(message?: string) {
    super(message ?? "");
    this.name = "ChatterError";
  }
}

/** Raised when a target session name is already in use by an active session. */
export class SessionNameInUseError extends ChatterError {
  constructor(message?: string) {
    super(message ?? "");
    this.name = "SessionNameInUseError";
  }
}

/** A live-session record as indexed by ClaudeWire.index_peers / scan_sessions. */
export interface PeerRecord {
  [key: string]: any;
}

/** Raised when a target name matches more than one live session. */
export class AmbiguousSessionError extends ChatterError {
  target: string;
  candidates: PeerRecord[];

  constructor(target: string, candidates: PeerRecord[]) {
    super(`Target '${target}' matches ${candidates.length} live sessions`);
    this.name = "AmbiguousSessionError";
    this.target = target;
    this.candidates = candidates;
  }
}

/** Raised when an operation on message or session storage fails. */
export class StorageError extends ChatterError {
  constructor(message?: string) {
    super(message ?? "");
    this.name = "StorageError";
  }
}
