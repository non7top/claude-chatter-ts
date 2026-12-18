/**
 * Smoke tests for the TypeScript port of claude-chatter 0.5.0.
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
import { spawn } from "node:child_process";
import { ClaudeClient, ClaudeWire, MessageStore, ResponseStore } from "../src/index";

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
