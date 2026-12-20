import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import { readdirSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/types.ts";
import { installMemory } from "../src/vm/supermemory.ts";

test("verify a personal key before provisioning, rotate on wake and suppress guest diagnostics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-"));
  const path = join(dir, "key");
  const helper = join(dir, "helper");
  const env = { VMBRIDGE_MAYNARD_MEMORY_KEY_FILE: path, VMBRIDGE_MAYNARD_MEMORY_HELPER: helper,
    VMBRIDGE_MAYNARD_MEMORY_NAMESPACE: "dev_test" };
  const sent: string[] = [];
  let ok = true;
  const box = { provider: "agent37", run: async (cmd: string, options?: { stdin?: string }) => {
    for (const value of ["sm_first", "sm_second"]) {
      expect(options?.stdin ?? "").not.toContain(value);
      expect(cmd).not.toContain(value);
      expect(cmd).not.toContain(Buffer.from(value).toString("base64"));
    }
    const local = cmd.replaceAll("/workspace/.vmbridge/node/bin/node", "node")
      .replaceAll("/run/vmbridge-input-", dir + "/guest-");
    const result = spawnSync("bash", ["-c", local], { encoding: "utf8", input: options?.stdin });
    if (cmd.includes("apply bridge")) {
      sent.push(result.stdout);
      return { ok: ok && result.status === 0, stderr: sent.at(-1) };
    }
    return { ok: result.status === 0, stdout: result.stdout };
  } } as unknown as Box;
  const session = (tags: string[], permission = "write") => (async (_url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    return Response.json({ org: { name: "Arboreal" }, scope: { type: "scoped", permission, tags } });
  }) as unknown as typeof fetch;
  const valid = session(["dev_test"]);
  try {
    await installMemory(box, {}, valid);
    await installMemory({ provider: "instabox" } as unknown as Box, env, valid);
    writeFileSync(helper, "import sys; print(sys.stdin.read())");
    writeFileSync(path, "sm_first", { mode: 0o644 });
    await expect(installMemory(box, env, valid)).rejects.toThrow("private");
    chmodSync(path, 0o600);
    for (const bad of [session(["dev_other"]), session(["dev_test","dev_other"]), session(["dev_test"], "read")])
      await expect(installMemory(box, env, bad)).rejects.toThrow("scope");
    expect(sent).toEqual([]);
    await installMemory(box, env, valid);
    writeFileSync(path, "sm_second");
    await installMemory(box, env, valid);
    expect(sent).toEqual(["sm_first\n", "sm_second\n"]);
    ok = false;
    await expect(installMemory(box, env, valid)).rejects.toThrow(/^Personal memory installation failed$/);
    expect(readdirSync(dir).sort()).toEqual(["helper", "key"]);
  } finally {
    rmSync(dir, { recursive: true });
  }
}, 30_000);
