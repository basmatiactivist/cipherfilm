package app.cipherfilm.cfnative

import android.app.Activity
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Environment
import androidx.core.content.FileProvider
import java.io.File
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.view.HapticFeedbackConstants
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.withContext

/**
 * The app's one native bridge: bindings to libsodium with the same names and arguments as libsodium.js (so the app
 * runs the web client's crypto code unchanged), and the Android side of backup and uploads, search (vision, OCR, the
 * index), video, thumbnails, passkeys, notices and the phone's own files (shared files, EXIF, the picker, the trash).
 * The libsodium functions are in SodiumBindings.kt, the reading of the phone's files in PhoneFiles.kt. No cryptography
 * is implemented here; Sodium.kt maps libsodium's C functions.
 */
class CfNativeModule : Module() {
  private val resolver get() = appContext.reactContext!!.contentResolver
  private val phone = PhoneFiles { appContext.reactContext }
  private var pendingTrash: Promise? = null
  private var pendingPick: Promise? = null
  private var pendingShare: Promise? = null
  private var shared: List<Uri> = emptyList() // what the last share gave other apps access to
  /**
   * Reading the phone's photos (parts, thumbnails, EXIF, MediaStore queries) on threads of their own. Expo runs every
   * other AsyncFunction of every module on one thread, expo/fetch's request starts and response bodies included: there
   * two thumbnail decodes per file (a few hundred ms each for a phone camera's photo) held up the requests of all the
   * files under way, so three files at once went little faster than one. Four threads: at most four decodes in memory.
   */
  private val filePool = Executors.newFixedThreadPool(4)
  private val files = CoroutineScope(filePool.asCoroutineDispatcher() + SupervisorJob())

  /** Output sizes are checked before the buffer is made, instead of relying on libsodium refusing them afterwards. */

  override fun definition() = ModuleDefinition {
    Name("CfNative")

    Events("onModelProgress", "onShake", "onLockDue", "onCreateFrame")

    OnCreate {
      ScreenGuard.apply(appContext.currentActivity)
      Shake.onShake = { sendEvent("onShake", emptyMap<String, Any>()) }
      AutoLock.onDue = { why -> sendEvent("onLockDue", mapOf("why" to why)) }
    }
    OnActivityEntersForeground { ScreenGuard.apply(appContext.currentActivity); appContext.reactContext?.let { Shake.resume(it) } }
    OnActivityEntersBackground { CfVideoView.pauseAll(); Shake.pause() }
    OnDestroy { files.cancel(); filePool.shutdown() }

    // ---- shake to lock and close (Shake.kt) ----
    Function("shakeWatch") { on: Boolean -> appContext.reactContext?.let { Shake.want(it, on) }; Unit }
    /** Closes the app and takes it out of the recent apps (after the JavaScript side has locked and wiped). */
    Function("closeApp") {
      appContext.currentActivity?.let { a -> a.runOnUiThread { a.finishAndRemoveTask() } }
      Unit
    }

    // ---- screenshots and the recent-apps preview: blocked unless allowed in Account (ScreenGuard.kt) ----
    Function("screenshotsAllowed") { appContext.reactContext?.let { ScreenGuard.allowed(it) } ?: false }
    Function("allowScreenshots") { on: Boolean ->
      appContext.reactContext?.let { ScreenGuard.set(it, appContext.currentActivity, on) }
      Unit
    }

    // ---- country names in the app's language, for the place names on the device (src/places.ts) ----
    Function("countryNames") { codes: List<String>, lang: String ->
      val inLang = java.util.Locale.Builder().setLanguage(lang).build()
      codes.filter { it.matches(Regex("^[A-Z]{2}$")) }.associateWith { java.util.Locale.Builder().setRegion(it).build().getDisplayCountry(inLang) }
        .filterValues { it.isNotBlank() }
    }

    /** The app's language as the configuration has it now (per-app language or the phone's), read at each call: the
     *  activity isn't recreated when it changes (withConfigChanges.js), so the JavaScript side asks again (i18n.ts). */
    Function("appLocale") {
      val ctx = appContext.currentActivity ?: appContext.reactContext
      ctx?.resources?.configuration?.locales?.takeIf { !it.isEmpty }?.get(0)?.toLanguageTag()
    }

    // ---- automatic lock (AutoLock.kt) ----
    Function("lockAfter") { ms: Double -> AutoLock.schedule(ms.toLong()) }
    Function("lockCancel") { AutoLock.cancel() }
    Function("watchScreen") { on: Boolean -> appContext.reactContext?.let { AutoLock.watchScreen(it, on) }; Unit }

    // ---- automatic backup (BackupNative.kt) ----
    Function("backupState") { BackupNative.state(appContext.reactContext!!) }
    AsyncFunction("mediaFolders") { BackupNative.folders(appContext.reactContext!!) }.runOnQueue(files)
    AsyncFunction("folderMedia") { bucket: String, afterId: Double, limit: Int -> BackupNative.media(appContext.reactContext!!, bucket, afterId.toLong(), limit) }.runOnQueue(files)
    AsyncFunction("countFolderAfter") { bucket: String, afterId: Double -> BackupNative.countAfter(appContext.reactContext!!, bucket, afterId.toLong()) }.runOnQueue(files)
    Function("askBatteryExemption") { BackupNative.askBatteryExemption(appContext.reactContext!!) }
    Function("openAppSettings") { BackupNative.openAppSettings(appContext.reactContext!!) }
    Function("backupNotify") { title: String, text: String, progress: Double, ongoing: Boolean -> BackupNative.notify(appContext.reactContext!!, title, text, progress, ongoing) }
    Function("backupNotifyCancel") { BackupNative.cancel(appContext.reactContext!!) }
    // ---- account notices as notifications (Notices.kt, src/noticeCheck.ts) ----
    Function("noticesAllowed") { Notices.allowed(appContext.reactContext!!) }
    Function("noticeShow") { id: Int, title: String, text: String, publicTitle: String -> Notices.show(appContext.reactContext!!, id, title, text, publicTitle) }
    Function("noticeCancel") { id: Int -> Notices.cancel(appContext.reactContext!!, id) }
    Function("noticeCancelAll") { Notices.cancelAll(appContext.reactContext!!) }
    // ---- custom reviews: "A review is ready" (Notices.kt, src/reviewSchedule.ts) ----
    Function("reviewShow") { title: String, text: String, publicTitle: String -> Notices.showReview(appContext.reactContext!!, title, text, publicTitle) }
    Function("reviewCancel") { Notices.cancelReview(appContext.reactContext!!) }
    Function("keepRunning") { holder: String, title: String, text: String ->
      JsTimers.keep(appContext.reactContext, holder) // also when Android refuses the service: the run still needs timers
      TransferService.hold(appContext.reactContext!!, holder, title, text)
    }
    Function("letGo") { holder: String ->
      JsTimers.release(appContext.reactContext, holder)
      TransferService.release(appContext.reactContext!!, holder)
    }
    Function("keepRunningLost") { TransferService.lost() }
    // the installed version, for Account › About
    Function("appVersion") {
      val ctx = appContext.reactContext!!
      val info = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
      mapOf("name" to (info.versionName ?: ""), "code" to (if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong()).toDouble())
    }
    Function("watchNewMedia") { on: Boolean, notRoaming: Boolean? -> NewMedia.watch(appContext.reactContext!!, on, notRoaming) }
    Function("retryBackupSoon") { minutes: Int -> NewMedia.retrySoon(appContext.reactContext!!, minutes.toLong().coerceIn(1, 60)) }
    Function("clearCookies") {
      android.webkit.CookieManager.getInstance().apply { removeAllCookies(null); flush() }
    }

    // ---- passkeys (Credential Manager) and secrets copied on purpose (Passkeys.kt) ----
    Function("passkeysSupported") { Passkeys.supported() }
    AsyncFunction("passkeyCreate") Coroutine { options: String -> Passkeys.create(appContext.currentActivity, options) }
    AsyncFunction("passkeyGet") Coroutine { options: String -> Passkeys.get(appContext.currentActivity, options) }
    Function("copySecret") { label: String, text: String ->
      appContext.reactContext?.let { SecretClip.copy(it.applicationContext, label, text) }
      Unit
    }

    // ---- search on the phone (Vision.kt, SearchIndex.kt, Models.kt) ----
    // the long ones run on their own threads (Lanes.kt), not on the one every module's AsyncFunctions share
    AsyncFunction("downloadModel") Coroutine { url: String, path: String, sha256: String, size: Double ->
      withContext(Lanes.files) {
        Models.download(url, File(path), sha256, size.toLong()) { done, total -> sendEvent("onModelProgress", mapOf("path" to path, "done" to done.toDouble(), "total" to total.toDouble())) }
      }
    }
    AsyncFunction("checkModel") Coroutine { path: String, sha256: String -> withContext(Lanes.files) { Models.check(File(path), sha256) } }
    AsyncFunction("visionOpen") Coroutine { dir: String, faces: Boolean, clip: String, indexes: Boolean ->
      withContext(Lanes.vision) { Vision.open(dir, faces, clip, indexes) }
    }
    // after the jobs already asked for (an analysis still running finishes first); doesn't wait for them
    Function("visionClose") { Lanes.visionExecutor.execute { Vision.close() } }
    Function("visionState") { Vision.state() }
    AsyncFunction("visionAnalyze") Coroutine { jpeg: ByteArray, faces: Boolean, clips: List<String>, ocr: Boolean ->
      withContext(Lanes.vision) { Vision.analyze(jpeg, faces, clips, ocr) }
    }
    // text in photos (Ocr.kt): opened next to the image models by the device that indexes, when the person agreed
    AsyncFunction("ocrOpen") Coroutine { dir: String -> withContext(Lanes.vision) { Ocr.open(dir) } }
    Function("ocrClose") { Lanes.visionExecutor.execute { Ocr.close() } }
    Function("ocrState") { Ocr.isOpen() }
    // only the text, for entries made before text in photos (the rest of the entry is kept)
    AsyncFunction("ocrRead") Coroutine { jpeg: ByteArray ->
      withContext(Lanes.vision) {
        val bmp = Vision.decode(jpeg, 1280) ?: throw UnusableImage()
        try {
          if (Math.min(bmp.width, bmp.height) < 16) throw UnusableImage()
          val t0 = System.nanoTime()
          val text = Ocr.read(bmp)
          mapOf("text" to text, "ms" to (System.nanoTime() - t0) / 1e6)
        } finally { bmp.recycle() }
      }
    }
    AsyncFunction("visionText") Coroutine { ids: List<Int> -> withContext(Lanes.vision) { Vision.textVector(ids.toIntArray()) } }
    // no model: only decoding and cropping, next to whatever the models do
    // collages and animations from a selection (Create.kt): drawn and encoded off the shared AsyncFunction thread
    AsyncFunction("collage") Coroutine { blob: ByteArray, lengths: List<Int>, src: List<List<Double>>, dst: List<List<Double>>, size: List<Int>, paper: Int, out: String, quality: Int ->
      require(size.size == 2) { "bad size" }
      withContext(Dispatchers.Default) { Create.collage(blob, lengths, src, dst, size[0], size[1], paper, out, quality) }
    }
    AsyncFunction("animation") Coroutine { blob: ByteArray, lengths: List<Int>, src: List<List<Double>>, size: List<Int>, frameMs: Int, bitRate: Int, out: String ->
      require(size.size == 2) { "bad size" }
      withContext(Dispatchers.Default) { Create.animation(blob, lengths, src, size[0], size[1], frameMs, bitRate, out) { n -> sendEvent("onCreateFrame", mapOf("done" to n, "total" to lengths.size)) } }
    }
    AsyncFunction("faceCrop") Coroutine { jpeg: ByteArray, box: List<Double>, px: Int ->
      withContext(Dispatchers.Default) { if (box.size == 4) Vision.faceCrop(jpeg, box, px.coerceIn(32, 512)) else null }
    }
    AsyncFunction("indexPut") Coroutine { item: String, clip: ByteArray?, boxes: List<List<Double>>, scores: List<Double>, embs: ByteArray ->
      withContext(Lanes.index) { SearchIndex.put(item, clip, boxes, scores, embs) }
    }
    Function("indexRemove") { item: String -> SearchIndex.remove(item) }
    Function("indexClear") { SearchIndex.clear() }
    AsyncFunction("indexSave") Coroutine { path: String, key: ByteArray, ad: ByteArray, extra: String -> withContext(Lanes.index) { SearchIndex.save(path, key, ad, extra) } }
    AsyncFunction("indexLoad") Coroutine { path: String, key: ByteArray, ad: ByteArray, faces: Boolean -> withContext(Lanes.index) { SearchIndex.load(path, key, ad, faces) } }
    AsyncFunction("indexConcepts") Coroutine { vecs: ByteArray, explicit: List<Boolean>, image: List<Boolean>, threshold: Double ->
      withContext(Lanes.index) { SearchIndex.concepts(vecs, explicit, image, threshold) }
    }
    AsyncFunction("indexSearch") Coroutine { query: ByteArray, limit: Int, minScore: Double, filtered: Boolean -> withContext(Lanes.index) { SearchIndex.search(query, limit, minScore, filtered) } }
    AsyncFunction("indexSimilar") Coroutine { item: String, limit: Int, minScore: Double -> withContext(Lanes.index) { SearchIndex.similar(item, limit, minScore) } }
    Function("indexFacesOf") { item: String -> SearchIndex.facesOf(item) }
    // duplicates and similar photos: which items have a vector, and the cosine of pairs (src/app/duplicates.tsx)
    AsyncFunction("indexHasAll") Coroutine { items: List<String> -> withContext(Lanes.index) { SearchIndex.hasAll(items) } }
    AsyncFunction("indexScores") Coroutine { a: List<String>, b: List<String> -> withContext(Lanes.index) { SearchIndex.scores(a, b) } }
    AsyncFunction("indexCluster") Coroutine { threshold: Double, anchors: Map<String, List<String>>, rejects: Map<String, List<String>>, minFaces: Int, only: List<String>? ->
      withContext(Lanes.index) { SearchIndex.cluster(threshold, anchors, rejects, minFaces, only) }
    }
    // every photo and video on the phone, for "Free up space" (BackupNative.kt)
    AsyncFunction("phoneMedia") { BackupNative.allMedia(appContext.reactContext!!) }.runOnQueue(files)

    // ---- videos (VideoVault.kt) ----
    Function("videoSource") { server: String, id: String, key: ByteArray, size: Double, count: Int ->
      if (!Regex("^[0-9a-f]{32}$").matches(id) || key.size != 32 || !server.startsWith("https://")) throw SodiumFailed("videoSource")
      VideoVault.put(VideoVault.Source(server.trimEnd('/'), id, key.copyOf(), size.toLong(), count))
    }
    // a shared album's video: the same, its segments fetched through the share
    Function("videoSourceShared") { server: String, share: String, id: String, key: ByteArray, size: Double, count: Int ->
      val hex = Regex("^[0-9a-f]{32}$")
      if (!hex.matches(id) || !hex.matches(share) || key.size != 32 || !server.startsWith("https://")) throw SodiumFailed("videoSourceShared")
      VideoVault.put(VideoVault.Source(server.trimEnd('/'), id, key.copyOf(), size.toLong(), count, share))
    }
    Function("forgetVideos") {
      CfVideoView.releaseAll()
      VideoVault.clear()
    }
    View(CfVideoView::class) {
      Prop("item") { view: CfVideoView, id: String? -> view.setItem(id) }
      Events("onControls", "onBuffering", "onEnded", "onError")
      Prop("muted") { view: CfVideoView, on: Boolean? -> view.setMuted(on ?: false) }
      Prop("paused") { view: CfVideoView, on: Boolean? -> view.setPaused(on ?: false) }
      Prop("bare") { view: CfVideoView, on: Boolean? -> view.setBare(on ?: false) }
      Prop("controlsInset") { view: CfVideoView, v: List<Double>? -> view.setControlsInset(v?.getOrNull(0) ?: 0.0, v?.getOrNull(1) ?: 0.0) }
      Prop("controls") { view: CfVideoView, on: Boolean? -> view.setControls(on ?: true) }
      Prop("loop") { view: CfVideoView, on: Boolean? -> view.setLoop(on ?: false) }
    }

    // ---- thumbnails (Thumbs.kt) ----
    Function("thumbsSetup") { server: String, csrf: String, dir: String? -> Thumbs.setup(server, csrf, dir) }
    Function("thumbKeys") { ids: List<String>, keys: ByteArray -> Thumbs.putKeys(ids, keys) }
    Function("thumbsPrefetch") { ids: List<String> -> Thumbs.prefetch(ids) }
    Function("thumbsClearImages") { Thumbs.clearBitmaps() }
    Function("thumbsForget") { ids: List<String> -> Thumbs.forget(ids) }
    Function("forgetThumbs") { Thumbs.clear() }
    View(CfQrScanner::class) {
      Name("CfQrScanner")
      Events("onCode", "onError")
      Prop("active") { view: CfQrScanner, on: Boolean? -> view.setActive(on ?: true) }
    }
    View(CfThumbView::class) {
      Name("CfThumbView")
      Events("onFailed", "onShown")
      Prop("item") { view: CfThumbView, id: String? -> view.setItem(id) }
      Prop("fit") { view: CfThumbView, fit: String? -> view.setFit(fit) }
      Prop("software") { view: CfThumbView, on: Boolean? -> view.setSoftware(on ?: false) }
      OnViewDidUpdateProps { view: CfThumbView -> view.load() }
      OnViewDestroys { view: CfThumbView -> view.destroy() }
    }

    // ---- libsodium (same names and argument order as libsodium.js): SodiumBindings.kt ----
    sodiumFunctions()

    // ---- shared files ----
    AsyncFunction("stat") { uri: String -> phone.stat(uri) }.runOnQueue(files)
    AsyncFunction("readRange") { uri: String, offset: Long, length: Int -> phone.readRange(uri, offset, length) }.runOnQueue(files)
    AsyncFunction("mediaInfo") { uri: String, isVideo: Boolean -> phone.mediaInfo(uri, isVideo) }.runOnQueue(files)
    // Whether what the app reads of a picked or backed-up photo keeps where it was taken (ACCESS_MEDIA_LOCATION).
    Function("mediaLocationAllowed") { phone.locationAllowed() }
    // A JPEG no larger than maxPx on its long side, upright; images and video frames. Null if Android can't decode it.
    AsyncFunction("jpeg") { uri: String, isVideo: Boolean, maxPx: Int, quality: Int -> phone.jpeg(uri, isVideo, maxPx, quality) }.runOnQueue(files)

    // ---- choosing from the phone ----
    // Android's own photo picker: no storage permission, the person sees only what they choose to give.
    // A web page in the browser, never an app that claims the address: GitHub's app takes github.com links and opens
    // its own start page instead of the prefilled issue form ("Report a problem"). The default browser, else the first
    // one installed; with none at all, Android decides as for any link. False only when nothing could open it.
    Function("openInBrowser") { url: String ->
      val ctx = appContext.reactContext ?: return@Function false
      val u = Uri.parse(url)
      if (u.scheme != "https") return@Function false
      val pm = ctx.packageManager
      val probe = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com/")).addCategory(Intent.CATEGORY_BROWSABLE)
      @Suppress("DEPRECATION") val default = pm.resolveActivity(probe, PackageManager.MATCH_DEFAULT_ONLY)?.activityInfo?.packageName
      // "android" is the chooser: no default browser set
      @Suppress("DEPRECATION") val pkg = default?.takeIf { it != "android" } ?: pm.queryIntentActivities(probe, 0).firstOrNull()?.activityInfo?.packageName
      val intent = Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      if (pkg != null) intent.setPackage(pkg)
      try { ctx.startActivity(intent); true } catch (_: Exception) { false }
    }

    AsyncFunction("pickMedia") { promise: Promise ->
      val activity = appContext.currentActivity ?: run { promise.resolve(emptyList<String>()); return@AsyncFunction }
      pendingPick?.resolve(emptyList<String>())
      pendingPick = promise
      val intent = if (Build.VERSION.SDK_INT >= 33) Intent(MediaStore.ACTION_PICK_IMAGES).apply {
        putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit())
      } else Intent(Intent.ACTION_GET_CONTENT).apply {
        type = "*/*"
        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "video/*"))
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        addCategory(Intent.CATEGORY_OPENABLE)
      }
      activity.startActivityForResult(intent, PICK_REQUEST)
    }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)

    // the system's long-press feedback: follows the person's vibration settings, needs no permission
    Function("elapsedRealtime") { android.os.SystemClock.elapsedRealtime().toDouble() }

    // data: URIs for decrypted images, without a character loop on the JS thread
    Function("base64") { b: ByteArray -> android.util.Base64.encodeToString(b, android.util.Base64.NO_WRAP) }

    Function("haptic") {
      val activity = appContext.currentActivity
      activity?.runOnUiThread { activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS) }
      null
    }

    // The viewer's full screen (src/immersive.ts): the status and navigation bars hidden, a swipe from the edge shows them
    // for a moment over the photo (they hide again on their own). The viewer shows them again whenever it goes.
    Function("systemBars") { hidden: Boolean ->
      val activity = appContext.currentActivity
      activity?.runOnUiThread {
        if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
        val bars = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (hidden) bars.hide(WindowInsetsCompat.Type.systemBars()) else bars.show(WindowInsetsCompat.Type.systemBars())
      }
      null
    }

    // ---- out of the app ----
    // Hands decrypted copies (in the app's cache, see src/outbox.ts) to another app through Android's share sheet. The
    // other app gets read access to exactly these files, nothing else; the copies are removed again later.
    AsyncFunction("shareFiles") { paths: List<String>, mimes: List<String>, promise: Promise ->
      val activity = appContext.currentActivity ?: run { promise.resolve(false); return@AsyncFunction }
      val ctx = activity.applicationContext
      val uris = paths.map { FileProvider.getUriForFile(ctx, ctx.packageName + ".SharingFileProvider", phone.outboxFile(it)) }
      revokeShared()
      shared = uris
      val mime = mimes.distinct().singleOrNull() ?: if (mimes.all { it.startsWith("image/") }) "image/*" else if (mimes.all { it.startsWith("video/") }) "video/*" else "*/*"
      val send = if (uris.size == 1) Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris[0])
        else Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
      send.type = mime
      send.clipData = ClipData.newRawUri(null, uris[0]).apply { uris.drop(1).forEach { addItem(ClipData.Item(it)) } }
      send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      pendingShare?.resolve(false)
      pendingShare = promise
      val chooser = Intent.createChooser(send, null).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        .putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(activity.componentName)) // not back into Cipherfilm itself
      activity.startActivityForResult(chooser, SHARE_REQUEST)
    }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
    // when the outbox is emptied: the apps shared with can no longer read those files, whatever they were called
    Function("revokeShared") { revokeShared() }
    // the outbox has new copies: they are removed after the grace period even if the app isn't running then (Outbox.kt)
    Function("outboxSweepLater") { appContext.reactContext?.let { Outbox.sweepLater(it.applicationContext) }; null }

    // Puts a decrypted copy into the phone's photo library (Pictures/Cipherfilm or Movies/Cipherfilm).
    AsyncFunction("saveToLibrary") { path: String, name: String, mime: String ->
      val video = mime.startsWith("video/")
      val collection = if (video) MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) else MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, name)
        put(MediaStore.MediaColumns.MIME_TYPE, mime)
        put(MediaStore.MediaColumns.RELATIVE_PATH, (if (video) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES) + "/Cipherfilm")
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }
      val uri = resolver.insert(collection, values) ?: throw CodedException("ERR_SAVE", "couldn't save to the photo library", null)
      try {
        resolver.openOutputStream(uri)!!.use { out -> phone.outboxFile(path).inputStream().use { it.copyTo(out) } }
        resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
      } catch (e: Exception) {
        resolver.delete(uri, null, null)
        throw e
      }
      uri.toString()
    }

    // ---- removing from the phone ----
    // Shared-in photos and "Free up space": into the phone's own trash (Android keeps it 30 days), after the system's
    // own confirmation; resolves true only if the person agreed.
    AsyncFunction("trashFromLibrary") { uris: List<String>, promise: Promise ->
      val media = uris.mapNotNull { phone.mediaUri(Uri.parse(it)) }
      val activity = appContext.currentActivity
      if (media.isEmpty() || activity == null || Build.VERSION.SDK_INT < 30) { promise.resolve(false); return@AsyncFunction }
      pendingTrash?.resolve(false)
      pendingTrash = promise
      val req = MediaStore.createTrashRequest(resolver, media, true)
      activity.startIntentSenderForResult(req.intentSender, TRASH_REQUEST, null, 0, 0, 0)
    }.runOnQueue(expo.modules.kotlin.functions.Queues.MAIN)
    OnActivityResult { _, payload ->
      if (payload.requestCode == PICK_REQUEST) {
        val data = payload.data
        val uris = mutableListOf<String>()
        if (payload.resultCode == Activity.RESULT_OK && data != null) {
          data.clipData?.let { c -> for (i in 0 until c.itemCount) uris.add(c.getItemAt(i).uri.toString()) }
          if (uris.isEmpty()) data.data?.let { uris.add(it.toString()) }
        }
        pendingPick?.resolve(uris)
        pendingPick = null
      }
      if (payload.requestCode == SHARE_REQUEST) {
        pendingShare?.resolve(true)
        pendingShare = null
      }
      if (payload.requestCode == TRASH_REQUEST) {
        pendingTrash?.resolve(payload.resultCode == Activity.RESULT_OK)
        pendingTrash = null
      }
    }
  }


  private fun revokeShared() {
    val ctx = appContext.reactContext ?: return
    shared.forEach { runCatching { ctx.revokeUriPermission(it, Intent.FLAG_GRANT_READ_URI_PERMISSION) } }
    shared = emptyList()
  }

  companion object { private const val PICK_REQUEST = 0x5057; private const val SHARE_REQUEST = 0x5058; private const val TRASH_REQUEST = 0x5059 }
}
