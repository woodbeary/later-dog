package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	metadataCallTimeout  = 15 * time.Second
	dataCallTimeout      = 60 * time.Second
	interruptedCallGrace = 4 * time.Second
)

func callTimeout(op string) time.Duration {
	switch op {
	case "read", "write", "flush", "fsync", "release", "create", "open":
		return dataCallTimeout
	}
	return metadataCallTimeout
}

func stoppedCall(err error) syscall.Errno {
	if errors.Is(err, context.DeadlineExceeded) {
		return unix.ETIMEDOUT
	}
	if errors.Is(err, context.Canceled) {
		return unix.EINTR
	}
	return unix.EIO
}

type adapter struct {
	root   string
	client *http.Client
	limit  chan struct{}
	grace  time.Duration
}

func newAdapter(socket, root string) *adapter {
	transport := &http.Transport{MaxConnsPerHost: 32, MaxIdleConnsPerHost: 32, IdleConnTimeout: time.Minute,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}}
	return &adapter{root: root, client: &http.Client{Transport: transport, Timeout: 2 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, limit: make(chan struct{}, 32), grace: interruptedCallGrace}
}

func (a *adapter) call(parent context.Context, v request) (response, syscall.Errno) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(parent), callTimeout(v.Op))
	defer cancel()
	stop := context.AfterFunc(parent, func() {
		select {
		case <-time.After(a.grace):
			cancel()
		case <-ctx.Done():
		}
	})
	defer stop()
	select {
	case a.limit <- struct{}{}:
		defer func() { <-a.limit }()
	case <-ctx.Done():
		return response{}, stoppedCall(ctx.Err())
	}
	v.Root = a.root
	data, err := json.Marshal(v)
	if err != nil || len(data) > maxFrame {
		return response{}, unix.EINVAL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://local/v1/fs", bytes.NewReader(data))
	if err != nil {
		return response{}, unix.EIO
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := a.client.Do(req)
	if err != nil {
		return response{}, stoppedCall(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return response{}, unix.EIO
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxFrame+1))
	if err != nil {
		return response{}, stoppedCall(err)
	}
	if len(body) > maxFrame {
		return response{}, unix.EIO
	}
	var result response
	if err := json.Unmarshal(body, &result); err != nil {
		return response{}, unix.EIO
	}
	return result, result.status()
}

type remoteFile struct {
	api    *adapter
	key    string
	folder string
}

func (f *remoteFile) call(ctx context.Context, r request) (response, syscall.Errno) {
	r.Handle = f.key
	r.Path = f.folder
	return f.api.call(ctx, r)
}

type remoteDir struct {
	remoteFile
	mu       sync.Mutex
	position uint64
	page     []entry
	end      bool
}
