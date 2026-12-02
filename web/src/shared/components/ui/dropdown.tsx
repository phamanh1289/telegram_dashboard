"use client";

import { Select } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import { useT } from "@/shared/lib/i18n";
import { cn } from "@/shared/lib/utils";

const DEFAULT = "\u0000default"; // Select reads "" as nothing chosen; "" (e.g. a CLI default) is a real choice here

/** The quiet pill a prompt box's pickers wear (model, project…): pass as `trigger`, or merge into a trigger's className. */
export const CHIP = "flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-full border border-transparent bg-paper-2 pr-1.5 pl-2.5 text-xs font-medium text-ink-2 transition-[background-color,color] duration-(--dur-micro) hover:bg-paper-3 hover:text-ink data-popup-open:bg-paper-3 data-popup-open:text-ink";

/** The popup and option look every pick list shares (also the sender picker's Combobox in Settings). */
export const POPUP = "max-h-(--available-height) min-w-(--anchor-width) origin-(--transform-origin) overflow-y-auto rounded-lg bg-cotton p-1 shadow-pop outline-none transition-[transform,opacity] duration-(--dur-short) ease-(--ease-out) data-ending-style:scale-95 data-ending-style:opacity-0 data-starting-style:scale-95 data-starting-style:opacity-0";
export const OPTION = "grid cursor-default grid-cols-[minmax(0,1fr)_1rem] items-center gap-3 rounded-md py-1.5 pr-2 pl-2.5 text-sm text-ink outline-none select-none data-highlighted:bg-paper-2";

/** `group`: a heading over a run of options sharing it (the trigger then reads "<group> · <label>"). */
export type DropdownOption = { value: string; label: string; hint?: string; group?: string };

const FIELD = "flex h-8 w-full min-w-0 items-center justify-between gap-1.5 rounded-[var(--radius-input)] border border-rule-2 bg-cotton pr-2 pl-2.5 text-xs font-medium text-ink transition-[background-color,border-color] duration-(--dur-micro) hover:bg-paper-2 data-popup-open:border-hl";
const FOCUS = "group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-focus)";
const enc = (v: string) => (v === "" ? DEFAULT : v);
const dec = (v: string) => (v === DEFAULT ? "" : v);

/** Options as Select items (encoded values, "<group> · <label>" for the trigger), split in runs of one group. */
function itemsOf(options: DropdownOption[]) {
  const items = options.map((o) => ({ ...o, value: enc(o.value), label: o.group ? `${o.group} · ${o.label}` : o.label, text: o.label }));
  const runs: (typeof items)[] = [];
  for (const o of items) {
    const run = runs.at(-1);
    if (run && run[0].group === o.group) run.push(o);
    else runs.push([o]);
  }
  return { items, runs };
}

/** The popup every pick list shares: options with a check on the chosen ones, a heading over each group's run. */
function Options({ runs }: { runs: ReturnType<typeof itemsOf>["runs"] }) {
  const item = (o: (typeof runs)[number][number]) => (
    <Select.Item key={o.value} value={o.value}
      className={OPTION}>
      <span className="grid">
        <Select.ItemText className="font-medium">{o.text}</Select.ItemText>
        {o.hint && <span className="text-xs whitespace-nowrap text-ink-3">{o.hint}</span>}
      </span>
      <Select.ItemIndicator><Check aria-hidden className="size-4 text-hl" /></Select.ItemIndicator>
    </Select.Item>
  );
  return (
    <Select.Portal>
      <Select.Positioner sideOffset={6} align="start" alignItemWithTrigger={false} className="z-50 outline-none">
        <Select.Popup className={POPUP}>
          {runs.map((run) => run[0].group
            ? <Select.Group key={run[0].group} className="not-first:mt-1 not-first:border-t not-first:border-rule not-first:pt-1">
                <Select.GroupLabel className="px-2.5 pt-1 pb-0.5 text-2xs font-bold text-ink-3">{run[0].group}</Select.GroupLabel>
                {run.map(item)}
              </Select.Group>
            : run.map(item))}
        </Select.Popup>
      </Select.Positioner>
    </Select.Portal>
  );
}

const Chevron = () => <Select.Icon><ChevronDown aria-hidden className="size-3.5 text-ink-3 transition-transform duration-(--dur-short) ease-(--ease-out) group-data-popup-open:rotate-180" /></Select.Icon>;

/** Compact select: the popup scales in from the trigger, the chosen item carries a check.
 *  `trigger`: replaces the field look of the trigger (e.g. a chip), keeping its focus ring; `style` goes on the trigger;
 *  `prefix`: shown before the value inside the trigger (a quiet field name). */
export function Dropdown({ label, value, onChange, options, className, trigger, style, prefix }: {
  label: string; value: string; onChange: (v: string) => void; options: DropdownOption[]; className?: string;
  trigger?: string; style?: React.CSSProperties; prefix?: React.ReactNode;
}) {
  const t = useT();
  const { items, runs } = itemsOf(options);
  return (
    <Select.Root items={items} value={enc(value)} onValueChange={(v) => v != null && onChange(dec(v))}>
      <Select.Trigger aria-label={label} style={style} className={cn(FOCUS, trigger ?? FIELD, className)}>
        {prefix
          ? <span className="flex min-w-0 items-center gap-1.5">{prefix}<Select.Value className="truncate" placeholder={t("Chọn")} /></span>
          : <Select.Value className="truncate" placeholder={t("Chọn")} />}
        <Chevron />
      </Select.Trigger>
      <Options runs={runs} />
    </Select.Root>
  );
}

/** Dropdown picking several (a filter): the "" option means all and clears the rest; none picked shows it checked.
 *  The trigger names the one picked, else `many(n)`. */
export function MultiDropdown({ label, values, onChange, options, className, many }: {
  label: string; values: string[]; onChange: (v: string[]) => void; options: DropdownOption[]; className?: string;
  many: (n: number) => React.ReactNode;
}) {
  const { items, runs } = itemsOf(options);
  const value = values.length ? values.map(enc) : [DEFAULT];
  return (
    <Select.Root multiple items={items} value={value}
      onValueChange={(vs) => onChange(vs.includes(DEFAULT) && !value.includes(DEFAULT) ? [] : vs.filter((v) => v !== DEFAULT).map(dec))}>
      <Select.Trigger aria-label={label} className={cn(FOCUS, FIELD, className)}>
        <Select.Value className="truncate">
          {(vs: string[]) => (vs.length === 1 ? items.find((o) => o.value === vs[0])?.label : many(vs.length))}
        </Select.Value>
        <Chevron />
      </Select.Trigger>
      <Options runs={runs} />
    </Select.Root>
  );
}
