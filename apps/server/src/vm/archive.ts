import type { Box } from "../providers/index.ts";
import { maynardRoot } from "./maynard.ts";

// Run against the guest's real bare repository and every attached worktree. The
// shallow image has a stale origin/main. Never treat tracking refs as proof of a push.
// No filenames, refs, remote errors or credential helper output enter bridge logs.
export const archiveCheck = String.raw`GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 python3 - <<'PY' 2>/dev/null
import os, subprocess
root = "${maynardRoot}"
common = "/home/node/source.git"
def git(*args, cwd=root, data=None):
    return subprocess.run(["git", "--no-optional-locks", "-C", cwd, *args],
                          input=data, stdout=subprocess.PIPE, check=True).stdout
def require(ok):
    if not ok:
        raise SystemExit(1)

require(git("rev-parse", "--path-format=absolute", "--git-common-dir").strip() == os.fsencode(common))
require(git("remote", "get-url", "origin").strip() == b"https://github.com/ArborealMgmt/MaynardApp.git")
remote = {}
for line in git("ls-remote", "--heads", "--tags", "origin").splitlines():
    sha, ref = line.split(b"\t")
    remote[ref] = sha
main = remote[b"refs/heads/main"]
# Fetch just main's missing history, without updating any tracking ref or FETCH_HEAD.
if git("cat-file", "--batch-check=%(objecttype)", data=main + b"\n").strip() != b"commit":
    git("fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", "refs/heads/main")
known = set(git("cat-file", "--batch-check=%(objectname) %(objecttype)",
                data=b"\n".join(set(remote.values())) + b"\n").splitlines())
published = {line.split()[0] for line in known if line.endswith(b" commit")}
require(main in published)
tips = set()
paths = set()
for entry in git("worktree", "list", "--porcelain", "-z").split(b"\0\0"):
    if not entry:
        continue
    fields = entry.split(b"\0")
    require(fields[0].startswith(b"worktree "))
    path = os.fsdecode(fields[0][9:])
    if b"bare" in fields:
        require(path == common)
        continue
    require(os.path.realpath(path) == path and not any(f.startswith(b"prunable") for f in fields))
    require(git("rev-parse", "--show-toplevel", cwd=path).rstrip(b"\n") == os.fsencode(path))
    require(git("rev-parse", "--path-format=absolute", "--git-common-dir", cwd=path).strip() == os.fsencode(common))
    require(not git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none", cwd=path))
    require(not any(line[:1].islower() or line.startswith(b"S ") for line in git("ls-files", "-v", "-z", cwd=path).split(b"\0")))
    meta = os.fsdecode(git("rev-parse", "--absolute-git-dir", cwd=path).strip())
    for name in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "index.lock"):
        require(not os.path.lexists(os.path.join(meta, name)))
    paths.add(path)
    tips.add(git("rev-parse", "--verify", "HEAD", cwd=path).strip())
require(root in paths)
for ref in git("for-each-ref", "--format=%(refname)").splitlines():
    if ref.startswith(b"refs/remotes/"):
        continue
    require(ref.startswith((b"refs/heads/", b"refs/tags/")))
    if ref.startswith(b"refs/tags/"):
        require(remote.get(ref) == git("rev-parse", "--verify", ref).strip())
    tips.add(git("rev-parse", "--verify", ref + b"^{commit}").strip())
require(tips)
revisions = list(tips) + [b"^" + sha for sha in published]
require(not git("rev-list", "--max-count=1", "--stdin", data=b"\n".join(revisions) + b"\n"))
print("published")
PY`;

export async function publishedCheckout(box: Box) {
  const result = await box.run(archiveCheck, { timeoutMs: 120_000 });
  return result.ok && result.stdout.trim() === "published";
}
