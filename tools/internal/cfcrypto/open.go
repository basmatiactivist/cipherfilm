package cfcrypto

// The decrypting side of segments (docs/CRYPTO.md §4), for cipherfilm-decrypt and `cipherfilm export`; the web app's
// and Android's readers are web/src/crypto/file.ts and VideoVault.kt.

import (
	"crypto/subtle"
	"encoding/binary"
	"errors"

	"golang.org/x/crypto/poly1305"
)

var (
	ErrSegment          = errors.New("segment failed verification")
	ErrSegmentTruncated = errors.New("segment truncated")
)

// pull is crypto_secretstream_xchacha20poly1305_pull: it checks one chunk's tag and decrypts it.
func (s *ssState) pull(c, ad []byte) (msg []byte, tag byte, err error) {
	if len(c) < SSABytes {
		return nil, 0, errors.New("chunk too short")
	}
	mlen := len(c) - SSABytes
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
	// libsodium pads with (0x10 - 64 + mlen) & 0xf zero bytes, which equals mlen & 0xf. It is not the usual
	// "round up to 16" rule, and it is part of the format, so it has to be copied exactly.
	mac.Write(make([]byte, mlen&0xf))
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
	for i := 0; i < 4; i++ { // increment the 32-bit little-endian counter
		s.nonce[i]++
		if s.nonce[i] != 0 {
			break
		}
	}
	return msg, tag, nil
}

// DecryptSegment verifies and decrypts segment i of an item whose plaintext is total bytes long. Anything that does not
// authenticate under the item key, the item id, the index, the count and the total size is refused whole. Like the
// apps' readers (web/src/crypto/file.ts, VideoVault.kt), it takes any tag but the last chunk's TAG_FINAL as "more
// follows".
func DecryptSegment(itemKey []byte, itemID string, i, count, total int64, blob []byte) ([]byte, error) {
	want := SegmentPlainLen(total, i)
	if total < 0 || i < 0 || i >= count || count != SegmentCount(total) || int64(len(blob)) != CipherLen(want) {
		return nil, ErrSegment
	}
	st := ssInit(Derive(itemKey, "ITEMSEGM", uint64(i)), blob[:SSHeader])
	ad := SegAD(itemID, i, count, total)
	out := make([]byte, 0, want)
	o := int64(SSHeader)
	for {
		end := min(o+ChunkSize+SSABytes, int64(len(blob)))
		m, tag, err := st.pull(blob[o:end], ad)
		if err != nil {
			return nil, ErrSegment
		}
		out = append(out, m...)
		o = end
		if tag == TagFinal {
			break
		}
		if o >= int64(len(blob)) {
			return nil, ErrSegmentTruncated
		}
	}
	if o != int64(len(blob)) || int64(len(out)) != want {
		return nil, ErrSegment
	}
	return out, nil
}

func DecryptAlbumName(blob, master []byte, albumID string) (string, error) {
	padded, err := Open(blob, Derive(master, "ALBUMNAM", 0), "album/name", albumID)
	if err != nil {
		return "", err
	}
	n, err := Unpad(padded)
	return string(n), err
}
