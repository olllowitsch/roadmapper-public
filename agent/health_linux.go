package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type diskMeasurement struct {
	Targets   []string `json:"targets"`
	Total     uint64   `json:"total"`
	Available uint64   `json:"available"`
}

type healthMeasurement struct {
	TestProbe          *workspaceObservation `json:"test_probe,omitempty"`
	LastTest           *testEvidence         `json:"last_test,omitempty"`
	CPU                *float64              `json:"cpu_percent,omitempty"`
	MemoryTotal        uint64                `json:"memory_total,omitempty"`
	MemoryAvailable    *uint64               `json:"memory_available,omitempty"`
	Disks              []diskMeasurement     `json:"disks,omitempty"`
	Storage            *storageMeasurement   `json:"storage,omitempty"`
	ExecutionReadiness []executionProbe      `json:"execution_readiness,omitempty"`
	Codex              *codexReadiness       `json:"codex,omitempty"`
	AgeMillis          int64                 `json:"age_ms"`
}

type healthSample struct {
	started time.Time
	healthMeasurement
}

// Isolate filesystem I/O from the pull loop. At most one collection runs at a time.
func monitorHealth(ctx context.Context, cfg config, samples chan<- healthSample, paths <-chan []string) {
	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()
	var previous cpuCounters
	var directories []string
	var pathsReceived time.Time
	for ctx.Err() == nil {
		sample := healthSample{started: time.Now()}
		current := readCPU()
		sample.CPU = cpuUsage(previous, current)
		previous = current
		sample.MemoryTotal, sample.MemoryAvailable = readMemory()
		sample.Disks = readDisks(cfg)
		select {
		case directories = <-paths:
			pathsReceived = time.Now()
		default:
		}
		if cfg.Spool != "" {
			if time.Since(pathsReceived) >= 30*time.Second {
				directories = nil
			}
			sample.Storage = measureStorage(cfg, directories)
		}
		if time.Since(sample.started) < heartbeatInterval {
			select {
			case samples <- sample:
			default:
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// user, nice, system, idle, iowait, irq, softirq, steal. Guest time is already counted.
type cpuCounters [8]uint64

func readCPU() cpuCounters {
	file, err := os.Open("/proc/stat")
	if err != nil {
		return cpuCounters{}
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	if !scanner.Scan() {
		return cpuCounters{}
	}
	return parseCPU(scanner.Text())
}

func parseCPU(line string) cpuCounters {
	fields := strings.Fields(line)
	if len(fields) < 9 || fields[0] != "cpu" {
		return cpuCounters{}
	}
	var counters cpuCounters
	for index := range counters {
		value, err := strconv.ParseUint(fields[index+1], 10, 64)
		if err != nil {
			return cpuCounters{}
		}
		counters[index] = value
	}
	return counters
}

func cpuUsage(previous, current cpuCounters) *float64 {
	if previous == (cpuCounters{}) || current == (cpuCounters{}) {
		return nil
	}
	var busy, idle float64
	for index, counter := range current {
		if counter < previous[index] {
			return nil
		}
		delta := float64(counter - previous[index])
		if index == 3 || index == 4 {
			idle += delta
		} else {
			busy += delta
		}
	}
	if busy+idle == 0 {
		return nil
	}
	value := 100 * busy / (busy + idle)
	return &value
}

func readMemory() (uint64, *uint64) {
	file, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0, nil
	}
	defer file.Close()
	return parseMemory(bufio.NewScanner(file))
}

func parseMemory(scanner *bufio.Scanner) (uint64, *uint64) {
	var total uint64
	var available *uint64
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) != 3 || fields[2] != "kB" ||
			(fields[0] != "MemTotal:" && fields[0] != "MemAvailable:") {
			continue
		}
		kib, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil || kib > ^uint64(0)/1024 {
			continue
		}
		bytes := kib * 1024
		if fields[0] == "MemTotal:" {
			total = bytes
		} else {
			available = &bytes
		}
	}
	if scanner.Err() != nil {
		return 0, nil
	}
	return total, available
}

func readDisks(cfg config) []diskMeasurement {
	type filesystem struct {
		kind int64
		id   syscall.Fsid
		dev  uint64
	}
	targets := []struct{ name, path string }{
		{"root", "/"}, {"workspace", cfg.WorkspaceRoot}, {"spool", cfg.Spool},
	}
	var disks []diskMeasurement
	seen := make(map[filesystem]int)
	for _, target := range targets {
		stats, device, ok := readFilesystem(target.path)
		if !ok {
			continue
		}
		id := filesystem{kind: int64(stats.Type), id: stats.Fsid}
		if id.id == (syscall.Fsid{}) {
			id.dev = device
		}
		if index, exists := seen[id]; exists {
			disks[index].Targets = append(disks[index].Targets, target.name)
			// Aliases can expose different capacity limits. Keep the more utilized view.
			disk := &disks[index]
			if float64(stats.Bavail)/float64(stats.Blocks) < float64(disk.Available)/float64(disk.Total) {
				disk.Total = stats.Blocks * filesystemBlockSize(stats)
				disk.Available = stats.Bavail * filesystemBlockSize(stats)
			}
			continue
		}
		seen[id] = len(disks)
		disks = append(disks, diskMeasurement{
			Targets: []string{target.name}, Total: stats.Blocks * filesystemBlockSize(stats),
			Available: stats.Bavail * filesystemBlockSize(stats),
		})
	}
	return disks
}

func filesystemBlockSize(stats syscall.Statfs_t) uint64 {
	if stats.Frsize > 0 {
		return uint64(stats.Frsize)
	}
	return uint64(stats.Bsize)
}

func readFilesystem(path string) (syscall.Statfs_t, uint64, bool) {
	var stats syscall.Statfs_t
	// O_PATH opens the directory for observation without requiring directory listing rights.
	const oPath = 0x200000
	fd, err := syscall.Open(path, oPath|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return stats, 0, false
	}
	defer syscall.Close(fd)
	var info syscall.Stat_t
	if syscall.Fstat(fd, &info) != nil || syscall.Fstatfs(fd, &stats) != nil ||
		stats.Bsize <= 0 || stats.Blocks == 0 || stats.Bavail > stats.Blocks ||
		stats.Blocks > ^uint64(0)/filesystemBlockSize(stats) {
		return stats, 0, false
	}
	return stats, uint64(info.Dev), true
}

type storageMeasurement struct {
	Workspaces map[string]uint64 `json:"workspaces"`
	Spool      *uint64           `json:"spool_bytes"`
}

func measureStorage(cfg config, directories []string) *storageMeasurement {
	result := &storageMeasurement{Workspaces: make(map[string]uint64)}
	deadline := time.Now().Add(time.Second)
	if root, err := os.OpenRoot(cfg.Spool); err == nil {
		result.Spool = allocatedBytes(root, ".", deadline)
		root.Close()
	}
	if root, err := os.OpenRoot(cfg.WorkspaceRoot); err == nil {
		defer root.Close()
		for _, path := range directories {
			rel, err := filepath.Rel(cfg.WorkspaceRoot, path)
			if err != nil || rel == "." || !within(cfg.WorkspaceRoot, path) {
				continue
			}
			resolved, err := filepath.EvalSymlinks(path)
			if err != nil || resolved != path {
				continue
			}
			if bytes := allocatedBytes(root, rel, deadline); bytes != nil {
				result.Workspaces[path] = *bytes
			}
		}
	}
	return result
}

// Bound the observation and skip symlink targets. Crossing a device yields Unknown.
func allocatedBytes(root *os.Root, path string, deadline time.Time) *uint64 {
	var total uint64
	var device uint64
	var entries int
	links := make(map[uint64]bool)
	err := fs.WalkDir(root.FS(), filepath.ToSlash(path), func(name string, entry fs.DirEntry, err error) error {
		entries++
		if err != nil || entries > 20_000 || time.Now().After(deadline) {
			return errors.New("storage observation incomplete")
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		stat := info.Sys().(*syscall.Stat_t)
		if entries == 1 {
			if !entry.IsDir() {
				return errors.New("storage path is not a directory")
			}
			device = uint64(stat.Dev)
		}
		if uint64(stat.Dev) != device || stat.Blocks < 0 || uint64(stat.Blocks) > (^uint64(0)-total)/512 {
			return errors.New("storage observation crosses filesystem or size limit")
		}
		if !entry.IsDir() && stat.Nlink > 1 {
			if links[stat.Ino] {
				return nil
			}
			links[stat.Ino] = true
		}
		total += uint64(stat.Blocks) * 512
		return nil
	})
	if err != nil {
		return nil
	}
	return &total
}

const (
	heartbeatLimit       = 4 * 1024
	legacyHeartbeatLimit = 1024
)

func encodeHeartbeat(message heartbeat, limit int) []byte {
	data, _ := json.Marshal(message)
	if len(data) <= limit || message.Health == nil {
		return data
	}
	// Trim a copy so the sample remains available for a legacy-sized retry.
	health := *message.Health
	message.Health = &health
	if message.Health.Storage != nil {
		storage := *message.Health.Storage
		workspaces := maps.Clone(storage.Workspaces)
		storage.Workspaces = workspaces
		message.Health.Storage = &storage
		for _, path := range slices.Backward(slices.Sorted(maps.Keys(workspaces))) {
			delete(workspaces, path)
			data, _ = json.Marshal(message)
			if len(data) <= limit {
				return data
			}
		}
	}
	if len(data) > limit && len(health.ExecutionReadiness) > 0 {
		health.ExecutionReadiness = nil
		data, _ = json.Marshal(message)
	}
	if len(data) > limit && message.Health.Codex != nil {
		codex := *message.Health.Codex
		codex.AlternateHome = ""
		message.Health.Codex = &codex
		data, _ = json.Marshal(message)
		if len(data) > limit {
			message.Health.Codex = nil
			data, _ = json.Marshal(message)
		}
	}
	if len(data) > limit && health.TestProbe != nil {
		message.Health = &healthMeasurement{AgeMillis: -1, TestProbe: health.TestProbe}
		data, _ = json.Marshal(message)
	}
	if len(data) > limit {
		message.Health = nil
		data, _ = json.Marshal(message)
	}
	return data
}
