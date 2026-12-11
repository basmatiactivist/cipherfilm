// Who is signed in, whether the library is unlocked, and the decrypted library. The master key lives in memory only;
// a lock or sign-out forgets it together with everything decrypted (images, the search index, the people list).
import AppKit
import Foundation
import Observation
import CipherfilmCore

enum Phase: Equatable { case starting, noServer, signedOut, locked, unlocked }

struct UploadJob: Identifiable, Equatable, Codable {
  enum State: Equatable, Codable { case waiting, running, done, failed(String) }
  var id = UUID()
  let url: URL
  var name: String { url.lastPathComponent }
  var done: Int64 = 0
  var total: Int64 = 1
  var state: State = .waiting
}

@MainActor @Observable
final class AppModel {
  static let shared = AppModel()

  var phase: Phase = .starting
  var server: URL?
  var me: Me?
  var notice: String?
  private(set) var api: API?
  private(set) var vault: Vault?

  /** The library every view reads: never an item of the locked folder (split off right after decrypting, setItems).
   *  Archived items are in it; the main grid and On this day leave them out (Folders.mainGrid). */
  var items: [Item] = [] { didSet { itemsVersion &+= 1 } }
  /** changes with every new list (also one of the same length), for views that work something out from it */
  private(set) var itemsVersion = 0
  private(set) var byId: [String: Item] = [:]
  /** The locked folder's items: only while it is open, after its check passed (openLocked); empty otherwise. */
  private(set) var lockedItems: [Item] = []
  private(set) var lockedOpen = false
  /** Which visit of the locked folder this is: changed whenever it is left (and at a lock), so a check that finishes
   *  after the person left opens nothing (openLocked). */
  private(set) var lockedVisit = 0
  @ObservationIgnored private var lockedById: [String: Item] = [:]
  /** locked items the person asked to delete: deleted for good after the locked folder's confirmation */
  var confirmLockedDelete: [String]?
  var albums: [Album] = []
  var trash: [Item] = []
  var retentionDays = 30
  var loading = false
  var loadError: String?
  var uploads: [UploadJob] = []
  /** the window's navigation and selection, for the menu commands */
  @ObservationIgnored weak var nav: Navigator?
  @ObservationIgnored weak var selection: Selection?

  /** What the Photo menu acts on: the photo in the viewer, else the selection. */
  var targets: [String] {
    if let v = nav?.viewer { return [v.id] }
    return Array(selection?.ids ?? [])
  }

  /** a problem to show over everything (also over the viewer) */
  var alert: String?
  /** a short task the person waits for ("Preparing to share…"), shown as a small panel */
  var working: String?

  var settings = AccountSettings() {
    didSet { if let id = me?.user.id, settings != oldValue { settings.save(id); settingsChanged(from: oldValue) } }
  }

  let images = ImageStore()
  let search = SearchEngine()
  /** the custom reviews (CustomReviews.swift) */
  let reviews = ReviewStore()
  let exporter = Exporter()
  let watcher = Watcher()
  let webdav = WebDAVImporter()
  let agent = Agent()

  private var refreshTimer: Timer?
  @ObservationIgnored private var liveTask: Task<Void, Never>?
  @ObservationIgnored private var liveFlush: Task<Void, Never>?
  @ObservationIgnored private var liveBatch = LiveBatch()
  @ObservationIgnored private var liveV: Int?
  @ObservationIgnored private var liveLast = Date.distantPast
  @ObservationIgnored private var liveTook: TimeInterval = 0

  private init() {}

  // ---- start, server, sign-in ----

  func start() async {
    Outbox.clear()
    Outbox.sweepWhileRunning()
    agent.setUp()
    watchSleep()
    guard let s = UserDefaults.standard.string(forKey: "server"), let url = URL(string: s) else { phase = .noServer; return }
    use(server: url)
    do {
      let me = try JSONDecoder().decode(Me.self, from: try await api!.json("GET", "/api/me"))
      adopt(me, master: nil)
    } catch let e as APIError {
      phase = .signedOut
      notice = e.status == 0 ? e.message : nil
      // signed out from another device (or expired) while the app was closed: nothing of the account stays here
      if e.status == 401, forgetAccounts() { notice = e.code == "revoked" ? e.message : "Your session ended. Sign in again." }
    } catch {
      phase = .signedOut
    }
  }

  private func use(server url: URL) {
    api?.invalidate()
    server = url
    let a = API(base: url)
    a.onSessionEnded = { revoked in Task { @MainActor in AppModel.shared.sessionEnded(revoked: revoked) } }
    api = a
  }

  /** Checks that the address answers like a Cipherfilm before remembering it. */
  func chooseServer(_ input: String) async throws {
    let url = try API.origin(input)
    let a = API(base: url)
    do {
      _ = try await a.json("GET", "/api/setup/status")
    } catch let e as APIError where e.status == 0 || e.status == -2 {
      throw e
    } catch {
      throw APIError(status: -1, message: "That address isn't a Cipherfilm server.")
    }
    a.invalidate()
    startOver()
    wipe(ended: true)
    // another server: the metadata versions seen go (MetaVersion.swift; not when the server only ends the session)
    if UserDefaults.standard.string(forKey: "server") != url.absoluteString { MetaHighWater.forgetAll() }
    UserDefaults.standard.set(url.absoluteString, forKey: "server")
    use(server: url)
    me = nil
    phase = .signedOut
    notice = nil
  }

  func forgetServer() {
    startOver()
    wipe(ended: true)
    MetaHighWater.forgetAll()
    UserDefaults.standard.removeObject(forKey: "server")
    api?.invalidate(); api = nil; server = nil; me = nil
    phase = .noServer
  }

  /** A sign-in waiting for its two-step code (the sign-in page then asks for it). */
  var codeStep: CodeStep?

  func login(email: String, password: String) async throws {
    guard let api else { return }
    codeStep?.abandon(); codeStep = nil
    switch try await Account.login(api: api, email: email, password: password) {
    case .done(let me, let master): adopt(me, master: master)
    case .code(let step): codeStep = step
    }
  }

  /** The code step: a wrong code may be tried again; an expired sign-in goes back to the password. */
  func finishSignIn(code: String) async throws {
    guard let api, let step = codeStep else { return }
    do {
      let (me, master) = try await Account.finish(api: api, step: step, code: code)
      codeStep = nil
      adopt(me, master: master)
    } catch let e as APIError where e.code == "two_factor_expired" {
      codeStep = nil
      throw e
    }
  }

  /** The code step with a passkey, in the browser (PasskeyBrowser): a passkey that isn't accepted may be tried again. */
  func finishSignInWithPasskey() async throws {
    guard let api, let step = codeStep else { return }
    do {
      let options = try await Account.passkeyChallenge(api: api, step: step)
      let answer = try await PasskeyBrowser.shared.run(server: api.base, op: "get", options: options)
      let (me, master) = try await Account.finish(api: api, step: step, passkey: answer)
      codeStep = nil
      adopt(me, master: master)
    } catch let e as APIError where e.code == "two_factor_expired" {
      codeStep = nil
      throw e
    }
  }

  /** Signs in and unlocks with a sign-in passkey, in the browser: no e-mail, no password. */
  func signInWithPasskey() async throws {
    guard let api else { return }
    codeStep?.abandon(); codeStep = nil
    let (options, token) = try await Passkeys.signInChallenge(api: api)
    var (answer, secret) = try await PasskeyBrowser.shared.unlock(server: api.base, options: options)
    guard var s = secret else { throw APIError(status: -1, message: Passkeys.noSecret) }
    defer { Sodium.memzero(&s); secret = nil }
    let (me, master) = try await Passkeys.signIn(api: api, token: token, answer: answer, secret: s)
    answer = Data()
    adopt(me, master: master)
  }

  /** Adds a sign-in passkey: the password (and the second step while two-step sign-in is on), then in the browser the
   *  passkey is made, and asked for once more with this app's PRF salt; the copy of the master key is made here from its
   *  secret, bound to the e-mail and the credential id the server returned. The secret never goes to the server. */
  func addSigninPasskey(name: String, password: String, second: TwoFactor.Second) async throws {
    guard let api, let me, let master = try? vault?.masterKey() else { throw APIError(status: -1, message: "Unlock your library first.") }
    let create = try await SigninPasskeys.begin(api: api, me: me, password: password, second: second)
    let made = try await PasskeyBrowser.shared.run(server: api.base, op: "create", options: create)
    let check = try await SigninPasskeys.check(api: api, name: name, credential: made)
    var (answer, secret) = try await PasskeyBrowser.shared.unlock(server: api.base, options: check.options)
    guard var s = secret else { throw APIError(status: -1, message: Passkeys.noSecret) }
    defer { Sodium.memzero(&s); secret = nil }
    _ = try await SigninPasskeys.finish(api: api, me: me, check: check, master: master, answer: answer, secret: s)
    answer = Data()
  }

  /** Back to the password: the key the password made is forgotten. */
  func startOver() {
    codeStep?.abandon()
    codeStep = nil
  }

  // ---- notices (a new sign-in elsewhere, two-step sign-in turned off by an admin or changed on another device) ----

  var notices: [Notice] = []
  /** the newest notice id the inbox has shown, for this account (the bell's unread badge) */
  var noticesSeen: Int64 = 0
  var unreadNotices: Int { Notice.unread(notices, seen: noticesSeen) }
  /** the Settings pane to show (the inbox's "Review Devices" opens Security); the last one chosen is shown again */
  var settingsTab = UserDefaults.standard.string(forKey: "settingsTab") ?? "general" {
    didSet { UserDefaults.standard.set(settingsTab, forKey: "settingsTab") }
  }

  /** Per server and account: ids are the server's. */
  private var noticesSeenKey: String? {
    guard let api, let id = me?.user.id else { return nil }
    return "noticesSeen.\(api.base.absoluteString).\(id)"
  }

  func loadNotices() async {
    guard let api, phase == .unlocked else { return }
    if let l = try? await Notice.load(api: api), phase == .unlocked {
      // dismissed on another device: its notification goes too
      NoticeNotifier.remove(notices.map(\.id).filter { id in !l.contains { $0.id == id } })
      if let k = noticesSeenKey { noticesSeen = (UserDefaults.standard.object(forKey: k) as? NSNumber)?.int64Value ?? 0 }
      notices = l
      // in front, the bell's badge shows the new ones; a notification only when the window is elsewhere
      NoticeNotifier.consider(l, server: api.base.absoluteString, visible: NoticeNotifier.windowInFront)
    }
  }

  /** The inbox is open: everything in it is read, and its notifications go from Notification Center. */
  func markNoticesRead() {
    NoticeNotifier.remove(notices.map(\.id))
    guard let top = notices.map(\.id).max(), top > noticesSeen else { return }
    noticesSeen = top
    if let k = noticesSeenKey { UserDefaults.standard.set(NSNumber(value: top), forKey: k) }
  }

  func dismissAllNotices() {
    let all = notices
    NoticeNotifier.remove(all.map(\.id))
    notices = []
    guard let api else { return }
    Task { for n in all { try? await Notice.dismiss(api: api, id: n.id) } }
  }

  /** While locked (and running in the menu bar): the notices every few minutes, for the notifications only (nothing is
   *  shown in the window before unlocking). The live updates do this while unlocked. Without the key: notices aren't
   *  encrypted. The check is a background one, so it doesn't keep the session alive. */
  @ObservationIgnored private var lockedNoticeTimer: Timer?
  private func checkNoticesWhileLocked() {
    guard lockedNoticeTimer == nil else { return }
    lockedNoticeTimer = Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { _ in
      Task { @MainActor in
        let m = AppModel.shared
        // also without notifications: a sign-out from another device then wipes this Mac within minutes, not at unlock
        guard m.phase == .locked, let api = m.api,
              let l = try? await Notice.load(api: api, background: true), m.phase == .locked, NoticeNotifier.enabled else { return }
        NoticeNotifier.consider(l, server: api.base.absoluteString, visible: false)
      }
    }
  }

  func dismiss(_ n: Notice) {
    NoticeNotifier.remove([n.id])
    notices.removeAll { $0.id == n.id }
    guard let api else { return }
    Task { try? await Notice.dismiss(api: api, id: n.id) }
  }

  /** Fetches the account again (two-step sign-in turned on or off here). */
  func refreshMe() async {
    guard let api, let old = me, let fresh = try? JSONDecoder().decode(Me.self, from: try await api.json("GET", "/api/me")),
          fresh.user.id == old.user.id else { return }
    api.csrf = fresh.csrf
    me = fresh
  }

  /** Touch ID unlock is set up on this Mac for the signed-in account. */
  var touchID = false

  func enableTouchID() async throws {
    guard let me, let v = vault else { throw APIError(status: -1, message: "Unlock your library first.") }
    try await TouchID.enable(master: try v.masterKey(), userId: me.user.id)
    touchID = TouchID.enabled(me.user.id)
  }

  func disableTouchID() {
    guard let me else { return }
    TouchID.disable(me.user.id)
    touchID = false
  }

  /** Returns false when the person cancelled. */
  func unlockWithTouchID() async throws -> Bool {
    guard let me else { return false }
    do {
      guard let key = try await TouchID.unlock(me: me) else { return false }
      guard await stillSignedIn() else { return false }
      adopt(me, master: key)
      return true
    } catch {
      touchID = TouchID.enabled(me.user.id)
      throw error
    }
  }

  func unlock(password: String) async throws {
    guard let me else { return }
    let key = try await Task.detached { try Account.unlock(me: me, password: password) }.value
    guard await stillSignedIn() else { return }
    adopt(me, master: key)
  }

  /** Before an unlock shows the cached library: asks the server whether this Mac is still signed in, so one signed out
   *  from another device (or after a password change) forgets everything instead of showing it once more. Offline or
   *  slow (4 s): the unlock goes on as before, the next request then ends it. */
  private func stillSignedIn() async -> Bool {
    guard let api else { return true }
    let answer = await withTaskGroup(of: Int?.self) { g -> Int? in
      g.addTask {
        do { _ = try await Notice.load(api: api, background: true); return 200 }
        catch let e as APIError { return e.status } catch { return nil }
      }
      g.addTask { try? await Task.sleep(for: .seconds(4)); return nil }
      let first = await g.next() ?? nil
      g.cancelAll()
      return first
    }
    guard answer == 401 else { return true }
    // API's own report ends the session with the right message ("signed out from another device" or not); wait for it
    for _ in 0..<20 where phase == .locked { try? await Task.sleep(for: .milliseconds(25)) }
    if phase == .locked { sessionEnded(revoked: false) }
    return false
  }

  private func adopt(_ me: Me, master: Data?) {
    if let old = self.me, old.user.id != me.user.id { wipe(ended: true) }
    api?.csrf = me.csrf
    self.me = me
    settings = AccountSettings.load(me.user.id)
    touchID = TouchID.enabled(me.user.id)
    notice = nil
    watcher.configure(api: api!, userId: me.user.id, settings: settings)
    webdav.configure(api: api!, userId: me.user.id, settings: settings, unlocked: master != nil)
    if let master, let api {
      vault = Vault(api: api, me: me, masterKey: master)
      phase = .unlocked
      if let cached = vault!.loadCachedLibrary() { setItems(cached); images.prefetch(Array(cached.prefix(400)), vault!) }
      Task { await refresh() }
      restoreUploads()
      every(120)
      watchWork()
      startLive(api, vault!)
      Task { await loadNotices() }
      agent.unlocked()
    } else {
      phase = .locked
    }
    checkNoticesWhileLocked()
  }

  /** Lock when this Mac sleeps or its screen locks (on unless turned off in Settings), so a Mac left alone doesn't keep
   *  the library's key in memory. */
  static var lockOnSleep: Bool {
    get { UserDefaults.standard.object(forKey: "lockOnSleep") as? Bool ?? true }
    set { UserDefaults.standard.set(newValue, forKey: "lockOnSleep") }
  }

  @ObservationIgnored private var sleepWatched = false
  private func watchSleep() {
    guard !sleepWatched else { return }
    sleepWatched = true
    let ws = NSWorkspace.shared.notificationCenter
    // real sleep: the network goes too, so the work stops anyway
    ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { _ in
      Task { @MainActor in if AppModel.lockOnSleep { AppModel.shared.lock() } }
    }
    // the screen turns off or locks: a running import or export may keep the library open until it's done
    let screen: @Sendable (Notification) -> Void = { _ in Task { @MainActor in AppModel.shared.screenLocked() } }
    for n in [NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
      ws.addObserver(forName: n, object: nil, queue: .main, using: screen)
    }
    DistributedNotificationCenter.default().addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main, using: screen)
    // the person is back (screen unlocked): a lock that waited for the work isn't needed any more
    let back: @Sendable (Notification) -> Void = { _ in Task { @MainActor in AppModel.shared.lockWhenDone = false } }
    ws.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main, using: back)
    DistributedNotificationCenter.default().addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main, using: back)
  }

  /** An import or export that needs the library's key runs (the folder watcher doesn't: it uploads without it). */
  var longWork: Bool { webdav.running || exporter.phase == .working }
  /** The screen locked while such work ran, with "Stay unlocked while an import or export runs" on: lock once it's done. */
  @ObservationIgnored private(set) var lockWhenDone = false
  @ObservationIgnored let keepAwake = KeepAwake()
  @ObservationIgnored private var workWatch: Task<Void, Never>?

  func screenLocked() {
    switch StayUnlocked.onScreenLock(lockOnSleep: AppModel.lockOnSleep, stay: StayUnlocked.on, working: longWork) {
    case .lock: lock()
    case .later: if phase == .unlocked { lockWhenDone = true }
    case .nothing: break
    }
  }

  /** While unlocked: keeps the Mac awake during long work (if the option is on) and does a lock that waited for it. */
  private func watchWork() {
    workWatch?.cancel()
    workWatch = Task { @MainActor [weak self] in
      while !Task.isCancelled, let self, self.phase == .unlocked {
        self.workChanged()
        try? await Task.sleep(nanoseconds: 3_000_000_000)
      }
    }
  }

  func workChanged() {
    let working = longWork
    keepAwake.set(StayUnlocked.on && working && phase == .unlocked)
    if lockWhenDone && (!working || !StayUnlocked.on) { lock() }
  }

  /** Locks the library: the key leaves memory; the session stays (and with it the watched folders). */
  func lock() {
    guard phase == .unlocked else { return }
    wipe(ended: false)
    phase = .locked
  }

  /** The server ended the session (the person signed this Mac out from another device, or it expired, 30 days after
   *  its last use or a year after sign-in): the same as
   *  signing out here, except the server already forgot the session and the exported copies stay. */
  private func sessionEnded(revoked: Bool) {
    guard phase == .unlocked || phase == .locked else { return }
    wipe(ended: true)
    api?.clearCookies()
    if let id = me?.user.id { forget(account: id) }
    me = nil
    settings = AccountSettings()
    api?.csrf = ""
    phase = .signedOut
    notice = revoked ? "This Mac was signed out from another device." : "Your session ended. Sign in again."
  }

  /** Deletes the account's folders; only for an id of the server's shape, so the paths stay inside the app's own. */
  private func forget(account userId: String) {
    guard ServerId.valid(userId) else { return }
    TouchID.disable(userId) // its keychain item lives outside the account's folder
    WebDAVPasswords.deleteAll(userId: userId) // so do the WebDAV import's passwords
    for k in UserDefaults.standard.dictionaryRepresentation().keys where k.hasPrefix("noticesSeen.") && k.hasSuffix(".\(userId)") {
      UserDefaults.standard.removeObject(forKey: k)
    }
    try? FileManager.default.removeItem(at: Paths.account(userId))
    if let dir = Vault.cacheDir(of: userId) { try? FileManager.default.removeItem(at: dir) }
  }

  /** Removes what accounts left on this Mac when its session is gone, as a running app does when its session ends
   *  (wipe(ended: true)): the account folders, the encrypted caches, the inbox copies of dropped files and an
   *  interrupted WebDAV import's temporary files; true if there was an account. */
  @discardableResult
  private func forgetAccounts() -> Bool {
    let root = Paths.support.appendingPathComponent("accounts", isDirectory: true)
    let ids = (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
    for id in ids {
      forget(account: id)
      try? FileManager.default.removeItem(at: root.appendingPathComponent(id, isDirectory: true)) // a name from this folder's own listing
    }
    // caches of an account whose folder is already gone
    for id in (try? FileManager.default.contentsOfDirectory(atPath: Vault.cacheRoot().path)) ?? [] where !ids.contains(id) { forget(account: id) }
    Inbox.clear()
    try? FileManager.default.removeItem(at: WebDAVImporter.temp)
    api?.clearCookies()
    return !ids.isEmpty
  }

  /** Sign-out: nothing of the account stays on this Mac (the search models do; they hold nothing of anyone). With
   *  deleteExport the exported copies go to the Trash too. */
  func signOut(deleteExport: Bool) async {
    let userId = me?.user.id
    if deleteExport { await exporter.trashEverything() }
    try? await api?.json("POST", "/api/auth/logout")
    watcher.stop(forget: true)
    wipe(ended: true)
    api?.clearCookies()
    if let userId { forget(account: userId) }
    MetaHighWater.forgetAll() // the person's own sign-out only (MetaVersion.swift)
    me = nil
    settings = AccountSettings()
    api?.csrf = ""
    phase = .signedOut
  }

  /** Account › Delete Account: the server deletes the account and everything in it; then this Mac forgets it all, as at
   *  sign-out (the exported copies stay: they are the person's files now). */
  func deleteAccount(password: String, second: TwoFactor.Second = .none) async throws {
    guard let me, let api else { return }
    try await Account.delete(api: api, me: me, password: password, second: second)
    watcher.stop(forget: true)
    wipe(ended: true)
    api.clearCookies()
    forget(account: me.user.id)
    MetaHighWater.forgetAll()
    self.me = nil
    settings = AccountSettings()
    api.csrf = ""
    phase = .signedOut
    notice = "Your account and everything in it were deleted."
  }

  /** Everything derived from the master key goes; "ended" also drops the encrypted cache's owner state. */
  private func wipe(ended: Bool) {
    refreshTimer?.invalidate(); refreshTimer = nil
    workWatch?.cancel(); workWatch = nil; lockWhenDone = false; keepAwake.set(false)
    liveTask?.cancel(); liveTask = nil; liveFlush?.cancel(); liveFlush = nil; _ = liveBatch.take(); liveV = nil
    search.stop(clear: true)
    reviews.forget() // the reviews' names, searches and history
    exporter.forget() // its copy of the vault, the decrypted items and their item keys go too
    Outbox.cancel()
    // after a lock the queue stays (saved in the account's folder) and goes on after the next unlock; once the session
    // is gone it is not this Mac's to finish (it never goes on in another account)
    vault?.close()
    vault = nil
    images.clear()
    PlaceBook.forget()
    TripBook.shared.forget() // the trips hold decrypted items
    Outbox.clear()
    webdav.stop(forget: ended) // a lock stops the import too: it reads nothing more until the next unlock
    items = []; byId = [:]; albums = []; trash = []; notices = []; noticesSeen = 0
    lockedItems = []; lockedById = [:]; lockedOpen = false; confirmLockedDelete = nil; lockedVisit += 1
    if ended { watcher.stop(forget: true); uploads = []; uploadsOwner = nil; uploadsPaused = false; Inbox.clear() }
  }

  /** The map is on: the person agreed to exactly the map servers the Cipherfilm server names now (AccountSettings). */
  var mapOn: Bool {
    get { let h = me?.map?.hosts ?? []; return !h.isEmpty && settings.mapAgreed == h }
    set { settings.mapAgreed = newValue ? (me?.map?.hosts ?? []) : [] }
  }

  // ---- the library ----

  /** Files dropped from apps that hand over only a temporary copy (Photos, Mail, browsers): copied into the app's
   *  own inbox first, so they are still there when their turn in the queue comes; deleted once uploaded, when the
   *  upload is cancelled or removed, at sign-out, and when no queued upload needs them any more. */
  enum Inbox {
    static let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .appendingPathComponent((Bundle.main.bundleIdentifier ?? "app.cipherfilm.mac") + "/inbox", isDirectory: true)

    /** The inbox copy behind a queued file, if it is one. */
    static func drop(_ u: URL) {
      let folder = u.deletingLastPathComponent()
      if folder.deletingLastPathComponent().standardizedFileURL.path == dir.standardizedFileURL.path { try? FileManager.default.removeItem(at: folder) }
    }

    static func clear() { try? FileManager.default.removeItem(at: dir) }

    /** Copies no queued upload refers to (left by a crash or an older version). */
    static func sweep(keeping urls: [URL]) {
      let keep = Set(urls.map { $0.deletingLastPathComponent().standardizedFileURL.path })
      for f in (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [] where !keep.contains(f.standardizedFileURL.path) {
        try? FileManager.default.removeItem(at: f)
      }
    }

    static func keep(_ u: URL) -> URL {
      let p = u.resolvingSymlinksInPath().path
      let temp = [FileManager.default.temporaryDirectory.resolvingSymlinksInPath().path, "/private/var/folders", "/var/folders"].contains { p.hasPrefix($0) }
      guard temp, !p.hasPrefix(dir.path) else { return u }
      let target = dir.appendingPathComponent(UUID().uuidString, isDirectory: true)
      do {
        try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let dest = target.appendingPathComponent(u.lastPathComponent)
        try FileManager.default.copyItem(at: u, to: dest)
        return dest
      } catch {
        return u
      }
    }
  }

  /** Splits the decrypted list (Folders.splitLocked): the open part is what every view gets; the locked part is kept
   *  only while the locked folder is open, else let go of at once. */
  func setItems(_ list: [Item]) {
    let (open, locked) = Folders.splitLocked(list)
    items = open
    byId = Dictionary(open.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    if lockedOpen {
      setLocked(locked)
    } else if !locked.isEmpty {
      images.forget(locked) // moved there on another device: pictures shown before go from memory
    }
  }

  private func setLocked(_ list: [Item]) {
    lockedItems = list.sorted { $0.when > $1.when }
    lockedById = Dictionary(lockedItems.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
  }

  /** An item of the open library by id (never a locked one: albums, people, the map, search look up through this). */
  func item(_ id: String) -> Item? { byId[id] }
  /** Also the locked folder's, while it is open: only for its grid's actions and the viewer. */
  func anyItem(_ id: String) -> Item? { byId[id] ?? lockedById[id] }

  /** What the main grid (Photos, Videos) and On this day show: neither archived nor locked. */
  var mainItems: [Item] { Folders.mainGrid(items) }
  var archivedItems: [Item] { Folders.archived(items) }

  // ---- the archive and the locked folder (CipherfilmCore/Folders.swift) ----

  /** Whether this account may move items between folders (the public demo can't change anything). */
  var canMove: Bool { me?.isDemo != true }

  /** The locked folder's check passed (LockedGate): its items are taken from the library as last loaded. visit: the
   *  visit the check was started in (lockedVisit then); a check that finishes after the folder was left opens nothing,
   *  so the next visit asks again. */
  func openLocked(visit: Int) async {
    guard let vault, phase == .unlocked, visit == lockedVisit else { return }
    lockedOpen = true
    let all = await vault.currentLibrary()
    guard self.vault === vault, lockedOpen, visit == lockedVisit else { return }
    setLocked(Folders.splitLocked(all).locked)
  }

  /** Leaving the locked folder (another screen, a search, the window closing): its items and their decrypted pictures
   *  go from memory; the next visit asks again. */
  func leaveLocked() {
    lockedOpen = false
    lockedVisit += 1
    lockedItems = []; lockedById = [:]; confirmLockedDelete = nil
    images.forgetLocked()
  }

  /** Archive, Unarchive, Move to / out of the locked folder: the item's encrypted metadata is written again
   *  (Vault.move); the screens change at once and the server's list follows. */
  func move(_ ids: [String], to folder: Folder) {
    guard canMove else { return }
    let all = ids.compactMap { anyItem($0) }.filter { !$0.broken && $0.folder != folder }
    guard !all.isEmpty else { return }
    let moved = Set(all.map(\.id))
    func flagged(_ it: Item) -> Item {
      var c = it
      c.meta?.archived = folder == .archive ? JSONTrue(true) : nil
      c.meta?.locked = folder == .locked ? JSONTrue(true) : nil
      return c
    }
    if folder == .locked {
      images.forget(all)
      for it in all { vault?.dropPictures(it.id) }
    }
    // out of the locked folder: gone from it here; back in the library once the list loads again
    let fromLocked = all.filter(\.isLocked)
    if !fromLocked.isEmpty { setLocked(lockedItems.filter { !moved.contains($0.id) }) }
    setItems((items.map { moved.contains($0.id) ? flagged($0) : $0 } + fromLocked.map(flagged)).sorted { $0.when > $1.when })
    perform { try await $0.move(all, to: folder) }
  }

  /** Delete inside the locked folder: the trash never shows locked items, so they are deleted for good (moved to the
   *  trash, then purged from it), after the folder's own confirmation. */
  func deleteLocked(_ ids: [String]) {
    let gone = Set(ids.filter { lockedById[$0] != nil })
    guard !gone.isEmpty else { return }
    setLocked(lockedItems.filter { !gone.contains($0.id) })
    let list = Array(gone)
    perform { try await $0.trash(list); try await $0.purge(list) }
  }

  /** Which Cipherfilm this is, as people know it: the host (and the port when it isn't the default). */
  var serverName: String {
    guard let s = server, let h = s.host else { return "" }
    if let p = s.port, p != 443 { return "\(h):\(p)" }
    return h
  }

  func refresh(quiet: Bool = false) async {
    guard let vault, phase == .unlocked else { return }
    if !quiet { loading = true }
    defer { loading = false }
    do {
      // only what changed since the last load (ListSync.swift, AlbumSync.swift)
      async let l = vault.syncLibrary()
      async let a = vault.loadAlbums()
      let (r, al) = try await (l, a)
      guard self.vault === vault else { return }
      // the server's list is the truth also when nothing changed: a change made here (favorite, trash) that the
      // server refused goes back
      setItems(r.items) // the locked folder's items split off here: no other view ever gets them
      let albumsChanged = al != albums
      albums = al
      loadError = nil
      guard r.changed || albumsChanged else { return }
      images.prefetch(Array(r.items.prefix(400)), vault) // the whole list: whatever folder (Images.prefetch)
      // the locked folder's pictures aren't kept on disk: a cached copy from before goes here too
      if r.changed { vault.pruneCache(keeping: Set(items.map(\.id))) }
      libraryChanged(all: r.items)
    } catch {
      if !quiet { loadError = error.localizedDescription }
    }
  }

  /** The lists load again every so often: every two minutes besides the live updates, more often while those don't
   *  get through. */
  private func every(_ seconds: TimeInterval) {
    if let t = refreshTimer, t.isValid, t.timeInterval == seconds { return }
    refreshTimer?.invalidate()
    refreshTimer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: true) { _ in Task { @MainActor in await AppModel.shared.refresh(quiet: true) } }
  }

  // ---- live updates (CipherfilmCore/Live.swift): what another device changed shows here within a second or two ----

  /** A flag the watchdog and the stream share (both on the main actor). */
  @MainActor private final class Attempt { var ready = false; var heldBack = false }

  private func startLive(_ api: API, _ vault: Vault) {
    liveTask?.cancel()
    liveTask = Task { await self.runLive(api, vault) }
  }

  /** Keeps the stream open while this vault is unlocked: reconnects with backoff, after a probe that also notices a
   *  session that ended; while something on the way holds the stream back (a proxy that buffers), the lists load every
   *  15 seconds instead. */
  private func runLive(_ api: API, _ vault: Vault) async {
    var tries = 0, heldBack = 0
    while !Task.isCancelled, self.vault === vault {
      let at = Attempt()
      let stream = Task { try await api.events { s in await self.live(s, at) } }
      let watchdog = Task {
        try? await Task.sleep(for: .seconds(10))
        if !Task.isCancelled, !at.ready { at.heldBack = true; stream.cancel() }
      }
      _ = await withTaskCancellationHandler { await stream.result } onCancel: { stream.cancel() }
      watchdog.cancel()
      if Task.isCancelled || self.vault !== vault { return }
      if at.ready { tries = 0; heldBack = 0 } else if at.heldBack { heldBack += 1 }
      if heldBack >= 3 { every(15) }
      while true {
        try? await Task.sleep(for: .seconds(liveBackoff(tries)))
        tries += 1
        if Task.isCancelled || self.vault !== vault { return }
        do { _ = try await api.json("GET", "/api/me/usage"); break } catch { continue }
      }
    }
  }

  private func live(_ s: LiveSignal, _ at: Attempt) -> Bool {
    guard vault != nil else { return false }
    switch s {
    case .ready(let v):
      at.ready = true
      every(120)
      // a stream that was gone a while may have missed pings (or the server restarted, with new counters)
      if let old = liveV, old != v { liveSchedule(Set(LiveTopic.allCases)) }
      liveV = v
    case .changed(let v, let what):
      liveV = v
      liveSchedule(what)
    case .bye: return false
    case .heartbeat: break
    }
    return true
  }

  /** Loads what was pinged 0.3 s after the first ping (a burst arrives as one), never two at once, and at least 1.5 s
   *  apart or twice as long as the last load took. */
  private func liveSchedule(_ what: Set<LiveTopic>) {
    liveBatch.add(what)
    guard liveFlush == nil, !liveBatch.pending.isEmpty else { return }
    let wait = max(0.3, liveLast.addingTimeInterval(max(1.5, 2 * liveTook)).timeIntervalSinceNow)
    liveFlush = Task {
      try? await Task.sleep(for: .seconds(wait))
      if Task.isCancelled { return }
      await self.liveApply()
    }
  }

  private func liveApply() async {
    let what = liveBatch.take()
    let began = Date()
    // this Mac's own uploads ping it too: the list loads once they are done (finish)
    if !what.isDisjoint(with: [.items, .albums]) && uploading == 0 { await refresh(quiet: true) }
    if what.contains(.trash) { await loadTrash(quiet: true) }
    if what.contains(.people) { search.peopleChangedElsewhere() }
    if what.contains(.reviews) { reviews.changedElsewhere() }
    if what.contains(.notices) { await loadNotices() }
    liveTook = Date().timeIntervalSince(began)
    liveLast = Date()
    liveFlush = nil
    liveSchedule([])
  }

  func loadTrash() async { await loadTrash(quiet: false) }

  private func loadTrash(quiet: Bool) async {
    guard let vault else { return }
    do {
      let t = try await vault.loadTrash()
      trash = Folders.splitLocked(t.items).open; retentionDays = t.retentionDays // the trash never shows locked items
    } catch {
      if !quiet { loadError = error.localizedDescription }
    }
  }

  /** Turns search on (one model for everyone; explicit search, where allowed, is a switch in Settings). */
  func turnOnSearch() {
    settings.searchAsked = true
    settings.search = true
  }

  /** The library changed: the background work gets the new list (search and export without the locked folder; the
   *  watched folders also know the locked items' names and sizes, so a file of one isn't uploaded again into the
   *  library). */
  private func libraryChanged(all: [Item]) {
    guard let vault else { return }
    watcher.remember(library: all)
    webdav.libraryChanged(all)
    search.libraryChanged(vault: vault, items: items, settings: settings)
    exporter.libraryChanged(vault: vault, items: items, albums: albums, settings: settings,
                            locked: Set(Folders.splitLocked(all).locked.map(\.id)))
    backfillLastUpload()
  }

  /** The session this Mac last sent its newest upload time for (CipherfilmCore LastUpload), in the account's folder. */
  private struct LastUploadSent: Codable { var session: String }
  /** once per app start and session: an older server without the route isn't asked at every load */
  private var lastUploadTried: String?

  /** Sends the newest upload of the watched folders once for this session, after the library loaded: the server only
   *  records upload times since the storage overview came, so it showed none for this Mac. Nothing when there is none. */
  private func backfillLastUpload() {
    guard let api, let me, let session = me.session_id, lastUploadTried != session else { return }
    lastUploadTried = session
    let file = AccountFile<LastUploadSent>(userId: me.user.id, name: "last-upload.json")
    let at = LastUpload.time(watcher.lastUpload(me.user.id))
    guard LastUpload.due(me: me, sentFor: file.read()?.session, at: at) else { return }
    Task {
      do {
        try await LastUpload.send(api: api, at: at)
        // signed out meanwhile: nothing written into a folder that was deleted
        guard self.me?.user.id == me.user.id else { return }
        file.writeIfPresent(LastUploadSent(session: session))
      } catch { /* an older server, or offline: tried again at the next start */ }
    }
  }

  private func settingsChanged(from old: AccountSettings) {
    watcher.configure(api: api!, userId: me!.user.id, settings: settings)
    webdav.configure(api: api!, userId: me!.user.id, settings: settings, unlocked: phase == .unlocked)
    if settings.watchOn && !old.watchOn && phase == .unlocked, let vault { // before its first pass
      watcher.remember(library: items)
      Task { let all = await vault.currentLibrary(); if self.vault === vault { watcher.remember(library: all.isEmpty ? items : all) } }
    }
    if let vault {
      search.libraryChanged(vault: vault, items: items, settings: settings)
      exporter.libraryChanged(vault: vault, items: items, albums: albums, settings: settings)
    }
  }

  // ---- changes ----

  func perform(_ what: @escaping (Vault) async throws -> Void) {
    guard let vault else { return }
    Task {
      do { try await what(vault) } catch { self.loadError = error.localizedDescription }
      await self.refresh(quiet: true)
    }
  }

  func setFavorite(_ ids: [String], _ on: Bool) {
    for id in ids { if var it = byId[id] { it.favorite = on; byId[id] = it } }
    items = items.map { ids.contains($0.id) ? (byId[$0.id] ?? $0) : $0 }
    perform { try await $0.setFavorite(ids, on) }
  }

  func moveToTrash(_ ids: [String]) {
    // locked items aren't trashed (the trash never shows them): they are deleted for good after a confirmation
    let locked = ids.filter { lockedById[$0] != nil }
    if !locked.isEmpty { confirmLockedDelete = locked }
    let ids = ids.filter { lockedById[$0] == nil }
    guard !ids.isEmpty else { return }
    let gone = Set(ids)
    setItems(items.filter { !gone.contains($0.id) })
    perform { try await $0.trash(ids) }
  }

  func restore(_ ids: [String]) {
    let back = Set(ids)
    trash.removeAll { back.contains($0.id) }
    perform { try await $0.restore(ids) }
  }

  func purge(_ ids: [String]) {
    let gone = Set(ids)
    trash.removeAll { gone.contains($0.id) }
    perform { try await $0.purge(ids) }
  }

  // ---- uploads (drag and drop, the file picker): item keys under the master key ----
  // The queue is kept in the account's folder (file paths only), so a quit, restart or lock doesn't lose it: it goes on
  // after the next unlock. A file whose upload was cut off starts again (the server drops the unfinished one).

  private var uploading = 0
  var uploadsPaused = false { didSet { if !uploadsPaused { pump() } } }
  /** the account the queue in memory belongs to */
  private var uploadsOwner: String?
  private var queueFile: AccountFile<[UploadJob]>? { me.map { AccountFile(userId: $0.user.id, name: "uploads.json") } }

  private func saveQueue() { queueFile?.write(uploads.filter { $0.state != .done }) }

  private func restoreUploads() {
    if uploadsOwner != me?.user.id { uploads = []; uploadsPaused = false }
    uploadsOwner = me?.user.id
    guard uploads.isEmpty, let saved = queueFile?.read(), !saved.isEmpty else { Inbox.sweep(keeping: uploads.map(\.url)); pump(); return }
    uploads = saved.map { var j = $0; if j.state == .running { j.state = .waiting; j.done = 0 }; return j }
    Inbox.sweep(keeping: uploads.map(\.url))
    pump()
  }

  func upload(_ urls: [URL]) {
    let urls = urls.map(Inbox.keep)
    var files: [URL] = []
    for u in urls {
      var dir: ObjCBool = false
      guard FileManager.default.fileExists(atPath: u.path, isDirectory: &dir) else { continue }
      if dir.boolValue {
        let e = FileManager.default.enumerator(at: u, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles, .skipsPackageDescendants])
        while let f = e?.nextObject() as? URL { if Media.isMedia(f) { files.append(f) } }
      } else {
        files.append(u)
      }
    }
    // the same file twice in the queue goes up once
    if uploadsOwner == nil { uploadsOwner = me?.user.id }
    let queued = Set(uploads.filter { $0.state != .done }.map(\.url.path))
    uploads.removeAll { $0.state == .done }
    // the file's size up front, so the bytes left are known before each one starts
    uploads += files.filter { !queued.contains($0.path) }.map { f in
      let size: Int = (try? f.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 1
      return UploadJob(url: f, total: Int64(max(1, size)))
    }
    saveQueue()
    pump()
  }

  func clearFinishedUploads() {
    uploads.removeAll {
      if case .running = $0.state { return false }; if case .waiting = $0.state { return false }
      Inbox.drop($0.url); return true
    }
    saveQueue()
  }

  func retry(_ id: UUID? = nil) {
    for i in uploads.indices where id == nil || uploads[i].id == id {
      if case .failed = uploads[i].state { uploads[i].state = .waiting; uploads[i].done = 0 }
    }
    saveQueue()
    pump()
  }

  func cancelUpload(_ id: UUID) {
    uploads.removeAll { if $0.id == id && $0.state != .running { Inbox.drop($0.url); return true }; return false }
    saveQueue()
  }

  private func pump() {
    guard let vault, let api, !uploadsPaused, phase == .unlocked, uploadsOwner == vault.userId else { return }
    while uploading < 4, let i = uploads.firstIndex(where: { $0.state == .waiting }) {
      uploading += 1
      uploads[i].state = .running
      let job = uploads[i]
      saveQueue()
      Task {
        do {
          guard FileManager.default.fileExists(atPath: job.url.path) else { throw APIError(status: -1, message: "The file is no longer there.") }
          let master = try vault.masterKey()
          // reading, encrypting and thumbnailing run off the main thread; progress comes back to it
          let url = job.url, id = job.id
          _ = try await Task.detached(priority: .userInitiated) {
            try await Uploader.upload(url, api: api, wrap: .master(master), live: { if !vault.isOpen { throw Stopped() } }) { done, total in
              Task { @MainActor in
                if let k = AppModel.shared.uploads.firstIndex(where: { $0.id == id }) { AppModel.shared.uploads[k].done = done; AppModel.shared.uploads[k].total = total }
              }
            }
          }.value
          if url.path.hasPrefix(Inbox.dir.path) { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
          self.finish(job.id, .done)
        } catch is Stopped {
          self.finish(job.id, .waiting) // locked: goes on after the next unlock
        } catch {
          self.finish(job.id, .failed(error.localizedDescription))
        }
      }
    }
  }

  private func finish(_ id: UUID, _ state: UploadJob.State) {
    uploading -= 1
    if let k = uploads.firstIndex(where: { $0.id == id }) { uploads[k].state = state; if state == .waiting { uploads[k].done = 0 } }
    saveQueue()
    pump()
    if !uploads.contains(where: { $0.state == .running }) {
      Task { await refresh(quiet: true) }
      if !uploads.contains(where: { $0.state == .waiting }) {
        let ok = uploads.filter { $0.state == .done }.count, bad = uploads.filter { if case .failed = $0.state { return true }; return false }.count
        if ok + bad > 0 { Notifier.post("Upload finished", bad == 0 ? "\(ok) item\(ok == 1 ? "" : "s") encrypted and uploaded." : "\(ok) uploaded, \(bad) failed.") }
      }
    }
  }

  /** Something runs in the background: the menu-bar icon shows a dot. */
  var busy: Bool {
    uploadProgress != nil || exporter.phase == .working || watcher.running || webdav.running || [.download, .indexing].contains(search.phase)
  }

  var uploadProgress: (done: Int, total: Int, fraction: Double)? {
    let active = uploads
    guard active.contains(where: { $0.state == .running || $0.state == .waiting }) else { return nil }
    let done = active.filter { $0.state == .done }.count
    let bytesTotal = active.reduce(Int64(0)) { $0 + max(1, $1.total) }
    let bytesDone = active.reduce(Int64(0)) { $0 + ($1.state == .done ? max(1, $1.total) : $1.done) }
    return (done, active.count, Double(bytesDone) / Double(max(1, bytesTotal)))
  }

  /** The bytes of the upload queue: up so far, and in all. */
  var uploadBytes: (done: Int64, total: Int64) {
    uploads.reduce((Int64(0), Int64(0))) { acc, j in
      let t = max(1, j.total)
      return (acc.0 + (j.state == .done ? t : min(j.done, t)), acc.1 + t)
    }
  }
}
