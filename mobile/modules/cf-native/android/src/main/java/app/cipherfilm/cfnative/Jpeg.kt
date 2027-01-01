package app.cipherfilm.cfnative

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import kotlin.math.max

/** Decodes a JPEG (`length` bytes from `offset`) at a power-of-two reduction that keeps its long side at least maxPx/2,
 *  upright as stored (search's models in Vision.kt, collages and animations in Create.kt). Null if it doesn't decode. */
internal fun decodeSampled(jpeg: ByteArray, offset: Int, length: Int, maxPx: Int): Bitmap? {
  val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeByteArray(jpeg, offset, length, bounds)
  if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
  var sample = 1
  while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxPx) sample *= 2
  return BitmapFactory.decodeByteArray(jpeg, offset, length, BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.ARGB_8888 })
}
