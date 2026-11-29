import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { parseLabel, sshTarget, vast } from "../src/providers/vast.ts";
import type { RunOptions, RunResult, Transport } from "../src/providers/vast-ssh.ts";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

type Answer = { status?: number; json?: unknown };

/** A fake Vast.ai API: `route` answers each call, and every call is recorded. */
function fakeApi(route: (call: Call) => Answer | undefined) {
  const calls: Call[] = [];
  const fetch = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const call = { method: init.method ?? "GET", path: url.pathname.replace(/^\/api/, ""), query: url.searchParams, body };
    calls.push(call);
    const answer = route(call) ?? { json: { success: true } };
    return new Response(JSON.stringify(answer.json ?? {}), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

/** A transport that answers every command with `exit`, recording them. */
function recordingTransport(exit = 0) {
  const commands: string[] = [];
  const transport: Transport = {
    run: async (_id, command) => {
      commands.push(command);
      return { exitCode: exit, stdout: new Uint8Array(), stderr: "" };
    },
    forward: async (_id, port) => port + 10_000,
    close: () => {},
  };
  return { commands, transport };
}

/** A transport that runs commands in a shell on this computer, as SSH would in the instance. */
const localTransport: Transport = {
  async run(_id, command, options: RunOptions = {}): Promise<RunResult> {
    const child = Bun.spawn(["bash", "-c", command], { stdin: options.stdin ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" });
    if (options.stdin && child.stdin) {
      child.stdin.write(options.stdin);
      await child.stdin.end();
    }
    const read = async (stream: ReadableStream<Uint8Array>, on?: (bytes: Uint8Array) => void) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
        on?.(chunk);
      }
      return Buffer.concat(chunks);
    };
    const [stdout, stderr, exitCode] = await Promise.all([read(child.stdout, options.onStdout), read(child.stderr, options.onStderr), child.exited]);
    return { exitCode, stdout, stderr: stderr.toString() };
  },
  forward: async (_id, port) => port,
  close: () => {},
};

const timing = { pollMs: 1, bootMs: 2_000, schedulingMs: 30, sshMs: 2_000, stopMs: 100 };
const publicKey = async () => "ssh-ed25519 AAAAvmbridge vmbridge";

const instance = (status: string | null, extra: Record<string, unknown> = {}) => ({
  id: 7,
  label: 'vmbridge:{"vmbridge":"b1","sandbox-sdk-key":"vm-1"}',
  actual_status: status,
  intended_status: "running",
  public_ipaddr: "203.0.113.5\n",
  ssh_host: "ssh4.vast.ai",
  ssh_port: 31000,
  ports: { "22/tcp": [{ HostIp: "0.0.0.0", HostPort: "40022" }] },
  start_date: 1_700_000_000,
  ...extra,
});

const offers = { offers: [{ id: 101, gpu_name: "GTX 1070", dph_total: 0.058 }, { id: 102, gpu_name: "GTX 1660 S", dph_total: 0.067 }] };

describe("Vast.ai instances", () => {
  test("a new VM rents the cheapest offer that fits, moving on when one is taken, and is ready once SSH answers", async () => {
    let polls = 0;
    const { calls, fetch } = fakeApi((call) => {
      if (call.path === "/v0/ssh/" && call.method === "GET") return { json: [] };
      if (call.path === "/v0/bundles/") return { json: offers };
      if (call.path === "/v0/asks/101/") return { status: 400, json: { success: false, error: "invalid_args", msg: "no_such_ask" } };
      if (call.path === "/v1/instances/") return { json: { instances: [], next_token: null } };
      if (call.path === "/v0/asks/102/") return { json: { success: true, new_contract: 7 } };
      if (call.path === "/v0/instances/7/" && call.method === "GET") return { json: { instances: instance(polls++ < 2 ? "loading" : "running") } };
      return undefined;
    });
    const { commands, transport } = recordingTransport();
    const provider = vast({ apiKey: "vast_secret", gpu: "A100", fetch, transport, publicKey, timing });

    const info = await provider.create({ key: "vm-1", size: "medium", labels: { vmbridge: "b1" } });

    expect(info).toEqual({ id: "7", key: "vm-1", labels: { vmbridge: "b1" }, state: "running", createdAt: 1_700_000_000_000 });
    expect(calls.find((call) => call.method === "POST" && call.path === "/v0/ssh/")?.body).toEqual({ ssh_key: "ssh-ed25519 AAAAvmbridge vmbridge" });
    const search = calls.find((call) => call.path === "/v0/bundles/")!.body as Record<string, unknown>;
    expect(search).toMatchObject({
      cpu_cores_effective: { gte: 8 },
      cpu_ram: { gte: 16_000 },
      disk_space: { gte: 60 },
      gpu_name: { in: ["A100 PCIE", "A100 SXM4", "A100X"] },
      type: "on-demand",
      order: [["dph_total", "asc"]],
    });
    const rent = calls.find((call) => call.path === "/v0/asks/102/")!.body as Record<string, unknown>;
    expect(rent).toMatchObject({ disk: 60, runtype: "ssh_direct", cancel_unavail: true, label: 'vmbridge:{"vmbridge":"b1","sandbox-sdk-key":"vm-1"}' });
    // The taken offer was tried once, never sent again.
    expect(calls.filter((call) => call.path === "/v0/asks/101/")).toHaveLength(1);
    expect(calls.some((call) => call.method === "POST" && call.path === "/v0/instances/7/ssh/")).toBe(true);
    expect(commands.at(-1)).toContain("mkdir -p /workspace");
  });

  test("a machine whose container stops while starting is deleted, and the next offer is rented", async () => {
    let rented = 0;
    const { calls, fetch } = fakeApi((call) => {
      if (call.path === "/v0/ssh/" && call.method === "GET") return { json: [{ id: 1, public_key: "ssh-ed25519 AAAAvmbridge vmbridge" }] };
      if (call.path === "/v0/bundles/") return { json: offers };
      if (call.path.startsWith("/v0/asks/")) return { json: { success: true, new_contract: 7 + rented++ } };
      if (call.path === "/v0/instances/7/" && call.method === "GET") return { json: { instances: instance("exited") } };
      if (call.path === "/v0/instances/8/" && call.method === "GET") return { json: { instances: { ...instance("running"), id: 8 } } };
      return undefined;
    });
    const provider = vast({ apiKey: "vast_secret", fetch, transport: recordingTransport().transport, publicKey, timing });

    const info = await provider.create({ key: "vm-1", size: "small", labels: { vmbridge: "b1" } });

    expect(info.id).toBe("8");
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/v0/instances/7/")).toBe(true);
    // The key was on the account already.
    expect(calls.some((call) => call.method === "POST" && call.path === "/v0/ssh/")).toBe(false);
  });

  test("lists only the instances VM Bridge made with these labels, and finds one by its key", async () => {
    const { calls, fetch } = fakeApi((call) => {
      if (call.path !== "/v1/instances/") return undefined;
      if (!call.query.get("after_token")) return { json: { instances: [instance("running"), { ...instance("running"), id: 8, label: "someone's training run" }], next_token: "t2" } };
      return { json: { instances: [{ ...instance("exited"), id: 9, label: 'vmbridge:{"vmbridge":"other","sandbox-sdk-key":"vm-9"}' }], next_token: null } };
    });
    const provider = vast({ apiKey: "vast_secret", fetch, transport: recordingTransport().transport, publicKey, timing });

    expect((await provider.list({ vmbridge: "b1" })).map((entry) => entry.id)).toEqual(["7"]);
    expect((await provider.find("vm-9"))?.state).toBe("paused");
    expect(calls.filter((call) => call.query.get("after_token") === "t2").length).toBe(2);
  });

  test("a wake waits through the stopped container's own `exited` until the instance runs", async () => {
    const states = ["exited", "exited", "loading", "running"];
    const { fetch } = fakeApi((call) => {
      if (call.path === "/v0/instances/7/" && call.method === "GET") return { json: { instances: instance(states.shift() ?? "running") } };
      return undefined;
    });
    const provider = vast({ apiKey: "vast_secret", fetch, transport: recordingTransport().transport, publicKey, timing });

    await provider.resume!("7");

    expect(states).toEqual([]);
  });

  test("a wake that waits for a GPU rented to someone else is stopped again, with a reason that says so", async () => {
    const { calls, fetch } = fakeApi((call) => {
      if (call.path === "/v0/instances/7/" && call.method === "GET") return { json: { instances: instance("stopped", { cur_state: "scheduling" }) } };
      return undefined;
    });
    const provider = vast({ apiKey: "vast_secret", fetch, transport: recordingTransport().transport, publicKey, timing });

    const error = await provider.resume!("7").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).message).toContain("rented to someone else");
    const puts = calls.filter((call) => call.method === "PUT").map((call) => call.body);
    expect(puts).toEqual([{ state: "running" }, { state: "stopped" }]);
  });

  test("a refused key is an auth error that never shows the key", async () => {
    const { fetch } = fakeApi(() => ({ status: 404, json: { success: false, error: "auth_error", msg: "Invalid user key" } }));
    const provider = vast({ apiKey: "vast_secret", fetch, transport: recordingTransport().transport, publicKey, timing });

    const error = (await provider.connect("7").catch((caught: unknown) => caught)) as SandboxError;

    expect(error.code).toBe("auth");
    expect(String(error.message) + String(error.cause)).not.toContain("vast_secret");
  });

  test("SSH goes straight to the host when it maps port 22, else through Vast.ai's proxy", () => {
    expect(sshTarget(instance("running") as never)).toEqual({ host: "203.0.113.5", port: 40022 });
    expect(sshTarget(instance("running", { ports: null }) as never)).toEqual({ host: "ssh4.vast.ai", port: 31000 });
    expect(parseLabel("vmbridge:not json")).toBeNull();
  });
});

describe("Vast.ai commands and files", () => {
  const dir = mkdtempSync(join(tmpdir(), "vast-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const provider = vast({ apiKey: "vast_secret", fetch: fakeApi(() => undefined).fetch, transport: localTransport, publicKey, timing });

  test("a command runs in its folder with its variables and stdin, and its output streams back", async () => {
    let stdout = "";
    const result = await provider.exec("7", {
      command: 'printf "%s %s " "$(pwd)" "$GREETING"; cat',
      cwd: dir,
      env: { GREETING: "it's hi" },
      stdin: "from stdin",
      timeoutMs: 10_000,
      onChunk: (chunk) => (stdout += chunk.stream === "stdout" ? chunk.text : ""),
    });
    expect(result).toEqual({ exitCode: 0, timedOut: false });
    expect(stdout).toBe(`${dir} it's hi from stdin`);
  });

  test("a command that runs too long is ended and reported as timed out", async () => {
    const result = await provider.exec("7", { command: "sleep 5", cwd: dir, env: {}, timeoutMs: 300, onChunk: () => {} });
    expect(result).toEqual({ exitCode: null, timedOut: true });
  });

  // Instances run Linux, whose `stat` and `find` the file commands use. macOS has other ones.
  const gnu = Bun.spawnSync(["stat", "-c", "%s", "/"]).exitCode === 0 && Bun.spawnSync(["find", "/", "-maxdepth", "0", "-printf", "x"]).exitCode === 0;

  test.skipIf(!gnu)("files are written with their folders and mode, read back, listed, and removed", async () => {
    const path = `${dir}/deep/notes it's.txt`;
    await provider.files.write("7", path, new TextEncoder().encode("hello"), { mode: 0o600 });

    expect(new TextDecoder().decode(await provider.files.read("7", path))).toBe("hello");
    expect(await provider.files.stat("7", path)).toMatchObject({ type: "file", size: 5 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await provider.files.list("7", `${dir}/deep`)).map((entry) => entry.path)).toEqual([path]);

    await provider.files.remove("7", `${dir}/deep`, { recursive: true });
    const missing = (await provider.files.read("7", path).catch((caught: unknown) => caught)) as SandboxError;
    expect(missing.code).toBe("file_not_found");
  });
});
