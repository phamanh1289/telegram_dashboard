"use client";

import { ArrowRight, Dot, FilePen, FileX2, Hourglass, type LucideIcon, UserRound } from "lucide-react";
import type { ReactNode } from "react";
import { Markdown } from "@/shared/components/markdown";
import type { Task } from "@/shared/lib/api";
import { useT } from "@/shared/lib/i18n";
import { STATE_TONE, stateLabel } from "@/features/telegram/lib/inbox";
import { cn } from "@/shared/lib/utils";

// The Trạng thái section every session answer ends with (ai_prompts TASK_STATE_LINE): its first item is the machine
// keyword the list reads (ai_prompts.task_state, same words), the rest are context lines (code edited, who must confirm,
// what you need to do, the next step). Shown as a card under the answer instead of plain bullets.

type State = NonNullable<Task["state"]>;
export type StateSection = { body: string; state: State; lines: string[] };

const HEAD = /\*\*(?:Trạng thái|Status|State)\*\*:?/gi;
const KEYWORD = /^`?(xong|chờ trả lời|cần bạn|done|waiting|needs you)`?[\s:.,;–-]*/i;
const STATES: Record<string, State> = { xong: "done", "chờ trả lời": "waiting", "cần bạn": "you", done: "done", waiting: "waiting", "needs you": "you" };

/** The answer without its Trạng thái section, and that section; null when it has none (shown as written). */
export function splitState(text: string): StateSection | null {
  const m = [...text.matchAll(HEAD)].at(-1); // the last one: the section closes the answer
  if (!m) return null;
  const items = text.slice(m.index + m[0].length).split("\n").map((l) => l.replace(/^\s*[-•*]\s+/, "").trim()).filter(Boolean);
  const k = KEYWORD.exec(items[0] ?? "");
  if (!k) return null;
  const note = items[0].slice(k[0].length).trim();
  return { body: text.slice(0, m.index).trimEnd(), state: STATES[k[1].toLowerCase()], lines: note ? [note, ...items.slice(1)] : items.slice(1) };
}

// What a context line is about, by how the prompt asks it to start (in either language)
const KINDS: [RegExp, LucideIcon, string][] = [
  [/^(đã sửa|code edited|edited)/i, FilePen, "text-ok"],
  [/^(chưa sửa|no code|not edited)/i, FileX2, "text-ink-3"],
  [/^(chờ|waiting)/i, Hourglass, "text-info"],
  [/^(cần bạn|needs you|you need)/i, UserRound, "text-warn"],
  [/^(tiếp theo|next)/i, ArrowRight, "text-hl-2"],
];
const kindOf = (line: string) => KINDS.find(([re]) => re.test(line.replace(/^[*`_]+/, ""))) ?? [/./, Dot, "text-ink-3"] as const;

/** `waits`: who a waiting answer waits on, as the server read it (the list's words, "Chờ BE & PO confirm"); `qa`: the
 *  session's Q&A threads (codes that open the Q&A tab), in any state: a `cần bạn` answer often also waits on BE / PO. */
export function StateCard({ s, waits, qa }: { s: StateSection; waits?: string[]; qa?: ReactNode }) {
  const t = useT();
  return (
    <section aria-label={t("Trạng thái")} className="mt-3 grid gap-2 rounded-lg border border-rule bg-paper-2 px-3 py-2.5 animate-in fade-in-0 duration-(--dur-short)">
      <p className="flex items-center gap-2 text-xs text-ink-3">
        {t("Trạng thái")}
        <span className={cn("rounded-full px-2 py-0.5 text-2xs font-medium", STATE_TONE[s.state].pill)}>{stateLabel({ state: s.state, waits: waits as Task["waits"] })}</span>
      </p>
      {s.lines.length > 0 && (
        <ul className="grid gap-1">
          {s.lines.map((l, i) => {
            const [, Icon, tone] = kindOf(l);
            return (
              <li key={i} className="flex items-start gap-2">
                <Icon className={cn("mt-1 size-3.5 shrink-0", tone)} aria-hidden />
                <Markdown text={l} className="min-w-0 text-sm text-ink" />
              </li>
            );
          })}
        </ul>
      )}
      {qa}
    </section>
  );
}
