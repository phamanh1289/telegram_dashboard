import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { api, errorText, type Message, type WatchItem } from "@/shared/lib/api";
import { inQaPage, msgKey, pendingQuery, useWatchSenders } from "@/features/telegram/lib/inbox";
import { t } from "@/shared/lib/i18n";
import { toast } from "@/shared/lib/notifications";

/** Tab PO/PM: what the people of Settings › Lắng nghe PO/PM wrote in the day range, newest first. One query feeds the
 *  page and the sidebar count. ponytail: polled (their messages add no change-feed row), push it when 30 s is slow. */
export function watchQuery(range: string) {
  return {
    queryKey: ["watch", range],
    queryFn: ({ signal }: { signal: AbortSignal }) => api<WatchItem[]>(`/watch${range ? `?${range}` : ""}`, { signal }),
    refetchInterval: 30_000,
  };
}

/** A PO/PM row; `tag`: it is also an open tag of yours (left out of Việc cần xử lý, `offTodo`), shown with the tag's
 *  actions and unread until done (done marks it read on the server). */
export type WatchRow = WatchItem & { tag: boolean };

/** The PO/PM page's rows, newest first: their messages, an open tag of theirs as that tag (one the scan missed is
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
