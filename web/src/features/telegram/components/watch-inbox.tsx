"use client";

import { ArrowLeft, AtSign, CheckCheck, CornerDownRight, type LucideIcon, Megaphone, PenLine, Plus, RotateCw, Search, Trash2 } from "lucide-react";
import { use, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { GROUP_NEST, GroupBar } from "@/shared/components/ai/day-groups";
import { AiFetching, AllDone, useAiWait, useReload } from "@/shared/components/ai/fetching";
import { DeepBulkAction, openDeep } from "@/features/telegram/components/deep-think";
import { deepTarget, WatchCard } from "@/features/telegram/components/watch-pairs";
import { Button } from "@/shared/components/ui/button";
import { Dropdown } from "@/shared/components/ui/dropdown";
import { Empty } from "@/shared/components/ui/empty";
import { Hint } from "@/shared/components/ui/hint";
import { Kbd } from "@/shared/components/ui/kbd";
import { Segmented } from "@/shared/components/ui/segmented";
import { type Message } from "@/shared/lib/api";
import { msgKey, QaCodes, scanLines, useListShortcuts, useScan, useTasks } from "@/features/telegram/lib/inbox";
import { clustersOf, isReply, RELEASE_TAB, releaseRows, useSeen, useWatchRows, useWatchTabs, type WatchCluster, type WatchRow } from "@/features/telegram/lib/watch";
import { AddWatchTab, RemoveWatchTab } from "@/features/telegram/components/watch-tabs";
import { useLinger } from "@/shared/hooks/use-linger";
import { useNow } from "@/shared/hooks/use-now";
import { getPref, put, useRole, usesCode } from "@/shared/lib/prefs";
import { cn, fold } from "@/shared/lib/utils";
import { type Key, useT } from "@/shared/lib/i18n";

type Tab = "unread" | "read";
const WATCH_TAB = "watchTab"; // the Lắng nghe tab last open
type Section = { id: string; title: Key; note?: Key; icon: LucideIcon; tone: string; cards: WatchCluster[] };

const rowsOf = (c: WatchCluster) => [c.head, ...c.answers];
const unreadIn = (cs: WatchCluster[]) => cs.reduce((n, c) => n + rowsOf(c).filter((r) => !r.seen).length, 0);
/** A release message is a card of its own (no answers nested: it is not one of the tab's people). */
const single = (r: WatchRow): WatchCluster => ({ head: r, answers: [], last: Date.parse(r.message.date), seen: r.seen });
const isPair = (c: WatchCluster) => c.answers.length > 0 || isReply(c.head.message);

/** Unread: their open tags of you first (left out of Việc cần xử lý, done here), then pairs (an answer, or a reply with
 *  its tin gốc: Đối chiếu), then what they changed after you read it, then new ones; oldest first (read in order).
 *  Read, and tab Release: newest first. A card moves with its newest message. */
function sectionsOf(cards: WatchCluster[], tab: Tab, release: boolean): Section[] {
  const old = [...cards].sort((a, b) => a.last - b.last);
  if (release) return [{ id: "release", title: "Release / Go-live", icon: Megaphone, tone: "text-signal-2", cards: old.reverse() }];
  if (tab === "read") return [{ id: "read", title: "Đã đọc", icon: CheckCheck, tone: "text-ok", cards: old.reverse() }];
  const changed = (c: WatchCluster) => rowsOf(c).some((r) => !r.seen && (r.edited || !!r.message.deleted));
  const pair = (c: WatchCluster) => !c.head.tag && isPair(c);
  return [
    { id: "tag", title: "Tag bạn", note: "xử lý ở đây, Xong là đã đọc", icon: AtSign, tone: "text-hl-2", cards: old.filter((c) => c.head.tag) },
    { id: "pair", title: "Có trả lời", note: "tin gốc ↔ trả lời, Đối chiếu ngay", icon: CornerDownRight, tone: "text-info", cards: old.filter(pair) },
    { id: "changed", title: "Đã sửa / xóa", note: "đọc lại phần thay đổi", icon: PenLine, tone: "text-signal-2", cards: old.filter((c) => !c.head.tag && !pair(c) && changed(c)) },
    { id: "new", title: "Mới", note: "cũ nhất ở trên", icon: Megaphone, tone: "text-ink-2", cards: old.filter((c) => !c.head.tag && !pair(c) && !changed(c)) },
  ];
}

/** [id, {title, n}] by `key`, most first. */
function tally(cards: WatchCluster[], key: (i: WatchRow) => [string, string]) {
  const m = new Map<string, { title: string; n: number }>();
  for (const c of cards) {
    const [id, title] = key(c.head);
    m.set(id, { title, n: (m.get(id)?.n ?? 0) + 1 });
  }
  return [...m].sort((a, b) => b[1].n - a[1].n);
}

/** Tab Lắng nghe: tab Release (release / go-live messages of every group), then one tab per set of people (PO/PM,
 *  Mobile…; + adds one, the bin removes it): what they wrote in the groups (tag or not), each message with its tin gốc
 *  open and the answers to it nested, to read and check (Đối chiếu); the same look and keys as Việc cần xử lý. What Q&A
 *  shows is left to Q&A. */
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
  const tabs = useWatchTabs();
  const tabList = useMemo(() => tabs.data ?? [], [tabs.data]);
  const [pickedTab, pickTab] = useState(() => getPref(WATCH_TAB) ?? "");
  const setPickedTab = (name: string) => { pickTab(name); put(WATCH_TAB, name); }; // back on this tab next time
  // a removed tab falls back to the first tab of people, none: Release (not while the tabs load: no flash of Release)
  const active = pickedTab === RELEASE_TAB ? undefined : tabList.find((x) => x.name === pickedTab) ?? tabList[0];
  const release = pickedTab === RELEASE_TAB || (tabs.isSuccess && !active);
  const [adding, setAdding] = useState(false), [removing, setRemoving] = useState(false);
  const addShown = useLinger(adding), removeShown = useLinger(removing && active); // mounted until closed
  const released = useMemo(() => releaseRows(every).map(single), [every]);
  const cardsOf = useMemo(() => new Map(tabList.map((x) => [x.name, clustersOf(every, x.senders)])), [every, tabList]);
  const cards = useMemo(() => (release ? released : active ? cardsOf.get(active.name) ?? [] : []), [release, active, cardsOf, released]);
  const [reloading, reload] = useReload([["watch"]]);
  const wait = useAiWait(q.isPending || reloading);
  const now = useNow();
  const seen = useSeen();
  const code = usesCode(useRole()); // Đối chiếu needs a code folder (QA / PO have none)
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { box.current?.scrollTo({ top: 0 }); }, [jump]);
  const [tab, setTab] = useState<Tab>("unread");
  const needle = fold(useDeferredValue(search).trim());
  const found = useMemo(() => cards.filter((c) => !needle || rowsOf(c).some((r) => fold(r.message.text).includes(needle))), [cards, needle]);
  // Person (who wrote the card's message) and group filters, most cards first. One that empties out falls back to all.
  const people = useMemo(() => tally(found, (i) => [i.message.sender_id ?? "", i.message.sender_name ?? "?"]), [found]);
  const groups = useMemo(() => tally(found, (i) => [i.message.chat_id, i.chat_title]), [found]);
  const [pickedPerson, setPerson] = useState(""), [pickedGroup, setGroup] = useState("");
  const person = people.some(([id]) => id === pickedPerson) ? pickedPerson : "";
  const group = groups.some(([id]) => id === pickedGroup) ? pickedGroup : "";
  const shown = useMemo(() => found.filter((c) => (!person || c.head.message.sender_id === person) && (!group || c.head.message.chat_id === group)), [found, person, group]);
  const unread = unreadIn(cards); // the badge: no search / filter (this tab; the sidebar: every tab)
  const sections = useMemo(() => sectionsOf(shown.filter((c) => c.seen === (tab === "read")), tab, release), [shown, tab, release]);
  const heads = useMemo(() => sections.flatMap((s) => s.cards), [sections]);
  const items = useMemo(() => heads.map((c) => c.head.message), [heads]);
  // "Đọc hết": the copies only; an open tag stays until you handle it (Xong marks it read)
  const open = useMemo(() => (tab === "unread" ? heads.flatMap((c) => rowsOf(c).filter((r) => !r.tag && !r.seen).map((r) => r.message)) : []), [heads, tab]);
  // Đối chiếu hàng loạt: the pairs of the one group picked (a session checks one group)
  const pairs = useMemo(() => (group && !release ? shown.filter(isPair) : []), [shown, group, release]);
  const scan = useScan(), scanning = !!scan && !!q.data && items.length === 0;
  const onDeep = useCallback((m: Message) => {
    const c = heads.find((x) => msgKey(x.head.message) === msgKey(m));
    if (code && c && !release && isPair(c)) openDeep(deepTarget(c)); // as the button: pairs only
  }, [heads, code, release]);
  const focused = useListShortcuts(items, onReply, false, { onDeep });
  useEffect(() => { if (itemsRef) itemsRef.current = items; }, [items, itemsRef]);
  const tasksOf = useCallback((m: Message) => tasks.get(msgKey(m)), [tasks]);

  return (
    <section aria-label={t("Lắng nghe")} className="relative flex min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-3 md:px-5">
        <Button size="icon-sm" variant="ghost" className="md:hidden" onClick={onBack} aria-label={t("Quay lại")}><ArrowLeft /></Button>
        <div className="min-w-0 overflow-x-auto">
          <Segmented id="watch-group" label={t("Tab lắng nghe")} value={release ? RELEASE_TAB : active?.name ?? null} onChange={setPickedTab}
            items={[
              { value: RELEASE_TAB, label: <span className="inline-flex items-center gap-1"><Megaphone className="size-3.5" aria-hidden />{t("Release")}<Count n={unreadIn(released)} /></span>, title: t("Tin release / go-live ở mọi nhóm") },
              ...tabList.map((x) => ({ value: x.name, label: <>{x.name}<Count n={unreadIn(cardsOf.get(x.name) ?? [])} /></>, title: x.rules.map((r) => r.label || `#${r.value}`).join(", ") })),
            ]} />
        </div>
        <Hint side="bottom" text={t("Thêm tab: đặt tên và chọn người cần lắng nghe")}>
          <Button size="icon-xs" variant="ghost" className="shrink-0" aria-label={t("Thêm tab lắng nghe")} onClick={() => setAdding(true)}><Plus aria-hidden /></Button>
        </Hint>
        {active && !release && (
          <Hint side="bottom" text={t("Xóa tab “{name}”", { name: active.name })}>
            <Button size="icon-xs" variant="ghost" className="ml-auto shrink-0 text-ink-3 hover:text-error" aria-label={t("Xóa tab “{name}”", { name: active.name })} onClick={() => setRemoving(true)}><Trash2 aria-hidden /></Button>
          </Hint>
        )}
      </div>
      {addShown && <AddWatchTab open={adding} tabs={tabList} onClose={() => setAdding(false)} onAdded={setPickedTab} />}
      {removeShown && <RemoveWatchTab open={removing} tab={removeShown} onClose={() => setRemoving(false)} />}
      <div className="@container flex h-11 shrink-0 items-center gap-2 border-b px-3 md:px-5">
        <Segmented id="watch-tab" label={t("Chưa đọc hoặc đã đọc")} value={tab} onChange={setTab}
          items={[
            { value: "unread", label: <>{t("Chưa đọc")}<Count n={unread} /></>, title: t("Tin mới và tin họ đã sửa / xóa sau khi bạn đọc") },
            { value: "read", label: t("Đã đọc"), title: t("Tin bạn đã đánh dấu đọc") },
          ]} />
        <p className="min-w-0 truncate text-sm text-ink-2" aria-live="polite">
          {q.isError && !q.data ? t("Không tải được danh sách.") : !q.data ? t("Đang tải…") : items.length === 0 ? (scanning ? t("Đang gom tin…") : tab === "read" ? t("Chưa đọc tin nào") : t("Đã đọc hết")) : (
            t.n(tab === "read" ? "{n} tin đã đọc" : "{n} tin chưa đọc", { n: <span className="font-mono text-base font-bold text-ink tabular-nums">{tab === "read" ? items.length : unreadIn(heads)}</span> })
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
        {pairs.length > 0 && (
          <DeepBulkAction chatId={group} title={pairs[0].head.chat_title} label={t("Đối chiếu code {n} cặp", { n: pairs.length })}
            hint={t("AI soi code dự án với từng cặp tin gốc ↔ trả lời của nhóm này và trả về một bảng: đã làm đúng, lệch, chưa làm.")}
            items={pairs.map(({ head: { message: h }, answers }) => ({
              text: h.text.split("\n")[0],
              message_ids: answers.length ? [h.message_id, ...answers.slice(-9).map((a) => a.message.message_id)] : [h.reply_to_id!, h.message_id],
            }))} />
        )}
        <p className="ml-auto hidden shrink-0 items-center gap-3 text-xs text-ink-3 @5xl:flex">
          <span className="flex items-center gap-1"><Kbd>j</Kbd><Kbd>k</Kbd> {t("chọn tin")}</span>
          <span className="flex items-center gap-1"><Kbd>Enter</Kbd> {t("trả lời")}</span>
          {code && <span className="flex items-center gap-1"><Kbd>b</Kbd> {t("đối chiếu")}</span>}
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
        <div key={`${release ? RELEASE_TAB : active?.name}:${tab}`} className="@container grid gap-1 pb-4 animate-in fade-in-0 slide-in-from-bottom-1 duration-(--dur-short)">
          {q.isSuccess && items.length === 0 && !scanning && (search.trim() ? (
            <Empty icon={<Search />} title={t("Không có tin nào khớp “{q}”.", { q: search.trim() })} className="py-20"
              action={<Button size="sm" variant="outline" onClick={onClearSearch}>{t("Xóa tìm kiếm")}</Button>} />
          ) : release ? (
            <Empty icon={<Megaphone />} title={tab === "read" ? t("Chưa đọc tin nào") : t("Chưa có tin release mới")} className="py-20"
              action={tabs.isSuccess && !tabList.length ? <Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus /> {t("Thêm tab lắng nghe")}</Button> : undefined}>
              {t("Tin ở mọi nhóm có release, go-live, deploy, lên prod, production, hotfix, rollout hay số phiên bản (v2.3) tự về đây, kèm thông báo.")}
              {tabs.isSuccess && !tabList.length && <> {t("Muốn nghe mọi tin của PO / PM, Mobile…: tạo một tab và chọn người.")}</>}
            </Empty>
          ) : tab === "read" ? (
            <Empty icon={<CheckCheck />} title={t("Chưa đọc tin nào")} className="py-20">{t("Tin bạn đánh dấu đã đọc nằm ở đây.")}</Empty>
          ) : (
            <Empty art={<AllDone className="mb-1" />} title={t("Đã đọc hết!")} className="py-20">
              {t("Tin mới của những người trong tab này, câu trả lời cho tin của họ, và tin họ sửa hay xóa sau khi bạn đọc, sẽ tự hiện ở đây.")}
            </Empty>
          ))}
          {sections.map((s) => s.cards.length > 0 && (
            <section key={s.id} aria-labelledby={`watch-${s.id}`}>
              <GroupBar id={`watch-${s.id}`} icon={<s.icon aria-hidden />} tone={s.tone} late={s.id === "changed"} label={t(s.title)} count={s.cards.length}
                note={s.note && t(s.note)} className="bg-cotton/85 px-4 @xl:px-5" />
              <ol className={cn("zebra grid divide-y divide-rule border-b border-rule", GROUP_NEST)}>
                {s.cards.map((c) => (
                  <WatchCard key={msgKey(c.head.message)} c={c} now={now} focused={focused} replyTo={replyTo} onReply={onReply} tasks={tasksOf} />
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

const Count = ({ n }: { n: number }) => (n > 0 ? <span className="ml-1 font-mono tabular-nums">{n}</span> : null);
