// Whether a video can play on this phone, and handing the native player what it needs to (CfVideoView reads through
// VaultDataSource): used by the viewer (app/photo/[id].tsx) and the slideshow (app/slideshow.tsx).
import N from "../modules/cf-native/src/CfNativeModule";
import { server } from "./api";
import type { Item } from "./library";

/** A video with its key and parts; a shared one only with its original (a member may have kept its file back) and
 *  only where the native side can read shared videos. */
export const playable = (item: Item): boolean =>
  item.kind === "video" && !!item.itemKey && item.segment_count > 0 && (!item.share || item.share.orig || item.share.own) && (!item.share || !!N.videoSourceShared);

/** Tells the native player where the video's encrypted parts are and its key; then a VideoView with its id plays it. */
export function prepareVideo(item: Item) {
  if (item.share) N.videoSourceShared!(server(), item.share.id, item.id, item.itemKey!, item.size, item.segment_count);
  else N.videoSource(server(), item.id, item.itemKey!, item.size, item.segment_count);
}
