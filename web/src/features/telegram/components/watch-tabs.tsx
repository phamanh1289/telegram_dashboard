"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import { POP, SenderPicker } from "@/features/telegram/components/tools-menu";
import { addWatchTab, removeWatchTab, type WatchTab } from "@/features/telegram/lib/watch";
import { ConfirmDialog } from "@/shared/components/ui/dialog";
import { Input } from "@/shared/components/ui/input";
import { errorText, type Member } from "@/shared/lib/api";
import { useT } from "@/shared/lib/i18n";
import { fold } from "@/shared/lib/utils";

const MAX_NAME = 60; // RuleRequest.group

/** Lắng nghe's +: a tab needs a name and at least one person; someone already in a tab is not offered (one person, one
 *  tab). Mounted while asked (and while it closes: `open` false, see useLinger); stays open on failure with the error. */
export function AddWatchTab({ open, tabs, onClose, onAdded }: {
  open: boolean; tabs: WatchTab[]; onClose: () => void; onAdded: (name: string) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [people, setPeople] = useState<Member[]>([]);
  const clean = name.trim();
  const twin = tabs.some((x) => fold(x.name) === fold(clean));
  const add = useMutation({
    mutationFn: () => addWatchTab(clean, people),
    onSuccess: () => { onAdded(clean); onClose(); },
    onSettled: () => Promise.all([["rules"], ["watch"]].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
  const taken = [...tabs.flatMap((x) => [...x.senders]), ...people.map((m) => m.user_id)];
  return (
    <ConfirmDialog open={open} onOpenChange={(o) => { if (!o) onClose(); }} tone="default" icon={Plus}
      title={t("Thêm tab lắng nghe")} confirmLabel={t("Tạo tab")} busy={add.isPending} disabled={!clean || twin || !people.length}
      description={t("Mọi tin những người này gửi trong các nhóm (kể cả không tag bạn) về tab này. Lấy cả tin cũ trong cùng khoảng ngày với Việc cần xử lý.")}
      error={add.isError && errorText(add.error, { watch_tab_exists: t("Đã có tab tên này") }, t("Không tạo được tab, thử lại"))} onConfirm={() => add.mutate()}>
      <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); if (clean && !twin && people.length) add.mutate(); }}>
        <label className="grid gap-1.5">
          <span className="text-xs font-medium text-ink-2">{t("Tên tab")}</span>
          <Input autoFocus value={name} maxLength={MAX_NAME} placeholder={t("Ví dụ Mobile")} aria-invalid={twin || undefined}
            onChange={(e) => setName(e.target.value)} />
          {twin && <span role="alert" className="text-xs text-error">{t("Đã có tab tên này")}</span>}
        </label>
        <div className="grid gap-1.5">
          <span className="text-xs font-medium text-ink-2">{t("Người lắng nghe")}</span>
          <ul className="flex flex-wrap items-center gap-1.5">
            <AnimatePresence initial={false} mode="popLayout">
              {people.map((m) => (
                <motion.li key={m.user_id} layout {...POP} className="flex h-7 max-w-full min-w-0 items-center gap-1 rounded-full bg-signal-wash pr-0.5 pl-2.5 text-xs font-medium text-ink">
                  <span className="truncate">{m.name}</span>
                  <button type="button" aria-label={t("Xóa {name}", { name: m.name })} onClick={() => setPeople((p) => p.filter((x) => x.user_id !== m.user_id))}
                    className="grid size-6 shrink-0 place-items-center rounded-full text-signal-2 transition-colors duration-(--dur-micro) hover:bg-cotton/70 focus-visible:outline-2 focus-visible:outline-(--color-focus)">
                    <X className="size-3.5" aria-hidden />
                  </button>
                </motion.li>
              ))}
              <motion.li key="add" layout="position" className="flex">
                <SenderPicker taken={taken} label={t("Thêm người cần lắng nghe")} pick={async (m) => setPeople((p) => [...p, m])} />
              </motion.li>
            </AnimatePresence>
          </ul>
        </div>
      </form>
    </ConfirmDialog>
  );
}

/** "Xóa tab …?": its people are no longer listened to; what they wrote stays kept (a re-add shows it again). */
export function RemoveWatchTab({ open, tab, onClose }: { open: boolean; tab: WatchTab; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeWatchTab(tab),
    onSuccess: onClose,
    onSettled: () => Promise.all([["rules"], ["watch"]].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
  return (
    <ConfirmDialog open={open} onOpenChange={(o) => { if (!o) onClose(); }} title={t("Xóa tab “{name}”?", { name: tab.name })} confirmLabel={t("Xóa tab")}
      description={t("Ngừng lắng nghe những người trong tab này. Tin đã lưu của họ vẫn giữ: thêm lại là hiện lại.")}
      items={tab.rules.map((r) => ({ id: String(r.id), label: r.label || `#${r.value}` }))} unit={t("người")}
      busy={remove.isPending} error={remove.isError && errorText(remove.error, {}, t("Không xóa được tab, thử lại"))} onConfirm={() => remove.mutate()} />
  );
}
