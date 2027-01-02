package main

// Helpers only the tests use: they stay out of the server binary.

import (
	"context"
	"encoding/binary"
)

// usedBytes is the account's counter: one row read, whatever the size of its library.
func (a *App) usedBytes(userID string) int64 {
	var used int64
	a.db.QueryRow(`SELECT used_bytes FROM users WHERE id=?`, userID).Scan(&used)
	return used
}

// verifySecret is verifySecretCtx outside a request.
func verifySecret(stored, secretB64 string) bool {
	good, _ := verifySecretCtx(context.Background(), false, stored, secretB64)
	return good
}

// encode writes the roster's payload, so the tests and parseRoster agree on the layout.
func (r *roster) encode() []byte {
	p := append([]byte{}, id16(r.ShareID)...)
	p = append(p, id16(r.OwnerID)...)
	p = append(p, r.Kind)
	p = binary.BigEndian.AppendUint64(p, r.Seq)
	p = binary.BigEndian.AppendUint32(p, r.Epoch)
	p = append(p, r.NameHash[:]...)
	p = binary.BigEndian.AppendUint16(p, uint16(len(r.Members)))
	for _, m := range r.Members {
		p = append(p, id16(m.UserID)...)
		p = append(p, m.FP[:]...)
		p = append(p, m.GrantHash[:]...)
		p = append(p, m.Role)
	}
	p = binary.BigEndian.AppendUint16(p, uint16(len(r.Links)))
	for _, l := range r.Links {
		p = append(p, id16(l.LinkID)...)
		p = append(p, l.KeyHash[:]...)
		p = binary.BigEndian.AppendUint64(p, l.ExpiresAt)
		p = append(p, l.HasPassword)
	}
	return p
}

// testItemDir is itemDir for an id the test knows is valid.
func (a *App) testItemDir(id string) string {
	dir, err := a.itemDir(id)
	if err != nil {
		panic(err)
	}
	return dir
}
