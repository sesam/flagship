package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"
)

type Project struct {
	ID    string `json:"id,omitempty"`
	Title string `json:"title"`
	Path  string `json:"path"`
}

type Quota struct {
	BusinessMaxSharePct int `json:"businessMaxSharePct"`
	SpotMinFreeRamPct   int `json:"spotMinFreeRamPct"`
}

type Config struct {
	HubURL                     string            `json:"hubUrl"`
	Token                      string            `json:"token"`
	NodeID                     string            `json:"nodeId"`
	Name                       string            `json:"name"`
	Role                       string            `json:"role"`
	Owner                      string            `json:"owner"`
	EnvironmentID              string            `json:"environmentId"`
	T3Bin                      string            `json:"t3Bin"`
	T3Home                     string            `json:"t3Home"`
	Capabilities               []string          `json:"capabilities"`
	MaxSlots                   int               `json:"maxSlots"`
	IntervalSeconds            int               `json:"intervalSeconds"`
	DeviceProbeIntervalSeconds int               `json:"deviceProbeIntervalSeconds"`
	ScanDirs                   []string          `json:"scanDirs"`
	Projects                   []json.RawMessage `json:"projects"`
	ProbeDevices               *bool             `json:"probeDevices"`
	Quota                      *Quota            `json:"quota"`
}

type Device struct {
	ID       string `json:"id"`
	Platform string `json:"platform"`
	Name     string `json:"name"`
	State    string `json:"state"`
}

type Telemetry struct {
	RAMTotalMB    int      `json:"ramTotalMb"`
	RAMFreeMB     int      `json:"ramFreeMb"`
	RAMUsedPct    int      `json:"ramUsedPct"`
	CPUCores      int      `json:"cpuCores"`
	Load1m        float64  `json:"load1m"`
	DiskFreeGB    float64  `json:"diskFreeGb"`
	ActiveThreads int      `json:"activeThreads"`
	MaxSlots      int      `json:"maxSlots"`
	Devices       []Device `json:"devices"`
}

type ThreadInfo struct {
	ThreadID       string  `json:"threadId"`
	ProjectID      string  `json:"projectId"`
	ProjectTitle   string  `json:"projectTitle"`
	ProjectPath    string  `json:"projectPath"`
	Title          string  `json:"title"`
	Link           *string `json:"link"`
	Status         string  `json:"status"`
	Settled        bool    `json:"settled"`
	Snoozed        bool    `json:"snoozed"`
	ItemCount      int     `json:"itemCount"`
	UpdatedAt      string  `json:"updatedAt"`
	ParentThreadID *string `json:"parentThreadId"`
}

type Heartbeat struct {
	NodeID        string       `json:"nodeId"`
	Name          string       `json:"name"`
	Role          string       `json:"role"`
	EnvironmentID string       `json:"environmentId"`
	Owner         string       `json:"owner"`
	Platform      string       `json:"platform"`
	Arch          string       `json:"arch"`
	Capabilities  []string     `json:"capabilities"`
	Projects      []Project    `json:"projects"`
	Telemetry     Telemetry    `json:"telemetry"`
	Threads       []ThreadInfo `json:"threads"`
	Quota         Quota        `json:"quota"`
}

type PendingCommand struct {
	ID      string         `json:"id"`
	Kind    string         `json:"kind"`
	Payload map[string]any `json:"payload"`
}

type HeartbeatResponse struct {
	EventsRecorded  int              `json:"eventsRecorded"`
	PendingCommands []PendingCommand `json:"pendingCommands"`
}

var (
	httpClient = &http.Client{Timeout: 15 * time.Second}

	deviceCacheAt  time.Time
	deviceCacheVal []Device

	reModel   = regexp.MustCompile(`model:(\S+)`)
	reTwoSpcs = regexp.MustCompile(`\s{2,}`)
)

func nowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000000Z")
}

func expandHome(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		home, _ := os.UserHomeDir()
		return filepath.Join(home, strings.TrimPrefix(p, "~"))
	}
	return p
}

func normalizePath(p string) string {
	ep := expandHome(p)
	if resolved, err := filepath.EvalSymlinks(ep); err == nil {
		return resolved
	}
	if abs, err := filepath.Abs(ep); err == nil {
		return abs
	}
	return ep
}

func readT3EnvironmentID(t3Home string) string {
	base := t3Home
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".t3")
	}
	raw, err := os.ReadFile(filepath.Join(base, "userdata", "environment-id"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func findT3Binary(configured string) string {
	if configured != "" {
		if _, err := os.Stat(configured); err == nil {
			return configured
		}
	}
	if found, err := exec.LookPath("t3"); err == nil {
		return found
	}
	home, _ := os.UserHomeDir()
	cand := filepath.Join(home, ".local", "bin", "t3")
	if _, err := os.Stat(cand); err == nil {
		return cand
	}
	return ""
}

func discoverProjects(cfg *Config) []Project {
	projects := make([]Project, 0, 32)
	seen := make(map[string]struct{})

	for _, raw := range cfg.Projects {
		var s string
		if err := json.Unmarshal(raw, &s); err == nil && s != "" {
			resolved := expandHome(s)
			if st, err := os.Stat(resolved); err == nil && st.IsDir() {
				if _, ok := seen[resolved]; !ok {
					seen[resolved] = struct{}{}
					projects = append(projects, Project{Title: filepath.Base(resolved), Path: resolved})
				}
			}
			continue
		}
		var obj Project
		if err := json.Unmarshal(raw, &obj); err == nil && obj.Path != "" {
			resolved := expandHome(obj.Path)
			if st, err := os.Stat(resolved); err == nil && st.IsDir() {
				if _, ok := seen[resolved]; !ok {
					seen[resolved] = struct{}{}
					title := obj.Title
					if title == "" {
						title = filepath.Base(resolved)
					}
					projects = append(projects, Project{ID: obj.ID, Title: title, Path: resolved})
				}
			}
		}
	}

	for _, scanDir := range cfg.ScanDirs {
		base := expandHome(scanDir)
		entries, err := os.ReadDir(base)
		if err != nil {
			continue
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			child := filepath.Join(base, e.Name())
			if _, err := os.Stat(filepath.Join(child, ".git")); err != nil {
				continue
			}
			if _, ok := seen[child]; !ok {
				seen[child] = struct{}{}
				projects = append(projects, Project{Title: e.Name(), Path: child})
			}
		}
	}
	return projects
}

func detectMobileDevices() []Device {
	devices := make([]Device, 0)
	if adbBin, err := exec.LookPath("adb"); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		out, err := exec.CommandContext(ctx, adbBin, "devices", "-l").Output()
		cancel()
		if err == nil {
			lines := strings.Split(string(out), "\n")
			for i := 1; i < len(lines); i++ {
				line := strings.TrimSpace(lines[i])
				if line == "" || strings.HasPrefix(line, "*") {
					continue
				}
				parts := strings.Fields(line)
				if len(parts) >= 2 && (parts[1] == "device" || parts[1] == "unauthorized" || parts[1] == "offline") {
					name := parts[0]
					if m := reModel.FindStringSubmatch(line); len(m) == 2 {
						name = strings.ReplaceAll(m[1], "_", " ")
					}
					devices = append(devices, Device{ID: parts[0], Platform: "android", Name: name, State: parts[1]})
				}
			}
		}
	}
	if idevBin, err := exec.LookPath("idevice_id"); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		out, err := exec.CommandContext(ctx, idevBin, "-l").Output()
		cancel()
		if err == nil {
			for _, line := range strings.Split(string(out), "\n") {
				udid := strings.TrimSpace(line)
				if udid != "" {
					devices = append(devices, Device{ID: udid, Platform: "ios", Name: "iOS Device", State: "connected"})
				}
			}
		}
	} else if runtime.GOOS == "darwin" {
		if xcrunBin, err := exec.LookPath("xcrun"); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			out, err := exec.CommandContext(ctx, xcrunBin, "devicectl", "list", "devices", "--hide-default-columns", "--columns", "identifier", "name", "state").Output()
			cancel()
			if err == nil {
				for _, line := range strings.Split(string(out), "\n") {
					low := strings.ToLower(line)
					if strings.Contains(low, "available") || strings.Contains(low, "connected") {
						parts := reTwoSpcs.Split(strings.TrimSpace(line), -1)
						clean := make([]string, 0, len(parts))
						for _, p := range parts {
							if s := strings.TrimSpace(p); s != "" {
								clean = append(clean, s)
							}
						}
						if len(clean) >= 2 {
							st := "connected"
							if len(clean) > 2 {
								st = clean[2]
							}
							devices = append(devices, Device{ID: clean[0], Platform: "ios", Name: clean[1], State: st})
						}
					}
				}
			}
		}
	}
	return devices
}

func detectMobileDevicesCached(ttl time.Duration) []Device {
	if !deviceCacheAt.IsZero() && time.Since(deviceCacheAt) < ttl {
		return deviceCacheVal
	}
	deviceCacheVal = detectMobileDevices()
	deviceCacheAt = time.Now()
	return deviceCacheVal
}

func extractJSONPayload(raw string) any {
	text := strings.TrimSpace(raw)
	if text == "" {
		return nil
	}
	var v any
	if err := json.Unmarshal([]byte(text), &v); err == nil {
		return v
	}
	for i := 0; i < len(text); i++ {
		if text[i] == '[' || text[i] == '{' {
			if err := json.Unmarshal([]byte(text[i:]), &v); err == nil {
				return v
			}
		}
	}
	return nil
}

func safeCLIValue(val, field string) (string, error) {
	cleaned := strings.TrimSpace(val)
	if cleaned == "" {
		return "", fmt.Errorf("%s is required", field)
	}
	if strings.HasPrefix(cleaned, "-") {
		return "", fmt.Errorf("%s must not start with '-'", field)
	}
	return cleaned, nil
}

func resolveAllowedProject(project string, allowed []Project) (string, error) {
	cleaned, err := safeCLIValue(project, "project")
	if err != nil {
		return "", err
	}
	if len(allowed) == 0 {
		return cleaned, nil
	}
	allowedSet := make(map[string]struct{}, len(allowed))
	for _, p := range allowed {
		if p.Path != "" {
			allowedSet[normalizePath(p.Path)] = struct{}{}
		}
	}
	if cleaned == "." {
		for _, p := range allowed {
			if p.Path != "" {
				return normalizePath(p.Path), nil
			}
		}
		return normalizePath("."), nil
	}
	for _, p := range allowed {
		if (p.ID != "" && p.ID == cleaned) || strings.EqualFold(p.Title, cleaned) {
			return normalizePath(p.Path), nil
		}
	}
	cand := normalizePath(cleaned)
	if _, ok := allowedSet[cand]; ok {
		return cand, nil
	}
	return "", fmt.Errorf("Project '%s' is not in this node's allowed projects list", cleaned)
}

func strField(m map[string]any, key string) string {
	if v, ok := m[key]; ok && v != nil {
		if s, ok := v.(string); ok {
			return s
		}
		return fmt.Sprintf("%v", v)
	}
	return ""
}

func executeCommand(t3Bin string, cmd PendingCommand, allowed []Project) map[string]any {
	if t3Bin == "" {
		return map[string]any{"ok": false, "error": "t3 CLI is not installed on this node"}
	}
	payload := cmd.Payload
	if payload == nil {
		payload = map[string]any{}
	}

	switch cmd.Kind {
	case "launch_thread":
		prompt := strings.TrimSpace(strField(payload, "prompt"))
		title := strings.TrimSpace(strField(payload, "title"))
		if prompt == "" {
			prompt = title
		}
		if prompt == "" {
			return map[string]any{"ok": false, "error": "Missing prompt in launch_thread payload"}
		}
		projReq := strField(payload, "project")
		if projReq == "" {
			projReq = "."
		}
		projPath, err := resolveAllowedProject(projReq, allowed)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}
		}
		argv := []string{"--log-level", "none", "thread", "start", "--json"}
		if title != "" {
			argv = append(argv, "--title", title)
		}
		if wt := strField(payload, "worktree"); wt != "" {
			v, err := safeCLIValue(wt, "worktree")
			if err != nil {
				return map[string]any{"ok": false, "error": err.Error()}
			}
			argv = append(argv, "--worktree", v)
		}
		if br := strField(payload, "branch"); br != "" {
			v, err := safeCLIValue(br, "branch")
			if err != nil {
				return map[string]any{"ok": false, "error": err.Error()}
			}
			argv = append(argv, "--branch", v)
		}
		if prov, mod := strField(payload, "provider"), strField(payload, "model"); prov != "" && mod != "" {
			pv, err := safeCLIValue(prov, "provider")
			if err != nil {
				return map[string]any{"ok": false, "error": err.Error()}
			}
			mv, err := safeCLIValue(mod, "model")
			if err != nil {
				return map[string]any{"ok": false, "error": err.Error()}
			}
			argv = append(argv, "--provider", pv, "--model", mv)
		}
		argv = append(argv, projPath, "-")

		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		c := exec.CommandContext(ctx, t3Bin, argv...)
		c.Stdin = strings.NewReader(prompt)
		var stdout, stderr bytes.Buffer
		c.Stdout = &stdout
		c.Stderr = &stderr
		if err := c.Run(); err != nil {
			errMsg := strings.TrimSpace(stderr.String())
			if errMsg == "" {
				errMsg = strings.TrimSpace(stdout.String())
			}
			if errMsg == "" {
				errMsg = err.Error()
			}
			if len(errMsg) > 800 {
				errMsg = errMsg[:800]
			}
			return map[string]any{"ok": false, "error": errMsg}
		}
		parsed := extractJSONPayload(stdout.String())
		if m, ok := parsed.(map[string]any); ok {
			tid := m["threadId"]
			if tid == nil {
				tid = m["id"]
			}
			return map[string]any{"ok": true, "threadId": tid, "threadLink": m["link"], "raw": m}
		}
		lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
		var last any
		if len(lines) > 0 && lines[len(lines)-1] != "" {
			last = lines[len(lines)-1]
		}
		return map[string]any{"ok": true, "threadId": last}

	case "send_message":
		msg := strings.TrimSpace(strField(payload, "message"))
		tid, err := safeCLIValue(strField(payload, "threadId"), "threadId")
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}
		}
		if msg == "" {
			return map[string]any{"ok": false, "error": "threadId and message are required"}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		c := exec.CommandContext(ctx, t3Bin, "--log-level", "none", "thread", "send", "--json", tid, "-")
		c.Stdin = strings.NewReader(msg)
		var stdout, stderr bytes.Buffer
		c.Stdout = &stdout
		c.Stderr = &stderr
		if err := c.Run(); err != nil {
			errMsg := strings.TrimSpace(stderr.String())
			if errMsg == "" {
				errMsg = strings.TrimSpace(stdout.String())
			}
			if len(errMsg) > 800 {
				errMsg = errMsg[:800]
			}
			return map[string]any{"ok": false, "error": errMsg}
		}
		return map[string]any{"ok": true, "threadId": tid, "raw": extractJSONPayload(stdout.String())}
	default:
		return map[string]any{"ok": false, "error": fmt.Sprintf("Unknown command kind: %s", cmd.Kind)}
	}
}

func httpJSON(url, token, method string, payload any, out any) error {
	var body io.Reader
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "flagship-lookout-go/0.2.0")

	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d from Hub", resp.StatusCode)
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func buildHeartbeat(cfg *Config, includeThreads bool) Heartbeat {
	ramTotal, ramFree, ramPct := collectRAMMB()
	envID := cfg.EnvironmentID
	if envID == "" {
		envID = readT3EnvironmentID(cfg.T3Home)
	}
	projects := discoverProjects(cfg)
	threads := []ThreadInfo{}
	if includeThreads {
		if res, ok := pollT3ThreadsSQLite(projects, cfg.T3Home, envID, 50); ok {
			threads = res
		}
	}

	activeThreads := 0
	for _, t := range threads {
		if !t.Settled && (t.Status == "running" || t.Status == "starting" || t.Status == "queued" || t.Status == "preparing") {
			activeThreads++
		}
	}

	probeDevices := true
	if cfg.ProbeDevices != nil {
		probeDevices = *cfg.ProbeDevices
	}
	devices := []Device{}
	if probeDevices {
		ttlSec := cfg.DeviceProbeIntervalSeconds
		if ttlSec < 30 {
			ttlSec = 300
		}
		devices = detectMobileDevicesCached(time.Duration(ttlSec) * time.Second)
	}

	role := cfg.Role
	if role == "" {
		role = "vm"
	}
	owner := cfg.Owner
	if owner == "" {
		if u, err := user.Current(); err == nil {
			owner = u.Username
		}
	}
	maxSlots := cfg.MaxSlots
	if maxSlots <= 0 {
		maxSlots = 4
	}
	caps := cfg.Capabilities
	if caps == nil {
		caps = []string{}
	}
	quota := Quota{BusinessMaxSharePct: 90, SpotMinFreeRamPct: 50}
	if cfg.Quota != nil {
		quota = *cfg.Quota
	}

	return Heartbeat{
		NodeID:        cfg.NodeID,
		Name:          cfg.Name,
		Role:          role,
		EnvironmentID: envID,
		Owner:         owner,
		Platform:      runtime.GOOS,
		Arch:          runtime.GOARCH,
		Capabilities:  caps,
		Projects:      projects,
		Telemetry: Telemetry{
			RAMTotalMB:    ramTotal,
			RAMFreeMB:     ramFree,
			RAMUsedPct:    ramPct,
			CPUCores:      runtime.NumCPU(),
			Load1m:        collectLoad1m(),
			DiskFreeGB:    collectDiskFreeGB(),
			ActiveThreads: activeThreads,
			MaxSlots:      maxSlots,
			Devices:       devices,
		},
		Threads: threads,
		Quota:   quota,
	}
}

func runTick(cfg *Config, pollThreads bool) (Heartbeat, HeartbeatResponse, int, error) {
	hubURL := strings.TrimRight(cfg.HubURL, "/")
	hb := buildHeartbeat(cfg, pollThreads)
	var resp HeartbeatResponse
	if err := httpJSON(hubURL+"/api/nodes/heartbeat", cfg.Token, http.MethodPost, hb, &resp); err != nil {
		return hb, resp, 0, err
	}
	t3Bin := findT3Binary(cfg.T3Bin)
	executed := 0
	for _, cmd := range resp.PendingCommands {
		if cmd.ID == "" {
			continue
		}
		res := executeCommand(t3Bin, cmd, hb.Projects)
		if err := httpJSON(fmt.Sprintf("%s/api/commands/%s/result", hubURL, cmd.ID), cfg.Token, http.MethodPost, res, nil); err != nil {
			fmt.Fprintf(os.Stderr, "[%s] WARN failed reporting command %s: %v\n", nowISO(), cmd.ID, err)
		}
		executed++
	}
	return hb, resp, executed, nil
}

func loadConfig(path string) (*Config, error) {
	raw, err := os.ReadFile(expandHome(path))
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	if cfg.HubURL == "" || cfg.Token == "" || cfg.NodeID == "" {
		return nil, errors.New("lookout.json must set hubUrl, token, and nodeId")
	}
	return &cfg, nil
}

func main() {
	home, _ := os.UserHomeDir()
	defaultCfg := filepath.Join(home, ".flagship", "lookout.json")
	cfgFlag := flag.String("config", defaultCfg, "Path to lookout.json")
	flag.Parse()

	args := flag.Args()
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: flagship-lookout [--config PATH] <run|once|status> [--no-threads]")
		os.Exit(2)
	}
	sub := args[0]
	noThreads := false
	for _, a := range args[1:] {
		if a == "--no-threads" {
			noThreads = true
		}
	}

	cfg, err := loadConfig(*cfgFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "config error: %v\n", err)
		os.Exit(1)
	}

	switch sub {
	case "status":
		hb := buildHeartbeat(cfg, !noThreads)
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(hb)
	case "once":
		hb, resp, execCount, err := runTick(cfg, !noThreads)
		if err != nil {
			fmt.Fprintf(os.Stderr, "tick error: %v\n", err)
			os.Exit(1)
		}
		out := map[string]any{
			"heartbeat": map[string]any{
				"nodeId":          hb.NodeID,
				"ramFreeMb":       hb.Telemetry.RAMFreeMB,
				"activeThreads":   hb.Telemetry.ActiveThreads,
				"projects":        len(hb.Projects),
				"threadsObserved": len(hb.Threads),
				"devices":         len(hb.Telemetry.Devices),
			},
			"response": resp,
			"executed": execCount,
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(out)
	case "run":
		interval := cfg.IntervalSeconds
		if interval < 5 {
			interval = 20
		}
		sigCh := make(chan os.Signal, 2)
		signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

		fmt.Printf("[%s] Lookout (Go) starting: nodeId=%s role=%s hub=%s interval=%ds\n",
			nowISO(), cfg.NodeID, cfg.Role, cfg.HubURL, interval)
		backoff := 0
		for {
			hb, resp, execCount, err := runTick(cfg, !noThreads)
			if err != nil {
				if backoff == 0 {
					backoff = 10
				} else {
					backoff *= 2
					if backoff > 120 {
						backoff = 120
					}
				}
				fmt.Fprintf(os.Stderr, "[%s] tick error: %v; retrying in %ds\n", nowISO(), err, backoff)
			} else {
				backoff = 0
				if resp.EventsRecorded > 0 || execCount > 0 {
					fmt.Printf("[%s] tick ok: ramFree=%dMB active=%d events=%d cmds=%d\n",
						nowISO(), hb.Telemetry.RAMFreeMB, hb.Telemetry.ActiveThreads, resp.EventsRecorded, execCount)
				}
			}
			sleepSec := interval
			if backoff > 0 {
				sleepSec = backoff
			}
			timer := time.NewTimer(time.Duration(sleepSec) * time.Second)
			select {
			case <-sigCh:
				timer.Stop()
				fmt.Printf("[%s] Lookout stopped cleanly.\n", nowISO())
				return
			case <-timer.C:
			}
		}
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", sub)
		os.Exit(2)
	}
}
