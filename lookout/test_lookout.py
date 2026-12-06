import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lookout


class LookoutTests(unittest.TestCase):
    def test_extract_json_strips_leading_t3_warnings(self) -> None:
        noisy = (
            "[00:45:02.543] WARN (#20): Database migration history diverges\n"
            "  divergent: ['77:Repair']\n"
            '[{"threadId":"abc","status":"running","title":"Fix bug"}]'
        )
        parsed = lookout.extract_json_payload(noisy)
        self.assertIsInstance(parsed, list)
        self.assertEqual(parsed[0]["threadId"], "abc")

    def test_collect_ram_returns_sensible_values(self) -> None:
        total, free, pct = lookout.collect_ram_mb()
        self.assertGreater(total, 128)
        self.assertGreaterEqual(free, 0)
        self.assertLessEqual(free, total)
        self.assertGreaterEqual(pct, 0)
        self.assertLessEqual(pct, 100)

    def test_default_capabilities(self) -> None:
        self.assertIn("research", lookout.default_capabilities_for_role("vm"))
        self.assertIn("heavy", lookout.default_capabilities_for_role("workstation"))
        self.assertIn("tiny", lookout.default_capabilities_for_role("tiny"))

    def test_execute_command_blocks_option_injection_and_unlisted_projects(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            allowed = [{"title": "demo-app", "path": tmp}]
            # Rejects project outside allowed list
            res_unlisted = lookout.execute_command(
                "/bin/echo",
                {"kind": "launch_thread", "payload": {"project": "/etc", "prompt": "hi"}},
                allowed_projects=allowed,
            )
            self.assertFalse(res_unlisted["ok"])
            self.assertIn("allowed projects", res_unlisted["error"])

            # Rejects option-like threadId
            res_flag = lookout.execute_command(
                "/bin/echo",
                {"kind": "send_message", "payload": {"threadId": "--base-dir=/tmp", "message": "hi"}},
                allowed_projects=allowed,
            )
            self.assertFalse(res_flag["ok"])
            self.assertIn("must not start with '-'", res_flag["error"])

    def test_poll_t3_threads_sqlite_reads_active_and_skips_settled(self) -> None:
        import sqlite3

        with tempfile.TemporaryDirectory() as tmp:
            t3_home = Path(tmp)
            userdata = t3_home / "userdata"
            userdata.mkdir()
            repo = t3_home / "my-repo"
            repo.mkdir()
            db_path = userdata / "statev2.sqlite"
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE projection_projects (
                    project_id TEXT PRIMARY KEY,
                    workspace_root TEXT NOT NULL,
                    deleted_at TEXT
                );
                CREATE TABLE orchestration_v2_projection_threads (
                    thread_id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived_at TEXT,
                    deleted_at TEXT,
                    payload_json TEXT NOT NULL
                );
                CREATE TABLE orchestration_v2_projection_runs (
                    run_id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL,
                    ordinal INTEGER NOT NULL,
                    status TEXT NOT NULL
                );
                CREATE TABLE orchestration_v2_projection_thread_item_counts (
                    thread_id TEXT PRIMARY KEY,
                    item_count INTEGER NOT NULL
                );
                """
            )
            conn.execute(
                "INSERT INTO projection_projects VALUES (?, ?, NULL)",
                ("p1", str(repo)),
            )
            conn.execute(
                "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL, NULL, ?)",
                ("t-run", "p1", "Active task", "2026-12-06T12:00:00Z", "{}"),
            )
            conn.execute(
                "INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, NULL, NULL, ?)",
                ("t-done", "p1", "Settled task", "2026-12-06T11:00:00Z", '{"settledAt":"2026-12-06T11:00:00Z"}'),
            )
            conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't-run', 1, 'running')")
            conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 't-done', 1, 'completed')")
            conn.execute("INSERT INTO orchestration_v2_projection_thread_item_counts VALUES ('t-run', 7)")
            conn.commit()
            conn.close()

            threads = lookout.poll_t3_threads(
                t3_bin=None,
                projects=[{"title": "my-repo", "path": str(repo)}],
                t3_home=str(t3_home),
                environment_id="env-123",
            )
            self.assertEqual(len(threads), 1)
            self.assertEqual(threads[0]["threadId"], "t-run")
            self.assertEqual(threads[0]["status"], "running")
            self.assertEqual(threads[0]["itemCount"], 7)
            self.assertEqual(threads[0]["link"], "[Active task](t3-thread://v2/env-123/t-run)")


if __name__ == "__main__":
    unittest.main()
