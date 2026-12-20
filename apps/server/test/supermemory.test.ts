import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const box = { provider: "agent37", files: {
    write: async (file: string, data: string, options: { mode: number }) => {
      expect(file).toStartWith("/root/.vmbridge-memory-");
      expect(options.mode).toBe(0o600);
      sent.push(data);
    },
  }, run: async (cmd: string) => {
    if (cmd.startsWith("rm -f ")) return { ok: true };
    expect(cmd).not.toContain("sm_");
    expect(cmd).toContain("apply bridge --namespace 'dev_test' --migrate");
    expect(cmd).toContain("exec </root/.vmbridge-memory-");
    return { ok, stderr: sent.at(-1) };
  } } as unknown as Box;
  const session = (tags: string[], permission = "write") => (async (_url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    return Response.json({ org: { name: "Arboreal" }, scope: { type: "scoped", permission, tags } });
  }) as unknown as typeof fetch;
  const valid = session(["dev_test"]);
  try {
    await installMemory(box, {}, valid);
    await installMemory({ provider: "instabox" } as unknown as Box, env, valid);
    writeFileSync(helper, "print('fixture')");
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
  } finally {
    rmSync(dir, { recursive: true });
  }
});
