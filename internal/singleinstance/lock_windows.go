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

func acquirePlatform(key, lockDir string, onWake func()) (*Guard, error) {
	if err := os.MkdirAll(lockDir, 0o700); err != nil {
		return nil, fmt.Errorf("singleinstance: create lock dir: %w", err)
	}

	mutexName, err := windows.UTF16PtrFromString(`Local\DSHSora_` + key)
	if err != nil {
		return nil, fmt.Errorf("singleinstance: utf16 mutex name: %w", err)
	}

	wakePath := filepath.Join(lockDir, ".dsh-sora-"+key+".wake.json")

	handle, err := windows.CreateMutex(nil, false, mutexName)
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		_ = notifyWindowsPrimary(wakePath)
		return nil, ErrAlreadyRunning
	}
	if err != nil {
		return nil, fmt.Errorf("singleinstance: CreateMutex: %w", err)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = windows.CloseHandle(handle)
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
				if err := windows.CloseHandle(handle); err != nil && closeErr == nil {
					closeErr = err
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
