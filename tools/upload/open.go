package main

// The decrypting side of the file format (docs/CRYPTO.md §4), for `cipherfilm export`. It follows tools/decrypt/crypto.go
// line for line; tools/decrypt keeps its own copy on purpose (it must build and run with nothing else). Both are
// checked against the vectors the web app wrote (tools/decrypt/testdata/vectors.json).

import (
	"crypto/subtle"
	"encoding/binary"
	"errors"

	"golang.org/x/crypto/poly1305"
)

var errSegment = errors.New("segment failed verification")

// pull is crypto_secretstream_xchacha20poly1305_pull: it checks one chunk's tag and decrypts it.
func (s *ssState) pull(c, ad []byte) (msg []byte, tag byte, err error) {
	if len(c) < ssABytes {
		return nil, 0, errors.New("chunk too short")
	}
	mlen := len(c) - ssABytes
	block := make([]byte, 64)
	s.stream(0).XORKeyStream(block, block)
	var pk [32]byte
	copy(pk[:], block[:32])
	tb := make([]byte, 64)
	tb[0] = c[0]
	s.stream(1).XORKeyStream(tb, tb)
	tag = tb[0]
	tb[0] = c[0]
	mac := poly1305.New(&pk)
	mac.Write(ad)
	mac.Write(pad16(len(ad)))
	mac.Write(tb)
	mac.Write(c[1 : 1+mlen])
	mac.Write(make([]byte, mlen&0xf)) // libsodium's (0x10 - 64 + mlen) & 0xf, see tools/decrypt/crypto.go
	var l [16]byte
	binary.LittleEndian.PutUint64(l[0:], uint64(len(ad)))
	binary.LittleEndian.PutUint64(l[8:], uint64(64+mlen))
	mac.Write(l[:])
	sum := mac.Sum(nil)
	if subtle.ConstantTimeCompare(sum, c[1+mlen:]) != 1 {
		return nil, 0, errors.New("authentication failed")
	}
	msg = make([]byte, mlen)
	s.stream(2).XORKeyStream(msg, c[1:1+mlen])
	for i := 0; i < 8; i++ {
		s.nonce[4+i] ^= sum[i]
	}
	for i := 0; i < 4; i++ {
		s.nonce[i]++
		if s.nonce[i] != 0 {
			break
		}
	}
	return msg, tag, nil
}

// decryptSegment verifies and decrypts segment i of an item whose plaintext is total bytes long. Anything that does not
// authenticate under the item key, the item id, the index, the count and the total size is refused whole.
func decryptSegment(itemKey []byte, itemID string, i, count, total int64, blob []byte) ([]byte, error) {
	want := int64(0)
	if total > 0 && i >= 0 && i < count {
		want = segmentPlainLen(total, i)
	}
	if total < 0 || i < 0 || i >= count || count != segmentCount(total) || want < 0 || int64(len(blob)) != cipherLen(want) {
		return nil, errSegment
	}
	st := ssInit(kdfDerive(itemKey, "ITEMSEGM", uint64(i)), blob[:ssHeader])
	ad := segAD(itemID, i, count, total)
	out := make([]byte, 0, want)
	o := int64(ssHeader)
	for {
		end := min(o+chunkSize+ssABytes, int64(len(blob)))
		m, tag, err := st.pull(blob[o:end], ad)
		if err != nil {
			return nil, errSegment
		}
		out = append(out, m...)
		o = end
		if tag == tagFinal {
			break
		}
		if tag != tagMessage || o >= int64(len(blob)) {
			return nil, errSegment
		}
	}
	if o != int64(len(blob)) || int64(len(out)) != want {
		return nil, errSegment
	}
	return out, nil
}

// album names: seal(pad(name, 64), KDF(master, "ALBUMNAM", 0), "album/name", album id), web/src/crypto/item.ts
func encryptAlbumName(name string, master []byte, albumID string) []byte {
	return seal(pad([]byte(name), 64), kdfDerive(master, "ALBUMNAM", 0), "album/name", albumID)
}

func decryptAlbumName(blob, master []byte, albumID string) (string, error) {
	padded, err := open(blob, kdfDerive(master, "ALBUMNAM", 0), "album/name", albumID)
	if err != nil {
		return "", err
	}
	n, err := unpad(padded)
	return string(n), err
}
