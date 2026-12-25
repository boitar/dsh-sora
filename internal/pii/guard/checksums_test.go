package guard

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
)

func TestAstrLinkGuardChecksumsPinned(t *testing.T) {
	if len(AstrLinkGuardFiles) != 3 {
		t.Fatalf("expected 3 pinned files, got %d", len(AstrLinkGuardFiles))
	}
	if TotalModelBytes() != 330781+37124608+1502881 {
		t.Fatalf("unexpected TotalModelBytes: %d", TotalModelBytes())
	}
	for _, name := range Files {
		spec, ok := FileSpecByName(name)
		if !ok {
			t.Fatalf("missing pinned spec for %s", name)
		}
		if spec.Size <= 0 || len(spec.SHA256) != 64 {
			t.Fatalf("invalid spec for %s: %+v", name, spec)
		}
	}
}

func TestVerifyFileSizeAndSHA256(t *testing.T) {
	dir := t.TempDir()
	data := []byte("astrlink-guard-checksum-test")
	sum := sha256.Sum256(data)
	spec := ModelFileSpec{
		Name:   "sample.bin",
		Size:   int64(len(data)),
		SHA256: hex.EncodeToString(sum[:]),
	}
	p := filepath.Join(dir, spec.Name)
	if err := os.WriteFile(p, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyFile(p, spec); err != nil {
		t.Fatalf("expected valid file to pass VerifyFile: %v", err)
	}
	// Tamper 1 byte keeping same size.
	tampered := append([]byte(nil), data...)
	tampered[0] ^= 0xff
	if err := os.WriteFile(p, tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyFile(p, spec); err == nil {
		t.Fatal("expected tampered file to fail VerifyFile")
	}
	// Wrong size.
	if err := os.WriteFile(p, append(data, '!'), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyFile(p, spec); err == nil {
		t.Fatal("expected wrong-size file to fail VerifyFile")
	}
}
