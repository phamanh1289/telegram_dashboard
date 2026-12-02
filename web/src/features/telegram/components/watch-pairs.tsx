"use client";

import { Check, RotateCcw } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { DeepPick } from "@/features/telegram/components/deep-think";
import { MessageItem } from "@/features/telegram/components/message-item";
import { QuietDone } from "@/features/telegram/components/message/row-actions";
import { Button } from "@/shared/components/ui/button";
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

/** A Lắng nghe card: one message of a tab's people (its tin gốc open under it) and the answers to it, nested. The edge
 *  holds ✓ (the whole card read / unread) and Đối chiếu when it is a pair; an open tag of yours keeps its own actions. */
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
  const deep = deepTarget(c);
  const row = (x: Message, top: boolean) => ({
    m: x, head: true, now, groupTitle: top ? head.chat_title : undefined, focused: focused === msgKey(x),
    isReplyTarget: replyTo === msgKey(x), onReply,
  });
  return (
    <li className="grid">
      <ol className="grid">
        {head.tag ? (
          <QuietDone value>{/* Xong without a reaction here: these tags rarely need one */}
            <MessageItem {...row(m, true)} tasks={tasks(m)} quoteOpen={isReply(m)} />
          </QuietDone>
        ) : (
          <MessageItem {...row(m, true)} live liveReply quoteOpen={isReply(m)}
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
      {/* the answers, oldest first, under a rule from the question; one arriving slides in */}
      <div className="ml-11 border-l-2 border-hl/30 @xl:ml-12">
        <AnimatePresence initial={false}>
          {answers.map((a) => (
            <motion.ol key={msgKey(a.message)} className="grid overflow-hidden" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }} transition={{ duration: still ? 0 : 0.2 }}>
              {a.tag ? ( // a tag of yours inside the thread keeps its Xong (Xong marks it read)
                <QuietDone value><MessageItem {...row(a.message, false)} tasks={tasks(a.message)} clamp={noop} /></QuietDone>
              ) : <MessageItem {...row(a.message, false)} live liveReply clamp={noop} />}
            </motion.ol>
          ))}
        </AnimatePresence>
      </div>
    </li>
  );
}

const noop = () => {};
