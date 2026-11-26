package main

import (
	"archive/zip"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestArchivePaths(t *testing.T) {
	for _, name := range []string{"module@v1.0.0/../escape", "module@v1.0.0/.git/config", "module@v1.0.0/a\\b", "different@v1.0.0/file"} {
		t.Run(name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "unsafe.zip")
			stream, err := os.Create(file)
			if err != nil {
				t.Fatal(err)
			}
			writer := zip.NewWriter(stream)
			entry, err := writer.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = entry.Write([]byte("fixture"))
			_ = writer.Close()
			_ = stream.Close()
			if _, _, err := readUpstream(file, "module@v1.0.0/"); err == nil {
				t.Fatal("unsafe archive accepted")
			}
		})
	}
}

func TestRealVendorReconstruction(t *testing.T) {
	archive, metadataFile, source := os.Getenv("WABP_VENDOR_TEST_ARCHIVE"), os.Getenv("WABP_VENDOR_TEST_PROVENANCE"), os.Getenv("WABP_VENDOR_TEST_SOURCE")
	if archive == "" || metadataFile == "" || source == "" {
		t.Skip("explicit immutable upstream and source fixtures required")
	}
	if err := verify(metadataFile, archive, source); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(metadataFile)
	if err != nil {
		t.Fatal(err)
	}
	t.Run("reject modified archive", func(t *testing.T) {
		data, err := os.ReadFile(archive)
		if err != nil {
			t.Fatal(err)
		}
		data[len(data)/2] ^= 1
		file := filepath.Join(t.TempDir(), "changed.zip")
		if err = os.WriteFile(file, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err = verify(metadataFile, file, source); err == nil || !strings.Contains(err.Error(), "archive digest mismatch") {
			t.Fatalf("unexpected result: %v", err)
		}
	})
	for _, failure := range []string{"patch digest", "patch conflict", "missing local file"} {
		t.Run(failure, func(t *testing.T) {
			temporary := t.TempDir()
			var metadata provenance
			if err := json.Unmarshal(original, &metadata); err != nil {
				t.Fatal(err)
			}
			if len(metadata.Patches) == 0 && failure != "missing local file" {
				t.Skip("this release has no remaining local patches")
			}
			for index, patch := range metadata.Patches {
				data, err := os.ReadFile(filepath.Join(filepath.Dir(metadataFile), filepath.FromSlash(patch.Path)))
				if err != nil {
					t.Fatal(err)
				}
				if index == 0 && failure == "patch digest" {
					data = append(data, '\n')
				}
				if index == 0 && failure == "patch conflict" {
					data = []byte("diff --git a/missing.go b/missing.go\n--- a/missing.go\n+++ b/missing.go\n@@ -1 +1 @@\n-absent\n+changed\n")
					metadata.Patches[index].SHA256 = hash(data)
				}
				file := filepath.Join(temporary, filepath.FromSlash(patch.Path))
				if err = os.MkdirAll(filepath.Dir(file), 0700); err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(file, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			encoded, _ := json.Marshal(metadata)
			file := filepath.Join(temporary, "provenance.json")
			if err := os.WriteFile(file, encoded, 0600); err != nil {
				t.Fatal(err)
			}
			selectedSource := source
			if failure == "missing local file" {
				selectedSource = t.TempDir()
			}
			err := verify(file, archive, selectedSource)
			expected := map[string]string{"patch digest": "patch digest mismatch", "patch conflict": "patch reconstruction failed", "missing local file": "vendor tree mismatch"}[failure]
			if err == nil || !strings.Contains(err.Error(), expected) {
				t.Fatalf("unexpected result: %v", err)
			}
		})
	}
}
