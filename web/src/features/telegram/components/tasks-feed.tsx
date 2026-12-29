"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CheckCheck, ChevronDown, ExternalLink, Hourglass, Info, Loader2, Paperclip, Send, Zap } from "lucide-react";
import { createContext, memo, type ReactNode, use, useMemo, useState } from "react";
import { AiResultCard, dur, UserBubble } from "@/shared/components/ai/chat";
import type { TaskEvent } from "@/shared/components/ai/steps";
import { SEND_ERRORS, sendLost, sendLostText } from "@/features/telegram/lib/send";
import { ASK_BTN, AskPost, type AskRole, AskTag, Markdown, TicketRef } from "@/shared/components/markdown";
import { TicketChip } from "@/features/telegram/components/message/rich-text";
import { Fold } from "@/shared/components/ui/fold";
import { Hint } from "@/shared/components/ui/hint";
import { api, ApiError, errorText, type Outbox, type Task } from "@/shared/lib/api";
import { type Attached, chatByTitle, chatTitle, parseAttachments, splitAttachments } from "@/features/telegram/lib/attach";
import { t as tNow, tMaybe, useT } from "@/shared/lib/i18n";
import { openQa, sessionId } from "@/features/telegram/lib/inbox";
import { answeredAfter, askAnswered, qaQuery, refOf, thread } from "@/features/telegram/lib/qa";
import { PILL } from "@/features/telegram/components/qa/bits";
import { toast } from "@/shared/lib/notifications";
import { rememberQaGroup } from "@/features/telegram/lib/qa-recent";
import { timeLabel } from "@/shared/lib/time";
import { cn } from "@/shared/lib/utils";
import { DocRefText } from "@/features/docs/components/doc-tag";
import { splitState, StateCard } from "@/features/telegram/components/task-state";

// An AI Agent session's conversation: the log's events folded into turns, tool runs and results (steps: ai/steps.tsx).

// answers: who sent the answers Vòng BE runs once this turn ends (autobe.waiting)
export type TaskLog = { items: TaskEvent[]; next: number; running?: boolean; queued?: Task["queued"]; answers?: string[] };

/** A session's log, read as it grows (AI Agent and Đối chiếu BE alike). It grows in the cache (each poll appends the
 *  new lines), so coming back to a session shows it at once. */
export function useTaskLog(id: string | null, running: boolean) {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ["task-events", id],
    enabled: !!id,
    queryFn: async ({ signal }): Promise<TaskLog> => {
      const prev = qc.getQueryData<TaskLog>(["task-events", id]);
      const read = (after: number) =>
        api<{ items: TaskEvent[]; next: number; total: number; running: boolean; queued?: Task["queued"]; answers?: string[] }>(`/tasks/${id}/events?after=${after}`, { signal });
      let after = prev?.next ?? 0;
      let r = await read(after);
      if (r.total < after) r = await read((after = 0)); // the task was re-run: start over
      if ((!r.running && prev?.running !== false) || (prev?.queued && !r.queued)) void qc.invalidateQueries({ queryKey: ["tasks"] }); // the result is in, or its turn came: the list's poll can be 10s behind
      return { items: after ? [...prev!.items, ...r.items] : r.items, next: r.items.length ? r.next : after, running: r.running, queued: r.queued, answers: r.answers };
    },
    // Until the log itself says the run ended: the list can flip `running` off before the last poll caught the
    // result. The server keeps `running` true if the turn finishes during a log read, allowing one final poll.
    // A finished turn only changes after a send, which refetches.
    // A session deleted meanwhile (404) is not asked again.
    refetchInterval: (query) => (taskGone(query.state.error) ? false : running || query.state.data?.running ? 1500 : false),
  });
}

/** The session no longer exists (deleted here, in another tab, or with its group's data). */
export const taskGone = (e: unknown) => e instanceof ApiError && e.status === 404;

/** Where a turn's time went: tools vs the model thinking/writing, as one bar. */
/** USD the CLI reports, short: $0.42, $1.3 */
export const usd = (n: number) => "$" + (n < 1 ? n.toFixed(2) : n.toFixed(1));

function TurnTimeline({ took, tools, cost }: { took: number; tools: number; cost?: number }) {
  const t = useT();
  const pct = took > 0 ? (tools / took) * 100 : 0;
  return (
    <div className="mt-3 grid gap-1.5 border-t border-ok/20 pt-2.5 text-2xs text-ink-3">
      <div className="flex h-1.5 overflow-hidden rounded-full bg-paper-3" aria-hidden>
        <span className="h-full origin-left bg-warn/80 animate-in slide-in-from-left-full duration-(--dur-long)" style={{ width: `${pct}%` }} />
        <span className="h-full flex-1 bg-hl/70" />
      </div>
      <p className="flex flex-wrap gap-x-3 font-mono tabular-nums">
        <span>{t("Tổng {time}", { time: dur(took) })}</span>
        <span className="inline-flex items-center gap-1"><span className="size-1.5 rounded-full bg-warn/80" aria-hidden />{t("Công cụ {time}", { time: dur(tools) })}</span>
        <span className="inline-flex items-center gap-1"><span className="size-1.5 rounded-full bg-hl/70" aria-hidden />{t("Suy nghĩ {time}", { time: dur(took - tools) })}</span>
        {cost !== undefined && <Hint text={t("Ước tính theo giá API do CLI báo (gói thuê bao không trừ tiền theo số này)")}><span>≈ {usd(cost)}</span></Hint>}
      </p>
    </div>
  );
}

const AI_TEXT = "text-md leading-[1.6]";

/** When a log item was written, Vietnam time: "16:12, hôm nay", "09:05, hôm qua", "16:12, 28/10/2026". */
function Stamp({ at, className }: { at?: number; className?: string }) {
  useT(); // the day word follows a language switch
  if (!at) return null; // logs from before timestamps
  const iso = new Date(at * 1000).toISOString();
  return <time dateTime={iso} className={cn("shrink-0 tabular-nums", className)}>{timeLabel(iso)}</time>;
}

/** Opens a message in its group (AI Agent: the session's group is `home`, attached messages of others name it by title). */
export const OpenAttached = createContext<{ home: string | null; open: (chatId: string, messageId: string) => void } | null>(null);

/** One attached message: who, when, which group if not the session's, its text; ↗ opens it in the group. */
function AttachedCard({ a }: { a: Attached }) {
  const t = useT();
  const ctx = use(OpenAttached);
  const qc = useQueryClient();
  const chat = a.id ? (a.group ? chatByTitle(qc, a.group) : ctx?.home) : null;
  return (
    <li className="grid gap-1 rounded-lg border border-rule bg-cotton px-2.5 py-2">
      {a.id && (
        <p className="flex min-w-0 items-center gap-1.5 text-ink-3">
          <span className="shrink-0 font-mono tabular-nums">#{a.id}</span>
          <span className="truncate font-medium text-ink-2">{a.who}</span>
          <span className="shrink-0">{a.when}</span>
          {a.group && <span className="truncate rounded-sm bg-paper-2 px-1">{a.group}</span>}
          {a.media && <span className="shrink-0 rounded-sm bg-paper-2 px-1">{a.media}</span>}
          {ctx && chat && (
            <Hint side="bottom" text={t("Mở tin này trong nhóm Telegram")}>
              <button type="button" aria-label={t("Mở tin #{id} trong nhóm", { id: a.id })} onClick={() => ctx.open(chat, a.id)}
                className="-my-1 ml-auto grid size-6 shrink-0 place-items-center rounded-md transition-colors duration-(--dur-micro) hover:bg-paper-3 hover:text-ink">
                <ExternalLink className="size-3.5" aria-hidden />
              </button>
            </Hint>
          )}
        </p>
      )}
      <p className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-relaxed text-ink">{a.body}</p>
    </li>
  );
}

/** A prompt the user sent; attached messages fold under it, one card each. */
/** `code`: a Trợ lý AI ask that read this project; with no typed text it says what the ask was, like the reply panel. */
/** `at`: when it was sent; `auto`: Vòng BE sent it (an answer came), not the user. */
function UserTurn({ text, code, at, auto }: { text: string; code?: string; at?: number; auto?: boolean }) {
  const t = useT();
  const [typed, attached] = splitAttachments(text);
  const said = typed || attached ? typed : code ? t("Trả lời từ code · {project}", { project: code.split("/").pop() ?? code }) : t("Tóm tắt & gợi ý");
  const items = attached ? parseAttachments(attached) : [];
  const [open, setOpen] = useState(false);
  return (
    <>
    <UserBubble className={AI_TEXT}>
      {said && <p><DocRefText text={said} /></p>}
      {items.length > 0 && (
        <div className={cn("whitespace-normal text-xs text-ink-2", said && "mt-1.5")}>
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 rounded-sm hover:text-ink">
            <Paperclip className="size-3" aria-hidden /> {t("{n} tin đính kèm", { n: items.length })}
            <ChevronDown className={cn("size-3 transition-transform duration-(--dur-short) ease-(--ease-out)", !open && "-rotate-90")} aria-hidden />
          </button>
          <Fold open={open}><ul className="mt-1.5 grid gap-1.5">{items.map((a, i) => <AttachedCard key={a.id || i} a={a} />)}</ul></Fold>
        </div>
      )}
    </UserBubble>
    <p className="mt-1 flex items-center justify-end gap-1.5 text-2xs text-ink-3">
      {auto && (
        <Hint text={t("Vòng BE tự gửi lượt này khi người được hỏi trả lời, không phải bạn gõ")}>
          <span className="inline-flex items-center gap-1 rounded-sm bg-paper-2 px-1"><Zap className="size-3" aria-hidden />{t("Tự động")}</span>
        </Hint>
      )}
      <Stamp at={at} />
    </p>
    </>
  );
}

/** One turn's text, prompt or result. Memoised on the event itself (the log keeps old event objects while it grows), so
 *  the 1.5s poll doesn't re-parse every Markdown block of the session. */
/** `latest`: the session's newest result (its Trạng thái is the session's now): only it lists the Q&A codes. */
export const EventItem = memo(function EventItem({ ev, took, tools, latest = true }: { ev: TaskEvent; took?: number; tools?: number; latest?: boolean }) {
  const t = useT();
  if (ev.kind === "user") return <li><UserTurn text={ev.text} code={ev.code} at={ev.at} auto={ev.auto} /></li>;
  if (ev.kind === "result") {
    const st = !ev.error && ev.text ? splitState(ev.text) : null; // its Trạng thái as a card
    return (
      <li>
        <AiResultCard error={ev.error} className="p-4"
          title={<>{ev.error ? t("Có lỗi") : t("Kết quả")}<Stamp at={ev.at} className="ml-auto text-2xs font-normal text-ink-3" /></>}>
          {/* an error is the app's own wording ("Đã dừng."): in the UI language when it has one */}
          {ev.text && <Markdown asks text={ev.error ? tMaybe(ev.text) : st ? st.body : ev.text} className={cn(AI_TEXT, "text-ink")} />}
          {st && <StateCard s={ev.state ? { ...st, state: ev.state } : st} waits={ev.waits} qa={latest && <SessionQa />} />}
          {took !== undefined && <TurnTimeline took={took} tools={tools ?? 0} cost={ev.cost} />}
        </AiResultCard>
      </li>
    );
  }
  if (ev.kind === "note") { // a line from the app (Vòng BE held / paused, a PR opened…), not the AI
    return (
      <li className="grid gap-0.5 px-0.5 animate-in fade-in-0 duration-(--dur-short)">
        <p className="flex items-center gap-1 text-2xs text-ink-3"><Info className="size-3" aria-hidden />{t("Ghi chú của dashboard")} · <Stamp at={ev.at} /></p>
        <Markdown asks text={tMaybe(ev.text)} className={cn(AI_TEXT, "text-ink")} />
      </li>
    );
  }
  return <li className={cn("px-0.5 animate-in fade-in-0 slide-in-from-bottom-1 duration-(--dur-short)", ev.error ? "text-error" : "text-ink")}><Markdown asks text={ev.text} className={AI_TEXT} /></li>;
});

/** Where an ask goes: `reply`, a reply to the message last attached to the session (its group, even another one);
 *  else a new message in the session's group (the tagged message's topic). Either way a #QA_<role>_… line when it tags
 *  someone: each round of asks is its own Q&A thread, even posted as a reply inside an earlier one. */
type AskTo = { taskId: string; chatId: string; messageId: string; reply: boolean };
const AskTarget = createContext<AskTo | null>(null);

/** The same ask in the same session always gets the same request ID: the outbox then says, on any later visit,
 *  whether it went out, and a second click can't post it twice. */
async function askRequestId(taskId: string, text: string) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${taskId}\n${text}`))).slice(0, 16);
  h[6] = (h[6] & 0x0f) | 0x80; // UUID v8 (custom), RFC variant
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Send button of one ask: posts it to the group; remembers (via the outbox) that it was sent. */
function PostAsk({ text, role }: { text: string; role: AskRole | null }) {
  const t = useT();
  const at = use(AskTarget)!;
  const qc = useQueryClient();
  const rid = useQuery({ queryKey: ["ask-id", at.taskId, text], queryFn: () => askRequestId(at.taskId, text), staleTime: Infinity });
  const key = ["outbox", rid.data];
  const rec = useQuery<Outbox | null>({
    queryKey: key, enabled: !!rid.data, staleTime: Infinity, retry: false,
    refetchInterval: (q) => (q.state.data?.status === "pending" || q.state.data?.status === "sending" ? 1500 : false), // another tab's send
    queryFn: ({ signal }) => api<Outbox>(`/outbox/${rid.data}`, { signal })
      .catch((e) => { if (e instanceof ApiError && e.status === 404) return null; throw e; }), // never sent
  });
  const status = rec.data?.status;
  const send = useMutation({
    mutationFn: () => api<Outbox>("/messages/reply", { method: "POST", json: {
      request_id: rid.data!, chat_id: at.chatId, reply_to_message_id: at.messageId, text,
      retry_unknown: status === "unknown", // the user saw "không rõ" and chose to send again
      quote: at.reply,
      qa: true, // tags someone: a #QA line, so the Q&A tab follows the answer
      qa_role: role, // asked to BE / PO / QC (its label in the answer): "#QA_BE_…"
    } }),
    onSuccess: (r) => {
      qc.setQueryData(key, r);
      if (r.status === "failed") return void toast({ text: SEND_ERRORS[r.error_code ?? ""] ?? tNow("Gửi thất bại.") });
      rememberQaGroup(at.chatId); // the Q&A tab follows this group's answers
      toast({ text: r.status === "sent" ? tNow("Đã gửi vào nhóm") : r.status === "unknown"
        ? sendLostText() : tNow("Đang gửi vào nhóm…") });
    },
    onError: (e) => {
      void qc.invalidateQueries({ queryKey: key });
      toast({ text: sendLost(e, status === "unknown") ? sendLostText() : errorText(e, SEND_ERRORS, tNow("Gửi thất bại.")) });
    },
    // its new #QA thread shows on the answer now, not at the next poll (also when the result is unknown: it may be there)
    onSettled: () => { void qc.invalidateQueries({ queryKey: ["qa", at.chatId] }); },
  });
  const sent = status === "sent";
  // Sent: its Q&A thread from the group's 7-day list, the very query (key) the inbox polls for the groups you asked
  // lately, so this reads no more of Telegram; only sent asks subscribe, and they share the one cache entry.
  const mid = sent ? rec.data?.message_id ?? undefined : undefined;
  const qa = useQuery({ ...qaQuery(at.chatId, 7), enabled: !!mid });
  const item = mid ? qa.data?.items.find((i) => thread(i).some((m) => m.message_id === mid)) : undefined;
  const replied = !!item && answeredAfter(item, mid!);
  const busy = send.isPending || status === "pending" || status === "sending";
  const hint = item ? (replied ? t("Đã có trả lời: bấm mở Q&A {code}", { code: item.code }) : t("Đã gửi, chưa ai trả lời: bấm mở Q&A {code}", { code: item.code }))
    : sent ? t("Đã gửi vào nhóm") : busy ? t("Đang gửi…") : status === "unknown" ? t("Không rõ đã gửi chưa: xem nhóm trước, bấm để gửi lại")
    : at.reply ? t("Gửi ngay ý này thành tin trả lời (reply) tin #{id} ở nhóm {group}: tin đính kèm gần nhất của phiên", { id: at.messageId, group: chatTitle(qc, at.chatId) ?? at.chatId })
    : t("Gửi ngay ý này thành tin mới trong nhóm (có @tên: thêm mã #QA để Q&A theo dõi trả lời)");
  return (
    <Hint text={hint}>
      <button type="button" aria-label={item ? t("Mở Q&A {code}", { code: item.code }) : sent ? t("Đã gửi vào nhóm") : t("Gửi ý này vào nhóm")} aria-busy={busy}
        disabled={(sent && !item) || busy || !rid.data} onClick={() => (item ? openQa(at.chatId, item.code) : send.mutate())}
        className={cn(ASK_BTN, replied ? "text-ok" : sent && "text-ink-2", status === "unknown" && "text-warn")}>
        {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : replied ? <CheckCheck className="size-3.5" aria-hidden />
          : sent ? <Check className="size-3.5" aria-hidden /> : <Send className="size-3.5" aria-hidden />}
      </button>
    </Hint>
  );
}

/** A session's Q&A threads (asks ending with its "#REF-…") in the group it asks, from the same 7-day list as
 *  PostAsk: one code each, green once answered or marked Xong; a click opens that thread in the Q&A tab. */
function SessionQa() {
  const t = useT();
  const at = use(AskTarget);
  const qa = useQuery({ ...qaQuery(at?.chatId ?? "", 7), enabled: !!at });
  const ref = at ? sessionId({ id: at.taskId }) : "";
  const items = (qa.data?.items ?? []).filter((i) => refOf(i) === ref);
  if (!at || !items.length) return null;
  return (
    <p className="flex flex-wrap items-center gap-1.5 text-xs text-ink-3">
      Q&A
      {items.map((i) => {
        const ok = i.done || askAnswered(i);
        return (
          <Hint key={i.code} text={ok ? t("Đã có trả lời: bấm mở Q&A {code}", { code: i.code }) : t("Đã gửi, chưa ai trả lời: bấm mở Q&A {code}", { code: i.code })}>
            <button type="button" aria-label={t("Mở Q&A {code}", { code: i.code })} onClick={() => openQa(at.chatId, i.code)}
              className={cn(PILL, "font-mono transition-opacity duration-(--dur-micro) hover:opacity-80", ok ? "bg-ok-wash text-ok" : "bg-warn-wash text-warn")}>
              {ok ? <CheckCheck aria-hidden /> : <Hourglass aria-hidden />}{i.code}
            </button>
          </Hint>
        );
      })}
    </p>
  );
}

const postAsk = (text: string, role: AskRole | null) => <PostAsk text={text} role={role} />;
const ticketChip = (id: string) => <TicketChip id={id} />;

/** A session's answers: asks copy with its ID ("#REF-…") and, when it has a group message, post there; ticket IDs are
 *  chips that open the YouTrack ticket. Every place
 *  that shows a session's result wraps it in this, so they behave the same. */
export function SessionAsks({ t, children }: { t: Pick<Task, "id" | "chat_id" | "message_id" | "ask_to">; children: ReactNode }) {
  // Stable per session row, so the memoised answers don't re-render on every poll.
  const { id, chat_id, message_id } = t;
  const [toChat, toMsg] = [t.ask_to?.chat_id, t.ask_to?.message_id];
  const target = useMemo<AskTo | null>(() => toChat && toMsg ? { taskId: id, chatId: toChat, messageId: toMsg, reply: true }
    : chat_id && message_id ? { taskId: id, chatId: chat_id, messageId: message_id, reply: false } : null,
  [id, chat_id, message_id, toChat, toMsg]);
  return (
    <AskTag value={sessionId(t)}>
      <AskTarget value={target}>
        <AskPost value={target && postAsk}><TicketRef value={ticketChip}>{children}</TicketRef></AskPost>
      </AskTarget>
    </AskTag>
  );
}
