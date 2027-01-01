// window.desktop 的 Tauri 实现：一条到 host 的本地 WebSocket 承载全部 call / event / terminal。
// 与 OCD electron/preload.cjs 的 API 形状逐一对应；差异点在各处注释标注。
// 协议见 docs/protocols/desktop-actions.md。
import { convertFileSrc } from "@tauri-apps/api/core";
import { createPendingMap, decodeFrames, encodeFrame } from "./frame-protocol.js";

const eventListeners = new Set();
const terminalListeners = new Set();

async function connect() {
  const tauri = globalThis.__TAURI__;
  if (!tauri?.core?.invoke) throw new Error("XBuild desktop bridge: Tauri runtime is not available");
  let info;
  for (let attempt = 0; !info; attempt += 1) {
    try { info = await tauri.core.invoke("host_info"); }
    catch (error) {
      if (attempt >= 59) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const { port, token } = info;
  const url = new URL(`ws://127.0.0.1:${port}`);
  url.searchParams.set("token", token);
  const socket = new WebSocket(url);
  const pending = createPendingMap();
  let nextId = 1;
  await new Promise((resolve, reject) => {
    socket.onopen = () => {
      activeSocket = socket;
      socket.send(encodeFrame({ type: "hello", token }));
      resolve();
    };
    socket.onerror = () => reject(new Error("XBuild desktop bridge: websocket connection failed"));
  });
  socket.onmessage = (event) => {
    for (const frame of decodeFrames(event.data)) {
      if (frame.event !== undefined) {
        for (const listener of eventListeners) listener(frame.event);
      } else if (frame.terminalEvent !== undefined) {
        for (const listener of terminalListeners) listener(frame.terminalEvent);
      } else {
        pending.settle(frame);
      }
    }
  };
  socket.onclose = () => {
    pending.rejectAll(new Error("XBuild desktop bridge: host disconnected"));
    // 只有当前活动连接断开才重置；避免旧 socket 的迟到 close 把新连接清掉。
    if (activeSocket === socket) {
      activeSocket = null;
      resetConnection(new Error("XBuild desktop bridge: host disconnected"));
      scheduleReconnect();
    }
  };
  return {
    call(action, params) {
      const id = nextId++;
      socket.send(encodeFrame({ id, action, params }));
      return pending.add(id);
    },
    fireAndForget(action, params) {
      socket.send(encodeFrame({ id: 0, action, params }));
    },
  };
}

// 连接在模块加载时立即建立一次。失败不产生未处理拒绝：记录错误，由 call() 在使用时抛出，
// 同时按固定间隔自动重连（首次失败不再永久不可用）。
let connectionPromise = null;
let connectionError = null;
let activeSocket = null;
let retryTimer = null;
const RETRY_DELAY_MS = 1000;

function scheduleReconnect() {
  if (retryTimer) return;
  // 没有 Tauri 运行时（纯浏览器/测试环境）时不要空转重试。
  if (!globalThis.__TAURI__?.core?.invoke) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connectOnce();
  }, RETRY_DELAY_MS);
}

function resetConnection(error = null) {
  connectionPromise = null;
  connectionError = error;
}

function connectOnce() {
  if (connectionPromise) return connectionPromise;
  connectionPromise = connect().then((connection) => {
    connectionError = null;
    return connection;
  }).catch((error) => {
    console.error("[xbuild] desktop bridge unavailable:", error.message);
    connectionPromise = null; // 失败不缓存，下一次调用或定时器会重试
    connectionError = error;
    scheduleReconnect();
    return null;
  });
  return connectionPromise;
}

async function getConnection() {
  const connection = await connectOnce();
  if (connection) return connection;
  throw connectionError ?? new Error("XBuild desktop bridge: not connected");
}

const hostCall = (action, params) => getConnection().then((c) => c.call(action, params));

// Electron 主进程的 folder 动作：没有给 path 时由壳弹出系统目录选择框（Tauri dialog 插件），
// 选中的路径交给 host 校验 realpath / 持久化 cwd 后返回。
async function chooseFolder(params = {}) {
  if (typeof params?.path === "string" && params.path !== "") return hostCall("folder", params);
  const tauri = globalThis.__TAURI__;
  if (!tauri?.core?.invoke) throw new Error("XBuild desktop bridge: Tauri runtime is not available");
  const picked = await tauri.core.invoke("plugin:dialog|open", {
    options: { directory: true, multiple: false, title: params?.additional ? "Add a folder" : "Choose a folder" },
  });
  const selected = Array.isArray(picked) ? picked[0] : picked;
  if (typeof selected !== "string" || selected === "") return null;
  return hostCall("folder", { ...params, path: selected });
}

// 规范化 POSIX / Windows 路径：去掉尾部与重复分隔符，消解 "." / ".."。
function normalizePath(input) {
  if (typeof input !== "string" || input === "") return null;
  const sep = input.includes("\\") ? "\\" : "/";
  const drive = /^[A-Za-z]:/.exec(input)?.[0] ?? "";
  const rest = drive ? input.slice(drive.length) : input;
  const absolute = rest.startsWith("/") || rest.startsWith("\\");
  const parts = [];
  for (const segment of rest.split(/[\\/]/)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(segment);
  }
  const prefix = drive ? drive + (absolute ? sep : "") : (absolute ? sep : "");
  const value = parts.length ? prefix + parts.join(sep) : (prefix || ".");
  return { value, sep };
}

// Electron 主进程 File › Open File… (⌘O)：由壳弹出系统文件选择框，返回
// { path, folder, inside } —— folder 是文件所在目录，inside 表示是否落在指定目录内。
async function chooseFile(params = {}) {
  const tauri = globalThis.__TAURI__;
  if (!tauri?.core?.invoke) throw new Error("XBuild desktop bridge: Tauri runtime is not available");
  const picked = await tauri.core.invoke("plugin:dialog|open", {
    options: { directory: false, multiple: false, title: "Open File" },
  });
  const selected = Array.isArray(picked) ? picked[0] : picked;
  if (typeof selected !== "string" || selected === "") return null;
  const sep = selected.includes("\\") ? "\\" : "/";
  const slash = selected.lastIndexOf(sep);
  let folderRaw;
  if (slash < 0) folderRaw = selected;
  else if (slash === 0) folderRaw = selected[0];
  else if (slash === 2 && /^[A-Za-z]:/.test(selected)) folderRaw = selected.slice(0, 3);
  else folderRaw = selected.slice(0, slash);
  const folder = normalizePath(folderRaw)?.value ?? "";
  // 两侧都规范化后按路径分段比较：既消除尾部斜杠/相对段差异，也不会把 /a/foo 误判为在 /a/fo 内。
  const base = normalizePath(params?.inside);
  const dir = normalizePath(folder);
  let inside = false;
  if (base && dir && base.sep === dir.sep) {
    if (dir.value === base.value) inside = true;
    else if (dir.value.startsWith(base.value.endsWith(base.sep) ? base.value : base.value + base.sep)) inside = true;
  }
  return { path: selected, folder, inside };
}

const call = (action, params) => (action === "folder" ? chooseFolder(params) : action === "open-file-dialog" ? chooseFile(params) : hostCall(action, params));
const fireAndForget = (action, params) => {
  getConnection()
    .then((c) => c.fireAndForget(action, params))
    .catch(() => {});
};

window.desktop = {
  call,
  getDefaultBrowserName: () => call("default-browser-name").catch(() => null),
  // 差异 1：无同步首帧桥（OCD 用 ipcRenderer.sendSync）。null 让渲染层走 media-query 兜底，
  // 与 OCD preload 注释里的失败约定一致。
  appearance: null,
  setFileEditDirty: (paths) => fireAndForget("file-edit-dirty", { paths }),
  onFileAutosaveFlush: (handler) => {
    const listener = (event) => {
      if (event?.type !== "file-autosave-flush") return;
      Promise.resolve()
        .then(() => handler(event.token))
        .finally(() => fireAndForget("file-autosave-flushed", { token: event.token }))
        .catch(() => {});
    };
    eventListeners.add(listener);
    return () => eventListeners.delete(listener);
  },
  // 差异 3：Tauri 拖放事件的路径由 Rust 侧接线后提供；当前返回空串（拖放附件受限，M1 已知限制）。
  pathForFile: (file) => file?.path ?? "",
  // 差异 2：本地媒体走 Tauri asset 协议（同步构造 URL），对应 OCD 的 claude-media://。
  mediaUrl: (filePath) => (typeof filePath === "string" && filePath !== "" ? convertFileSrc(filePath) : null),
  onEvent: (handler) => {
    eventListeners.add(handler);
    return () => eventListeners.delete(handler);
  },
  terminal: {
    call: (op, params) => call(`terminal:${String(op)}`, params ?? {}),
    write: (id, data) => {
      if (typeof id === "string" && typeof data === "string") fireAndForget("terminal:write", { id, data });
    },
    onEvent: (handler) => {
      terminalListeners.add(handler);
      return () => terminalListeners.delete(handler);
    },
  },
};
window.desktopBootFeatures = { chatIn3p: { status: "supported" } };

// 启动即连接（Tauri 壳把 host_info 准备好之前，invoke 会等壳就绪）。
connectOnce();
