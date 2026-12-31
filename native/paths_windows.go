//go:build windows

package main

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

// runtimeDir: %LOCALAPPDATA%\firefox-tab-mcp; the profile ACL is the
// boundary, no mode check.
func runtimeDir() (string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", errors.New("no private runtime directory available")
	}
	d := filepath.Join(base, "firefox-tab-mcp")
	if err := os.MkdirAll(d, 0o700); err != nil {
		return "", err
	}
	return d, nil
}

// acquireLock: hold the lock file open with exclusive share mode.
func acquireLock(path string) (*os.File, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, errors.New("lock path unusable")
	}
	h, err := syscall.CreateFile(p,
		syscall.GENERIC_READ|syscall.GENERIC_WRITE, 0, nil,
		syscall.OPEN_ALWAYS, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		return nil, errors.New("another native host instance is active")
	}
	return os.NewFile(uintptr(h), path), nil
}

// prepareSocketPath: on Windows the leftover path is just removed.
func prepareSocketPath(path string) error {
	err := os.Remove(path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func socketIdentity(string) (os.FileInfo, error) { return nil, nil }

func removeOurSocket(path string, _ os.FileInfo) { os.Remove(path) }

func manifestDir() (string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "firefox-tab-mcp"), nil
}

// registerNative writes the manifest path to the registry (HKCU).
func registerNative(target string) error {
	return exec.Command("reg", "add",
		`HKCU\Software\Mozilla\NativeMessagingHosts\`+hostName,
		"/ve", "/t", "REG_SZ", "/d", target, "/f").Run()
}
