import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { api, errorText, type Message, type Rule, type WatchItem } from "@/shared/lib/api";
import { inQaPage, msgKey, pendingQuery, rulesQuery, useWatchSenders } from "@/features/telegram/lib/inbox";
import { t } from "@/shared/lib/i18n";
import { toast } from "@/shared/lib/notifications";

/** A child tab of Lắng nghe (PO/PM, Mobile…): its name and the watch rules (people) in it. A tab is its people: no one
 *  left, no tab. */
export type WatchTab = { name: string; rules: Rule[]; senders: ReadonlySet<string> };

/** The tabs in the order they were made (their oldest rule first). */
const tabsOf = (rs: Rule[]): WatchTab[] => {
  const m = new Map<string, Rule[]>();
  for (const r of rs) if (r.kind === "watch") m.set(r.group, [...(m.get(r.group) ?? []), r]);
  return [...m].map(([name, rules]) => ({ name, rules, senders: new Set(rules.map((r) => r.value)) }));
};
export const useWatchTabs = () => useQuery({ ...rulesQuery, select: tabsOf });

/** Add a tab (Lắng nghe's +): its name and people in one request, all or none; only people new to listening are
 *  looked up (409 watch_tab_exists: the name is taken). */
export const addWatchTab = (name: string, people: { user_id: string; name: string }[]) =>
  api<void>("/watch/tabs", { method: "POST", json: { name, people: people.map(({ user_id, name }) => ({ user_id, name })) } });

/** Remove a tab in one request (the people's kept messages stay, for a re-add). */
export const removeWatchTab = (tab: WatchTab) => api<void>(`/watch/tabs?name=${encodeURIComponent(tab.name)}`, { method: "DELETE" });

/** Tab Lắng nghe: what the people of its tabs wrote in the day range, newest first. One query feeds the
 *  page and the sidebar count. Read again when the SSE status's `watch` revision moves (use-events); the poll is a fallback. */
export function watchQuery(range: string) {
  return {
    queryKey: ["watch", range],
    queryFn: ({ signal }: { signal: AbortSignal }) => api<WatchItem[]>(`/watch${range ? `?${range}` : ""}`, { signal }),
    refetchInterval: 30_000,
  };
}

/** A Lắng nghe row; `tag`: it is also an open tag of yours (left out of Việc cần xử lý, `offTodo`), shown with the tag's
 *  actions and unread until done (done marks it read on the server). */
export type WatchRow = WatchItem & { tag: boolean };

/** The Lắng nghe page's rows (every tab; the page splits them by `WatchTab.senders`), newest first: their messages, an open tag of theirs as that tag (one the scan missed is
 *  added, or it would be on no page), without what the Q&A page shows (`codes`). Also the sidebar's unread count. */
export function useWatchRows(range: string, codes: ReadonlyMap<string, string>) {
  const q = useQuery(watchQuery(range));
  const pending = useQuery({ ...pendingQuery(range), refetchInterval: 60_000 }).data;
  const po = useWatchSenders();
  const rows = useMemo(() => {
    const tags = new Map((pending ?? []).filter((p) => !p.message.outgoing && po.has(p.message.sender_id ?? "")).map((p) => [msgKey(p.message), p]));
    const out: WatchRow[] = (q.data ?? []).map((i) => {
      const p = tags.get(msgKey(i.message));
      tags.delete(msgKey(i.message));
      return p ? { ...i, message: p.message, seen: false, tag: true } : { ...i, tag: false };
    });
    for (const p of tags.values()) out.push({ chat_title: p.chat_title, message: p.message, seen: false, edited: false, tag: true });
    return out.filter((i) => !inQaPage(codes, i.message)).sort((a, b) => Date.parse(b.message.date) - Date.parse(a.message.date));
  }, [q.data, pending, po, codes]);
  return { q, rows };
}

/** Unread messages in the day range (the sidebar badge). */
export function useWatchUnread(range: string, codes: ReadonlyMap<string, string>) {
  const { rows } = useWatchRows(range, codes);
  return useMemo(() => rows.filter((i) => !i.seen).length, [rows]);
}

/** Mark read / unread; the rows move at once and come back on a failure (the toast says why). */
export function useSeen() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ ms, seen }: { ms: Message[]; seen: boolean }) =>
      api<void>("/watch/seen", { method: "PUT", json: { items: ms.map((m) => ({ chat_id: m.chat_id, message_id: m.message_id })), seen } }),
    onMutate: async ({ ms, seen }) => {
      await qc.cancelQueries({ queryKey: ["watch"] });
      const keys = new Set(ms.map(msgKey));
      qc.setQueriesData<WatchItem[]>({ queryKey: ["watch"] }, (d) => d?.map((i) => (keys.has(msgKey(i.message)) ? { ...i, seen } : i)));
    },
    onError: (e) => toast({ text: errorText(e, {}, t("Không lưu được trạng thái đọc, thử lại")) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["watch"] }),
  });
}
