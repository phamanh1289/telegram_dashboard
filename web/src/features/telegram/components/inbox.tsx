"use client";

import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Ear, History, House as Home, Inbox as InboxIcon, LayoutDashboard, ListChecks, type LucideIcon, Menu, MessageCircleQuestion, MessageSquare, Pin, Rocket, RotateCw, Search, Send, Sparkles, Sun, UserSearch, X } from "lucide-react";
import { AiBotIcon } from "@/shared/components/ai/chat";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { ChatList, useChats } from "@/features/telegram/components/chat-list";
import { Composer, type DraftInjection } from "@/features/telegram/components/composer";
import { closeBulk, DeepBulkPage, DeepThinking, useBulk } from "@/features/telegram/components/deep-think";
import { BriefingPage, useAutoBrief } from "@/features/telegram/components/briefing-page";
import { AiDock } from "@/features/telegram/components/briefing/assistant";
import { BriefingGroups } from "@/features/telegram/components/briefing/groups";
import { briefingQuery, hasNews } from "@/features/telegram/components/briefing/run";
import { TodayPage } from "@/features/telegram/components/today-page";
import { DigestPage } from "@/features/telegram/components/digest-page";
import { QaPage } from "@/features/telegram/components/qa-page";
import { QaGroups } from "@/features/telegram/components/qa/groups";
import { QA_MINE, type QaDays, useQaNews, useQaRecent } from "@/features/telegram/lib/qa";
import { InboxPalette } from "@/features/telegram/components/inbox-palette";
import { MessageList } from "@/features/telegram/components/message-list";
import { TasksPage } from "@/features/telegram/components/tasks-page";
import { PendingInbox, type PendingTab } from "@/features/telegram/components/pending-inbox";
import { WatchInbox } from "@/features/telegram/components/watch-inbox";
import { useWatchUnread } from "@/features/telegram/lib/watch";
import { Kbd } from "@/shared/components/ui/kbd";
import { ShortcutsDialog } from "@/shared/components/shortcuts";
import { Toaster, TopBar, useDashboardDown } from "@/app/_components/shell";
import { HAPPY_MS, TelegramLoginPage } from "@/features/telegram/components/login";
import { RolePicker } from "@/shared/components/role-picker";
import { ScanPicker } from "@/features/telegram/components/scan-picker";
import { DateRangePicker, type DayRange, rangeLabel, rangeQuery, readTagRange, saveTagRange } from "@/shared/components/date-range";
import { Button } from "@/shared/components/ui/button";
import { Skeleton } from "@/shared/components/ui/skeleton";
import { type StreamState, useSync } from "@/features/telegram/hooks/use-events";
import { api, errorText, isOffline, type Message, type Status, statusQuery } from "@/shared/lib/api";
import { WarnBar } from "@/shared/components/ui/warn-bar";
import type { View } from "@/features/telegram/hooks/use-chat-messages";
import { ALL, askInQa, BRIEFING, groupsQuery, TODAY, goKey, msgKey, openQa, openReplyById, openTask, PINNED, QA, QaCodes, scrollToRow, TASKS, taskToast, typing, useLineNotice, useTaskList, WATCH } from "@/features/telegram/lib/inbox";
import { toast } from "@/shared/lib/notifications";
import { TicketSheetHost } from "@/features/telegram/components/message/rich-text";
import { QuietDone } from "@/features/telegram/components/message/row-actions";
import { useBriefs } from "@/features/telegram/lib/briefs";
import { getPref, setPref, useRole, usesCode } from "@/shared/lib/prefs";
import { cn } from "@/shared/lib/utils";
import { Hint } from "@/shared/components/ui/hint";
import { Pill } from "@/shared/components/ui/segmented";
import { AiPlug } from "@/shared/components/ai-plug";
import { type Key, useT } from "@/shared/lib/i18n";

const STATE_LABEL: Record<Status["state"], Key> = {
  setup_required: "Chưa cấu hình Telegram: mở Cài đặt Telegram",
  login_required: "Cần đăng nhập: mở Cài đặt Telegram",
  connecting: "Đang kết nối Telegram…",
  connected: "Đã kết nối Telegram",
  degraded: "Không kết nối được Telegram (mạng chặn? bật VPN), đang thử lại",
  stopped: "Đã dừng",
};

/** Sidebar AI plug card: title per state, and the line under it when not connected (connected shows the stream state). */
const PLUG_LINE: Record<Status["state"], [Key, Key]> = {
  connected: ["Đã kết nối Telegram", "Cập nhật trực tiếp"], // sub unused: connected shows STREAM_LABEL
  connecting: ["Đang kết nối Telegram…", "Chờ chút nhé"],
  degraded: ["Mất kết nối Telegram", "Mạng chặn? Bật VPN, đang thử lại"],
  setup_required: ["Chưa kết nối Telegram", "Bấm để cấu hình"],
  login_required: ["Chờ bạn đăng nhập", "Bấm để đăng nhập Telegram"],
  stopped: ["Đã ngắt kết nối Telegram", "Kết nối Telegram đã dừng"],
};

const STREAM_LABEL: Record<StreamState, Key> = {
  open: "Cập nhật trực tiếp",
  connecting: "Đang nối lại luồng cập nhật…",
  closed: "Luồng cập nhật tạm dừng",
};

type NavItem = readonly [id: string, label: string, count: number, icon: LucideIcon]; // an id starting with "/" is a link to the YouTrack module

/** Sidebar section title; on the closed rail it gives way to a short rule so the sections still read apart. */
function SideHeading({ label, extra, fade, rail }: { label: string; extra?: ReactNode; fade: string; rail: boolean }) {
  return (
    <h2 className="relative mt-2 flex h-7 items-center gap-2 whitespace-nowrap px-2.5 text-xs font-medium text-ink-3">
      {rail && <span aria-hidden className="absolute inset-x-3 top-1/2 hidden h-px bg-rule-2 md:block md:group-hover/side:hidden md:group-focus-within/side:hidden" />}
      <span className={fade}>{label}</span>
      {extra && <span className={cn("ml-auto font-normal", fade)}>{extra}</span>}
    </h2>
  );
}

export function App() {
  const t = useT();
  const status = useQuery({ ...statusQuery, retry: 1 });
  const role = useRole();
  // just signed in from the tab: the card stays while its mascot waves, even if a status read already says connected
  const [welcome, setWelcome] = useState(false);
  useEffect(() => {
    if (!welcome) return;
    const id = setTimeout(() => setWelcome(false), HAPPY_MS);
    return () => clearTimeout(id);
  }, [welcome]);

  if (status.isPending) {
    return (
      <main aria-busy className="grid h-dvh grid-rows-[3.5rem_1fr]">
        <span className="sr-only">{t("Đang tải…")}</span>
        <div className="flex items-center gap-4 border-b px-4">
          <Skeleton className="h-8 w-44 rounded-md" />
          <Skeleton className="ml-auto h-9 w-full max-w-sm rounded-md" />
        </div>
        <div className="grid min-h-0 md:grid-cols-[18rem_minmax(0,1fr)]">
          <div className="hidden gap-3 border-r bg-paper-2 p-5 md:grid md:content-start">
            {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-4" style={{ width: `${80 - i * 12}%` }} />)}
          </div>
          <div className="grid content-start gap-5 p-6">
            {[0, 1, 2].map((i) => (
              <div key={i} className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-4">
                <Skeleton className="h-4 w-16" />
                <div className="grid gap-2"><Skeleton className="h-3.5 w-40" /><Skeleton className="h-3.5 w-full max-w-xl" /></div>
              </div>
            ))}
          </div>
        </div>
      </main>
    );
  }
  if (!status.data) {
    const down = isOffline(status.error); // else the server answered with an error: say which
    return (
      <main className="grid min-h-dvh place-items-center p-4">
        <div role="alert" className="grid max-w-sm justify-items-start gap-3">
          <h1 className="text-base">{down ? t("Không liên lạc được backend") : t("Không đọc được trạng thái dashboard")}</h1>
          <p className="text-sm leading-relaxed text-ink-2">{down ? t("Server dashboard trên máy này chưa chạy hoặc vừa dừng. Mở lại app (hoặc chạy lại Start Dashboard Telegram), rồi bấm Thử lại.") : errorText(status.error, {})}</p>
          <Button size="sm" variant="outline" aria-busy={status.isFetching} disabled={status.isFetching} onClick={() => void status.refetch()}>
            <RotateCw /> {t("Thử lại")}
          </Button>
        </div>
      </main>
    );
  }
  // not signed in: the sign-in card, alone in the tab (Cài đặt keeps the same form to switch accounts)
  if (welcome || status.data.state === "setup_required" || status.data.state === "login_required") return <TelegramLoginPage onDone={() => setWelcome(true)} />;
  // signed in, no role yet: ask first, like YouTrack
  if (!role) return (
    <div className="grid min-h-dvh grid-rows-[auto_minmax(0,1fr)]">
      <div className="sticky top-0 z-30"><TopBar module="telegram" /></div>
      <RolePicker />
    </div>
  );
  return <Inbox status={status.data} />;
}

const NO_CODES: ReadonlyMap<string, string> = new Map(); // Q&A page: its cards already say the code

function Inbox({ status }: { status: Status }) {
  const t = useT();
  const [stream, retryStream] = useSync(status.cursor);
  const tasksData = useTaskList().data;
  const taskList = tasksData ?? [];
  useLineNotice(tasksData); // a session that waited in line gets its turn: say so
  const bulk = useBulk(); // "Đối chiếu code N chủ đề": a detail page over the list, like a reply
  const runningTasks = taskList.filter((t) => t.running).length;
  const codeRole = usesCode(useRole()); // QA / PO: no AI Agent unless they already have sessions (Briefing ones too)
  const briefs = useBriefs().length;
  // Selected chat lives in the query string (static export: no dynamic routes). The inbox only mounts in the browser
  // (after /status), so state starts from the URL and prefs directly, with no first paint on defaults.
  const [chatId, setChatId] = useState<string | null>(() => new URLSearchParams(location.search).get("chat") ?? TODAY); // default: Hôm nay, every source of work
  // The tag being answered; `external`: opened from elsewhere (Digest, Báo lại, ⌘K), so a send just closes it.
  // `at`: its place among the list's open tags ([n, of]), read when it opens (the reply header's "3/17").
  const [reply, setReply] = useState<{ m: Message; external: boolean; at?: [number, number] } | null>(null);
  const replyTo = reply?.m ?? null;
  // After a tag is answered or marked done, open the next open one below it (or above, at the end of the list).
  const listItems = useRef<Message[]>([]);
  // `skip`: the tag just answered / done, about to leave the list (not counted).
  const place = useCallback((m: Message, skip?: Message | null): [number, number] | undefined => {
    const open = listItems.current.filter((x) => !x.outgoing && !x.deleted && !x.handled && !(skip && msgKey(x) === msgKey(skip)));
    const i = open.findIndex((x) => msgKey(x) === msgKey(m));
    return i < 0 ? undefined : [i + 1, open.length];
  }, []);
  // `live`: a Cả nhóm message, not a tag: no "3/17", a send just closes it.
  const pickReply = useCallback((m: Message, live = false) => {
    setReply({ m, external: live, at: live ? undefined : place(m) });
    setDraft(null); // an injected line belongs to the tag it was made for
  }, [place]);
  const [palette, setPalette] = useState(false);
  const [dock, setDock] = useState(false); // ⌘J: the AI assistant drawer
  const [focus, setFocus] = useState<string | null>(null); // item to show in the opened view: a message, or a task on AI Agent
  const [digest, setDigest] = useState(false); // the Digest view replaces the group's tag list
  const [named, setNamed] = useState(""); // title of a group opened from Briefing: untagged ones are not in the chat list
  const [draft, setDraft] = useState<DraftInjection | null>(null);
  /** Leave the reply: a line injected for that tag (Báo lại, Digest) goes with it, never into the next one opened. */
  const closeReply = () => { setReply(null); setDraft(null); };
  // "Từ lúc" filter: datetime-local text (local time) -> ISO instant for the API.
  const [days, setDaysState] = useState<DayRange>(readTagRange); // survives a reload
  const setDays = useCallback((r: DayRange) => { setDaysState(r); saveTagRange(r); }, []);
  const range = rangeQuery(days);
  const [qaDays, setQaDays] = useState<QaDays>(7);
  // The groups you asked lately: their new replies (nav count) and which tags sit in a Q&A thread (row badges; tag
  // lists and counts leave those to Q&A).
  const qa = useQaNews(qaDays, chatId === QA);
  const chatsData = useChats(range, qa.codes).data?.items ?? [];
  const pendingTotal = chatsData.reduce((n, c) => n + c.pending_count, 0);
  // One search box: across groups on Việc cần xử lý / Ghim, within the group when one is open.
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false); // phones: the box opens from an icon
  // Sidebar: pinned open or a hover-to-open rail (remembered per browser).
  const [collapsed, setCollapsed] = useState(() => getPref("sidebarCollapsed") === "1");
  function toggleCollapsed() {
    setPref("sidebarCollapsed", collapsed ? "0" : "1");
    setCollapsed(!collapsed);
  }
  const qc = useQueryClient();
  // The sidebar card and the banner's Thử lại: one retry. Telegram down: the bridge tries now, not after its wait.
  const tgDown = status.state === "degraded" || status.state === "stopped";
  const canRetry = tgDown || stream !== "open";
  const reconnect = useMutation({
    mutationFn: async () => {
      retryStream();
      if (tgDown) await api("/telegram/reconnect", { method: "POST" });
      await qc.invalidateQueries();
    },
    onError: (e) => toast({ text: errorText(e, {}, t("Không kết nối lại được, thử lại")) }),
  });
  const flashMessage = (text: string) => toast({ text });
  const [shortcuts, setShortcuts] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [headSlot, setHeadSlot] = useState<HTMLDivElement | null>(null);
  // Global keys outside text fields: ? shortcuts, / search, g then i / p / a / b a page (z undo lives in the Toaster);
  // ⌘K / Ctrl+K the command palette, from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((o) => !o);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "j" && status.ai_configured) {
        e.preventDefault();
        setDock((o) => !o); // the AI assistant over every group, from any page
        return;
      }
      if (typing(e)) return;
      if (goKey.take()) {
        const to = { h: TODAY, i: ALL, q: QA, p: PINNED, a: TASKS, b: BRIEFING }[e.key.toLowerCase()];
        if (to && views.some(([id]) => id === to)) go(to);
        else return;
      } else if (replyTo && !reply?.external && "jk".includes(e.key.toLowerCase())) {
        advance(e.key.toLowerCase() === "j" ? 1 : -1); // the list's own j/k stand down while a reply is open
      } else if (e.key === "g") goKey.arm();
      else if (e.key === "?") setShortcuts(true);
      else if (e.key === "/") {
        setSearchOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
      } else return;
      e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // `dir` 0: after a send / done (the next one, else the last before it); 1 / -1: Alt+↓ / Alt+↑ in the reply panel.
  function advance(dir: 0 | 1 | -1 = 0) {
    if (reply?.external && !dir) {
      closeReply();
      return;
    }
    const all = listItems.current;
    const i = all.findIndex((m) => m.chat_id === replyTo?.chat_id && m.message_id === replyTo?.message_id);
    const open = (m: Message, j: number) => j !== i && !m.outgoing && !m.deleted && !m.handled;
    const next = dir < 0 ? all.findLast((m, j) => j < i && open(m, j))
      : all.find((m, j) => j > i && open(m, j)) ?? (dir ? undefined : all.findLast((m, j) => open(m, j)));
    if (dir && !next) return toast({ text: dir > 0 ? t("Không còn tag nào phía dưới") : t("Không còn tag nào phía trên") });
    setReply(next ? { m: next, external: !!reply?.external, at: place(next, dir ? null : replyTo) } : null); // j/k from Cả nhóm stays live
    setDraft(null);
    if (next) requestAnimationFrame(() => {
      scrollToRow(msgKey(next));
      // Focus on a list row (split view): it follows, so one row is marked, not the old one's ring and the new one's wash.
      if (document.activeElement?.matches("[data-testid=message]")) document.querySelector<HTMLElement>(`[data-key="${CSS.escape(msgKey(next))}"]`)?.focus({ preventScroll: true });
    });
  }

  // Esc: leave reply mode and clear every selection (dialogs close themselves first).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("[role=dialog]")) return;
      setReply(null);
      setDraft(null);
      setSearch("");
      setSearchOpen(false);
      (document.activeElement as HTMLElement | null)?.blur();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  function selectChat(id: string | null) {
    setChatId(id);
    setFocus(null); // one-shot: only `go` with a focus id sets it again
    setDigest(false);
    setReply(null);
    setDraft(null);
    setSearch(""); // a search belongs to the page it was typed on
    const url = new URL(location.href);
    if (id) url.searchParams.set("chat", id);
    else url.searchParams.delete("chat");
    history.replaceState(null, "", url);
  }

  // Phones: the sidebar is an off-canvas sheet; desktop: pinned open or a 64px rail that opens on hover/focus.
  const [menuOpen, setMenuOpen] = useState(false);
  function toggleMenu() {
    if (matchMedia("(min-width: 48rem)").matches) toggleCollapsed();
    else setMenuOpen((v) => !v);
  }
  const [jump, setJump] = useState(0);
  const [pendingTab, setPendingTab] = useState<Exclude<PendingTab, "pinned">>("todo"); // Việc cần xử lý: Đang chờ / Đang xử lý, kept across Đã ghim
  const [focusView, setFocusView] = useState<View>();
  function go(id: string | null, focusId?: string, view?: View) {
    closeBulk();
    selectChat(id);
    setFocus(focusId ?? null);
    setFocusView(view);
    setJump((n) => n + 1);
    setMenuOpen(false);
  }
  // "Mở phiên" on a tagged message (lib/inbox `openTask`)
  const onOpenTask = useEffectEvent((e: Event) => go(TASKS, (e as CustomEvent<string>).detail));
  // A reply opened from Digest / Briefing / Báo lại (lib/inbox `openReply`), optionally with a first line.
  const onOpenReply = useEffectEvent((e: Event) => {
    const { m, text } = (e as CustomEvent<{ m: Message; text?: string }>).detail;
    setReply((r) => (r && msgKey(r.m) === msgKey(m) ? r : { m, external: true })); // already answering it (Luồng việc): keep its place
    setDraft(text ? { result: { text, options: [], analysis: "", source_message_ids: [], context_revision: "" }, chatId: m.chat_id, nonce: Date.now() } : null);
  });
  // A "#QA…" badge on a message (lib/inbox `openQa`): that thread in its group's Q&A.
  const onOpenQa = useEffectEvent((e: Event) => {
    const { chatId: id, code } = (e as CustomEvent<{ chatId: string; code: string }>).detail;
    setQaGroup(id);
    go(QA, code || undefined); // no code (askInQa): the group's new question
  });
  // "Trả lời bằng Q&A" on a message (lib/inbox `answerQa`): its group's Q&A, replying to it.
  const onQaAnswer = useEffectEvent((e: Event) => {
    closeReply();
    setQaGroup((e as CustomEvent<Message>).detail.chat_id);
    go(QA);
  });
  /** A deep link to one piece of work (the page's URL, once; "Mở …" in the bot's answer; Hôm nay rows' `to`):
   *  ?chat=&msg= that message's reply (YouTrack sheet "Nhắc trên Telegram"), ?qa=<group>&code= that Q&A thread,
   *  ?qa=<group>&ask= its box pre-filled ("Hỏi lại trong nhóm"), ?task= an AI Agent session, ?brief=<group> its
   *  Briefing. False: the URL names none of them. */
  const openLink = useEffectEvent((q: URLSearchParams) => {
    const chat = q.get("chat"), msg = q.get("msg"), qa = q.get("qa"), code = q.get("code"), task = q.get("task"), brief = q.get("brief");
    if (chat && msg) void openReplyById(chat, msg, q.get("text") ?? undefined); // `text`: a line for the reply box (Cập nhật story › Báo nhóm)
    else if (qa && code) openQa(qa, code);
    else if (qa) askInQa(qa, q.get("ask") ?? "");
    else if (task) openTask(task);
    else if (brief) { setBriefGroup(brief); go(BRIEFING); }
    else return false;
    return true;
  });
  // "Mở <trang>" in the know-it-all bot's answer (guide.tsx), already on Telegram: that work or page, no reload.
  const onGuideGo = useEffectEvent((e: Event) => {
    const q = (e as CustomEvent<URLSearchParams>).detail;
    if (!openLink(q)) go(q.get("chat") ?? TODAY);
  });
  useEffect(() => {
    addEventListener("qa-answer", onQaAnswer);
    addEventListener("guide-go", onGuideGo);
    return () => { removeEventListener("qa-answer", onQaAnswer); removeEventListener("guide-go", onGuideGo); };
  }, []);
  useEffect(() => {
    addEventListener("open-task", onOpenTask);
    addEventListener("open-reply", onOpenReply);
    addEventListener("open-qa", onOpenQa);
    return () => {
      removeEventListener("open-task", onOpenTask);
      removeEventListener("open-reply", onOpenReply);
      removeEventListener("open-qa", onOpenQa);
    };
  }, []);
  useEffect(() => { // the deep link the page was opened with, once (after the open-* listeners above); ?chat= stays
    const q = new URLSearchParams(location.search);
    if (!openLink(q)) return;
    for (const k of ["msg", "qa", "code", "ask", "task", "brief"]) q.delete(k);
    history.replaceState(history.state, "", `${location.pathname}${q.size ? `?${q}` : ""}`);
  }, []);

  const hints: Record<string, string> = {
    [TODAY]: t("Mọi thứ đang chờ bạn ở cả Telegram và YouTrack, gấp nhất lên trước; và những gì bạn đang chờ người khác. (g h)"),
    [ALL]: t("Mọi tin tag bạn chưa xử lý, gom từ các nhóm, cũ nhất lên trước."),
    [QA]: t("Đăng câu hỏi vào nhóm bất kỳ (kèm mã #QA…) và xem lại từng câu với cả chuỗi trả lời. Số: trả lời mới cộng câu của bạn chưa ai trả lời quá ngưỡng nhắc."),
    [PINNED]: t("Tin bạn ghim để giữ lại, kể cả khi đã xử lý."),
    [WATCH]: t("Mọi tin những người bạn lắng nghe gửi trong nhóm, kể cả không tag bạn, chia theo tab (PO/PM, Mobile…), để đọc lại và theo dõi tin họ sửa."),
    [BRIEFING]: t("AI tóm tắt nhanh các nhóm: có gì mới, việc gì cần bạn."),
    [TASKS]: t("Phiên AI: Giao AI Agent từ tin tag, Đối chiếu BE và các hội thoại Trợ lý Briefing."),
  };
  const countSr: Record<string, string> = { [TASKS]: t("đang chạy"), [BRIEFING]: t("nhóm có tin mới"), [QA]: t("trả lời mới hoặc câu cần nhắc"), [WATCH]: t("tin chưa đọc") };
  const watchUnread = useWatchUnread(range, qa.codes);
  const aiOn = status.ai_configured;
  const [qaGroup, setQaGroup] = useState<string | null>(null); // Q&A: the group picked (null: none yet)
  const qaLast = useQaRecent()[0];
  const qaShown = qaGroup ?? qaLast ?? null; // none picked: the one you asked last
  const [briefGroup, setBriefGroup] = useState<string | null | undefined>(undefined); // Briefing: one group's items (null: all; undefined: the first)
  const briefList = useQuery({ ...briefingQuery, enabled: aiOn }).data ?? [];
  const briefNews = briefList.filter((i) => i.consent && hasNews(i)).length;
  useAutoBrief(aiOn);
  // Sidebar sections; `views` (all pages, flat) also feeds the header title, g-keys and ⌘K.
  const sections: { label: string; items: NavItem[] }[] = [
    { label: t("Việc"), items: [
      [TODAY, t("Hôm nay"), 0, Sun],
      [ALL, t("Việc cần xử lý"), pendingTotal, InboxIcon],
      [WATCH, t("Lắng nghe"), watchUnread, Ear],
      [QA, "Q&A", qa.total + qa.lateTotal, MessageCircleQuestion],
      [PINNED, t("Tag đã ghim"), 0, Pin],
    ] },
    { label: t("Trợ lý AI"), items: [
      ...(aiOn ? [[BRIEFING, "Briefing", briefNews, Sparkles] as NavItem] : []),
      ...(codeRole || taskList.length || (aiOn && briefs) ? [[TASKS, "AI Agent", runningTasks, AiBotIcon] as NavItem] : []),
    ] },
    { label: "YouTrack", items: [
      ["/youtrack/", t("Trang chủ YouTrack"), 0, Home],
      ["/youtrack/?view=tickets", "Ticket", 0, ListChecks],
      ["/youtrack/?view=dash", "Dashboard", 0, LayoutDashboard],
      ["/youtrack/?view=release", "Release", 0, Rocket],
      ["/youtrack/?view=people", t("Thành viên"), 0, UserSearch],
      ...(aiOn ? [["/youtrack/?view=ai", t("Lịch sử AI"), 0, History] as NavItem] : []),
    ] },
  ];
  const views = sections.flatMap((s) => s.items);
  // Groups section follows the open page: Briefing's followed groups, Q&A's groups, else the tagged groups.
  const showBrief = aiOn && chatId === BRIEFING;
  const showQa = chatId === QA;
  const qaGroupTitle = useQuery({ ...groupsQuery, enabled: showQa }).data?.find((g) => showQa && g.chat_id === qaShown)?.title;
  const qaTitle = showQa && qaShown === QA_MINE ? t("Câu hỏi của tôi") : qaGroupTitle;
  // The dashboard itself down: the shell's banner says so on every page, this one only speaks of Telegram / the stream.
  const serverDown = useDashboardDown();
  const offline = (status.state !== "connected" || stream !== "open") && !serverDown;
  // Shown only once the problem lasts a few seconds: a reconnect blip shouldn't flash a banner.
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!offline) return;
    const t = setTimeout(() => setLasting(true), 4000);
    return () => { clearTimeout(t); setLasting(false); };
  }, [offline]);
  const banner = offline && lasting;
  const filtering = !!(days.from || days.to);
  // Search and the day range filter tag lists; Briefing, Digest and AI Agent have their own (or none).
  const listPage = !!chatId && chatId !== TASKS && chatId !== BRIEFING && chatId !== QA && chatId !== TODAY && !digest;
  const inGroup = listPage && chatId !== ALL && chatId !== PINNED && chatId !== WATCH;
  const title = views.find(([id]) => id === chatId)?.[1] ?? (chatId === BRIEFING ? "Briefing" : chatId === QA ? "Q&A" : undefined) ?? chatsData.find((c) => c.chat_id === chatId)?.title ?? ((digest && named) || "Telegram");
  // A group already in Briefing: its Tóm tắt is Briefing for that group (one place keeps the running summary);
  // otherwise the group's Digest, where AI is allowed to read it.
  const openDigest = status.ai_configured ? () => {
    if (briefList.some((i) => i.chat_id === chatId && i.consent)) { setBriefGroup(chatId); go(BRIEFING); return; }
    closeReply(); setFocus(null); setDigest(true);
  } : undefined;
  // Rail: labels wait for the rail to open (hover or focus); phones always show them.
  const fade = cn("transition-opacity duration-(--dur-micro)", collapsed && "md:opacity-0 md:group-hover/side:opacity-100 md:group-focus-within/side:opacity-100");

  return (
    <div className={cn("grid h-dvh grid-rows-[2.75rem_minmax(0,1fr)] transition-[grid-template-columns] duration-(--dur-short) ease-(--ease-out)", collapsed ? "md:grid-cols-[4rem_minmax(0,1fr)]" : "md:grid-cols-[15.5rem_minmax(0,1fr)]")}>
      <TopBar module="telegram" />
      {menuOpen && <div aria-hidden className="fixed inset-0 z-40 bg-(--scrim) md:hidden animate-in fade-in-0 duration-(--dur-short)" onClick={() => setMenuOpen(false)} />}
      {/* Sidebar, the YouTrack recipe: brand, views, groups, footer (the module switch lives in the top bar). */}
      <aside className={cn(
        // a window too short for the pages + a few groups scrolls the whole sidebar (the group list keeps min-h-40 below)
        "group/side no-scrollbar fixed bottom-0 top-0 left-0 z-50 md:top-11 flex w-[15.5rem] flex-col gap-1 overflow-y-auto border-r bg-paper-2 p-3 transition-[translate,clip-path,box-shadow] duration-(--dur-short) ease-out",
        menuOpen ? "translate-x-0 shadow-pop" : "-translate-x-full",
        "md:translate-x-0 md:shadow-none",
        collapsed && "md:[clip-path:inset(0_calc(100%-4rem)_0_0)] md:hover:[clip-path:inset(0_-3rem_0_0)] md:hover:shadow-pop md:focus-within:[clip-path:inset(0_-3rem_0_0)] md:focus-within:shadow-pop",
      )}>
        <h1 className="sr-only">Radar</h1>
        <div className="flex min-h-10 items-center gap-3 px-1.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-[var(--radius-input)] bg-hl text-hl-ink"><Send className="size-4 -translate-x-px translate-y-px" aria-hidden /></span>
          <span className={cn("grid whitespace-nowrap leading-tight", fade)}>
            <span className="text-sm font-bold">Telegram</span><span className="text-xs text-ink-3">{t("Inbox · có AI trợ lực")}</span>
          </span>
        </div>
        <nav aria-label={t("Trang")} className="grid grid-cols-1 gap-0.5">
          {/* YouTrack pages stay in `views` for ⌘K; the top bar's module switch is the way there. */}
          {sections.filter((s) => s.items.length && s.label !== "YouTrack").map((s) => (
            <section key={s.label} aria-label={s.label} className="grid gap-0.5">
              <SideHeading label={s.label} fade={fade} rail={collapsed} />
              {/* "Tag đã ghim" is a tab inside Việc cần xử lý (still in ⌘K and g p), not a row here */}
              {s.items.filter(([id]) => id !== PINNED).map(([id, label, count, Icon]) => {
                const on = chatId === id || (id === ALL && chatId === PINNED);
                return (
                <Hint key={id} title={label} text={hints[id]}><button type="button" aria-current={on ? "page" : undefined} aria-label={label}
                  onClick={() => { if (id === BRIEFING) setBriefGroup(undefined); go(id); }}
                  className={cn(
                    "group/item relative flex min-h-9 w-full items-center gap-3 rounded-[var(--radius-input)] px-2.5 text-left text-sm font-medium transition-[background-color,color] duration-(--dur-micro)",
                    on ? "font-bold text-hl-2" : "text-ink-2 hover:bg-paper-3 hover:text-ink",
                  )}>
                  {on && <Pill id="tg-page" className="inset-0 rounded-[var(--radius-input)] bg-hl-wash" />}
                  <Icon className={cn("relative size-[1.125rem] shrink-0 transition-transform duration-(--dur-short) ease-(--ease-out) group-hover/item:-rotate-6 group-hover/item:scale-110 motion-reduce:transition-none", !on && "text-ink-3 group-hover/item:text-ink-2")} aria-hidden />
                  <span className={cn("relative flex-1 whitespace-nowrap", fade)}>{label}</span>
                  {count > 0 && (
                    <span className={cn("relative rounded-full px-1.5 font-mono text-xs font-normal leading-5 tabular-nums", fade, on ? "bg-hl text-hl-ink" : id === BRIEFING ? "bg-signal-wash text-signal-2" : "bg-paper-3 text-ink-2")}>
                      <span className="sr-only">(</span>{count}<span className="sr-only">{countSr[id] ? ` ${countSr[id]})` : ")"}</span>
                    </span>
                  )}
                  {collapsed && count > 0 && <span aria-hidden className={cn("absolute top-1.5 left-7 size-2 rounded-full ring-2 ring-paper-2 md:group-hover/side:hidden md:group-focus-within/side:hidden max-md:hidden", id === TASKS ? "bg-hl" : "bg-signal")} />}
                </button></Hint>
                );
              })}
            </section>
          ))}
        </nav>
        {filtering && (
          // The day range also filters the counts here: say so where the counts are.
          <div className={cn("mt-1 flex items-center gap-1 rounded-full bg-paper-3 py-0.5 pr-0.5 pl-2.5 text-xs text-ink-2", fade)}>
            <span className="min-w-0 flex-1 truncate">{t.n("Đang lọc: {range}", { range: <b className="font-medium text-ink">{rangeLabel(days)}</b> })}</span>
            <button type="button" aria-label={t("Bỏ lọc ngày")} onClick={() => setDays({ from: "", to: "" })}
              className="grid size-6 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-cotton hover:text-ink">
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        )}
        <div className="-mx-3 mt-2 flex min-h-40 flex-1 flex-col border-t pt-1">
          <div className="px-3">
            <SideHeading fade={fade} rail={collapsed}
              label={showBrief ? t("Nhóm · Briefing") : showQa ? t("Nhóm · Q&A") : t("Nhóm có tag")}
              extra={!showBrief && !showQa && pendingTotal > 0 && t.n("{n} chưa xử lý", { n: <span className="font-mono tabular-nums text-ink-2">{pendingTotal}</span> })} />
          </div>
          <div className={cn("min-h-0 flex-1", (showBrief || showQa) && "hidden")}>
            <QaCodes.Provider value={qa.codes}><ChatList selected={chatId} onSelect={go} range={range} collapsed={collapsed} bare /></QaCodes.Provider>
          </div>
          {showQa && (
            <div className="min-h-0 flex-1">
              <QaGroups days={qaDays} collapsed={collapsed} selected={chatId === QA ? qaShown : undefined}
                onSelect={(id) => { setQaGroup(id); go(QA); }} />
            </div>
          )}
          {showBrief && (
            <div className="min-h-0 flex-1">
              <BriefingGroups collapsed={collapsed} selected={chatId === BRIEFING ? briefGroup : undefined}
                onSelect={(id) => { setBriefGroup(id); go(BRIEFING); }} onOpenDigest={(id, name) => { go(id); setNamed(name); setDigest(true); }} />
            </div>
          )}
        </div>
        <div className="-mx-3 border-t px-3 pt-2">
          <AiPlug testId="tg" icon={<Send className="size-4 -translate-x-px translate-y-px" aria-hidden />} sock="bg-info text-cotton" textClass={fade}
            pose={status.state === "connecting" || reconnect.isPending ? "try" : status.state === "connected" ? "on" : "off"} live={stream === "open"}
            title={t(PLUG_LINE[status.state][0])} sub={t(status.state === "connected" ? STREAM_LABEL[stream] : PLUG_LINE[status.state][1])}
            subWarn={status.state === "connected" ? stream !== "open" : status.state !== "connecting"}
            href={status.state === "setup_required" || status.state === "login_required" || (status.state === "connected" && !canRetry) ? "/settings/#telegram" : undefined}
            onClick={canRetry && !reconnect.isPending ? () => reconnect.mutate() : undefined}
            hint={{ title: t("Kết nối Telegram"), text: `${t(STATE_LABEL[status.state])}. ${t(STREAM_LABEL[stream])}.${canRetry ? ` ${t("Bấm để thử lại ngay.")}` : status.state === "connected" ? ` ${t("Bấm để mở Cài đặt Telegram.")}` : ""}` }} />
        </div>
      </aside>
      <div className="hidden md:block" aria-hidden />

      {/* header · banner (a Fold: always in the DOM, 0 high when shut) · page: one track each, or the page drops into an
          auto row under an empty 1fr one */}
      <div className="grid min-h-0 min-w-0 grid-rows-[auto_auto_minmax(0,1fr)]">
        <header className="flex min-h-14 min-w-0 flex-wrap items-center gap-x-4 gap-y-2 border-b px-3 py-2 sm:px-6">
          <Hint side="bottom" text={t("Thu gọn / mở rộng menu")}>
            <Button size="icon-sm" variant="ghost" onClick={(e) => { e.currentTarget.blur(); toggleMenu(); }}
              aria-label={t("Thu gọn / mở rộng menu")} aria-expanded={menuOpen}>
              <Menu />
            </Button>
          </Hint>
          <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-lg font-bold tracking-[-0.01em] sm:flex-initial">
            <span className={cn("truncate", qaTitle && "shrink-0")}>{title}</span>
            {qaTitle && <><ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden /><span className="min-w-0 truncate font-medium text-ink-2">{qaTitle}</span></>}
          </h2>
          {/* AI Agent puts its session tabs here (portal) instead of search and range, which it doesn't use. */}
          <div ref={setHeadSlot} className={cn("min-w-0 flex-1", chatId !== TASKS && "hidden")} />
          {listPage && <div className={cn("ml-auto flex min-w-0 flex-1 items-center justify-end gap-2", searchOpen && "max-sm:order-last max-sm:basis-full")}>
            {!searchOpen && (
              <Button size="icon-sm" variant="ghost" className="sm:hidden" aria-label={t("Tìm kiếm")} onClick={() => { setSearchOpen(true); requestAnimationFrame(() => searchRef.current?.focus()); }}>
                <Search />
              </Button>
            )}
            <label className={cn("relative w-full min-w-40 max-w-80 max-sm:max-w-none sm:block", searchOpen ? "block" : "hidden")}>
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
              <input
                ref={searchRef}
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onBlur={() => { if (!search) setSearchOpen(false); }}
                placeholder={inGroup ? t("Tìm trong nhóm này…") : t("Tìm ở mọi nhóm…")}
                aria-label={inGroup ? t("Tìm tin tag trong nhóm này") : t("Tìm tin tag ở mọi nhóm")}
                className="h-9 w-full rounded-[var(--radius-input)] border border-rule-2 bg-cotton pl-9 pr-9 text-sm text-ink transition-[border-color] duration-(--dur-micro) placeholder:text-ink-3 hover:border-ink-3 focus-visible:-outline-offset-1 [&::-webkit-search-cancel-button]:hidden"
              />
              {!search && <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" aria-hidden><Kbd>/</Kbd></span>}
              {search && (
                <button type="button" aria-label={t("Xóa tìm kiếm")} onClick={() => setSearch("")}
                  className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-sm text-ink-3 hover:bg-paper-3 hover:text-ink">
                  <X className="size-3.5" aria-hidden />
                </button>
              )}
            </label>
            <DateRangePicker value={days} onChange={setDays} />
          </div>}
        </header>
        {/* The page sits in one card, like the YouTrack ledger. A reply opens beside the list on a wide screen (≥1280px),
            else as a detail page over it; the list stays mounted (hidden) so its scroll and "next tag" order survive. */}
        <WarnBar open={banner} action={status.state === "setup_required" || status.state === "login_required"
          ? <Link href="/settings/#telegram" className="font-bold underline underline-offset-4">{t("Mở Cài đặt Telegram")}</Link>
          : <Button size="xs" variant="outline" aria-busy={reconnect.isPending} disabled={reconnect.isPending} onClick={() => reconnect.mutate()}><RotateCw /> {t("Thử lại")}</Button>}>
          {t(status.state !== "connected" ? STATE_LABEL[status.state] : STREAM_LABEL[stream])}. {t("Danh sách có thể chưa mới.")}
        </WarnBar>
        <div className="min-h-0 min-w-0 p-2 sm:p-4 lg:p-5">
          <QaCodes.Provider value={chatId === QA ? NO_CODES : qa.codes}>
          <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)] overflow-hidden rounded-[var(--radius-card)] bg-cotton shadow-stock">
            {/* A reply is a detail page over the list (the tag shows once, full width); the list stays mounted for j / k. */}
            <div className={cn("view-back grid min-h-0 grid-cols-[minmax(0,1fr)]", (replyTo || bulk) && "hidden")}>
            {/* No exit wait: the next page mounts at once and rises in (globals.css .page-in); pages the AI made get the .ai-in beam. */}
            {chatId ? (
              <div key={`${chatId === PINNED ? ALL : chatId}:${digest}`} className={cn("page-in relative grid min-h-0 grid-cols-[minmax(0,1fr)]", (chatId === BRIEFING || chatId === TASKS || chatId === TODAY || digest) && "ai-in")}>
                {chatId === TODAY ? (
                  <TodayPage onReply={(m) => { setReply({ m, external: true }); setDraft(null); }} onGo={() => go(ALL)} onBriefGroup={(id) => { setBriefGroup(id); go(BRIEFING); }} />
                ) : chatId === QA ? (
                  <QaPage key={qaShown} focus={focus} group={qaShown} onGroup={setQaGroup} days={qaDays} onDays={setQaDays} onBack={() => go(ALL)} />
                ) : chatId === BRIEFING ? (
                  <BriefingPage group={briefGroup} onGroup={setBriefGroup} onBack={() => go(ALL)} onOpenDigest={(id, name) => { go(id); setNamed(name); setDigest(true); }} />
                ) : chatId === TASKS ? (
                  // keyed by focus: "Mở phiên" while already on AI Agent selects the new session
                  <TasksPage key={focus ?? ""} focus={focus} headSlot={headSlot} onOpenGroup={go} />
                ) : chatId === ALL || chatId === PINNED ? (
                  <PendingInbox pinned={chatId === PINNED} range={range} search={search} onClearSearch={() => setSearch("")} replyTo={replyTo && msgKey(replyTo)} onReply={pickReply}
                    onBack={() => setMenuOpen(true)} itemsRef={listItems} jump={jump} tab={pendingTab} onTab={(v) => { if (v !== "pinned") setPendingTab(v); go(v === "pinned" ? PINNED : ALL); }} />
                ) : chatId === WATCH ? (
                  // live: its rows are not Việc cần xử lý's queue, so Xong / a send goes back to the list (no next tag)
                  <WatchInbox range={range} search={search} onClearSearch={() => setSearch("")} replyTo={replyTo && msgKey(replyTo)} onReply={(m) => pickReply(m, true)}
                    onBack={() => setMenuOpen(true)} itemsRef={listItems} jump={jump} />
                ) : digest ? (
                  <DigestPage chatId={chatId} title={title} onBack={() => (chatsData.some((c) => c.chat_id === chatId) ? setDigest(false) : go(BRIEFING))} />
                ) : (
                <MessageList
                  onDigest={openDigest}
                  chatId={chatId}
                  title={title}
                  search={search}
                  focus={focus}
                  view={focusView}
                  range={range}
                  rangeName={rangeLabel(days)}
                  onBack={() => go(ALL)}
                  replyTo={replyTo && msgKey(replyTo)}
                  onReply={pickReply}
                  itemsRef={listItems}
                />
                )}
              </div>
            ) : (
              <div key="empty" className="page-in grid place-items-center p-6">
                <div className="grid max-w-xs justify-items-center gap-3 text-center">
                  <MessageSquare className="size-6 text-ink-3" aria-hidden />
                  <p className="text-sm text-ink-2">{t("Chọn một nhóm để xem tin bạn được tag")}</p>
                  <Button size="sm" variant="outline" onClick={() => go(ALL)}>{t("Việc cần xử lý")}</Button>
                </div>
              </div>
            )}
            </div>
            {bulk && !replyTo && (
              <div key={`bulk:${bulk.chatId}:${bulk.title}`} className="detail-in ai-in grid min-h-0 grid-cols-[minmax(0,1fr)]">
                <DeepBulkPage b={bulk} onClose={closeBulk} />
              </div>
            )}
            {replyTo && (
              <div key={`${replyTo.chat_id}:${replyTo.message_id}`} className="detail-in grid min-h-0 grid-cols-[minmax(0,1fr)]">
                <QuietDone value={chatId === WATCH}>{/* Xong in the header: no reaction, as on the Lắng nghe rows */}
                <Composer chatId={replyTo.chat_id} position={reply?.external ? undefined : reply?.at} youtrackConfigured={status.youtrack_configured ?? false} replyTo={replyTo}
              onClearReply={closeReply} onSent={() => { flashMessage(t("Đã gửi trả lời")); advance(); void qc.invalidateQueries({ queryKey: ["qa"] }); }} onDone={() => advance()} onStep={advance}
              onTaskCreated={(id) => { closeReply(); taskToast(id, () => void qc.invalidateQueries({ queryKey: ["tasks"] })); }} draft={draft}
              aiConfigured={status.ai_configured} groupTitle={chatsData.find((c) => c.chat_id === replyTo.chat_id)?.title} />
                </QuietDone>
              </div>
            )}
          </div>
          </QaCodes.Provider>
        </div>
      </div>
      <DeepThinking />
      {status.ai_configured && <AiDock open={dock} onOpenChange={setDock} />}
      <ShortcutsDialog open={shortcuts} onOpenChange={setShortcuts} />
      <QaCodes.Provider value={qa.codes}><InboxPalette open={palette} onClose={() => setPalette(false)} chats={chatsData} views={views} range={range}
        group={inGroup ? chatsData.find((c) => c.chat_id === chatId) ?? null : null} onGo={go} onDigest={inGroup ? openDigest : undefined}
        onSearch={(q) => {
          if (!listPage) go(ALL);
          setSearch(q);
          setSearchOpen(true);
        }} /></QaCodes.Provider>
      <TicketSheetHost />
      <ScanPicker onRange={setDays} />
      <Toaster />
    </div>
  );
}
