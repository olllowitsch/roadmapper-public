package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

//go:embed NOTICES.txt
var licenseNotices string

var version = "1.0.0-m90.40.r1.agent-management.rc1"

const pullPath = "/api/agent/v1/pull"
const heartbeatInterval = 10 * time.Second
const systemdCredentialsRoot = "/run/credentials"

var (
	uuidPattern  = regexp.MustCompile(`^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$`)
	tokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type config struct {
	Origin        string `json:"origin"`
	AgentID       string `json:"agent_id"`
	Token         string `json:"token_file"`
	CA            string `json:"ca_file"`
	Spool         string `json:"spool_directory"`
	WorkspaceRoot string `json:"workspace_root"`
}

type heartbeat struct {
	Health                  *healthMeasurement `json:"health,omitempty"`
	AcceptWorkspaceCheck    bool               `json:"accept_workspace_path_check,omitempty"`
	AcceptIsolatedLifecycle bool               `json:"accept_isolated_lifecycle,omitempty"`
	AcceptDevelopment       bool               `json:"accept_development,omitempty"`
	AcceptCodexProfiles     bool               `json:"accept_codex_profiles,omitempty"`
	AcceptReviewResume      bool               `json:"accept_review_resume,omitempty"`
	AcceptCode              bool               `json:"accept_code,omitempty"`
	AcceptVerifiedMain      bool               `json:"accept_verified_main,omitempty"`
	AcceptRelease           bool               `json:"accept_release,omitempty"`
	ManageAcceptance        bool               `json:"manage_acceptance,omitempty"`
	AcceptSetAside          bool               `json:"accept_set_aside,omitempty"`
	AcceptRevisionRestart   bool               `json:"accept_revision_restart,omitempty"`
	AcceptGit               bool               `json:"accept_git,omitempty"`
	ID                      string             `json:"agent_id"`
	Version                 string             `json:"agent_version"`
	OS                      string             `json:"os_info"`
	AcceptJobs              bool               `json:"accept_jobs,omitempty"`
	AcceptCodex             bool               `json:"accept_codex,omitempty"`
	ManageJobs              bool               `json:"manage_jobs,omitempty"`
}

func readFile(path string, limit int64, allowMode func(os.FileMode) bool) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || (allowMode != nil && !allowMode(info.Mode().Perm())) {
		return nil, errors.New("invalid file permissions or type")
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, errors.New("invalid file size or content")
	}
	return data, nil
}

func readToken(path, credentialDir, credentialRoot string) (string, error) {
	// systemd may give the service UID a named ACL entry. The ACL mask
	// appears in the group mode bits, even though the owning group has no access.
	managed := filepath.Dir(credentialDir) == credentialRoot &&
		filepath.Clean(credentialDir) == credentialDir &&
		strings.HasSuffix(filepath.Base(credentialDir), ".service") &&
		path == filepath.Join(credentialDir, "agent-token")
	data, err := readFile(path, 65, func(mode os.FileMode) bool {
		return mode&0o077 == 0 || (managed && mode == 0o440)
	})
	token := strings.TrimSuffix(string(data), "\n")
	if err != nil || !tokenPattern.MatchString(token) {
		return "", errors.New("invalid or unreadable agent token file")
	}
	return token, nil
}

func readConfig(path string) (config, string, error) {
	var cfg config
	data, err := readFile(path, 4096, nil)
	if err != nil {
		return cfg, "", errors.New("cannot read agent configuration")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&cfg) != nil || decoder.Decode(new(any)) != io.EOF {
		return cfg, "", errors.New("invalid agent configuration")
	}
	origin, err := url.Parse(cfg.Origin)
	if err != nil || origin.Scheme != "https" || origin.Hostname() == "" || origin.User != nil ||
		(origin.Path != "" && origin.EscapedPath() != "/") || origin.ForceQuery || origin.RawQuery != "" ||
		strings.Contains(cfg.Origin, "#") {
		return cfg, "", errors.New("configure an HTTPS origin")
	}
	if !uuidPattern.MatchString(cfg.AgentID) || !filepath.IsAbs(cfg.Token) ||
		(cfg.CA != "" && !filepath.IsAbs(cfg.CA)) {
		return cfg, "", errors.New("configure a provisioned agent UUID and absolute credential paths")
	}
	if (cfg.Spool != "" || cfg.WorkspaceRoot != "") &&
		(!filepath.IsAbs(cfg.Spool) || !filepath.IsAbs(cfg.WorkspaceRoot)) {
		return cfg, "", errors.New("configure absolute HELPER spool and workspace directories together")
	}
	origin.Path = pullPath
	return cfg, origin.String(), nil
}

func newClient(ca string) (*http.Client, error) {
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	if ca != "" {
		pem, err := readFile(ca, 64*1024, nil)
		roots := x509.NewCertPool()
		if err != nil || !roots.AppendCertsFromPEM(pem) {
			return nil, errors.New("invalid TLS trust file")
		}
		tlsConfig.RootCAs = roots
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.TLSClientConfig = tlsConfig
	transport.MaxResponseHeaderBytes = 8 * 1024
	transport.DisableCompression = true
	return &http.Client{
		Transport:     transport,
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, nil
}

var errHeartbeatTooLarge = errors.New("heartbeat rejected (HTTP 413)")

func pull(ctx context.Context, client *http.Client, endpoint, token string, payload []byte, acceptJobs bool) (pullReply, error) {
	resp, err := post(ctx, client, endpoint, token, payload)
	if err != nil {
		return pullReply{}, errors.New("heartbeat connection or TLS verification failed")
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNoContent:
		return pullReply{}, nil
	case resp.StatusCode == http.StatusOK:
		return decodeReply(resp, acceptJobs)
	case resp.StatusCode == http.StatusRequestEntityTooLarge:
		return pullReply{}, errHeartbeatTooLarge
	default:
		return pullReply{}, fmt.Errorf("heartbeat rejected (HTTP %d)", resp.StatusCode)
	}
}

func pullHeartbeat(ctx context.Context, client *http.Client, endpoint, token string, message heartbeat) (pullReply, error) {
	data := encodeHeartbeat(message, heartbeatLimit)
	reply, err := pull(ctx, client, endpoint, token, data, message.AcceptJobs)
	if errors.Is(err, errHeartbeatTooLarge) && len(data) > legacyHeartbeatLimit {
		// An older proxy or server rejects the oversized body before processing the pull.
		return pull(ctx, client, endpoint, token, encodeHeartbeat(message, legacyHeartbeatLimit), message.AcceptJobs)
	}
	return reply, err
}

func run(ctx context.Context, path string) error {
	cfg, endpoint, err := readConfig(path)
	if err != nil {
		return err
	}
	token, err := readToken(cfg.Token, os.Getenv("CREDENTIALS_DIRECTORY"), systemdCredentialsRoot)
	if err != nil {
		return err
	}
	client, err := newClient(cfg.CA)
	if err != nil {
		return err
	}
	defer client.CloseIdleConnections()

	a := jobAgent{client: client, endpoint: endpoint, token: token, id: cfg.AgentID}
	interval := heartbeatInterval
	if cfg.Spool != "" {
		a.spool, err = openSpool(cfg, path, endpoint)
		if err != nil {
			return err
		}
		defer a.spool.lock.Close()
		defer a.spool.root.Close()
		interval = jobInterval
	}
	var workers sync.WaitGroup
	workCtx, cancel := context.WithCancel(ctx)
	defer func() {
		cancel()
		workers.Wait()
	}()
	if a.spool != nil {
		a.codex = &codexEvidence{}
		if a.recoverReports(workCtx, &workers) != nil || a.recoverGitReports(workCtx, &workers) != nil {
			return errors.New("cannot inspect agent spool")
		}
	}

	var codexStatus atomic.Pointer[codexSample]
	if a.spool != nil {
		workers.Go(func() {
			monitorCodex(workCtx, a.spool.path, a.codex, func(sample codexSample) { codexStatus.Store(&sample) })
		})
	}
	samples := make(chan healthSample, 1)
	storagePaths := make(chan []string, 1)
	go monitorHealth(workCtx, cfg, samples, storagePaths)
	heartbeatMessage := func(accept, acceptGit, acceptWorkspaceCheck bool) heartbeat {
		var health *healthMeasurement
		select {
		case sample := <-samples:
			age := time.Since(sample.started)
			if age < 2*heartbeatInterval {
				sample.AgeMillis = age.Milliseconds()
				health = &sample.healthMeasurement
				if codex := codexStatus.Load(); codex != nil {
					now := time.Now()
					if age := now.Sub(codex.at); age < codexProbeLifetime {
						report := codex.report
						report.AgeMillis = age.Milliseconds()
						report.Run = a.codex.latest(now)
						health.Codex = &report
					}
				}
			}
		default:
		}
		return heartbeat{
			Health: health, ID: cfg.AgentID, Version: version, OS: runtime.GOOS + "/" + runtime.GOARCH,
			AcceptWorkspaceCheck: acceptWorkspaceCheck, AcceptDevelopment: accept && developmentAvailable(),
			AcceptJobs: accept, AcceptCodex: accept, AcceptCode: accept, AcceptReviewResume: accept, AcceptCodexProfiles: accept, AcceptIsolatedLifecycle: accept,
			AcceptRelease: acceptGit, AcceptVerifiedMain: acceptGit, ManageJobs: a.spool != nil, ManageAcceptance: a.spool != nil, AcceptGit: acceptGit, AcceptRevisionRestart: acceptGit, AcceptSetAside: acceptGit,
		}
	}
	gitSlot := make(chan struct{}, 1)
	slots := make(chan struct{}, parallelJobs)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	cleanupSlot := make(chan struct{}, 1)
	workspaceCheckSlot := make(chan struct{}, 1)
	previous := "starting"
	proof := newDeploymentHeartbeat(a.spool, os.Getenv("INVOCATION_ID"))
	proofWriteFailed := false
	for {
		accept := a.spool != nil && len(slots) < cap(slots)
		acceptGit := a.spool != nil && len(gitSlot) == 0
		acceptWorkspaceCheck := a.spool != nil && len(workspaceCheckSlot) == 0
		request := heartbeatMessage(accept, acceptGit, acceptWorkspaceCheck)
		current := "heartbeat connected"
		started := deploymentHeartbeatStart(proof)
		reply, err := pullHeartbeat(ctx, client, endpoint, token, request)
		if err != nil {
			current = err.Error()
		}
		if ctx.Err() != nil {
			return nil
		}
		if proof != nil && err == nil {
			failed := started <= 0 || proof.confirm(a.spool, request, started) != nil
			if failed && !proofWriteFailed {
				log.Print("Cannot record deployment heartbeat proof")
			}
			proofWriteFailed = failed
		}
		if current != previous {
			log.Print(current)
			previous = current
		}
		if reply.StoragePaths != nil {
			select {
			case storagePaths <- reply.StoragePaths:
			default:
			}
		}
		if a.spool != nil {
			for _, request := range reply.Cancellations {
				a.cancelJob(workCtx, request, &workers)
			}
		}
		if a.spool != nil && len(reply.StdoutCleanups) > 0 && len(cleanupSlot) == 0 {
			cleanupSlot <- struct{}{}
			workers.Go(func() {
				defer func() { <-cleanupSlot }()
				for _, request := range reply.StdoutCleanups {
					a.purgeAcknowledgedStdout(workCtx, request)
				}
			})
		}
		if acceptGit && reply.GitOperation != nil {
			order := *reply.GitOperation
			gitSlot <- struct{}{}
			workers.Go(func() {
				defer func() { <-gitSlot }()
				a.executeGit(workCtx, order)
			})
		}
		if acceptWorkspaceCheck && reply.WorkspacePathCheck != nil {
			check := *reply.WorkspacePathCheck
			workspaceCheckSlot <- struct{}{}
			workers.Go(func() {
				defer func() { <-workspaceCheckSlot }()
				a.reportWorkspacePathCheck(workCtx, check)
			})
		}
		job := reply.Job
		if job.ID != "" {
			dir, err := a.spool.record(job)
			if err == nil {
				slots <- struct{}{}
				workers.Go(func() {
					defer func() { <-slots }()
					a.execute(workCtx, dir, job)
				})
			} else if !errors.Is(err, os.ErrExist) {
				log.Print("Job assignment could not be recorded")
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--supervise-helper" {
		if supervise(os.Args[2]) != nil {
			os.Exit(1)
		}
		return
	}
	path := flag.String("config", "/etc/roadmapper-agent/agent.json", "agent configuration file")
	showVersion := flag.Bool("version", false, "print agent version")
	showLicenses := flag.Bool("licenses", false, "print project and Go runtime notices")
	flag.Parse()
	if *showLicenses {
		fmt.Print(licenseNotices)
		return
	}
	if *showVersion {
		fmt.Println(version)
		return
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *path); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}
