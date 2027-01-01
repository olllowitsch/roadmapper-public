package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

const testDBSocket = ".s.PGSQL.5432"

var testDBName = regexp.MustCompile("^rmtest_[0-9a-f]{32}$")

type testDBBinding struct {
	Agent     string `json:"agent"`
	Workspace string `json:"workspace"`
	Job       string `json:"job"`
	Run       string `json:"milestone_run_id,omitempty"`
	Revision  string `json:"revision,omitempty"`
	Execution string `json:"execution"`
	Source    string `json:"source"`
}

type testDBResponse struct {
	State   string        `json:"state"`
	Reason  string        `json:"reason"`
	Binding testDBBinding `json:"binding"`
	Name    string        `json:"name"`
	Token   string        `json:"token"`
}

func administrativeProfile(profile string) bool {
	return profile == "administrative-review" || profile == "development-db"
}

func administrativeHost(path string) bool {
	info, err := os.Lstat(path)
	return developmentAvailable() && err == nil && info.Mode().Type() == os.ModeSocket
}

func (job assignment) administrativeBinding(source string) testDBBinding {
	return testDBBinding{Agent: os.Getenv("ROADMAP_TEST_DB_AGENT"), Workspace: job.WorkspaceID, Job: job.ID,
		Run: job.Worktree.Run, Revision: job.Worktree.Revision, Execution: job.ExecutionID, Source: source}
}

func administrativeRequest(ctx context.Context, job assignment, source, op string) (net.Conn, *json.Decoder, testDBResponse, error) {
	var response testDBResponse
	path := os.Getenv("ROADMAP_TEST_DB_BROKER")
	if !administrativeHost(path) {
		return nil, nil, response, errors.New("authorized PostgreSQL test broker socket or host opt-in is missing")
	}
	binding := job.administrativeBinding(source)
	dialer := net.Dialer{Timeout: 3 * time.Second}
	conn, err := dialer.DialContext(ctx, "unix", path)
	if err != nil {
		return nil, nil, response, errors.New("authorized PostgreSQL test broker is unreachable")
	}
	stopRequest := context.AfterFunc(ctx, func() { conn.Close() })
	defer stopRequest()
	_ = conn.SetDeadline(time.Now().Add(28 * time.Second))
	decoder := json.NewDecoder(io.LimitReader(conn, 8192))
	err = json.NewEncoder(conn).Encode(struct {
		Operation string `json:"operation"`
		testDBBinding
	}{op, binding})
	if err == nil {
		err = decoder.Decode(&response)
	}
	if err != nil || response.State != "ready" || response.Binding != binding {
		conn.Close()
		if response.State == "blocked" && len(response.Reason) > 0 && len(response.Reason) <= 200 {
			return nil, nil, response, errors.New(response.Reason)
		}
		return nil, nil, response, errors.New("test database broker did not return bound readiness within the deadline")
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, decoder, response, nil
}

type testDBLease struct {
	name      string
	directory string
	ctrl      net.Conn
	reply     *json.Decoder
	listener  *net.UnixListener
	stop      context.CancelFunc
	done      chan struct{}
}

func openTestDB(ctx context.Context, job assignment, source, parent string) (*testDBLease, error) {
	conn, decoder, response, err := administrativeRequest(ctx, job, source, "lease")
	if err != nil {
		return nil, err
	}
	return listenTestDB(ctx, conn, decoder, response, parent)
}

func listenTestDB(ctx context.Context, conn net.Conn, decoder *json.Decoder, response testDBResponse, parent string) (*testDBLease, error) {
	if !testDBName.MatchString(response.Name) || !testDigestPattern.MatchString(response.Token) {
		conn.Close()
		return nil, errors.New("test database broker returned an invalid lease")
	}
	directory, err := os.MkdirTemp(parent, "pg-")
	if err != nil {
		conn.Close()
		return nil, err
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: filepath.Join(directory, testDBSocket), Net: "unix"})
	if err != nil {
		conn.Close()
		os.RemoveAll(directory)
		return nil, err
	}
	relayCtx, stop := context.WithCancel(ctx)
	lease := &testDBLease{response.Name, directory, conn, decoder, listener, stop, make(chan struct{})}
	go lease.relay(relayCtx, response.Token)
	return lease, nil
}

func (lease *testDBLease) relay(ctx context.Context, token string) {
	defer close(lease.done)
	closeListener := context.AfterFunc(ctx, func() { lease.listener.Close() })
	defer closeListener()
	var transfers sync.WaitGroup
	defer transfers.Wait()
	slots := make(chan struct{}, 4)
	for {
		client, err := lease.listener.AcceptUnix()
		if err != nil {
			return
		}
		select {
		case slots <- struct{}{}:
		default:
			client.Close()
			continue
		}
		transfers.Go(func() {
			defer func() { <-slots }()
			defer client.Close()
			dialer := net.Dialer{Timeout: 3 * time.Second}
			remote, err := dialer.DialContext(ctx, "unix", os.Getenv("ROADMAP_TEST_DB_BROKER"))
			if err != nil {
				return
			}
			defer remote.Close()
			closeStreams := context.AfterFunc(ctx, func() { client.Close(); remote.Close() })
			defer closeStreams()
			if json.NewEncoder(remote).Encode(map[string]string{"operation": "attach", "token": token}) != nil {
				return
			}
			var upload sync.WaitGroup
			upload.Go(func() {
				io.Copy(remote, client)
				remote.(*net.UnixConn).CloseWrite()
			})
			io.Copy(client, remote)
			client.Close()
			upload.Wait()
		})
	}
}

func (lease *testDBLease) close() error {
	lease.stop()
	<-lease.done
	defer lease.ctrl.Close()
	defer os.RemoveAll(lease.directory)
	_ = lease.ctrl.SetDeadline(time.Now().Add(12 * time.Second))
	var response testDBResponse
	if _, err := io.WriteString(lease.ctrl, "\n"); err != nil || lease.reply.Decode(&response) != nil || response.State != "cleaned" {
		return errors.New("PostgreSQL test database cleanup was not confirmed")
	}
	return nil
}

func (lease *testDBLease) settings(host string) []string {
	return []string{"PGHOST=" + host, "PGPORT=5432", "PGUSER=" + lease.name, "PGDATABASE=" + lease.name, "PGSSLMODE=disable", "PGGSSENCMODE=disable"}
}
