// The viewer's motion photo (docs/MOTION.md), for the library's viewer and a share link's: the video plays once over
// the photo when it opens (muted; not with reduced motion or with "Play motion photos" off), and again on hover or
// with the Live button. The photo stays underneath; the video shows only while it plays.
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../icons";
import { reducedMotion, useMotionAutoplay } from "./setting";

export function MotionImage(p: {
  url: string; name: string;
  /** the linked video, as a URL to play (null: can't play here); `keep` registers what to let go of afterwards */
  load?: (keep: (release: () => void) => void) => Promise<string | null>;
  /** an older upload: looks into the photo's own file (costs a download), only after a moment or when asked */
  probe?: () => Promise<string | null>;
}) {
  const autoplay = useMotionAutoplay();
  const auto = autoplay && !reducedMotion();
  const [src, setSrc] = useState("");
  const [playing, setPlaying] = useState(false);
  const [askable, setAskable] = useState(false);
  const vid = useRef<HTMLVideoElement>(null);
  const wantPlay = useRef(auto);
  useEffect(() => {
    let alive = true;
    const release: (() => void)[] = [];
    (async () => {
      if (p.load) {
        const u = await p.load((r) => release.push(r));
        if (alive && u) setSrc(u);
      } else if (p.probe) {
        if (!auto) { setAskable(true); return; }
        await new Promise((r) => setTimeout(r, 800));
        if (!alive) return;
        const u = await p.probe();
        if (alive && u) setSrc(u);
      }
    })().catch(() => {});
    return () => { alive = false; release.forEach((r) => r()); };
  }, []);
  const play = () => {
    const v = vid.current;
    if (!v) {
      if (askable && p.probe) { wantPlay.current = true; setAskable(false); p.probe().then((u) => u && setSrc(u), () => {}); }
      return;
    }
    v.currentTime = 0;
    v.play().then(() => setPlaying(true), () => setPlaying(false));
  };
  return (
    <div class={"motion" + (playing ? " playing" : "")} onMouseEnter={() => { if (src && !playing) play(); }}>
      <img src={p.url} alt={p.name} draggable={false} />
      {src && <video ref={vid} src={src} muted playsInline preload="auto" aria-hidden="true" tabIndex={-1}
        onCanPlay={() => { if (wantPlay.current) { wantPlay.current = false; play(); } }}
        onEnded={() => setPlaying(false)} onError={() => { setSrc(""); setPlaying(false); }} />}
      {(src || askable) && (
        <button class="livebtn" aria-label="Play motion" title="Play motion" onClick={play}>
          <Icon name="live" size={16} />Live
        </button>
      )}
    </div>
  );
}
