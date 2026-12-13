//go:build !windows

package singleinstance

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

func acquirePlatform(key, lockDir string, _ []string, onWake func()) (*Guard, error) {
	// Keep the keyed lock for interoperability with older shells, and use a
	// second invariant inode for case aliases, bind mounts and other app IDs.
	home, err := os.OpenFile(filepath.Join(lockDir, ".singleinstance.lock"), os.O_CREATE|os.O_RDWR|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(home.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = home.Close()
		if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EAGAIN) {
			_ = notifyUnixPrimary(unixSocketPath(key, lockDir))
			return nil, ErrAlreadyRunning
		}
		return nil, err
	}
	keyed, err := acquireKeyed(key, lockDir, onWake)
	if err != nil {
		_ = home.Close()
		return nil, err
	}
	return &Guard{closeFn: sync.OnceValue(func() error { return errors.Join(keyed.Close(), home.Close()) })}, nil
}

func acquireKeyed(key, lockDir string, onWake func()) (*Guard, error) {
	if err := os.MkdirAll(lockDir, 0o700); err != nil {
		return nil, fmt.Errorf("singleinstance: create lock dir: %w", err)
	}

	lockPath := filepath.Join(lockDir, ".dsh-sora-"+key+".lock")
	sockPath := unixSocketPath(key, lockDir)

	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, fmt.Errorf("singleinstance: open lock file: %w", err)
	}

	if err := unix.Flock(int(lockFile.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = lockFile.Close()
		if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EAGAIN) {
			_ = notifyUnixPrimary(sockPath)
			return nil, ErrAlreadyRunning
		}
		return nil, fmt.Errorf("singleinstance: flock: %w", err)
	}

	// We hold the exclusive lock; remove any stale socket before binding.
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		_ = lockFile.Close()
		return nil, fmt.Errorf("singleinstance: listen unix socket: %w", err)
	}
	_ = os.Chmod(sockPath, 0o600)
	// Record socket inode so Close only removes the socket created by this instance.
	sockStat, _ := os.Stat(sockPath)

	stopCh := make(chan struct{})
	go serveUnixWake(ln, stopCh, onWake)

	var once sync.Once
	return &Guard{
		closeFn: func() error {
			var closeErr error
			once.Do(func() {
				close(stopCh)
				if err := ln.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
					closeErr = err
				}
				// Clean up our wake socket while still holding the exclusive flock.
				if sockStat != nil {
					if cur, err := os.Stat(sockPath); err == nil && os.SameFile(sockStat, cur) {
						_ = os.Remove(sockPath)
					}
				} else {
					_ = os.Remove(sockPath)
				}
				// Never unlink the flock lock file (prevents inode race where a waiter
				// locks the old inode while a new contender creates and locks a new inode).
				// Closing lockFile atomically releases the flock in the kernel.
				if err := lockFile.Close(); err != nil && closeErr == nil {
					closeErr = err
				}
			})
			return closeErr
		},
	}, nil
}

// unixSocketPath keeps the socket path well below macOS/BSD's 104-byte sun_path limit.
func unixSocketPath(key, lockDir string) string {
	candidate := filepath.Join(lockDir, ".dsh-sora-"+key+".sock")
	if len(candidate) < 96 {
		return candidate
	}
	return filepath.Join(os.TempDir(), "dsh-sora-"+key+".sock")
}

func serveUnixWake(ln net.Listener, stopCh <-chan struct{}, onWake func()) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			select {
			case <-stopCh:
				return
			default:
				if errors.Is(err, net.ErrClosed) {
					return
				}
				continue
			}
		}
		go func(c net.Conn) {
			defer c.Close()
			_ = c.SetDeadline(time.Now().Add(2 * time.Second))
			line, err := bufio.NewReader(c).ReadString('\n')
			if err != nil {
				return
			}
			if strings.TrimSpace(line) == "WAKE" {
				_, _ = c.Write([]byte("OK\n"))
				if onWake != nil {
					onWake()
				}
			}
		}(conn)
	}
}

func notifyUnixPrimary(sockPath string) error {
	conn, err := net.DialTimeout("unix", sockPath, 1500*time.Millisecond)
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(1500 * time.Millisecond))
	if _, err := conn.Write([]byte("WAKE\n")); err != nil {
		return err
	}
	_, _ = bufio.NewReader(conn).ReadString('\n')
	return nil
}
