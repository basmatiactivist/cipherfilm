// "Add photos › From this phone" in a shared album: Android's photo picker, then the usual upload screen (into the
// library first, as any upload), then back in the album the add dialog for what was uploaded (sharesStore.ts pending).
import { router } from "expo-router";
import N from "../modules/cf-native/src/CfNativeModule";
import { away } from "./autolock";
import { askMediaLocation } from "./mediaAccess";
import { setPicked } from "./pending";

export async function pickToShare(shareId: string) {
  await askMediaLocation();
  const uris = await away(() => N.pickMedia());
  if (!uris.length) return;
  setPicked(uris);
  router.push({ pathname: "/share", params: { from: "picker", toShare: shareId } });
}
