/**
 * Backward-compatibility alias module. Mirrors claude_chatter/protocol.py:
 * exports ClaudeMessagingProtocol = ClaudeClient.
 */
import { ClaudeClient } from "./client";

export { ClaudeClient };

/** Alias of ClaudeClient, kept for tracing parity with the Python package. */
export const ClaudeMessagingProtocol = ClaudeClient;
