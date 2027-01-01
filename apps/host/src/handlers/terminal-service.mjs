// 内置终端面板服务（原 Electron 主进程 terminal-service.cjs 的 M1 子集）。
// 每个标签页 spawn 一个 python3 terminal-pty.py 宿主，通过 JSON-lines 中继 PTY 字节流，
// 再以 terminalEvent 广播给渲染层。动作名形如 terminal:<op>。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PY = fileURLToPath(new URL("../terminal-pty.py", import.meta.url));
const MAX_BUFFER = 2 * 1024 * 1024;
const KILL_GRACE_MS = 1000;

// 供 host 在退出时清理全部终端标签（symbol 键不会被 dispatcher 当成动作名）。
export const SHUTDOWN = Symbol("xbuild.terminals.shutdown");

const ownerKey = (sessionId, homeWorkspace) => sessionId ? sessionId : homeWorkspace ? `home:${homeWorkspace}` : null;

export function createTerminalHandlers({ broadcastTerminal }) {
  const tabs = new Map(); // id -> tab
  const emit = (event) => broadcastTerminal?.(event);

  const infoOf = (tab) => ({
    id: tab.id, owner: tab.owner, sessionId: tab.sessionId, homeWorkspace: tab.homeWorkspace,
    title: tab.title, cwd: tab.cwd, status: tab.status, generation: tab.generation,
    cols: tab.cols, rows: tab.rows, shellIntegration: false, busy: false,
    startedAt: tab.startedAt, ...(tab.exitCode != null ? { exitCode: tab.exitCode } : {}),
  });
  const state = (tab) => emit({ kind: "state", info: infoOf(tab) });

  // 输出缓冲按块累积，避免每个 data 事件都做一次 2MB 字符串拼接（O(N)）。
  const appendOutput = (tab, data) => {
    tab.chunks.push(data);
    tab.chunkBytes += data.length;
    while (tab.chunkBytes > MAX_BUFFER && tab.chunks.length > 1) {
      tab.chunkBytes -= tab.chunks.shift().length;
    }
    tab.outputDirty = true;
  };
  const outputOf = (tab) => {
    if (tab.outputDirty) {
      tab.output = tab.chunks.join("").slice(-MAX_BUFFER);
      tab.outputDirty = false;
    }
    return tab.output;
  };

  // 子进程以 start_new_session=True 启动，pid 即进程组 id；直接对进程组发信号，
  // 即使 Python 宿主来不及处理 kill 命令，也不会留下孤儿 shell。
  const signalGroup = (tab, signal) => {
    const pgid = tab.childPid;
    if (!Number.isInteger(pgid) || pgid <= 1) return;
    try { process.kill(-pgid, signal); } catch {}
  };

  const settleWaiters = (tab, result) => {
    for (const resolve of tab.waiters) resolve(result);
    tab.waiters = [];
  };

  const startTab = ({ sessionId, homeWorkspace, cols, rows, cwd, command }) => {
    const owner = ownerKey(sessionId, homeWorkspace);
    const dir = typeof cwd === "string" && cwd ? cwd : homedir();
    const tab = {
      id: `term_${randomUUID().slice(0, 12)}`, owner, sessionId: sessionId ?? null, homeWorkspace: homeWorkspace ?? null,
      title: command ? String(command).slice(0, 80) : "Shell", cwd: dir,
      status: "starting", generation: 1, cols: Math.max(1, Math.min(500, Number(cols) || 80)),
      rows: Math.max(1, Math.min(500, Number(rows) || 24)), startedAt: Date.now(), exitCode: null,
      output: "", chunks: [], chunkBytes: 0, outputDirty: false, end: 0,
      proc: null, childPid: null, waiters: [], alive: true,
    };
    tabs.set(tab.id, tab);
    try {
      const proc = spawn("python3", [PY], { stdio: ["pipe", "pipe", "pipe"] });
      tab.proc = proc;
      let buf = "";
      proc.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.op === "ready") {
            if (Number.isInteger(msg.pid) && msg.pid > 1) tab.childPid = msg.pid;
            tab.status = "running"; state(tab);
          } else if (msg.op === "data") {
            const data = msg.data;
            appendOutput(tab, data);
            tab.end += data.length;
            emit({ kind: "data", id: tab.id, data, end: tab.end });
          } else if (msg.op === "exit") {
            tab.status = "exited"; tab.exitCode = Number.isInteger(msg.status) ? msg.status : null;
            tab.alive = false;
            // 子进程组已结束：清掉 pgid，避免日后 PID 复用后 closeTab 误伤无关进程组。
            tab.childPid = null;
            state(tab);
            settleWaiters(tab, { output: outputOf(tab), exitCode: tab.exitCode });
          }
        }
      });
      proc.stderr.on("data", () => {});
      proc.on("error", (err) => {
        tab.status = "exited"; tab.exitCode = -1; tab.alive = false; tab.childPid = null; state(tab);
        settleWaiters(tab, { output: outputOf(tab), exitCode: -1, error: err.message });
      });
      proc.on("close", () => {
        tab.childPid = null;
        if (tab.alive) {
          tab.alive = false; tab.status = "exited"; tab.exitCode ??= null; state(tab);
          settleWaiters(tab, { output: outputOf(tab), exitCode: tab.exitCode });
        }
      });
      const send = (obj) => { if (proc.stdin.writable) proc.stdin.write(JSON.stringify(obj) + "\n"); };
      send({ op: "start", cols: tab.cols, rows: tab.rows, cwd: dir, ...(command ? { command } : {}) });
      return tab;
    } catch (err) {
      tab.status = "exited"; tab.exitCode = -1; tab.alive = false;
      return tab;
    }
  };

  const closeTab = (tab, reason = "closed") => {
    if (!tab.alive && !tabs.has(tab.id)) return;
    tab.alive = false;
    tabs.delete(tab.id);
    // 1) 让 Python 宿主按协议 kill 进程组；2) Node 侧直接对进程组补发 SIGHUP，双保险；
    // 3) 关闭宿主 stdin 触发其退出；4) 超时未退再 SIGKILL。
    const proc = tab.proc;
    try { proc?.stdin?.write(JSON.stringify({ op: "kill" }) + "\n"); } catch {}
    signalGroup(tab, "SIGHUP");
    try { proc?.stdin?.end(); } catch {}
    if (proc && proc.exitCode == null && !proc.killed) {
      const escalate = setTimeout(() => {
        signalGroup(tab, "SIGKILL");
        try { proc.kill("SIGKILL"); } catch {}
      }, KILL_GRACE_MS);
      escalate.unref?.();
      proc.once("close", () => clearTimeout(escalate));
    }
    emit({ kind: "removed", id: tab.id, owner: tab.owner, reason });
    settleWaiters(tab, { output: outputOf(tab), exitCode: tab.exitCode, closed: true });
  };

  const list = (owner) => [...tabs.values()].filter(tab => tab.owner === owner).map(infoOf);

  return {
    [SHUTDOWN]() {
      for (const tab of [...tabs.values()]) closeTab(tab, "shutdown");
    },
    async "terminal:hello"() {
      return { backend: "pty", shell: process.env.SHELL || "/bin/sh", platform: process.platform };
    },
    "terminal:list"({ sessionId, homeWorkspace } = {}) {
      return list(ownerKey(sessionId, homeWorkspace));
    },
    "terminal:create"({ sessionId, homeWorkspace, cols, rows, cwd } = {}) {
      return infoOf(startTab({ sessionId, homeWorkspace, cols, rows, cwd }));
    },
    "terminal:run"({ sessionId, command } = {}) {
      return infoOf(startTab({ sessionId, command }));
    },
    "terminal:wait"({ id, timeoutMs } = {}) {
      const tab = tabs.get(id);
      if (!tab) return { closed: true };
      if (tab.status === "exited") return { output: outputOf(tab), exitCode: tab.exitCode };
      const timeout = Math.max(1000, Math.min(Number(timeoutMs) || 120000, 30 * 60 * 1000));
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          tab.waiters = tab.waiters.filter(fn => fn !== done);
          resolve({ running: true, output: outputOf(tab) });
        }, timeout);
        const done = (result) => { clearTimeout(timer); resolve(result); };
        tab.waiters.push(done);
      });
    },
    "terminal:adopt"({ sessionId, homeWorkspace } = {}) {
      const from = ownerKey(null, homeWorkspace);
      const to = ownerKey(sessionId, null);
      if (!from || !to || from === to) return [];
      const moved = [];
      for (const tab of tabs.values()) {
        if (tab.owner !== from) continue;
        tab.owner = to; tab.sessionId = sessionId; tab.homeWorkspace = null;
        moved.push(infoOf(tab));
        state(tab);
        emit({ kind: "removed", id: tab.id, owner: from, reason: "moved" });
      }
      return moved;
    },
    "terminal:close"({ id } = {}) {
      const tab = tabs.get(id);
      if (tab) closeTab(tab);
      return { ok: true };
    },
    "terminal:rename"({ id, title } = {}) {
      const tab = tabs.get(id);
      if (!tab) return null;
      if (typeof title === "string") tab.title = title.slice(0, 80);
      state(tab);
      return infoOf(tab);
    },
    "terminal:restart"({ id } = {}) {
      const tab = tabs.get(id);
      if (!tab) return null;
      const { sessionId, homeWorkspace, cols, rows, cwd } = tab;
      closeTab(tab, "restarted");
      return infoOf(startTab({ sessionId, homeWorkspace, cols, rows, cwd }));
    },
    "terminal:resize"({ id, cols, rows } = {}) {
      const tab = tabs.get(id);
      if (!tab) return null;
      tab.cols = Math.max(1, Math.min(500, Number(cols) || tab.cols));
      tab.rows = Math.max(1, Math.min(500, Number(rows) || tab.rows));
      try { tab.proc?.stdin?.write(JSON.stringify({ op: "resize", cols: tab.cols, rows: tab.rows }) + "\n"); } catch {}
      return infoOf(tab);
    },
    "terminal:detach"({ id } = {}) {
      const tab = tabs.get(id);
      if (!tab) return null;
      emit({ kind: "removed", id: tab.id, owner: tab.owner, reason: "detached" });
      return infoOf(tab);
    },
    "terminal:paths"({ paths: pathsList } = {}) {
      return (Array.isArray(pathsList) ? pathsList : []).map(p => typeof p === "string" ? path.resolve(p) : null);
    },
    "terminal:clear"({ id } = {}) {
      const tab = tabs.get(id);
      if (!tab) return null;
      tab.output = ""; tab.chunks = []; tab.chunkBytes = 0; tab.outputDirty = false;
      emit({ kind: "cleared", id: tab.id, end: tab.end });
      return { ok: true };
    },
    "terminal:attach"({ id } = {}) {
      const tab = tabs.get(id);
      if (!tab) return null;
      return { output: outputOf(tab), end: tab.end, size: { cols: tab.cols, rows: tab.rows } };
    },
    "terminal:probe"({ sessionId, homeWorkspace } = {}) {
      const items = list(ownerKey(sessionId, homeWorkspace));
      return { live: items.filter(t => t.status === "running").map(t => t.id), busy: [], unknown: [] };
    },
    "terminal:ready"({ id } = {}) {
      const tab = tabs.get(id);
      return { at: tab ? tab.end : 0 };
    },
    "terminal:write"({ id, data } = {}) {
      const tab = tabs.get(id);
      if (tab && typeof data === "string") {
        try { tab.proc?.stdin?.write(JSON.stringify({ op: "write", data }) + "\n"); } catch {}
      }
      return { ok: !!tab };
    },
  };
}
