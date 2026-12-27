// What other parts of the app tell the partner catch-up (partnerCatchUp.ts), without loading it: a live update of the
// shares or the library (a pass a little later), and photos that just moved into the locked folder or the archive here
// (out of the partner share right away where its rows are known, else at the next pass). The catch-up registers
// itself when it is loaded (at unlock); before that these do nothing.
type Handlers = { ping: () => void; left: (ids: string[]) => void };
let handlers: Handlers | null = null;

export function onPartnerSignals(h: Handlers | null) { handlers = h; }
/** Something changed that the partner share may have to follow. */
export function partnerPing() { try { handlers?.ping(); } catch { /* the next trigger */ } }
/** These photos moved into the locked folder or the archive on this phone. */
export function partnerItemsLeft(ids: string[]) { if (ids.length) try { handlers?.left(ids); } catch { /* the next pass */ } }
