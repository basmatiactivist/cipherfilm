package main

import (
	"errors"
	"fmt"
	"path/filepath"
	"testing"
)

// isUniqueViolation tells a duplicate row (UNIQUE column or primary key) from every other error, wrapped or not.
func TestIsUniqueViolation(t *testing.T) {
	db, err := openDB(filepath.Join(t.TempDir(), "u.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE u (id TEXT PRIMARY KEY, email TEXT UNIQUE, n INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO u VALUES ('a','a@x.org',1)`); err != nil {
		t.Fatal(err)
	}
	_, dupEmail := db.Exec(`INSERT INTO u VALUES ('b','a@x.org',1)`)
	_, dupID := db.Exec(`INSERT INTO u VALUES ('a','b@x.org',1)`)
	_, notNull := db.Exec(`INSERT INTO u VALUES ('c','c@x.org',NULL)`)
	_, noTable := db.Exec(`INSERT INTO nope VALUES (1)`)
	for name, c := range map[string]struct {
		err  error
		want bool
	}{
		"unique column": {dupEmail, true}, "primary key": {dupID, true}, "wrapped": {fmt.Errorf("insert: %w", dupEmail), true},
		"not null": {notNull, false}, "no table": {noTable, false}, "other": {errors.New("UNIQUE but not from SQLite"), false}, "nil": {nil, false},
	} {
		if got := isUniqueViolation(c.err); got != c.want {
			t.Errorf("%s (%v): %v, want %v", name, c.err, got, c.want)
		}
	}
}
