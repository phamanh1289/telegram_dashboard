import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { api, errorText, type Message, type WatchItem } from "@/shared/lib/api";
import { getPref, isString, onPrefs, readList, setPref } from "@/shared/lib/prefs";
import { inQaPage, msgKey, pendingQuery, sentQuery, useWatchSenders } from "@/features/telegram/lib/inbox";
import { t } from "@/shared/lib/i18n";
import { toast } from "@/shared/lib/notifications";

/** Tab Lắng nghe: what the people listened to wrote in the day range, newest first (deleted ones and your tags marked
 *  done are left out by the server). One query feeds the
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

/** The Lắng nghe page's rows, newest first: their messages, an open tag of theirs as that tag (one the scan missed is
 *  added, or it would be on no page), without what the Q&A page shows (`codes`), what was deleted or what was sent to
 *  an AI session (handled there). Also the sidebar's unread count. */
export function useWatchRows(range: string, codes: ReadonlyMap<string, string>) {
  const q = useQuery(watchQuery(range));
  const pending = useQuery({ ...pendingQuery(range), refetchInterval: 60_000 }).data;
  const po = useWatchSenders();
  const sent = useQuery(sentQuery).data;
  const rows = useMemo(() => {
    const tags = new Map((pending ?? []).filter((p) => !p.message.outgoing && po.has(p.message.sender_id ?? "")).map((p) => [msgKey(p.message), p]));
    const out: WatchRow[] = (q.data ?? []).map((i) => {
      const p = tags.get(msgKey(i.message));
      tags.delete(msgKey(i.message));
      return p ? { ...i, message: p.message, seen: false, tag: true } : { ...i, tag: false };
    });
    for (const p of tags.values()) out.push({ chat_title: p.chat_title, message: p.message, seen: false, edited: false, answer_of: null, tag: true });
    // Sent to an AI session / Đối chiếu BE: its whole thread is handled there (Đối chiếu cites only the question and the
    // last answers), until someone writes in it after the newest such session started.
    const thread = (i: WatchRow) => `${i.message.chat_id}:${i.answer_of ?? i.message.message_id}`;
    const stamp = (d: string) => new Date(d).toISOString().replace(/\D/g, "").slice(0, 14); // as a task id's yyyymmddHHMMSS
    const handled = new Map<string, string>(); // thread → when its newest session started
    for (const i of out) {
      const at = sent?.[msgKey(i.message)]?.[0]?.replace(/\D/g, "").slice(0, 14); // newest first
      if (at && at > (handled.get(thread(i)) ?? "")) handled.set(thread(i), at);
    }
    for (const i of out) if (handled.has(thread(i)) && stamp(i.message.date) > handled.get(thread(i))!) handled.delete(thread(i));
    return out.filter((i) => !i.message.deleted && !handled.has(thread(i)) && !inQaPage(codes, i.message))
      .sort((a, b) => Date.parse(b.message.date) - Date.parse(a.message.date));
  }, [q.data, pending, po, codes, sent]);
  return { q, rows };
}

/** Unread messages in the day range (the sidebar badge): what the page's cards show under its person / group filters,
 *  each message once, so Đọc hết empties it too. */
export function useWatchUnread(range: string, codes: ReadonlyMap<string, string>) {
  const { rows } = useWatchRows(range, codes);
  const po = useWatchSenders();
  const f = useWatchFilter();
  return useMemo(() => pickCards(clustersOf(rows, po), f.person, f.groups).cards
    .reduce((n, c) => n + [c.head, ...c.answers].filter((r) => !r.seen).length, 0), [rows, po, f.person, f.groups]);
}

const GROUPS = "watchGroups", PERSON = "watchPerson"; // kept across reloads

/** The page's person and group filters; the sidebar count reads the same ones. */
export function useWatchFilter() {
  const person = useSyncExternalStore(onPrefs, () => getPref(PERSON) ?? "", () => "");
  const raw = useSyncExternalStore(onPrefs, () => getPref(GROUPS), () => null);
  const groups = useMemo(() => (raw ? readList(GROUPS, [], isString) : []), [raw]);
  const setPerson = useCallback((id: string) => { setPref(PERSON, id || null); }, []);
  const setGroups = useCallback((ids: string[]) => { setPref(GROUPS, ids.length ? JSON.stringify(ids) : null); }, []);
  return { person, groups, setPerson, setGroups };
}

/** The cards of the person (who wrote the card's message) and groups picked; a pick no card has falls back to all. */
export function pickCards(cards: WatchCluster[], person: string, groups: string[]) {
  const p = cards.some((c) => (c.head.message.sender_id ?? "") === person) ? person : "";
  const g = groups.filter((id) => cards.some((c) => c.head.message.chat_id === id));
  const shown = cards.filter((c) => (!p || c.head.message.sender_id === p) && (!g.length || g.includes(c.head.message.chat_id)));
  return { person: p, groups: g, cards: shown };
}

/** A reply to a message (not a forum topic's own message, which points at the topic's root). */
export const isReply = (m: Message) => !!m.reply_to_id && m.reply_to_id !== m.topic_id;

/** Đọc hết's reach: the day range (the page's query string) under its person / group filters. */
export type SeenAll = { range: string; person: string; groups: string[] };

/** Mark read / unread; the rows move at once and come back on a failure (the toast says why). With `all`, the server marks
 *  every unread one in that reach, also those the page does not list (past its per-person cap), or they come back later. */
export function useSeen() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ ms, seen, all }: { ms: Message[]; seen: boolean; all?: SeenAll }) => {
      if (all) {
        const p = new URLSearchParams(all.range);
        const json = { since: p.get("since"), until: p.get("until"), sender_id: all.person || null, chat_ids: all.groups };
        return api<void>("/watch/seen-all", { method: "PUT", json });
      }
      for (let i = 0; i < ms.length; i += 500) { // the server takes 500 a request
        const items = ms.slice(i, i + 500).map((m) => ({ chat_id: m.chat_id, message_id: m.message_id }));
        await api<void>("/watch/seen", { method: "PUT", json: { items, seen } });
      }
    },
    onMutate: async ({ ms, seen }) => {
      await qc.cancelQueries({ queryKey: ["watch"] });
      const keys = new Set(ms.map(msgKey));
      qc.setQueriesData<WatchItem[]>({ queryKey: ["watch"] }, (d) => d?.map((i) => (keys.has(msgKey(i.message)) ? { ...i, seen } : i)));
    },
    onError: (e) => toast({ text: errorText(e, {}, t("Không lưu được trạng thái đọc, thử lại")) }),
    onSettled: () => qc.invalidateQueries({ queryKey: ["watch"] }),
  });
}

/** A message of someone listened to and the answers to it (anyone's, oldest first). `last`: ms of its newest message (the
 *  card moves up with a new answer); `seen`: every message of it is read. */
export type WatchCluster = { head: WatchRow; answers: WatchRow[]; last: number; seen: boolean };

/** The page's cards: the messages of the people listened to (`senders`), each with the answers in its thread
 *  (`answer_of`: the thread's question); an answer sits only under its question. An answer by someone not listened to
 *  whose question is not here (left to Q&A, deleted, done) shows nowhere. */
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
