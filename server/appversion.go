package main

import (
	"net/http"
	"regexp"
	"strconv"
)

// Which version of the Android app a session runs, as far as the clients need it: an app older than 2.15.0 can't open
// item keys sealed with version 3 (X-Wing), so the clients seal an account's leftover version-2 keys again with
// version 3 only while none of its signed-in Android apps is older (docs/CRYPTO.md section 3). The app says its version
// in X-CF-App with every request (from this version on); a session of the Android app that never said it (2.15.0 and
// older) counts as old. The version is only what the device says: a decision that only holds back a client's own
// re-sealing, never one the server takes on the device's word.

// appVersionRe: "2.16.0", maybe with a suffix ("2.16.0-rc1"); anything else is not stored.
var appVersionRe = regexp.MustCompile(`^(\d{1,4})\.(\d{1,4})\.(\d{1,4})[0-9A-Za-z.+-]{0,20}$`)

// appVersion is the version the Android app sent with the request, "" when none (or not of the expected form).
func appVersion(r *http.Request) string {
	if r == nil {
		return ""
	}
	v := r.Header.Get("X-CF-App")
	if !appVersionRe.MatchString(v) {
		return ""
	}
	return v
}

// noteAppVersion keeps the session's app version current: the app is updated while its session stays.
func (a *App) noteAppVersion(r *http.Request, s *session) {
	if v := appVersion(r); v != "" && v != s.AppVersion {
		a.db.Exec(`UPDATE sessions SET app_version=? WHERE id_hash=?`, v, s.IDHash)
		s.AppVersion = v
	}
}

// v3Readers is the first Android app version that opens version-3 keys.
var v3Readers = [3]int{2, 15, 0}

// appBelow says whether a version string is older than want; one that can't be read counts as older.
func appBelow(v string, want [3]int) bool {
	m := appVersionRe.FindStringSubmatch(v)
	if m == nil {
		return true
	}
	for i := range 3 {
		n, _ := strconv.Atoi(m[i+1])
		if n != want[i] {
			return n < want[i]
		}
	}
	return false
}

// isAndroidApp: a session of the Android app, by what it calls itself (deviceName: "<model> (Android app)" from
// X-CF-Device, or "Android app" from okhttp's User-Agent) or because it said its app version.
func isAndroidApp(device, appVer string) bool {
	if appVer != "" || device == "Android app" {
		return true
	}
	const tail = "(Android app)"
	return len(device) >= len(tail) && device[len(device)-len(tail):] == tail
}

// oldAndroidApps says whether any live session of the account is an Android app older than 2.15.0, or one that didn't
// say its version. Sessions past their end or unused for longer than the account allows don't count (they are signed
// out at their next request).
func (a *App) oldAndroidApps(userID string) bool {
	now := a.now().Unix()
	var idle int
	scanned(a.db.QueryRow(`SELECT device_idle_days FROM users WHERE id=?`, userID).Scan(&idle))
	rows, err := a.db.Query(`SELECT device, app_version FROM sessions WHERE user_id=? AND expires_at>=? AND last_seen>=?`,
		userID, now, now-idleLimit(idle))
	if err != nil {
		return true
	}
	defer rows.Close()
	for rows.Next() {
		var device, v string
		if rows.Scan(&device, &v) != nil {
			return true
		}
		if isAndroidApp(device, v) && appBelow(v, v3Readers) {
			return true
		}
	}
	return rows.Err() != nil
}
