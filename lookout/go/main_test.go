package main

import (
	"os/exec"
	"path/filepath"
	"testing"
)

func TestCollectRAMAndDisk(t *testing.T) {
	total, free, pct := collectRAMMB()
	if total <= 128 {
		t.Fatalf("expected total > 128 MB, got %d", total)
	}
	if free < 0 || free > total {
		t.Fatalf("unexpected free RAM: %d / %d", free, total)
	}
	if pct < 0 || pct > 100 {
		t.Fatalf("unexpected RAM pct: %d", pct)
	}
	if d := collectDiskFreeGB(); d <= 0 {
		t.Fatalf("expected positive disk free GB, got %v", d)
	}
}

func TestExtractJSONPayload(t *testing.T) {
	noisy := "[00:45:02] WARN: something\n[{\"threadId\":\"abc\",\"status\":\"running\"}]"
	v := extractJSONPayload(noisy)
	arr, ok := v.([]any)
	if !ok || len(arr) != 1 {
		t.Fatalf("expected 1-element array, got %#v", v)
	}
}

func TestExecuteCommandSafety(t *testing.T) {
	tmp := t.TempDir()
	allowed := []Project{{Title: "demo-app", Path: tmp}}

	res1 := executeCommand("/bin/echo", PendingCommand{
		Kind:    "launch_thread",
		Payload: map[string]any{"project": "/etc", "prompt": "hi"},
	}, allowed)
	if ok, _ := res1["ok"].(bool); ok {
		t.Fatalf("expected unlisted project to be rejected")
	}

	res2 := executeCommand("/bin/echo", PendingCommand{
		Kind:    "send_message",
		Payload: map[string]any{"threadId": "--base-dir=/tmp", "message": "hi"},
	}, allowed)
	if ok, _ := res2["ok"].(bool); ok {
		t.Fatalf("expected flag-like threadId to be rejected")
	}
}

func TestPollT3ThreadsSQLite(t *testing.T) {
	tmp := t.TempDir()
	userdata := filepath.Join(tmp, "userdata")
	repo := filepath.Join(tmp, "my-repo")
	if err := exec.Command("mkdir", "-p", userdata, repo).Run(); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(userdata, "statev2.sqlite")
	sql := `
		CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT);
		CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
		CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, status TEXT NOT NULL);
		CREATE TABLE orchestration_v2_projection_thread_item_counts (thread_id TEXT PRIMARY KEY, item_count INTEGER NOT NULL);
		INSERT INTO projection_projects VALUES ('p1', '` + repo + `', NULL);
		INSERT INTO orchestration_v2_projection_threads VALUES ('t-run', 'p1', 'Active task', '2026-12-06T12:00:00Z', NULL, NULL, '{}');
		INSERT INTO orchestration_v2_projection_threads VALUES ('t-done', 'p1', 'Settled task', '2026-12-06T11:00:00Z', NULL, NULL, '{"settledAt":"2026-12-06T11:00:00Z"}');
		INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't-run', 1, 'running');
		INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 't-done', 1, 'completed');
		INSERT INTO orchestration_v2_projection_thread_item_counts VALUES ('t-run', 7);
	`
	if out, err := exec.Command("sqlite3", dbPath, sql).CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 setup failed: %v: %s", err, string(out))
	}
	threads, ok := pollT3ThreadsSQLite([]Project{{Title: "my-repo", Path: repo}}, tmp, "env-123", 50)
	if !ok {
		t.Fatal("expected sqlite poll to succeed")
	}
	if len(threads) != 1 || threads[0].ThreadID != "t-run" || threads[0].ItemCount != 7 {
		t.Fatalf("unexpected threads: %#v", threads)
	}
}
