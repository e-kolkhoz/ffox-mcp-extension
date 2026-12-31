//go:build unix

package main

import (
	"errors"
	"os"
	"syscall"
)

// privateDir: a directory owned by us with no group/other access.
func privateDir(p string) bool {
	st, err := os.Stat(p)
	if err != nil || !st.IsDir() {
		return false
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !ok || int(sys.Uid) != os.Getuid() {
		return false
	}
	return st.Mode().Perm()&0o077 == 0
}

// acquireLock: open O_NOFOLLOW|O_CLOEXEC, verify owned regular file,
// flock LOCK_EX|LOCK_NB, tighten mode.
func acquireLock(path string) (*os.File, error) {
	fd, err := syscall.Open(path,
		syscall.O_CREAT|syscall.O_RDWR|syscall.O_NOFOLLOW|
			syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, errors.New("lock path unusable")
	}
	f := os.NewFile(uintptr(fd), path)
	fail := func(e error) (*os.File, error) {
		f.Close()
		return nil, e
	}
	st, err := f.Stat()
	if err != nil {
		return fail(err)
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if !st.Mode().IsRegular() || !ok ||
		int(sys.Uid) != os.Getuid() {
		return fail(errors.New(
			"lock path is not an owned regular file"))
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fail(errors.New("another native host instance is active"))
	}
	if err := syscall.Fchmod(fd, 0o600); err != nil {
		return fail(err)
	}
	return f, nil
}

// prepareSocketPath: an existing path may only be replaced if it is a
// socket owned by us (the flock already proves no live host is bound).
func prepareSocketPath(path string) error {
	st, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if st.Mode()&os.ModeSocket == 0 || !ok ||
		int(sys.Uid) != os.Getuid() {
		return errors.New("socket path exists and is not ours")
	}
	return os.Remove(path)
}

// socketIdentity: chmod 0600 and record the bound inode so cleanup
// only removes what we created.
func socketIdentity(path string) (os.FileInfo, error) {
	if err := os.Chmod(path, 0o600); err != nil {
		return nil, err
	}
	return os.Lstat(path)
}

// removeOurSocket unlinks only the recorded inode, still owned by us.
func removeOurSocket(path string, info os.FileInfo) {
	st, err := os.Lstat(path)
	if err != nil {
		return
	}
	sys, ok := st.Sys().(*syscall.Stat_t)
	if st.Mode()&os.ModeSocket == 0 || !ok ||
		int(sys.Uid) != os.Getuid() || !os.SameFile(st, info) {
		return
	}
	os.Remove(path)
}

// registerNative is a no-op on unix: the manifest path alone registers.
func registerNative(string) error { return nil }
