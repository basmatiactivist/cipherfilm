// A video's playable address, the way the viewer gets it (lightbox.tsx) and the slideshow too (slideshow.tsx):
// streamed through the service worker where it can (player.ts, decrypted part by part in this browser), else
// decrypted whole into a blob when it isn't too large. Released when the item changes or the player goes.
import { useEffect, useState } from "preact/hooks";
import { fetchOriginal, type Item } from "./items";
import { BLOB_LIMIT, forgetStream, prepareStream, streamingAvailable } from "./player";
import { playMime } from "./sw-range";

export const TOO_LARGE = "This video is too large to play in this browser. Download the original to watch it.";
export const NOT_LOADED = "This video couldn't be loaded or verified. Try downloading the original.";

export function useVideoSrc(item: Item): { src: string; err: string; status: string; setErr: (e: string) => void } {
  const [src, setSrc] = useState("");
  const [err, setErr] = useState("");
  const [status, setStatus] = useState("Preparing video…");
  useEffect(() => {
    let alive = true;
    let blobUrl = "";
    setSrc(""); setErr(""); setStatus("Preparing video…");
    (async () => {
      try {
        if (await streamingAvailable()) {
          const u = await prepareStream(item);
          if (alive) setSrc(u);
        } else if (item.size <= BLOB_LIMIT) {
          setStatus("Decrypting video…");
          const b = await fetchOriginal(item);
          blobUrl = URL.createObjectURL(new Blob([b], { type: playMime(item.meta?.mime ?? "", item.meta?.name ?? "") }));
          if (alive) setSrc(blobUrl);
        } else if (alive) {
          setErr(TOO_LARGE);
        }
      } catch {
        if (alive) setErr(NOT_LOADED);
      }
    })();
    return () => { alive = false; forgetStream(item.id); if (blobUrl) URL.revokeObjectURL(blobUrl); };
  }, [item.id]);
  return { src, err, status, setErr };
}
