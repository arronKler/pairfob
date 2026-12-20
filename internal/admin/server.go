package admin

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	maxAdminRequest = 4096
	adminTimeout    = 5 * time.Second
	rekeyTimeout    = 20 * time.Second
	pairWaitTimeout = 305 * time.Second
)

// PairNewTimeout bounds how long the operator waits for a fresh pairing offer.
// Tests that run the race detector raise it, because Argon2 is much slower
// under instrumentation; production keeps the 30 second deadline.
var PairNewTimeout = 30 * time.Second

func Serve(ln net.Listener, svc Service) error {
	return serve(ln, svc, peerCredentials)
}

func serve(ln net.Listener, svc Service, readCreds func(*net.UnixConn) (int, uint32, error)) error {
	if svc == nil {
		return errors.New("admin service is required")
	}
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		conn, err := ln.Accept()
		if err != nil {
			return err
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			handleConnWith(conn, svc, readCreds)
		}()
	}
}

func handleConn(conn net.Conn, svc Service) {
	handleConnWith(conn, svc, peerCredentials)
}

func handleConnWith(conn net.Conn, svc Service, readCreds func(*net.UnixConn) (int, uint32, error)) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(adminTimeout))
	u, ok := conn.(*net.UnixConn)
	if !ok {
		_ = json.NewEncoder(conn).Encode(errResult(errors.New("cannot verify local operator")))
		return
	}
	_, uid, err := readCreds(u)
	if err != nil || uid != uint32(os.Getuid()) {
		_ = json.NewEncoder(conn).Encode(errResult(errors.New("cannot verify local operator")))
		return
	}
	var req Request
	if err := json.NewDecoder(io.LimitReader(conn, maxAdminRequest)).Decode(&req); err != nil {
		_ = json.NewEncoder(conn).Encode(errResult(fmt.Errorf("bad_request")))
		return
	}
	_ = conn.SetDeadline(time.Now().Add(timeoutFor(req.Op)))
	if handleProcess(conn, svc, req) {
		return
	}
	_ = json.NewEncoder(conn).Encode(dispatch(svc, req))
}

func timeoutFor(op string) time.Duration {
	if op == "desktop.offer" || op == "desktop.setup" || op == "desktop.enable" || op == "desktop.enable-control" {
		return 5*time.Minute + 10*time.Second
	}
	if op == "pair.wait" {
		return pairWaitTimeout
	}
	if op == "pair.new" {
		return PairNewTimeout
	}
	if op == "relay.rekey" {
		return rekeyTimeout
	}
	return adminTimeout
}

func dispatch(svc Service, req Request) Response {
	switch req.Op {
	case "desktop.offer", "desktop.setup", "desktop.enable", "desktop.enable-control", "desktop.standby-on", "desktop.standby-off", "desktop.disable", "desktop.status":
		local, ok := svc.(interface{ ConfigureDesktop(string) (string, error) })
		if !ok {
			return errResult(errors.New("unknown_op"))
		}
		message, err := local.ConfigureDesktop(strings.TrimPrefix(req.Op, "desktop."))
		if err != nil {
			return errResult(err)
		}
		return okResult(message)
	case "privacy.status", "privacy.retry":
		privacy, ok := svc.(PrivacyService)
		if !ok {
			return errResult(errors.New("unknown_op"))
		}
		if req.Op == "privacy.status" {
			return okResult(privacy.PrivacyStatus())
		}
		if err := privacy.RetryKeychain(req.Provider); err != nil {
			return errResult(err)
		}
		return okResult(map[string]bool{"ok": true})
	case "pair.status":
		return okResult(svc.Status())
	case "pair.new":
		st, err := svc.NewPairing()
		if err != nil {
			return errResult(err)
		}
		return okResult(st)
	case "pair.wait":
		if req.PairRef == "" {
			return errResult(errors.New("pair_ref required"))
		}
		st, err := svc.WaitPairingReady(req.PairRef)
		if err != nil {
			return errResult(err)
		}
		return okResult(st)
	case "pair.accept":
		ref := req.PairRef
		if ref == "" {
			ref = svc.Status().Ref
		}
		if ref == "" {
			return errResult(errors.New("no active pairing"))
		}
		if err := svc.Admit(ref); err != nil {
			return errResult(err)
		}
		return okResult(map[string]any{"ok": true, "pair_ref": ref})
	case "pair.deny":
		ref := req.PairRef
		if ref == "" {
			ref = svc.Status().Ref
		}
		if ref == "" {
			return errResult(errors.New("no active pairing"))
		}
		if err := svc.Deny(ref); err != nil {
			return errResult(err)
		}
		return okResult(map[string]any{"ok": true, "pair_ref": ref})
	case "device.list":
		devices := svc.Devices()
		if devices == nil {
			devices = []Device{}
		}
		return okResult(map[string]any{"devices": devices})
	case "device.revoke":
		if req.DeviceID == "" {
			return errResult(errors.New("device_id required"))
		}
		if err := svc.Revoke(req.DeviceID); err != nil {
			return errResult(err)
		}
		return okResult(map[string]any{"ok": true, "device_id": req.DeviceID})
	case "relay.rekey":
		relay, err := svc.Rekey()
		if err != nil {
			return errResult(err)
		}
		return okResult(map[string]any{"ok": true, "protocol": relay.Protocol, "url": relay.URL})
	default:
		return errResult(errors.New("unknown_op"))
	}
}

func okResult(v any) Response {
	body, err := json.Marshal(v)
	if err != nil {
		return errResult(err)
	}
	return Response{OK: true, Result: body}
}

func errResult(err error) Response {
	msg := "admin request failed"
	if err != nil && err.Error() != "" {
		msg = err.Error()
	}
	return Response{OK: false, Error: msg}
}
