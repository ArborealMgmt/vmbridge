import Image from "next/image";
import { copy } from "@/lib/copy";
import { Section } from "./Section";

/** `vb opencode` on the home page: what it does in a few lines, beside a frame of a real session. */
export function OpenCode() {
  const section = copy.openCodeHome;
  return (
    <Section
      id="opencode"
      title={section.title}
      body={section.body}
      side={
        <ul className="space-y-3">
          {section.points.map((point) => (
            <li key={point} className="flex gap-3 text-base leading-relaxed text-muted-foreground">
              <span aria-hidden className="mt-[0.7em] size-1 shrink-0 rounded-full bg-primary" />
              {point}
            </li>
          ))}
        </ul>
      }
    >
      <div className="rounded-xl bg-card p-1.5">
        <Image src="/shots/opencode.png" alt={section.alt} width={2520} height={1520} sizes="(min-width: 1280px) 912px, 100vw" className="h-auto w-full rounded-lg" />
      </div>
    </Section>
  );
}
