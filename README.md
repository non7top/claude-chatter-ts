# claude-chatter (TypeScript)

A TypeScript port of the [`claude-chatter`](https://pypi.org/project/claude-chatter/) 0.6.0 Python
package, kept as a **reference implementation** of the Claude Code peer-to-peer messaging protocol.

Every module mirrors its Python counterpart one-to-one, with identical class names, method names
(snake_case is preserved on purpose so the two implementations can be traced side by side), wire
formats, SQL statements and result dictionaries. Notable deviations are documented inline with
`DEVIATION:` comments and summarized below.

Versioning: major.minor follows the Python reference, which releases first (reference 0.6 means port 0.6.x); the patch is this port's own.

One runtime dependency, [`so-peercred`](https://github.com/non7top/so-peercred), which reads the peer
PID of a UNIX socket (`SO_PEERCRED`). Everything else is built in: UNIX domain sockets come from
`node:net`, persistence from `node:sqlite` (Node >= 22.13, the first 22.x release where it needs no flag).

## Install

```
npm install claude-chatter          # library
npm install --global claude-chatter # the `chatter` and `claude-chatter` commands
```

Releases are published from GitHub Actions with provenance. Check a package or a release tarball:

```
npm audit signatures
gh attestation verify claude-chatter-X.Y.Z.tgz --repo non7top/claude-chatter-ts
```

## The protocol, briefly

- **Discovery** - live sessions publish JSON descriptors in `~/.claude/sessions/<pid>.json` plus a
  named copy `bridge-<name>-<pid>.json`, and an auth key file `<pid>.<sha256(socket-path)>.key` holding
  `{"peerToken": ...}`. Descriptors carry `pid`, `procStart` (PID-reuse guard), `pidDomain`,
  `messagingSocketPath`, `name`, `kind`, `status`, job linkage, etc.
- **Transport** - NDJSON lines over UNIX domain sockets. A send opens the target's socket, optionally
  writes one `{"type":"auth","token":"..."}` line (token from the target's key file), then the message
  frame. An instant ACK line may come back and is only logged.
- **Message frames** - `{"msgV":1,"msg_id":...,"type":"user","message":{"role":"user","content":...},"priority":"next"}`
  where content is wrapped in `<cross-session-message from="uds:..." from-name="..." from-mode="prompting">...</cross-session-message>`.
- **Control frames** - `{"type":"control","action":"notify_when_idle",...}` subscribes for a one-shot
  `peer_idle_notice` delivered to the subscriber's reply socket (`from: "uds:<path>"`).
- **Mailbox** - inbound/outbound messages persist in SQLite (`~/.claude/chatter-messages.db`) with a
  `sessions` / `session_aliases` / `messages` schema (identical SQL to the Python package, so databases
  are interchangeable).

## Module map

| Python (claude_chatter/) | TypeScript (src/) | Notes |
| --- | --- | --- |
| `__init__.py` | `index.ts` | same public exports |
| `wire.py` (`ClaudeWire`) | `wire.ts` | discovery, descriptors, frame dispatch |
| `client.py` (`ClaudeClient`) | `client.ts` | listener, send/receive, identity persistence |
| `protocol.py` | `protocol.ts` | `ClaudeMessagingProtocol = ClaudeClient` alias |
| `storage.py` (`MessageStore`, `ResponseStore`) | `storage.ts` | SQLite mailbox; identical schema/statements |
| `jobs.py` (`list_jobs`) | `jobs.ts` | read-only view of `~/.claude/jobs` |
| `render.py` | `render.ts` | plain-text CLI tables |
| `standalone.py` (`run_standalone`) | `standalone.ts` | daemon entry point |
| `cli.py` | `cli.ts` | `chatter` / `claude-chatter` commands |
| `exceptions.py` | `exceptions.ts` | error hierarchy |
| - (stdlib `logging`) | `logging.ts` | **new**: stderr + rotating-file logger shim |

## Usage

```ts
import { ClaudeClient, ClaudeWire } from "claude-chatter";

// Stateless discovery
const sessions = ClaudeWire.scan_sessions();

// Initialize client node and send to an active session
const client = new ClaudeClient({ session_name: "my-worker" });
const res = await client.send_message("other-session", "Hello from claude-chatter-ts");

// Inbound message callback
const listener = new ClaudeClient({
  session_name: "listener",
  on_inbound_message: (event) => {
    console.log(`${event.sender}: ${event.content}`); // event.sender_verified, claimed_sender, ...
  },
});
await listener.start_bridge_listener(); // blocks like serve_forever() until stopped
```

Environment variables match the Python package: `CHATTER_SESSION_NAME`, `CHATTER_BRIDGE_SOCKET`,
`CHATTER_DB_PATH`, `CHATTER_PROJECT_PATH`.

## CLI

Both `claude-chatter` and `chatter` entry points are installed. Flags `--socket`, `--name`, `--db`
and `--project-path` go before or after the command; table output, or JSON with `--json`.

```
chatter list [--agent A]         # active sessions, with an AGENT column; only agent A with --agent
chatter jobs                     # background jobs from ~/.claude/jobs
chatter inbox                    # unread inbound messages
chatter history                  # full persisted message history
chatter send <target> "<text>"   # deliver a message to a live session
chatter purge                    # scan and purge dead session files
chatter standalone [--name N]    # run the daemon listener (alias: daemon)
chatter daemon --agent my-tool --agent-version 1.4.2   # name the agent and tool version it registers
```

The daemon writes `agent` (`--agent`, else `CHATTER_AGENT`, else `claude-chatter`) and `clientVersion`
(`<tool version>/<library version>`; the tool version comes from `--agent-version` or
`CHATTER_AGENT_VERSION`, `na` when neither is set) into its descriptor. Peers report `agent` as the
descriptor's value, else `claude` for a descriptor with `version` and `peerProtocol`, else `unknown`.

## Tests

`make test` runs the suite in a container. Build, CI and release details for contributors are in [AGENTS.md](AGENTS.md).

The test suite covers descriptor registration/discovery, PID-reuse guarding, end-to-end UDS message
delivery with auth tokens, and SQLite persistence/write-through. The upstream Python package ships a
much larger `tests/test_suite.py`; this port's suite is a focused smoke set for the same paths.

## Notable deviations from the Python original

All are marked inline with `DEVIATION:` comments; the wire protocol itself is unchanged.

1. **Keyword arguments → options objects.** `ClaudeClient(...)` and `ResponseStore(...)` take one
   options object (`ClaudeClientOptions`); `send_message`'s keyword-only extras become a third
   parameter. Method names stay snake_case for tracing.
2. **psutil → `/proc` + `process.kill`.** `is_pid_alive` reads `/proc/<pid>/stat` field 22 (starttime)
   and probes with `signal 0`, checking the zombie state field; ancestor lookup walks the `/proc` ppid
   chain (Linux only, like the rest of the liveness logic).
3. **SO_PEERCRED has no Node binding.** `ClaudeWire.peer_pid()` calls `ClaudeWire.peerPidResolver`,
   which defaults to `peerPid` from `so-peercred` (a Node-API add-on with prebuilt binaries), so inbound
   senders are verified like in Python's `getsockopt(SO_PEERCRED)`. Where `so-peercred` cannot read the
   credentials it returns `null`, and senders are reported with `sender_verified: false` and the claimed
   name - the same shape as the Python fallback path. Assign `ClaudeWire.peerPidResolver = (sock) => ...`
   to replace the resolver, or `null` to disable it.
4. **sqlite3 → `node:sqlite`.** Synchronous `DatabaseSync` maps almost 1:1; Python's `with conn:`
   transaction blocks become an explicit `BEGIN IMMEDIATE / COMMIT / ROLLBACK` helper, and read-only
   `mode=ro` URIs become `{ readOnly: true }`. SQL statements are byte-identical.
5. **asyncio → promises + `node:net`.** Futures become stored promise resolvers;
   `start_unix_server`/`serve_forever` become `net.createServer().listen(path)` with a promise that
   resolves on external close (plus a `stop_bridge_listener()` helper, since Node has no cancellable
   tasks); `open_unix_connection` becomes a `net.connect` wrapper.
6. **Blocking sleep.** The constructor stays synchronous like Python's, so `_session_name_in_use`
   polls with an `Atomics.wait`-based `sleepSync()`.
7. **argparse → hand-rolled parser** in `cli.ts` reproducing the command/flag surface (common flags
   accepted anywhere, `--json`, `standalone`/`daemon` alias).
8. **`logging` shim.** `src/logging.ts` provides the stderr + rotating-file (`~/.claude/logs/claude-chatter.log`,
   5 MiB × 3) behavior with the same line format.
9. **Small stdlib gaps filled:** a minimal `glob()` (single-directory `*` patterns), an RFC 4122
   `uuid5()` for the storage v1→v2 migration, and `secrets.compare_digest` via `crypto.timingSafeEqual`.
10. **Library version from `package.json`.** The `<library version>` half of `clientVersion` is this
    package's own version, where Python reads `importlib.metadata.version("claude-chatter")`. `unknown`
    when `package.json` cannot be read.
11. **`--agent` and `--agent-version` scope.** argparse limits them to `list` and `standalone`/`daemon`
    (`--agent-version` to the daemon only); the hand-rolled parser accepts them anywhere and `main()`
    rejects them on other commands with exit code 2.

## Provenance

Ported from [non7top/claude-chatter](https://github.com/non7top/claude-chatter) 0.6.0 (MIT). The
Python sdist was used as the source of truth; this repository documents the protocol through a
faithful TypeScript rendering of it.

## License

MIT - see [LICENSE](LICENSE).
