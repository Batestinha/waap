// Verify reconstructs the vendored module from a pinned upstream ZIP and ordered local patches.
// It uses only the Go standard library and git apply; it never connects to WhatsApp or runs upstream code.
package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
)

const maxBytes = 256 * 1024 * 1024

type provenance struct {
	SchemaVersion   string `json:"schemaVersion"`
	Module          string `json:"module"`
	Version         string `json:"version"`
	Repository      string `json:"repository"`
	SourceDirectory string `json:"sourceDirectory"`
	Upstream        struct {
		URL        string `json:"url"`
		SHA256     string `json:"sha256"`
		Sum        string `json:"sum"`
		GoModSum   string `json:"goModSum"`
		TreeSHA256 string `json:"treeSha256"`
	} `json:"upstream"`
	Patches []struct {
		Path   string `json:"path"`
		SHA256 string `json:"sha256"`
		Reason string `json:"reason"`
	} `json:"patches"`
	VendoredTreeSHA256 string `json:"vendoredTreeSha256"`
	License            struct {
		Path   string `json:"path"`
		SHA256 string `json:"sha256"`
	} `json:"license"`
}

func hash(data []byte) string { value := sha256.Sum256(data); return hex.EncodeToString(value[:]) }

func safeRelative(value string) bool {
	if value == "" || path.IsAbs(value) || strings.ContainsAny(value, "\\:\x00\r\n") {
		return false
	}
	for _, part := range strings.Split(value, "/") {
		if part == "" || part == "." || part == ".." || strings.EqualFold(part, ".git") || strings.TrimRight(part, ". ") != part {
			return false
		}
	}
	return true
}

func treeHash(files map[string][]byte) string {
	type entry struct {
		Path   string `json:"path"`
		SHA256 string `json:"sha256"`
	}
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	entries := make([]entry, 0, len(files))
	for _, name := range names {
		entries = append(entries, entry{name, hash(files[name])})
	}
	encoded, _ := json.Marshal(entries)
	return hash(encoded)
}

func goSum(files map[string][]byte) string {
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	h := sha256.New()
	for _, name := range names {
		fmt.Fprintf(h, "%s  %s\n", hash(files[name]), name)
	}
	return "h1:" + base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func readTree(root string) (map[string][]byte, error) {
	files := make(map[string][]byte)
	var total int64
	err := filepath.WalkDir(root, func(file string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if file == root {
			return nil
		}
		relative, err := filepath.Rel(root, file)
		if err != nil {
			return err
		}
		relative = filepath.ToSlash(relative)
		if !safeRelative(relative) || entry.Type()&os.ModeSymlink != 0 {
			return errors.New("unsafe vendor tree entry")
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			return errors.New("non-regular vendor file")
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		total += info.Size()
		if info.Size() > 50*1024*1024 || total > maxBytes || len(files) >= 100000 {
			return errors.New("vendor tree exceeds its budget")
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		files[relative] = data
		return nil
	})
	return files, err
}

func readUpstream(archive, prefix string) (map[string][]byte, map[string][]byte, error) {
	reader, err := zip.OpenReader(archive)
	if err != nil {
		return nil, nil, err
	}
	defer reader.Close()
	files, full := make(map[string][]byte), make(map[string][]byte)
	caseNames := make(map[string]bool)
	var total uint64
	if len(reader.File) > 100000 {
		return nil, nil, errors.New("too many upstream files")
	}
	for _, file := range reader.File {
		if file.FileInfo().IsDir() {
			continue
		}
		if !strings.HasPrefix(file.Name, prefix) {
			return nil, nil, errors.New("unexpected upstream module prefix")
		}
		name := strings.TrimPrefix(file.Name, prefix)
		lower := strings.ToLower(name)
		if !safeRelative(name) || !file.Mode().IsRegular() || caseNames[lower] {
			return nil, nil, errors.New("unsafe or duplicate upstream entry")
		}
		caseNames[lower] = true
		total += file.UncompressedSize64
		if file.UncompressedSize64 > 50*1024*1024 || total > maxBytes {
			return nil, nil, errors.New("upstream archive exceeds its budget")
		}
		stream, err := file.Open()
		if err != nil {
			return nil, nil, err
		}
		data, err := io.ReadAll(io.LimitReader(stream, 50*1024*1024+1))
		stream.Close()
		if err != nil || uint64(len(data)) != file.UncompressedSize64 {
			return nil, nil, errors.New("invalid upstream entry bytes")
		}
		files[name], full[file.Name] = data, data
	}
	if len(files) == 0 {
		return nil, nil, errors.New("empty upstream archive")
	}
	return files, full, nil
}

func verify(metadataFile, archive, source string) error {
	metadataBytes, err := os.ReadFile(metadataFile)
	if err != nil {
		return err
	}
	if len(metadataBytes) > 1024*1024 {
		return errors.New("oversized provenance")
	}
	var metadata provenance
	decoder := json.NewDecoder(bytes.NewReader(metadataBytes))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&metadata); err != nil {
		return err
	}
	if decoder.Decode(new(any)) != io.EOF {
		return errors.New("trailing provenance data")
	}
	if metadata.SchemaVersion != "topomare.go-vendor.v1" || !safeRelative(metadata.Module) || !safeRelative(metadata.License.Path) || len(metadata.Patches) == 0 {
		return errors.New("invalid vendor provenance")
	}
	info, err := os.Lstat(archive)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > 50*1024*1024 {
		return errors.New("invalid upstream archive file")
	}
	archiveBytes, err := os.ReadFile(archive)
	if err != nil {
		return err
	}
	if hash(archiveBytes) != metadata.Upstream.SHA256 {
		return errors.New("upstream archive digest mismatch")
	}
	pristine, full, err := readUpstream(archive, metadata.Module+"@"+metadata.Version+"/")
	if err != nil {
		return err
	}
	if goSum(full) != metadata.Upstream.Sum || goSum(map[string][]byte{"go.mod": pristine["go.mod"]}) != metadata.Upstream.GoModSum || treeHash(pristine) != metadata.Upstream.TreeSHA256 {
		return errors.New("pristine upstream identity mismatch")
	}
	if hash(pristine[metadata.License.Path]) != metadata.License.SHA256 {
		return errors.New("upstream license mismatch")
	}
	temporary, err := os.MkdirTemp("", "topomare-vendor-")
	if err != nil {
		return err
	}
	defer func() {
		// Remove only the exact newly created temporary directory, on Windows and Linux.
		absolute, e1 := filepath.Abs(temporary)
		parent, e2 := filepath.Abs(os.TempDir())
		if e1 == nil && e2 == nil && filepath.Dir(absolute) == parent && strings.HasPrefix(filepath.Base(absolute), "topomare-vendor-") {
			_ = os.RemoveAll(absolute)
		}
	}()
	for name, data := range pristine {
		target := filepath.Join(temporary, filepath.FromSlash(name))
		if err = os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return err
		}
		if err = os.WriteFile(target, data, 0600); err != nil {
			return err
		}
	}
	seen := make(map[string]bool)
	for _, patch := range metadata.Patches {
		if !safeRelative(patch.Path) || seen[patch.Path] || patch.Reason == "" {
			return errors.New("invalid ordered patch")
		}
		seen[patch.Path] = true
		patchFile, err := filepath.Abs(filepath.Join(filepath.Dir(metadataFile), filepath.FromSlash(patch.Path)))
		if err != nil {
			return err
		}
		patchInfo, err := os.Lstat(patchFile)
		if err != nil {
			return err
		}
		if !patchInfo.Mode().IsRegular() || patchInfo.Size() > 4*1024*1024 {
			return errors.New("invalid patch file")
		}
		patchBytes, err := os.ReadFile(patchFile)
		if err != nil {
			return err
		}
		if hash(patchBytes) != patch.SHA256 {
			return errors.New("patch digest mismatch")
		}
		for _, check := range []bool{true, false} {
			args := []string{"-c", "core.autocrlf=false", "apply", "--binary", "--whitespace=nowarn"}
			if check {
				args = append(args, "--check")
			}
			args = append(args, patchFile)
			command := exec.Command("git", args...)
			command.Dir = temporary
			for _, variable := range os.Environ() {
				if !strings.HasPrefix(strings.ToUpper(variable), "GIT_") {
					command.Env = append(command.Env, variable)
				}
			}
			command.Env = append(command.Env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_NO_REPLACE_OBJECTS=1", "GIT_CEILING_DIRECTORIES="+temporary)
			if output, err := command.CombinedOutput(); err != nil {
				return fmt.Errorf("patch reconstruction failed: %w: %.1000s", err, output)
			}
		}
	}
	reconstructed, err := readTree(temporary)
	if err != nil {
		return err
	}
	installed, err := readTree(source)
	if err != nil {
		return err
	}
	if treeHash(reconstructed) != metadata.VendoredTreeSHA256 || treeHash(installed) != metadata.VendoredTreeSHA256 {
		return errors.New("reconstructed or installed vendor tree mismatch")
	}
	if hash(installed[metadata.License.Path]) != metadata.License.SHA256 {
		return errors.New("vendored license mismatch")
	}
	encoded, _ := json.Marshal(map[string]any{"verified": true, "module": metadata.Module, "version": metadata.Version,
		"upstreamSha256": metadata.Upstream.SHA256, "vendoredTreeSha256": metadata.VendoredTreeSHA256, "patches": len(metadata.Patches), "files": len(installed)})
	fmt.Println(string(encoded))
	return nil
}

func main() {
	metadata := flag.String("provenance", "ops/vendor/whatsmeow/provenance.json", "vendor provenance JSON")
	archive := flag.String("upstream-zip", "", "already downloaded immutable upstream ZIP")
	source := flag.String("source", "src/platform/transport/whatsmeow/internal/third_party/whatsmeow", "vendored source directory")
	flag.Parse()
	if *archive == "" {
		fmt.Fprintln(os.Stderr, "--upstream-zip is required")
		os.Exit(2)
	}
	if err := verify(*metadata, *archive, *source); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
