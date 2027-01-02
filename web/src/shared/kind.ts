// Photo, video or other, the same on both apps (web/src/media.ts, mobile/src: @shared/kind): at upload from the file,
// and for a listed item from its encrypted, authenticated metadata, never from the server's plain `kind`, which a
// malicious server could change. The mime type decides; the name only for the videos and HEIC photos that often come
// without one. Any other file without a mime type is "other" (a plain tile), not guessed from its name.
export const kindOf = (f: { mime: string; name: string }): "image" | "video" | "other" =>
  f.mime.startsWith("video/") || /\.(mp4|mov|m4v)$/i.test(f.name) ? "video"
    : f.mime.startsWith("image/") || /\.(heic|heif)$/i.test(f.name) ? "image" : "other";
