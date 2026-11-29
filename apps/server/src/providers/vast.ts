import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import { createHttpClient, type ExecInput, type ExecResult, type Fetch, type FileInfo, type Provider, type SandboxInfo } from "@opencoredev/sandbox-sdk/provider";
import type { VmSize } from "@vmbridge/contracts";
import { sleep } from "../runtime.ts";
import { sdkDriver } from "./sdk.ts";
import { forgetHost, sshFailed, sshKey, sshProblem, sshTransport, type SshTarget, type Transport } from "./vast-ssh.ts";
import { required, type ProviderDefinition } from "./types.ts";

/**
 * Vast.ai (vast.ai) over its REST API, as a sandbox-sdk provider. Vast.ai rents GPU machines from independent hosts, and
 * each VM is a Docker container on one: VM Bridge rents the cheapest verified, on-demand offer that fits the size.
 *
 * Commands, files and ports go over SSH (see vast-ssh.ts). Sleep stops the container and wake starts it again on the
 * same host, keeping the disk: memory and processes go, and T3 starts again on every wake. A host can rent the GPU to
 * someone else meanwhile, and then the VM cannot wake until it is free again.
 */

const apiUrl = "https://console.vast.ai/api";
/** Ubuntu with CUDA matched to the host's driver, which Vast.ai's hosts usually have cached. */
const image = "vastai/base-image:@vastai-automatic-tag";
/** Marks the instances VM Bridge made: their label is this, then the SDK key and labels as JSON. */
const labelPrefix = "vmbridge:";
const keyLabel = "sandbox-sdk-key";
const notFoundExit = 44;
/** How long an instance runs with no SSH connection from VM Bridge before it stops itself (see `onstart`). */
const idleStopMinutes = 60;

/** What each size rents: the least share of the host's CPU and memory with one GPU, and the disk VM Bridge asks for. */
export const vastSizes: Record<VmSize, { cores: number; ramMb: number; diskGb: number }> = {
  small: { cores: 4, ramMb: 8_000, diskGb: 40 },
  medium: { cores: 8, ramMb: 16_000, diskGb: 60 },
  large: { cores: 16, ramMb: 32_000, diskGb: 100 },
};

/** The GPU field's choices, as Vast.ai names the cards. The empty one, the default, is the cheapest that fits. */
const gpuModels: Record<string, string[]> = {
  "": [],
  "RTX 3060": ["RTX 3060"],
  "RTX 3090": ["RTX 3090"],
  "RTX 4090": ["RTX 4090"],
  "RTX 5090": ["RTX 5090"],
  A100: ["A100 PCIE", "A100 SXM4", "A100X"],
  H100: ["H100 PCIE", "H100 SXM", "H100 NVL"],
};

/**
 * Runs as the container starts, on every wake too. Vast.ai's image starts tmux on SSH logins, which this turns off.
 * It also stops the instance if VM Bridge goes away, as other providers' idle timers do: VM Bridge keeps an SSH
 * connection open to every VM it has awake, so an hour with none means it is down. The instance stops itself with
 * the key Vast.ai gives every container, which can only start, stop or delete that one instance.
 */
export const onstart = `touch /root/.no_auto_tmux
cat > /root/vmbridge-idle.sh <<'EOF'
#!/bin/bash
[ -n "$CONTAINER_API_KEY" ] && [ -n "$CONTAINER_ID" ] || exit 0
idle=0
while sleep 60; do
  if awk '$4 == "01" && $2 ~ /:0016$/ { found = 1 } END { exit !found }' /proc/net/tcp /proc/net/tcp6 2>/dev/null; then idle=0; else idle=$((idle + 1)); fi
  if [ "$idle" -ge ${idleStopMinutes} ]; then
    curl -fsS -X PUT -H "Authorization: Bearer $CONTAINER_API_KEY" -H "Content-Type: application/json" -d '{"state":"stopped"}' "https://console.vast.ai/api/v0/instances/$CONTAINER_ID/" && exit 0
  fi
done
EOF
setsid nohup bash /root/vmbridge-idle.sh >/dev/null 2>&1 < /dev/null &`;

/** Hosts set an end date on each offer, when they may take the machine back. VM Bridge skips offers ending sooner. */
const leastDurationS = 14 * 86_400;

interface Instance {
  id: number;
  label: string | null;
  actual_status: string | null;
  intended_status?: string | null;
  cur_state?: string | null;
  status_msg?: string | null;
  public_ipaddr?: string | null;
  ssh_host?: string | null;
  ssh_port?: number | null;
  ports?: Record<string, { HostIp: string; HostPort: string }[]> | null;
  start_date?: number | null;
}

interface Offer {
  id: number;
  gpu_name: string;
  dph_total: number;
}

export interface VastOptions {
  apiKey: string;
  /** A choice from the GPU field, or empty for the cheapest. */
  gpu?: string;
  /** For tests. Default: the global `fetch`. */
  fetch?: Fetch;
  /** For tests. Default: SSH (vast-ssh.ts). */
  transport?: Transport;
  /** For tests. Default: VM Bridge's own key. */
  publicKey?: () => Promise<string>;
  /** For tests: how often to read an instance's state while waiting, and how long to wait. */
  timing?: Partial<typeof defaultTiming>;
}

const defaultTiming = {
  pollMs: 5_000,
  /** A new instance pulls its image first. On a host without it cached, that takes minutes. */
  bootMs: 12 * 60_000,
  /** A start waits in `scheduling` while the host's GPU is rented to someone else, possibly for good. */
  schedulingMs: 2 * 60_000,
  /** SSH starts a little after the container. */
  sshMs: 3 * 60_000,
  stopMs: 2 * 60_000,
};

export type VastProvider = Provider<Record<string, never>, "pause" | "size"> & {
  /** Throws a readable error when the key is refused, or this computer cannot run SSH. */
  verify(): Promise<void>;
};

const fail = (message: string, code: ErrorCode, sandboxId?: string) => new SandboxError(message, { code, provider: "vast", sandboxId });

/** ssh's own last line on a failed connection, as ": reason", with any IPv4 address left out. */
function sshReason(stderr: string) {
  const line = stderr.trim().split("\n").at(-1)?.trim().replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "the host");
  return line ? `: ${line}` : "";
}

const unreachable = (id: string, stderr: string) => fail(`Could not reach the Vast.ai instance over SSH${sshReason(stderr)}`, "unavailable", id);
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Vast.ai's states as the SDK's. A container stopped, starting, or on a host that went offline cannot be used. */
const stateOf = (instance: Instance): SandboxInfo["state"] => (instance.actual_status === "running" && instance.intended_status !== "stopped" ? "running" : "paused");

/** The SDK key and labels VM Bridge wrote into the instance's label, or null for an instance it did not make. */
export function parseLabel(label: string | null) {
  if (!label?.startsWith(labelPrefix)) return null;
  try {
    const parsed: unknown = JSON.parse(label.slice(labelPrefix.length));
    if (typeof parsed !== "object" || parsed === null) return null;
    const entries = Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string");
    return Object.fromEntries(entries);
  } catch {
    return null;
  }
}

function info(instance: Instance, labels: Record<string, string>): SandboxInfo {
  const { [keyLabel]: key, ...rest } = labels;
  return { id: String(instance.id), key, labels: rest, state: stateOf(instance), createdAt: Math.round((instance.start_date ?? 0) * 1000) };
}

/** The instance's SSH address: direct to the host when it maps port 22, else through Vast.ai's SSH proxy. */
export function sshTarget(instance: Instance): SshTarget | null {
  const direct = instance.ports?.["22/tcp"]?.[0]?.HostPort;
  if (instance.public_ipaddr && direct) return { host: instance.public_ipaddr.trim(), port: Number(direct) };
  if (instance.ssh_host && instance.ssh_port) return { host: instance.ssh_host, port: instance.ssh_port };
  return null;
}

/**
 * The command line for an SDK exec: in its folder, with its variables, ended by `timeout` in the instance when it runs
 * too long. Its stdin is SSH's. The tag names it, so an abort can end it and its children.
 */
export function commandLine(input: Pick<ExecInput, "command" | "cwd" | "env" | "timeoutMs">, tag: string) {
  const exports = Object.entries(input.env).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw fail(`Invalid environment variable name: ${name}`, "invalid_argument");
    return `export ${name}=${quote(value)}\n`;
  });
  // A missing cwd fails the command (exit 2), not the call.
  const script = `# ${tag}\ncd -- ${quote(input.cwd)} || exit 2\n${exports.join("")}exec sh -c ${quote(input.command)}`;
  const seconds = (input.timeoutMs / 1000).toFixed(3);
  return `if command -v timeout >/dev/null 2>&1; then exec timeout -k 2 ${seconds}s sh -c ${quote(script)}; else exec sh -c ${quote(script)}; fi`;
}

/**
 * Run on every new instance before VM Bridge uses it: the folder the SDK runs commands in, no tmux on SSH logins
 * (Vast.ai's image starts one), and the tools VM Bridge's setup needs if the image lacks any.
 */
const prepareScript = `set -e
mkdir -p /workspace /tmp/.sandbox-sdk
touch /root/.no_auto_tmux
missing=""
for tool in curl git pkill setsid timeout; do command -v "$tool" >/dev/null 2>&1 || missing=1; done
if [ -n "$missing" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq && apt-get install -y -qq curl git procps util-linux coreutils >/dev/null
fi`;

export function vast(options: VastOptions): VastProvider {
  const { apiKey } = options;
  const timing = { ...defaultTiming, ...options.timing };
  const gpuNames = gpuModels[options.gpu ?? ""] ?? [];
  const makeClient = (retries: number) =>
    createHttpClient({
      provider: "vast",
      label: "Vast.ai",
      planes: { api: { baseUrl: apiUrl, auth: () => ({ authorization: `Bearer ${apiKey}` }) } },
      defaultPlane: "api",
      fetch: options.fetch,
      timeoutMs: 30_000,
      retries,
      // Vast.ai allows about one call a second on each endpoint, and answers 429 past that.
      backoffMs: 1_000,
      secrets: () => [apiKey],
      authHint: "Create a key at cloud.vast.ai/manage-keys.",
      // Vast.ai answers a refused key with 404 and `{"error":"auth_error"}`.
      mapError: (failure) => {
        const body = failure.kind === "status" ? failure.body.json : undefined;
        return typeof body === "object" && body !== null && !Array.isArray(body) && body.error === "auth_error" ? "auth" : undefined;
      },
    });
  const client = makeClient(3);
  // Renting is never sent twice: a retried PUT after a lost answer could rent a second machine.
  const renting = makeClient(0);

  type Method = "GET" | "POST" | "PUT" | "DELETE";
  const json = async <T>(method: Method, path: string, sandboxId?: string, body?: unknown, query?: Record<string, string | number | undefined>) =>
    (await client.request({ method, path, sandboxId, body, query })).json() as T;

  async function instance(id: string) {
    const { instances } = await json<{ instances: Instance | null }>("GET", `/v0/instances/${encodeURIComponent(id)}/`, id);
    // Vast.ai answers an unknown or deleted instance with null.
    if (!instances || instances.actual_status === "destroyed") throw fail("The Vast.ai instance was deleted", "not_found", id);
    return instances;
  }

  /** Every instance on the account VM Bridge made, with the labels it wrote. */
  async function mine() {
    const found: { instance: Instance; labels: Record<string, string> }[] = [];
    let after: string | undefined;
    do {
      const page = await json<{ instances: Instance[]; next_token?: string | null }>("GET", "/v1/instances/", undefined, undefined, { limit: 25, after_token: after });
      for (const entry of page.instances) {
        const labels = parseLabel(entry.label);
        if (labels) found.push({ instance: entry, labels });
      }
      after = page.next_token ?? undefined;
    } while (after);
    return found;
  }

  const targets = new Map<string, Promise<SshTarget>>();
  /** Read from the API once per wake: a start can move SSH to another port. */
  function target(id: string) {
    let known = targets.get(id);
    if (!known) {
      known = instance(id).then((current) => {
        const found = sshTarget(current);
        if (!found) throw fail("The Vast.ai instance has no SSH address yet", "unavailable", id);
        return found;
      });
      targets.set(id, known);
      known.catch(() => targets.delete(id));
    }
    return known;
  }

  const transport =
    options.transport ??
    sshTransport(
      (id) => target(id),
      () => sshKey(),
    );
  const publicKey = options.publicKey ?? (async () => (await sshKey()).publicKey);

  /** Runs a short command and returns its stdout. Any failure is the operation's failure. */
  async function raw(id: string, command: string, stdin?: Uint8Array) {
    const result = await transport.run(id, command, { stdin, timeoutMs: 120_000 });
    if (result.exitCode === sshFailed) throw unreachable(id, result.stderr);
    if (result.exitCode !== 0) throw fail("Guest operation failed", "provider", id);
    return result.stdout;
  }

  /**
   * Waits until the instance runs and answers over SSH. Throws, with the reason, on a state it cannot leave. A stopped
   * container reads `exited`, so a wake counts that as a failure only once the instance has left it.
   */
  async function untilReady(id: string, deadlineMs: number, waking = false) {
    const deadline = Date.now() + deadlineMs;
    let scheduling: number | undefined;
    let left = !waking;
    for (;;) {
      const current = await instance(id);
      const status = current.actual_status ?? "";
      if (status !== "exited" && status !== "stopped") left = true;
      if ((status === "exited" && left) || status === "offline") {
        throw fail(`The Vast.ai machine ${status === "exited" ? "stopped its container" : "went offline"} while starting`, "unavailable", id);
      }
      if (current.cur_state === "scheduling" || status === "scheduling") scheduling ??= Date.now();
      if (scheduling !== undefined && Date.now() - scheduling > timing.schedulingMs) {
        throw fail("The GPU on this Vast.ai machine is rented to someone else. The VM can wake once it is free again.", "quota", id);
      }
      let sshError: string | undefined;
      if (status === "running" && sshTarget(current)) {
        targets.delete(id);
        const ssh = await transport.run(id, "true", { timeoutMs: 30_000 }).catch(() => null);
        if (ssh?.exitCode === 0) return current;
        sshError = sshReason(ssh?.stderr ?? "");
      }
      if (Date.now() > deadline) {
        if (sshError !== undefined) throw fail(`The Vast.ai machine runs but did not answer over SSH${sshError}`, "timeout", id);
        throw fail("The Vast.ai machine did not start in time", "timeout", id);
      }
      await sleep(timing.pollMs);
    }
  }

  /** Adds VM Bridge's SSH key to the account, which gives it to every instance made after. */
  async function registerKey(key: string) {
    const listed = await json<unknown>("GET", "/v0/ssh/");
    const keys = Array.isArray(listed) ? listed : typeof listed === "object" && listed && "keys" in listed && Array.isArray(listed.keys) ? listed.keys : [];
    const body = key.split(" ").slice(0, 2).join(" ");
    const known = keys.some((entry: unknown) => typeof entry === "object" && entry && "public_key" in entry && String(entry.public_key).includes(body));
    const knownAs = keys.some((entry: unknown) => typeof entry === "object" && entry && "ssh_key" in entry && String(entry.ssh_key).includes(body));
    if (!known && !knownAs) await json("POST", "/v0/ssh/", undefined, { ssh_key: key });
  }

  async function offers(size: VmSize) {
    const { cores, ramMb, diskGb } = vastSizes[size];
    const { offers: found } = await json<{ offers: Offer[] }>("POST", "/v0/bundles/", undefined, {
      verified: { eq: true },
      external: { eq: false },
      rentable: { eq: true },
      rented: { eq: false },
      num_gpus: { eq: 1 },
      // SSH straight to the host, which Vast.ai calls faster and more reliable than its proxy.
      direct_port_count: { gte: 1 },
      disk_space: { gte: diskGb },
      inet_down: { gte: 200 },
      reliability2: { gte: 0.97 },
      cpu_cores_effective: { gte: cores },
      cpu_ram: { gte: ramMb },
      duration: { gte: leastDurationS },
      ...(gpuNames.length ? { gpu_name: { in: gpuNames } } : {}),
      order: [["dph_total", "asc"]],
      type: "on-demand",
      allocated_storage: diskGb,
      limit: 5,
    });
    if (!found.length) throw fail("Vast.ai has no machine for this size right now. Try another size or GPU, or try again later.", "quota");
    return found;
  }

  async function destroy(id: string) {
    transport.close(id);
    targets.delete(id);
    try {
      await json("DELETE", `/v0/instances/${encodeURIComponent(id)}/`, id);
    } catch (error) {
      if (!(error instanceof SandboxError && error.code === "not_found")) throw error;
    }
    forgetHost(id);
  }

  async function create(input: Parameters<VastProvider["create"]>[0]): Promise<SandboxInfo> {
    if (input.from !== undefined) throw fail("Vast.ai snapshots are not supported here", "unsupported");
    if (Object.keys(input.env ?? {}).length > 0) throw fail("Vast.ai sets no environment at create here", "unsupported");
    const size = typeof input.size === "string" ? input.size : "small";
    const key = await publicKey();
    await registerKey(key);
    const labels = { ...input.labels, ...(input.key ? { [keyLabel]: input.key } : {}) };
    const label = labelPrefix + JSON.stringify(labels);
    let lastError: unknown;
    // Another renter can take an offer first, and a host can fail to start the container. Each try rents the next offer.
    for (const offer of (await offers(size)).slice(0, 3)) {
      let id: string;
      try {
        const body = {
          client_id: "me",
          image,
          disk: vastSizes[size].diskGb,
          label,
          runtype: "ssh_direct",
          onstart,
          // A taken offer fails here, rather than leaving a stopped instance waiting for the GPU.
          cancel_unavail: true,
        };
        const response = await renting.request({ method: "PUT", path: `/v0/asks/${offer.id}/`, body });
        const rented = response.json() as { new_contract?: number };
        if (!rented.new_contract) throw fail("Vast.ai did not rent the machine", "provider");
        id = String(rented.new_contract);
      } catch (error) {
        lastError = error;
        // A lost answer may still have rented it. The label says.
        const found = input.key ? (await mine().catch(() => [])).find((entry) => entry.labels[keyLabel] === input.key) : undefined;
        if (!found) continue;
        id = String(found.instance.id);
      }
      try {
        await json("POST", `/v0/instances/${encodeURIComponent(id)}/ssh/`, id, { ssh_key: key }).catch(() => {});
        const ready = await untilReady(id, timing.bootMs);
        await raw(id, prepareScript);
        return info(ready, labels);
      } catch (error) {
        lastError = error;
        await destroy(id).catch(() => {});
      }
    }
    throw lastError ?? fail("Vast.ai did not rent a machine", "provider");
  }

  async function exec(id: string, input: ExecInput): Promise<ExecResult> {
    if (input.signal?.aborted) return { exitCode: null, timedOut: true };
    const tag = `vmbridge-exec-${crypto.randomUUID()}`;
    const stdout = new TextDecoder();
    const stderr = new TextDecoder();
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      // `[v]` keeps the pattern from matching the kill itself, and `timeout` leads the command's process group.
      const pattern = quote(`[v]${tag.slice(1)}`);
      void transport.run(id, `for p in $(pgrep -f ${pattern}); do kill -9 -"$p" 2>/dev/null; kill -9 "$p" 2>/dev/null; done; true`, { timeoutMs: 30_000 }).catch(() => {});
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const started = Date.now();
    try {
      const result = await transport.run(id, commandLine(input, tag), {
        stdin: input.stdin === undefined ? undefined : new TextEncoder().encode(input.stdin),
        signal: input.signal,
        // The instance's `timeout` ends it first. This only covers SSH hanging.
        timeoutMs: input.timeoutMs + 30_000,
        onStdout: (bytes) => input.onChunk({ stream: "stdout", text: stdout.decode(bytes, { stream: true }) }),
        onStderr: (bytes) => input.onChunk({ stream: "stderr", text: stderr.decode(bytes, { stream: true }) }),
      });
      if (aborted || result.exitCode === null) return { exitCode: null, timedOut: true };
      if (result.exitCode === sshFailed) throw unreachable(id, result.stderr);
      // 124 is `timeout`'s own exit code, 137 its kill after the grace period.
      const timedOut = (result.exitCode === 124 || result.exitCode === 137) && Date.now() - started >= input.timeoutMs;
      return { exitCode: timedOut ? null : result.exitCode, timedOut };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Runs a file command that exits `notFoundExit` when the path does not exist. */
  async function fileCommand(id: string, command: string, stdin?: Uint8Array) {
    const result = await transport.run(id, command, { stdin, timeoutMs: 10 * 60_000 });
    if (result.exitCode === notFoundExit) throw fail("File does not exist", "file_not_found", id);
    if (result.exitCode === sshFailed) throw unreachable(id, result.stderr);
    if (result.exitCode !== 0) throw fail("Guest operation failed", "provider", id);
    return result.stdout;
  }
  const exists = (path: string) => `[ -e ${quote(path)} ] || [ -L ${quote(path)} ] || exit ${notFoundExit}`;

  async function stop(id: string) {
    transport.close(id);
    targets.delete(id);
    const current = await instance(id);
    if (current.actual_status !== "running" && current.intended_status === "stopped") return;
    await json("PUT", `/v0/instances/${encodeURIComponent(id)}/`, id, { state: "stopped" });
    const deadline = Date.now() + timing.stopMs;
    while (Date.now() < deadline && (await instance(id)).actual_status === "running") await sleep(timing.pollMs);
  }

  async function start(id: string) {
    targets.delete(id);
    await json("PUT", `/v0/instances/${encodeURIComponent(id)}/`, id, { state: "running" });
    try {
      await untilReady(id, timing.sshMs + timing.schedulingMs, true);
    } catch (error) {
      // A start left waiting for the GPU would take it whenever it frees, billing from then with nobody using it.
      if (error instanceof SandboxError && error.code === "quota") await json("PUT", `/v0/instances/${encodeURIComponent(id)}/`, id, { state: "stopped" }).catch(() => {});
      throw error;
    }
  }

  return {
    name: "vast",
    keyMode: "best-effort",
    capabilities: new Set(["pause", "size"] as const),

    async verify() {
      const problem = sshProblem();
      if (problem) throw fail(problem, "unsupported");
      await json("GET", "/v0/users/current/");
    },

    create,

    find: async (key) => {
      const found = (await mine()).find((entry) => entry.labels[keyLabel] === key);
      return found && info(found.instance, found.labels);
    },

    connect: async (id) => {
      const current = await instance(id);
      return info(current, parseLabel(current.label) ?? {});
    },

    list: async (labels) =>
      (await mine())
        .filter((entry) => keyLabel in entry.labels && Object.entries(labels).every(([name, value]) => entry.labels[name] === value))
        .map((entry) => info(entry.instance, entry.labels)),

    destroy,
    exec,

    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      read: (id, path) => fileCommand(id, `${exists(path)}; exec cat -- ${quote(path)}`),
      write: async (id, path, data, writeOptions) => {
        const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : ".";
        const mode = writeOptions?.mode === undefined ? "" : ` && chmod ${writeOptions.mode.toString(8)} -- ${quote(path)}`;
        await fileCommand(id, `mkdir -p -- ${quote(dir)} && cat > ${quote(path)}${mode}`, data);
      },
      stat: async (id, path) => {
        const out = new TextDecoder().decode(await fileCommand(id, `${exists(path)}; stat -c '%F|%s|%Y' -- ${quote(path)}`)).trim();
        const [type = "", size = "0", modified = "0"] = out.split("|");
        return {
          path,
          type: type === "directory" ? "directory" : type === "symbolic link" ? "symlink" : "file",
          size: Number(size),
          modifiedAt: Number(modified) * 1000,
        };
      },
      list: async (id, path) => {
        const out = new TextDecoder().decode(
          await fileCommand(id, `${exists(path)}; find ${quote(path)} -mindepth 1 -maxdepth 1 -printf '%y\\t%s\\t%T@\\t%f\\0'`),
        );
        const base = path.replace(/\/+$/, "");
        return out
          .split("\0")
          .filter(Boolean)
          .map((line): FileInfo => {
            const [type = "f", size = "0", modified = "0", ...name] = line.split("\t");
            return {
              path: `${base}/${name.join("\t")}`,
              type: type === "d" ? "directory" : type === "l" ? "symlink" : "file",
              size: Number(size),
              modifiedAt: Math.round(Number(modified) * 1000),
            };
          });
      },
      mkdir: async (id, path) => void (await raw(id, `mkdir -p -- ${quote(path)}`)),
      remove: async (id, path, { recursive }) => void (await fileCommand(id, `${exists(path)}; rm -f${recursive ? "r" : ""} -- ${quote(path)}`)),
    },

    // A tunnel from this computer: nothing in the instance is open to the internet, so the URL needs no credential.
    previewUrl: async (id, port) => ({ url: `http://127.0.0.1:${await transport.forward(id, port)}` }),

    native: () => ({}),

    pause: stop,
    resume: start,
  };
}

export const vastProvider: ProviderDefinition = {
  id: "vast",
  label: "Vast.ai",
  website: "https://vast.ai",
  fields: [
    { key: "apiKey", label: "API key", kind: "secret", required: true, help: "Create a key at cloud.vast.ai/manage-keys." },
    {
      key: "gpu",
      label: "GPU",
      kind: "select",
      required: false,
      options: Object.keys(gpuModels).map((value) => ({ value, label: value || "Cheapest available" })),
    },
  ],
  features: {
    // A stopped container keeps its disk. Memory and processes go, and T3 starts again on wake.
    sleep: "stop",
    keepsDisk: true,
    keepsMemory: false,
  },
  sizes: {
    small: "1 GPU, 4+ vCPU, 8+ GB, 40 GB disk",
    medium: "1 GPU, 8+ vCPU, 16+ GB, 60 GB disk",
    large: "1 GPU, 16+ vCPU, 32+ GB, 100 GB disk",
  },
  defaultSize: "small",

  open(config) {
    const provider = vast({ apiKey: required(config, "apiKey", "Vast.ai API key"), gpu: config.values.gpu });
    return { ...sdkDriver({ id: "vast", provider, sleep: "pause" }), verify: provider.verify };
  },
};
