package app.cipherfilm.cfnative

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.io.FileOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Collages and animations made on the phone (docs/EDITING.md, "Collages and animations"). JavaScript decides everything
 * (the layout, which part of each photo shows: @edit/create); this only draws and encodes. The photos arrive as the
 * decrypted previews' JPEG bytes, one array with their lengths (never written to disk here); the result goes to the
 * file given (in the outbox, removed right after its upload, and with the outbox at every lock).
 *
 * The animation is H.264 in an MP4 through Android's own encoder (MediaCodec, MediaMuxer): no library. Each photo is one
 * frame, every frame a key frame, at the time it starts (a constant rate of 1000 / frameMs frames a second, so the last
 * frame lasts as long as the others); no audio, no location.
 */
internal object Create {
  /** Each photo's bytes, by the lengths given. */
  private fun split(blob: ByteArray, lengths: List<Int>): List<Pair<Int, Int>> {
    var o = 0
    return lengths.map { n ->
      require(n > 0 && o + n <= blob.size) { "bad lengths" }
      (o to n).also { o += n }
    }
  }

  /** A photo decoded at no more than about twice `needPx` on its longer side (a power-of-two step down). */
  private fun decode(blob: ByteArray, at: Pair<Int, Int>, needPx: Int): Bitmap {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(blob, at.first, at.second, bounds)
    var sample = 1
    val long = max(bounds.outWidth, bounds.outHeight)
    while (long / (sample * 2) >= needPx) sample *= 2
    val opts = BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.ARGB_8888 }
    return BitmapFactory.decodeByteArray(blob, at.first, at.second, opts) ?: throw IllegalArgumentException("A photo couldn't be decoded.")
  }

  /** The part of `bmp` given as fractions [x, y, w, h], in its pixels. */
  private fun part(bmp: Bitmap, f: List<Double>): Rect {
    val x = (f[0] * bmp.width).roundToInt().coerceIn(0, bmp.width - 1)
    val y = (f[1] * bmp.height).roundToInt().coerceIn(0, bmp.height - 1)
    val w = (f[2] * bmp.width).roundToInt().coerceIn(1, bmp.width - x)
    val h = (f[3] * bmp.height).roundToInt().coerceIn(1, bmp.height - y)
    return Rect(x, y, x + w, y + h)
  }

  private val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)
  private fun path(p: String) = if (p.startsWith("file://")) android.net.Uri.parse(p).path!! else p

  /** The collage as a JPEG: photo i's part src[i] (fractions) drawn into dst[i] (pixels), on a `paper` background. */
  fun collage(blob: ByteArray, lengths: List<Int>, src: List<List<Double>>, dst: List<List<Double>>, width: Int, height: Int, paper: Int, out: String, quality: Int): Map<String, Any> {
    require(width in 16..8192 && height in 16..8192) { "bad size" }
    require(src.size == lengths.size && dst.size == lengths.size && src.all { it.size == 4 } && dst.all { it.size == 4 }) { "bad cells" }
    val parts = split(blob, lengths)
    val canvasBmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    try {
      val canvas = Canvas(canvasBmp)
      canvas.drawColor(paper)
      for (i in parts.indices) {
        val d = dst[i]
        val f = src[i]
        // enough pixels for the cell, given how much of the photo shows in it
        val need = (max(d[2] / f[2].coerceAtLeast(0.01), d[3] / f[3].coerceAtLeast(0.01))).roundToInt().coerceIn(64, 8192)
        val bmp = decode(blob, parts[i], need)
        try {
          canvas.drawBitmap(bmp, part(bmp, f), RectF(d[0].toFloat(), d[1].toFloat(), (d[0] + d[2]).toFloat(), (d[1] + d[3]).toFloat()), paint)
        } finally { bmp.recycle() }
      }
      val file = File(path(out))
      FileOutputStream(file).use { canvasBmp.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(50, 100), it) }
      return mapOf("width" to width, "height" to height, "size" to file.length().toDouble())
    } finally { canvasBmp.recycle() }
  }

  /** The animation as an MP4: one frame per photo, its part src[i] (fractions) filling the width × height frame. */
  fun animation(blob: ByteArray, lengths: List<Int>, src: List<List<Double>>, width: Int, height: Int, frameMs: Int, bitRate: Int, out: String, onFrame: (Int) -> Unit): Map<String, Any> {
    require(width % 16 == 0 && height % 16 == 0 && width in 16..1920 && height in 16..1920) { "bad size" }
    require(frameMs in 40..10_000 && src.size == lengths.size && src.all { it.size == 4 }) { "bad frames" }
    val parts = split(blob, lengths)
    val fps = max(1, (1000.0 / frameMs).roundToInt())
    val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
      setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
      setInteger(MediaFormat.KEY_BIT_RATE, bitRate.coerceIn(200_000, 20_000_000))
      setInteger(MediaFormat.KEY_FRAME_RATE, fps)
      setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 0) // every frame a key frame: each is a new photo
    }
    val name = MediaCodecList(MediaCodecList.REGULAR_CODECS).findEncoderForFormat(format)
      ?: throw IllegalStateException("This phone can't make videos of this size.")
    val codec = MediaCodec.createByCodecName(name)
    val file = File(path(out))
    var muxer: MediaMuxer? = null
    var track = -1
    var started = false
    val info = MediaCodec.BufferInfo()
    val frameUs = frameMs * 1000L
    val frame = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val argb = IntArray(width * height)
    try {
      codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()
      muxer = MediaMuxer(file.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
      val drain = { untilEnd: Boolean ->
        var waits = 0
        while (true) {
          val idx = codec.dequeueOutputBuffer(info, if (untilEnd) 10_000 else 0)
          if (idx == MediaCodec.INFO_TRY_AGAIN_LATER) {
            if (!untilEnd) break
            check(++waits < 1000) { "The video encoder stopped answering." } // 10 s without a frame
            continue
          }
          if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            check(!started) { "format changed twice" }
            track = muxer!!.addTrack(codec.outputFormat)
            muxer!!.start()
            started = true
            continue
          }
          if (idx < 0) continue
          val buf = codec.getOutputBuffer(idx)!!
          if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) info.size = 0 // in the track's format already
          if (info.size > 0) {
            check(started) { "no format" }
            buf.position(info.offset); buf.limit(info.offset + info.size)
            muxer!!.writeSampleData(track, buf, info)
          }
          codec.releaseOutputBuffer(idx, false)
          if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        }
      }
      val canvas = Canvas(frame)
      for (i in 0..parts.size) {
        var inIdx: Int
        var tries = 0
        while (true) {
          inIdx = codec.dequeueInputBuffer(10_000)
          if (inIdx >= 0) break
          drain(false)
          check(++tries < 1000) { "The video encoder stopped answering." }
        }
        if (i == parts.size) {
          codec.queueInputBuffer(inIdx, 0, 0, i * frameUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
          break
        }
        val bmp = decode(blob, parts[i], max(width, height))
        try {
          canvas.drawColor(android.graphics.Color.WHITE)
          canvas.drawBitmap(bmp, part(bmp, src[i]), RectF(0f, 0f, width.toFloat(), height.toFloat()), paint)
        } finally { bmp.recycle() }
        frame.getPixels(argb, 0, width, 0, 0, width, height)
        val image = codec.getInputImage(inIdx) ?: throw IllegalStateException("The video encoder gave no picture to fill.")
        toYuv(argb, width, height, image)
        codec.queueInputBuffer(inIdx, 0, width * height * 3 / 2, i * frameUs, 0)
        onFrame(i + 1)
        drain(false)
      }
      drain(true)
      check(started) { "The video encoder gave no video." }
      muxer!!.stop()
      return mapOf("width" to width, "height" to height, "size" to file.length().toDouble())
    } catch (e: Exception) {
      file.delete()
      throw e
    } finally {
      frame.recycle()
      runCatching { codec.stop() }
      codec.release()
      runCatching { muxer?.release() }
    }
  }

  /** ARGB pixels into the encoder's YUV 4:2:0 picture (BT.601, limited range), by each plane's own strides. */
  private fun toYuv(argb: IntArray, w: Int, h: Int, image: android.media.Image) {
    val (yP, uP, vP) = image.planes
    val yb = yP.buffer; val ub = uP.buffer; val vb = vP.buffer
    val yRow = yP.rowStride; val yPix = yP.pixelStride
    val uRow = uP.rowStride; val uPix = uP.pixelStride
    val vRow = vP.rowStride; val vPix = vP.pixelStride
    for (y in 0 until h) {
      val row = y * w
      for (x in 0 until w) {
        val c = argb[row + x]
        val r = (c shr 16) and 255; val g = (c shr 8) and 255; val b = c and 255
        yb.put(y * yRow + x * yPix, (((66 * r + 129 * g + 25 * b + 128) shr 8) + 16).toByte())
        if (y and 1 == 0 && x and 1 == 0) {
          ub.put((y / 2) * uRow + (x / 2) * uPix, (((-38 * r - 74 * g + 112 * b + 128) shr 8) + 128).toByte())
          vb.put((y / 2) * vRow + (x / 2) * vPix, (((112 * r - 94 * g - 18 * b + 128) shr 8) + 128).toByte())
        }
      }
    }
  }
}
