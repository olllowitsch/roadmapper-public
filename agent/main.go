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

var version = "4.0.0"

const pullPath = "/api/agent/v1/pull"
const heartbeatInterval = 10 * time.Second
const systemdCredentialsRoot = "/run/credentials"

var (
	uuidPattern  = regexp.MustCompile(`^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$`)
	tokenPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type config struct {
	Origin             string `json:"origin"`
	AgentID            string `json:"agent_id"`
	Token              string `json:"token_file"`
	CA                 string `json:"ca_file"`
	Spool              string `json:"spool_directory"`
	WorkspaceRoot      string `json:"workspace_root"`
	TestDBBroker       string `json:"test_db_broker,omitempty"`
	StrictReviewSocket string `json:"strict_review_socket,omitempty"`
	// M10.70: total runtime and inactivity limits of each executor run.
	ExecutionLimits *executionLimitsConfig `json:"execution_limits,omitempty"`
}

type heartbeat struct {
	AcceptMilestoneRun        bool                 `json:"accept_milestone_run,omitempty"`
	AcceptMilestonePlan       bool                 `json:"accept_milestone_plan,omitempty"`
	AcceptTestProbe           bool                 `json:"accept_test_probe,omitempty"`
	Executors                 []executorCapability `json:"executors,omitempty"`
	AcceptRoadmapPlanner      bool                 `json:"accept_roadmap_planner,omitempty"`
	AcceptAdministrativeTests bool                 `json:"accept_administrative_tests,omitempty"`
	AcceptModelEscalation     bool                 `json:"accept_model_escalation,omitempty"`
	AcceptExtendedSessions    bool                 `json:"accept_extended_sessions,omitempty"`
	AcceptRoleSessions        bool                 `json:"accept_checkpoint_sessions,omitempty"`
	AcceptCoherent            bool                 `json:"accept_coherent_prompt,omitempty"`
	AcceptLargePrompt         bool                 `json:"accept_large_prompt,omitempty"`
	AcceptCodeBase            bool                 `json:"accept_code_base,omitempty"`
	AcceptReviewComparison    bool                 `json:"accept_review_comparison,omitempty"`
	AcceptReviewEnvironment   bool                 `json:"accept_review_environment,omitempty"`
	Health                    *healthMeasurement   `json:"health,omitempty"`
	AcceptWorkspaceCheck      bool                 `json:"accept_workspace_path_check,omitempty"`
	AcceptProjectImport       bool                 `json:"accept_project_import,omitempty"`
	AcceptProjectExport       bool                 `json:"accept_project_export,omitempty"`
	AcceptIsolatedLifecycle   bool                 `json:"accept_isolated_lifecycle,omitempty"`
	AcceptDevelopmentReview   bool                 `json:"accept_development_review,omitempty"`
	AcceptDevelopment         bool                 `json:"accept_development,omitempty"`
	AcceptCodexProfiles       bool                 `json:"accept_codex_profiles,omitempty"`
	AcceptReviewResume        bool                 `json:"accept_review_resume,omitempty"`
	AcceptCode                bool                 `json:"accept_code,omitempty"`
	AcceptVerifiedMain        bool                 `json:"accept_verified_main,omitempty"`
	AcceptInitialGitRetry     bool                 `json:"accept_initial_git_retry,omitempty"`
	AcceptGitRecovery         bool                 `json:"accept_git_recovery,omitempty"`
	AcceptRelease             bool                 `json:"accept_release,omitempty"`
	ManageAcceptance          bool                 `json:"manage_acceptance,omitempty"`
	AcceptSetAside            bool                 `json:"accept_set_aside,omitempty"`
	AcceptRevisionRestart     bool                 `json:"accept_revision_restart,omitempty"`
	AcceptGit                 bool                 `json:"accept_git,omitempty"`
	ID                        string               `json:"agent_id"`
	Version                   string               `json:"agent_version"`
	OS                        string               `json:"os_info"`
	AcceptJobs                bool                 `json:"accept_jobs,omitempty"`
	AcceptCodex               bool                 `json:"accept_codex,omitempty"`
	ManageJobs                bool                 `json:"manage_jobs,omitempty"`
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
	if cfg.TestDBBroker != "" && (!filepath.IsAbs(cfg.TestDBBroker) || filepath.Clean(cfg.TestDBBroker) != cfg.TestDBBroker) {
		return cfg, "", errors.New("invalid test database broker socket path")
	}
	if cfg.StrictReviewSocket != "" && (!filepath.IsAbs(cfg.StrictReviewSocket) || filepath.Clean(cfg.StrictReviewSocket) != cfg.StrictReviewSocket) {
		return cfg, "", errors.New("configure an absolute strict REVIEW socket path")
	}
	if _, err := cfg.ExecutionLimits.resolve(); err != nil {
		return cfg, "", err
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
var errHeartbeatInvalid = errors.New("heartbeat rejected (HTTP 400)")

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
		reply, err := decodeReply(resp, acceptJobs)
		if err == nil && !reply.currentDevelopment() {
			return pullReply{}, errors.New("retired development order in agent pull")
		}
		return reply, err
	case resp.StatusCode == http.StatusRequestEntityTooLarge:
		return pullReply{}, errHeartbeatTooLarge
	case resp.StatusCode == http.StatusBadRequest:
		// Only the pre-dispatch schema rejection permits a compatibility retry.
		var problem map[string]string
		body, err := io.ReadAll(io.LimitReader(resp.Body, 513))
		if err == nil && len(body) <= 512 && json.Unmarshal(body, &problem) == nil && len(problem) == 1 && problem["error"] == "Invalid agent data." {
			return pullReply{}, errHeartbeatInvalid
		}
		return pullReply{}, errors.New("heartbeat rejected (HTTP 400, unexpected response)")
	default:
		return pullReply{}, fmt.Errorf("heartbeat rejected (HTTP %d)", resp.StatusCode)
	}
}

// V3 supports execution_readiness and HELPER assignments.
// Only remove the V4 probe extension, and never mutate the next V4 sample.
func v3Heartbeat(message heartbeat) heartbeat {
	message.AcceptTestProbe = false
	if message.Health != nil {
		health := *message.Health
		health.TestProbe, health.LastTest = nil, nil
		message.Health = &health
	}
	return message
}

func pullHeartbeat(ctx context.Context, client *http.Client, endpoint, token string, message heartbeat) (pullReply, error) {
	limit := heartbeatLimit
	attempt := func(message heartbeat) (pullReply, error) {
		data := encodeHeartbeat(message, limit)
		if len(data) > limit {
			return pullReply{}, errHeartbeatTooLarge
		}
		reply, err := pull(ctx, client, endpoint, token, data, message.AcceptJobs)
		if errors.Is(err, errHeartbeatTooLarge) && len(data) > legacyHeartbeatLimit {
			// An older proxy or server rejects the oversized body before processing the pull.
			limit = legacyHeartbeatLimit
			data = encodeHeartbeat(message, limit)
			if len(data) > limit {
				return pullReply{}, errHeartbeatTooLarge
			}
			return pull(ctx, client, endpoint, token, data, message.AcceptJobs)
		}
		return reply, err
	}
	reply, err := attempt(message)
	if errors.Is(err, errHeartbeatInvalid) && message.AcceptMilestoneRun {
		message.AcceptMilestoneRun = false
		reply, err = attempt(message)
	}
	if errors.Is(err, errHeartbeatInvalid) && message.AcceptMilestonePlan {
		message.AcceptMilestonePlan = false
		reply, err = attempt(message)
	}
	if errors.Is(err, errHeartbeatInvalid) && (message.AcceptTestProbe ||
		message.Health != nil && (message.Health.TestProbe != nil || message.Health.LastTest != nil)) {
		message = v3Heartbeat(message)
		reply, err = attempt(message)
	}
	if errors.Is(err, errHeartbeatInvalid) && message.AcceptRoadmapPlanner {
		message.AcceptRoadmapPlanner = false
		reply, err = attempt(message)
	}
	if errors.Is(err, errHeartbeatInvalid) && message.AcceptProjectImport {
		message.AcceptProjectImport = false
		reply, err = attempt(message)
	}
	if errors.Is(err, errHeartbeatInvalid) && message.AcceptProjectExport {
		// Older servers reject unknown capability fields before dispatching work.
		message.AcceptProjectExport = false
		return attempt(message)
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

	limits, _ := cfg.ExecutionLimits.resolve() // validated by readConfig
	a := jobAgent{client: client, endpoint: endpoint, token: token, id: cfg.AgentID, strictReviewSocket: cfg.StrictReviewSocket, testDBBroker: cfg.TestDBBroker, limits: limits}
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
		a.lastTest = &atomic.Pointer[testEvidence]{}
		a.ollama = &atomic.Pointer[executorCapability]{}
		a.claudeStatus = &atomic.Pointer[string]{}
		a.quotas = &quotaReadings{}
		if a.recoverReports(workCtx, &workers) != nil || a.recoverGitReports(workCtx, &workers) != nil {
			return errors.New("cannot inspect agent spool")
		}
	}

	var latestProbe atomic.Pointer[workspaceObservation]
	probeSlot := make(chan struct{}, 1)
	var legacy codexMonitor
	var executionReadiness atomic.Pointer[[]executionProbe]
	if a.spool != nil {
		workers.Go(func() { a.monitorQuota(workCtx) })
		workers.Go(func() { a.monitorReconciliation(workCtx) })
		workers.Go(func() { monitorOllama(workCtx, a.spool.path, a.ollama) })
		workers.Go(func() { monitorClaude(workCtx, a.spool.path, a.claudeStatus) })
		workers.Go(func() { legacy.run(workCtx, a) })
		workers.Go(func() { monitorExecutionReadiness(workCtx, a.spool.path, a.testDBBroker, &executionReadiness) })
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
				legacy.report(health, a)
			}
		default:
		}
		if samples := executionReadiness.Load(); samples != nil {
			if health == nil {
				health = &healthMeasurement{AgeMillis: -1}
			}
			now := time.Now()
			for _, sample := range *samples {
				sample.AgeMillis = now.Sub(sample.checked).Milliseconds()
				health.ExecutionReadiness = append(health.ExecutionReadiness, sample)
			}
		}
		if a.spool != nil {
			if health == nil {
				health = &healthMeasurement{AgeMillis: -1}
			}
			if sample := latestProbe.Load(); sample != nil {
				copy := *sample
				copy.Age = time.Since(copy.checked).Milliseconds()
				health.TestProbe = &copy
			}
			health.LastTest = a.lastTest.Load()
		}
		development := a.spool != nil && developmentAvailable()
		administrative := a.spool != nil && administrativeHost(cfg.TestDBBroker)
		return heartbeat{
			AcceptMilestoneRun:  accept || acceptGit,
			AcceptMilestonePlan: accept || acceptGit,
			AcceptTestProbe:     a.spool != nil, Executors: a.discoverExecutors(legacy.configured.Load(), development, administrative), Health: health, ID: cfg.AgentID, Version: version, OS: runtime.GOOS + "/" + runtime.GOARCH,
			AcceptAdministrativeTests: administrative, AcceptWorkspaceCheck: acceptWorkspaceCheck, AcceptDevelopment: accept && development, AcceptDevelopmentReview: accept && development,
			AcceptRoadmapPlanner: accept, AcceptModelEscalation: accept, AcceptExtendedSessions: accept, AcceptRoleSessions: accept, AcceptCoherent: accept, AcceptLargePrompt: accept, AcceptReviewEnvironment: accept, AcceptReviewComparison: accept, AcceptCodeBase: accept, AcceptJobs: accept, AcceptCodex: accept, AcceptCode: accept, AcceptReviewResume: accept, AcceptCodexProfiles: accept, AcceptIsolatedLifecycle: accept,
			AcceptRelease: acceptGit, AcceptVerifiedMain: acceptGit, AcceptGitRecovery: acceptGit, AcceptInitialGitRetry: acceptGit, ManageJobs: a.spool != nil, ManageAcceptance: a.spool != nil, AcceptGit: acceptGit, AcceptRevisionRestart: acceptGit, AcceptSetAside: acceptGit, AcceptProjectExport: acceptGit, AcceptProjectImport: acceptGit,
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
		if acceptGit && reply.GitOperation == nil && reply.ProjectExport != nil {
			order := *reply.ProjectExport
			gitSlot <- struct{}{}
			workers.Go(func() {
				defer func() { <-gitSlot }()
				a.exportProjectGit(workCtx, order)
			})
		}
		if acceptGit && reply.GitOperation == nil && reply.ProjectExport == nil && reply.ProjectImport != nil {
			order := *reply.ProjectImport
			gitSlot <- struct{}{}
			workers.Go(func() {
				defer func() { <-gitSlot }()
				a.importProject(workCtx, order)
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
		if q := reply.TestProbe; accept && q != nil && q.validFor(a.id) && len(probeSlot) == 0 {
			probeSlot <- struct{}{}
			workers.Go(func() {
				defer func() { <-probeSlot }()
				observation := a.measureWorkspace(workCtx, *q)
				observation.log()
				latestProbe.Store(&observation)
			})
		}
		job := reply.Job
		if job.ID != "" && job.authorizedFor(a.id) {
			dir, err := a.spool.record(reply)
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
	if len(os.Args) == 7 && os.Args[1] == "--probe-review-runtime" {
		if reason := probeReviewToolchain(os.Args[2], os.Args[3], os.Args[4], os.Args[5], os.Args[6]); reason != "" {
			fmt.Fprintln(os.Stderr, "roadmapper-review-blocked:"+reason)
			os.Exit(125)
		}
		fmt.Println("roadmapper-restricted-review-ok")
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "--claude-stdio" {
		claudeRelay()
		return
	}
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
