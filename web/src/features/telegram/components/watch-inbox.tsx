"use client";

import { ArrowLeft, AtSign, Check, CheckCheck, Eye, type LucideIcon, Megaphone, PenLine, Plus, RotateCcw, RotateCw, Search, Trash2 } from "lucide-react";
import { use, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { GROUP_NEST, GroupBar } from "@/shared/components/ai/day-groups";
import { AiFetching, AllDone, useAiWait, useReload } from "@/shared/components/ai/fetching";
import { MessageItem } from "@/features/telegram/components/message-item";
import { QuietDone } from "@/features/telegram/components/message/row-actions";
import { Button } from "@/shared/components/ui/button";
import { Dropdown } from "@/shared/components/ui/dropdown";
import { Empty } from "@/shared/components/ui/empty";
import { Hint } from "@/shared/components/ui/hint";
import { Kbd } from "@/shared/components/ui/kbd";
import { Segmented } from "@/shared/components/ui/segmented";
import { type Message } from "@/shared/lib/api";
import { msgKey, QaCodes, scanLines, useListShortcuts, useScan, useTasks } from "@/features/telegram/lib/inbox";
import { useSeen, useWatchRows, useWatchTabs, type WatchRow } from "@/features/telegram/lib/watch";
import { AddWatchTab, RemoveWatchTab } from "@/features/telegram/components/watch-tabs";
import { useLinger } from "@/shared/hooks/use-linger";
import { useNow } from "@/shared/hooks/use-now";
import { getPref, put } from "@/shared/lib/prefs";
import { cn, fold } from "@/shared/lib/utils";
import { type Key, useT } from "@/shared/lib/i18n";

type Tab = "unread" | "read";
const WATCH_TAB = "watchTab"; // the Lắng nghe tab last open
type Section = { id: string; title: Key; note?: Key; icon: LucideIcon; tone: string; rows: WatchRow[] };

/** Unread: their open tags of you first (left out of Việc cần xử lý, done here), then what they changed after you read
 *  it (edited / deleted), then new ones; oldest first (read in order). Read: newest first. */
function sectionsOf(rows: WatchRow[], tab: Tab): Section[] {
  if (tab === "read") return [{ id: "read", title: "Đã đọc", icon: CheckCheck, tone: "text-ok", rows }];
  const old = [...rows].reverse();
  const changed = (i: WatchRow) => !i.tag && (i.edited || !!i.message.deleted);
  return [
    { id: "tag", title: "Tag bạn", note: "xử lý ở đây, Xong là đã đọc", icon: AtSign, tone: "text-hl-2", rows: old.filter((i) => i.tag) },
    { id: "changed", title: "Đã sửa / xóa", note: "đọc lại phần thay đổi", icon: PenLine, tone: "text-signal-2", rows: old.filter(changed) },
    { id: "new", title: "Mới", note: "cũ nhất ở trên", icon: Megaphone, tone: "text-ink-2", rows: old.filter((i) => !i.tag && !changed(i)) },
  ];
}

/** [id, {title, n}] by `key`, most first. */
function tally(rows: WatchRow[], key: (i: WatchRow) => [string, string]) {
  const m = new Map<string, { title: string; n: number }>();
  for (const i of rows) {
    const [id, title] = key(i);
    m.set(id, { title, n: (m.get(id)?.n ?? 0) + 1 });
  }
  return [...m].sort((a, b) => b[1].n - a[1].n);
}

/** Tab Lắng nghe: everything the people of one of its tabs (PO/PM, Mobile…; + adds one, the bin removes it) wrote in
 *  the groups (tag or not), to read and follow up; the same look and keys as Việc cần xử lý. A row is a read-only copy (a click opens the reply), or one of your
 *  open tags with the tag's actions. What Q&A shows is left to Q&A. */
export function WatchInbox({ range, search, onClearSearch, replyTo, onReply, onBack, itemsRef, jump }: {
  range: string;
  search: string;
  onClearSearch: () => void;
  replyTo: string | null; // msgKey of the message being answered
  onReply: (m: Message) => void;
  onBack: () => void;
  itemsRef?: React.RefObject<Message[]>; // what is on screen, for "open the next tag"
  jump?: number; // bumps on every sidebar click, to scroll back to the top
}) {
  const t = useT();
  const { q, rows: every } = useWatchRows(range, use(QaCodes));
  const tasks = useTasks();
  const tabs = useWatchTabs(), tabList = tabs.data ?? [];
  const [pickedTab, pickTab] = useState(() => getPref(WATCH_TAB) ?? "");
  const setPickedTab = (name: string) => { pickTab(name); put(WATCH_TAB, name); }; // back on this tab next time
  const active = tabList.find((x) => x.name === pickedTab) ?? tabList[0]; // a removed tab falls back to the first
  const [adding, setAdding] = useState(false), [removing, setRemoving] = useState(false);
  const addShown = useLinger(adding), removeShown = useLinger(removing && active); // mounted until closed
  const rows = useMemo(() => (active ? every.filter((i) => active.senders.has(i.message.sender_id ?? "")) : []), [every, active]);
  const unreadOf = useMemo(() => { // per person, one pass: each tab's count sums its people
    const n = new Map<string, number>();
    for (const i of every) if (!i.seen) n.set(i.message.sender_id ?? "", (n.get(i.message.sender_id ?? "") ?? 0) + 1);
    return n;
  }, [every]);
  const unreadBy = (senders: ReadonlySet<string>) => [...senders].reduce((sum, id) => sum + (unreadOf.get(id) ?? 0), 0);
  const [reloading, reload] = useReload([["watch"]]);
  const wait = useAiWait(q.isPending || reloading);
  const now = useNow();
  const seen = useSeen();
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { box.current?.scrollTo({ top: 0 }); }, [jump]);
  const [tab, setTab] = useState<Tab>("unread");
  const needle = fold(useDeferredValue(search).trim());
  const found = useMemo(() => rows.filter((i) => !needle || fold(i.message.text).includes(needle)), [rows, needle]);
  // Person (only the tab's people) and group filters, most messages first; the counts are messages, not people. One that
  // empties out falls back to all.
  const people = useMemo(() => tally(found, (i) => [i.message.sender_id ?? "", i.message.sender_name ?? "?"]), [found]);
  const groups = useMemo(() => tally(found, (i) => [i.message.chat_id, i.chat_title]), [found]);
  const [pickedPerson, setPerson] = useState(""), [pickedGroup, setGroup] = useState("");
  const person = people.some(([id]) => id === pickedPerson) ? pickedPerson : "";
  const group = groups.some(([id]) => id === pickedGroup) ? pickedGroup : "";
  const shown = useMemo(() => found.filter((i) => (!person || i.message.sender_id === person) && (!group || i.message.chat_id === group)), [found, person, group]);
  const unread = rows.filter((i) => !i.seen).length; // the badge: no search / filter (this tab; the sidebar: every tab)
  const sections = useMemo(() => sectionsOf(shown.filter((i) => i.seen === (tab === "read")), tab), [shown, tab]);
  const items = useMemo(() => sections.flatMap((s) => s.rows.map((i) => i.message)), [sections]);
  // "Đọc hết": the copies only; an open tag stays until you handle it (Xong marks it read)
  const open = useMemo(() => (tab === "unread" ? sections.flatMap((s) => s.rows.filter((i) => !i.tag).map((i) => i.message)) : []), [sections, tab]);
  const scan = useScan(), scanning = !!scan && !!q.data && items.length === 0;
  const focused = useListShortcuts(items, onReply, false);
  useEffect(() => { if (itemsRef) itemsRef.current = items; }, [items, itemsRef]);

  return (
    <section aria-label={t("Lắng nghe")} className="relative flex min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3 md:px-5">
        <Button size="icon-sm" variant="ghost" className="md:hidden" onClick={onBack} aria-label={t("Quay lại")}><ArrowLeft /></Button>
        {tabList.length > 0 && (
          <div className="min-w-0 overflow-x-auto">
            <Segmented id="watch-group" label={t("Tab lắng nghe")} value={active?.name ?? null} onChange={setPickedTab}
              items={tabList.map((x) => {
                const n = unreadBy(x.senders);
                return { value: x.name, label: <>{x.name}{n > 0 && <span className="ml-1 font-mono tabular-nums">{n}</span>}</>, title: x.rules.map((r) => r.label || `#${r.value}`).join(", ") };
              })} />
          </div>
        )}
        <Hint side="bottom" text={t("Thêm tab: đặt tên và chọn người cần lắng nghe")}>
          <Button size="icon-xs" variant="ghost" className="shrink-0" aria-label={t("Thêm tab lắng nghe")} onClick={() => setAdding(true)}><Plus aria-hidden /></Button>
        </Hint>
        {active && (
          <Hint side="bottom" text={t("Xóa tab “{name}”", { name: active.name })}>
            <Button size="icon-xs" variant="ghost" className="ml-auto shrink-0 text-ink-3 hover:text-error" aria-label={t("Xóa tab “{name}”", { name: active.name })} onClick={() => setRemoving(true)}><Trash2 aria-hidden /></Button>
          </Hint>
        )}
      </div>
      {addShown && <AddWatchTab open={adding} tabs={tabList} onClose={() => setAdding(false)} onAdded={setPickedTab} />}
      {removeShown && <RemoveWatchTab open={removing} tab={removeShown} onClose={() => setRemoving(false)} />}
      <div className={cn("@container flex h-11 shrink-0 items-center gap-2 border-b px-3 md:px-5", tabs.isSuccess && !tabList.length && "hidden")}>
        <Segmented id="watch-tab" label={t("Chưa đọc hoặc đã đọc")} value={tab} onChange={setTab}
          items={[
            { value: "unread", label: <>{t("Chưa đọc")}{unread > 0 && <span className="ml-1 font-mono tabular-nums">{unread}</span>}</>, title: t("Tin mới và tin họ đã sửa / xóa sau khi bạn đọc") },
            { value: "read", label: t("Đã đọc"), title: t("Tin bạn đã đánh dấu đọc") },
          ]} />
        <p className="min-w-0 truncate text-sm text-ink-2" aria-live="polite">
          {q.isError && !q.data ? t("Không tải được danh sách.") : !q.data ? t("Đang tải…") : items.length === 0 ? (scanning ? t("Đang gom tin…") : tab === "read" ? t("Chưa đọc tin nào") : t("Đã đọc hết")) : (
            t.n(tab === "read" ? "{n} tin đã đọc" : "{n} tin chưa đọc", { n: <span className="font-mono text-base font-bold text-ink tabular-nums">{items.length}</span> })
          )}
        </p>
        {people.length > 1 && (
          <Dropdown label={t("Lọc theo người")} value={person} onChange={setPerson} className={cn("h-7 w-auto max-w-40", person && "border-hl text-hl-2")}
            options={[{ value: "", label: t("Cả tab ({n} tin)", { n: found.length }) }, ...people.map(([id, p]) => ({ value: id, label: t("{name} ({n} tin)", { name: p.title, n: p.n }) }))]} />
        )}
        {groups.length > 1 && (
          <Dropdown label={t("Lọc theo nhóm")} value={group} onChange={setGroup} className={cn("h-7 w-auto max-w-48", group && "border-hl text-hl-2")}
            options={[{ value: "", label: t("Mọi nhóm ({n} tin)", { n: found.length }) }, ...groups.map(([id, g]) => ({ value: id, label: t("{name} ({n} tin)", { name: g.title, n: g.n }) }))]} />
        )}
        <p className="ml-auto hidden shrink-0 items-center gap-3 text-xs text-ink-3 @5xl:flex">
          <span className="flex items-center gap-1"><Kbd>j</Kbd><Kbd>k</Kbd> {t("chọn tin")}</span>
          <span className="flex items-center gap-1"><Kbd>Enter</Kbd> {t("trả lời")}</span>
        </p>
        {open.length > 0 && (
          <Hint side="bottom" text={t("Đánh dấu đã đọc mọi tin đang hiện")}>
            <Button size="xs" variant="ghost" className="ml-auto shrink-0 text-ok hover:bg-ok-wash @5xl:ml-0" onClick={() => seen.mutate({ ms: open, seen: true })}>
              <CheckCheck /> {t("Đọc hết")}
            </Button>
          </Hint>
        )}
        <Hint side="bottom" text={t("Tải lại danh sách tin lắng nghe")}>
          <Button size="icon-xs" variant="ghost" className={cn("shrink-0", !open.length && "ml-auto @5xl:ml-0")} aria-label={t("Tải lại danh sách")} onClick={reload}><RotateCw aria-hidden /></Button>
        </Hint>
      </div>

      {/* the loading scene covers the visible box from outside the scroll, so it stays centred however far the list scrolled */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      {(wait || scanning) && <AiFetching kind="watch" cover lines={!wait && scan ? scanLines(scan) : undefined} />}
      <div ref={box} className="relative min-h-0 flex-1 overflow-y-auto bg-cotton">
        {q.isError && (
          <div role="alert" className="grid justify-items-start gap-2 px-5 py-6 text-sm">
            <p className="text-error">{t("Không tải được danh sách.")}</p>
            <Button size="sm" variant="outline" aria-busy={q.isFetching} disabled={q.isFetching} onClick={() => void q.refetch()}>
              <RotateCw /> {t("Thử lại")}
            </Button>
          </div>
        )}
        <div key={`${active?.name}:${tab}`} className="@container grid gap-1 pb-4 animate-in fade-in-0 slide-in-from-bottom-1 duration-(--dur-short)">
          {q.isSuccess && items.length === 0 && !scanning && (search.trim() ? (
            <Empty icon={<Search />} title={t("Không có tin nào khớp “{q}”.", { q: search.trim() })} className="py-20"
              action={<Button size="sm" variant="outline" onClick={onClearSearch}>{t("Xóa tìm kiếm")}</Button>} />
          ) : tabs.isSuccess && !tabList.length ? (
            <Empty icon={<Eye />} title={t("Chưa lắng nghe ai")} className="py-20"
              action={<Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus /> {t("Thêm tab lắng nghe")}</Button>}>
              {t("Tạo một tab (vd. PO/PM, Mobile) và chọn người: mọi tin họ gửi trong nhóm sẽ về đây, kể cả không tag bạn.")}
            </Empty>
          ) : tab === "read" ? (
            <Empty icon={<CheckCheck />} title={t("Chưa đọc tin nào")} className="py-20">{t("Tin bạn đánh dấu đã đọc nằm ở đây.")}</Empty>
          ) : (
            <Empty art={<AllDone className="mb-1" />} title={t("Đã đọc hết!")} className="py-20">
              {t("Tin mới của những người trong tab này, và tin họ sửa hay xóa sau khi bạn đọc, sẽ tự hiện ở đây.")}
            </Empty>
          ))}
          {sections.map((s) => s.rows.length > 0 && (
            <section key={s.id} aria-labelledby={`watch-${s.id}`}>
              <GroupBar id={`watch-${s.id}`} icon={<s.icon aria-hidden />} tone={s.tone} late={s.id === "changed"} label={t(s.title)} count={s.rows.length}
                note={s.note && t(s.note)} className="bg-cotton/85 px-4 @xl:px-5" />
              <ol className={cn("zebra grid divide-y divide-rule border-b border-rule", GROUP_NEST)}>
                {s.rows.map(({ chat_title, message: m, seen: read, tag }) => tag ? ( // your open tag: its own Done / Hoãn / AI
                  <QuietDone key={msgKey(m)} value>{/* Xong without a reaction here: these tags rarely need one */}
                    <MessageItem m={m} head now={now} groupTitle={chat_title} focused={focused === msgKey(m)}
                      isReplyTarget={replyTo === msgKey(m)} onReply={onReply} tasks={tasks.get(msgKey(m))} />
                  </QuietDone>
                ) : (
                  <MessageItem key={msgKey(m)} m={m} head now={now} groupTitle={chat_title} focused={focused === msgKey(m)}
                    isReplyTarget={replyTo === msgKey(m)} onReply={onReply} live liveReply
                    extra={(
                      <Hint side="bottom" text={read ? t("Chuyển lại sang Chưa đọc") : t("Đánh dấu đã đọc")}>
                        <Button size="icon-xs" variant="ghost" className={read ? undefined : "text-ok hover:bg-ok-wash"} aria-label={read ? t("Đánh dấu chưa đọc") : t("Đánh dấu đã đọc")}
                          onClick={(e) => { e.stopPropagation(); seen.mutate({ ms: [m], seen: !read }); }}>
                          {read ? <RotateCcw /> : <Check />}
                        </Button>
                      </Hint>
                    )} />
                ))}
              </ol>
            </section>
          ))}
        </div>
      </div>
      </div>
    </section>
  );
}
