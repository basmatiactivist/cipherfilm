// The selection in a grid: select mode, the picked photos, a range with shift and a day's heading, and what ends it.
import { useRef, useState } from "preact/hooks";
import { toggleGroup } from "../select";
import { Item } from "../items";
import { Mods } from "../grid";

/** listed: the photos on screen, in order; theirIds: a partner's photos, which are opened but never selected. */
export function useSelection({ listed, theirIds }: { listed: () => Item[]; theirIds: Set<string> }) {
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [picker, setPicker] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState<"selected" | "all" | null>(null);
  const lastSel = useRef<string | null>(null);
  const toggleOne = (id: string) => setSelected((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  // click toggles in select mode; shift-click selects a range; ctrl/cmd-click adds one and starts select mode
  const pick = (id: string, m?: Mods) => {
    if (theirIds.has(id)) return; // a partner's photo in the timeline: only opened, never selected (partner.ts)
    const list = listed().filter((i) => !i.theirs).map((i) => i.id);
    setSelectMode(true);
    if (m?.range && lastSel.current && list.includes(lastSel.current) && list.includes(id)) {
      const a = list.indexOf(lastSel.current), b = list.indexOf(id);
      setSelected((s) => { const n = new Set(s); for (const x of list.slice(Math.min(a, b), Math.max(a, b) + 1)) n.add(x); return n; });
    } else if (selected.size === 1 && selected.has(id)) {
      // the last one deselected: select mode ends, as it began with the first one
      setSelected(new Set()); setSelectMode(false); setPicker(false); setConfirmPurge(null);
    } else toggleOne(id);
    lastSel.current = id;
  };
  /** A day's heading check: the whole day, or none of it when all of it was selected. */
  const pickDay = (ids: string[]) => {
    const next = toggleGroup(selected, ids.filter((id) => !theirIds.has(id)));
    setSelected(next);
    setSelectMode(next.size > 0 || selectMode);
    if (!next.size) { setSelectMode(false); setPicker(false); setConfirmPurge(null); }
    lastSel.current = ids[ids.length - 1] ?? lastSel.current;
  };
  const rangeFrom = () => lastSel.current;
  const endSelect = () => { setSelectMode(false); setSelected(new Set()); setPicker(false); setConfirmPurge(null); };
  const selectAll = () => { setSelectMode(true); setSelected(new Set(listed().filter((i) => !i.theirs).map((i) => i.id))); };
  return { selectMode, setSelectMode, selected, setSelected, picker, setPicker, confirmPurge, setConfirmPurge, pick, pickDay, rangeFrom, endSelect, selectAll };
}
