import type { Box } from "../providers/index.ts";
import { maynardRoot } from "./maynard.ts";
import { check, quote, root, runProgram, t3DataDir } from "./runtime.ts";
import { instructionHash, skillsFingerprint, type SkillsState } from "./skills.ts";

export const maynardInstructions = `## MaynardApp on Agent37

The prebuilt project root is /home/node/MaynardApp. Check pwd first. Only at that root, run the ordinary command \`pnpm dev\`. T3's pnpm launcher switches to node, removes CI, loads the development Neon key, prepares first-run files and retries Functions startup. No Neon login or pasted key is needed. Never display credentials. An explicit dev-server request may already be booting in parallel. Run \`pnpm dev\` if needed. It joins an in-progress start. Never launch a second copy by bypassing the launcher. Check readiness with \`maynard node /opt/maynard-image/health.cjs\`. Once healthy, include the phone link from \`cat /workspace/.vmbridge/maynard-phone\` if present. Open that link in the phone’s own browser with Tailscale connected. It selects this sandbox across tabs. Do not send localhost for phone access, start a public tunnel or install browser packages. T3’s embedded browser is separate. Only use this link for the prebuilt root.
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

// Match complete, explicit requests only. Never infer intent from titles, history or quoted context.
export function wantsDev(message: unknown) {
  const text = typeof message === "string" ? message : (message as { text?: unknown } | null)?.text;
  return typeof text === "string" && /^(?:please )?(?:(?:start|open|launch|run|spin up) (?:(?:a|the|my) )?(?:maynardapp )?dev(?:elopment)? server|(?:run )?pnpm (?:run )?dev)(?: for me)?[.!]?$/i.test(text.trim());
}

const dev = `flock -n -E 73 --close ${root}/maynard-dev.lock /usr/local/bin/maynard bash /opt/maynard-image/local.sh neon`;

export async function startMaynardDev(box: Box) {
  await check(box, `test -s /etc/maynard/neon-api-key || exit 1
umask 077
nohup setsid ${dev} >/var/log/maynard-dev.log 2>&1 </dev/null &`, "Starting MaynardApp dev");
}

// T3 searches the managed Node bin before npm/bin. The node user's clean PATH uses /opt/pilot.
export const pnpmLauncher = `#!/bin/bash
# VM Bridge MaynardApp launcher
set -eu
if [[ "$(pwd -P)" == ${maynardRoot} && $EUID == 0 ]]; then
  if [[ $# == 1 && $1 == dev ]] || [[ $# == 2 && $1 == run && $2 == dev ]]; then
    ${dev} && exit 0 || status=$?
    [[ $status == 73 ]] || exit "$status"
    echo "MaynardApp is already starting or running. Waiting for health."
    for i in {1..120}; do
      flock -n ${root}/maynard-dev.lock true && break
      maynard node /opt/maynard-image/health.cjs 2>/dev/null && exit 0
      sleep 4
    done
    echo "Dev server did not become healthy. Check the original launch." >&2
    exit 1
  fi
fi
exec ${root}/npm/bin/pnpm "$@"
`;

export async function installMaynardDev(box: Box, phone?: string) {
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
${phone ? `write_managed ${root}/maynard-phone ${quote(phone + "\n")} 600` : `rm -f ${root}/maynard-phone`}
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
