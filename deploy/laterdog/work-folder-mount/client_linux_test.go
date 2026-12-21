package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestStalledServiceFailsMetadataQuickly(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "mount.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	stalled := make(chan struct{})
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-stalled })}
	go server.Serve(listener)
	defer func() { close(stalled); server.Close(); os.Remove(socket) }()
	a := newAdapter(socket, "dog")
	started := time.Now()
	if _, code := a.call(context.Background(), request{Op: "getattr"}); code != unix.ETIMEDOUT {
		t.Fatalf("stalled call returned %v, want ETIMEDOUT", code)
	}
	if took := time.Since(started); took < metadataCallTimeout || took > metadataCallTimeout+5*time.Second {
		t.Fatalf("stalled call took %v", took)
	}
}

func TestAnInterruptedCallStillGetsItsAnswer(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "mount.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(100 * time.Millisecond)
		w.Write([]byte(`{"ok":true}`))
	})}
	go server.Serve(listener)
	defer func() { server.Close(); os.Remove(socket) }()
	ctx, interrupt := context.WithCancel(context.Background())
	time.AfterFunc(10*time.Millisecond, interrupt)
	if _, code := newAdapter(socket, "dog").call(ctx, request{Op: "getattr"}); code != 0 {
		t.Fatalf("interrupted call returned %v, want its answer", code)
	}
}

func TestAnInterruptedCallThatStallsGivesUpAfterItsGrace(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "mount.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	stalled := make(chan struct{})
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-stalled })}
	go server.Serve(listener)
	defer func() { close(stalled); server.Close(); os.Remove(socket) }()
	a := newAdapter(socket, "dog")
	a.grace = 200 * time.Millisecond
	ctx, interrupt := context.WithCancel(context.Background())
	time.AfterFunc(10*time.Millisecond, interrupt)
	started := time.Now()
	if _, code := a.call(ctx, request{Op: "getattr"}); code != unix.EINTR {
		t.Fatalf("stalled interrupted call returned %v, want EINTR", code)
	}
	if took := time.Since(started); took < a.grace || took > 5*time.Second {
		t.Fatalf("stalled interrupted call took %v", took)
	}
}

func TestCallTimeouts(t *testing.T) {
	if callTimeout("getattr") != metadataCallTimeout || callTimeout("lookup") != metadataCallTimeout {
		t.Fatal("metadata calls must use the short timeout")
	}
	if callTimeout("read") != dataCallTimeout || callTimeout("write") != dataCallTimeout {
		t.Fatal("data calls must use the data timeout")
	}
	if metadataCallTimeout > 30*time.Second || dataCallTimeout > 2*time.Minute {
		t.Fatal("a stalled computer must not hold a call for minutes")
	}
	if stoppedCall(context.DeadlineExceeded) != unix.ETIMEDOUT || stoppedCall(context.Canceled) != unix.EINTR || stoppedCall(errors.New("x")) != unix.EIO {
		t.Fatal("stopped calls map to the wrong errno")
	}
	if interruptedCallGrace >= 5*time.Second {
		t.Fatal("a stopped process must be let go before the server gives up waiting for it")
	}
}
