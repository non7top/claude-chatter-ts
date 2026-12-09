# claude-chatter (TypeScript)

A TypeScript port of the [`claude-chatter`](https://pypi.org/project/claude-chatter/) 0.5.0 Python
package, kept as a **reference implementation** of the Claude Code peer-to-peer messaging protocol.

Every module mirrors its Python counterpart one-to-one, with identical class names, method names
(snake_case is preserved on purpose so the two implementations can be traced side by side), wire
formats, SQL statements and result dictionaries. Notable deviations are documented inline with
`DEVIATION:` comments and summarized below.

Zero runtime dependencies: UNIX domain sockets come from `node:net`, persistence from the built-in
`node:sqlite` (Node >= 22.13, the first 22.x release where it needs no flag).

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
  named copy `bridge-<name>.json`, and an auth key file `<pid>.<sha256(socket-path)>.key` holding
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
chatter list                     # active Claude Code sessions
chatter jobs                     # background jobs from ~/.claude/jobs
chatter inbox                    # unread inbound messages
chatter history                  # full persisted message history
chatter send <target> "<text>"   # deliver a message to a live session
chatter purge                    # scan and purge dead session files
chatter standalone [--name N]    # run the daemon listener (alias: daemon)
```

## Build & test

Everything runs in a throwaway container (Docker and make required); set `NODE_VERSION` (default 22) to test another Node major.

```
make build      # container image with the dev dependencies
make lint       # tsc --noEmit
make test       # tsc, then node --test over dist/tests
make package    # npm pack into pack/, then check the tarball contents and install it
```

Without Docker: `npm ci && npm test`.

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
3. **SO_PEERCRED has no Node binding.** `ClaudeWire.peer_pid()` returns `null` unless a resolver is
   installed via `ClaudeWire.peerPidResolver = (sock) => ...` (native add-on or FFI). Without it,
   inbound senders are reported with `sender_verified: false` and the claimed name - same shape as the
   Python fallback path.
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

## Releasing

Commits follow Conventional Commits; release-please opens a release PR from them, and merging it tags the release. `release.yml` then builds the tarball, attests and signs it, attaches it to the GitHub release, and publishes to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no token).

One-time setup on npm, in this order:

1. Add a GitHub Actions trusted publisher for the package, on npmjs.com (package settings) or with the CLI. Allow `publish`. Use user `non7top`, repository `claude-chatter-ts`, workflow `release.yml`, environment `npm`:
   ```
   npm trust github claude-chatter --file release.yml --repo non7top/claude-chatter-ts --env npm --allow-publish
   ```
   `npm trust list claude-chatter` shows the result. Before the first publish the registry lists only a `0.0.0-stage` placeholder.
2. Merge the next release PR within 2 days; an unused configuration expires and has to be recreated.
3. Optionally set the package to require 2FA and disallow tokens.

## Provenance

Ported from [non7top/claude-chatter](https://github.com/non7top/claude-chatter) 0.5.0 (MIT). The
Python sdist was used as the source of truth; this repository documents the protocol through a
faithful TypeScript rendering of it.

## License

MIT - see [LICENSE](LICENSE).
