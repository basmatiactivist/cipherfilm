package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// listPage and pageBytes bound one list response, in rows and in the bytes of their encrypted fields: a library is
// fetched page by page (?after=<next of the previous page>), so its size never decides how much memory one request
// takes. listPerUser bounds how many pages of one account are built and sent at a time; more wait their turn.
// listsInAll bounds the pages of all accounts that read the database at a time: fewer than its pooled connections
// (store.go, SetMaxOpenConns(4)), so list pages, however many and however large the libraries, always leave one for
// everything else, starting with each request's session lookup. A page gives its place up when it starts sending.
var (
	// vars for the tests of paging
	listPage  = 2000
	pageBytes = 4 << 20
)

const (
	listPerUser   = 2
	listWriteTime = 5 * time.Minute
)

// listing runs a list handler in its turn (see listPerUser). A client that stops reading is cut off after
// listWriteTime, so it cannot hold its turn and its page for ever.
func (a *App) listing(h func(http.ResponseWriter, *http.Request, *user, *session)) func(http.ResponseWriter, *http.Request, *user, *session) {
	return func(w http.ResponseWriter, r *http.Request, u *user, s *session) {
		key := u.ID
		a.listMu.Lock()
		turn := a.lists[key]
		if turn == nil {
			turn = make(chan struct{}, listPerUser)
			a.lists[key] = turn
		}
		a.listMu.Unlock()
		select {
		case turn <- struct{}{}:
			defer func() { <-turn }()
		case <-r.Context().Done():
			fail(w, 503, "busy, try again")
			return
		}
		select {
		case listsInAll <- struct{}{}:
		case <-r.Context().Done():
			fail(w, 503, "busy, try again")
			return
		}
		var once sync.Once
		free := func() { once.Do(func() { <-listsInAll }) }
		defer free()
		http.NewResponseController(w).SetWriteDeadline(time.Now().Add(listWriteTime))
		h(&freeOnWrite{ResponseWriter: w, free: free}, r, u, s)
	}
}

var listsInAll = make(chan struct{}, 3)

// freeOnWrite gives the page's place among listsInAll up when the answer starts: its database work is done then, and a
// slow reader must not keep other accounts' pages waiting.
type freeOnWrite struct {
	http.ResponseWriter
	free func()
}

func (f *freeOnWrite) WriteHeader(code int) {
	f.free()
	f.ResponseWriter.WriteHeader(code)
}

func (f *freeOnWrite) Write(b []byte) (int, error) {
	f.free()
	return f.ResponseWriter.Write(b)
}

func (f *freeOnWrite) Unwrap() http.ResponseWriter { return f.ResponseWriter }

// pageAfter reads the ?after cursor: "<timestamp>.<id>" of the last item on the previous page.
func pageAfter(r *http.Request) (ts int64, id string, has, ok bool) {
	v := r.URL.Query().Get("after")
	if v == "" {
		return 0, "", false, true
	}
	t, i, found := strings.Cut(v, ".")
	n, err := strconv.ParseInt(t, 10, 64)
	if !found || err != nil || !idRe.MatchString(i) {
		return 0, "", false, false
	}
	return n, i, true, true
}

func (a *App) listItems(w http.ResponseWriter, r *http.Request, u *user, s *session) {
	if r.URL.Query().Has("since") {
		left, unlimited := a.quotaLeft(u.ID)
		a.listSince(w, r, u, false, map[string]any{"quota_left": left, "unlimited": unlimited})
		return
	}
	ts, after, has, ok := pageAfter(r)
	if !ok {
		fail(w, 400, "invalid request")
		return
	}
	// read before the rows: whatever changes while the pages load comes with the client's first ?since
	st, err := a.syncState(u.ID)
	if err != nil {
		serverError(w, err)
		return
	}
	// items_lib holds only the library's rows in its order, and the cursor is a range of it: a page reads its own
	// rows, not the trash or the pages before it
	q, args := `SELECT id,kind,size_bytes,segment_count,wrapped_item_key,meta_enc,has_thumb,has_preview,created_at,favorite FROM items INDEXED BY items_lib
		WHERE user_id=? AND state='ready' AND trashed_at IS NULL`, []any{u.ID}
	if has {
		q, args = q+` AND created_at <= ? AND (created_at < ? OR id > ?)`, append(args, ts, ts, after)
	}
	rows, err := a.db.QueryContext(r.Context(), q+` ORDER BY created_at DESC, id LIMIT ?`, append(args, listPage)...)
	if err != nil {
		serverError(w, err)
		return
	}
	defer rows.Close()
	out := []map[string]any{}
	next := ""
	sent := 0 // bytes of encrypted fields on this page
	for sent < pageBytes && rows.Next() {
		var id, kind, key, meta string
		var size, count, created int64
		var th, pv, fav bool
		if rows.Scan(&id, &kind, &size, &count, &key, &meta, &th, &pv, &created, &fav) == nil {
			out = append(out, map[string]any{"id": id, "kind": kind, "size": size, "segment_count": count, "wrapped_item_key": key, "meta_enc": meta, "has_thumb": th, "has_preview": pv, "created_at": created, "favorite": fav})
			next = fmt.Sprintf("%d.%s", created, id)
			sent += len(key) + len(meta)
		}
	}
	if !donePage(w, rows) {
		return
	}
	if len(out) < listPage && sent < pageBytes {
		next = ""
	}
	var left int64
	var unlimited bool
	left, unlimited = a.quotaLeft(u.ID)
	writeJSON(w, 200, map[string]any{"items": out, "next": next, "quota_left": left, "unlimited": unlimited, "cursor": st.cursor(st.rev)})
}

// donePage ends the reading of a list page. A page cut at pageBytes leaves rows unread, and open rows keep one of
// the few pooled database connections: it goes back before any further query and before the (possibly slow) write.
func donePage(w http.ResponseWriter, rows *sql.Rows) bool {
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, err)
		return false
	}
	return true
}
