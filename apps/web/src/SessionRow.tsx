import { useState, type ReactNode } from "react";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import { GitMergeIcon, GitPullRequestClosedIcon, GitPullRequestDraftIcon, GitPullRequestIcon } from "@hugeicons/core-free-icons";
import { toast } from "sonner";
import type { ProjectInfo, PullRequest, SessionActivity, SessionAgent, VmOpenCodeSession, VmSession } from "@vmbridge/contracts";
import { cn } from "@/lib/utils";
import { copyText } from "@/lib/clipboard";
import t3code from "./assets/agents/t3code.png";
import { AgentLogo, ProjectIcon } from "./brand.tsx";
import { SessionStatus } from "./SessionStatus.tsx";

const pullRequestLooks: Record<PullRequest["state"], { icon: IconSvgElement; className: string; label: string }> = {
  open: { icon: GitPullRequestIcon, className: "text-emerald-600 dark:text-emerald-300/90", label: "Open" },
  draft: { icon: GitPullRequestDraftIcon, className: "text-muted-foreground", label: "Draft" },
  merged: { icon: GitMergeIcon, className: "text-violet-600 dark:text-violet-300/90", label: "Merged" },
  closed: { icon: GitPullRequestClosedIcon, className: "text-red-600 dark:text-red-300/90", label: "Closed" },
};

/** A T3 agent's logo, or its initial when it has none. */
export function AgentAvatar({ agent, className }: { agent: SessionAgent; className?: string }) {
  if (agent.kind) return <AgentLogo agent={agent.kind} bare className={className} />;
  return <span className={cn("grid shrink-0 place-items-center text-[11px] font-semibold text-muted-foreground", className)}>{agent.name.slice(0, 1).toUpperCase()}</span>;
}

/** An OpenCode provider's logo from models.dev, the catalog OpenCode names providers by, or its initial. */
function ProviderMark({ provider, className }: { provider: { id: string; name: string }; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className={cn("grid shrink-0 place-items-center text-[8px] font-semibold text-muted-foreground", className)}>{provider.name.slice(0, 1).toUpperCase()}</span>;
  return (
    <img
      src={`https://models.dev/logos/${encodeURIComponent(provider.id)}.svg`}
      alt=""
      referrerPolicy="no-referrer"
      className={cn("shrink-0 object-contain dark:invert", className)}
      draggable={false}
      onError={() => setFailed(true)}
    />
  );
}

/** The app a session runs in, with its provider's logo on the corner. */
function AppMark({ app, provider, label }: { app: "t3code" | "opencode"; provider: ReactNode; label: string }) {
  return (
    <span className="relative shrink-0" title={label}>
      {app === "t3code" ? <img src={t3code} alt="" className="size-5 rounded-[5px]" draggable={false} /> : <AgentLogo agent="opencode" className="size-5 rounded-[5px]" />}
      {provider && <span className="absolute -top-1.5 -right-1.5 grid size-3.5 place-items-center rounded-full bg-card ring-1 ring-border">{provider}</span>}
    </span>
  );
}

interface SessionRowProps {
  project: ProjectInfo | undefined;
  title: string;
  activity: SessionActivity;
  model: string | null;
  app: "t3code" | "opencode";
  provider: ReactNode;
  /** The app and provider, named, for the logo's tooltip. */
  appLabel: string;
  pullRequest: PullRequest | null;
  /** What clicking the row does, with its tooltip. */
  open?: { title: string; run: (target: HTMLElement) => void };
}

/** A session laid out like an item in T3's sidebar: its project and status, its title, then its model, pull request and app. */
function SessionRow({ project, title, activity, model, app, provider, appLabel, pullRequest, open }: SessionRowProps) {
  const pull = pullRequest && pullRequestLooks[pullRequest.state];
  return (
    <div className={cn("relative flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2.5", open && "hover:bg-muted")}>
      {/* Over the whole row, so the pull request's link can sit above it rather than inside a button. */}
      {open && <button type="button" className="absolute inset-0 cursor-pointer rounded-lg" title={open.title} aria-label={`${title}: ${open.title}`} onClick={(event) => open.run(event.currentTarget)} />}
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          {project && <ProjectIcon icon={project.icon} />}
          <span className="truncate">{project?.title}</span>
        </span>
        <SessionStatus activity={activity} />
      </div>
      <div className="truncate text-[13px] font-medium">{title}</div>
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">{model ?? "No model"}</span>
        <span className="flex shrink-0 items-center gap-2.5">
          {pullRequest && pull && (
            <a
              href={pullRequest.url}
              target="_blank"
              rel="noreferrer"
              className={cn("relative flex items-center gap-1 font-medium hover:underline", pull.className)}
              title={`${pull.label} pull request #${pullRequest.number}`}
            >
              <HugeiconsIcon icon={pull.icon} className="size-3.5" strokeWidth={2} />
              {pullRequest.number}
            </a>
          )}
          <AppMark app={app} provider={provider} label={appLabel} />
        </span>
      </div>
    </div>
  );
}

/** A T3 thread on a VM. */
export function T3SessionItem({ session, project }: { session: VmSession; project: ProjectInfo | undefined }) {
  const { agent } = session;
  return (
    <SessionRow
      project={project}
      title={session.title}
      activity={session.activity}
      model={session.model}
      app="t3code"
      provider={agent && <AgentAvatar agent={agent} className="size-2.5" />}
      appLabel={["T3 Code", agent?.name].filter(Boolean).join(", ")}
      pullRequest={session.pullRequest}
    />
  );
}

/** A VM's OpenCode session. Clicking it copies the command that opens its worktree again, when it has one. */
export function OpenCodeSessionItem({ session, project }: { session: VmOpenCodeSession; project: ProjectInfo | undefined }) {
  const { provider, resumeCommand } = session;
  return (
    <SessionRow
      project={project}
      title={session.title}
      activity={session.activity}
      model={session.model}
      app="opencode"
      provider={provider && <ProviderMark provider={provider} className="size-2.5" />}
      appLabel={["OpenCode", provider?.name].filter(Boolean).join(", ")}
      pullRequest={session.pullRequest}
      open={
        resumeCommand
          ? {
              title: resumeCommand,
              run: async (target) => {
                if (await copyText(resumeCommand, target)) toast.success("Copied.");
                else toast.error("Copy failed.");
              },
            }
          : undefined
      }
    />
  );
}
