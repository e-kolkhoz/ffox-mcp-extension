//go:build darwin

package main

import (
	"errors"
	"os"
	"path/filepath"
)

// runtimeDir: ~/Library/Application Support/firefox-tab-mcp, created
// 0700 then checked private.
func runtimeDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", errors.New("no private runtime directory available")
	}
	d := filepath.Join(home, "Library", "Application Support",
		"firefox-tab-mcp")
	if err := os.MkdirAll(d, 0o700); err != nil {
		return "", err
	}
	if !privateDir(d) {
		return "", errors.New("no private runtime directory available")
	}
	return d, nil
}

// manifestDir: per-user Firefox native messaging manifests.
func manifestDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "Application Support",
		"Mozilla", "NativeMessagingHosts"), nil
}
