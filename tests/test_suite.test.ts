/**
 * Smoke tests for the TypeScript port of claude-chatter 0.6.0.
 *
 * The Python package ships tests/test_suite.py (2842 lines); this file covers
 * the core protocol paths end-to-end so the port can be verified: descriptor
 * registration, session discovery, UDS message delivery with auth tokens, and
 * SQLite mailbox persistence. Run with: npm test
 */
import { test, after } from "node:test";
import type { TestContext } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { ClaudeClient, ClaudeWire, MessageStore, ResponseStore } from "../src/index";
import { library_version } from "../src/wire";

const real_home = process.env.HOME!;
const cleanups: Array<() => void> = [];

/**
 * Each test gets its own fake HOME (os.homedir() honours $HOME on POSIX), so
 * every client sees an isolated ~/.claude tree - like separate machines'
 * session stores would be. Mirrors how the Python suite isolates state.
 */
function fresh_home(t: TestContext): string {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "chatter-test-"));
  process.env.HOME = tmp;
  cleanups.push(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  t.after(() => {
    process.env.HOME = real_home;
  });
  return tmp;
}

after(() => {
  for (const fn of cleanups) fn();
});

test("register_descriptor writes descriptor + key files and scan_sessions discovers the peer", async (t) => {
  const tmp_home = fresh_home(t);
  const sessions_dir = path.join(tmp_home, ".claude", "sessions");
  const socket_path = path.join(tmp_home, "peer.sock");
  const [json_path, key_path, named_path, token] = ClaudeWire.register_descriptor(
    sessions_dir,
    "worker-one",
    process.pid, // this test process stands in for the live session
    socket_path,
    "bg",
    tmp_home,
    "abcd1234"
  );

  assert.ok(fs.existsSync(json_path));
  assert.ok(fs.existsSync(key_path));
  assert.ok(fs.existsSync(named_path));
  assert.match(token, /^[0-9a-f]{32}$/); // uuid4().hex

  const meta = JSON.parse(fs.readFileSync(json_path, "utf-8"));
  assert.equal(meta.name, "worker-one");
  assert.equal(meta.pid, process.pid);
  assert.equal(meta.messagingSocketPath, socket_path);

  const peers = ClaudeWire.scan_sessions(sessions_dir);
  assert.ok(peers["worker-one"]);
  assert.equal(peers["worker-one"].token, token);

  const redacted = ClaudeWire.redact_peers(peers);
  assert.equal("token" in redacted["worker-one"], false);
});

test("is_pid_alive guards against PID reuse via procStart", async (t) => {
  fresh_home(t);
  assert.equal(ClaudeWire.is_pid_alive(process.pid, ClaudeWire.compute_proc_start(process.pid)), true);
  assert.equal(ClaudeWire.is_pid_alive(process.pid, "99999999"), false); // wrong starttime
  assert.equal(ClaudeWire.is_pid_alive(null), false);
});

test("send_message delivers an auth + message frame over a UNIX socket", async (t) => {
  const tmp_home = fresh_home(t);
  const receiver_socket = path.join(tmp_home, "receiver.sock");

  const received: any[] = [];
  const receiver = new ClaudeClient({
    session_name: "receiver",
    bridge_socket_path: receiver_socket,
    db_path: path.join(tmp_home, "receiver.db"),
    on_inbound_message: (event) => {
      received.push(event);
    },
  });
  receiver.register_session_descriptor("receiver", "bg");

  const listener = receiver.start_bridge_listener(); // resolves when closed
  t.after(async () => {
    await receiver.stop_bridge_listener();
    await listener;
  });
  // Wait for the socket to appear.
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(receiver_socket) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }

  const sender = new ClaudeClient({
    session_name: "sender",
    bridge_socket_path: path.join(tmp_home, "sender.sock"),
    db_path: path.join(tmp_home, "sender.db"),
  });

  const res = await sender.send_message("receiver", "Hello from claude-chatter-ts");
  assert.equal(res.success, true);
  assert.equal(res.target, "receiver");
  assert.ok(res.msg_id);

  // The frame is buffered synchronously on arrival; give the event loop a tick.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(received.length, 1);
  assert.equal(received[0].content, "Hello from claude-chatter-ts"); // wrapper unwrapped
  assert.equal(received[0].msg_id, res.msg_id);

  const unread = receiver.get_unread_messages();
  assert.ok(unread[res.msg_id]);
  assert.equal(receiver.get_unread_messages()[res.msg_id], undefined); // marked read
});

for (const [label, on_connection] of [
  ["closes after reading the frame", (s: net.Socket) => s.on("data", () => s.destroy())],
  ["closes on connect", (s: net.Socket) => s.destroy()],
] as Array<[string, (s: net.Socket) => void]>) {
  test(`send_message settles when the peer ${label}`, async (t) => {
    const tmp_home = fresh_home(t);
    const peer_socket = path.join(tmp_home, "closer.sock");
    const server = net.createServer((s) => {
      s.on("error", () => undefined);
      on_connection(s);
    });
    await new Promise<void>((resolve) => server.listen(peer_socket, resolve));
    t.after(() => {
      server.close();
    });
    ClaudeWire.register_descriptor(path.join(tmp_home, ".claude", "sessions"), "closer", process.pid, peer_socket, "bg", tmp_home, "aaaa1111");

    const sender = new ClaudeClient({
      session_name: "sender",
      bridge_socket_path: path.join(tmp_home, "sender.sock"),
      enable_storage: false,
      as_bridge: false,
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 8000);
    });
    const outcome = await Promise.race([sender.send_message("closer", "hi"), timeout]);
    clearTimeout(timer);
    assert.notEqual(outcome, "timeout");
  });
}

test("a large multibyte message arrives intact across socket chunks", async (t) => {
  const tmp_home = fresh_home(t);
  const receiver_socket = path.join(tmp_home, "receiver.sock");
  let received: string | null = null;
  const receiver = new ClaudeClient({
    session_name: "receiver",
    bridge_socket_path: receiver_socket,
    enable_storage: false,
    on_inbound_message: (event) => {
      received = event.content;
    },
  });
  receiver.register_session_descriptor("receiver", "bg");
  const listener = receiver.start_bridge_listener();
  t.after(async () => {
    await receiver.stop_bridge_listener();
    await listener;
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(receiver_socket) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }

  const sender = new ClaudeClient({
    session_name: "sender",
    bridge_socket_path: path.join(tmp_home, "sender.sock"),
    enable_storage: false,
    as_bridge: false,
  });
  const text = "Привет ".repeat(200000);
  const res = await sender.send_message("receiver", text);
  assert.equal(res.success, true);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(received === text, true);
});

const PEER_SCRIPT = `
const net = require("node:net");
const [socket_path, frame] = process.argv.slice(1);
process.stdin.once("data", () => {
  const sock = net.connect({ path: socket_path }, () => {
    sock.write(frame + "\\n", () => process.stdout.write("sent\\n"));
  });
  sock.on("error", () => process.exit(1));
  process.stdin.on("end", () => sock.destroy());
});
`;

/** Starts a separate process that connects to socket_path and sends one frame once told to. */
function spawn_peer(t: TestContext, socket_path: string, frame: object) {
  const child = spawn(process.execPath, ["-e", PEER_SCRIPT, socket_path, JSON.stringify(frame)], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => {
    child.kill();
  });
  const sent = new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    pid: child.pid!,
    send: () => {
      child.stdin.write("go\n");
      return sent;
    },
    stop: () => {
      child.kill();
      return exited;
    },
  };
}

async function inbound_from_peer(
  t: TestContext,
  register_peer_as: string | null
): Promise<{ event: any; peer_pid: number }> {
  const tmp_home = fresh_home(t);
  const receiver_socket = path.join(tmp_home, "receiver.sock");
  const received = new Promise<any>((resolve) => {
    const receiver = new ClaudeClient({
      session_name: "receiver",
      bridge_socket_path: receiver_socket,
      enable_storage: false,
      on_inbound_message: resolve,
    });
    // Not registered: an ancestor of the peer that is a live session would also verify it.
    const listener = receiver.start_bridge_listener();
    t.after(async () => {
      await receiver.stop_bridge_listener();
      await listener;
    });
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(receiver_socket) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }

  const peer = spawn_peer(t, receiver_socket, {
    msgV: 1,
    msg_id: "peercred-1",
    type: "user",
    sender: "spoofed-name",
    message: { role: "user", content: "hello" },
  });
  if (register_peer_as) {
    ClaudeWire.register_descriptor(path.join(tmp_home, ".claude", "sessions"), register_peer_as, peer.pid, path.join(tmp_home, "peer.sock"), "bg", tmp_home, "bbbb2222");
  }
  await peer.send();
  const event = await received;
  // stop_bridge_listener waits for open connections, so the peer must be gone before teardown.
  await peer.stop();
  return { event, peer_pid: peer.pid };
}

test("peer_pid reads the connecting process's pid from a real UNIX socket", async (t) => {
  const tmp_home = fresh_home(t);
  const socket_path = path.join(tmp_home, "pid.sock");
  const accepted = new Promise<net.Socket>((resolve) => {
    const server = net.createServer(resolve);
    server.listen(socket_path);
    t.after(() => {
      server.close();
    });
  });
  const peer = spawn_peer(t, socket_path, { type: "user" });
  while (!fs.existsSync(socket_path)) await new Promise((r) => setTimeout(r, 20));
  await peer.send();
  const server_side = await accepted;
  t.after(() => {
    server_side.destroy();
  });
  assert.equal(ClaudeWire.peer_pid(server_side), peer.pid);

  const saved = ClaudeWire.peerPidResolver;
  ClaudeWire.peerPidResolver = null;
  t.after(() => {
    ClaudeWire.peerPidResolver = saved;
  });
  assert.equal(ClaudeWire.peer_pid(server_side), null);
});

test("an inbound frame from a registered session is sender_verified with its peer_pid", async (t) => {
  const { event, peer_pid } = await inbound_from_peer(t, "real-peer");
  assert.equal(event.sender_verified, true);
  assert.equal(event.peer_pid, peer_pid);
  assert.equal(event.sender, "real-peer");
  assert.equal(event.claimed_sender, "spoofed-name");
});

test("an inbound frame from an unregistered process resolves peer_pid but is not sender_verified", async (t) => {
  const { event, peer_pid } = await inbound_from_peer(t, null);
  assert.equal(event.sender_verified, false);
  assert.equal(event.peer_pid, peer_pid);
  assert.equal(event.sender, "spoofed-name");
});

test("MessageStore persists and reloads messages across restarts", async (t) => {
  const tmp_home = fresh_home(t);
  const db_path = path.join(tmp_home, "store-test.db");
  const store = new MessageStore(db_path);
  store.ensure_session("persisted-session", "deadbeef", "sid-1");
  store.save_message(
    "m1",
    { direction: "inbound", read: false, sender: "peer", content: "hi", timestamp: Date.now() / 1000 },
    "persisted-session",
    "deadbeef",
    "sid-1"
  );
  store.close();

  const reopened = new MessageStore(db_path);
  const msgs = reopened.load_session_messages("persisted-session");
  assert.ok(msgs["m1"]);
  assert.equal(msgs["m1"].content, "hi");
  assert.equal(msgs["m1"].read, false);
  reopened.close();
});

test("ResponseStore writes through to the store", async (t) => {
  const tmp_home = fresh_home(t);
  const db_path = path.join(tmp_home, "response-store.db");
  const store = new MessageStore(db_path);
  // The real client constructor calls ensure_session first; mirror that so the
  // sessions row exists for id resolution.
  store.ensure_session("rs-session", "cafe1234", "sid-rs");
  const rs = new ResponseStore({
    store,
    session_name: "rs-session",
    session_id: "sid-rs",
    cwd_digest: "cafe1234",
  });
  rs.set("m9", { direction: "inbound", read: false, content: "through", timestamp: Date.now() / 1000 });

  const check = new MessageStore(db_path, true);
  const msgs = check.load_session_messages("sid-rs");
  assert.equal(msgs["m9"].content, "through");
  check.close();
  rs.clear();
  store.close();
});

const CLI = path.join(__dirname, "..", "..", "bin", "cli.js");

function run_cli(home: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, HOME: home, CHATTER_SESSION_NAME: "", CHATTER_AGENT: "", CHATTER_AGENT_VERSION: "" },
    encoding: "utf-8",
    timeout: 30000,
  });
}

/** A live process that is not this one, so a descriptor can name its own pid. */
function sleeper(t: TestContext): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => {
    child.kill();
  });
  return child.pid!;
}

function write_descriptor(home: string, pid: number, name: string, extra: Record<string, any> = {}): string {
  const dir = path.join(home, ".claude", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid, name, messagingSocketPath: `/sock/${name}`, sessionId: `sid-${pid}`, ...extra }));
  return file;
}

test("resolve_agent prefers the field, then Claude Code's shape, then unknown", () => {
  assert.equal(ClaudeWire.resolve_agent({ agent: "agy", version: "1", peerProtocol: 1 }), "agy");
  assert.equal(ClaudeWire.resolve_agent({ version: "1", peerProtocol: 1 }), "claude");
  assert.equal(ClaudeWire.resolve_agent({ version: "1" }), "unknown");
  assert.equal(ClaudeWire.resolve_agent({ agent: "", peerProtocol: 1 }), "unknown");
  assert.equal(ClaudeWire.resolve_agent({ agent: 5 }), "unknown");
  assert.equal(ClaudeWire.resolve_agent({}), "unknown");
});

test("scan_sessions and verify_and_purge_sessions report the agent and descriptor identity alike", async (t) => {
  const home = fresh_home(t);
  write_descriptor(home, process.pid, "claude-shaped", {
    version: "2.1.352",
    peerProtocol: 1,
    entrypoint: "cli",
    peerFeatures: ["notify_idle"],
  });
  write_descriptor(home, sleeper(t), "tagged", { agent: "agy", clientVersion: "1.4.2/0.6.0" });
  write_descriptor(home, sleeper(t), "bare");
  const sessions_dir = path.join(home, ".claude", "sessions");
  const scanned = ClaudeWire.scan_sessions(sessions_dir);
  assert.equal(scanned["tagged"].agent, "agy");
  assert.equal(scanned["tagged"].clientVersion, "1.4.2/0.6.0");
  assert.equal(scanned["claude-shaped"].agent, "claude");
  assert.deepEqual(
    [scanned["claude-shaped"].version, scanned["claude-shaped"].entrypoint, scanned["claude-shaped"].peerProtocol],
    ["2.1.352", "cli", 1]
  );
  assert.deepEqual(scanned["claude-shaped"].peerFeatures, ["notify_idle"]);
  assert.equal(scanned["bare"].agent, "unknown");
  assert.equal(scanned["bare"].version, null);

  const client = new ClaudeClient({ enable_storage: false, as_bridge: false });
  const purged = await client.verify_and_purge_sessions();
  for (const name of ["tagged", "claude-shaped", "bare"]) {
    for (const key of ["agent", "version", "entrypoint", "peerProtocol", "peerFeatures", "clientVersion"]) {
      assert.deepEqual(purged[name][key], scanned[name][key], `${name}.${key}`);
    }
  }
});

test("register_descriptor writes agent, clientVersion and a per-pid named copy", async (t) => {
  const home = fresh_home(t);
  const sessions_dir = path.join(home, ".claude", "sessions");
  const read = (r: string[]) => JSON.parse(fs.readFileSync(r[0], "utf-8"));
  const plain = ClaudeWire.register_descriptor(sessions_dir, "one", 4001, "/sock/a");
  const tagged = ClaudeWire.register_descriptor(sessions_dir, "two", 4002, "/sock/b", "bg", null, null, null, "agy", "1.4.2");
  assert.equal(path.basename(plain[2]), "bridge-one-4001.json");
  assert.deepEqual([read(plain).agent, read(tagged).agent], ["claude-chatter", "agy"]);
  assert.deepEqual([read(plain).clientVersion, read(tagged).clientVersion], [`na/${library_version()}`, `1.4.2/${library_version()}`]);
  assert.equal(read(plain).version, "2.1.353");
  assert.doesNotMatch(library_version(), /\//);
  assert.notEqual(library_version(), "unknown");
});

test("register_session_descriptor takes agent and version from arguments or env and keeps them on re-registration", async (t) => {
  const home = fresh_home(t);
  const client = new ClaudeClient({ session_name: "av", enable_storage: false, as_bridge: false, bridge_socket_path: path.join(home, "a.sock") });
  const written = () => JSON.parse(fs.readFileSync(client.session_json_path!, "utf-8"));
  const saved = { agent: process.env.CHATTER_AGENT, version: process.env.CHATTER_AGENT_VERSION };
  t.after(() => {
    for (const [k, v] of [["CHATTER_AGENT", saved.agent], ["CHATTER_AGENT_VERSION", saved.version]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  delete process.env.CHATTER_AGENT;
  process.env.CHATTER_AGENT_VERSION = "9.9.9";
  client.register_session_descriptor("av");
  assert.equal(written().clientVersion, `9.9.9/${library_version()}`);
  assert.equal(written().agent, "claude-chatter");
  client.cleanup_session_descriptor();
  client.register_session_descriptor("av", "bg", "agy", "2.0.0");
  assert.deepEqual([written().agent, written().clientVersion], ["agy", `2.0.0/${library_version()}`]);
  client.cleanup_session_descriptor();
  client.register_session_descriptor("renamed");
  assert.deepEqual([written().agent, written().clientVersion], ["agy", `2.0.0/${library_version()}`]);
  client.cleanup_session_descriptor();
});

test("chatter list --agent filters sessions and the table has an AGENT column", async (t) => {
  const home = fresh_home(t);
  write_descriptor(home, sleeper(t), "tagged", { agent: "agy" });
  write_descriptor(home, sleeper(t), "claudish", { version: "2.1.352", peerProtocol: 1 });
  const names = (...flt: string[]) => Object.keys(JSON.parse(run_cli(home, "list", "--json", ...flt).stdout)).sort();
  assert.deepEqual(names(), ["claudish", "tagged"]);
  assert.deepEqual(names("--agent", "agy"), ["tagged"]);
  assert.deepEqual(names("--agent", "claude"), ["claudish"]);
  assert.deepEqual(names("--agent", "nope"), []);
  const table = run_cli(home, "list", "--agent", "agy").stdout;
  assert.match(table.split("\n")[0], /AGENT/);
  assert.match(table, /tagged/);
  assert.doesNotMatch(table, /claudish/);
  assert.equal(run_cli(home, "jobs", "--agent", "agy").status, 2);
});

test("list and jobs keep the descriptor files of dead sessions", async (t) => {
  const home = fresh_home(t);
  const dead = write_descriptor(home, 2 ** 22 + 12345, "gone");
  for (const cmd of ["list", "jobs"]) {
    const res = run_cli(home, cmd);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.existsSync(dead), `${cmd} removed a dead descriptor`);
  }
  assert.equal(run_cli(home, "purge").status, 0);
  assert.equal(fs.existsSync(dead), false);
});

test("verify_and_purge_sessions does not prune the message store", async (t) => {
  const home = fresh_home(t);
  const client = new ClaudeClient({ session_name: "pr", db_path: path.join(home, "pr.db"), bridge_socket_path: path.join(home, "pr.sock") });
  let pruned = 0;
  const original = client.store!.prune.bind(client.store);
  client.store!.prune = () => {
    pruned += 1;
    return original();
  };
  await client.verify_and_purge_sessions();
  assert.equal(pruned, 0);
  client.cleanup_socket();
});

test("a default bridge socket path carries the pid", async (t) => {
  fresh_home(t);
  const client = new ClaudeClient({ session_name: "pidpath", enable_storage: false, as_bridge: false });
  assert.match(path.basename(client.bridge_socket_path), new RegExp(`^bridge[-_]pidpath-${process.pid}\\.sock$`));
});

test("a storage-less client with an explicit name gets a fresh session id, with the persisted name it reuses the workspace id", async (t) => {
  fresh_home(t);
  const saved = process.env.CHATTER_SESSION_NAME;
  t.after(() => {
    if (saved === undefined) delete process.env.CHATTER_SESSION_NAME;
    else process.env.CHATTER_SESSION_NAME = saved;
  });
  delete process.env.CHATTER_SESSION_NAME;
  const make = (name?: string) => new ClaudeClient({ session_name: name, enable_storage: false, as_bridge: true });
  const explicit_a = make("explicit-a").session_id;
  const explicit_b = make("explicit-b").session_id;
  assert.notEqual(explicit_a, explicit_b);
  assert.equal(make().session_id, make().session_id);
  process.env.CHATTER_SESSION_NAME = "from-env";
  const env_a = make().session_id;
  assert.notEqual(env_a, make("explicit-a").session_id);
  assert.notEqual(env_a, make().session_id);
});

test("a second daemon on a live socket fails with exit code 1 and leaves the first socket alone", async (t) => {
  const home = fresh_home(t);
  const socket_path = path.join(home, "shared.sock");
  const first = new ClaudeClient({ session_name: "first", bridge_socket_path: socket_path, db_path: path.join(home, "first.db") });
  const listener = first.start_bridge_listener();
  t.after(async () => {
    await first.stop_bridge_listener();
    await listener;
    first.cleanup_socket();
  });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(socket_path) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));

  const second = await new Promise<{ status: number | null }>((resolve) => {
    const child = spawn(process.execPath, [CLI, "standalone", "--socket", socket_path, "--name", "second"], {
      env: { ...process.env, HOME: home, CHATTER_SESSION_NAME: "" },
      stdio: "ignore",
    });
    child.on("exit", (status) => resolve({ status }));
  });
  assert.equal(second.status, 1);
  assert.ok(fs.existsSync(socket_path), "the first daemon's socket was deleted");
  assert.equal(first.listener_error, null);
});

test("cleanup_socket removes only the socket the client created", async (t) => {
  const home = fresh_home(t);
  const socket_path = path.join(home, "own.sock");
  const client = new ClaudeClient({ session_name: "own", bridge_socket_path: socket_path, enable_storage: false });
  const listener = client.start_bridge_listener();
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(socket_path) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 100)); // the server handle is stored just after the socket file appears
  t.after(async () => {
    await client.stop_bridge_listener();
    await listener;
  });
  // The bound socket keeps its inode alive, so the replacement file cannot reuse it.
  fs.unlinkSync(socket_path);
  fs.writeFileSync(socket_path, "someone else's file");
  client.cleanup_socket();
  assert.equal(fs.readFileSync(socket_path, "utf-8"), "someone else's file");

  const untouched = new ClaudeClient({ session_name: "never", bridge_socket_path: socket_path, enable_storage: false });
  untouched.cleanup_socket();
  assert.ok(fs.existsSync(socket_path));
});
