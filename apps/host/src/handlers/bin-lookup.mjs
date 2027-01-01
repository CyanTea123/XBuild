// PATH 可执行文件查找：直接扫描 PATH 目录并检查 X_OK，替代每次探测都 spawn
// `sh -c "command -v ..."`（一次 external/reveal/open-terminal 会多起 1~3 个 shell）。
import { access, constants, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const CACHE_TTL_MS = 30_000;
const cache = new Map(); // bin -> { at, found }

// 桌面启动器/Flatpak 下 PATH 往往不含用户级 bin 目录，补上常见位置。
const EXTRA_DIRS = () => [
  path.join(homedir(), ".local", "bin"),
  path.join(homedir(), "bin"),
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/snap/bin",
];

async function search(bin) {
  const dirs = new Set((process.env.PATH ?? "").split(path.delimiter).filter(Boolean));
  for (const dir of EXTRA_DIRS()) dirs.add(dir);
  for (const dir of dirs) {
    const candidate = path.join(dir, bin);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {}
  }
  return null;
}

/** 返回可执行文件绝对路径，或 null。仅接受纯命令名，不接受带路径分隔符的输入。 */
export async function findBinary(bin) {
  if (typeof bin !== "string" || !bin || bin.includes("/") || bin.includes("\\") || /\s/.test(bin)) return null;
  const cached = cache.get(bin);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.found;
  const found = await search(bin);
  cache.set(bin, { at: Date.now(), found });
  return found;
}

/** 按顺序返回第一个存在的可执行文件绝对路径，或 null。 */
export async function firstBinary(candidates) {
  for (const bin of candidates) {
    const found = await findBinary(bin);
    if (found) return found;
  }
  return null;
}
