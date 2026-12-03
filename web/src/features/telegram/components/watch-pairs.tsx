"use client";

import { Check, CornerDownRight, RotateCcw } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { DeepPick } from "@/features/telegram/components/deep-think";
import { MessageItem } from "@/features/telegram/components/message-item";
import { QuietDone } from "@/features/telegram/components/message/row-actions";
import { Button } from "@/shared/components/ui/button";
import { Fold } from "@/shared/components/ui/fold";
import { Hint } from "@/shared/components/ui/hint";
import { type Message, type Task } from "@/shared/lib/api";
import { msgKey } from "@/features/telegram/lib/inbox";
import { isReply, useSeen, type WatchCluster } from "@/features/telegram/lib/watch";
import { useT } from "@/shared/lib/i18n";

/** What Đối chiếu checks for a card: the newest answer against the question, or the message against its tin gốc. */
export const deepTarget = ({ head, answers }: WatchCluster) => {
  const last = answers.at(-1)?.message;
  return last ? { m: last, q: head.message.message_id } : { m: head.message };
};

/** A Lắng nghe card: one message of a tab's people (its tin gốc quoted above its text) and the answers to it in a well
 *  under it, a run of one sender's answers under one name, as a chat. The edge holds ✓ (the whole card read / unread)
 *  and Đối chiếu when it is a pair; an open tag of yours keeps its own actions. In a card read in part, what is new
 *  says Mới. */
export function WatchCard({ c, now, focused, replyTo, onReply, tasks }: {
  c: WatchCluster;
  now: number;
  focused: string | null; // msgKey of the j/k row
  replyTo: string | null; // msgKey of the message being answered
  onReply: (m: Message) => void;
  tasks: (m: Message) => Task[] | undefined;
}) {
  const t = useT();
  const seen = useSeen();
  const still = useReducedMotion();
  const { head, answers } = c;
  const m = head.message;
  const paired = answers.length > 0 || isReply(m);
  const reads = [head, ...answers].filter((r) => !r.tag).map((r) => r.message); // a tag is read by Xong
  const part = !c.seen && [head, ...answers].some((r) => r.seen); // read in part: mark what is new
  const deep = deepTarget(c);
  const row = (x: Message, top: boolean, fresh: boolean) => ({
    m: x, head: top, now, groupTitle: x === m ? head.chat_title : undefined, focused: focused === msgKey(x),
    isReplyTarget: replyTo === msgKey(x), onReply, fresh: part && fresh,
  });
  return (
    <li className="grid overflow-hidden rounded-lg border border-rule bg-cotton shadow-stock">
      <ol className="grid">
        {head.tag ? (
          <QuietDone value>{/* Xong without a reaction here: these tags rarely need one */}
            <MessageItem {...row(m, true, !head.seen)} tasks={tasks(m)} quoteOpen={isReply(m)} />
          </QuietDone>
        ) : (
          <MessageItem {...row(m, true, !head.seen)} live liveReply quoteOpen={isReply(m)}
            edge={(
              <>
                <Hint side="bottom" text={c.seen ? t("Chuyển lại sang Chưa đọc") : t("Đánh dấu đã đọc")}>
                  <Button size="icon-xs" variant="ghost" className={c.seen ? undefined : "text-ok hover:bg-ok-wash"} aria-label={c.seen ? t("Đánh dấu chưa đọc") : t("Đánh dấu đã đọc")}
                    onClick={(e) => { e.stopPropagation(); seen.mutate({ ms: reads, seen: !c.seen }); }}>
                    {c.seen ? <RotateCcw /> : <Check />}
                  </Button>
                </Hint>
                {paired && <DeepPick m={deep.m} q={deep.q} className="hover:bg-hl-wash hover:text-hl-2" />}
              </>
            )} />
        )}
      </ol>
      {/* the answers, oldest first, in a well indented to the question's text; the thread's order is the chain, so no
          "tin gốc" per answer (bare); one arriving slides in */}
      <Fold open={answers.length > 0}>
        <div className="border-t border-rule bg-paper-2/50 pb-1 pl-11">
          <p className="flex items-center gap-1.5 px-4 pt-2 text-xs font-medium text-ink-3 @xl:px-5">
            <CornerDownRight className="size-3.5" aria-hidden />{t("{n} trả lời", { n: answers.length })}
          </p>
          <AnimatePresence initial={false}>
            {answers.map((a, i) => {
              const top = i === 0 || answers[i - 1].message.sender_id !== a.message.sender_id; // a run of one sender: one name
              return (
                <motion.ol key={msgKey(a.message)} className="grid overflow-hidden" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }} transition={{ duration: still ? 0 : 0.2 }}>
                  {a.tag ? ( // a tag of yours inside the thread keeps its Xong (Xong marks it read)
                    <QuietDone value><MessageItem {...row(a.message, top, !a.seen)} tasks={tasks(a.message)} bare clamp={noop} /></QuietDone>
                  ) : <MessageItem {...row(a.message, top, !a.seen)} live liveReply bare clamp={noop} />}
                </motion.ol>
              );
            })}
          </AnimatePresence>
        </div>
      </Fold>
    </li>
  );
}

const noop = () => {};
