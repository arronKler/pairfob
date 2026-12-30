//go:build darwin || linux

package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

type coreProcessInfo struct {
	birth  string
	parent int
	group  int
	name   string
}

// Hook reports still require a direct child of the foreground wrapper.
func coreProcessBirth(pid, wrapper int) (string, error) {
	process, err := coreProcessGeneration(pid)
	if err == nil && wrapper != 0 && (process.parent != wrapper || process.group != wrapper) {
		return "", errors.New("Claude is outside the foreground job")
	}
	return process.birth, err
}

// A quoted hc command can leave sh -c in front of clauth. Allow just that
// extra hop, verified by the OS, within the same foreground process group.
func nativeClaudeLeader(process coreProcessInfo) int {
	if process.group <= 1 || process.parent <= 1 {
		return 0
	}
	if process.parent == process.group {
		return process.group
	}
	parent, err := coreProcessGeneration(process.parent)
	if err != nil || parent.name != "clauth" || parent.parent != process.group || parent.group != process.group {
		return 0
	}
	return process.group
}

// Claude Code publishes one live record per interactive process, including
// for sessions started before Pairfob. Only the ID goes to the journal. The
// cwd, title, socket and any paths in this file are never used.
type nativeClaudeRecord struct {
	PID        int    `json:"pid"`
	SessionID  string `json:"sessionId"`
	StartedAt  uint64 `json:"startedAt"`
	ProcStart  string `json:"procStart"`
	PIDDomain  string `json:"pidDomain"`
	Kind       string `json:"kind"`
	Entrypoint string `json:"entrypoint"`
}

func bindCoreClaudeSessions(ctx context.Context, coreID string, terminals []coreTerminal) {
	var sessions *nativeClaudeSessions
	for i, t := range terminals {
		if ctx.Err() != nil {
			return
		}
		leader, wrapped := coreClaudeJob(t)
		if leader == 0 || t.CreatedMS == 0 {
			continue
		}
		if sessions == nil {
			sessions = openNativeClaudeSessions()
			if sessions.dir != nil {
				defer sessions.dir.Close()
			}
		}
		if record, found := sessions.lookup(ctx, leader, wrapped); found {
			// An ambiguous job or a stale record must not revive an older hook.
			if record.SessionID != "" && record.StartedAt >= t.CreatedMS {
				terminals[i].session = claudeSessionRef(record.SessionID)
			}
		} else {
			// Older CLIs may not publish a process record. A verified local
			// hook is an independent binding for those sessions.
			terminals[i].session = hookClaudeSession(ctx, coreID, t, leader, wrapped)
		}
	}
}

type nativeClaudeSessions struct {
	dir    *os.File
	domain string
	// Only wrapped jobs need a directory listing, at most once per snapshot.
	children map[int]nativeClaudeRecord
}

func openNativeClaudeSessions() *nativeClaudeSessions {
	s := &nativeClaudeSessions{}
	root, err := claudeConfigDir()
	if err != nil || !filepath.IsAbs(root) {
		return s
	}
	path := filepath.Join(root, "sessions")
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return s
	}
	dir := os.NewFile(uintptr(fd), path)
	if !claudeOwnedFile(fd, unix.S_IFDIR) {
		dir.Close()
		return s
	}
	s.dir = dir
	s.domain = nativeClaudePIDDomain()
	return s
}

// Claude commonly creates 0644 records in a 0700 directory. Reject symlinks,
// special files and anything writable by another user.
func claudeOwnedFile(fd int, kind uint32) bool {
	var stat unix.Stat_t
	return unix.Fstat(fd, &stat) == nil && stat.Uid == uint32(os.Geteuid()) &&
		uint32(stat.Mode)&unix.S_IFMT == kind && stat.Mode&0022 == 0
}

func (s *nativeClaudeSessions) record(pid int) (nativeClaudeRecord, coreProcessInfo) {
	var r nativeClaudeRecord
	name := strconv.Itoa(pid) + ".json"
	fd, err := unix.Openat(int(s.dir.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return r, coreProcessInfo{}
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	if !claudeOwnedFile(fd, unix.S_IFREG) {
		return r, coreProcessInfo{}
	}
	const limit = 64 << 10
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || len(data) > limit || json.Unmarshal(data, &r) != nil {
		return nativeClaudeRecord{}, coreProcessInfo{}
	}
	if r.PID != pid || r.PIDDomain != s.domain || r.Kind != "interactive" ||
		r.Entrypoint != "cli" || r.ProcStart == "" || !localSessionID.MatchString(r.SessionID) {
		return nativeClaudeRecord{}, coreProcessInfo{}
	}
	process, err := coreProcessGeneration(pid)
	if err != nil || nativeClaudeProcStart(process.birth) != r.ProcStart {
		return nativeClaudeRecord{}, coreProcessInfo{}
	}
	return r, process
}

func (s *nativeClaudeSessions) lookup(ctx context.Context, leader int, wrapped bool) (nativeClaudeRecord, bool) {
	if s.dir == nil || s.domain == "" {
		return nativeClaudeRecord{}, false
	}
	if !wrapped {
		r, _ := s.record(leader)
		return r, r.PID != 0
	}
	if s.children == nil {
		s.indexChildren(ctx)
	}
	r, ok := s.children[leader]
	return r, ok
}

// Wrappers have no Claude record of their own. Never pick one of several
// live sessions in a job by file order.
func (s *nativeClaudeSessions) indexChildren(ctx context.Context) {
	s.children = make(map[int]nativeClaudeRecord)
	const limit = 1024
	names, err := s.dir.Readdirnames(limit + 1)
	if err != nil || len(names) > limit {
		return
	}
	for _, name := range names {
		if ctx.Err() != nil {
			return
		}
		stem, ok := strings.CutSuffix(name, ".json")
		if !ok {
			continue
		}
		pid, err := strconv.Atoi(stem)
		if err != nil || pid <= 1 || strconv.Itoa(pid) != stem {
			continue
		}
		r, process := s.record(pid)
		leader := nativeClaudeLeader(process)
		if leader <= 1 {
			continue
		}
		if _, exists := s.children[leader]; exists {
			r = nativeClaudeRecord{}
		}
		s.children[leader] = r
	}
}
