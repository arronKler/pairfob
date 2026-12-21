package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"time"

	"pairfob/internal/admin"
	"pairfob/internal/audit"
	"pairfob/internal/daemon"
	"pairfob/internal/logfile"
	"pairfob/internal/mux"
	"pairfob/internal/pairingqr"
	"pairfob/internal/remotedesktop"
	"pairfob/internal/runtime"
	"pairfob/internal/state"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "agent-hook" {
		_ = agentHook(os.Args[2:], os.Stdin)
		return
	}
	if len(os.Args) > 1 {
		sock, err := admin.SocketPath()
		if err != nil {
			log.Fatal("admin socket: ", err)
		}
		if err := runCommand(os.Args[1:], sock); err != nil {
			if errors.Is(err, errHerdrPending) {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(2)
			}
			if errors.Is(err, errDoctor) {
				os.Exit(1)
			}
			log.Fatal(err)
		}
		return
	}
	sock, err := admin.SocketPath()
	if err != nil {
		log.Fatal("admin socket: ", err)
	}
	if err := runBareCommand(os.Stdout, sock, stdoutIsTTY()); err != nil {
		if errors.Is(err, admin.ErrNotRunning) {
			os.Exit(1)
		}
		log.Fatal(err)
	}
}

func runDaemon(store *state.Store, sock string) error {
	if logWriter, logErr := logfile.Open(filepath.Join(store.Dir, "pairfob.log"), 8<<20); logErr == nil {
		log.SetOutput(logWriter)
	}
	process, err := newProcessInfo(store.Dir)
	if err != nil {
		return fmt.Errorf("running executable: %w", err)
	}
	ln, err := admin.Listen(sock)
	if err != nil {
		return err
	}
	defer ln.Close()
	completeUpdateBoot, err := beginUpdateBoot(store.Dir)
	if err != nil {
		return fmt.Errorf("update recovery: %w", err)
	}
	logger, err := audit.Open(store.AuditPath())
	if err != nil {
		return fmt.Errorf("audit: %w", err)
	}
	defer logger.Close()

	devFake := getenv("PAIRFOB_DEV_FAKE_RUNTIME", "") == "1"
	multiSession := herdrMultiSessionEnabled()
	rt, source, rtErr := runtime.OpenConfigured(devFake, multiSession)
	if rtErr != nil {
		log.Printf("runtime herdr_offline: %v", rtErr)
		rt = runtime.NewOffline(rtErr)
	} else {
		go prepareRuntimeAvailability(rt, source, herdrAutostartEnabled(devFake))
	}

	stored, err := store.LoadRelay()
	if err != nil {
		return fmt.Errorf("relay.json: %w", err)
	}
	if err := reconcilePendingEnroll(store, stored); err != nil {
		return fmt.Errorf("enroll-pending.json: %w", err)
	}
	env := muxEnvFromProcess(stored)
	if pending, ok, pendingErr := store.LoadPendingEnroll(); pendingErr != nil {
		return fmt.Errorf("enroll-pending.json: %w", pendingErr)
	} else if ok {
		env.PendingEnrollOrigin = pending.Origin
	}
	plan, err := inferMux(env)
	if err != nil {
		return err
	}
	if plan.Protocol == 2 && !plan.NeedEnroll {
		resumedRelay, resumed, err := resumeRekeyV2(store, plan.Origin)
		if err != nil {
			return fmt.Errorf("resume relay rekey: %w", err)
		}
		if resumed {
			stored = resumedRelay
			env = muxEnvFromProcess(stored)
			plan, err = inferMux(env)
			if err != nil {
				return err
			}
		}
	}
	engA, hubSide := mux.NewPipePair(128)
	eng, err := daemon.NewPersistentEngine(nil, engA, rt, store, logger)
	if err != nil {
		return fmt.Errorf("engine: %w", err)
	}
	// Release upload reservations/staging FDs on shutdown without touching
	// committed files. Ordinary disconnects do not call this.
	defer eng.CloseUploads()
	eng.Build = version
	// The phone shows balances as soon as it connects: warm the account cache
	// when its session is established instead of on the first quota request.
	eng.QuotaPrefetch = true
	updater := newRemoteUpdater(store.Dir)
	eng.Updater = updater
	if getenv("PAIRFOB_MACHINE_LINK", "1") != "0" {
		eng.Machines = newMachineLinkService(rt, store.Dir, machineInstallFromEnv(), log.Printf)
	}
	if getenv("PAIRFOB_P2P", "1") != "0" {
		eng.Direct = newWebRTCAcceptor()
		eng.Desktop = remotedesktop.LocalHost{Dir: store.Dir}
	}
	runtimeConfig := daemon.RuntimeConfig{
		MuxProtocol:      plan.Protocol,
		PushEnabled:      getenv("PAIRFOB_PUSH", "1") == "1",
		LocalOnlyMonitor: getenv("PAIRFOB_MONITOR_REMOTE", "1") == "0",
		AutoAdmit:        getenv("PAIRFOB_DEV_AUTO_ADMIT", "") == "1",
	}
	runtimeConfig.Origin = plan.Origin
	if plan.NeedEnroll {
		relay, err := enrollV2(store, plan.Origin)
		if err != nil {
			return fmt.Errorf("enroll: %w", err)
		}
		runtimeConfig.RelayURL, runtimeConfig.ReconnectToken = relay.URL, relay.ReconnectToken
		id, _, _, err := store.LoadOrCreateIdentity()
		if err != nil {
			return fmt.Errorf("state identity: %w", err)
		}
		runtimeConfig.DaemonID = id.DaemonID
	} else if plan.DialURL != "" {
		runtimeConfig.RelayURL = plan.DialURL
	}
	target := eng.ConfigureRuntime(runtimeConfig)
	if runtimeConfig.LocalOnlyMonitor {
		log.Printf("remote monitor disabled (PAIRFOB_MONITOR_REMOTE=0): skipping remote choice reads and push")
	}
	if runtimeConfig.AutoAdmit {
		log.Printf("DEV_AUTO_ADMIT accepted the active pairing slot")
	}

	go eng.RecvLoop(nil)
	link := newRelayLink(hubSide)
	go link.sendLoop()
	ready := make(chan error, 1)
	go runRelay(link, eng, target.RelayURL, "", ready)
	if err := <-ready; err != nil {
		return fmt.Errorf("relay: %w", err)
	}
	go eng.MonitorPush(nil, 2*time.Second)

	if err := announceStartup(eng, sock, getenv("PAIRFOB_PAIR_CODE", "")); err != nil {
		return err
	}

	if err := completeUpdateBoot(); err != nil {
		return fmt.Errorf("complete update: %w", err)
	}
	updateCtx, updateCancel := context.WithCancel(context.Background())
	defer updateCancel()
	go newAutoUpdater(eng, updater, store.Dir, logger).Run(updateCtx)
	var desktopChanged chan struct{}
	if eng.Desktop != nil && remotedesktop.StandbySupported() {
		desktopChanged = make(chan struct{}, 1)
		host := remotedesktop.LocalHost{Dir: store.Dir}
		go host.MonitorStandby(updateCtx, desktopChanged)
	}
	log.Printf("pairfob admin %s daemon_id %s", sock, target.DaemonID)
	err = admin.Serve(ln, liveAdmin{eng: eng, store: store, desktopChanged: desktopChanged, origin: plan.Origin, process: process, stop: func() { _ = ln.Close() }})
	if errors.Is(err, net.ErrClosed) {
		return nil
	}
	return err
}

func prepareRuntimeAvailability(rt runtime.Runtime, source string, autostart bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if herdr, ok := rt.(*runtime.Herdr); ok && autostart {
		availability, err := herdr.EnsureServer(ctx)
		if err != nil {
			log.Printf("runtime herdr_autostart_failed: %v; continuing offline", err)
			return
		}
		if availability.Started {
			log.Printf("runtime herdr_autostarted %s proto=%d", source, availability.Descriptor.Protocol)
		} else {
			log.Printf("runtime %s proto=%d", source, availability.Descriptor.Protocol)
		}
		return
	}
	descriptor, err := rt.Describe(ctx, runtime.DefaultSession())
	if err != nil {
		log.Printf("runtime herdr_offline: %v", err)
		return
	}
	log.Printf("runtime %s proto=%d", source, descriptor.Protocol)
}

func herdrAutostartEnabled(devFake bool) bool {
	return !devFake && getenv("PAIRFOB_HERDR_AUTOSTART", "1") != "0"
}

func herdrMultiSessionEnabled() bool {
	if value := getenv("PAIRFOB_MULTI_SESSION", ""); value != "" {
		return value == "1"
	}
	// Herdr exports HERDR_SOCKET_PATH into every pane, so an install from a
	// default-session pane persists the default path; only another path pins.
	socket := os.Getenv("HERDR_SOCKET_PATH")
	if socket == "" {
		return true
	}
	fallback := runtime.FallbackSocket()
	return fallback != "" && filepath.Clean(socket) == filepath.Clean(fallback)
}

func offerPairingOnStart(_ int, explicitCode string) bool {
	return explicitCode != ""
}

func announceStartup(eng *daemon.Engine, sock, explicitCode string) error {
	status := eng.PairingStatus()
	if status.RelayReplaced {
		return nil
	}
	if offerPairingOnStart(status.Devices, explicitCode) {
		offer, err := eng.OpenPairing(explicitCode)
		if errors.Is(err, daemon.ErrRelayReplaced) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("pairing: %w", err)
		}
		if err := pairingqr.Print(os.Stdout, pairingqr.Offer{Code: offer.Code, Ref: offer.Ref, URL: offer.URL, Loc: offer.Loc}, time.Until(offer.ExpiresAt)); err != nil {
			return fmt.Errorf("pairing QR: %w", err)
		}
		return nil
	}
	n := eng.PairingStatus().Devices
	switch n {
	case 0:
		fmt.Printf("Pairfob is running. Pair a device: pairfob pair\n")
	case 1:
		fmt.Printf("Pairfob is running. 1 device paired. Pair another: pairfob pair\n")
	default:
		fmt.Printf("Pairfob is running. %d devices paired. Pair another: pairfob pair\n", n)
	}
	return nil
}

type liveAdmin struct {
	desktopChanged chan<- struct{}
	eng            *daemon.Engine
	store          *state.Store
	origin         string
	process        admin.ProcessInfo
	stop           func()
}

func (a liveAdmin) Status() admin.Pairing {
	st := a.eng.PairingStatus()
	p2p := a.eng.Direct != nil
	return admin.Pairing{
		Ref: st.Ref, Code: st.Code, URL: st.URL, Loc: st.Loc,
		Admitted: st.Admitted, Ready: st.Ready, Devices: st.Devices,
		ExpiresAt: st.ExpiresAt, Host: a.eng.HostName(), Runtime: a.eng.RuntimeKind(), P2P: &p2p, RelayReplaced: st.RelayReplaced,
	}
}

func (a liveAdmin) NewPairing() (admin.Pairing, error) {
	st, err := a.eng.OpenPairing("")
	if err != nil {
		return admin.Pairing{}, err
	}
	return admin.Pairing{
		Ref: st.Ref, Code: st.Code, URL: st.URL, Loc: st.Loc, Devices: st.Devices,
		ExpiresAt: st.ExpiresAt, Host: a.eng.HostName(), Runtime: a.eng.RuntimeKind(),
	}, nil
}

func (a liveAdmin) WaitPairingReady(ref string) (admin.Pairing, error) {
	st, err := a.eng.WaitPairingReady(ref)
	if err != nil {
		return admin.Pairing{}, err
	}
	return admin.Pairing{
		Ref: st.Ref, Code: st.Code, URL: st.URL, Loc: st.Loc,
		Admitted: st.Admitted, Ready: st.Ready, Devices: st.Devices,
		ExpiresAt: st.ExpiresAt, Host: a.eng.HostName(), Runtime: a.eng.RuntimeKind(),
	}, nil
}

func (a liveAdmin) Admit(ref string) error { return a.eng.Admit(ref) }
func (a liveAdmin) Deny(ref string) error  { return a.eng.Deny(ref) }

func (a liveAdmin) Devices() []admin.Device {
	rows := a.eng.ListDeviceSummaries()
	out := make([]admin.Device, len(rows))
	for i, d := range rows {
		connected := d.Connected
		out[i] = admin.Device{
			ID: d.ID, Label: d.Label, Created: d.Created, LastSeen: d.LastSeen,
			RevokedAt: d.RevokedAt, SubscriptionCount: d.SubscriptionCount,
			Connected: &connected,
		}
	}
	return out
}

func (a liveAdmin) Revoke(id string) error { return a.eng.RevokeDevice(id) }

func (a liveAdmin) Rekey() (admin.Relay, error) {
	if a.store == nil {
		return admin.Relay{}, errors.New("state store required")
	}
	var relay state.Relay
	err := a.eng.RotateReconnectCredential(func() (string, error) {
		var rotateErr error
		relay, rotateErr = rekeyV2(a.store, a.origin)
		return relay.ReconnectToken, rotateErr
	})
	if err != nil {
		return admin.Relay{}, err
	}
	return admin.Relay{URL: relay.URL, Protocol: relay.Protocol}, nil
}
