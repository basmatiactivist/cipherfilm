package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"

	"cipherfilm-tools/internal/cfcrypto"
)

// ../decrypt/testdata/comments.json was written by the web app's code (web/src/crypto/vectors.gen.test.ts): Go derives the
// comment keys, walks the chain back one epoch, opens every comment, rebuilds the signed payload byte for byte and
// verifies both signature halves, and refuses a comment that was altered, moved or attributed to someone else.

type commentVec struct {
	Text      string  `json:"text"`
	ItemID    *string `json:"item_id"`
	CommentID string  `json:"comment_id"`
	TS        uint64  `json:"ts"`
	Epoch     uint32  `json:"epoch"`
	CT        string  `json:"ct"`
	Payload   string  `json:"payload"`
	Sig       string  `json:"sig"`
}

func TestCommentVectors(t *testing.T) {
	raw, err := os.ReadFile("../../decrypt/testdata/comments.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		ShareID    string `json:"share_id"`
		AuthorID   string `json:"author_id"`
		AuthorPK   string `json:"author_sig_pubkey"`
		Epoch      uint32 `json:"epoch"`
		ShareKey   string `json:"share_key"`
		CommentKey string `json:"comment_key"`
		Prev       struct {
			Epoch      uint32 `json:"epoch"`
			CommentKey string `json:"comment_key"`
			Wrap       string `json:"wrap"`
		} `json:"prev"`
		Item, Album, Old commentVec
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	ks, _ := hex.DecodeString(v.ShareKey)
	ck, err := commentKey(ks, v.Epoch)
	if err != nil || hex.EncodeToString(ck) != v.CommentKey {
		t.Fatalf("comment key %x %v", ck, err)
	}
	prev, err := openPrevCommentKey(b64d(t, v.Prev.Wrap), ck, v.ShareID, v.Prev.Epoch)
	if err != nil || hex.EncodeToString(prev) != v.Prev.CommentKey {
		t.Fatalf("prev key %v", err)
	}
	if _, err := openPrevCommentKey(b64d(t, v.Prev.Wrap), ck, v.ShareID, v.Prev.Epoch+1); err == nil {
		t.Fatal("chain link opened for another epoch")
	}
	pk := b64d(t, v.AuthorPK)
	for _, c := range []commentVec{v.Item, v.Album, v.Old} {
		key := ck
		if c.Epoch == v.Prev.Epoch {
			key = prev
		}
		p := commentPlace{ShareID: v.ShareID, Epoch: c.Epoch, CommentID: c.CommentID, AuthorID: v.AuthorID, TS: c.TS}
		if c.ItemID != nil {
			p.ItemID = *c.ItemID
		}
		ct := b64d(t, c.CT)
		text, err := openComment(ct, key, p)
		if err != nil || text != c.Text {
			t.Fatalf("open %q: %q %v", c.Text, text, err)
		}
		pl, _ := commentPayload(p, ct)
		if !bytes.Equal(pl, b64d(t, c.Payload)) {
			t.Fatalf("payload of %q differs", c.Text)
		}
		sig := b64d(t, c.Sig)
		if !verifyComment(pk, p, ct, sig) {
			t.Fatalf("signature of %q", c.Text)
		}
		// moved, re-dated, re-attributed, altered: refused
		for _, q := range []commentPlace{
			{p.ShareID, p.Epoch, "ffffffffffffffffffffffffffffffff", p.CommentID, p.AuthorID, p.TS},
			{p.ShareID, p.Epoch, p.ItemID, p.CommentID, p.AuthorID, p.TS + 1},
			{p.ShareID, p.Epoch, p.ItemID, p.CommentID, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", p.TS},
		} {
			if verifyComment(pk, q, ct, sig) {
				t.Fatalf("signature held for a changed place %+v", q)
			}
			if q.ItemID != p.ItemID || q.AuthorID != p.AuthorID {
				if _, err := openComment(ct, key, q); err == nil {
					t.Fatal("opened at another place")
				}
			}
		}
		bad := append([]byte{}, ct...)
		bad[30] ^= 1
		if verifyComment(pk, p, bad, sig) {
			t.Fatal("signature held for altered ciphertext")
		}
		if _, err := openComment(bad, key, p); err == nil {
			t.Fatal("altered ciphertext opened")
		}
	}
}

func b64d(t *testing.T, s string) []byte {
	t.Helper()
	b, err := cfcrypto.B64.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func commentKey(shareKey []byte, epoch uint32) ([]byte, error) {
	if len(shareKey) != shareKeyLen || epoch == 0 || epoch > 0x7fffffff {
		return nil, errors.New("bad share key or epoch")
	}
	return cfcrypto.Derive(shareKey, "SHARECMT", uint64(epoch)), nil
}
