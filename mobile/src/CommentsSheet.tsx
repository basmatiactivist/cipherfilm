// The comments of a shared album, or of one of its photos (comments.ts): a sheet with the list (who, when they wrote it,
// the text, or why it can't be shown), Delete and Report… per comment, and a field to write one. The text is only ever
// in memory.
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Button, IconButton, Menu, Modal, Portal, Text, TextInput } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MAX_COMMENT_CHARS, cleanCommentText } from "@crypto/comment";
import { Dialog, Problem, useAppTheme, useKeyboardHeight } from "./ui";
import { busyIcon, Loading } from "./Loader";
import { radius } from "./tokens";
import { locale, t, tn } from "./i18n";
import { useSession } from "./session";
import type { Share } from "./shares";
import {
  authorName, canDelete, canReport, deleteComment, openFor, markSeen, postComment, refreshComments, seenOf, useCommentsStore, type CommentView,
} from "./comments";
import { ReportDialog, reportSentNote } from "./SafetyDialogs";

const fmtWhen = (sec: number) => new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(sec * 1000));

/** The sheet with the comments on the album (itemId null) or on one photo. Opening the album's marks them seen. */
export function CommentsSheet({ share, itemId, visible, onClose }: { share: Share; itemId: string | null; visible: boolean; onClose: () => void }) {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const kb = useKeyboardHeight();
  const me = useSession().me?.user.id ?? "";
  const { entries } = useCommentsStore();
  const e = entries.get(share.id) ?? null;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [menu, setMenu] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<CommentView | null>(null);
  const [reporting, setReporting] = useState<CommentView | null>(null);
  // what was seen when the sheet opened: new comments by others on photos are counted for the album's sheet
  const seenAtOpen = useRef(0);

  useEffect(() => {
    if (!visible) return;
    seenAtOpen.current = seenOf(share.id);
    setError(undefined); setNote(undefined);
    refreshComments(share.id).catch(() => {});
  }, [visible, share.id]);
  useEffect(() => { if (visible) openFor(share.id).catch(() => {}); }, [visible, share]);
  // the album's comments open: everything up to the newest counts as seen
  useEffect(() => { if (visible && itemId === null && e?.views) markSeen(share.id); }, [visible, itemId, e?.views]);

  const views = e?.views ?? null;
  const list = (views ?? []).filter((v) => v.itemId === itemId);
  const newOnPhotos = itemId === null ? (views ?? []).filter((v) => v.itemId !== null && v.authorId !== me && v.createdAt > seenAtOpen.current).length : 0;
  const clean = cleanCommentText(draft);
  const chars = Array.from(draft.trim()).length;
  const left = MAX_COMMENT_CHARS - chars;
  const canWrite = !share.frozen && !share.problem && !!share.key;

  const send = async () => {
    if (!clean || busy) return;
    setBusy(true); setError(undefined);
    try { await postComment(share.id, itemId, draft); setDraft(""); }
    catch (x) { setError(x instanceof Error ? x.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const remove = async () => {
    const v = deleting;
    if (!v) return;
    setBusy(true); setError(undefined);
    try { await deleteComment(share.id, v.id); setDeleting(null); setNote(t("Comment deleted.")); }
    catch (x) { setDeleting(null); setError(x instanceof Error ? x.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  const who = (id: string) => authorName(id, me, share);

  return (
    <Portal>
      <Modal visible={visible} onDismiss={onClose} style={{ justifyContent: "flex-end" }}
        contentContainerStyle={[st.sheet, { backgroundColor: th.colors.background, paddingBottom: (kb || inset.bottom) + 16, maxHeight: "88%" }]}>
        <View style={st.head}>
          <Text variant="headlineSmall" accessibilityRole="header" style={{ flex: 1 }}>{itemId === null ? t("Comments on the album") : t("Comments")}</Text>
          <IconButton icon="x" size={22} accessibilityLabel={t("Close")} onPress={onClose} />
        </View>
        <Problem>{error ?? e?.error}</Problem>
        {note ? <Text variant="bodySmall" accessibilityLiveRegion="polite" style={{ color: th.colors.onSurfaceVariant, marginBottom: 8 }}>{note}</Text> : null}
        {newOnPhotos ? (
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginBottom: 8 }}>
            {tn(newOnPhotos, "{n} new comment on photos in this album.", "{n} new comments on photos in this album.")}
          </Text>
        ) : null}
        <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled">
          {!views ? (e?.loading || !e ? <Loading inline label={t("Loading comments…")} /> : null)
            : !list.length ? <Text variant="bodyMedium" style={{ color: th.colors.onSurfaceVariant, paddingVertical: 16 }}>{t("No comments yet.")}</Text>
            : list.map((v) => {
              const del = canDelete(v, me, share), rep = canReport(v, me);
              return (
                <View key={v.id} style={[st.row, { borderBottomColor: th.colors.outlineVariant }]}>
                  <View style={{ flex: 1 }}>
                    <Text variant="labelMedium" numberOfLines={1}>{who(v.authorId)}
                      <Text variant="labelSmall" style={{ color: th.colors.onSurfaceVariant }}>{"  ·  "}{fmtWhen(v.ts)}</Text>
                    </Text>
                    {v.status === "ok"
                      ? <Text variant="bodyMedium" selectable style={{ marginTop: 4 }}>{v.text}</Text>
                      : <Text variant="bodyMedium" style={{ marginTop: 4, color: th.colors.onSurfaceVariant, fontStyle: "italic" }}>
                        {v.status === "unreadable" ? t("Written before the album's key changed; it can't be read here.") : t("This comment couldn't be verified.")}
                      </Text>}
                  </View>
                  {del || rep ? (
                    <Menu visible={menu === v.id} onDismiss={() => setMenu(null)}
                      anchor={<IconButton icon="more" size={20} accessibilityLabel={t("Comment options")} onPress={() => setMenu(v.id)} />}>
                      {del ? <Menu.Item leadingIcon="trash" title={t("Delete")} onPress={() => { setMenu(null); setDeleting(v); }} /> : null}
                      {rep ? <Menu.Item leadingIcon="flag" title={t("Report…")} onPress={() => { setMenu(null); setReporting(v); }} /> : null}
                    </Menu>
                  ) : null}
                </View>
              );
            })}
        </ScrollView>
        {canWrite ? (
          <View style={st.composer}>
            <TextInput mode="outlined" value={draft} onChangeText={setDraft} placeholder={t("Write a comment")} accessibilityLabel={t("Write a comment")}
              multiline maxLength={4 * MAX_COMMENT_CHARS} style={{ flex: 1, maxHeight: 140 }} outlineStyle={{ borderRadius: radius.control }} disabled={busy} />
            <Button mode="contained" onPress={send} disabled={!clean || busy} icon={busy ? busyIcon : undefined} style={{ marginLeft: 8, alignSelf: "flex-end", marginBottom: 6 }}>{t("Send")}</Button>
          </View>
        ) : share.frozen ? (
          <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 12 }}>{t("Sharing is turned off on this server. Comments can't be added now.")}</Text>
        ) : null}
        {canWrite && left < 100 ? (
          <Text variant="labelSmall" style={{ color: left < 0 ? th.colors.error : th.colors.onSurfaceVariant, marginTop: 4 }}>
            {left < 0 ? t("A comment has 1 to 1,000 characters, without special control characters.") : tn(left, "{n} character left", "{n} characters left")}
          </Text>
        ) : null}
        <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 8 }}>{t("Everyone in this album can read the comments. They are end-to-end encrypted: the server can't read them.")}</Text>
      </Modal>
      <Dialog visible={!!deleting} onDismiss={busy ? undefined : () => setDeleting(null)} dismissable={!busy}>
        <Dialog.Title>{t("Delete this comment?")}</Dialog.Title>
        <Dialog.Content><Text variant="bodyMedium">{t("It is deleted for everyone in this album.")}</Text></Dialog.Content>
        <Dialog.Actions>
          <Button onPress={() => setDeleting(null)} disabled={busy}>{t("Cancel")}</Button>
          <Button textColor={th.colors.error} onPress={remove} disabled={busy} icon={busy ? busyIcon : undefined}>{t("Delete")}</Button>
        </Dialog.Actions>
      </Dialog>
      <ReportDialog person={reporting ? { userId: reporting.authorId, email: who(reporting.authorId) } : null} shareId={share.id} commentId={reporting?.id}
        onDismiss={() => setReporting(null)}
        onSent={(blocked) => {
          const email = reporting ? who(reporting.authorId) : "";
          setReporting(null);
          setNote(reportSentNote(blocked, email));
          if (blocked) refreshComments(share.id).catch(() => {});
        }} />
    </Portal>
  );
}

/** A comments button with what is new: the count of others' comments since the album's comments were last opened. */
export function CommentsBadge({ count, color, background }: { count: number; color: string; background: string }) {
  if (!count) return null;
  return (
    <View pointerEvents="none" style={[st.badge, { backgroundColor: background }]}>
      <Text variant="labelSmall" style={{ color, fontSize: 10, lineHeight: 14 }}>{count > 99 ? "99+" : count.toLocaleString(locale())}</Text>
    </View>
  );
}

/** An app bar button for the album's comments, with the unread count. */
export function CommentsButton({ count, onPress }: { count: number; onPress: () => void }) {
  const th = useAppTheme();
  const label = count ? tn(count, "Comments, {n} new", "Comments, {n} new") : t("Comments");
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} style={st.appbarButton}>
      <IconButton icon="comment" size={24} onPress={onPress} accessible={false} importantForAccessibility="no" style={{ margin: 0 }} />
      <CommentsBadge count={count} color={th.colors.onPrimary} background={th.colors.primary} />
    </Pressable>
  );
}

const st = StyleSheet.create({
  sheet: { marginTop: "auto", borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingHorizontal: 20, paddingTop: 12 },
  head: { flexDirection: "row", alignItems: "center", marginBottom: 4 },
  row: { flexDirection: "row", alignItems: "flex-start", paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  composer: { flexDirection: "row", alignItems: "flex-end", marginTop: 12 },
  badge: { position: "absolute", top: 6, right: 4, minWidth: 16, height: 16, borderRadius: 8, paddingHorizontal: 4, alignItems: "center", justifyContent: "center" },
  appbarButton: { width: 48, height: 48, alignItems: "center", justifyContent: "center" },
});
