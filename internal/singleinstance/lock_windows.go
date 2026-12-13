//go:build windows

package singleinstance

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

type wakeInfo struct {
	Addr  string `json:"addr"`
	Token string `json:"token"`
}

func acquirePlatform(key, lockDir string, legacyKeys []string, onWake func()) (*Guard, error) {
	if err := os.MkdirAll(lockDir, 0o700); err != nil {
		return nil, fmt.Errorf("singleinstance: create lock dir: %w", err)
	}

	// Acquire in fixed order matching Unix (home lock -> keyed legacy locks):
	// 1. Primary invariant file lock (.singleinstance.lock via LockFileEx) excludes
	//    other logon sessions, mapped drives, symlinks, and alternate volume spellings.
	// 2. Legacy Local\DSHSora_<key> named Mutexes keep v0.2.2 <-> v0.2.4 upgrade
	//    transition windows mutually exclusive for the same .dsh data directory.
	wakePath := filepath.Join(lockDir, ".dsh-sora-"+key+".wake.json")
	lockPath := filepath.Join(lockDir, ".singleinstance.lock")

	lock, mutexes, err := acquireWindowsOrderedLocks(key, legacyKeys, windowsLockHooks[*os.File, windows.Handle]{
		acquireFileLock: func() (*os.File, error) {
			f, openErr := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
			if openErr != nil {
				return nil, openErr
			}
			lockErr := windows.LockFileEx(
				windows.Handle(f.Fd()),
				windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY,
				0,
				1,
				0,
				&windows.Overlapped{},
			)
			if lockErr != nil {
				_ = f.Close()
				if errors.Is(lockErr, windows.ERROR_LOCK_VIOLATION) {
					return nil, ErrAlreadyRunning
				}
				return nil, fmt.Errorf("singleinstance: LockFileEx: %w", lockErr)
			}
			return f, nil
		},
		closeFileLock: func(f *os.File) error {
			return f.Close()
		},
		acquireMutex: func(mutexKey string) (windows.Handle, error) {
			mutexName, nameErr := windows.UTF16PtrFromString(windowsLegacyMutexName(mutexKey))
			if nameErr != nil {
				return 0, fmt.Errorf("singleinstance: utf16 mutex name: %w", nameErr)
			}
			handle, mutexErr := windows.CreateMutex(nil, false, mutexName)
			if errors.Is(mutexErr, windows.ERROR_ALREADY_EXISTS) {
				if handle != 0 {
					_ = windows.CloseHandle(handle)
				}
				return 0, ErrAlreadyRunning
			}
			if mutexErr != nil {
				return 0, fmt.Errorf("singleinstance: CreateMutex: %w", mutexErr)
			}
			return handle, nil
		},
		closeMutex: func(h windows.Handle) error {
			if h == 0 {
				return nil
			}
			return windows.CloseHandle(h)
		},
		notifyWake: func(keys []string) {
			for _, k := range keys {
				candidate := filepath.Join(lockDir, ".dsh-sora-"+k+".wake.json")
				if notifyWindowsPrimary(candidate) == nil {
					return
				}
			}
		},
	})
	if err != nil {
		return nil, err
	}

	closeLocks := func() error {
		return releaseWindowsOrderedLocks(
			lock,
			mutexes,
			func(f *os.File) error { return f.Close() },
			func(h windows.Handle) error {
				if h == 0 {
					return nil
				}
				return windows.CloseHandle(h)
			},
		)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = closeLocks()
		return nil, fmt.Errorf("singleinstance: listen loopback wake port: %w", err)
	}

	tokenBytes := make([]byte, 16)
	_, _ = rand.Read(tokenBytes)
	token := hex.EncodeToString(tokenBytes)

	infoBytes, _ := json.Marshal(wakeInfo{
		Addr:  ln.Addr().String(),
		Token: token,
	})
	_ = os.WriteFile(wakePath, infoBytes, 0o600)

	stopCh := make(chan struct{})
	go serveWindowsWake(ln, token, stopCh, onWake)

	var once sync.Once
	return &Guard{
		closeFn: func() error {
			var closeErr error
			once.Do(func() {
				close(stopCh)
				if err := ln.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
					closeErr = err
				}
				_ = os.Remove(wakePath)
				if err := closeLocks(); err != nil {
					closeErr = errors.Join(closeErr, err)
				}
			})
			return closeErr
		},
	}, nil
}

func serveWindowsWake(ln net.Listener, expectedToken string, stopCh <-chan struct{}, onWake func()) {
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
			if strings.TrimSpace(line) == "WAKE "+expectedToken {
				_, _ = c.Write([]byte("OK\n"))
				if onWake != nil {
					onWake()
				}
			}
		}(conn)
	}
}

func notifyWindowsPrimary(wakePath string) error {
	raw, err := os.ReadFile(wakePath)
	if err != nil {
		return err
	}
	var info wakeInfo
	if err := json.Unmarshal(raw, &info); err != nil || info.Addr == "" || info.Token == "" {
		return errors.New("invalid wake metadata")
	}
	conn, err := net.DialTimeout("tcp", info.Addr, 1500*time.Millisecond)
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(1500 * time.Millisecond))
	if _, err := conn.Write([]byte("WAKE " + info.Token + "\n")); err != nil {
		return err
	}
	_, _ = bufio.NewReader(conn).ReadString('\n')
	return nil
}
