#!/usr/bin/env python3
"""
OS-independent detached Guardian Daemon for Codex Commander.

Performs a UNIX double-fork + setsid() so macOS launchd (PID 1) adopts this
guardian directly. Holds zero pipes or FDs connected to Antigravity or its
Sidecars, making running Codex tasks 100% immune to Antigravity restarts,
quits, crashes, or client updates.
"""

import argparse
import datetime
import json
import os
import signal
import subprocess
import sys
import threading
import time
from typing import Any, Dict, Optional


def now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def atomic_read_json(path: str) -> Optional[Dict[str, Any]]:
    if not os.path.exists(path):
        return None
    for _ in range(4):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            time.sleep(0.05)
    return None


def atomic_write_json(path: str, data: Dict[str, Any]) -> None:
    tmp_path = f"{path}.tmp.{os.getpid()}.{threading.get_ident()}"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, path)


def update_meta(job_dir: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    meta_path = os.path.join(job_dir, "meta.json")
    cur = atomic_read_json(meta_path)
    if cur is None:
        return None
    cur.update(patch)
    cur["updatedAt"] = now_iso()
    atomic_write_json(meta_path, cur)
    return cur


def append_event(job_dir: str, event: Dict[str, Any]) -> None:
    ev_path = os.path.join(job_dir, "events.jsonl")
    record = {"at": now_iso(), **event}
    with open(ev_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=False) + "\n")


def normalize_codex_json_event(obj: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(obj, dict):
        return None

    ev_type = obj.get("type", "")
    if ev_type == "thread.started" and obj.get("thread_id"):
        tid = str(obj["thread_id"])
        return {
            "kind": "session",
            "sessionId": tid,
            "label": "会话已启动",
            "text": f"Codex Thread: {tid}",
        }

    item = obj.get("item") or obj.get("msg")
    if isinstance(item, dict):
        i_type = item.get("type", "")
        if i_type in ("reasoning", "agent_reasoning"):
            if ev_type == "item.started":
                return None
            text = item.get("text") or ""
            if not text and isinstance(item.get("summary"), list):
                text = "\n".join(
                    (s.get("text", "") if isinstance(s, dict) else str(s))
                    for s in item["summary"]
                )
            if not text:
                return None
            return {"kind": "thought", "label": "Codex 思考", "text": str(text)[:1200]}

        if i_type in ("command_execution", "exec_command"):
            raw_cmd = item.get("command") or ""
            cmd = " ".join(str(x) for x in raw_cmd) if isinstance(raw_cmd, list) else str(raw_cmd)
            if ev_type == "item.started":
                return {"kind": "command", "label": "执行命令", "text": cmd}
            if ev_type == "item.completed":
                code = item.get("exit_code")
                if code is None:
                    code = item.get("exitCode", 0)
                out = str(item.get("aggregated_output") or item.get("output") or "").strip()[-600:]
                return {
                    "kind": "command_done" if code == 0 else "error",
                    "label": f"命令退出 ({code})",
                    "text": f"{cmd}\n{out}" if out else cmd,
                }
            return None

        if i_type in ("file_change", "patch_apply"):
            changes_list = item.get("changes")
            if isinstance(changes_list, list):
                changes = ", ".join(
                    f"{c.get('kind', 'edit')}: {c.get('path', '')}"
                    for c in changes_list
                    if isinstance(c, dict)
                )
            else:
                changes = str(item.get("path") or json.dumps(item, ensure_ascii=False)[:300])
            if ev_type == "item.completed" or not str(ev_type).startswith("item."):
                return {"kind": "file", "label": "修改文件", "text": changes}
            return None

        if i_type in ("agent_message", "message"):
            if ev_type == "item.started":
                return None
            text = item.get("text") or ""
            if not text and isinstance(item.get("content"), list):
                text = "\n".join(
                    (c.get("text", "") if isinstance(c, dict) else "")
                    for c in item["content"]
                )
            if not text:
                return None
            return {"kind": "message", "label": "Codex 输出", "text": str(text)[:2000]}

    if ev_type == "turn.completed" and isinstance(obj.get("usage"), dict):
        usage = obj["usage"]
        in_tok = usage.get("input_tokens", 0)
        out_tok = usage.get("output_tokens", 0)
        return {
            "kind": "usage",
            "label": "轮次完成",
            "text": f"Token 消耗: 输入 {in_tok} / 输出 {out_tok}",
        }

    if ev_type == "error" or obj.get("error"):
        err_val = obj.get("error")
        msg = (
            obj.get("message")
            or (err_val.get("message") if isinstance(err_val, dict) else None)
            or json.dumps(err_val or obj, ensure_ascii=False)
        )
        return {"kind": "error", "label": "运行异常", "text": str(msg)[:1000]}

    return None


def daemonize(guardian_log: str) -> None:
    """Classic UNIX double-fork so launchd/systemd (PID 1) adopts the guardian."""
    if not hasattr(os, "fork"):
        return
    if os.fork() > 0:
        os._exit(0)
    os.setsid()
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
    if os.fork() > 0:
        os._exit(0)

    sys.stdout.flush()
    sys.stderr.flush()
    devnull_fd = os.open(os.devnull, os.O_RDONLY)
    log_fd = os.open(guardian_log, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o644)
    os.dup2(devnull_fd, sys.stdin.fileno())
    os.dup2(log_fd, sys.stdout.fileno())
    os.dup2(log_fd, sys.stderr.fileno())
    if devnull_fd > 2:
        os.close(devnull_fd)
    if log_fd > 2:
        os.close(log_fd)


def run_once(
    job_dir: str,
    codex_bin: str,
    cwd: str,
    args: list,
    child_env: Dict[str, str],
    prompt_text: str,
    result_file: str,
    raw_log_file: str,
    state_holder: Dict[str, Any],
) -> Dict[str, Any]:
    popen_kwargs: Dict[str, Any] = {}
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
    else:
        popen_kwargs["start_new_session"] = True

    proc = subprocess.Popen(
        [codex_bin, *args],
        cwd=cwd,
        env=child_env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        **popen_kwargs,
    )
    state_holder["child_proc"] = proc
    update_meta(
        job_dir,
        {
            "pid": proc.pid,
            "guardianPid": os.getpid(),
            "daemonized": True,
            "heartbeatAt": now_iso(),
        },
    )

    # Feed prompt safely on a helper thread so large prompts never deadlock stdout reading
    def feed_stdin() -> None:
        try:
            if proc.stdin:
                if prompt_text:
                    proc.stdin.write(prompt_text.encode("utf-8"))
                proc.stdin.close()
        except Exception:
            pass

    threading.Thread(target=feed_stdin, daemon=True).start()

    stderr_chunks: list[str] = []

    def drain_stderr() -> None:
        if not proc.stderr:
            return
        try:
            for raw_line in iter(proc.stderr.readline, b""):
                s = raw_line.decode("utf-8", errors="replace")
                stderr_chunks.append(s)
                with open(raw_log_file, "a", encoding="utf-8") as rf:
                    rf.write("[stderr] " + s)
        except Exception:
            pass

    err_thread = threading.Thread(target=drain_stderr, daemon=True)
    err_thread.start()

    last_agent_message = ""
    if proc.stdout:
        for raw_line in iter(proc.stdout.readline, b""):
            line = raw_line.decode("utf-8", errors="replace")
            with open(raw_log_file, "a", encoding="utf-8") as rf:
                rf.write(line)
            trimmed = line.strip()
            if not trimmed:
                continue
            if trimmed.startswith("{"):
                try:
                    parsed = json.loads(trimmed)
                    ev = normalize_codex_json_event(parsed)
                    if ev:
                        if ev.get("kind") == "session" and ev.get("sessionId"):
                            state_holder["session_id"] = ev["sessionId"]
                            update_meta(job_dir, {"sessionId": ev["sessionId"]})
                        if ev.get("kind") == "message" and ev.get("text"):
                            last_agent_message = ev["text"]
                        append_event(job_dir, ev)
                    continue
                except Exception:
                    pass
            append_event(job_dir, {"kind": "log", "label": "输出", "text": trimmed[:1000]})

    proc.wait()
    err_thread.join(timeout=2.0)

    final_output = ""
    if result_file and os.path.exists(result_file):
        try:
            with open(result_file, "r", encoding="utf-8") as f:
                final_output = f.read().strip()
        except Exception:
            pass
    if not final_output and last_agent_message:
        final_output = last_agent_message
        if result_file:
            try:
                with open(result_file, "w", encoding="utf-8") as f:
                    f.write(final_output)
            except Exception:
                pass

    return {
        "code": proc.returncode if proc.returncode is not None else 1,
        "final_output": final_output,
        "stderr": "".join(stderr_chunks).strip()[-2000:],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--job-dir", required=True)
    parser.add_argument("--foreground", action="store_true")
    opts = parser.parse_args()

    job_dir = os.path.abspath(opts.job_dir)
    spec_path = os.path.join(job_dir, "run-spec.json")
    prompt_path = os.path.join(job_dir, "prompt.txt")
    guardian_log = os.path.join(job_dir, "guardian.log")
    raw_log_file = os.path.join(job_dir, "raw.log")

    spec = atomic_read_json(spec_path)
    if not spec:
        sys.exit(1)

    if not opts.foreground:
        daemonize(guardian_log)

    prompt_text = ""
    if os.path.exists(prompt_path):
        with open(prompt_path, "r", encoding="utf-8") as f:
            prompt_text = f.read()

    state_holder: Dict[str, Any] = {
        "child_proc": None,
        "stopped_by_signal": False,
        "session_id": spec.get("sessionId") or "",
    }

    def handle_term(signum: int, _frame: Any) -> None:
        state_holder["stopped_by_signal"] = True
        proc = state_holder.get("child_proc")
        if proc and proc.poll() is None:
            try:
                if hasattr(os, "killpg"):
                    os.killpg(proc.pid, signal.SIGTERM)
                else:
                    proc.terminate()
            except Exception:
                try:
                    proc.terminate()
                except Exception:
                    pass

    signal.signal(signal.SIGTERM, handle_term)
    signal.signal(signal.SIGINT, handle_term)

    # Background heartbeat every 3s while guardian lives
    alive_flag = {"running": True}

    def heartbeat_loop() -> None:
        while alive_flag["running"]:
            time.sleep(3.0)
            if not alive_flag["running"]:
                break
            cur = atomic_read_json(os.path.join(job_dir, "meta.json"))
            if cur and cur.get("status") in ("running", "retrying"):
                update_meta(job_dir, {"heartbeatAt": now_iso(), "guardianPid": os.getpid()})

    threading.Thread(target=heartbeat_loop, daemon=True).start()

    codex_bin = spec["codexBin"]
    cwd = spec["cwd"]
    args = list(spec["args"])
    child_env = {**os.environ, **(spec.get("env") or {})}
    for unset_key in spec.get("unsetEnv") or []:
        child_env.pop(unset_key, None)
    result_file = spec["resultFile"]
    mode = spec.get("mode", "exec")
    use_worktree = bool(spec.get("useWorktree", False))
    auto_heal = bool(spec.get("autoHeal", True))

    append_event(
        job_dir,
        {
            "kind": "system",
            "label": "🛡️ 独立守护进程已接管",
            "text": f"守护进程 PID={os.getpid()} (PPID={os.getppid()}) 已脱离 Antigravity 独立运行，重启客户端不会中断任务。",
        },
    )

    res = run_once(
        job_dir=job_dir,
        codex_bin=codex_bin,
        cwd=cwd,
        args=args,
        child_env=child_env,
        prompt_text=prompt_text,
        result_file=result_file,
        raw_log_file=raw_log_file,
        state_holder=state_holder,
    )

    # Check if user intentionally aborted/discarded while running
    cur_meta = atomic_read_json(os.path.join(job_dir, "meta.json")) or {}
    was_user_stopped = state_holder["stopped_by_signal"] or cur_meta.get("status") in ("aborted", "discarded")

    # Optional 1-time Auto-Heal if Codex died unexpectedly AFTER establishing a sessionId!
    session_id = state_holder.get("session_id") or cur_meta.get("sessionId")
    if res["code"] != 0 and not was_user_stopped and auto_heal and session_id:
        append_event(
            job_dir,
            {
                "kind": "qa",
                "label": "🛡️ 守护进程自动断点续跑 (1/1)",
                "text": f"检测到 Codex 子进程异常退出 (code={res['code']})，4 秒后自动通过会话 {session_id} 恢复执行…",
            },
        )
        time.sleep(4.0)
        cur_meta = atomic_read_json(os.path.join(job_dir, "meta.json")) or {}
        if cur_meta.get("status") not in ("aborted", "discarded"):
            sandbox_mode = "workspace-write" if mode == "exec" else "read-only"
            heal_args = [
                "exec",
                "-s",
                sandbox_mode,
                "-c",
                'approval_policy="never"',
                "resume",
                "--json",
                "--trust",
            ]
            if spec.get("model"):
                heal_args.extend(["-m", str(spec["model"])])
            if spec.get("reasoningEffort"):
                heal_args.extend(["-c", f'model_reasoning_effort="{spec["reasoningEffort"]}"'])
            heal_args.extend(["-o", result_file, session_id, "-"])
            heal_prompt = (
                "刚才进程因瞬时异常中断，请检查当前进度，继续完成尚未收尾的工作并输出最终结果。"
            )
            res = run_once(
                job_dir=job_dir,
                codex_bin=codex_bin,
                cwd=cwd,
                args=heal_args,
                child_env=child_env,
                prompt_text=heal_prompt,
                result_file=result_file,
                raw_log_file=raw_log_file,
                state_holder=state_holder,
            )

    alive_flag["running"] = False
    cur_meta = atomic_read_json(os.path.join(job_dir, "meta.json")) or {}
    if cur_meta.get("status") in ("aborted", "discarded"):
        update_meta(job_dir, {"pid": None, "guardianPid": None})
        return

    code = res["code"]
    if mode == "exec":
        next_status = "qa_checking" if code == 0 else "failed"
        finished_at = now_iso() if (code == 0 and not use_worktree) or code != 0 else None
    else:
        next_status = "completed" if code == 0 else "failed"
        finished_at = now_iso()

    round_num = cur_meta.get("round", 1)
    update_meta(
        job_dir,
        {
            "status": next_status,
            "pid": None,
            "guardianPid": None,
            "exitCode": code,
            "finishedAt": finished_at,
        },
    )

    if mode == "exec":
        append_event(
            job_dir,
            {
                "kind": "system" if code == 0 else "error",
                "label": f"Codex 第 {round_num} 轮施工完成" if code == 0 else f"Codex 退出异常 ({code})",
                "text": (
                    "守护进程已完成落盘，等待主脑执行质检（若此前重启过 Antigravity，现在可直接验收）…"
                    if code == 0
                    else (res["stderr"] or "请检查 raw.log 日志")
                ),
            },
        )
    else:
        append_event(
            job_dir,
            {
                "kind": "system" if code == 0 else "error",
                "label": "审查报告已生成" if code == 0 else f"审查退出异常 ({code})",
                "text": (
                    "已生成完整只读报告（可在「最终报告」标签页查看全文）。"
                    if code == 0
                    else (res["stderr"] or "请检查 raw.log 日志")
                ),
            },
        )


if __name__ == "__main__":
    main()
