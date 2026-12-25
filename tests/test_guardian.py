"""Exercise the real guardian with offline CLI fixtures on Windows and POSIX."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


GUARDIAN = Path(__file__).resolve().parents[1] / "lib" / "codex-guardian.py"
PROMPT = '限定内容 "\n $(dummy) & echo %PATH% | test'
WORKER = r'''
import json, sys
from pathlib import Path
prompt = sys.stdin.buffer.read().decode("utf-8")
if sys.argv[1] == "agy":
    user = json.loads(prompt)
    assert user["event"] == "user"
    prompt = user["message"]["content"]
assert prompt == Path("prompt.txt").read_text(encoding="utf-8")
if len(sys.argv) > 2:
    assert sys.argv[2] == "path with spaces & (parens) !"
sys.stdout.buffer.write(Path("fixture.ndjson").read_bytes())
'''


class GuardianTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.job = Path(tmp.name)
        self.output = self.job / "result.md"
        self.output.write_text("stale", encoding="utf-8")
        (self.job / "worker.py").write_text(WORKER, encoding="utf-8")
        (self.job / "prompt.txt").write_text(PROMPT, encoding="utf-8")

    def launch(self, provider, events, **kwargs):
        spec = dict(codexBin=sys.executable, cwd=str(self.job), args=["worker.py", provider or "codex"],
                    resultFile=str(self.output), mode="review")
        if provider:
            spec["provider"] = provider
        spec.update(kwargs)
        for name, data in [("run-spec.json", spec), ("meta.json", {"status": "running"})]:
            (self.job / name).write_text(json.dumps(data), encoding="utf-8")
        (self.job / "fixture.ndjson").write_text(
            "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8")
        subprocess.run([sys.executable, str(GUARDIAN), "--foreground", "--job-dir", str(self.job)],
                       check=True, timeout=8)
        meta = json.loads((self.job / "meta.json").read_text(encoding="utf-8"))
        self.assertIsNone(meta["pid"])
        self.assertIsNone(meta["guardianPid"])
        for logfile in ["events.jsonl", "raw.log", "meta.json"]:
            if (self.job / logfile).exists():
                self.assertNotIn("private-content", (self.job / logfile).read_text(encoding="utf-8"))
        return meta

    def test_legacy_codex_default(self):
        meta = self.launch(None, [{"type": "thread.started", "thread_id": "cx"},
                                  {"type": "item.completed", "item": {"type": "agent_message", "text": "ok"}}])
        self.assertEqual(("cx", "completed"), (meta["sessionId"], meta["status"]))
        self.assertEqual("ok", self.output.read_text())

    def test_agy_full_output(self):
        answer = "回答" * 1800
        meta = self.launch("agy", [
            {"event": "init", "conversation_id": "ag"},
            {"event": "step_update", "step_update": {"step_type": "thinking", "text_delta": "private-content"}},
            {"event": "result", "result": {"status": "SUCCESS", "response": answer}},
        ], mode="exec")
        self.assertEqual(("ag", "qa_checking"), (meta["sessionId"], meta["status"]))
        self.assertEqual(answer, self.output.read_text(encoding="utf-8"))

    def test_dsh_success(self):
        meta = self.launch("dsh", [
            {"type": "session", "sessionId": "ds"},
            {"type": "thinking", "text": "private-content"},
            {"type": "text", "text": "partial"},
            {"type": "final", "reason": {"kind": "completed"}, "text": "answer"},
        ])
        self.assertEqual(("ds", "completed"), (meta["sessionId"], meta["status"]))
        self.assertEqual("answer", self.output.read_text())

    def test_agy_non_success_despite_zero_exit(self):
        meta = self.launch("agy", [{"event": "result", "result": {"status": "ERROR", "error": "offline"}}])
        self.assertEqual(("failed", "offline"), (meta["status"], meta["error"]))
        self.assertFalse(self.output.exists())

    def test_dsh_error_without_codex_retry(self):
        meta = self.launch("dsh", [{"type": "session", "sessionId": "ds"},
                                   {"type": "final", "text": "", "reason": {
                                       "kind": "error", "error": {"message": "missing credential"}}}])
        self.assertEqual(("failed", "missing credential"), (meta["status"], meta["error"]))
        self.assertFalse(self.output.exists())

    def test_missing_final_does_not_return_previous_answer(self):
        self.assertEqual("failed", self.launch("dsh", [{"type": "text", "text": "partial"}])["status"])
        self.assertFalse(self.output.exists())

    def test_spawn_error(self):
        meta = self.launch("agy", [], codexBin=str(self.job / "missing.exe"))
        self.assertEqual("failed", meta["status"])
        self.assertTrue(meta["error"])
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(os.name == "nt", "cmd wrapper")
    def test_batch_argument_quoting(self):
        script = self.job / "example & launch.cmd"
        script.write_text('@echo off\n"{}" worker.py %*\n'.format(sys.executable), encoding="utf-8")
        meta = self.launch("dsh", [{"type": "final", "reason": {"kind": "completed"}, "text": "ok"}],
                           codexBin=str(script), args=["dsh", "path with spaces & (parens) !"])
        self.assertEqual("completed", meta["status"], meta.get("error"))


if __name__ == "__main__":
    unittest.main()
