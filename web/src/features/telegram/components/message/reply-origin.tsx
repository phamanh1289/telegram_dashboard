"use client";

import { useQuery } from "@tanstack/react-query";
import { CornerDownRight } from "lucide-react";
import { useState } from "react";
import { Peek } from "@/shared/components/ui/peek";
import { api, type Message } from "@/shared/lib/api";
import { timeLabel } from "@/shared/lib/time";
import { cn } from "@/shared/lib/utils";
import { useT } from "@/shared/lib/i18n";
import { digestError } from "@/features/telegram/lib/digest";
import { MEDIA, nameColor } from "@/features/telegram/components/message/rich-text";

type Wait = { ok: (m: Message | null) => void; fail: (e: unknown) => void };

// Every row with a reply asks for its tin gốc (the label's @username): the asks of one tick go out together, one live
// /evidence read per group per 40 ids, not one Telegram read per row.
const queued = new Map<string, Map<string, Wait[]>>();

function flush() {
  const all = [...queued];
  queued.clear();
  for (const [chat, byId] of all) {
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += 40) {
      const part = ids.slice(i, i + 40);
      api<Message[]>(`/chats/${encodeURIComponent(chat)}/evidence?${part.map((id) => `ids=${id}`).join("&")}`).then(
        (ms) => part.forEach((id) => byId.get(id)!.forEach((w) => w.ok(ms.find((m) => m.message_id === id) ?? null))),
        (e: unknown) => part.forEach((id) => byId.get(id)!.forEach((w) => w.fail(e))),
      );
    }
  }
}

function readOrigin(chat: string, id: string) {
  return new Promise<Message | null>((ok, fail) => {
    if (!queued.size) setTimeout(flush);
    const byId = queued.get(chat) ?? new Map<string, Wait[]>();
    queued.set(chat, byId);
    byId.set(id, [...(byId.get(id) ?? []), { ok, fail }]);
  });
}

/** The message `m` answers (tin gốc), read with the other rows' in one batched /evidence call (cached 10 min). */
const useOrigin = (m: Message) => useQuery({
  queryKey: ["origin", m.chat_id, m.reply_to_id],
  queryFn: () => readOrigin(m.chat_id, m.reply_to_id!),
  staleTime: 10 * 60_000,
});

/** Tin gốc shown under a row (Lắng nghe opens it at once): the header's own read, no extra Telegram call. */
export function OriginQuote({ m }: { m: Message }) {
  const t = useT();
  const q = useOrigin(m), o = q.data;
  if (!o) return <p className="text-xs text-ink-3" role={q.isError ? "alert" : undefined}>{q.isError ? digestError(q.error) : q.isPending ? t("Đang tải…") : t("Tin gốc đã bị xóa hoặc không đọc được.")}</p>;
  const name = o.outgoing ? t("Bạn") : o.sender_name || "?";
  return (
    <div className="grid gap-0.5 text-sm">
      <span className="flex min-w-0 items-baseline gap-x-2 text-xs">
        <b className="truncate font-bold" style={{ color: nameColor(name) }}>{name}</b>
        <span className="ml-auto shrink-0 font-mono text-ink-3 tabular-nums">{timeLabel(o.date)} · #{o.message_id}</span>
      </span>
      <span className="line-clamp-6 whitespace-pre-line break-words text-ink">
        {o.text || (o.media_kind ? t("[{kind}, chưa tải]", { kind: t(MEDIA[o.media_kind] ?? "Tệp đính kèm") }) : "")}
      </span>
    </div>
  );
}

/** Header "tin gốc @user": who wrote the message this one answers, at a glance; hover / focus shows it in a card.
 *  A click goes to it in the list, or folds it open under the row (`onClick`). */
export function ReplyOrigin({ m, quote, onClick }: { m: Message; quote: boolean; onClick: (e: React.MouseEvent<HTMLElement>) => void }) {
  const t = useT();
  const [hover, setHover] = useState(false);
  const q = useOrigin(m);
  const o = q.data;
  const name = o && (o.outgoing ? t("Bạn") : o.sender_name || "?");
  const who = o && !o.outgoing && o.sender_username ? `@${o.sender_username}` : name;
  return (
    <Peek nativeButton open={hover} onOpenChange={setHover} label={t("Tin gốc #{id}", { id: m.reply_to_id! })} card={
      o ? (
        <>
          <span className="flex min-w-0 items-baseline gap-x-2">
            <b className="truncate font-bold" style={{ color: nameColor(name!) }}>{name}</b>
            {!o.outgoing && o.sender_username && <span className="truncate text-hl-2">@{o.sender_username}</span>}
            <span className="ml-auto shrink-0 font-mono text-ink-3 tabular-nums">{timeLabel(o.date)} · #{o.message_id}</span>
          </span>
          <span className="line-clamp-8 whitespace-pre-line break-words text-sm text-ink">
            {o.text || (o.media_kind ? t("[{kind}, chưa tải]", { kind: t(MEDIA[o.media_kind] ?? "Tệp đính kèm") }) : "")}
          </span>
          <span className="border-t border-rule pt-1.5 text-ink-3">{t("Tới tin gốc trong danh sách; không có trong danh sách thì hiện ngay dưới tin")}</span>
        </>
      ) : q.isError ? <span role="alert" className="text-error">{digestError(q.error)}</span>
        : q.isPending ? t("Đang tải…") : t("Tin gốc đã bị xóa hoặc không đọc được.")
    } trigger={
      <button type="button" aria-label={t("Tới tin gốc #{id}", { id: m.reply_to_id! })} aria-expanded={quote}
        onClick={(e) => { setHover(false); onClick(e); }}
        className={cn("inline-flex min-w-0 items-center gap-1 rounded-sm hover:text-hl-2", quote && "text-hl-2")}>
        <CornerDownRight className="size-3 shrink-0" aria-hidden />{t("tin gốc")}
        {who && <span className="truncate font-medium text-ink-2">{who}</span>}
      </button>
    } />
  );
}
