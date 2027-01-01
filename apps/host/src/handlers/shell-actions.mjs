// Shell 侧原生能力（原 Electron 主进程负责，Tauri 迁移时漏接的动作）：
// 外部链接/文件管理器/终端打开、会话内文件读写、小型读取动作。
// Linux 用 xdg-open / 系统终端，macOS 用 /usr/bin/open，跨平台统一在这里收敛。
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { readFile, writeFile, stat, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { firstBinary } from "./bin-lookup.mjs";

const exec = promisify(execFile);
const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2MB 以上的文本不内联进渲染层
// 通过系统 opener 打开本地路径时，禁止会触发执行的类型（.desktop 在部分桌面环境
// 会被 xdg-open 直接执行；脚本/可执行包同理）。这些文件应走 open-in-editor / reveal。
const BLOCKED_OPEN_EXT = /\.(desktop|appimage|run|sh|bash|zsh|ksh|exe|msi|bat|cmd|com|scr|jar|py|rb|pl|js|mjs|cjs|ts|vbs|ps1)$/i;

const isDirectory = async (p) => typeof p === "string" && path.isAbsolute(p) &&
  !!(await stat(p).catch(() => null))?.isDirectory();
const exists = async (p) => typeof p === "string" && path.isAbsolute(p) && !!(await stat(p).catch(() => null));
const hashText = (text) => createHash("sha256").update(text).digest("hex");
const isInside = (root, p) => p === root || p.startsWith(root + path.sep);

const TERMINALS = [
  "x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal",
  "tilix", "mate-terminal", "kitty", "alacritty", "wezterm", "xterm",
];

export function createShellHandlers({ settings, coreManager }) {
  const opener = async (target) => {
    if (process.platform === "darwin") return exec("/usr/bin/open", [target], { timeout: 5000 });
    const bin = await firstBinary(["xdg-open", "gio", "nautilus", "thunar", "dolphin"]);
    if (!bin) throw new Error("找不到系统文件/链接打开器（xdg-open）");
    return exec(bin, [target], { timeout: 5000 });
  };

  // 在文件管理器中显示目录或文件（Linux 显示所在目录，macOS 用 open -R 直接选中）
  const revealPath = async (target) => {
    if (!(await exists(target))) throw new Error("路径不存在");
    const resolved = await realpath(target);
    if (process.platform === "darwin") return exec("/usr/bin/open", ["-R", resolved], { timeout: 5000 });
    const isDir = (await stat(resolved)).isDirectory();
    const bin = await firstBinary(["xdg-open", "gio", "nautilus", "thunar", "dolphin"]);
    if (!bin) throw new Error("找不到系统文件管理器（xdg-open）");
    return exec(bin, [isDir ? resolved : path.dirname(resolved)], { timeout: 5000 });
  };

  // 解析 cwd + relative，防止路径逃逸。
  // 词法检查之外还要沿最长已存在路径做 realpath：cwd 内的符号链接可能指向 root 之外，
  // 若只做字符串前缀判断，读写会经符号链接落到任意文件上。
  const resolveInRoot = async (cwd, relative) => {
    if (typeof cwd !== "string" || !path.isAbsolute(cwd) || typeof relative !== "string") return null;
    const root = await realpath(cwd).catch(() => null);
    if (!root) return null;
    const target = path.resolve(root, relative);
    if (!isInside(root, target)) return null;
    let cursor = target;
    const missing = [];
    while (true) {
      const real = await realpath(cursor).catch(() => null);
      if (real) {
        if (!isInside(root, real)) return null;
        return missing.length ? path.join(real, ...missing.reverse()) : real;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  };

  return {
    // 外部链接/文件：仅放行 http(s)/mailto，以及真实存在、非可执行类型、且 realpath 后
    // 仍非危险类型的本地绝对路径。
    async external({ url } = {}) {
      if (typeof url !== "string" || !url.trim()) throw new Error("无效的链接");
      const value = url.trim();
      if (/^(https?|mailto):/i.test(value)) return opener(value);
      if (path.isAbsolute(value)) {
        const info = await stat(value).catch(() => null);
        if (!info || (!info.isFile() && !info.isDirectory())) throw new Error("路径不存在");
        const real = await realpath(value).catch(() => null);
        if (!real || BLOCKED_OPEN_EXT.test(real)) throw new Error("不能通过外部打开此类型的文件");
        return opener(real);
      }
      throw new Error("不支持的链接协议");
    },
    async "reveal-folder"({ cwd, path: target } = {}) {
      const dir = target ?? cwd;
      if (!await isDirectory(dir)) throw new Error("文件夹不存在");
      return revealPath(dir);
    },
    async "reveal-tool-file"({ path: target } = {}) { return revealPath(target); },
    async "reveal-config-file"({ path: target } = {}) { return revealPath(target); },
    async "reveal-item"({ path: target } = {}) { return revealPath(target); },
    "reveal-settings": ({ target } = {}) => revealPath(target),
    async "file:reveal-session"({ cwd, path: target } = {}) {
      if (typeof target !== "string" || !target) throw new Error("无效的文件路径");
      const resolved = path.isAbsolute(target) ? target : await resolveInRoot(cwd, target);
      if (!resolved) throw new Error("无效的文件路径");
      return revealPath(resolved);
    },
    async "file:folder-offer"({ cwd, path: target } = {}) {
      const resolved = typeof target === "string" && path.isAbsolute(target)
        ? target
        : typeof target === "string" ? await resolveInRoot(cwd, target) : null;
      return revealPath(resolved ? path.dirname(resolved) : cwd);
    },
    async "open-terminal"({ cwd } = {}) {
      const dir = await isDirectory(cwd) ? cwd : homedir();
      if (process.platform === "darwin") return exec("/usr/bin/open", ["-a", "Terminal", dir], { timeout: 5000 });
      const bin = await firstBinary(TERMINALS);
      if (!bin) throw new Error("找不到可用的系统终端模拟器");
      const name = path.basename(bin);
      const args = ["gnome-terminal", "xfce4-terminal", "mate-terminal", "tilix"].includes(name)
        ? ["--working-directory", dir] : [dir];
      try { return await exec(bin, args, { timeout: 5000 }); }
      catch {
        // gnome-terminal 等在无 D-Bus 环境下会失败，回退到 xterm
        if (name !== "xterm") {
          const fallback = await firstBinary(["xterm", "x-terminal-emulator"]);
          if (fallback) return exec(fallback, ["-e", `cd '${dir.replace(/'/g, "'\\''")}' && exec $SHELL`], { timeout: 5000 });
        }
        throw new Error("启动终端失败");
      }
    },
    // 信任项目：记录到 settings，避免前端卡在信任提示
    async "codex-trust-project"({ cwd } = {}) {
      if (!await isDirectory(cwd)) throw new Error("项目目录不存在");
      await settings.update(data => ({ ...data, trustedProjects: [...new Set([...(Array.isArray(data.trustedProjects) ? data.trustedProjects : []), cwd])] }));
      return { ok: true };
    },
    "keep-awake-read": () => ({ enabled: false, hasKey: false }),
    // 首次启动环境检查（原 macOS 壳 setup-requirements）：返回 node/git 状态。
    // Linux 下 Node 由应用内置 runtime 提供（host 本身就跑在其上），git 走 PATH。
    async setup({ op } = {}) {
      const gitBin = await firstBinary(["git"]);
      let gitVersion = "";
      if (gitBin) {
        const out = await exec(gitBin, ["--version"], { timeout: 3000 }).catch(() => null);
        gitVersion = String(out?.stdout ?? "").trim();
      }
      const nodeVersion = process.version;
      const parts = nodeVersion.replace(/^v/, "").split(".").map(Number);
      const minorOk = parts[0] > 22 || (parts[0] === 22 && (parts[1] ?? 0) >= 19);
      // install-node / install-git 在 Linux 下无可自动触发的安装器，直接回报当前状态
      void op;
      return {
        node: { ok: minorOk, version: nodeVersion, minimum: "22.19" },
        git: { ok: !!gitBin, ...(gitVersion ? { version: gitVersion } : {}) },
      };
    },
    "chat-tools": () => settings.readSync()?.chatTools ?? {},
    "local-projects": () => settings.readSync()?.localProjects ?? [],
    "resume-add": () => ({ ok: true, added: false }),
    async "dismiss-recent-folder"({ path: dir } = {}) {
      if (typeof dir !== "string") return {};
      const { dismissedRecentFolders } = await settings.update(data =>
        ({ ...data, dismissedRecentFolders: { ...(data.dismissedRecentFolders ?? {}), [dir]: Date.now() } }));
      return dismissedRecentFolders;
    },
    async "forget-sessions"({ threadIds } = {}) {
      const ids = Array.isArray(threadIds) ? threadIds.filter(id => typeof id === "string") : [];
      await settings.update(data => {
        const metadata = { ...(data.sessionMetadata ?? {}) };
        for (const id of ids) delete metadata[id];
        return { ...data, sessionMetadata: metadata,
          pinnedOrder: (data.pinnedOrder ?? []).filter(id => !ids.includes(id)),
          projectOrder: (data.projectOrder ?? []).filter(id => !ids.includes(id)) };
      });
      return { removed: ids };
    },
    async "thread-search"({ searchTerm } = {}) {
      const term = typeof searchTerm === "string" ? searchTerm.trim().slice(0, 200) : "";
      if (!term || !coreManager) return { data: [] };
      const result = await coreManager.request("thread/list", { searchTerm: term, limit: 50 }, 15000);
      return { data: (Array.isArray(result?.data) ? result.data : []).map(thread => ({ id: thread.id })) };
    },
    async "context-usage"({ threadId } = {}) {
      if (!coreManager || typeof threadId !== "string") return null;
      return coreManager.request("account/usage/read", { threadId }, 15000).catch(() => null);
    },
    // 会话内文件读取：返回 {text, size, encoding} 或 {unavailable, size?, creatable?}
    async "file"({ cwd, relative, force } = {}) {
      const target = await resolveInRoot(cwd, relative);
      if (!target) return { unavailable: "outside_root" };
      const info = await stat(target).catch(() => null);
      if (!info) {
        const parent = await isDirectory(path.dirname(target));
        return { unavailable: "missing", creatable: parent };
      }
      if (info.isDirectory()) return { unavailable: "is_directory", size: info.size };
      if (!force && info.size > MAX_TEXT_BYTES) return { unavailable: "too_large", size: info.size };
      const buf = await readFile(target).catch(() => null);
      if (!buf) return { unavailable: "read_error", size: info.size };
      if (!force && buf.includes(0)) return { unavailable: "binary", size: info.size };
      return { text: buf.toString("utf8"), size: info.size, encoding: "utf-8" };
    },
    async "file:edit-read"({ cwd, relative } = {}) {
      const target = await resolveInRoot(cwd, relative);
      if (!target) return null;
      const info = await stat(target).catch(() => null);
      if (!info || !info.isFile() || info.size > MAX_TEXT_BYTES) return null;
      const buf = await readFile(target).catch(() => null);
      if (!buf || buf.includes(0)) return null;
      const text = buf.toString("utf8");
      return { text, hash: hashText(text) };
    },
    // 文件保存：expectedHash 非空时做乐观并发校验，冲突返回 {status:"conflict", hash}。
    // 写入走同目录临时文件 + rename，避免中途崩溃/断电把原文件截断成半截。
    async "file:save"({ cwd, relative, text, expectedHash } = {}) {
      const target = await resolveInRoot(cwd, relative);
      if (!target) throw new Error("无效的文件路径");
      if (typeof text !== "string") throw new Error("无效的文件内容");
      const current = await readFile(target, "utf8").catch(() => null);
      if (expectedHash != null && current != null && hashText(current) !== expectedHash) {
        return { status: "conflict", hash: hashText(current) };
      }
      const temp = path.join(path.dirname(target), `.${path.basename(target)}.xbuild-${randomUUID().slice(0, 8)}.tmp`);
      try {
        await writeFile(temp, text, "utf8");
        await rename(temp, target);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
      return { status: "saved", hash: hashText(text) };
    },
  };
}
