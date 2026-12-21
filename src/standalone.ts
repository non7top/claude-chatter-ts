/**
 * Standalone daemon entry point: an explicit, user-invoked long-lived process
 * (tied to whatever TTY, process manager, or supervisor the user chooses to run
 * it under - nothing auto-spawns it). Runs the socket listener loop.
 *
 * Mirrors claude_chatter/standalone.py (claude-chatter 0.6.0).
 */
import { ClaudeClient } from "./client";
import { logger } from "./logging";

export async function run_standalone(
  client: ClaudeClient,
  agent?: string | null,
  agent_version?: string | null
): Promise<void> {
  client.register_session_descriptor(client.session_name, "bg", agent, agent_version);

  // DEVIATION: asyncio loop.add_signal_handler -> process signal listeners.
  let on_signal: () => void = () => undefined;
  const stop_promise = new Promise<void>((resolve) => {
    on_signal = () => {
      logger.info("Termination signal received. Initiating graceful shutdown...");
      resolve();
    };
  });
  const handlers: Record<string, () => void> = { SIGTERM: on_signal, SIGINT: on_signal };
  for (const sig of Object.keys(handlers)) {
    process.on(sig as NodeJS.Signals, handlers[sig]);
  }

  // Python races the listener task against a stop event with FIRST_COMPLETED.
  const listener_promise = client.start_bridge_listener(); // resolves when the server closes
  await Promise.race([listener_promise, stop_promise]);

  for (const sig of Object.keys(handlers)) {
    process.removeListener(sig as NodeJS.Signals, handlers[sig]);
  }

  // DEVIATION: Python cancels the pending listener task here; Node needs an
  // explicit close (see ClaudeClient.stop_bridge_listener).
  await client.stop_bridge_listener().catch(() => undefined);
  await listener_promise.catch(() => undefined);

  client.cleanup_session_descriptor();
  client.cleanup_socket();
  if (client.listener_error) {
    throw new Error(`Bridge listener failed: ${client.listener_error}`);
  }
  logger.info("Standalone daemon shut down gracefully.");
}
