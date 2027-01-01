// The photo viewer's details sheet (app/photo/[id].tsx): what the encrypted metadata says, who is in the photo, and
// where it was taken.
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, useColorScheme, View } from "react-native";
import { router } from "expo-router";
import { Image } from "expo-image";
import { Button, Modal, Portal, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { when, type Item } from "../library";
import { normEdit } from "@edit/edit";
import { asLocked } from "@edit/folders";
import { faceUri, facesIn, nameFace, type FaceInPhoto } from "../search/people";
import { NameDialog } from "../app/albums";
import { photoText, searchReady } from "../search/engine";
import { Icon } from "../icons";
import { leaving } from "../outbox";
import { shareById } from "../sharesStore";
import { useAppTheme } from "../ui";
import { locale, t } from "../i18n";
import { Camera, Map as MapView, ViewAnnotation } from "@maplibre/maplibre-react-native";
import { coords, placeName } from "../places";
import { useSession } from "../session";
import { mapCacheReady, useMapOn } from "../mapConsent";

const fmtWhen = (ms: number) => new Intl.DateTimeFormat(locale(), { dateStyle: "full", timeStyle: "short" }).format(new Date(ms));
const one = (n: number) => n.toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtSize = (n: number) => (n >= 1e9 ? `${one(n / 1e9)} GB` : n >= 1e6 ? `${one(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3)).toLocaleString(locale())} KB`);

export function Info({ item, visible, onClose, onOriginal }: { item: Item; visible: boolean; onClose: () => void; onOriginal: (how: "share" | "save") => void }) {
  const th = useAppTheme();
  const inset = useSafeAreaInsets();
  const m = item.meta;
  const [place, setPlace] = useState("");
  useEffect(() => { setPlace(""); if (visible) placeName(item).then(setPlace, () => {}); }, [item.id, visible, m?.gps?.lat, m?.gps?.lon]);
  const at = coords(item);
  const rows: [string, string | undefined][] = [
    [t("Taken"), fmtWhen(when(item))],
    [t("File"), m?.name],
    [t("Size"), fmtSize(item.size) + (m?.width && m?.height ? ` · ${m.width} × ${m.height}` : "")],
    [t("Camera"), [m?.make, m?.model].filter(Boolean).join(" ") || undefined],
    [t("Place"), m?.gps ? `${place ? place + "\n" : ""}${m.gps.lat.toFixed(4)}, ${m.gps.lon.toFixed(4)}` : undefined],
    // the text search read in it (docs/SEARCH.md "Text in photos"), from the index in memory; long text cut short
    [t("Text"), (() => { const x = item.share ? "" : photoText(item.id); return x.length > 300 ? x.slice(0, 300) + "…" : x || undefined; })()],
  ];
  return (
    <Portal>
      <Modal visible={visible} onDismiss={onClose} contentContainerStyle={[st.sheet, { backgroundColor: th.colors.background, paddingBottom: inset.bottom + 24 }]} style={{ justifyContent: "flex-end" }}>
        <Text variant="headlineSmall" style={{ marginBottom: 16 }}>{t("Details")}</Text>
        {rows.filter(([, v]) => v).map(([k, v]) => (
          <View key={k} style={st.row}>
            <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{k}</Text>
            <Text variant="bodyMedium" style={{ flex: 1 }} selectable>{v}</Text>
          </View>
        ))}
        {item.share ? (
          <View style={st.row}>
            <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{t("Shared")}</Text>
            <Text variant="bodyMedium" style={{ flex: 1 }}>
              {(item.share.own ? t("Added by you.") : t("Added by {email}.", { email: shareById(item.share.id)?.members.find((m) => m.userId === item.share!.addedBy)?.email || shareById(item.share.id)?.ownerEmail || t("someone") }))
                + (item.share.orig || item.share.own ? "" : " " + t("Shared without its original file: this is a smaller copy."))}
            </Text>
          </View>
        ) : leaving(item) !== "original" ? (
          <View style={st.row}>
            <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{t("Edited")}</Text>
            <View style={{ flex: 1 }}>
              <Text variant="bodyMedium">{normEdit(m?.edit) ? t("Turned or cropped. The original is kept.") : t("Date or place changed. The original is kept.")}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", marginLeft: -12 }}>
                <Button mode="text" compact onPress={() => onOriginal("share")}>{t("Share original")}</Button>
                <Button mode="text" compact onPress={() => onOriginal("save")}>{t("Save original")}</Button>
              </View>
            </View>
          </View>
        ) : null}
        {visible && at ? <MiniMap lat={at.lat} lon={at.lon} /> : null}
        {visible && !asLocked(item) && !item.share ? <InPhoto item={item} onClose={onClose} /> : null}
        <Text variant="bodySmall" style={{ color: th.colors.onSurfaceVariant, marginTop: 12 }}>{item.share ? t("Everyone in this album can read these details. The server stores them encrypted.") : t("Only you can read these details. The server stores them encrypted.")}</Text>
      </Modal>
    </Portal>
  );
}

/** Who is in the photo: every face found in it, named or not (name one right here), and photos like it. */
function InPhoto({ item, onClose }: { item: Item; onClose: () => void }) {
  const th = useAppTheme();
  const [faces, setFaces] = useState<FaceInPhoto[]>([]);
  const [naming, setNaming] = useState<FaceInPhoto | null>(null);
  const [error, setError] = useState<string>();
  const load = () => facesIn(item.id).then(setFaces, () => {});
  useEffect(() => { load(); }, [item.id]);
  if (!searchReady()) return null;
  return (
    <View style={{ marginTop: 8 }}>
      {faces.length ? (
        <View style={st.row}>
          <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72, paddingTop: 10 }}>{t("People")}</Text>
          <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
            {faces.map((f) => <Face key={f.key} face={f} onPress={() => {
              const name = f.group?.person?.name;
              if (name && f.group) { onClose(); router.push({ pathname: "/person/[key]", params: { key: f.group.key } }); }
              else setNaming(f);
            }} />)}
          </View>
        </View>
      ) : null}
      {error ? <Text variant="bodySmall" style={{ color: th.colors.error }}>{error}</Text> : null}
      <Pressable onPress={() => { onClose(); router.push({ pathname: "/search", params: { similar: item.id } }); }} accessibilityRole="button" style={[st.row, { alignItems: "center" }]}>
        <Text variant="labelMedium" style={{ color: th.colors.onSurfaceVariant, width: 72 }}>{t("Search")}</Text>
        <Icon name="similar" size={20} color={th.colors.primary} />
        <Text variant="bodyMedium" style={{ color: th.colors.primary }}>{t("Photos like this one")}</Text>
      </Pressable>
      <NameDialog visible={!!naming} title={t("Who is this?")} action={t("Save")} initial="" onDismiss={() => setNaming(null)}
        onSubmit={async (n) => {
          const f = naming!;
          setNaming(null);
          try { await nameFace(f, n); setError(undefined); await load(); }
          catch (e) { setError(e instanceof Error ? t("Couldn't save the name: {why}", { why: e.message }) : t("Couldn't save the name.")); }
        }} />
    </View>
  );
}

function Face({ face, onPress }: { face: FaceInPhoto; onPress: () => void }) {
  const th = useAppTheme();
  const [uri, setUri] = useState<string | null>(null);
  useEffect(() => { let live = true; faceUri(face.cover).then((u) => live && setUri(u), () => {}); return () => { live = false; }; }, [face.key]);
  const name = face.group?.person?.name ?? "";
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={name || t("Someone not named yet: add a name")} style={{ alignItems: "center", width: 64 }}>
      <View style={{ width: 48, height: 48, borderRadius: 24, overflow: "hidden", backgroundColor: th.colors.surfaceVariant }}>
        {uri ? <Image source={{ uri }} style={{ width: 48, height: 48 }} cachePolicy="memory" /> : null}
      </View>
      <Text variant="labelSmall" numberOfLines={1} style={{ marginTop: 4, color: name ? th.colors.onSurface : th.colors.primary }}>{name || t("Add name")}</Text>
    </Pressable>
  );
}

/** The photo's spot at district level (not street level), only while its details are open: the base map's server
 *  learns the area of exactly the photos whose details someone looks at (docs/MAP.md). */
function MiniMap({ lat, lon }: { lat: number; lon: number }) {
  const th = useAppTheme();
  const scheme = useColorScheme();
  const on = useMapOn();
  const all = useSession().me?.map;
  const conf = on ? all : undefined; // nothing is loaded before the person turned the map on
  const [at, setAt] = useState(0);
  const [cacheOk, setCacheOk] = useState(false); // an earlier run's map cache is gone before the map shows
  useEffect(() => { if (conf) mapCacheReady().then(() => setCacheOk(true)); }, [!!conf]);
  // the map is off on this phone: the way to it (the question about it comes first)
  if (!conf && all) return <Button mode="text" compact onPress={() => router.replace("/map")} style={{ alignSelf: "flex-start", marginTop: 4 }}>{t("Show on the map")}</Button>;
  if (!conf || !cacheOk) return null;
  const styles = scheme === "dark" || th.dark ? conf.dark : conf.light;
  return (
    <View style={[st.minimap, { borderColor: th.colors.outlineVariant }]} accessible accessibilityLabel={t("Where this photo was taken")}>
      <MapView style={StyleSheet.absoluteFill} mapStyle={styles[at]} logo={false} compass={false} touchRotate={false} touchPitch={false}
        dragPan={false} touchZoom={false} doubleTapZoom={false} attribution attributionPosition={{ bottom: 4, right: 4 }}
        onDidFailLoadingMap={() => { if (at + 1 < styles.length) setAt(at + 1); }}>
        <Camera initialViewState={{ center: [lon, lat], zoom: 11 }} />
        <ViewAnnotation id="here" lngLat={[lon, lat]} anchor="center">
          <View style={[st.pin, { backgroundColor: th.colors.primary, borderColor: th.colors.surface }]} />
        </ViewAnnotation>
      </MapView>
    </View>
  );
}

const st = StyleSheet.create({
  sheet: { marginTop: "auto", borderTopLeftRadius: 16, borderTopRightRadius: 16, padding: 24 },
  row: { flexDirection: "row", gap: 12, paddingVertical: 8 },
  minimap: { height: 160, marginTop: 8, borderRadius: 12, borderWidth: 1, overflow: "hidden" },
  pin: { width: 18, height: 18, borderRadius: 9, borderWidth: 3 },
});
