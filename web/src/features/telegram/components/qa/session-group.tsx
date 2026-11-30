"use client";

import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { AiBotIcon } from "@/shared/components/ai/chat";
import { Fold } from "@/shared/components/ui/fold";
import { Hint } from "@/shared/components/ui/hint";
import type { QaItem } from "@/shared/lib/api";
import { useT } from "@/shared/lib/i18n";
import { cn } from "@/shared/lib/utils";
import { askAnswered, byRef } from "@/features/telegram/lib/qa";
import { PILL } from "@/features/telegram/components/qa/bits";

/** Threads asked from one AI Agent session (its "#REF-…" code) as one rail entry: the code, how many of the session's
 *  threads (`items`: every one listed, a late one up top included) have an answer or are marked Xong, and the rows
 *  folded under it (`children`). */
export function SessionGroup({ refCode, items, open, onToggle, children }: {
  refCode: string; items: QaItem[]; open: boolean; onToggle: () => void; children: ReactNode;
}) {
  const tx = useT();
  const done = items.filter((i) => i.done || askAnswered(i)).length;
  return (
    <li className="grid grid-cols-1">
      <Hint side="bottom" text={tx("Các câu hỏi gửi từ cùng một phiên AI Agent (mã {ref} ở cuối câu hỏi). Bấm để mở / gập.", { ref: refCode })}>
        <button type="button" aria-expanded={open} onClick={onToggle}
          className="flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors duration-(--dur-micro) hover:bg-paper-2">
          <ChevronRight className={cn("size-4 shrink-0 text-ink-2 transition-transform duration-(--dur-short) ease-(--ease-out)", open && "rotate-90")} aria-hidden />
          <AiBotIcon className="size-4 shrink-0 text-hl-2" />
          <span className="font-mono text-xs font-medium text-ink">{refCode}</span>
          <span className="min-w-0 flex-1 truncate text-xs text-ink-3">{tx("{n} câu hỏi", { n: items.length })}</span>
          <span className={cn(PILL, done === items.length ? "bg-ok-wash text-ok" : "bg-warn-wash text-warn")}>
            {tx("{n}/{total} đã trả lời", { n: done, total: items.length })}
          </span>
        </button>
      </Hint>
      <Fold open={open}><ul className="ml-3 grid grid-cols-1 gap-0.5 border-l border-rule pl-1.5">{children}</ul></Fold>
    </li>
  );
}

/** A list's threads with each session's (2 or more, `refs`: code → REF) folded under one `SessionGroup` at its newest
 *  thread's place. `reps`: what the list lays out (the newest of a session, every other thread); `entry`: the rail
 *  entry of a rep. A group starts open while it waits on an answer or holds `current` (the open thread). `pool`: every
 *  thread listed (`items` may leave the late ones out), what a group's "n/m đã trả lời" counts. */
export function useSessions(items: QaItem[], refs: ReadonlyMap<string, string>, current: string | null, pool: QaItem[] = items) {
  const [shut, setShut] = useState<Record<string, boolean>>({});
  const groups = byRef(items, refs);
  const groupOf = (i: QaItem) => groups.get(refs.get(i.code) ?? "") ?? [i];
  const repOf = (i: QaItem) => groupOf(i)[0];
  const isOpen = (r: string, its: QaItem[]) => !(shut[r] ?? !(its.some((i) => !i.done && !askAnswered(i)) || its.some((i) => i.code === current)));
  return {
    reps: items.filter((i) => repOf(i) === i), groupOf, repOf,
    /** Unfold the group holding `code` (j / k, a thread opened from elsewhere). */
    unfold: (code: string) => { const r = refs.get(code); if (r && groups.has(r)) setShut((s) => (s[r] ? { ...s, [r]: false } : s)); },
    entry: (i: QaItem, row: (x: QaItem) => ReactNode) => {
      const r = refs.get(i.code) ?? "", its = groups.get(r);
      if (!its) return row(i);
      const on = isOpen(r, its);
      return <SessionGroup key={r} refCode={r} items={pool.filter((x) => refs.get(x.code) === r)} open={on} onToggle={() => setShut((s) => ({ ...s, [r]: on }))}>{its.map(row)}</SessionGroup>;
    },
  };
}
