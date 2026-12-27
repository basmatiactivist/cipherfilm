package main

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"strconv"
	"unicode/utf8"
)

// Comments in shared albums (docs/SHARING.md section 18), the reading side: the comment key of an epoch, the chain to
// older epochs' keys, opening a comment and checking its author's signature. The byte formats equal
// web/src/crypto/comment.ts; testdata/comments.json pins them.
//   K_C(e)  = KDF(K_S(e), "SHARECMT", e)
//   ct      = wrap(pad(UTF-8 text, 64), K_C(e), "share/comment", share_id ":" e ":" (item_id | "album") ":" comment_id ":" author_id)
//   P       = id16(share_id) || u32(e) || u8(1 album, 2 item) || id16(item_id or zeros) || id16(comment_id) || id16(author_id)
//             || u64(ts) || H(ct)
//   sig     = sign("cipherfilm/comment/v1", P)
//   prev(e) = wrap(K_C(e), K_C(e+1), "wrap/share/cprev", share_id ":" e)

const (
	commentSignLabel = "cipherfilm/comment/v1"
	maxCommentCT     = 4073
	maxCommentChars  = 1000
)

func commentKey(shareKey []byte, epoch uint32) ([]byte, error) {
	if len(shareKey) != shareKeyLen || epoch == 0 || epoch > 0x7fffffff {
		return nil, errors.New("bad share key or epoch")
	}
	return kdfDerive(shareKey, "SHARECMT", uint64(epoch)), nil
}

type commentPlace struct {
	ShareID   string
	Epoch     uint32
	ItemID    string // "" for the album
	CommentID string
	AuthorID  string
	TS        uint64
}

func (p commentPlace) check() error {
	if shareIDs(p.ShareID, p.CommentID, p.AuthorID) != nil || (p.ItemID != "" && shareIDs(p.ItemID) != nil) || p.Epoch == 0 {
		return errors.New("bad comment place")
	}
	return nil
}

func (p commentPlace) ad() string {
	t := p.ItemID
	if t == "" {
		t = "album"
	}
	return epochAD(p.ShareID, p.Epoch) + ":" + t + ":" + p.CommentID + ":" + p.AuthorID
}

// openComment opens a comment's text for its place; a malformed or misplaced one fails.
func openComment(ct, ck []byte, p commentPlace) (string, error) {
	if err := p.check(); err != nil {
		return "", err
	}
	if len(ct) > maxCommentCT || len(ct) < 1+24+16+64 || (len(ct)-1-24-16)%64 != 0 {
		return "", errors.New("bad comment")
	}
	padded, err := open(ct, ck, "share/comment", p.ad())
	if err != nil {
		return "", err
	}
	t, err := unpad(padded)
	if err != nil || !utf8.Valid(t) || utf8.RuneCount(t) == 0 || utf8.RuneCount(t) > maxCommentChars {
		return "", errors.New("bad comment text")
	}
	return string(t), nil
}

func commentPayload(p commentPlace, ct []byte) ([]byte, error) {
	if err := p.check(); err != nil {
		return nil, err
	}
	id := func(h string) []byte {
		if h == "" {
			return make([]byte, 16)
		}
		b, _ := hex.DecodeString(h)
		return b
	}
	out := id(p.ShareID)
	out = binary.BigEndian.AppendUint32(out, p.Epoch)
	if p.ItemID == "" {
		out = append(out, 1)
	} else {
		out = append(out, 2)
	}
	out = append(out, id(p.ItemID)...)
	out = append(out, id(p.CommentID)...)
	out = append(out, id(p.AuthorID)...)
	out = binary.BigEndian.AppendUint64(out, p.TS)
	return append(out, hash32(ct)...), nil
}

// verifyComment: both halves of the author's signature verify over the comment's place and ciphertext.
func verifyComment(authorSigPubkey []byte, p commentPlace, ct, sig []byte) bool {
	pl, err := commentPayload(p, ct)
	return err == nil && verifySig(authorSigPubkey, commentSignLabel, pl, sig)
}

// openPrevCommentKey opens the comment key of epoch oldEpoch from the next epoch's.
func openPrevCommentKey(blob, newCK []byte, shareID string, oldEpoch uint32) ([]byte, error) {
	if shareIDs(shareID) != nil || oldEpoch == 0 {
		return nil, errors.New("bad request")
	}
	return openKey32(blob, newCK, "wrap/share/cprev", shareID+":"+strconv.FormatUint(uint64(oldEpoch), 10))
}
