import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configurePools, poolCredentials, poolKey, poolSetup } from "../src/vm/pools.ts";

const sample = "a".repeat(64);

test("only opted-in Agent37 VMs read a private regular key file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-"));
  try {
    const path = join(dir, "key");
    expect(poolKey("agent37", "")).toBeUndefined();
    expect(poolKey("instabox", path)).toBeUndefined();
    writeFileSync(path, sample + "\n", { mode: 0o600 });
    expect(poolKey("agent37", path)).toBe(sample);
    symlinkSync(path, path + ".link");
    expect(() => poolKey("agent37", path + ".link")).toThrow();
    chmodSync(path, 0o644);
    expect(() => poolKey("agent37", path)).toThrow("private");
    chmodSync(path, 0o600);
    writeFileSync(path, "wrong");
    expect(() => poolKey("agent37", path)).toThrow("Invalid");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("pool configuration targets the three native drivers and keeps the key out of shell setup", async () => {
  const calls: unknown[] = [];
  await configurePools({ call: async <T>(tag: string, payload: unknown) => {
    if (tag === "server.getConfig") return { providers: [] } as T;
    if (tag === "provider.auth.start") {
      expect(payload).toEqual({ instanceId: "antigravity" });
      return {} as T;
    }
    expect(tag).toBe("server.updateSettings");
    calls.push(payload);
    return {} as T;
  } }, sample);
  expect(calls).toHaveLength(3);
  for (const [index, id] of ["codex", "claudeAgent", "antigravity"].entries()) {
    expect(calls[index]).toMatchObject({ providerInstanceMutation: { operation: "upsert", instanceId: id, instance: { enabled: true, driver: id } } });
  }
  expect(poolCredentials(sample).anthropicAuthToken).toBe(sample);
  expect(JSON.stringify(calls[2])).toContain(sample);
  expect(poolSetup).not.toContain(sample);
  expect(poolSetup).toContain('env_key = "CLIPROXY_VM_KEY"');
  await expect(configurePools({ call: async () => { throw Error(sample); } }, sample)).rejects.toThrow(/^Could not configure Codex Pool in Agent37 T3$/);
});

test("an unchanged connected pool keeps its existing instances and auth session", async () => {
  const tags: string[] = [];
  await configurePools({ call: async <T>(tag: string) => {
    tags.push(tag);
    return { providers: [
      { instanceId: "codex", displayName: "Codex Pool", enabled: true },
      { instanceId: "claudeAgent", displayName: "Claude Pool", enabled: true },
      { instanceId: "antigravity", displayName: "Antigravity Pool", enabled: true, status: "ready", models: [{}] },
    ] } as T;
  } }, sample, false);
  expect(tags).toEqual(["server.getConfig", "server.getConfig"]);
});
