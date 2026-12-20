import type { Box } from "../providers/index.ts";
import { maynardRoot } from "./maynard.ts";
import { quote, root, runProgram, t3DataDir } from "./runtime.ts";
import { instructionHash, skillsFingerprint, type SkillsState } from "./skills.ts";

export const maynardInstructions = `## MaynardApp on Agent37

The prebuilt project root is /home/node/MaynardApp. Check pwd first. Only at that root, run the ordinary command \`pnpm dev\`. T3's pnpm launcher switches to node, removes CI, loads the development Neon key, prepares first-run files and retries Functions startup. No Neon login or pasted key is needed. Never display credentials. Check an existing server with \`maynard node /opt/maynard-image/health.cjs\` before starting another.
For database commands at that root use \`maynard pnpm db:...\` with the repository's documented script. Use the normal T3 shell for Git. The maynard helper always changes to the prebuilt root. Never use it to run commands for a separate worktree. Follow repository instructions for editing and worktree permissions.`;

export function privateSkills(state: SkillsState): SkillsState {
  const instructions = state.instructions.filter((entry) => entry.agent !== "claude" && entry.agent !== "codex");
  for (const agent of ["claude", "codex"] as const) {
    const existing = state.instructions.find((entry) => entry.agent === agent)?.text;
    const text = existing ? existing + "\n\n" + maynardInstructions : maynardInstructions;
    instructions.push({ agent, text, hash: instructionHash(text) });
  }
  return { ...state, instructions, fingerprint: skillsFingerprint(state.skills, instructions) };
}

// T3 searches the managed Node bin before npm/bin. The node user's clean PATH uses /opt/pilot.
export const pnpmLauncher = `#!/bin/bash
# VM Bridge MaynardApp launcher
set -eu
if [[ "$(pwd -P)" == ${maynardRoot} && $EUID == 0 ]]; then
  if [[ $# == 1 && $1 == dev ]] || [[ $# == 2 && $1 == run && $2 == dev ]]; then
    exec /usr/local/bin/maynard bash /opt/maynard-image/local.sh neon
  fi
fi
exec ${root}/npm/bin/pnpm "$@"
`;

export async function installMaynardDev(box: Box) {
  // Never replace an unrelated pnpm or a developer's Gemini rules. Each write is atomic.
  await runProgram(box, `
umask 077
test -x ${root}/npm/bin/pnpm
test -x /usr/local/bin/maynard
test -r /opt/maynard-image/local.sh
write_managed() {
  local path="$1" contents="$2" mode="$3" temp
  temp="$(mktemp "$path.XXXXXXXX")"
  printf '%s' "$contents" > "$temp"
  chmod "$mode" "$temp"
  mv -fT "$temp" "$path"
}
launcher=${root}/node/bin/pnpm
if [[ -L "$launcher" ]] || { [[ -e "$launcher" ]] && ! grep -Fqx '# VM Bridge MaynardApp launcher' "$launcher"; }; then
  echo 'Unexpected pnpm in the managed Node directory' >&2
  exit 1
fi
write_managed "$launcher" ${quote(pnpmLauncher)} 755
for home in "$HOME/.gemini" ${t3DataDir}/userdata/providers/antigravity/*; do
  [[ -d "$home" && ! -L "$home" ]] || continue
  rules="$home/GEMINI.md"
  if [[ ! -e "$rules" && ! -L "$rules" ]]; then
    write_managed "$rules" ${quote(maynardInstructions)} 600
  fi
done`, "Installing MaynardApp development commands");
}
