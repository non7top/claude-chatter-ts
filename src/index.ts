/**
 * claude-chatter: Generic peer messaging and session protocol library for Claude Code.
 *
 * TypeScript reference implementation ported from claude_chatter/__init__.py
 * (claude-chatter 0.5.0). Exports mirror the Python package's __all__.
 */
export { ClaudeWire } from "./wire";
export { ClaudeClient } from "./client";
export type { ClaudeClientOptions, InboundEvent } from "./client";
export { ClaudeMessagingProtocol } from "./protocol";
export { list_jobs } from "./jobs";
export { MessageStore, ResponseStore } from "./storage";
export type { MessageEntry } from "./storage";
export { AmbiguousSessionError, ChatterError, SessionNameInUseError, StorageError } from "./exceptions";
