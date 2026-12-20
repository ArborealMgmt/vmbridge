import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveCheck } from "../src/vm/archive.ts";

test("archive checks all worktrees and live remote reachability, including a bare source repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "archive-"));
  try {
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: dir });
      if (r.exitCode) throw Error(r.stderr.toString());
    };
    const app = join(dir, "app");
    const common = join(dir, "source.git");
    const remote = join(dir, "remote.git");
    const second = join(dir, "other checkout");
    git("init", "-b", "main", app);
    const file = join(app, "tracked");
    writeFileSync(file, "a");
    git("-C", app, "add", ".");
    git("-C", app, "commit", "-m", "initial");
    git("clone", "--bare", app, remote);
    git("clone", "--bare", remote, common);
    git("--git-dir", common, "worktree", "add", "-b", "pilot", second, "main");
    git("--git-dir", common, "worktree", "add", "-b", "topic", join(dir, "root"), "main");
    const script = archiveCheck.replace("/home/node/MaynardApp", join(dir, "root"))
      .replace("/home/node/source.git", common).replace("https://github.com/ArborealMgmt/MaynardApp.git", remote);
    const clean = () => Bun.spawnSync(["bash", "-c", script], { cwd: dir }).stdout.toString().trim() === "published";
    expect(clean()).toBe(true);
    writeFileSync(join(second, "new"), "changes");
    expect(clean()).toBe(false);
    git("-C", second, "add", "new");
    expect(clean()).toBe(false);
    git("-C", second, "stash");
    expect(clean()).toBe(false);
    git("-C", second, "stash", "pop");
    git("-C", second, "add", "new");
    git("-C", second, "commit", "-m", "unpublished");
    expect(clean()).toBe(false);
    git("-C", second, "push", "origin", "pilot");
    expect(clean()).toBe(true);
    git("-C", second, "switch", "--detach");
    git("-C", second, "commit", "--allow-empty", "-m", "detached");
    expect(clean()).toBe(false);
    git("-C", second, "switch", "pilot");
    git("-C", app, "commit", "--allow-empty", "-m", "later main");
    git("-C", app, "push", remote, "main");
    expect(clean()).toBe(true);
    git("--git-dir", remote, "update-ref", "-d", "refs/heads/pilot");
    expect(clean()).toBe(false);
    rmSync(remote, { recursive: true });
    expect(clean()).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
