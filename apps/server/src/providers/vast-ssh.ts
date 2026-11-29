import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sleep } from "../runtime.ts";

/**
 * SSH to Vast.ai instances through the `ssh` command on the computer VM Bridge runs on. Vast.ai has no API that runs
 * commands (its own runs only `ls`, `rm` and `du`), and a container's ports are reachable only as plain HTTP on the
 * host's public address, which would carry T3's and OpenCode's credentials in the clear. So commands and files go over
 * SSH, and every port VM Bridge uses over an SSH tunnel to 127.0.0.1 here. Nothing on the instance is open but SSH.
 */

export interface SshTarget {
  host: string;
  port: number;
}

export interface RunOptions {
  stdin?: Uint8Array;
  signal?: AbortSignal;
  /** Ends the local `ssh` after this long. The command itself is timed in the instance (see `vast.ts`). */
  timeoutMs?: number;
  onStdout?(bytes: Uint8Array): void;
  onStderr?(bytes: Uint8Array): void;
}

export interface RunResult {
  /** Null when the local `ssh` was ended: aborted or out of time. */
  exitCode: number | null;
  stdout: Uint8Array;
  stderr: string;
}

/** How the provider reaches an instance. Tests use one that runs commands on this computer. */
export interface Transport {
  /** Runs `command` in the instance's login shell. Exit code 255 is SSH's own failure, such as an instance unreachable. */
  run(id: string, command: string, options?: RunOptions): Promise<RunResult>;
  /** A port on 127.0.0.1 that reaches `port` in the instance. It stays the same, reconnecting as needed, until `close(id)`. */
  forward(id: string, port: number): Promise<number>;
  /** Ends the instance's tunnels, as when it sleeps or is deleted. */
  close(id: string): void;
}

/** SSH's exit code for its own failures, as opposed to the command's. */
export const sshFailed = 255;

/** VM Bridge's folder, as `dataDir` in index.ts, which this module cannot import: Workers bundle the providers. */
const vmbridgeHome = () => process.env.VMBRIDGE_HOME || join(homedir(), ".vmbridge");

/** Where VM Bridge keeps its Vast.ai SSH key, the instances' host keys and SSH's shared connections. */
export const sshDir = () => join(vmbridgeHome(), "vast");

/** Why VM Bridge cannot use SSH here, or null when it can. */
export function sshProblem() {
  if (typeof Bun === "undefined") return "Vast.ai needs VM Bridge running on a computer, not on Cloudflare: it reaches VMs over SSH.";
  if (!Bun.which("ssh") || !Bun.which("ssh-keygen")) return "Vast.ai needs the ssh command, which this computer does not have. Install OpenSSH.";
  return null;
}

/** VM Bridge's own key for Vast.ai instances, made on first use. Returns the public key. */
export async function sshKey(dir = sshDir()) {
  const path = join(dir, "id_ed25519");
  if (!(await Bun.file(`${path}.pub`).exists())) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const made = Bun.spawn(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "vmbridge", "-f", path], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    if ((await made.exited) !== 0) throw new Error(`Could not make an SSH key for Vast.ai: ${(await new Response(made.stderr).text()).trim()}`);
  }
  return { path, publicKey: (await Bun.file(`${path}.pub`).text()).trim() };
}

/** A free port on 127.0.0.1 for a tunnel, found by listening on port 0. */
function freePort() {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  return port;
}

/** Whether something listens on `port` here: the tunnel's `ssh` once it is connected. */
const listening = (port: number) =>
  Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {}, open: (socket) => void socket.end() } }).then(
    () => true,
    () => false,
  );

async function drain(stream: ReadableStream<Uint8Array>, onChunk?: (bytes: Uint8Array) => void) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
    onChunk?.(chunk);
  }
  return Buffer.concat(chunks);
}

/** Tunnel `ssh` processes, ended when VM Bridge exits so none hold a port after it. */
const tunnels = new Set<{ kill(): void }>();
let exitHook = false;

/**
 * Commands share one SSH connection per instance (OpenSSH's ControlMaster), so each one after the first starts in
 * milliseconds rather than a handshake. Tunnels each keep their own connection and restart when it drops, on the same
 * local port. Host keys are kept per instance: a host's public address and port can later belong to another instance.
 */
export function sshTransport(target: (id: string) => Promise<SshTarget>, key: () => Promise<{ path: string }>, dir = sshDir()): Transport {
  const open = new Map<string, Map<number, { local: number; ready: Promise<void>; stop(): void }>>();
  // A socket path can be at most 104 bytes on macOS (108 on Linux), and ssh makes the shared connection's socket at
  // the path with %C as 40 characters, plus a 17 character suffix while it sets it up. A longer data folder would make
  // every command fail, so there each command opens its own connection instead.
  const control = join(dir, "c", "%C");
  const multiplex =
    Buffer.byteLength(control) - "%C".length + 40 + 17 < 104
      ? ["-o", "ControlMaster=auto", "-o", `ControlPath=${control}`, "-o", "ControlPersist=120"]
      : ["-o", "ControlMaster=no", "-o", "ControlPath=none"];

  async function args(id: string, extra: string[]) {
    const [{ host, port }, { path }] = await Promise.all([target(id), key()]);
    mkdirSync(join(dir, "hosts"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "c"), { recursive: true, mode: 0o700 });
    return [
      "ssh",
      "-i",
      path,
      "-p",
      String(port),
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      `UserKnownHostsFile=${join(dir, "hosts", id)}`,
      "-o",
      "ConnectTimeout=20",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      "-o",
      "LogLevel=ERROR",
      ...extra,
      `root@${host}`,
    ];
  }

  async function run(id: string, command: string, options: RunOptions = {}): Promise<RunResult> {
    if (options.signal?.aborted) return { exitCode: null, stdout: new Uint8Array(), stderr: "" };
    const child = Bun.spawn([...(await args(id, multiplex)), command], {
      stdin: options.stdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let ended = false;
    const end = () => {
      ended = true;
      child.kill();
    };
    options.signal?.addEventListener("abort", end, { once: true });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(end, options.timeoutMs);
    try {
      if (options.stdin && child.stdin) {
        child.stdin.write(options.stdin);
        await child.stdin.end();
      }
      const [stdout, stderr, exitCode] = await Promise.all([drain(child.stdout, options.onStdout), drain(child.stderr, options.onStderr), child.exited]);
      return { exitCode: ended ? null : exitCode, stdout, stderr: stderr.toString() };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", end);
    }
  }

  function tunnel(id: string, remote: number) {
    const local = freePort();
    let stopped = false;
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const handle = { kill: () => child?.kill() };
    tunnels.add(handle);
    if (!exitHook) {
      exitHook = true;
      process.once("exit", () => {
        for (const entry of tunnels) entry.kill();
      });
    }
    let resolveReady = () => {};
    const ready = new Promise<void>((resolve) => (resolveReady = resolve));
    void (async () => {
      let wait = 1_000;
      while (!stopped) {
        const started = Date.now();
        try {
          const command = await args(id, ["-N", "-o", "ExitOnForwardFailure=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-L", `127.0.0.1:${local}:127.0.0.1:${remote}`]);
          if (stopped) break;
          child = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
          // Ready once `ssh` listens, which it does only after it has connected and signed in.
          void (async () => {
            const until = Date.now() + 60_000;
            while (!stopped && Date.now() < until && child?.exitCode === null) {
              if (await listening(local)) return resolveReady();
              await sleep(200);
            }
          })();
          await child.exited;
        } catch {
          // The instance's address could not be read. Try again below.
        }
        if (stopped) break;
        // A tunnel that held for a while starts over quickly. One that keeps failing waits longer, up to 15 s.
        wait = Date.now() - started > 30_000 ? 1_000 : Math.min(wait * 2, 15_000);
        await sleep(wait);
      }
    })();
    return {
      local,
      ready,
      stop() {
        stopped = true;
        child?.kill();
        tunnels.delete(handle);
        resolveReady();
      },
    };
  }

  return {
    run,

    async forward(id, port) {
      let forId = open.get(id);
      if (!forId) open.set(id, (forId = new Map()));
      let entry = forId.get(port);
      if (!entry) forId.set(port, (entry = tunnel(id, port)));
      // A caller waits only for the first connection. Its URL keeps working across later reconnects.
      await Promise.race([entry.ready, sleep(60_000)]);
      return entry.local;
    },

    close(id) {
      for (const entry of open.get(id)?.values() ?? []) entry.stop();
      open.delete(id);
    },
  };
}

/** Forgets an instance's host key once it is deleted. */
export function forgetHost(id: string, dir = sshDir()) {
  rmSync(join(dir, "hosts", id), { force: true });
}
