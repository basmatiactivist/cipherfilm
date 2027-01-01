// Photo, video or other: at upload from the file, and for a listed item from its encrypted, authenticated
// metadata (library.ts), never from the server's plain `kind`, which a malicious server could change.
// The same rule as the web app's (web/src/media.ts kindOf): the mime type decides; the name only for the videos and
// HEIC photos that often come without one. An item gets the same kind on both; any other file without a mime type is
// "other" (a plain tile), not guessed from its name.
export const kindOf = (f: { mime: string; name: string }): "image" | "video" | "other" =>
  f.mime.startsWith("video/") || /\.(mp4|mov|m4v)$/i.test(f.name) ? "video"
    : f.mime.startsWith("image/") || /\.(heic|heif)$/i.test(f.name) ? "image" : "other";
