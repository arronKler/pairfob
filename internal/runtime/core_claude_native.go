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

// A nonzero leader returned with the generation is both the parent and
// process group leader. This is how hc reports a non-execing sh -c job.
func coreProcessBirth(pid, shell int) (string, error) {
	birth, leader, err := coreProcessGeneration(pid)
	if err == nil && shell != 0 && leader != shell {
		return "", errors.New("Claude is outside the foreground shell job")
	}
	return birth, err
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
		leader, shell := coreClaudeJob(t)
		if leader == 0 || t.CreatedMS == 0 {
			continue
		}
		if sessions == nil {
			sessions = openNativeClaudeSessions()
			if sessions.dir != nil {
				defer sessions.dir.Close()
			}
		}
		if record, found := sessions.lookup(ctx, leader, shell); found {
			// An ambiguous job or a stale record must not revive an older hook.
			if record.SessionID != "" && record.StartedAt >= t.CreatedMS {
				terminals[i].session = claudeSessionRef(record.SessionID)
			}
		} else {
			// Older CLIs may not publish a process record. A verified local
			// hook is an independent binding for those sessions.
			terminals[i].session = hookClaudeSession(ctx, coreID, t, leader, shell)
		}
	}
}

type nativeClaudeSessions struct {
	dir    *os.File
	domain string
	// Only sh -c jobs need a directory listing, at most once per snapshot.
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

func (s *nativeClaudeSessions) record(pid int) (nativeClaudeRecord, int) {
	var r nativeClaudeRecord
	name := strconv.Itoa(pid) + ".json"
	fd, err := unix.Openat(int(s.dir.Fd()), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return r, 0
	}
	f := os.NewFile(uintptr(fd), name)
	defer f.Close()
	if !claudeOwnedFile(fd, unix.S_IFREG) {
		return r, 0
	}
	const limit = 64 << 10
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || len(data) > limit || json.Unmarshal(data, &r) != nil {
		return nativeClaudeRecord{}, 0
	}
	if r.PID != pid || r.PIDDomain != s.domain || r.Kind != "interactive" ||
		r.Entrypoint != "cli" || r.ProcStart == "" || !localSessionID.MatchString(r.SessionID) {
		return nativeClaudeRecord{}, 0
	}
	birth, leader, err := coreProcessGeneration(pid)
	if err != nil || nativeClaudeProcStart(birth) != r.ProcStart {
		return nativeClaudeRecord{}, 0
	}
	return r, leader
}

func (s *nativeClaudeSessions) lookup(ctx context.Context, leader int, shell bool) (nativeClaudeRecord, bool) {
	if s.dir == nil || s.domain == "" {
		return nativeClaudeRecord{}, false
	}
	if !shell {
		r, _ := s.record(leader)
		return r, r.PID != 0
	}
	if s.children == nil {
		s.indexChildren(ctx)
	}
	r, ok := s.children[leader]
	return r, ok
}

// Shell leaders have no Claude record of their own. Index only live direct
// children in the parent's group. Never pick one of several by file order.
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
		r, leader := s.record(pid)
		if leader <= 1 {
			continue
		}
		if _, exists := s.children[leader]; exists {
			r = nativeClaudeRecord{}
		}
		s.children[leader] = r
	}
}
