#!/usr/bin/env python3
"""
OS-independent detached Guardian Daemon for Codex Commander.

Unix uses a double-fork and setsid(). On Windows the Node launcher detaches
this process. Workers communicate with their guardian over private pipes.
"""

import argparse
import datetime
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from typing import Any, Dict, Optional

PROVIDERS = {"agy": "Antigravity", "dsh": "DeepSeek Harness", "codex": "Codex"}
META_LOCK = threading.Lock()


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
    with META_LOCK:
        cur = atomic_read_json(meta_path)
        if cur is None or (cur.get("status") in ("aborted", "discarded") and patch.get("status")):
            return cur
        if "heartbeatAt" in patch and cur.get("status") not in ("running", "retrying"):
            return cur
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


def brief_error(value: Any) -> str:
    if isinstance(value, dict):
        value = value.get("message") or value.get("code") or ""
    return re.sub(r"(?i)(?:bearer\s+|sk-|ya29\.)[\w.-]+", "[redacted]", str(value or "").strip())[:1000]


def normalize_worker_event(provider: str, obj: Any) -> Optional[Dict[str, Any]]:
    """Consume only public progress and final fields. Ignore thinking and tool payloads."""
    if not isinstance(obj, dict):
        return None
    label = PROVIDERS[provider]
    if provider == "agy":
        kind = obj.get("event")
        if kind == "step_update":
            step = obj.get("step_update")
            if isinstance(step, dict) and step.get("step_type") == "tool":
                done = step.get("state") == "DONE"
                return {"kind": "command_done" if done else "command",
                        "label": label, "text": str(step.get("tool_name") or "tool")[:100]}
            return None
        data = obj.get("result") if kind == "result" else obj
        if not isinstance(data, dict):
            return None
        sid = data.get("conversation_id")
        if kind == "result":
            status = data.get("status")
            if status != "SUCCESS":
                return {"kind": "error", "label": label,
                        "text": brief_error(data.get("error") or status or "Missing status")}
            return {"kind": "message", "label": label, "text": data.get("response"), "sessionId": sid}
        if kind != "init":
            return None
    else:
        kind = obj.get("type")
        sid = obj.get("sessionId")
        if kind == "final":
            reason = obj.get("reason")
            if not isinstance(reason, dict) or reason.get("kind") != "completed":
                problem = (reason.get("error") or reason.get("kind")) if isinstance(reason, dict) else reason
                return {"kind": "error", "label": label, "text": brief_error(problem or "Missing final reason")}
            return {"kind": "message", "label": label, "text": obj.get("text"), "sessionId": sid}
        if kind == "error":
            return {"kind": "error", "label": label, "text": brief_error(obj.get("error") or obj.get("message"))}
        if kind == "status" and obj.get("phase") == "step_start":
            return {"kind": "system", "label": label, "text": f"执行步骤 {obj.get('step', '')}"}
        if kind != "session":
            return None
    if isinstance(sid, str) and sid:
        return {"kind": "session", "label": label, "sessionId": sid, "text": sid}
    return None


def batch_command(binary: str, args: list, provider: str) -> str:
    """Windows implicitly invokes cmd for .cmd/.bat. Quote every token, never the prompt."""
    parts = []
    for arg in [binary, *args]:
        if provider == "codex" and re.fullmatch(r'[a-z_]+="[a-z0-9_-]+"', arg):
            # Preserve Codex's TOML string quotes through the batch launcher.
            arg = arg.replace('"', '\\"')
        elif re.search(r'["%\r\n\x00]', arg):
            raise ValueError("Unsupported character in Windows batch argument")
        parts.append(f'"{arg}"')
    cmd = os.path.join(os.environ["SystemRoot"], "System32", "cmd.exe")
    return f'"{cmd}" /d /v:off /s /c "{" ".join(parts)}"'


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
    provider = state_holder.get("provider", "codex")
    legacy = provider == "codex"
    if provider == "agy":
        prompt_text = json.dumps({"event": "user", "message": {"content": prompt_text}}, ensure_ascii=False) + "\n"
    command = [codex_bin, *args]
    popen_kwargs: Dict[str, Any] = {}
    try:
        if os.name == "nt":
            if codex_bin.lower().endswith((".cmd", ".bat")):
                command = batch_command(codex_bin, args, provider)
            # DETACHED_PROCESS can leave cmd.exe waiting for a console instead of forwarding stdin.
            popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
        else:
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen(
            command, cwd=cwd, env=child_env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            **popen_kwargs,
        )
    except (OSError, ValueError) as exc:
        return {"code": 1, "final_output": "", "stderr": f"{provider}: {brief_error(exc)}"}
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
                if not legacy:
                    if "reasoning:" in s.lower():
                        # The rest of the diagnostic stream can contain unlabelled thought text.
                        for _ in proc.stderr:
                            pass
                        return
                    if len(stderr_chunks) < 5:
                        stderr_chunks.append(brief_error(s))
                    continue
                stderr_chunks.append(s)
                with open(raw_log_file, "a", encoding="utf-8") as rf:
                    rf.write("[stderr] " + s)
        except Exception:
            pass

    err_thread = threading.Thread(target=drain_stderr, daemon=True)
    err_thread.start()

    last_agent_message = ""
    worker_error = ""
    if proc.stdout:
        for raw_line in iter(proc.stdout.readline, b""):
            line = raw_line.decode("utf-8", errors="replace")
            if legacy:
                with open(raw_log_file, "a", encoding="utf-8") as rf:
                    rf.write(line)
            trimmed = line.strip()
            if not trimmed:
                continue
            if trimmed.startswith("{"):
                try:
                    parsed = json.loads(trimmed)
                except ValueError:
                    continue
                ev = normalize_codex_json_event(parsed) if legacy else normalize_worker_event(provider, parsed)
                if ev:
                    sid = ev.get("sessionId")
                    if isinstance(sid, str) and sid and sid != state_holder["session_id"]:
                        state_holder["session_id"] = sid
                        update_meta(job_dir, {"sessionId": sid})
                    if ev["kind"] == "message":
                        last_agent_message = ev["text"] if isinstance(ev["text"], str) else ""
                        ev["text"] = last_agent_message[:2000]
                    if not legacy and ev["kind"] == "error":
                        worker_error = ev["text"] or "Worker reported an error"
                    append_event(job_dir, ev)
            elif legacy:
                append_event(job_dir, {"kind": "log", "label": "输出", "text": trimmed[:1000]})

    proc.wait()
    err_thread.join(timeout=2.0)

    if not legacy:
        if proc.returncode or worker_error or not last_agent_message.strip():
            error = worker_error or " ".join(stderr_chunks) or f"{provider} 未返回有效的最终结果"
            return {"code": proc.returncode or 1, "final_output": "", "stderr": error}
        with open(result_file, "w", encoding="utf-8", newline="") as f:
            f.write(last_agent_message)
        return {"code": 0, "final_output": last_agent_message, "stderr": ""}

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

    if not opts.foreground:
        daemonize(guardian_log)

    try:
        spec = atomic_read_json(spec_path)
        if not spec or spec.get("provider", "codex") not in PROVIDERS:
            raise ValueError("Invalid run-spec.json or provider")
        run_job(job_dir, spec, prompt_path, raw_log_file)
    except (OSError, ValueError, TypeError, KeyError) as exc:
        error = brief_error(exc)
        update_meta(job_dir, {"status": "failed", "pid": None, "guardianPid": None,
                              "exitCode": 1, "finishedAt": now_iso(), "error": error})
        append_event(job_dir, {"kind": "error", "label": "任务失败", "text": error})


def run_job(job_dir: str, spec: dict, prompt_path: str, raw_log_file: str) -> None:
    prompt_text = ""
    if os.path.exists(prompt_path):
        with open(prompt_path, "r", encoding="utf-8") as f:
            prompt_text = f.read()

    provider = spec.get("provider", "codex")
    label = PROVIDERS[provider]
    state_holder: Dict[str, Any] = {
        "provider": provider,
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
    auto_heal = provider == "codex" and bool(spec.get("autoHeal", True))
    # Resume is a new run. Never let a stale answer masquerade as success.
    if os.path.isfile(result_file):
        os.remove(result_file)
    update_meta(job_dir, {"exitCode": None, "error": ""})

    append_event(
        job_dir,
        {
            "kind": "system",
            "label": "🛡️ 独立守护进程已接管",
            "text": f"守护进程 PID={os.getpid()} 正在运行 {label}。",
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
            "error": brief_error(res["stderr"] or f"{label} 退出异常 ({code})") if code else "",
            "finishedAt": finished_at,
        },
    )

    if mode == "exec":
        append_event(
            job_dir,
            {
                "kind": "system" if code == 0 else "error",
                "label": f"{label} 第 {round_num} 轮施工完成" if code == 0 else f"{label} 退出异常 ({code})",
                "text": (
                    "结果已保存，等待主控执行质检。"
                    if code == 0
                    else brief_error(res["stderr"] or "请检查日志")
                ),
            },
        )
    else:
        append_event(
            job_dir,
            {
                "kind": "system" if code == 0 else "error",
                "label": f"{label} 报告已生成" if code == 0 else f"{label} 退出异常 ({code})",
                "text": (
                    "结果已保存，可在「最终报告」标签页查看全文。"
                    if code == 0
                    else brief_error(res["stderr"] or "请检查日志")
                ),
            },
        )


if __name__ == "__main__":
    main()
