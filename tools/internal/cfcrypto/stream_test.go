package cfcrypto

import (
	"bytes"
	"testing"
)

// sealSegmentTags encrypts plain as segment 0 of a one-segment file, 64 KiB per chunk, with the given tag per chunk.
func sealSegmentTags(key []byte, id string, plain []byte, tags []byte) []byte {
	total := int64(len(plain))
	header := RandBytes(SSHeader)
	st := ssInit(Derive(key, "ITEMSEGM", 0), header)
	ad := SegAD(id, 0, 1, total)
	out := append([]byte{}, header...)
	for c, off := 0, 0; c < len(tags); c++ {
		end := min(off+ChunkSize, len(plain))
		out = st.push(out, plain[off:end], ad, tags[c])
		off = end
	}
	return out
}

// The apps' readers (web/src/crypto/file.ts, VideoVault.kt) take any tag but TAG_FINAL as "more follows"; so does
// DecryptSegment. A segment whose last chunk isn't final is truncated.
func TestSegmentTags(t *testing.T) {
	key := RandBytes(32)
	id := "00112233445566778899aabbccddeeff"
	plain := RandBytes(2*ChunkSize + 7)
	const tagPush = 1
	for _, c := range []struct {
		tags []byte
		err  error
	}{
		{[]byte{TagMessage, TagMessage, TagFinal}, nil},
		{[]byte{tagPush, TagMessage, TagFinal}, nil},
		{[]byte{TagMessage, TagMessage, TagMessage}, ErrSegmentTruncated},
		{[]byte{TagMessage, TagFinal, TagFinal}, ErrSegment},
	} {
		got, err := DecryptSegment(key, id, 0, 1, int64(len(plain)), sealSegmentTags(key, id, plain, c.tags))
		if err != c.err || (err == nil && !bytes.Equal(got, plain)) {
			t.Errorf("tags %v: err %v, want %v", c.tags, err, c.err)
		}
	}
}
