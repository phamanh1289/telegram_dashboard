"use client";

import { ArrowDown } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Button } from "@/shared/components/ui/button";
import { Hint } from "@/shared/components/ui/hint";
import { useT } from "@/shared/lib/i18n";
import { POP, POP_FADE } from "@/shared/lib/motion";

/** "Xuống tin mới nhất": floats at the bottom right of a feed scrolled up more than a screen (`show`). Put it in a
 *  `relative` wrapper beside the scrolling box, not inside it (it would scroll away with the rows). */
export function JumpDown({ show, onClick }: { show: boolean; onClick: () => void }) {
  const t = useT();
  const still = useReducedMotion();
  return (
    <AnimatePresence>
      {show && (
        <motion.div key="jump" className="absolute right-4 bottom-4 z-10 origin-center" variants={still ? POP_FADE : POP}
          initial="shut" animate="open" exit="shut">
          <Hint side="bottom" text={t("Xuống tin mới nhất")}>
            <Button size="icon" variant="outline" aria-label={t("Xuống tin mới nhất")} className="rounded-full shadow-pop" onClick={onClick}>
              <ArrowDown />
            </Button>
          </Hint>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
