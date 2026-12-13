#!/usr/bin/env python3
"""
Codex Auto Router — 按当前打开的 Codex 对话实时提取模型、上下文构成拆解与 Token 遥测 (v0.7.0)
支持：
  python thread-sync.py --title "对话标题"   # 优先按 Codex 顶部标题栏精准匹配当前查看的对话
  python thread-sync.py --thread "thread_id" # 按 thread_id 精确查询
  python thread-sync.py                      # 兜底读取最新活跃对话
"""

import json
import os
import sqlite3
import sys
from datetime import datetime, timezone


def get_codex_home() -> str:
    return os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")


def load_context_windows(codex_home: str) -> dict:
    windows = {}
    cache_path = os.path.join(codex_home, "models_cache.json")
    if os.path.exists(cache_path):
        try:
            with open(cache_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            for m in data.get("models") or []:
                slug = m.get("slug")
                cw = m.get("context_window")
                if slug and isinstance(cw, (int, float)) and cw > 0:
                    windows[slug] = int(cw)
        except Exception:
            pass
    return windows


def get_latest_active_thread_id(codex_home: str) -> str | None:
    logs_db = os.path.join(codex_home, "logs_2.sqlite")
    if not os.path.exists(logs_db):
        return None
    try:
        con = sqlite3.connect(f"file:{logs_db}?mode=ro", uri=True, timeout=1.0)
        try:
            row = con.execute(
                "SELECT thread_id FROM logs WHERE thread_id IS NOT NULL AND thread_id != '' ORDER BY id DESC LIMIT 1"
            ).fetchone()
            return row[0] if row else None
        finally:
            con.close()
    except Exception:
        return None


def row_to_dict(row) -> dict:
    display_title = (row[1] or row[2] or "").strip().splitlines()[0][:54]
    return {
        "id": row[0],
        "name": row[1] or "",
        "title": display_title,
        "model": row[3] or "",
        "reasoning_effort": row[4] or "medium",
        "tokens_used": int(row[5] or 0),
        "rollout_path": row[6] or "",
        "updated_at_ms": int(row[7] or 0),
    }


def find_thread(codex_home: str, thread_id: str | None = None, ui_title: str | None = None) -> dict | None:
    state_db = os.path.join(codex_home, "state_5.sqlite")
    if not os.path.exists(state_db):
        return None

    sql_cols = "SELECT id, name, title, model, reasoning_effort, tokens_used, rollout_path, updated_at_ms FROM threads"
    try:
        con = sqlite3.connect(f"file:{state_db}?mode=ro", uri=True, timeout=1.0)
        try:
            if thread_id:
                r = con.execute(f"{sql_cols} WHERE id = ? LIMIT 1", (thread_id,)).fetchone()
                if r:
                    return row_to_dict(r)

            if ui_title:
                clean = ui_title.strip().rstrip("…").rstrip(".").strip()
                if clean:
                    # 1. 精确匹配 name
                    r = con.execute(
                        f"{sql_cols} WHERE name = ? ORDER BY updated_at_ms DESC LIMIT 1", (ui_title.strip(),)
                    ).fetchone()
                    if r:
                        return row_to_dict(r)
                    # 2. 前缀匹配 name 或 title（适配长标题被 UI 截断带省略号）
                    r = con.execute(
                        f"{sql_cols} WHERE name LIKE ? OR title LIKE ? ORDER BY updated_at_ms DESC LIMIT 1",
                        (f"{clean}%", f"{clean}%"),
                    ).fetchone()
                    if r:
                        return row_to_dict(r)
                    # 3. 子串模糊匹配（兼容左侧栏截断前缀）
                    probe = clean[:24]
                    r = con.execute(
                        f"{sql_cols} WHERE name LIKE ? OR title LIKE ? ORDER BY updated_at_ms DESC LIMIT 1",
                        (f"%{probe}%", f"%{probe}%"),
                    ).fetchone()
                    if r:
                        return row_to_dict(r)

            latest_tid = get_latest_active_thread_id(codex_home)
            if latest_tid:
                r = con.execute(f"{sql_cols} WHERE id = ? LIMIT 1", (latest_tid,)).fetchone()
                if r:
                    return row_to_dict(r)

            r = con.execute(f"{sql_cols} ORDER BY updated_at_ms DESC LIMIT 1").fetchone()
            return row_to_dict(r) if r else None
        finally:
            con.close()
    except Exception:
        return None


def parse_iso_ts(ts_str: str) -> float | None:
    if not ts_str:
        return None
    try:
        return datetime.fromisoformat(ts_str.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def parse_rollout_telemetry(rollout_path: str, fallback_context_window: int) -> dict:
    result = {
        "duration_s": 0.0,
        "tokens_per_sec": 0.0,
        "input_tokens": 0,
        "cached_input_tokens": 0,
        "cache_hit_percent": 0,
        "output_tokens": 0,
        "reasoning_output_tokens": 0,
        "context_window": fallback_context_window,
        "context_percent": 0.0,
        "breakdown": {
            "assistant": 0,
            "tools": 0,
            "user": 0,
            "system": 0,
            "reasoning": 0,
        },
    }
    if not rollout_path or not os.path.exists(rollout_path):
        return result

    try:
        size = os.path.getsize(rollout_path)
        # 最多读取末尾 1.5MB 做快速拆解，兼顾精度与毫秒级延迟
        read_bytes = min(size, 1500000)
        with open(rollout_path, "rb") as f:
            f.seek(max(0, size - read_bytes))
            lines = f.read().decode("utf-8", errors="ignore").splitlines()

        last_usage = None
        last_usage_ts = None
        turn_start_ts = None
        model_ctx_window = fallback_context_window

        # 统计各角色原始字符量（用于将真实 input_tokens 拆分为类似 Antigravity 的分项构成）
        raw_chars = {"assistant": 0, "tools": 0, "user": 0, "system": 0, "reasoning": 0}

        for ln in lines:
            if not ln.startswith("{"):
                continue
            try:
                ev = json.loads(ln)
            except Exception:
                continue

            etype = ev.get("type")
            payload = ev.get("payload") or {}
            if not isinstance(payload, dict):
                continue
            ptype = payload.get("type")

            if etype == "response_item":
                if ptype == "message":
                    role = payload.get("role") or ""
                    text_len = len(json.dumps(payload.get("content", ""), ensure_ascii=False))
                    if role == "assistant":
                        raw_chars["assistant"] += text_len
                    elif role == "user":
                        raw_chars["user"] += text_len
                    elif role in ("developer", "system"):
                        raw_chars["system"] += text_len
                elif ptype in ("custom_tool_call", "function_call"):
                    call_payload = payload.get("input") or payload.get("arguments") or ""
                    raw_chars["tools"] += len(str(call_payload)) + 64
                elif ptype in ("custom_tool_call_output", "function_call_output"):
                    out_payload = payload.get("output") or ""
                    raw_chars["tools"] += len(str(out_payload)) + 64
                elif ptype == "reasoning":
                    # 仅统计可见 summary/content，剔除 encrypted_content 密文避免思考占比虚高
                    vis_len = 0
                    for field in ("summary", "content"):
                        val = payload.get(field)
                        if val:
                            vis_len += len(json.dumps(val, ensure_ascii=False))
                    raw_chars["reasoning"] += vis_len

        for ln in reversed(lines):
            if not ln.startswith("{"):
                continue
            try:
                ev = json.loads(ln)
            except Exception:
                continue
            payload = ev.get("payload") or {}
            if not isinstance(payload, dict):
                continue
            ptype = payload.get("type")

            if last_usage is None and ptype == "token_count":
                info = payload.get("info") or {}
                usage = info.get("last_token_usage") or info.get("total_token_usage")
                if isinstance(usage, dict):
                    last_usage = usage
                    last_usage_ts = parse_iso_ts(ev.get("timestamp", ""))
                    # 优先采用 models_cache.json 标称 context_window（如 272k / 500k），若未提供再回退 rollout 的 model_context_window
                    if not fallback_context_window:
                        cw = info.get("model_context_window")
                        if isinstance(cw, (int, float)) and cw > 0:
                            model_ctx_window = int(cw)
            elif last_usage is not None and turn_start_ts is None:
                if ptype in ("user_message", "turn_started", "task_started"):
                    turn_start_ts = parse_iso_ts(ev.get("timestamp", ""))
                    break

        if last_usage:
            in_tok = int(last_usage.get("input_tokens") or 0)
            cache_tok = int(last_usage.get("cached_input_tokens") or 0)
            out_tok = int(last_usage.get("output_tokens") or 0)
            reason_tok = int(last_usage.get("reasoning_output_tokens") or 0)
            total_out = out_tok + reason_tok

            dur_s = 0.0
            if last_usage_ts and turn_start_ts and last_usage_ts > turn_start_ts:
                dur_s = round(max(0.1, min(3600.0, last_usage_ts - turn_start_ts)), 1)

            tps = round(total_out / dur_s, 1) if (dur_s > 0 and total_out > 0) else 0.0
            ctx_pct = min(100.0, round((in_tok / model_ctx_window) * 100.0, 1)) if model_ctx_window > 0 else 0.0
            cache_pct = int(round((cache_tok / in_tok) * 100.0)) if in_tok > 0 else 0

            # 将真实 input_tokens 按 rollout 实际角色占比归一化拆解
            total_chars = sum(raw_chars.values())
            if total_chars > 0 and in_tok > 0:
                breakdown = {
                    k: int(round(in_tok * (v / total_chars))) for k, v in raw_chars.items()
                }
            else:
                breakdown = {
                    "assistant": out_tok,
                    "tools": 0,
                    "user": max(0, in_tok - cache_tok),
                    "system": cache_tok,
                    "reasoning": reason_tok,
                }

            result.update(
                {
                    "duration_s": dur_s,
                    "tokens_per_sec": tps,
                    "input_tokens": in_tok,
                    "cached_input_tokens": cache_tok,
                    "cache_hit_percent": cache_pct,
                    "output_tokens": out_tok,
                    "reasoning_output_tokens": reason_tok,
                    "context_window": model_ctx_window,
                    "context_percent": ctx_pct,
                    "breakdown": breakdown,
                }
            )
    except Exception:
        pass

    return result


def main() -> int:
    codex_home = get_codex_home()
    forced_thread = None
    ui_title = None
    is_new_chat = False

    args = sys.argv[1:]
    i = 0
    while i < len(args):
        if args[i] == "--thread" and i + 1 < len(args):
            forced_thread = args[i + 1].strip()
            i += 2
        elif args[i] == "--title" and i + 1 < len(args):
            ui_title = args[i + 1].strip()
            i += 2
        elif args[i] == "--new-chat":
            is_new_chat = True
            i += 1
        else:
            i += 1

    out_dir = os.path.join(codex_home, "auto-router")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "active-thread-state.json")
    tmp_path = out_path + ".tmp"

    if is_new_chat:
        # 新建空白对话（尚未发送消息）：上下文归零，避免残留上一个旧对话的占用百分比
        windows = load_context_windows(codex_home)
        default_model = "gpt-6.3-astra"
        default_effort = "medium"
        cfg_toml = os.path.join(codex_home, "config.toml")
        if os.path.exists(cfg_toml):
            try:
                txt = open(cfg_toml, "r", encoding="utf-8", errors="ignore").read()
                head = txt.split("\n[")[0]
                for ln in head.splitlines():
                    s = ln.strip()
                    if s.startswith("model") and "=" in s and not s.startswith("model_"):
                        default_model = s.split("=", 1)[1].strip().strip('"').strip("'")
                    elif s.startswith("model_reasoning_effort") and "=" in s:
                        default_effort = s.split("=", 1)[1].strip().strip('"').strip("'")
            except Exception:
                pass
        ctx_window = windows.get(default_model, 272000)
        state = {
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "source": "new_chat",
            "running_count": 0,
            "thread_id": "",
            "thread_title": "新对话（尚未开始）",
            "ui_title_matched": "",
            "model": default_model,
            "reasoning_effort": default_effort,
            "tier": "new-chat",
            "reason": "当前会话: 新对话（尚未发送消息）",
            "telemetry": {
                "duration_s": 0.0,
                "tokens_per_sec": 0.0,
                "input_tokens": 0,
                "cached_input_tokens": 0,
                "cache_hit_percent": 0,
                "output_tokens": 0,
                "reasoning_output_tokens": 0,
                "context_window": ctx_window,
                "context_percent": 0.0,
                "breakdown": {
                    "assistant": 0,
                    "tools": 0,
                    "user": 0,
                    "system": 0,
                    "reasoning": 0,
                },
            },
        }
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, out_path)
        return 0

    thread = find_thread(codex_home, thread_id=forced_thread, ui_title=ui_title)
    if not thread:
        return 0

    windows = load_context_windows(codex_home)
    ctx_window = windows.get(thread["model"], 272000)
    telemetry = parse_rollout_telemetry(thread["rollout_path"], ctx_window)

    state = {
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "source": "codex_thread",
        "running_count": 0,
        "thread_id": thread["id"],
        "thread_title": thread["title"],
        "ui_title_matched": ui_title or "",
        "model": thread["model"] or "codex",
        "reasoning_effort": thread["reasoning_effort"] or "medium",
        "tier": "session",
        "reason": f"当前会话: {thread['title']}" if thread["title"] else "",
        "telemetry": telemetry,
    }

    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, out_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
