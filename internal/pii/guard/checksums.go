package guard

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// ModelFileSpec pins the exact byte size and SHA-256 digest of each required
// AstrLink Guard int8 artifact published at:
// https://huggingface.co/QuantumNous/astrlink-guard/raw/main/int8/CHECKSUMS.json
type ModelFileSpec struct {
	Name   string
	Size   int64
	SHA256 string
}

// DefaultBaseURL is the official Hugging Face download base URL for AstrLink Guard int8.
const DefaultBaseURL = "https://huggingface.co/QuantumNous/astrlink-guard/resolve/main/int8/"

// AstrLinkGuardFiles enumerates all 3 required AstrLink Guard int8 model files
// with their exact pinned byte lengths and SHA-256 digests.
var AstrLinkGuardFiles = []ModelFileSpec{
	{
		Name:   "model_int8.onnx",
		Size:   330781,
		SHA256: "0a070d3113615e33ba3b84d6bd486f663a377c04c4b056e7381732179f51832a",
	},
	{
		Name:   "model_int8.onnx_data",
		Size:   37124608,
		SHA256: "0ba34216ceead01e0ae2dfd8e46d52b67e7aee80b04f722d9b758613a91c0067",
	},
	{
		Name:   "tokenizer.json",
		Size:   1502881,
		SHA256: "0cf3b235ef125658015a6c8026a5fe6f28088bf825101a990ec18a10200feef4",
	},
}

// TotalModelBytes returns the sum of pinned sizes of all required model files.
func TotalModelBytes() int64 {
	var total int64
	for _, f := range AstrLinkGuardFiles {
		total += f.Size
	}
	return total
}

// FileSpecByName looks up the pinned ModelFileSpec for name (exact basename match).
func FileSpecByName(name string) (ModelFileSpec, bool) {
	for _, f := range AstrLinkGuardFiles {
		if f.Name == name {
			return f, true
		}
	}
	return ModelFileSpec{}, false
}

// VerifyFile checks that path exists, is a regular file with exact byte size
// spec.Size, and matches spec.SHA256 (lowercase hex).
func VerifyFile(path string, spec ModelFileSpec) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", spec.Name)
	}
	if info.Size() != spec.Size {
		return fmt.Errorf("%s size mismatch: got %d bytes, want %d bytes", spec.Name, info.Size(), spec.Size)
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(got, spec.SHA256) {
		return fmt.Errorf("%s sha256 mismatch: got %s, want %s", spec.Name, got, spec.SHA256)
	}
	return nil
}

// VerifyModelDir checks all 3 pinned AstrLink Guard files inside dir.
func VerifyModelDir(dir string) error {
	for _, spec := range AstrLinkGuardFiles {
		if err := VerifyFile(filepath.Join(dir, spec.Name), spec); err != nil {
			return err
		}
	}
	return nil
}
