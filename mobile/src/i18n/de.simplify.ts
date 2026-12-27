// German for the simplified screens (one Share, one Add to album, one passkey page, shorter texts; see ../i18n.ts).
export const deSimplify: Record<string, string> = {
  // Add to album and Share (AlbumAdd.tsx, ShareFromViewer.tsx, Gallery.tsx, the viewer)
  "They're in “{name}” already.": "Sie sind schon in „{name}“.",
  "Make a link…": "Link erstellen…",
  "Viewable without an account, end-to-end encrypted.": "Ohne Konto ansehbar, Ende-zu-Ende-verschlüsselt.",
  "Copies that leave the app are not encrypted.": "Kopien, die die App verlassen, sind nicht verschlüsselt.",
  "Hidden from the grid and On this day, still in albums.": "Nicht mehr in der Übersicht und bei «An diesem Tag», weiterhin in Alben.",
  "Opens only with your fingerprint or screen lock.": "Öffnet sich nur mit Ihrem Fingerabdruck oder der Displaysperre.",
  "It skips the trash and is deleted from the server now, for good.": "Es kommt nicht in den Papierkorb, sondern wird jetzt endgültig vom Server gelöscht.",
  "They skip the trash and are deleted from the server now, for good.": "Sie kommen nicht in den Papierkorb, sondern werden jetzt endgültig vom Server gelöscht.",
  // the add and link dialogs (ShareAddDialog.tsx, LinkDialog.tsx)
  "Everyone in the album sees what you add.": "Alle im Album sehen, was Sie hinzufügen.",
  "Off: places stay private; photos that may hold one are shared as a smaller copy.": "Aus: Orte bleiben privat; Fotos, die einen enthalten könnten, werden als kleinere Kopie geteilt.",
  "{n} photo may hold a place in its file, so members get a smaller copy.": "{n} Foto könnte in seiner Datei einen Ort enthalten, daher erhalten Mitglieder eine kleinere Kopie.",
  "{n} photos may hold a place in their files, so members get smaller copies.": "{n} Fotos könnten in ihren Dateien einen Ort enthalten, daher erhalten Mitglieder kleinere Kopien.",
  "Its file may say where it was filmed. Off: left out.": "Seine Datei könnte verraten, wo es gefilmt wurde. Aus: wird weggelassen.",
  "Their files may say where they were filmed. Off: left out.": "Ihre Dateien könnten verraten, wo sie gefilmt wurden. Aus: werden weggelassen.",
  "Anyone with this link and its password can view the album; the server never sees its key.": "Wer diesen Link und sein Passwort hat, kann das Album ansehen; der Server sieht seinen Schlüssel nie.",
  "Anyone with this link can view the album; the server never sees its key.": "Wer diesen Link hat, kann das Album ansehen; der Server sieht seinen Schlüssel nie.",
  "Anyone with this link and its password can view this item; the server never sees its key.": "Wer diesen Link und sein Passwort hat, kann dieses Element ansehen; der Server sieht seinen Schlüssel nie.",
  "Anyone with this link and its password can view these {n} items; the server never sees its key.": "Wer diesen Link und sein Passwort hat, kann diese {n} Elemente ansehen; der Server sieht seinen Schlüssel nie.",
  "Anyone with this link can view this item; the server never sees its key.": "Wer diesen Link hat, kann dieses Element ansehen; der Server sieht seinen Schlüssel nie.",
  "Anyone with this link can view these {n} items; the server never sees its key.": "Wer diesen Link hat, kann diese {n} Elemente ansehen; der Server sieht seinen Schlüssel nie.",
  "Photos added later show too.": "Später hinzugefügte Fotos erscheinen auch.",
  "The link shows only this item.": "Der Link zeigt nur dieses Element.",
  "The link shows only these {n} items.": "Der Link zeigt nur diese {n} Elemente.",
  "Send it some other way than the link.": "Senden Sie es auf einem anderen Weg als den Link.",
  // a shared album and its Share screen (app/shared/[id].tsx, app/shared/people.tsx)
  "Members lose the album, links stop working; their photos stay theirs.": "Mitglieder verlieren das Album, Links funktionieren nicht mehr; ihre Fotos bleiben ihre.",
  "Your photos stay in Photos.": "Ihre Fotos bleiben in „Fotos“.",
  "Block or report…": "Blockieren oder melden…",
  "Everyone you invite or send a link sees the album's photos, end-to-end encrypted.": "Alle, die Sie einladen oder denen Sie einen Link senden, sehen die Fotos des Albums, Ende-zu-Ende-verschlüsselt.",
  "No links yet. Anyone with a link can view the album without an account.": "Noch keine Links. Wer einen Link hat, kann das Album ohne Konto ansehen.",
  // Administration (app/admin/index.tsx): the disk's free space only under Storage
  "Backup, version, and the default storage limit ({limit})": "Sicherung, Version und das Standard-Speicherlimit ({limit})",
  "Free disk space, what each account takes, and when each phone last uploaded": "Freier Speicherplatz, was jedes Konto belegt und wann jedes Handy zuletzt hochgeladen hat",
};
