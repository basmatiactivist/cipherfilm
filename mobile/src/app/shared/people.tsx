import { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { Appbar, Button, Divider, List, Portal, RadioButton, Snackbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Dialog, Field, Problem, useAppTheme } from "../../ui";
import { Icon } from "../../icons";
import { text } from "../../tokens";
import { busyIcon, Loading } from "../../Loader";
import { t, tn } from "../../i18n";
import { refreshShares, shareItemsNow, useShares } from "../../sharesStore";
import { useAlbums, refreshAlbums } from "../../albumsStore";
import { useLibrary } from "../../libraryStore";
import { createShare, freshShare, invite, leave, lookupPerson, removeMember, setRole, ShareNeedsCheck, stopSharing, type Found, type MemberView, type Share } from "../../shares";
import { addRows } from "../../shareAdd";
import { rotate } from "../../sharesUpkeep";
import { VerifyButton } from "../../VerifyButton";
import { ShareAddDialog } from "../../ShareAddDialog";
import { LinkDialog, LinkRow } from "../../LinkDialog";
import { sharingAllowed } from "../../sigkey";
import { useSession } from "../../session";
import { isAlbumId } from "../../albums";
import { BlockDialog, ReportDialog, reportSentNote } from "../../SafetyDialogs";

type Who = { userId: string; email: string };

/** Who is in a shared album. The owner invites by e-mail, sets each member's role, removes members, makes and revokes
 *  links, stops sharing; a member sees the people and verifies their keys (Verify encryption). An album not shared yet starts here. */
export default function People() {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const { id: param } = useLocalSearchParams<{ id: string }>();
  const id = isAlbumId(param) ? param : "";
  const { me } = useSession();
  const { shares, loading, error } = useShares();
  const { albums } = useAlbums();
  const { items } = useLibrary();
  useEffect(() => { refreshShares().catch(() => {}); if (!albums) refreshAlbums(); }, []);
  const sh = shares?.find((s) => s.id === id);
  const album = albums?.find((a) => a.id === id);
  const owner = sh ? sh.state === "owner" : !!album;
  const allowed = sharingAllowed(me) && !sh?.frozen;
  const [note, setNote] = useState<string>();
  const [email, setEmail] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  // the invitation put aside while Verify encryption is open (Paper's dialog would cover it), back on return
  const [parked, setParked] = useState<Found | null>(null);
  useFocusEffect(useCallback(() => {
    if (!parked) return;
    const p = parked;
    setParked(null);
    lookupPerson(p.keys.email).then(setFound, () => setFound(p));
  }, [parked]));
  const [role, setRoleChoice] = useState<"view" | "add">("view");
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState<string>();
  const [member, setMember] = useState<MemberView | null>(null);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [linking, setLinking] = useState(false);
  const [checkOwner, setCheckOwner] = useState(false);
  const [blocking, setBlocking] = useState<Who | null>(null);
  const [reporting, setReporting] = useState<Who | null>(null);
  // just blocked from here: blocking takes no one out of the album; the owner can remove them, a member can leave
  const [afterBlock, setAfterBlock] = useState<Who | null>(null);
  const [removeFirst, setRemoveFirst] = useState(false);
  const albumItems = useMemo(() => {
    if (!album || !items) return [];
    const ids = new Set(album.itemIds);
    return items.filter((i) => ids.has(i.id));
  }, [album, items]);

  const task = async (name: string, f: () => Promise<string | void>) => {
    setBusy(name); setProblem(undefined);
    try { const m = await f(); if (m) setNote(m); await refreshShares(); }
    catch (e) { setProblem(e instanceof ShareNeedsCheck ? e.message : e instanceof Error ? e.message : t("That didn't work.")); }
    finally { setBusy(""); }
  };
  const look = () => task("look", async () => { setFound(await lookupPerson(email)); setRoleChoice("view"); });
  const doInvite = () => task("invite", async () => {
    await invite(id, found!, role);
    const who = found!.person.identity!.email;
    setFound(null); setEmail("");
    return t("Invited {email}.", { email: who });
  });

  if (!id || (shares && albums && !sh && !album)) {
    return <Shell title={t("People")}><Text variant="bodyMedium" style={{ padding: 16 }}>{t("This shared album isn't there anymore.")}</Text></Shell>;
  }
  if (!shares) return <Shell title={t("People")}>{error ? <Problem>{error}</Problem> : <Loading label={t("Loading…")} />}</Shell>;

  const others = sh ? sh.members : [];
  return (
    <Shell title={sh?.name || album?.name || t("People")}>
      <ScrollView contentContainerStyle={{ paddingBottom: inset.bottom + 32 }}>
        <View style={{ paddingHorizontal: 16 }}><Problem>{problem}</Problem></View>
        {!sh && owner ? (
          <View style={{ padding: 16, gap: 12 }}>
            <Text variant="bodyMedium">{t("Share this album with people on this server, or by link. Everyone in it sees the album's photos, end-to-end encrypted.")}</Text>
            {allowed
              ? <Button mode="contained" onPress={() => task("start", async () => setStarting(true))} disabled={!!busy} icon={busy === "start" ? busyIcon : undefined} style={{ alignSelf: "flex-start" }}>{t("Share album")}</Button>
              : <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant }}>{t("Sharing is turned off on this server.")}</Text>}
          </View>
        ) : null}
        {sh ? (
          <>
            <List.Subheader>{t("Owner")}</List.Subheader>
            <List.Item title={sh.state === "owner" ? t("You") : sh.ownerEmail} description={sh.problem === "owner_changed" ? t("Sharing key changed") : sh.state !== "owner" && sh.owner.compared ? t("Verified") : undefined}
              left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="user" color={th.colors.primary} /></View>}
              onPress={sh.state === "owner" ? undefined : () => setCheckOwner(true)} />
            <List.Subheader>{tn(others.length, "{n} member", "{n} members")}</List.Subheader>
            {others.map((m) => (
              <List.Item key={m.userId} title={m.userId === me?.user.id ? t("You") : m.email} description={memberLine(m)} descriptionNumberOfLines={2}
                left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name={m.status === "ok" ? "user" : "shield"} color={m.status === "ok" ? th.colors.primary : th.colors.error} /></View>}
                onPress={m.userId === me?.user.id ? undefined : () => setMember(m)} />
            ))}
            {sh.state === "owner" && allowed ? (
              <View style={{ paddingHorizontal: 16, paddingTop: 8, gap: 8 }}>
                <Field label={t("Invite by e-mail")} value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="off" onSubmitEditing={look} />
                <Button mode="outlined" onPress={look} disabled={!email.trim() || !!busy} icon={busy === "look" ? busyIcon : undefined} style={{ alignSelf: "flex-start" }}>{t("Invite")}</Button>
              </View>
            ) : null}
            {sh.state === "owner" && sh.kind === "album" ? (
              <>
                <Divider style={{ marginTop: 24 }} />
                <List.Subheader>{t("Links")}</List.Subheader>
                {sh.links.map((l) => <LinkRow key={l.id} share={sh} link={l} onNote={setNote} />)}
                {!sh.links.length ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, color: th.colors.onSurfaceVariant }}>{t("Anyone with a link can view the album's photos, without an account. Only you can make links.")}</Text> : null}
                {allowed ? <Button mode="text" icon="plus" onPress={() => setLinking(true)} style={{ alignSelf: "flex-start", marginLeft: 8, marginTop: 4 }}>{t("Make a link")}</Button> : null}
                {sh.needsRotation ? <Text variant="bodySmall" style={{ paddingHorizontal: 16, marginTop: 8, color: th.colors.onSurfaceVariant }}>{t("The album's key is being renewed for those who still have access.")}</Text> : null}
                <Divider style={{ marginTop: 24 }} />
                <List.Item title={t("Stop sharing")} titleStyle={{ color: th.colors.error }} description={t("Members and links lose the album. It stays yours, private.")} descriptionNumberOfLines={3}
                  left={() => <View style={{ justifyContent: "center", marginLeft: 16 }}><Icon name="slash" color={th.colors.error} /></View>} onPress={() => setStopping(true)} />
              </>
            ) : null}
          </>
        ) : null}
        {loading && !sh ? <Loading inline label={t("Loading…")} /> : null}
      </ScrollView>
      <Portal>
        {/* invite: who it is, Verify encryption, the role */}
        <Dialog visible={!!found} onDismiss={() => setFound(null)}>
          <Dialog.Title>{t("Invite {email}?", { email: found?.person.identity?.email ?? "" })}</Dialog.Title>
          <Dialog.ScrollArea style={{ paddingHorizontal: 24 }}>
            <ScrollView>
              {found ? <VerifyButton person={found.person} email={found.person.identity?.email ?? ""} beforeOpen={() => { setParked(found); setFound(null); }} /> : null}
              <RadioButton.Group onValueChange={(v) => setRoleChoice(v as "view" | "add")} value={role}>
                <RadioButton.Item label={t("Can view")} value="view" position="leading" labelStyle={{ textAlign: "left" }} />
                <RadioButton.Item label={t("Can view and add")} value="add" position="leading" labelStyle={{ textAlign: "left" }} />
              </RadioButton.Group>
            </ScrollView>
          </Dialog.ScrollArea>
          <Dialog.Actions>
            <Button onPress={() => setFound(null)}>{t("Cancel")}</Button>
            <Button onPress={doInvite} disabled={!!busy || found?.person.pin === "changed"} icon={busy === "invite" ? busyIcon : undefined}>{t("Invite")}</Button>
          </Dialog.Actions>
        </Dialog>
        {sh && member ? <MemberDialog sh={sh} m={member} onClose={() => { setMember(null); setRemoveFirst(false); }} run={task} busy={busy} removing={removeFirst}
          onBlock={() => { setMember(null); setBlocking(member); }} onReport={() => { setMember(null); setReporting(member); }} /> : null}
        {sh && checkOwner ? (
          <Dialog visible onDismiss={() => setCheckOwner(false)}>
            <Dialog.Title>{sh.ownerEmail}</Dialog.Title>
            <Dialog.Content>
              <VerifyButton person={sh.owner} email={sh.ownerEmail} beforeOpen={() => setCheckOwner(false)} onVerified={() => { refreshShares().catch(() => {}); }} />
              <PersonActions onBlock={() => { setCheckOwner(false); setBlocking({ userId: sh.ownerId, email: sh.ownerEmail }); }} onReport={() => { setCheckOwner(false); setReporting({ userId: sh.ownerId, email: sh.ownerEmail }); }} />
            </Dialog.Content>
            <Dialog.Actions><Button onPress={() => setCheckOwner(false)}>{t("Close")}</Button></Dialog.Actions>
          </Dialog>
        ) : null}
        {/* the share of an album not shared yet: its photos go in through the add dialog (places, originals) */}
        <ShareAddDialog visible={starting} share={null} items={albumItems} onDismiss={() => setStarting(false)}
          run={async (rows, places, progress) => {
            // made once: tried again after a failure, the share made then is used
            const made = await freshShare(id).catch(async () => { await createShare(id, "album", album!.name); return freshShare(id); });
            return addRows(made, rows, places, progress);
          }}
          onDone={() => { setStarting(false); refreshShares().catch(() => {}); setNote(t("The album is shared. Invite people or make a link.")); }} />
        {sh ? <LinkDialog visible={linking} onDismiss={() => setLinking(false)} albumShare={sh} onNote={setNote} /> : null}
        <BlockDialog person={blocking} onDismiss={() => setBlocking(null)}
          onBlocked={() => { const who = blocking!; setBlocking(null); setNote(t("Blocked {email}", { email: who.email })); setAfterBlock(who); }} />
        <ReportDialog person={reporting} shareId={sh?.id} onDismiss={() => setReporting(null)}
          onSent={(blocked) => { const who = reporting!; setReporting(null); setNote(reportSentNote(blocked, who.email)); if (blocked) setAfterBlock(who); }} />
        {sh && afterBlock && (sh.state !== "owner" || sh.members.some((m) => m.userId === afterBlock.userId && m.state !== "left")) ? (
          <AfterBlock sh={sh} who={afterBlock} myId={me?.user.id ?? ""} onClose={() => setAfterBlock(null)}
            onRemove={() => { const m = sh.members.find((x) => x.userId === afterBlock.userId); setAfterBlock(null); if (m) { setRemoveFirst(true); setMember(m); } }} />
        ) : null}
        <Dialog visible={stopping} onDismiss={() => setStopping(false)}>
          <Dialog.Title>{t("Stop sharing this album?")}</Dialog.Title>
          <Dialog.Content><Text variant="bodyMedium">{t("Members will lose this album. Their photos stay in their libraries. Links stop working.")}</Text></Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setStopping(false)}>{t("Cancel")}</Button>
            <Button textColor={th.colors.error} disabled={!!busy} icon={busy === "stop" ? busyIcon : undefined}
              onPress={() => task("stop", async () => { await stopSharing(id); setStopping(false); router.back(); })}>{t("Stop sharing")}</Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
      <Snackbar visible={!!note} onDismiss={() => setNote(undefined)} duration={5000}>{note}</Snackbar>
    </Shell>
  );
}

function memberLine(m: MemberView): string {
  const role = m.role === "add" ? t("Can view and add") : t("Can view");
  const state = m.state === "invited" ? t("Invited") : m.state === "left" ? t("Left") : t("Joined");
  const status = m.status === "unverified" ? t("Not verified") : m.person?.pin === "changed" ? t("Key changed") : m.person?.compared ? t("Verified") : "";
  return [state, role, status].filter(Boolean).join(" · ");
}

function MemberDialog({ sh, m, onClose, run, busy, removing: removeFirst, onBlock, onReport }: {
  sh: Share; m: MemberView; onClose: () => void; run: (name: string, f: () => Promise<string | void>) => Promise<void>; busy: string;
  /** open on the removal question (after blocking them) */
  removing?: boolean; onBlock: () => void; onReport: () => void;
}) {
  const th = useAppTheme();
  const owner = sh.state === "owner";
  const [removing, setRemoving] = useState(!!removeFirst);
  const theirs = (shareItemsNow(sh.id) ?? []).filter((i) => i.share?.addedBy === m.userId).length;
  // password links whose owner copy can't renew them (older ones): they stop at the new key
  const pwLinks = sh.links.filter((l) => l.hasPassword && l.ownerCopy.length < 130).length;
  return (
    <Dialog visible onDismiss={onClose}>
      <Dialog.Title>{m.email}</Dialog.Title>
      <Dialog.ScrollArea style={{ paddingHorizontal: 24 }}>
        <ScrollView>
          {removing ? (
            <Text variant="bodyMedium" style={{ marginVertical: 8 }}>
              {theirs ? tn(theirs, "{email}'s {n} photo will leave the album.", "{email}'s {n} photos will leave the album.", { email: m.email }) + " " : ""}
              {t("{email} keeps anything already downloaded.", { email: m.email })}
              {pwLinks ? " " + tn(pwLinks, "Your link with a password stops working: the album gets a new key.", "Your {n} links with a password stop working: the album gets a new key.") : ""}
            </Text>
          ) : (
            <>
              {m.person ? <VerifyButton person={m.person} email={m.email} beforeOpen={onClose} onVerified={() => { refreshShares().catch(() => {}); }} /> : null}
              {m.status === "unverified" ? <Problem>{t("This member's key isn't the one you signed for the album. Verify encryption with them, or remove them.")}</Problem> : null}
              {owner && m.state !== "left" ? (
                <RadioButton.Group onValueChange={(v) => run("role", async () => { await setRole(sh.id, m.userId, v as "view" | "add"); onClose(); return t("Role changed."); })} value={m.role}>
                  <RadioButton.Item label={t("Can view")} value="view" position="leading" labelStyle={{ textAlign: "left" }} disabled={!!busy} />
                  <RadioButton.Item label={t("Can view and add")} value="add" position="leading" labelStyle={{ textAlign: "left" }} disabled={!!busy} />
                </RadioButton.Group>
              ) : null}
              {m.state !== "invited" ? <PersonActions onBlock={onBlock} onReport={onReport} /> : null}
            </>
          )}
        </ScrollView>
      </Dialog.ScrollArea>
      <Dialog.Actions>
        <Button onPress={removing ? () => setRemoving(false) : onClose}>{removing ? t("Cancel") : t("Close")}</Button>
        {owner ? (
          <Button textColor={th.colors.error} disabled={!!busy} icon={busy === "remove" ? busyIcon : undefined}
            onPress={() => (removing ? run("remove", async () => {
              await removeMember(sh.id, m.userId);
              onClose();
              // the new key at once: the removed person had the old one (section 3.8); else at the next unlock
              await rotate(sh.id).catch(() => {});
              return t("Removed {email}.", { email: m.email });
            }) : setRemoving(true))}>{t("Remove")}</Button>
        ) : null}
      </Dialog.Actions>
    </Dialog>
  );
}

/** Block and Report… for another person in the album. */
function PersonActions({ onBlock, onReport }: { onBlock: () => void; onReport: () => void }) {
  const th = useAppTheme();
  return (
    <View style={{ flexDirection: "row", gap: 8, marginTop: 8, marginBottom: 4 }}>
      <Button mode="text" compact textColor={th.colors.error} onPress={onBlock}>{t("Block")}</Button>
      <Button mode="text" compact onPress={onReport}>{t("Report…")}</Button>
    </View>
  );
}

/** Right after blocking someone in this album: they stay in it. The owner can remove them; a member can leave. */
function AfterBlock({ sh, who, myId, onClose, onRemove }: { sh: Share; who: Who; myId: string; onClose: () => void; onRemove: () => void }) {
  const th = useAppTheme();
  const owner = sh.state === "owner";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ownCount = owner ? 0 : (shareItemsNow(sh.id) ?? []).filter((i) => i.share?.own).length;
  const doLeave = async () => {
    setBusy(true); setError(undefined);
    try { await leave(sh, myId); await refreshShares(); onClose(); router.dismissTo("/albums"); }
    catch (e) { setError(e instanceof Error ? e.message : t("That didn't work.")); } finally { setBusy(false); }
  };
  return (
    <Dialog visible onDismiss={busy ? undefined : onClose} dismissable={!busy}>
      <Dialog.Title>{t("Blocked {email}", { email: who.email })}</Dialog.Title>
      <Dialog.Content>
        <Problem>{error}</Problem>
        <Text variant="bodyMedium">{owner
          ? t("Blocking doesn't take {email} out of this album. Remove them to stop seeing what they add.", { email: who.email })
          : t("Blocking doesn't take {email} out of this album. Leave it to stop seeing what they add.", { email: who.email })}</Text>
        {!owner && ownCount ? <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 8 }}>{tn(ownCount, "Your {n} photo leaves the album with you. It stays in your library.", "Your {n} photos leave the album with you. They stay in your library.")}</Text> : null}
      </Dialog.Content>
      <Dialog.Actions>
        <Button onPress={onClose} disabled={busy}>{t("Close")}</Button>
        {owner
          ? <Button textColor={th.colors.error} onPress={onRemove}>{t("Remove from this album")}</Button>
          : <Button textColor={th.colors.error} onPress={doLeave} disabled={busy} icon={busy ? busyIcon : undefined}>{t("Leave this album")}</Button>}
      </Dialog.Actions>
    </Dialog>
  );
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  const th = useAppTheme();
  return (
    <View style={{ flex: 1, backgroundColor: th.colors.background }}>
      <Appbar.Header style={{ backgroundColor: th.colors.background }}>
        <Appbar.Action icon="back" accessibilityLabel={t("Back")} onPress={() => router.back()} />
        <Appbar.Content title={title} titleStyle={text.page} />
      </Appbar.Header>
      {children}
    </View>
  );
}
