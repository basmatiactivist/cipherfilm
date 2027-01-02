package cfcrypto

// The KDF, wrapped blobs, padding and the encrypting side of segments, ported from web/src/crypto (kdf.ts, wrap.ts,
// item.ts, file.ts).

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"strings"

	"github.com/dchest/blake2b"
	"golang.org/x/crypto/chacha20"
	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/poly1305"
)

const (
	SegPlain  = 4 * 1024 * 1024
	ChunkSize = 64 * 1024
	SSHeader  = 24
	SSABytes  = 17
	MetaPad   = 256
	WrapNonce = 24
	MaxSealed = 1 << 30 // wrapped keys, metadata, thumbnails and previews: far below this, and the size arithmetic stays in range

	TagMessage = 0
	TagFinal   = 3
)

var B64 = base64.RawURLEncoding

type KDFParams struct {
	Alg  string `json:"alg"`
	V    int    `json:"v"`
	Ops  int    `json:"ops"`
	Mem  int    `json:"mem"` // bytes
	Salt string `json:"salt"`
}

func RandBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

// Derive is libsodium's crypto_kdf_derive_from_key: keyed BLAKE2b with the subkey id as salt and the context as personalisation.
func Derive(key []byte, ctx string, id uint64) []byte {
	salt := make([]byte, 16)
	binary.LittleEndian.PutUint64(salt, id)
	person := make([]byte, 16)
	copy(person, ctx)
	h, err := blake2b.New(&blake2b.Config{Size: 32, Key: key, Salt: salt, Person: person})
	if err != nil {
		panic(err)
	}
	return h.Sum(nil)
}

func NormEmail(e string) string { return strings.ToLower(strings.TrimSpace(e)) }

func adFor(label, owner string) []byte { return []byte(label + "\x00" + owner) }

// Seal is wrap.ts seal: version(1) || nonce(24) || XChaCha20-Poly1305(plaintext, ad = label NUL owner).
func Seal(plain, key []byte, label, owner string) []byte {
	return SealWithNonce(plain, key, label, owner, RandBytes(WrapNonce))
}

func SealWithNonce(plain, key []byte, label, owner string, nonce []byte) []byte {
	if len(plain) > MaxSealed {
		panic("seal: plaintext too large")
	}
	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		panic(err)
	}
	out := make([]byte, 1+WrapNonce, 1+WrapNonce+len(plain)+aead.Overhead())
	out[0] = 1
	copy(out[1:], nonce)
	return aead.Seal(out, nonce, plain, adFor(label, owner))
}

func Open(blob, key []byte, label, owner string) ([]byte, error) {
	if len(blob) < 1+WrapNonce+16 || blob[0] != 1 {
		return nil, errors.New("unrecognised blob")
	}
	aead, err := chacha20poly1305.NewX(key)
	if err != nil {
		return nil, err
	}
	pt, err := aead.Open(nil, blob[1:1+WrapNonce], blob[1+WrapNonce:], adFor(label, owner))
	if err != nil {
		return nil, errors.New("authentication failed")
	}
	return pt, nil
}

func WrapItemKey(itemKey, master []byte, itemID string) []byte {
	return Seal(itemKey, master, "wrap/item", itemID)
}

func UnwrapItemKey(wrapped, master []byte, itemID string) ([]byte, error) {
	return Open(wrapped, master, "wrap/item", itemID)
}

// Pad is libsodium's sodium_pad (ISO/IEC 7816-4): 0x80, then zeros up to a multiple of the block size.
func Pad(b []byte, block int) []byte {
	if block <= 0 || block > MaxSealed || len(b) > MaxSealed {
		panic("pad: size out of range")
	}
	n := len(b) + block - len(b)%block
	out := make([]byte, n)
	copy(out, b)
	out[len(b)] = 0x80
	return out
}

func Unpad(b []byte) ([]byte, error) {
	i := len(b) - 1
	for i >= 0 && b[i] == 0 {
		i--
	}
	if i < 0 || b[i] != 0x80 {
		return nil, errors.New("bad padding")
	}
	return b[:i], nil
}

// EncryptMeta seals the metadata JSON, padded to a multiple of 256 bytes, under the item's metadata subkey.
func EncryptMeta(metaJSON, itemKey []byte, itemID string) []byte {
	return Seal(Pad(metaJSON, MetaPad), Derive(itemKey, "ITEMMETA", 0), "meta", itemID)
}

func DecryptMeta(blob, itemKey []byte, itemID string) ([]byte, error) {
	padded, err := Open(blob, Derive(itemKey, "ITEMMETA", 0), "meta", itemID)
	if err != nil {
		return nil, err
	}
	return Unpad(padded)
}

func EncryptThumb(data, itemKey []byte, itemID string) []byte {
	return Seal(data, Derive(itemKey, "ITEMTHMB", 0), "thumb", itemID)
}

func EncryptPreview(data, itemKey []byte, itemID string) []byte {
	return Seal(data, Derive(itemKey, "ITEMPREV", 0), "preview", itemID)
}

// ---- segments: libsodium crypto_secretstream_xchacha20poly1305, push side ----

func SegmentCount(total int64) int64 {
	if total <= 0 {
		return 1
	}
	return (total + SegPlain - 1) / SegPlain
}

// SegmentPlainLen is the plaintext length of segment i of a file of total bytes: SegPlain, less for the last segment,
// 0 for an empty file or past the end.
func SegmentPlainLen(total, i int64) int64 {
	return max(0, min(SegPlain, total-i*SegPlain))
}

func CipherLen(p int64) int64 {
	chunks := max(1, (p+ChunkSize-1)/ChunkSize)
	return SSHeader + p + chunks*SSABytes
}

// SegAD binds the item, the segment index, the segment count and the total size into every chunk's tag.
func SegAD(itemID string, i, count, total int64) []byte {
	ad := []byte("seg\x00" + itemID)
	var t [16]byte
	binary.BigEndian.PutUint32(t[0:], uint32(i))
	binary.BigEndian.PutUint32(t[4:], uint32(count))
	binary.BigEndian.PutUint64(t[8:], uint64(total))
	return append(ad, t[:]...)
}

type ssState struct {
	k     []byte
	nonce [12]byte
}

func ssInit(key, header []byte) *ssState {
	k, err := chacha20.HChaCha20(key, header[:16])
	if err != nil {
		panic(err) // only for a key or header of the wrong length, which the callers rule out
	}
	s := &ssState{k: k}
	s.nonce[0] = 1 // counter, little endian
	copy(s.nonce[4:], header[16:24])
	return s
}

func (s *ssState) stream(counter uint32) *chacha20.Cipher {
	c, err := chacha20.NewUnauthenticatedCipher(s.k, s.nonce[:])
	if err != nil {
		panic(err)
	}
	c.SetCounter(counter)
	return c
}

func pad16(n int) []byte { return make([]byte, (16-n%16)%16) }

// push appends one encrypted chunk (tag byte, ciphertext, MAC) to out, exactly like crypto_secretstream_xchacha20poly1305_push.
func (s *ssState) push(out, m, ad []byte, tag byte) []byte {
	block := make([]byte, 64)
	s.stream(0).XORKeyStream(block, block)
	var pk [32]byte
	copy(pk[:], block[:32])
	mac := poly1305.New(&pk)
	mac.Write(ad)
	mac.Write(pad16(len(ad)))
	tb := make([]byte, 64)
	tb[0] = tag
	s.stream(1).XORKeyStream(tb, tb)
	mac.Write(tb)
	start := len(out)
	out = append(out, tb[0])
	out = append(out, m...)
	c := out[start+1:]
	s.stream(2).XORKeyStream(c, c)
	mac.Write(c)
	mac.Write(make([]byte, len(m)&0xf)) // libsodium's (0x10 - 64 + mlen) & 0xf, see pull
	var l [16]byte
	binary.LittleEndian.PutUint64(l[0:], uint64(len(ad)))
	binary.LittleEndian.PutUint64(l[8:], uint64(64+len(m)))
	mac.Write(l[:])
	sum := mac.Sum(nil)
	out = append(out, sum...)
	for i := 0; i < 8; i++ {
		s.nonce[4+i] ^= sum[i]
	}
	for i := 0; i < 4; i++ { // increment the 32-bit little-endian counter (it never wraps: a segment has at most 64 chunks)
		s.nonce[i]++
		if s.nonce[i] != 0 {
			break
		}
	}
	return out
}

// EncryptSegment is file.ts encryptSegment: one segment as an independent secretstream of 64 KiB chunks.
func EncryptSegment(itemKey []byte, itemID string, i, count, total int64, plain []byte) ([]byte, error) {
	return EncryptSegmentWithHeader(itemKey, itemID, i, count, total, plain, RandBytes(SSHeader))
}

func EncryptSegmentWithHeader(itemKey []byte, itemID string, i, count, total int64, plain, header []byte) ([]byte, error) {
	if int64(len(plain)) != SegmentPlainLen(total, i) && !(total == 0 && len(plain) == 0) {
		return nil, errors.New("unexpected segment length")
	}
	st := ssInit(Derive(itemKey, "ITEMSEGM", uint64(i)), header)
	ad := SegAD(itemID, i, count, total)
	out := make([]byte, 0, CipherLen(int64(len(plain))))
	out = append(out, header...)
	off := 0
	for {
		end := min(off+ChunkSize, len(plain))
		var tag byte = TagMessage
		if end >= len(plain) {
			tag = TagFinal
		}
		out = st.push(out, plain[off:end], ad, tag)
		off = end
		if tag == TagFinal {
			break
		}
	}
	if int64(len(out)) != CipherLen(int64(len(plain))) {
		return nil, errors.New("internal size error")
	}
	return out, nil
}
