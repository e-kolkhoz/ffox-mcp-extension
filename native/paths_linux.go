//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// runtimeDir: XDG_RUNTIME_DIR when absolute and private, else
// /run/user/<uid> when private; error otherwise.
func runtimeDir() (string, error) {
	if xdg := os.Getenv("XDG_RUNTIME_DIR"); xdg != "" &&
		filepath.IsAbs(xdg) && privateDir(xdg) {
		return xdg, nil
	}
	fallback := fmt.Sprintf("/run/user/%d", os.Getuid())
	if privateDir(fallback) {
		return fallback, nil
	}
	return "", errors.New("no private runtime directory available")
}

// manifestDir: per-user Firefox native messaging manifests.
func manifestDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".mozilla", "native-messaging-hosts"), nil
}
