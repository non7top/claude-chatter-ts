/**
 * CLI entry point for claude-chatter: argument parsing and mode dispatch.
 *
 * Mirrors claude_chatter/cli.py (claude-chatter 0.6.0). Each mode is a
 * command; list, jobs, inbox, history and send print a table, or JSON with
 * --json. --socket, --name, --db and --project-path go before or after the
 * command (argparse SUPPRESS semantics are reproduced by accepting the common
 * flags anywhere in argv).
 *
 * DEVIATION: argparse is replaced by a small hand-rolled parser (zero
 * dependencies); behaviour matches for the flags and commands this CLI uses.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ClaudeClient } from "./client";
import { jobs_table, messages_table, sessions_table } from "./render";
import { run_standalone } from "./standalone";
import { list_jobs } from "./jobs";
import { MessageStore } from "./storage";
import { logger } from "./logging";

// Mirrors cli.py's import-time logging.basicConfig with a RotatingFileHandler.
logger.setup_cli_logging();

interface CliArgs {
  command?: string;
  socket?: string;
  name?: string;
  db?: string;
  project_path?: string;
  agent?: string;
  agent_version?: string;
  json: boolean;
  positional: string[];
}

const USAGE = `usage: claude-chatter [--socket SOCKET] [--name NAME] [--db DB] [--project-path PROJECT_PATH] COMMAND ...

Claude Code peer messaging protocol and client CLI tool

commands:
  list [--agent AGENT]       List all active Claude Code sessions (only those of AGENT with --agent)
  jobs                      List Claude Code background jobs from ~/.claude/jobs
  inbox                      List unread inbound messages from persisted inbox
  history                    List full persisted message history
  send SESSION MESSAGE       Send message to target Claude Code session
  purge                      Proactively scan and purge dead session files
  standalone (daemon)        Run as standalone daemon listener
                             [--agent AGENT] [--agent-version VERSION]

options:
  --socket SOCKET            Path to bridge Unix socket
  --name NAME                Session name announced to Claude Code (default: derived from cwd)
  --db DB                    Path to SQLite database for message persistence
  --project-path PATH        Explicit project directory path
  --json                     Print JSON instead of a table`;

const COMMON_FLAGS: Record<string, keyof Omit<CliArgs, "command" | "json" | "positional">> = {
  "--socket": "socket",
  "--name": "name",
  "--db": "db",
  "--project-path": "project_path",
  "--agent": "agent",
  "--agent-version": "agent_version",
};

// argparse scopes these to subcommands; the hand-rolled parser accepts them anywhere and main() enforces the scope.
const FLAG_COMMANDS: Record<string, string[]> = {
  "--agent": ["list", "standalone", "daemon"],
  "--agent-version": ["standalone", "daemon"],
};

export function parse_args(argv: string[]): CliArgs {
  const args: CliArgs = { json: false, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--json") {
      args.json = true;
      continue;
    }
    if (token in COMMON_FLAGS) {
      const value = argv[++i];
      if (value == null || value.startsWith("--")) {
        process.stderr.write(`error: ${token} requires a value\n`);
        process.exit(2);
      }
      args[COMMON_FLAGS[token]] = value;
      continue;
    }
    if (token.startsWith("--") || token === "--") {
      process.stderr.write(`error: unrecognized argument: ${token}\n`);
      process.exit(2);
    }
    if (!args.command) {
      args.command = token;
      continue;
    }
    args.positional.push(token);
  }
  return args;
}

function _new_client(args: CliArgs): ClaudeClient {
  return new ClaudeClient({
    bridge_socket_path: args.socket,
    session_name: args.name,
    enable_storage: false,
    as_bridge: false,
    project_path: args.project_path,
  });
}

function _emit(args: CliArgs, data: any, table: (d: any) => string): void {
  process.stdout.write((args.json ? JSON.stringify(data, null, 2) : table(data)) + "\n");
}

async function _cmd_list(args: CliArgs): Promise<void> {
  const client = _new_client(args);
  let peers = client.list_sessions();
  if (args.agent) {
    peers = Object.fromEntries(Object.entries(peers).filter(([, p]) => p.agent === args.agent));
  }
  _emit(args, peers, sessions_table);
}

async function _cmd_jobs(args: CliArgs): Promise<void> {
  const client = _new_client(args);
  _emit(args, list_jobs(null, client.list_sessions()), jobs_table);
}

function _stored_messages(args: CliArgs): Record<string, any> {
  const target_name = ClaudeClient.resolve_session_name(args.name, args.project_path, args.db);
  if (!target_name) return {};
  const db_file =
    args.db || process.env.CHATTER_DB_PATH || path.join(os.homedir(), ".claude", "chatter-messages.db");
  if (!fs.existsSync(db_file)) return {};
  const store = new MessageStore(db_file, true);
  let msgs: Record<string, any>;
  try {
    msgs = store.load_session_messages(target_name);
  } finally {
    store.close();
  }
  const sorted: Record<string, any> = {};
  for (const [k, v] of Object.entries(msgs).sort((a, b) => (a[1].timestamp ?? 0) - (b[1].timestamp ?? 0))) {
    sorted[k] = v;
  }
  return sorted;
}

async function _cmd_inbox(args: CliArgs): Promise<void> {
  const all = _stored_messages(args);
  const unread: Record<string, any> = {};
  for (const [k, v] of Object.entries(all)) {
    if (v.direction === "inbound" && !v.read) unread[k] = v;
  }
  _emit(args, unread, messages_table);
}

async function _cmd_history(args: CliArgs): Promise<void> {
  _emit(args, _stored_messages(args), messages_table);
}

async function _cmd_purge(args: CliArgs): Promise<void> {
  const client = _new_client(args);
  const peers = await client.verify_and_purge_sessions();
  process.stdout.write(`Purge scan completed. Active sessions remaining: ${Object.keys(peers).length}\n`);
}

async function _cmd_send(args: CliArgs): Promise<void> {
  if (args.positional.length < 2) {
    process.stderr.write("error: send requires SESSION and MESSAGE arguments\n");
    process.exit(2);
  }
  const client = _new_client(args);
  const res = await client.send_message(args.positional[0], args.positional[1]);
  if (args.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  } else if (res.success) {
    process.stdout.write(`Sent ${res.msg_id} to ${res.target} (${res.status})\n`);
  } else {
    process.stderr.write(`Send failed: ${res.error}\n`);
  }
  if (!res.success) {
    process.exit(1);
  }
}

async function _cmd_standalone(args: CliArgs): Promise<void> {
  const client = new ClaudeClient({
    bridge_socket_path: args.socket,
    session_name: args.name,
    db_path: args.db,
    as_bridge: true,
    project_path: args.project_path,
  });
  try {
    await run_standalone(client, args.agent, args.agent_version);
  } catch (e: any) {
    // Python catches KeyboardInterrupt here too; SIGINT/SIGTERM are handled
    // inside run_standalone, so anything reaching this point is fatal.
    logger.error(`Fatal standalone server error: ${e}`);
    process.exit(1);
  }
}

const _COMMANDS: Record<string, (args: CliArgs) => Promise<void>> = {
  list: _cmd_list,
  jobs: _cmd_jobs,
  inbox: _cmd_inbox,
  history: _cmd_history,
  send: _cmd_send,
  purge: _cmd_purge,
  standalone: _cmd_standalone,
  daemon: _cmd_standalone,
};

export async function main(argv?: string[]): Promise<void> {
  const args = parse_args(argv ?? process.argv.slice(2));
  const handler = args.command ? _COMMANDS[args.command] : undefined;
  if (!handler) {
    if (args.command) {
      // argparse exits 2 on an invalid subcommand choice.
      process.stderr.write(`error: invalid command '${args.command}'\n\n${USAGE}\n`);
      process.exit(2);
    }
    process.stdout.write(USAGE + "\n");
    return;
  }
  for (const [flag, commands] of Object.entries(FLAG_COMMANDS)) {
    if (args[COMMON_FLAGS[flag]] !== undefined && !commands.includes(args.command!)) {
      process.stderr.write(`error: unrecognized argument: ${flag}\n`);
      process.exit(2);
    }
  }
  await handler(args);
}

if (require.main === module) {
  void main();
}
