package app.cipherfilm.cfnative

import android.content.ContentUris
import android.content.Context
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.OpenableColumns
import androidx.exifinterface.media.ExifInterface
import expo.modules.kotlin.exception.CodedException
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.nio.ByteBuffer

/**
 * The phone's own files as the app reads them (CfNativeModule.kt hands JavaScript these): shared and picked photos and
 * videos in ranges, their size and name, what their EXIF or video metadata and the media library say, a small JPEG of
 * one, and which library entry is behind a URI. One per module: it keeps the originals it looked up.
 */
internal class PhoneFiles(private val context: () -> Context?) {
  private val resolver get() = context()!!.contentResolver

  fun stat(uri: String): Map<String, Any?> {
    val u = Uri.parse(uri)
    var name: String? = null; var size = -1L
    // the photo picker names a photo by its number ("812.jpg"): the library entry behind it has the real name
    val named = original(uri).takeIf { it != u && it.pathSegments.firstOrNull()?.startsWith("picker") != true } ?: u
    resolver.query(named, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use {
      if (it.moveToFirst()) {
        name = it.getString(0)
        if (!it.isNull(1)) size = it.getLong(1)
      }
    }
    if (size < 0) resolver.openAssetFileDescriptor(u, "r")?.use { size = it.length }
    return mapOf("name" to (name ?: u.lastPathSegment ?: "file"), "size" to size, "mime" to resolver.getType(u), "deletable" to (mediaUri(u) != null))
  }

  fun readRange(uri: String, offset: Long, length: Int): ByteArray =
    resolver.openFileDescriptor(original(uri), "r")!!.use { pfd ->
      FileInputStream(pfd.fileDescriptor).channel.use { ch ->
        ch.position(offset)
        val buf = ByteBuffer.allocate(length)
        while (buf.hasRemaining() && ch.read(buf) >= 0) { }
        if (buf.position() != length) throw CodedException("ERR_SHORT_READ", "the file is shorter than expected", null)
        buf.array()
      }
    }

  fun mediaInfo(uri: String, isVideo: Boolean): Map<String, Any?> {
    val u = original(uri)
    val out = mutableMapOf<String, Any?>()
    if (isVideo) {
      MediaMetadataRetriever().apply {
        try {
          setDataSource(context(), u)
          extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.let { out["duration"] = it / 1000.0 }
          val w = extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull()
          val h = extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull()
          val rot = extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
          if (w != null && h != null) { out["width"] = if (rot % 180 == 0) w else h; out["height"] = if (rot % 180 == 0) h else w }
          // the mvhd date as Android reads it ("20230501T123456.000Z"); which date counts is decided in
          // JavaScript, by the same rules as on the web (web/src/places/captureDate.ts)
          extractMetadata(MediaMetadataRetriever.METADATA_KEY_DATE)?.let { out["videoDate"] = it }
          // where it was filmed, as the video stores it ("+47.3769+008.5417/", ISO 6709)
          extractMetadata(MediaMetadataRetriever.METADATA_KEY_LOCATION)?.let { iso6709(it) }?.let { out["lat"] = it.first; out["lon"] = it.second }
        } catch (_: Exception) { } finally { release() }
      }
    } else {
      try {
        // through the file descriptor: HEIC needs to seek, which a plain stream may not allow
        resolver.openFileDescriptor(u, "r")?.use { pfd ->
          val x = ExifInterface(pfd.fileDescriptor)
          // the dates as written, with their offsets: which one counts is decided in JavaScript, by the same rules
          // as on the web (web/src/places/captureDate.ts); the names are exifr's, as there
          out["exif"] = mapOf(
            "DateTimeOriginal" to x.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL), "OffsetTimeOriginal" to x.getAttribute(ExifInterface.TAG_OFFSET_TIME_ORIGINAL),
            "CreateDate" to x.getAttribute(ExifInterface.TAG_DATETIME_DIGITIZED), "OffsetTimeDigitized" to x.getAttribute(ExifInterface.TAG_OFFSET_TIME_DIGITIZED),
            "ModifyDate" to x.getAttribute(ExifInterface.TAG_DATETIME), "OffsetTime" to x.getAttribute(ExifInterface.TAG_OFFSET_TIME),
          ).filterValues { it != null }
          x.getAttribute(ExifInterface.TAG_MAKE)?.let { out["make"] = it.trim() }
          x.getAttribute(ExifInterface.TAG_MODEL)?.let { out["model"] = it.trim() }
          x.latLong?.let { out["lat"] = it[0]; out["lon"] = it[1] }
        }
      } catch (_: Exception) { }
    }
    // what the phone's media library knows of the file, for one without a date of its own
    runCatching { phoneDates(Uri.parse(uri)) }.getOrNull()?.let { out["phone"] = it }
    return out
  }

  fun jpeg(uri: String, isVideo: Boolean, maxPx: Int, quality: Int): Map<String, Any>? {
    val u = Uri.parse(uri)
    val bmp: Bitmap? = try {
      if (isVideo) MediaMetadataRetriever().run {
        try {
          setDataSource(context(), u)
          if (Build.VERSION.SDK_INT >= 27) getScaledFrameAtTime(1_000_000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, maxPx, maxPx) else getFrameAtTime(1_000_000)
        } finally { release() }
      } else ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, original(uri))) { dec, info, _ ->
        val long = maxOf(info.size.width, info.size.height)
        if (long > maxPx) { val f = maxPx.toDouble() / long; dec.setTargetSize(maxOf(1, (info.size.width * f).toInt()), maxOf(1, (info.size.height * f).toInt())) }
        dec.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
      }
    } catch (_: Exception) { null }
    if (bmp == null) return null
    val long = maxOf(bmp.width, bmp.height)
    val scaled = if (long > maxPx) Bitmap.createScaledBitmap(bmp, maxOf(1, bmp.width * maxPx / long), maxOf(1, bmp.height * maxPx / long), true) else bmp
    val out = ByteArrayOutputStream()
    scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)
    return mapOf("bytes" to out.toByteArray(), "width" to bmp.width, "height" to bmp.height)
  }

  /**
   * The photo library entry behind a shared or picked URI, for removing it from the phone: the library's own URI, or the
   * library entry with the local photo picker's id. Only MediaStore's own URIs count; a library URI inside another
   * app's URI names something that app never gave us. Nothing is removed on this alone: Android's trash request shows
   * the person previews of exactly these photos and needs their OK.
   */
  fun mediaUri(u: Uri): Uri? {
    if (u.scheme != "content" || u.authority != MediaStore.AUTHORITY) return null
    val seg = u.pathSegments
    if (seg.firstOrNull()?.startsWith("picker") != true) {
      return u.takeIf { runCatching { ContentUris.parseId(it) }.isSuccess }
    }
    // content://media/picker[_get_content]/<user>/<provider>/media/<id>: only this user's photos on the phone itself
    // (the picker's cloud providers and other profiles number theirs differently)
    if (seg.size != 5 || seg[1] != (android.os.Process.myUid() / 100_000).toString() || seg[2] != PHOTO_PICKER || seg[3] != "media") return null
    val id = seg[4].toLongOrNull() ?: return null
    val video = resolver.getType(u)?.startsWith("video/") == true
    return ContentUris.withAppendedId((if (video) MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL) else MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL)), id)
  }

  fun locationAllowed(): Boolean {
    val ctx = context() ?: return false
    return Build.VERSION.SDK_INT < 29 || androidx.core.content.ContextCompat.checkSelfPermission(ctx, android.Manifest.permission.ACCESS_MEDIA_LOCATION) == android.content.pm.PackageManager.PERMISSION_GRANTED
  }

  // a photo's original as the app may read it, by the URI it was given; looked up once per URI
  private val originals = java.util.concurrent.ConcurrentHashMap<String, Uri>()

  /**
   * The file to read for a photo or video: from Android 10 the library hands out copies without the location unless the
   * app asks for the original (ACCESS_MEDIA_LOCATION), and the photo picker's copies lose it the same way. So, where
   * allowed: the library entry behind a picked photo, or the picked one itself, as the original. Otherwise the URI as
   * given. Original and copy have the same size; only the location differs.
   */
  private fun original(uri: String): Uri {
    originals[uri]?.let { return it }
    val u = Uri.parse(uri)
    if (Build.VERSION.SDK_INT < 29 || u.authority != MediaStore.AUTHORITY || u.getBooleanQueryParameter("requireOriginal", false) || !locationAllowed()) return u
    val tries = listOfNotNull(mediaUri(u)?.let { MediaStore.setRequireOriginal(it) }, MediaStore.setRequireOriginal(u))
    val found = tries.firstOrNull { c -> runCatching { resolver.openFileDescriptor(c, "r")?.use { true } ?: false }.getOrDefault(false) } ?: u
    if (originals.size > 2000) originals.clear()
    originals[uri] = found
    return found
  }

  // "+47.3769+008.5417/", "+47.3769+008.5417+408.000/": latitude and longitude in degrees; none for 0,0 or out of range
  private fun iso6709(v: String): Pair<Double, Double>? {
    val m = Regex("^([+-]\\d{1,2}(?:\\.\\d+)?)([+-]\\d{1,3}(?:\\.\\d+)?)").find(v.trim()) ?: return null
    val lat = m.groupValues[1].toDoubleOrNull() ?: return null
    val lon = m.groupValues[2].toDoubleOrNull() ?: return null
    if (lat !in -90.0..90.0 || lon !in -180.0..180.0 || (lat == 0.0 && lon == 0.0)) return null
    return lat to lon
  }

  /** Only the decrypted copies in the outbox (src/outbox.ts) ever leave the app, never another of its files. */
  fun outboxFile(path: String): File {
    val root = File(context()!!.cacheDir, "cf-out").canonicalFile
    val f = File(Uri.parse(path).path ?: "").canonicalFile
    if (!f.path.startsWith(root.path + File.separator)) throw CodedException("ERR_OUTBOX", "not a file prepared for sharing", null)
    return f
  }

  /** DATE_TAKEN, DATE_MODIFIED and DATE_ADDED (ms) of a file in the phone's media library (also one the photo picker
   *  handed out: its library entry, else the picker's own date taken), or a document's last change; only those that
   *  are set. Null when nothing says. */
  private fun phoneDates(u: Uri): Map<String, Double>? {
    if (u.scheme != "content") return null
    fun ask(of: Uri, cols: Array<String>, read: (android.database.Cursor) -> Map<String, Double>): Map<String, Double>? = runCatching {
      resolver.query(of, cols, null, null, null)?.use { c -> if (c.moveToFirst()) read(c).takeIf { it.isNotEmpty() } else null }
    }.getOrNull()
    fun at(c: android.database.Cursor, i: Int, scale: Double): Double? = if (c.isNull(i) || c.getLong(i) <= 0) null else c.getLong(i) * scale
    val library = arrayOf(MediaStore.MediaColumns.DATE_TAKEN, MediaStore.MediaColumns.DATE_MODIFIED, MediaStore.MediaColumns.DATE_ADDED)
    val fromLibrary: (android.database.Cursor) -> Map<String, Double> = { c ->
      // DATE_TAKEN is in ms, the other two in seconds
      listOfNotNull(at(c, 0, 1.0)?.let { "taken" to it }, at(c, 1, 1000.0)?.let { "modified" to it }, at(c, 2, 1000.0)?.let { "added" to it }).toMap()
    }
    mediaUri(u)?.let { m -> ask(m, library, fromLibrary)?.let { return it } }
    if (u.authority == MediaStore.AUTHORITY) {
      // the picker's copy without access to the library entry: the picker's own date taken ("datetaken")
      return ask(u, arrayOf(MediaStore.MediaColumns.DATE_TAKEN)) { c -> listOfNotNull(at(c, 0, 1.0)?.let { "taken" to it }).toMap() }
    }
    // a file shared from another app's or the Files app's provider: when it was last changed, if the provider says
    return ask(u, arrayOf(android.provider.DocumentsContract.Document.COLUMN_LAST_MODIFIED)) { c -> listOfNotNull(at(c, 0, 1.0)?.let { "modified" to it }).toMap() }
  }

  private companion object { const val PHOTO_PICKER = "com.android.providers.media.photopicker" }
}
