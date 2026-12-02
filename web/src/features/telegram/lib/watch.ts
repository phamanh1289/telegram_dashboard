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
    for (const p of tags.values()) out.push({ chat_title: p.chat_title, message: p.message, seen: false, edited: false, answer_of: null, release: false, tag: true });
    return out.filter((i) => !inQaPage(codes, i.message)).sort((a, b) => Date.parse(b.message.date) - Date.parse(a.message.date));
  }, [q.data, pending, po, codes]);
  return { q, rows };
}

/** Unread messages in the day range (the sidebar badge): what the page's tabs show (Release, each tab's cards), each
 *  message once. */
export function useWatchUnread(range: string, codes: ReadonlyMap<string, string>) {
  const { rows } = useWatchRows(range, codes);
  const tabs = useWatchTabs().data;
  return useMemo(() => {
    const unread = new Set(releaseRows(rows).filter((r) => !r.seen).map((r) => msgKey(r.message)));
    for (const tab of tabs ?? []) {
      for (const c of clustersOf(rows, tab.senders)) for (const r of [c.head, ...c.answers]) if (!r.seen) unread.add(msgKey(r.message));
    }
    return unread.size;
  }, [rows, tabs]);
}

/** A reply to a message (not a forum topic's own message, which points at the topic's root). */
export const isReply = (m: Message) => !!m.reply_to_id && m.reply_to_id !== m.topic_id;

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

/** The fixed first tab of Lắng nghe: release / go-live messages of every group (not a tab of people). */
export const RELEASE_TAB = "__release__";

export const releaseRows = (rows: WatchRow[]) => rows.filter((r) => r.release);

/** A message of a tab's people and the answers to it (anyone's, oldest first). `last`: ms of its newest message (the
 *  card moves up with a new answer); `seen`: every message of it is read. */
export type WatchCluster = { head: WatchRow; answers: WatchRow[]; last: number; seen: boolean };

/** One tab's cards: its people's messages, each with the answers in its thread (`answer_of`: the thread's question); an
 *  answer by someone of the same tab sits only under the question, one by someone of another tab is also a card of its
 *  own there. An answer whose question is not here (left to Q&A, another tab) shows nowhere in this tab. */
export function clustersOf(rows: WatchRow[], senders: ReadonlySet<string>): WatchCluster[] {
  const inTab = (r: WatchRow) => senders.has(r.message.sender_id ?? "");
  const all = new Map(rows.map((r) => [msgKey(r.message), r]));
  const parent = (r: WatchRow) => (r.answer_of ? all.get(msgKey({ chat_id: r.message.chat_id, message_id: r.answer_of })) : undefined);
  const root = (r: WatchRow) => { // the first question of the thread
    let top = r;
    for (let up = parent(r), hops = 0; up && hops < 20; up = parent(up), hops++) top = up;
    return top;
  };
  const out = new Map<string, WatchCluster>();
  for (const r of rows) {
    const top = root(r);
    if (inTab(r) && (top === r || !inTab(top))) out.set(msgKey(r.message), { head: r, answers: [], last: 0, seen: true });
  }
  for (const r of rows) {
    const top = root(r);
    const c = top !== r && inTab(top) ? out.get(msgKey(top.message)) : undefined;
    if (c) c.answers.push(r);
  }
  for (const c of out.values()) {
    c.answers.sort((a, b) => Date.parse(a.message.date) - Date.parse(b.message.date));
    const every = [c.head, ...c.answers];
    c.last = Math.max(...every.map((r) => Date.parse(r.message.date)));
    c.seen = every.every((r) => r.seen);
  }
  return [...out.values()];
}
