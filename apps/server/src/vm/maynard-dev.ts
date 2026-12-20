import type { Box } from "../providers/index.ts";
import { maynardRoot } from "./maynard.ts";
import { check, quote, root, runProgram, t3DataDir } from "./runtime.ts";
import { instructionHash, skillsFingerprint, type SkillsState } from "./skills.ts";

export const maynardInstructions = `## MaynardApp on Agent37

The prebuilt project root is /home/node/MaynardApp. Check pwd first. Only at that root, run the ordinary command \`pnpm dev\`. T3's pnpm launcher switches to node, removes CI, loads the development Neon key, prepares first-run files and retries Functions startup. No Neon login or pasted key is needed. Never display credentials. An explicit dev-server request may already be booting in parallel. Run \`pnpm dev\` if needed. It joins an in-progress start. Never launch a second copy by bypassing the launcher. Check readiness with \`maynard node /opt/maynard-image/health.cjs\`. Once healthy, include the phone link from \`cat /workspace/.vmbridge/maynard-phone\` if present. Open that link in the phone’s own browser with Tailscale connected. It selects this sandbox across tabs. Do not send localhost for phone access, start a public tunnel or install browser packages. Only use this link for the prebuilt root.
The app here uses the development database. The maynard MCP connector, when enabled, acts in PRODUCTION as the signed-in staff member. Check whoami before acting and follow repository authorization, preview and confirmation rules. Never treat a development request as permission to change production. If a call fails, verify its outcome before repeating it. Never ask for tokens or sign in from the sandbox.
For browser work requested inside T3, use preview_status first and preview_open on http://127.0.0.1:32671 when needed. T3 Preview runs sandboxed Chrome under a dedicated account and shares the tab with the human. Use preview_snapshot and preview_act, respecting human control. It has a fresh profile on each browser launch. The phone browser is a separate session. Never disable Chrome’s sandbox.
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
  [[ ! -L "$rules" ]] || continue
  # Replace only byte-identical instructions generated by earlier field builds.
  if [[ -e "$rules" ]]; then
    [[ -f "$rules" ]] || continue
    case "$(sha256sum <"$rules" | cut -d' ' -f1)" in
      34c5a66f65e96efdd6c6866218b9bb4340c8e9cadc0ac80ebb2f39a10e3613b7) ;;
      b13fec6ff0eb646cde417b83d983d2381f863892230f03b0395bbdcd7be1f333) ;;
      a81f8d66b1c80d4dfba6371110b4310553dcd6a5827c57e12e90198228ba4b01) ;;
      7f1153c1eee589dc768b1ba897ff15c54e011795c7833d6d612e6d3f19fe69b8) ;;
      *) continue ;;
    esac
  fi
  write_managed "$rules" ${quote(maynardInstructions)} 600
done`, "Installing MaynardApp development commands");
}
