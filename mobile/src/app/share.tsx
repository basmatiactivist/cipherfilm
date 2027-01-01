import { useEffect, useRef, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { Image } from "expo-image";
import { clearSharedPayloads, getSharedPayloads } from "expo-sharing";
import { Appbar, Button, ProgressBar, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { describe, fmtSize, shareSummary, type Shared } from "../upload";
import { useSession } from "../session";
import { galleryWhy } from "../freeSpaceOffer";
import { takePicked } from "../pending";
import { dismissUploads, jobProgress, removable, removeFromPhone, retryFailed, startUpload, stopUploads, useUploadJobs, viewUploads, type UploadFile } from "../uploadJobs";
import { Problem, useAppTheme } from "../ui";
import { Icon } from "../icons";
import { radius, text } from "../tokens";
import { Loader, Loading } from "../Loader";
import { locale, t, tn } from "../i18n";

/** Photos shared from another app: shown with the account they would go to, and once the person says so encrypted and
 *  uploaded (uploadJobs.ts), then (if they want) removed from the phone. Picked files (Upload in Photos) start at once.
 *  The uploads run outside this screen: In the background leaves it, and Photos shows how far they are
 *  (UploadLine.tsx), which opens this screen again (from=job). */
export default function ShareScreen() {
  const theme = useAppTheme();
  const inset = useSafeAreaInsets();
  const { phase, me } = useSession();
  // toShare: picked in a shared album ("Add photos › From this phone"): uploaded into the library, then offered there
  const { from, toShare } = useLocalSearchParams<{ from?: string; toShare?: string }>();
  const job = useUploadJobs();
  // a share from another app, before the person said Upload: nothing is sent yet
  const [asking, setAsking] = useState<Shared[] | null>(null);
  const [reading, setReading] = useState(from !== "job");
  const [problem, setProblem] = useState<string>();
  const [note, setNote] = useState<string>();
  const started = useRef(false);
  const shared = useRef<string[]>([]); // the share this screen shows, by its links

  // signed out or locked: sign in or unlock first, then come back here (the shared files wait)
  useEffect(() => {
    if (phase === "noServer") router.replace("/server");
    else if (phase === "signedOut") router.replace("/signin");
    else if (phase === "locked") router.replace({ pathname: "/unlock", params: { then: "share" } });
  }, [phase]);

  // while this screen shows the uploads, their finish is shown here (no dialog on top)
  useEffect(() => (asking || reading ? undefined : viewUploads()), [asking, reading]);

  useEffect(() => {
    if (phase !== "unlocked" || started.current || from === "job") return;
    let sources: { uri: string; hint?: Parameters<typeof describe>[1] }[];
    if (from === "picker") {
      sources = takePicked().map((uri) => ({ uri }));
    } else {
      // the raw share: the original content:// links. (Resolving them would copy every file, unencrypted, into the
      // app's cache, and lose the link that deleting from the phone needs.)
      sources = getSharedPayloads()
        .filter((p) => p.value && /^content:\/\//.test(p.value) && p.shareType !== "text" && p.shareType !== "url")
        .map((p) => ({ uri: p.value!, hint: { mime: p.mimeType } }));
      shared.current = sources.map((x) => x.uri);
    }
    if (!sources.length) {
      // after unlocking, with the share already handled: the uploads it started, if any
      if (from === "picker") router.back(); else setReading(false);
      return;
    }
    started.current = true;
    (async () => {
      try {
        const files = await Promise.all(sources.map((x) => describe(x.uri, x.hint)));
        // another app chose these: nothing is sent until the person has seen what and where, and taps Upload
        if (from === "picker") await startUpload(files, { toShare });
        else setAsking(files);
      } catch (e) {
        // usually the other app didn't pass on the permission to read the file (or the file is gone)
        // only the kind of error: its text can carry the file's address or name (no names in the system log)
        console.log("share: couldn't read", e instanceof Error ? e.name : typeof e);
        setProblem(t("Couldn't read what was shared. Share it again, or use Upload in Photos."));
      } finally {
        setReading(false);
      }
    })();
  }, [phase, from]);

  const upload = async () => {
    const files = asking ?? [];
    setAsking(null);
    await startUpload(files, { share: shared.current });
  };

  // while this screen reads what to upload, an earlier upload's finish isn't shown as if it were this one's
  const shown = asking || reading ? null : job;
  const running = !!shown?.running;
  const finished = !!shown?.finished;
  const all: UploadFile[] = asking ? asking.map((file) => ({ file, state: "queued", done: 0 })) : shown?.files ?? [];
  const done = all.filter((j) => j.state === "done");
  const failed = all.filter((j) => j.state === "error");
  const deletable = removable(shown);
  const progress = jobProgress(job);

  const remove = async () => setNote(await removeFromPhone());

  // only the share shown here, if it wasn't uploaded: one that arrived since (another app shared again) stays for
  // its own screen. (Once uploaded, the uploads forget it themselves.)
  const forgetShare = () => {
    if (from === "picker" || !shared.current.length) return;
    const now = getSharedPayloads().map((p) => p.value ?? "");
    if (now.length && now.every((u) => shared.current.includes(u))) clearSharedPayloads();
  };

  // a share opens on top of whatever was on screen: leaving leaves only the library, so Back then leaves the app
  const leave = () => {
    // back to the shared album, which offers what was uploaded (sharesStore.ts pending)
    if (toShare && router.canGoBack()) { router.back(); return; }
    if (router.canDismiss()) router.dismissAll();
    router.replace("/library");
  };
  // Cancel before Upload, Done after: nothing runs
  const close = () => {
    if (asking) forgetShare();
    if (finished) dismissUploads();
    leave();
  };
  const stop = () => { stopUploads(); leave(); };

  const title = problem ? t("Couldn't upload") : asking ? t("Upload to Cipherfilm?") : finished ? (failed.length ? t("Some didn't upload") : t("Uploaded")) : t("Uploading");
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
      <Appbar.Header style={{ backgroundColor: theme.colors.background }}>
        <Appbar.Action icon="x" accessibilityLabel={running ? t("In the background") : asking ? t("Cancel") : t("Close")} onPress={running ? leave : close} />
        <Appbar.Content title={title} titleStyle={text.page} />
      </Appbar.Header>
      <View style={st.summary}>
        <Problem>{problem}</Problem>
        {all.length ? (
          <>
            <Text variant="bodyLarge" style={{ marginBottom: 8 }}>
              {asking
                ? shareSummary(asking, me?.user.email ?? t("this account"))
                : finished
                ? (failed.length ? t("{done} of {n} uploaded, {failed} failed.", { done: done.length, n: all.length, failed: failed.length }) : t("{done} of {n} uploaded.", { done: done.length, n: all.length }))
                : tn(all.length, "Encrypting and uploading {n} file. You can use the app meanwhile.", "Encrypting and uploading {n} files. You can use the app meanwhile.")}
            </Text>
            {finished && deletable.length ? <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant, marginBottom: 8 }}>{galleryWhy()}</Text> : null}
            {running ? <ProgressBar progress={progress} color={theme.colors.primary} style={{ height: 5, borderRadius: 3, backgroundColor: theme.colors.outlineVariant }} /> : null}
          </>
        ) : reading ? (
          <Loading inline label={t("Reading shared files…")} style={st.wait} />
        ) : !problem ? (
          <Text variant="bodyLarge">{t("Nothing is uploading.")}</Text>
        ) : null}
      </View>
      <FlatList
        data={all}
        keyExtractor={(j) => j.file.uri}
        contentContainerStyle={{ paddingBottom: inset.bottom + 96 }}
        ItemSeparatorComponent={() => <View style={[st.rule, { backgroundColor: theme.colors.outlineVariant }]} />}
        renderItem={({ item: j }) => <Row job={j} asking={!!asking} />}
      />
      {asking ? (
        <View style={[st.actions, { paddingBottom: inset.bottom + 16, backgroundColor: theme.colors.background, borderTopColor: theme.colors.outlineVariant }]}>
          <Button mode="outlined" onPress={close} style={{ flex: 1 }} contentStyle={{ height: 48 }}>{t("Cancel")}</Button>
          <Button mode="contained" onPress={upload} style={{ flex: 1 }} contentStyle={{ height: 48 }}>{t("Upload")}</Button>
        </View>
      ) : running ? (
        <View style={[st.actions, { paddingBottom: inset.bottom + 16, backgroundColor: theme.colors.background, borderTopColor: theme.colors.outlineVariant }]}>
          <Button mode="outlined" onPress={stop} style={{ flex: 1 }} contentStyle={{ height: 48 }}>{t("Stop")}</Button>
          <Button mode="contained" onPress={leave} style={{ flex: 1 }} contentStyle={{ height: 48 }}>{t("In the background")}</Button>
        </View>
      ) : finished ? (
        <View style={[st.actions, { paddingBottom: inset.bottom + 16, backgroundColor: theme.colors.background, borderTopColor: theme.colors.outlineVariant }]}>
          {failed.length ? <Button mode="outlined" onPress={retryFailed} style={{ flex: 1 }} contentStyle={{ height: 48 }}>{t("Try again")}</Button> : null}
          {deletable.length ? <Button mode="outlined" onPress={remove} style={{ flex: 1 }} contentStyle={{ height: 48 }}>{t("Remove from phone")}</Button> : null}
          <Button mode="contained" onPress={close} style={{ flex: 1 }} contentStyle={{ height: 48 }}>{t("Done")}</Button>
        </View>
      ) : null}
      <Snackbar visible={!!note} onDismiss={() => setNote(undefined)} duration={4000} style={{ marginBottom: inset.bottom + 80 }}>{note}</Snackbar>
    </View>
  );
}

function Row({ job, asking }: { job: UploadFile; asking: boolean }) {
  const theme = useAppTheme();
  const { file, state } = job;
  const pct = file.size ? Math.round((job.done / file.size) * 100) : 0;
  return (
    <View style={st.row}>
      <View style={[st.thumb, { backgroundColor: theme.colors.surfaceVariant }]}>
        <Image source={{ uri: file.uri }} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="none" recyclingKey={file.uri} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text variant="bodyMedium" numberOfLines={1}>{file.name}</Text>
        <Text variant="bodySmall" style={{ color: state === "error" ? theme.colors.error : theme.colors.onSurfaceVariant }} numberOfLines={2}>
          {state === "error" ? job.error : state === "done" ? t("{size} · encrypted and uploaded", { size: fmtSize(file.size) }) : state === "working" ? t("{pct} % of {size}", { pct: pct.toLocaleString(locale()), size: fmtSize(file.size) }) : asking ? fmtSize(file.size) : t("{size} · waiting", { size: fmtSize(file.size) })}
        </Text>
      </View>
      <View style={st.state}>
        {state === "done" ? <Icon name="check" color={theme.colors.primary} /> : state === "working" ? <Loader /> : state === "error" ? <Icon name="x" color={theme.colors.error} /> : null}
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  summary: { paddingHorizontal: 16, paddingBottom: 16 },
  wait: { flexDirection: "row", alignItems: "center", paddingVertical: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 10, minHeight: 64 },
  thumb: { width: 48, height: 48, borderRadius: radius.tile, overflow: "hidden" },
  state: { width: 24, alignItems: "center" },
  rule: { height: StyleSheet.hairlineWidth, marginLeft: 76 },
  actions: { position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", gap: 12, paddingHorizontal: 16, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth },
});
