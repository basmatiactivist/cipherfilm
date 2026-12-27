package app.cipherfilm.cfnative

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.util.Size
import android.view.ViewGroup
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * The camera with a QR code reader, for connecting the phone to the web (mobile/src/app/pair.tsx). CameraX shows the
 * picture; ZXing reads the code from each frame's brightness, on the phone, offline: no Google Play services, no ML
 * Kit model to download, nothing leaves the phone. Nothing is recorded or kept: a frame is read and dropped. `onCode`
 * gets the text of each code it reads (the same text at most once a second); `active` false stops the camera.
 * The app asks for the camera permission before it shows this view (CAMERA, asked only here).
 *
 * The code is on a screen held right in front of the camera: frames are analysed at about 1280x720 at most, only
 * their central square is decoded (what the preview shows), and without ZXing's slow TRY_HARDER pass, so a frame
 * costs little and a crafted picture can't keep the reader busy for long.
 */
@SuppressLint("ViewConstructor")
class CfQrScanner(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  private val onCode by EventDispatcher()
  private val onError by EventDispatcher()
  private val preview = PreviewView(context).apply { scaleType = PreviewView.ScaleType.FILL_CENTER }
  private var provider: ProcessCameraProvider? = null
  private var analyzer: ExecutorService? = null
  private var active = true
  private var bound = false
  private var last = ""
  private var lastAt = 0L
  private val reader = QRCodeReader()
  private val hints = mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE))

  init {
    addView(preview, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
  }

  fun setActive(on: Boolean) {
    active = on
    if (on) start() else stop()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (active) start()
  }

  override fun onDetachedFromWindow() {
    stop()
    super.onDetachedFromWindow()
  }

  private fun start() {
    if (bound || !isAttachedToWindow) return
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
      onError(mapOf("why" to "permission"))
      return
    }
    val owner = appContext.currentActivity as? LifecycleOwner
    if (owner == null) {
      onError(mapOf("why" to "camera"))
      return
    }
    bound = true
    val future = ProcessCameraProvider.getInstance(context)
    future.addListener({
      try {
        val p = future.get()
        if (!bound) return@addListener // stopped meanwhile
        provider = p
        val pool = Executors.newSingleThreadExecutor()
        analyzer = pool
        val show = Preview.Builder().build().also { it.surfaceProvider = preview.surfaceProvider }
        val size = ResolutionSelector.Builder()
          .setResolutionStrategy(ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER))
          .build()
        val analysis = ImageAnalysis.Builder()
          .setResolutionSelector(size)
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
          .also { it.setAnalyzer(pool) { image -> read(image) } }
        p.unbindAll()
        p.bindToLifecycle(owner, CameraSelector.DEFAULT_BACK_CAMERA, show, analysis)
      } catch (e: Exception) {
        bound = false
        onError(mapOf("why" to "camera"))
      }
    }, ContextCompat.getMainExecutor(context))
  }

  private fun stop() {
    bound = false
    runCatching { provider?.unbindAll() }
    provider = null
    analyzer?.shutdown()
    analyzer = null
  }

  /** One frame: the central square of its luminance plane through ZXing's QR reader. The frame is closed at once,
   *  read or not. */
  private fun read(image: ImageProxy) {
    try {
      val plane = image.planes[0]
      val buf = plane.buffer
      val bytes = ByteArray(buf.remaining()).also { buf.get(it) }
      val side = minOf(image.width, image.height)
      val left = (image.width - side) / 2
      val top = (image.height - side) / 2
      val source = PlanarYUVLuminanceSource(bytes, plane.rowStride, image.height, left, top, side, side, false)
      val text = try {
        reader.decode(BinaryBitmap(HybridBinarizer(source)), hints).text
      } catch (_: NotFoundException) {
        null
      } catch (_: Exception) {
        null
      } finally {
        reader.reset()
      }
      if (text != null) {
        val now = System.currentTimeMillis()
        if (text != last || now - lastAt > 1000) {
          last = text
          lastAt = now
          post { if (bound) onCode(mapOf("text" to text)) }
        }
      }
    } finally {
      image.close()
    }
  }
}
