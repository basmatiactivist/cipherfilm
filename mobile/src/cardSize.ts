// The size of a card in the memories row on Photos (MemoryRow.tsx): 3:4 portrait, about 40% of a phone's width,
// larger on a tablet up to a limit, never so small that the label doesn't fit.
export const CARD_MIN = 140;
export const CARD_MAX = 260;

export function cardSize(screenWidth: number): { width: number; height: number } {
  const width = Math.round(Math.min(CARD_MAX, Math.max(CARD_MIN, screenWidth * 0.4)));
  return { width, height: Math.round((width * 4) / 3) };
}
