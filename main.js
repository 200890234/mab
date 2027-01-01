const { app, BaseWindow, BrowserWindow, WebContentsView, Menu, ipcMain, shell, session, dialog, nativeTheme, clipboard, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const https = require('https');
const { pinyin } = require('pinyin-pro');

// Quiet by default: raise Chromium's log level so noisy network-layer errors
// (e.g. proxy SSL "handshake failed; net_error -100") don't flood the terminal.
// Our own console.error/warn (JS layer) are unaffected and still print.
// To restore full Chromium logs for debugging, run:  set MAB_DEBUG=1 ; npm start
if (!process.env.MAB_DEBUG) {
    try { app.commandLine.appendSwitch('log-level', '3'); } catch (e) { }
}

// Fixed userData directory, to avoid Electron deriving the path from package.json name/productName.
// Previously name drift (my_ai_browser / Mervyn's AI Browser) caused sessions.json and login state to be lost on restart.
// MAB_USER_DATA runs a fully isolated instance (sessions, login state, bookmarks, services, caches)
// without touching the real profile — useful for demos, testing or a "guest" profile.
const FIXED_USER_DATA = process.env.MAB_USER_DATA
    ? path.resolve(process.env.MAB_USER_DATA)
    : path.join(os.homedir(), 'AppData', 'Roaming', 'MyAIBrowser');
// An isolated instance (custom data dir) marks its window title with "(Demo)", so launchers and
// scripts can tell it apart from the normal instance running side by side.
const IS_CUSTOM_DATA = !!process.env.MAB_USER_DATA;
try { app.setPath('userData', FIXED_USER_DATA); } catch (e) { console.error('[init] set userData failed:', e); }

// Unified app name (shown in the menu, without a version suffix)
try { app.setName('MAB'); } catch (e) { console.error('[init] set app name failed:', e); }
const APP_FULL_NAME = "Mervyn's AI Browser";
// Optional sponsorship link shown in Help > About (and linked from the README / FUNDING.yml)
const SPONSOR_URL = 'https://afdian.com/a/mervyn';
// Intro video, opened in the system browser (Electron builds lack Widevine, so YouTube cannot
// play reliably in an embedded view)
const VIDEO_URL = 'https://youtu.be/7sUzoNJp2FM';

let sidebarWidth = 220;
const SIDEBAR_MIN_WIDTH = 140;
const SIDEBAR_MAX_WIDTH = 480;

// Proxy config: null means "follow system proxy" (so Clash system-proxy / TUN mode applies).
// Set AI_BROWSER_PROXY to explicit rules (e.g. http://127.0.0.1:7890) to override.
const PROXY_RULES = process.env.AI_BROWSER_PROXY || null;

let mainWindow = null;
let sidebarView = null;
let toolbarView = null;

// Height of our custom web-toolbar row (sits just below the native title/menu bar, on its own row).
const TOOLBAR_H = 30;
// Kept at 0: reserving a visible strip at the right/bottom edge only made the window border
// look thicker without fixing the resize hit-test (see the nudge in the resize handler).
const RESIZE_GUTTER = 0;


/** @type {Map<string, {view: WebContentsView, toolKey: string, name: string, partition: string}>} */
let views = new Map();
let currentViewKey = null;
let seqCounter = 0;

// Toolbar bookmarks ("favorites"): persistent shortcuts shown in the top toolbar row, e.g.
// daily check-in sites. A bookmark is NOT a tab — clicking one opens (or focuses) a tab backed
// by a dedicated `bookmark_<id>` partition, so its login state survives closing the tab.
let bookmarks = [];          // [{ id: 'bm-N', name, url, group?: 'bg-N' }]
let bookmarkSeq = 0;
// Single-level bookmark groups ("folders"). Grouped bookmarks are reached through a folder
// button in the toolbar; ungrouped ones stay pinned in the row exactly as before.
let bookmarkGroups = [];     // [{ id: 'bg-N', name }]
let bookmarkGroupSeq = 0;

// ---------------- AI service configuration (user-editable, stored in services.json) ----------------
// The service list lives in services.json inside the userData dir and is the single source of
// truth: the sidebar, the File -> New Session menu and per-service login partitions are all
// derived from it. DEFAULT_SERVICES only seeds the file on first launch (or when the file is
// missing/corrupt/empty). Array order = display order. `customWeb` stays code-defined:
// it is not a real AI tool, only the view definition reused by addWebTool() for web pages.
const DEFAULT_SERVICES = [
    { key: 'chatgpt', name: 'ChatGPT', url: 'https://chat.openai.com', icon: 'GPT', logo: 'assets/logos/chatgpt.png', color: '#10A37F' },
    { key: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/app', icon: 'G', logo: 'assets/logos/gemini.png', color: '#4285F4' },
    { key: 'copilot', name: 'Copilot', url: 'https://copilot.microsoft.com', icon: 'Co', logo: null, color: '#0F6CBD' },
    { key: 'claude', name: 'Claude', url: 'https://claude.ai', icon: 'C', logo: null, color: '#D97757' },
    { key: 'deepseek', name: 'DeepSeek', url: 'https://chat.deepseek.com', icon: 'DS', logo: 'assets/logos/deepseek.png', color: '#4D6BFE' },
    { key: 'qianwen', name: 'Qwen', url: 'https://qianwen.com', icon: 'Q', logo: null, color: '#FF6A00' },
    { key: 'doubao', name: 'Doubao', url: 'https://www.doubao.com', icon: 'D', logo: null, color: '#1E9AFF' },
    { key: 'zhipu', name: 'ChatGLM', url: 'https://chatglm.cn', icon: 'GLM', logo: null, color: '#4D6BFE' }
];
const TOOL_COLORS = ['#4A90D9', '#7C6BD9', '#3BA55D', '#D97B6C', '#D9A84A', '#4AA8B8', '#8B6BC7'];

let servicesList = [];   // [{ key, name, url, icon, logo, color }] in display order
let AI_TOOLS = {};    // key -> tool, rebuilt from servicesList; always also contains customWeb

function rebuildToolMap() {
    AI_TOOLS = {};
    for (const t of servicesList) AI_TOOLS[t.key] = t;
    AI_TOOLS.customWeb = { name: 'Web', url: 'about:blank', icon: '🌐', color: '#888888' };
}

const SERVICES_FILE = () => path.join(getUserDataDir(), 'services.json');

// ---------------- Config backups ----------------
// Two safety nets for sessions.json (which also holds bookmarks) and services.json:
//   1. a *.bak copy of the previous good version, restored automatically when the main
//      file is empty or corrupt;
//   2. one dated copy per day under backups/, keeping the newest few for manual recovery.
const BACKUP_DIR = () => path.join(getUserDataDir(), 'backups');
const BACKUP_KEEP_COUNT = 10; // keep the newest N dated copies per kind (count, not days)

function pruneBackups(kind) {
    try {
        const dir = BACKUP_DIR();
        const files = fs.readdirSync(dir)
            .filter(f => f.startsWith(kind + '-') && f.endsWith('.json'))
            .sort(); // dated names sort chronologically
        while (files.length > BACKUP_KEEP_COUNT) {
            const old = files.shift();
            try { fs.unlinkSync(path.join(dir, old)); } catch (e) { /* ignore */ }
        }
    } catch (e) { /* nothing to prune */ }
}

// Archive the current file once per day (no-op if today's copy already exists)
function dailyBackup(srcFile, kind) {
    try {
        if (!fs.existsSync(srcFile)) return;
        const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
        const dest = path.join(BACKUP_DIR(), `${kind}-${day}.json`);
        if (fs.existsSync(dest)) return;
        fs.mkdirSync(BACKUP_DIR(), { recursive: true });
        fs.copyFileSync(srcFile, dest);
        pruneBackups(kind);
    } catch (e) {
        console.error(`[backup] ${kind} daily backup failed:`, e);
    }
}

// Load a service list from the given file (defaults to services.json); returns null when the
// file is missing, corrupt or empty so the caller can seed DEFAULT_SERVICES. Invalid entries
// are dropped, duplicate keys de-duplicated.
function loadServicesFile(file) {
    try {
        const raw = JSON.parse(fs.readFileSync(file || SERVICES_FILE(), 'utf8'));
        if (!Array.isArray(raw)) return null;
        const seen = new Set();
        const list = [];
        for (const t of raw) {
            if (!t || typeof t.key !== 'string' || !t.key.trim() || t.key === 'customWeb') continue;
            if (typeof t.name !== 'string' || !t.name.trim()) continue;
            if (typeof t.url !== 'string' || !/^https?:\/\//i.test(t.url)) continue;
            if (seen.has(t.key)) continue;
            seen.add(t.key);
            list.push({
                key: t.key,
                name: t.name.trim(),
                url: t.url,
                icon: typeof t.icon === 'string' && t.icon ? t.icon : null,
                logo: typeof t.logo === 'string' && t.logo ? t.logo : null,
                color: typeof t.color === 'string' && t.color ? t.color : TOOL_COLORS[0]
            });
        }
        return list.length ? list : null;
    } catch (e) {
        return null; // missing or unreadable: seed defaults
    }
}

function writeServicesJson(list) {
    const file = SERVICES_FILE();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Keep the previous version for recovery (mirrors sessions.json.bak), but never let a
    // corrupt file overwrite the last good backup.
    try {
        if (fs.existsSync(file)) {
            JSON.parse(fs.readFileSync(file, 'utf8'));
            fs.copyFileSync(file, file + '.bak');
        }
    } catch (e) { /* unreadable source: keep the existing backup */ }
    dailyBackup(file, 'services');
    // tmp + rename, the same atomic pattern as sessions.json
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(tmp, file);
}

function saveServices() {
    try { writeServicesJson(servicesList); } catch (e) { console.error('[tools] save failed:', e); }
}

// Called once at startup (app ready): load the user's list or seed the default one.
// Migration: the feature briefly shipped with the config stored as tools.json — if
// services.json does not exist yet but tools.json does, carry its contents over.
function initServices() {
    servicesList = loadServicesFile();
    if (!servicesList) {
        // Fall back to the last good backup before migrating or reseeding
        servicesList = loadServicesFile(SERVICES_FILE() + '.bak');
        if (servicesList) {
            console.log('[services] restored from backup');
            saveServices();
        }
    }
    if (!servicesList) {
        const legacyFile = path.join(getUserDataDir(), 'tools.json');
        if (fs.existsSync(legacyFile)) {
            servicesList = loadServicesFile(legacyFile);
            if (servicesList) saveServices(); // migrate to the new file name
        }
    }
    if (!servicesList) {
        servicesList = DEFAULT_SERVICES.map(t => ({ ...t }));
        saveServices(); // seed the file only when needed
    }
    rebuildToolMap();
    watchServicesFile();
}

// Advanced users may edit services.json directly. Watch it so external edits apply live:
// on change the list is reloaded, the tool map rebuilt and the sidebar refreshed.
let toolsWatcher = null;
let toolsWatchTimer = null;
function watchServicesFile() {
    if (toolsWatcher) return;
    try {
        toolsWatcher = fs.watch(SERVICES_FILE(), () => {
            clearTimeout(toolsWatchTimer); // editors often write in bursts
            toolsWatchTimer = setTimeout(() => {
                const fresh = loadServicesFile();
                if (fresh) {
                    servicesList = fresh;
                    rebuildToolMap();
                    refreshSidebarState();
                    if (toolsWin && !toolsWin.isDestroyed()) {
                        try { toolsWin.webContents.send('tools-external-reload'); } catch (e) { }
                    }
                }
            }, 300);
        });
        toolsWatcher.on('error', () => { toolsWatcher = null; });
    } catch (e) { /* file may not exist yet; not critical */ }
}

// Open services.json in the system editor (falls back to showing it in Explorer when no
// editor is associated), or reveal it in Explorer directly.
function openServicesJsonFile(inFolder) {
    if (!fs.existsSync(SERVICES_FILE())) saveServices();
    if (inFolder) {
        shell.showItemInFolder(SERVICES_FILE());
        return;
    }
    shell.openPath(SERVICES_FILE()).then((err) => {
        if (err) shell.showItemInFolder(SERVICES_FILE());
    }).catch(() => shell.showItemInFolder(SERVICES_FILE()));
}

// Add a new custom tool; returns { ok, error?, key? }.
function addCustomTool(name, url) {
    const n = String(name || '').trim();
    let u = String(url || '').trim();
    if (!n) return { ok: false, error: 'name' };
    if (!u) return { ok: false, error: 'url' };
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    try { new URL(u); } catch (e) { return { ok: false, error: 'url' }; }
    let n2 = 1;
    while (servicesList.some(t => t.key === `tool-${n2}`)) n2++;
    const tool = {
        key: `tool-${n2}`,
        name: n,
        url: u,
        icon: null,
        logo: null,
        color: TOOL_COLORS[servicesList.length % TOOL_COLORS.length]
    };
    servicesList.push(tool);
    rebuildToolMap();
    saveServices();
    return { ok: true, key: tool.key };
}

// Update name/url of an existing tool; returns { ok, error? }.
function updateCustomTool(key, patch) {
    const t = servicesList.find(x => x.key === key);
    if (!t) return { ok: false, error: 'notfound' };
    if (patch && typeof patch.name === 'string' && patch.name.trim()) t.name = patch.name.trim();
    if (patch && typeof patch.url === 'string' && patch.url.trim()) {
        let u = patch.url.trim();
        if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
        try { new URL(u); } catch (e) { return { ok: false, error: 'url' }; }
        t.url = u;
    }
    rebuildToolMap();
    saveServices();
    return { ok: true };
}

// Remove a tool. A confirmation dialog is ALWAYS shown first (deleting by a single click
// was too easy to trigger by mistake). Its wording depends on whether sessions are open:
// those tabs disappear on the next launch while the login data stays on disk.
// Returns { ok, cancelled?, error? }.
function removeCustomTool(key) {
    const idx = servicesList.findIndex(t => t.key === key);
    if (idx === -1) return { ok: false, error: 'notfound' };
    const tool = servicesList[idx];
    const openCount = [...views.values()].filter(e => e.toolKey === key).length;
    const isZh = appConfig.lang === 'zh';
    const opts = {
        type: 'warning',
        buttons: isZh ? ['移除', '取消'] : ['Remove', 'Cancel'],
        defaultId: 1, // default to Cancel, so Enter cannot delete by accident
        cancelId: 1,
        title: isZh ? '移除 AI 服务' : 'Remove AI Service',
        message: isZh ? `确定移除「${tool.name}」？` : `Remove "${tool.name}"?`,
        detail: openCount > 0
            ? (isZh
                ? `${openCount} 个打开的会话正在使用该服务，它们的标签页将在下次启动时消失。登录数据会保留在磁盘上（可在「设置 > 缓存」中清理）。`
                : `${openCount} open session(s) use this service. Their tabs will disappear on the next launch. Login data stays on disk and can be cleaned up in Settings > Cache.`)
            : (isZh
                ? '该服务的登录数据会保留在磁盘上，以后重新添加同一服务仍可免登录。'
                : 'Its login data stays on disk, so re-adding the service later keeps you signed in.')
    };
    // Anchor the dialog to the management window when it is open
    const parent = (toolsWin && !toolsWin.isDestroyed())
        ? toolsWin
        : (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
    // showMessageBoxSync returns the button index (a plain number, NOT an object)
    const choice = parent ? dialog.showMessageBoxSync(parent, opts) : dialog.showMessageBoxSync(opts);
    if (choice !== 0) return { ok: false, cancelled: true };
    servicesList.splice(idx, 1);
    rebuildToolMap();
    saveServices();
    return { ok: true };
}

// Reorder: move `fromKey` onto `toKey`'s slot (drag & drop from the management window).
function reorderCustomTool(fromKey, toKey) {
    const from = servicesList.findIndex(t => t.key === fromKey);
    const to = servicesList.findIndex(t => t.key === toKey);
    if (from === -1 || to === -1 || from === to) return { ok: false };
    const [t] = servicesList.splice(from, 1);
    servicesList.splice(to, 0, t);
    rebuildToolMap();
    saveServices();
    return { ok: true };
}

// Initial default sessions (used only on first launch with no history)
const DEFAULT_SESSIONS = ['chatgpt', 'gemini'];

// ---------------- Session persistence ----------------
// Stored in the userData directory alongside partition data, so it is cleaned up together on uninstall.
let _userDataDir = null;
function getUserDataDir() {
    if (!_userDataDir) _userDataDir = app.getPath('userData');
    return _userDataDir;
}
const STATE_FILE = () => path.join(getUserDataDir(), 'sessions.json');
const AUTOSTART_FILE = () => path.join(getUserDataDir(), 'autostart.json');
const CONFIG_FILE = () => path.join(getUserDataDir(), 'config.json');
const STATE_VERSION = 1;

// ---------------- App config (language / theme / bookmark lock) persistence ----------------
// Stored in the userData directory alongside login state and sessions.
const DEFAULT_CONFIG = {
    lang: 'en',
    theme: 'dark',
    lock: { enabled: false, hash: '', salt: '', idleMinutes: 5 },
    // false = the one-time "watch the intro video" hint has not been shown/dismissed yet
    introSeen: false
};

// Validate the persisted lock settings (a broken file must never half-enable the lock)
function normalizeLock(raw) {
    const l = raw && typeof raw === 'object' ? raw : {};
    const idle = Number(l.idleMinutes);
    return {
        enabled: l.enabled === true
            && typeof l.hash === 'string' && l.hash.length > 0
            && typeof l.salt === 'string' && l.salt.length > 0,
        hash: typeof l.hash === 'string' ? l.hash : '',
        salt: typeof l.salt === 'string' ? l.salt : '',
        idleMinutes: Number.isFinite(idle) && idle >= 1 && idle <= 120 ? Math.round(idle) : 5
    };
}

function loadConfig() {
    try {
        const f = CONFIG_FILE();
        if (!fs.existsSync(f)) return { ...DEFAULT_CONFIG, lock: { ...DEFAULT_CONFIG.lock } };
        const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
        return {
            lang: cfg.lang === 'zh' ? 'zh' : 'en',
            theme: cfg.theme === 'light' ? 'light' : 'dark',
            lock: normalizeLock(cfg.lock),
            introSeen: cfg.introSeen === true
        };
    } catch (e) {
        return { ...DEFAULT_CONFIG, lock: { ...DEFAULT_CONFIG.lock } };
    }
}
function saveConfig(patch) {
    const cfg = { ...loadConfig(), ...patch };
    try {
        fs.writeFileSync(CONFIG_FILE(), JSON.stringify(cfg), 'utf8');
    } catch (e) {
        console.error('[config] save failed:', e);
    }
    return cfg;
}
// Active config (read once at startup, may change at runtime)
let appConfig = { ...DEFAULT_CONFIG };
function applyTheme(theme) {
    nativeTheme.themeSource = theme === 'light' ? 'light' : 'dark';
    // In light mode set the window background to match the sidebar (#ECEFF4) so the system
    // separator line at the bottom of the menu bar blends in and is barely visible.
    // In dark mode keep #1e1e1e to merge with the dark sidebar.
    if (mainWindow && mainWindow.setBackgroundColor) {
        try { mainWindow.setBackgroundColor(theme === 'light' ? '#ECEFF4' : '#1e1e1e'); } catch (e) { }
    }
    // Sync background color of all open content views so theme switching applies immediately
    const bg = theme === 'light' ? '#ECEFF4' : '#1e1e1e';
    views.forEach(entry => {
        try { entry.view.setBackgroundColor(bg); } catch (e) { }
    });
    if (toolbarView && toolbarView.webContents && !toolbarView.webContents.isDestroyed()) {
        // Keep the toolbar view transparent; the visible row/dropdowns set their own backgrounds via CSS.
        try { toolbarView.setBackgroundColor('#00000000'); } catch (e) { }
        toolbarView.webContents.send('theme-changed', theme);
    }
    // Keep the floating find bar in sync with the app theme
    if (findView && !findView.webContents.isDestroyed()) {
        try { findView.webContents.send('theme-changed', theme); } catch (e) { }
    }
    // Keep the pronunciation panel in sync with the app theme
    if (pronWin && !pronWin.isDestroyed()) {
        try { pronWin.webContents.send('theme-changed', theme); } catch (e) { }
    }
    // Keep the AI tools management window in sync with the app theme
    if (toolsWin && !toolsWin.isDestroyed()) {
        try { toolsWin.webContents.send('theme-changed', theme); } catch (e) { }
    }
    // Keep the password window in sync with the app theme
    if (lockWin && !lockWin.isDestroyed()) {
        try { lockWin.webContents.send('theme-changed', theme); } catch (e) { }
    }
    // Keep the downloads window in sync with the app theme
    if (downloadsWin && !downloadsWin.isDestroyed()) {
        try { downloadsWin.webContents.send('theme-changed', theme); } catch (e) { }
    }
    // Keep the bookmark-group name window in sync with the app theme
    if (groupNameWin && !groupNameWin.isDestroyed()) {
        try { groupNameWin.webContents.send('theme-changed', theme); } catch (e) { }
    }
}

// Auto-start preference (separate file, to avoid mixing with sessions)
function getAutoStart() {
    try {
        const f = AUTOSTART_FILE();
        if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')).enabled === true;
    } catch (e) { /* ignore, fall back to default */ }
    return false;
}
function setAutoStart(enabled) {
    const on = !!enabled;
    try {
        fs.writeFileSync(AUTOSTART_FILE(), JSON.stringify({ enabled: on }), 'utf8');
    } catch (e) {
        console.error('[autostart] save preference failed:', e);
    }
    // Note: in dev mode (npm start) app.isPackaged is false, so Windows may ignore this setting;
    // only the packaged exe actually writes the system auto-start entry.
    try {
        app.setLoginItemSettings({ openAtLogin: on, path: app.getPath('exe') });
    } catch (e) {
        console.error('[autostart] setLoginItemSettings failed:', e);
    }
    return on;
}

// A usable state file must contain at least one saved session. Used to decide whether
// the .bak copy should be restored (e.g. after an empty/corrupt write).
function hasSavedSessions(file) {
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        return !!raw && Array.isArray(raw.sessions) && raw.sessions.length > 0;
    } catch (e) {
        return false;
    }
}

function loadState() {
    // Recover from a previous empty/corrupt sessions.json using the last good backup
    const stateFile = STATE_FILE();
    if (!hasSavedSessions(stateFile) && hasSavedSessions(stateFile + '.bak')) {
        try {
            fs.copyFileSync(stateFile + '.bak', stateFile);
            console.log('[persist] restored sessions.json from backup');
        } catch (e) {
            console.error('[persist] backup restore failed:', e);
        }
    }
    try {
        const file = STATE_FILE();
        if (!fs.existsSync(file)) {
            console.log('[persist] no state file found, using default sessions');
            return null;
        }
        console.log('[persist] state file found:', file);
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!raw || raw.version !== STATE_VERSION || !Array.isArray(raw.sessions)) return null;
        // Drop stale records whose tool was removed, to avoid AI_TOOLS[toolKey] being undefined and crashing
        const sessions = raw.sessions.filter(
            s => s && typeof s.key === 'string'
                && typeof s.partition === 'string'
                && AI_TOOLS[s.toolKey]
        );
        const webTools = Array.isArray(raw.webTools)
            ? raw.webTools.filter(w => w && typeof w.key === 'string' && typeof w.url === 'string')
            : [];
        // Bookmarks are user data independent of open tabs; they must survive even when
        // every tab is closed, so they are parsed before the allKeys bail-out below.
        const bookmarks = Array.isArray(raw.bookmarks)
            ? raw.bookmarks.filter(b => b && typeof b.id === 'string' && typeof b.name === 'string' && typeof b.url === 'string')
            : [];
        const bookmarkGroups = Array.isArray(raw.bookmarkGroups)
            ? raw.bookmarkGroups.filter(g => g && typeof g.id === 'string' && typeof g.name === 'string')
            : [];
        const allKeys = [...sessions.map(s => s.key), ...webTools.map(w => w.key)];
        if (allKeys.length === 0) {
            if (bookmarks.length === 0) return null;
            return {
                sessions: [],
                webTools: [],
                bookmarks,
                bookmarkGroups,
                activeKey: null,
                seqCounter: Number.isInteger(raw.seqCounter) ? raw.seqCounter : 0,
                windowBounds: raw.windowBounds || null,
                sidebarWidth: Number.isInteger(raw.sidebarWidth) ? raw.sidebarWidth : 220
            };
        }
        return {
            sessions,
            webTools,
            bookmarks,
            bookmarkGroups,
            activeKey: allKeys.includes(raw.activeKey) ? raw.activeKey : allKeys[0],
            seqCounter: Number.isInteger(raw.seqCounter) ? raw.seqCounter : 0,
            windowBounds: raw.windowBounds || null,
            sidebarWidth: Number.isInteger(raw.sidebarWidth) ? raw.sidebarWidth : 220
        };
    } catch (err) {
        console.error('failed to read session state, will use default sessions:', err);
        return null;
    }
}

function saveState() {
    // After the window starts closing, lingering renderer processes can still fire
    // did-navigate -> scheduleSave(). At that point `views` has been cleared, and writing
    // would overwrite sessions.json with an empty list, losing every saved tab.
    // A running app always has at least one session (the last one cannot be closed), so an
    // empty views map is never a valid state to persist.
    if (shuttingDown || views.size === 0) return;
    // When the window is destroyed getBounds() throws, so keep the last known size
    let windowBounds = lastWindowBounds;
    try {
        if (mainWindow && !mainWindow.isDestroyed()) {
            windowBounds = mainWindow.getBounds();
            lastWindowBounds = windowBounds;
        }
    } catch { /* ignore */ }

    const sessions = [];
    const webTools = [];
    for (const [key, entry] of views) {
        if (entry.toolKey === 'customWeb') {
            webTools.push({ key, name: entry.name, url: getLiveURL(entry), bookmarkId: entry.bookmarkId || null });
        } else {
            sessions.push({ key, toolKey: entry.toolKey, name: entry.name, partition: entry.partition, url: getLiveURL(entry) });
        }
    }

    const data = {
        version: STATE_VERSION,
        seqCounter,
        activeKey: currentViewKey,
        windowBounds,
        sidebarWidth,
        sessions,
        webTools,
        bookmarks,
        bookmarkGroups
    };

    try {
        const file = STATE_FILE();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // Keep one previous good copy as a recovery source: loadState() falls back to it
        // if the main file is ever empty or corrupted.
        try {
            if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
        } catch (e) { /* backup is best-effort */ }
        // Plus a dated archive (once per day), so an older copy survives a bad .bak
        dailyBackup(file, 'sessions');
        // Write to a temp file then rename, to avoid a half-written JSON if power is lost mid-exit
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmp, file);
        // Note: no console.log here — saveState runs on every structural change and
        // would otherwise flood the terminal (hundreds of lines per session).
    } catch (err) {
        console.error('[persist] failed to save session state:', err);
    }
}

function getLiveURL(entry) {
    try {
        const wc = entry.view.webContents;
        const url = wc.getURL();
        // data: error pages are not worth saving; fall back to the tool's home page
        if (!url || url.startsWith('data:')) return null;
        return url;
    } catch {
        return null;
    }
}

// Extract a human-friendly host (without "www.") from a URL, used as the initial
// name for a newly opened web-tool tab before its real page title is known.
function hostFromUrl(url) {
    try {
        const u = new URL(url);
        return u.hostname.replace(/^www\./, '');
    } catch {
        return null;
    }
}

// Debounced save, to avoid repeated disk writes during frequent navigation
let saveTimer = null;
function scheduleSave() {
    if (shuttingDown) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveState, 800);
}

// Immediate save for structural changes (add/remove/reorder/rename tab, switch,
// sidebar resize). These are infrequent but must not be lost if the process is
// killed (e.g. via Task Manager) before the 800ms debounce window elapses.
function saveStateNow() {
    if (shuttingDown) return;
    clearTimeout(saveTimer);
    saveState();
}

let lastWindowBounds = null;
// True once the main window starts closing. From then on NO code path may write
// sessions.json again (see saveState's guard).
let shuttingDown = false;
// Flag whether we already saved in the close event, to avoid before-quit overwriting with empty data after the window is destroyed
let savedAtExit = false;

function getContentArea() {
    if (!mainWindow) return { x: 0, y: 0, width: 0, height: 0 };
    // Use contentBounds instead of getSize(); the latter includes window borders and would cause content overflow
    const { width, height } = mainWindow.getContentBounds();
    // Focus mode: the page covers the entire window (no sidebar, no toolbar row)
    if (focusMode) return { x: 0, y: 0, width: Math.max(0, width - RESIZE_GUTTER), height: Math.max(0, height - RESIZE_GUTTER) };
    // Our custom toolbar row sits directly below the native title/menu bar (contentView y=0).
    // Content (sidebar + sessions) starts below the toolbar row.
    return {
        x: sidebarWidth,
        y: TOOLBAR_H,
        width: Math.max(0, width - sidebarWidth - RESIZE_GUTTER),
        height: Math.max(0, height - TOOLBAR_H - RESIZE_GUTTER)
    };
}

// ---------------- Focus mode (F11): full-screen page, chrome hidden ----------------
let focusMode = false;
let focusWasMaximized = false;

function enterFocusMode() {
    if (!mainWindow || focusMode) return;
    focusMode = true;
    focusWasMaximized = mainWindow.isMaximized();
    mainWindow.setFullScreen(true);
    layout();
    const entry = currentViewKey ? views.get(currentViewKey) : null;
    if (entry) { try { entry.view.webContents.focus(); } catch (e) { } }
    console.log('[focus] entered');
}

function exitFocusMode() {
    if (!mainWindow || !focusMode) return;
    focusMode = false;
    mainWindow.setFullScreen(false);
    // setFullScreen(false) is async: layout() here would use the still-full-screen bounds and
    // leave views overlapping the window's right/bottom resize border (no double-arrow cursor).
    // Re-layout after the bounds settle, and again after restore-to-maximized.
    setTimeout(() => { if (mainWindow) layout(); }, 60);
    if (focusWasMaximized) {
        try { mainWindow.maximize(); } catch (e) { }
        setTimeout(() => { if (mainWindow) layout(); }, 120);
    }
    console.log('[focus] exited');
}

function toggleFocusMode() {
    if (focusMode) exitFocusMode();
    else enterFocusMode();
}

function layout() {
    if (!mainWindow) return;
    const { width, height } = mainWindow.getContentBounds();
    if (sidebarView) {
        // Focus mode hides the sidebar entirely
        sidebarView.setVisible(!focusMode);
        if (!focusMode) {
            // Sidebar starts below our custom toolbar row (contentView y=0 is already below the native menu bar).
            sidebarView.setBounds({ x: 0, y: TOOLBAR_H, width: sidebarWidth, height: Math.max(0, height - TOOLBAR_H - RESIZE_GUTTER) });
        }
    }
    const area = getContentArea();
    // Refresh bounds for every mounted view so none keeps a stale/zero rect that would
    // surface as a blank content area after the window is hidden/restored or a view switched.
    for (const { view } of views.values()) {
        if (view && view.webContents && !view.webContents.isDestroyed()) view.setBounds(area);
    }
    const entry = currentViewKey ? views.get(currentViewKey) : null;
    if (entry) entry.view.setBounds(area);
    // Our custom web-toolbar row spans the full content width at contentView y=0.
    if (toolbarView && mainWindow.contentView) {
        mainWindow.contentView.addChildView(toolbarView);
        toolbarView.setVisible(!focusMode);
        toolbarView.setBounds({ x: 0, y: 0, width: Math.max(0, width - RESIZE_GUTTER), height: TOOLBAR_H });
        // Keep the left placeholder aligned with the sidebar width so the web-tool buttons
        // start exactly where the content area begins (width - sidebarWidth on the right).
        if (!toolbarView.webContents.isDestroyed()) {
            toolbarView.webContents.send('set-sidebar-width', sidebarWidth);
        }
    }
    // Nudge the sidebar's renderer to re-sync its viewport to the bounds. Repeated calls
    // (see kickLayout) are what actually clear the startup blank strip at the bottom.
    if (sidebarView && !sidebarView.webContents.isDestroyed()) {
        try { sidebarView.webContents.invalidate(); } catch (e) { }
    }

    // Keep the find bar glued to the top-right of the content area
    if (findView && !findView.webContents.isDestroyed()) positionFindBar();
}

// On first launch the sidebar's internal viewport can lag behind its bounds, leaving a
// blank strip at the bottom (resizing the window fixes it). Repeatedly re-running layout
// a few times during startup has the same effect as dragging the window — it forces the
// webContents to re-sync. We space these out so they stay lightweight (no render storm).
function kickLayout() {
    [120, 320, 620, 1100, 1800].forEach((ms) => setTimeout(() => { if (mainWindow) layout(); }, ms));
}

function buildErrorPage(message) {
    const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
body{font-family:-apple-system,Segoe UI,sans-serif;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#1e1e1e;color:#fff}
.error{text-align:center;max-width:520px;padding:24px}
h1{color:#ff6b6b;font-size:20px;margin-bottom:12px}
p{color:#aaa;font-size:13px;line-height:1.6;word-break:break-all}
</style></head><body><div class="error">
<h1>⚠️ Failed to load</h1><p>${String(message || 'Please check your network connection or proxy settings')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
<p style="color:#666;margin-top:16px">Use View &gt; Reload in the toolbar menu to try again</p>
</div></body></html>`;
    // Must be encoded, otherwise newlines/quotes would truncate the data URL
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function createView(tool, partitionName, initialURL) {
    const view = new WebContentsView({
        webPreferences: {
            partition: `persist:${partitionName}`, // key to isolation + persisting login state to disk
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'zoom-preload.js')
        }
    });
    // Content view background follows the theme: light #ECEFF4 / dark #1e1e1e,
    // so the system separator line at the bottom of the menu bar blends in on both sides.
    view.setBackgroundColor(appConfig.theme === 'light' ? '#ECEFF4' : '#1e1e1e');

    const wc = view.webContents;

    // In-page search (Ctrl+F / Cmd+F), scoped to this view via before-input-event.
    // Deliberately NOT a globalShortcut: a system-wide hotkey would hijack Ctrl+F from
    // every other application whenever focus tracking slips. The trade-off is that the
    // page must have keyboard focus — the window 'focus' hook (setupWindowHooks) restores
    // it automatically when the window comes back to front.
    attachFindShortcut(wc);
    // Pages with a beforeunload guard (e.g. ComfyUI with an unsaved workflow) would otherwise
    // silently block reload/navigation: Electron respects beforeunload and shows no prompt, so
    // F5 looked dead. Ask the user first, then leave only if they confirm (browser-like).
    wc.on('will-prevent-unload', (event) => {
        const isZh = appConfig.lang === 'zh';
        const choice = dialog.showMessageBoxSync({
            type: 'question',
            buttons: [isZh ? '离开' : 'Leave', isZh ? '取消' : 'Cancel'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            message: isZh ? '离开此网站？' : 'Leave site?',
            detail: isZh ? '您所做的更改可能不会被保存。' : 'Changes you made may not be saved.'
        });
        if (choice === 0) {
            console.log('[reload] user confirmed leaving:', wc.getURL());
            event.preventDefault(); // allow the unload
        } else {
            console.log('[reload] user cancelled leaving:', wc.getURL());
        }
    });
    // Track downloads for this partition (registered once per session). The save dialog is
    // Chromium's own: we only record progress, never open a second dialog.
    ensureDownloadWatcher(wc.session);

    // Ctrl+wheel zoom is listened for inside the renderer by zoom-preload.js and reported to the
    // main process via 'zoom-wheel'; this is more reliable than the main process listening to
    // mouse-wheel (unaffected by the page's own wheel handling).
    // Ctrl+0 resets to 100%
    wc.on('before-input-event', (event, input) => {
        if (input.control && input.key === '0') { event.preventDefault(); wc.setZoomLevel(0); }
    });

    // Proxy behavior:
    // - If AI_BROWSER_PROXY is set, use those explicit rules (overrides system).
    // - Otherwise follow the system proxy (so Clash's "System Proxy" / "TUN" mode is picked up
    //   automatically and its rules apply to every site, not just needsProxy ones).
    // This lets Clash control routing (rules / global / TUN) for all tabs.
    let proxyPromise;
    if (PROXY_RULES) {
        proxyPromise = wc.session.setProxy({ proxyRules: PROXY_RULES })
            .catch(err => console.error(`代理设置失败 (${partitionName}):`, err));
    } else {
        proxyPromise = wc.session.setProxy({ mode: 'system' })
            .catch(err => console.error(`系统代理设置失败 (${partitionName}):`, err));
    }

    const target = initialURL || tool.url;

    // Network errors are usually retryable (proxy not ready, brief network drop, user abort, etc.)
    // and should not render an error page directly; only other persistent errors show the error page.
    const RETRIABLE = new Set([-3 /* ABORTED */, -21 /* NETWORK_CHANGED */, -2 /* FAILED */, -105 /* NAME_NOT_RESOLVED */, -106 /* INTERNET_DISCONNECTED */, -118 /* CONNECTION_TIMED_OUT */, -137 /* NAME_RESOLUTION_FAILED */]);
    let retryCount = 0;
    const MAX_RETRY = 3;

    const tryLoad = () => proxyPromise.then(() => wc.loadURL(target)).catch(err => {
        console.error(`load failed (${partitionName}):`, err);
        wc.loadURL(buildErrorPage(err && err.message));
    });

    // First load (after the proxy is ready)
    tryLoad();

    // Record URL changes for saving on exit
    wc.on('did-navigate', () => scheduleSave());
    wc.on('did-navigate-in-page', () => scheduleSave());

    // Handle page navigation failures (main frame only)
    wc.on('did-fail-load', (_e, errorCode, errorDescription, _url, isMainFrame) => {
        if (!isMainFrame) return;
        // ERR_ABORTED is usually benign: the page replaced its own navigation (redirect,
        // location.replace, meta refresh). Retrying here would interrupt that new navigation
        // and re-trigger the abort, ending in a false error page after MAX_RETRY. Only treat
        // it as a real failure when nothing has loaded yet (no committed URL at all).
        if (errorCode === -3) {
            const current = wc.getURL();
            if (current && !current.startsWith('about:blank') && !current.startsWith('data:')) return;
        }
        if (RETRIABLE.has(errorCode) && retryCount < MAX_RETRY) {
            retryCount++;
            console.warn(`session ${partitionName} load interrupted (${errorCode}), retry #${retryCount}…`);
            setTimeout(() => { if (!wc.isDestroyed()) tryLoad(); }, 800 * retryCount);
            return;
        }
        wc.loadURL(buildErrorPage(`${errorDescription} (${errorCode})`));
    });

    // Open links meant for a new window (e.g. target="_blank") as a new in-app web-tool tab
    // in the top toolbar, instead of replacing the current session or jumping to the system browser.
    wc.setWindowOpenHandler(({ url }) => {
        if (/^https?:/.test(url)) {
            addWebTool(url, null, { activate: true, notify: true });
            return { action: 'deny' };
        }
        return { action: 'deny' };
    });

    wc.on('page-title-updated', (_e, title) => {
        syncTitle();
        void title;
    });

    // Auto-recover from renderer crashes / render-process-gone, which would otherwise
    // leave the view permanently blank (only the title bar and menu bar remain visible).
    const recoverView = () => {
        try {
            if (!wc.isDestroyed()) wc.reload();
        } catch (e) {
            console.error(`view recover failed (${partitionName}):`, e);
        }
    };
    wc.on('crashed', recoverView);
    wc.on('render-process-gone', (_e, details) => {
        console.warn(`renderer gone (${partitionName}): ${details && details.reason}`);
        recoverView();
    });

    // Right-click context menu: back/forward/reload/copy/paste etc.
    attachContextMenu(view);

    return view;
}

function syncTitle() {
    if (!mainWindow || !currentViewKey) return;
    const entry = views.get(currentViewKey);
    if (!entry || entry.view.webContents.isDestroyed()) return;
    // Use the tab name (renamable) as the title core
    const tabName = entry.name || 'Untitled';
    const prefix = IS_CUSTOM_DATA ? 'MAB (Demo)' : 'MAB';
    mainWindow.setTitle(`${prefix} - ${tabName} - ${APP_FULL_NAME}`);
}

// ---------------- In-page search (Ctrl+F) ----------------
// A small borderless BrowserWindow floats above the content area, hosting the
// find bar UI. It talks to the main process via IPC. The actual search is run
// by injecting the implementation below into the page's main world via
// executeJavaScript (Electron's findInPage does not fire `found-in-page` on
// WebContentsView + BaseWindow, and preload runs in an isolated context so we
// cannot rely on window.__mabFind being visible to the page).
//
// MAB_FIND_IMPL: an IIFE returning a (text, forward) => {matches, activeMatchOrdinal}
// function. Uses window.find() for highlight + navigation and a text-node scan
// for the total match count.
// MAB_FIND_IMPL: an IIFE (text, index) => {matches, activeMatchOrdinal}.
// Highlights the (index+1)-th text occurrence with a span and scrolls it into
// view (so navigation moves across the viewport), and returns the total count.
// State lives in the main process; the page only knows the target index.
const MAB_FIND_IMPL = `
(function (text, index) {
  try {
    var prev = document.getElementById('__mab_hl');
    if (prev && prev.parentNode) {
      var t0 = document.createTextNode(prev.textContent);
      prev.parentNode.replaceChild(t0, prev);
      prev.parentNode.normalize();
    }
  } catch (e) {}
  if (!text) return { matches: 0, activeMatchOrdinal: 0 };
  var lower = text.toLowerCase();
  var root = document.body || document.documentElement;
  var ranges = [];
  var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  var n;
  while ((n = walker.nextNode())) {
    var p = n.parentNode;
    if (!p || p.tagName === 'SCRIPT' || p.tagName === 'STYLE' || p.tagName === 'NOSCRIPT') continue;
    var nodeText = n.nodeValue;
    if (!nodeText) continue;
    var tl = nodeText.toLowerCase();
    var idx = tl.indexOf(lower);
    while (idx !== -1) {
      try {
        var r = document.createRange();
        r.setStart(n, idx);
        r.setEnd(n, idx + text.length);
        ranges.push(r);
      } catch (e2) {}
      idx = tl.indexOf(lower, idx + lower.length);
    }
  }
  var matches = ranges.length;
  if (matches === 0) return { matches: 0, activeMatchOrdinal: 0 };
  var i = ((index % matches) + matches) % matches;
  var r2 = ranges[i];
  var span = null;
  try {
    span = document.createElement('span');
    span.id = '__mab_hl';
    span.style.backgroundColor = '#ffeb3b';
    span.style.color = '#000';
    r2.surroundContents(span);
  } catch (e) { span = null; }
  var target = span || (r2.startContainer && r2.startContainer.parentElement);
  if (target && target.scrollIntoView) {
    try { target.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
  }
  return { matches: matches, activeMatchOrdinal: i + 1 };
})
`;

// MAB_CLEAR_IMPL: restores any highlighted text in the page.
const MAB_CLEAR_IMPL = `
try {
  var prev = document.getElementById('__mab_hl');
  if (prev && prev.parentNode) {
    var t0 = document.createTextNode(prev.textContent);
    prev.parentNode.replaceChild(t0, prev);
    prev.parentNode.normalize();
  }
} catch (e) {}
`;

let findView = null;           // the floating find bar (WebContentsView child of contentView)
let findActiveWebContents = null;
let lastFindQuery = '';
let findBarVisible = false;
let findState = { text: '', index: 0, matches: 0 };
const FINDBAR_W = 340;
const FINDBAR_H = 40;

let findViewAdded = false; // whether findView is currently attached to contentView
function findViewAttached() {
    return findViewAdded;
}

function positionFindBar() {
    if (!findView || !mainWindow) return;
    // Coordinates are relative to contentView (which sits below the native menu bar).
    // Top-right, just below the toolbar row.
    const { width } = mainWindow.getContentBounds();
    const x = width - FINDBAR_W - 8;
    // In focus mode the toolbar row is hidden, so the bar sits right under the top edge
    const y = (focusMode ? 0 : TOOLBAR_H) + 8;
    findView.setBounds({ x, y, width: FINDBAR_W, height: FINDBAR_H });
}

// `triggerWc` is the view whose before-input-event fired the shortcut. It is the
// authoritative search target even when currentViewKey is still null (early startup) or
// points at the previous view mid-switch; without it we fall back to the active view.
function showFindBar(triggerWc = null) {
    if (!mainWindow) return;
    findBarVisible = true;
    findActiveWebContents = (triggerWc && !triggerWc.isDestroyed())
        ? triggerWc
        : (currentViewKey ? views.get(currentViewKey)?.view?.webContents : null);
    if (!findView) {
        findView = new WebContentsView({
            webPreferences: { nodeIntegration: true, contextIsolation: false }
        });
        findView.setBackgroundColor('#00000000');
        findView.webContents.loadFile(path.join(__dirname, 'findbar.html'));
        findView.webContents.on('did-finish-load', () => {
            if (!findView || findView.webContents.isDestroyed()) return;
            try { findView.webContents.send('theme-changed', appConfig.theme); } catch (e) { }
            if (mainWindow && mainWindow.contentView && !findViewAttached()) {
                mainWindow.contentView.addChildView(findView);
                findViewAdded = true;
            }
            positionFindBar();
            try { findView.webContents.focus(); } catch (e) { }
        });
    } else {
        if (mainWindow && mainWindow.contentView && !findViewAttached()) {
            mainWindow.contentView.addChildView(findView);
            findViewAdded = true;
        }
        positionFindBar();
        try { findView.webContents.focus(); } catch (e) { }
        // Pressing Ctrl+F again re-focuses the bar and selects the existing query
        try { findView.webContents.send('find-focus'); } catch (e) { }
    }
}

// Ctrl+F / Cmd+F for one view. `selfIsTarget` is true for content views (search that page);
// false for chrome views (sidebar / toolbar), where the search target must stay the active
// page rather than the chrome itself.
function attachFindShortcut(wc, selfIsTarget = true) {
    wc.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        // Focus mode. Plain F11 is consumed by Chromium's built-in fullscreen shortcut before
        // before-input-event can see it, so Shift+F11 is the reliable toggle; Esc leaves the
        // mode (only intercepted while it is active).
        const key = String(input.key || '');
        if (key === 'F11' || input.code === 'F11') {
            event.preventDefault();
            toggleFocusMode();
            return;
        }
        if (focusMode && (key === 'Escape' || key === 'Esc')) {
            event.preventDefault();
            exitFocusMode();
            return;
        }
        // Browser-style reload for content pages: F5, Ctrl+R, and Ctrl+Shift+R (ignore cache).
        // Works from the sidebar/toolbar too (e.g. right after clicking a bookmark): in that case
        // it reloads the active content view instead of the chrome view.
        const isF5 = (key === 'F5' || input.code === 'F5') && !input.meta && !input.alt;
        const isReload = (input.control || input.meta) && !input.alt && key.toLowerCase() === 'r';
        if (isF5 || isReload) {
            const target = selfIsTarget ? wc : getActiveWebContents();
            if (target && !target.isDestroyed()) {
                event.preventDefault();
                // Ctrl+Shift+R and Ctrl+F5 also bypass the cache
                const hardReload = input.shift || (isF5 && input.control);
                console.log('[reload] shortcut:', key, 'hard=', hardReload, 'url=', target.getURL());
                try {
                    if (hardReload) target.reloadIgnoringCache();
                    else target.reload();
                } catch (e) { /* ignore */ }
                return;
            }
        }
        if (!(input.control || input.meta) || input.alt || input.shift) return;
        if (String(input.key).toLowerCase() !== 'f') return;
        event.preventDefault();
        showFindBar(selfIsTarget ? wc : null);
    });
}

function hideFindBar() {
    findBarVisible = false;
    clearPageFind();
    findActiveWebContents = null;
    lastFindQuery = '';
    if (findView) {
        try {
            if (mainWindow && mainWindow.contentView && findViewAttached()) {
                mainWindow.contentView.removeChildView(findView);
            }
        } catch (e) { }
        findViewAdded = false;
        try { findView.webContents.close(); } catch (e) { }
        findView = null;
    }
}

function clearPageFind() {
    if (findActiveWebContents && !findActiveWebContents.isDestroyed()) {
        try { findActiveWebContents.executeJavaScript(MAB_CLEAR_IMPL); } catch (e) { }
    }
}

function findInPage(text, forward) {
    text = text || '';
    // Remember the active query: switching sessions re-runs it against the new page
    lastFindQuery = text;
    if (!findActiveWebContents || findActiveWebContents.isDestroyed()) {
        findActiveWebContents = currentViewKey ? views.get(currentViewKey)?.view?.webContents : null;
    }
    if (!text) {
        findState = { text: '', index: 0, matches: 0 };
        clearPageFind();
        sendFindResult(0, 0);
        return;
    }
    // Update navigation state. The main process owns the index so it survives
    // across separate executeJavaScript calls (each runs in a fresh context).
    if (text !== findState.text) {
        findState.text = text;
        findState.index = 0;
    } else if (findState.matches > 0) {
        const total = findState.matches;
        findState.index = forward
            ? (findState.index + 1) % total
            : (findState.index - 1 + total) % total;
    }
    if (!findActiveWebContents || findActiveWebContents.isDestroyed()) {
        sendFindResult(0, 0);
        return;
    }
    const code = `(${MAB_FIND_IMPL})(${JSON.stringify(text)}, ${findState.index})`;
    try {
        findActiveWebContents.executeJavaScript(code)
            .then(result => {
                if (result && typeof result.matches === 'number') {
                    findState.matches = result.matches;
                    sendFindResult(result.activeMatchOrdinal || 0, result.matches);
                } else {
                    findState.matches = 0;
                    sendFindResult(0, 0);
                }
            })
            .catch(err => {
                console.warn('findInPage executeJavaScript failed:', err.message);
                sendFindResult(0, 0);
            });
    } catch (e) {
        console.warn('findInPage failed:', e.message);
        sendFindResult(0, 0);
    }
}

function sendFindResult(activeMatchOrdinal, matches) {
    if (findView && !findView.webContents.isDestroyed()) {
        findView.webContents.send('find-result', { activeMatchOrdinal, matches });
    }
}

// Ctrl+F / Cmd+F handling.
// IMPORTANT: this must NOT use globalShortcut. A system-wide hotkey hijacks Ctrl+F for
// every application whenever the register/unregister timing slips (focus detection under
// BaseWindow + WebContentsView is unreliable), and keeps affecting the whole system while
// any leftover process is alive. Instead, each content view intercepts Ctrl+F itself via
// before-input-event (see createView): scoped to that page only, it can never affect other
// software. The only trade-off is that the page needs keyboard focus — restored below
// whenever the window regains focus.
function setupWindowHooks() {
    // Put the keyboard back into the active content view when the window regains focus,
    // so Ctrl+F works immediately without clicking into the page first.
    mainWindow.on('focus', () => {
        const entry = currentViewKey && views.get(currentViewKey);
        if (entry && !entry.view.webContents.isDestroyed()) {
            try { entry.view.webContents.focus(); } catch (e) { }
        }
    });
    // The pronunciation panel is a top-level always-on-top window, so hide it whenever
    // focus leaves the whole app; but NOT when focus simply moves to it (user clicked in).
    // (The find bar is now a child view of the main window, so it follows the main window.)
    const hideFloatersOnLeave = () => {
        const focused = BrowserWindow.getFocusedWindow();
        if (focused === pronWin) return;
        if (pronWin && !pronWin.isDestroyed()) {
            try { pronWin.hide(); } catch (e) { }
        }
    };
    mainWindow.on('blur', hideFloatersOnLeave);
    mainWindow.on('minimize', hideFloatersOnLeave);
    mainWindow.on('hide', hideFloatersOnLeave);
}

// ---- IPC handlers for the find bar (from findbar.html) ----
ipcMain.on('find-text', (e, text, forward) => {
    findInPage(text, forward !== false);
});

ipcMain.on('find-clear', () => {
    clearPageFind();
    if (findView && !findView.webContents.isDestroyed()) {
        findView.webContents.send('find-result', { activeMatchOrdinal: 0, matches: 0 });
    }
});

ipcMain.on('find-hide-bar', () => {
    hideFindBar();
});

function switchView(viewKey) {
    const entry = views.get(viewKey);
    if (!entry || !mainWindow) return false;
    // Last line of defence: a protected bookmark tab can never become visible while locked,
    // no matter which path asks for it (startup restore, toolbar, menu, code).
    if (lockEnabled() && entry.bookmarkId) {
        const guardedBm = bookmarks.find(b => b.id === entry.bookmarkId);
        if (guardedBm && guardedBm.locked && !unlockedBookmarks.has(guardedBm.id)) {
            console.log('[lock] switchView blocked for protected tab:', viewKey);
            promptUnlock(() => switchView(viewKey), guardedBm.id);
            return false;
        }
    }
    if (currentViewKey === viewKey && entry.view.getVisible()) return true;

    // Hide the other views (keep them mounted so page state is preserved)
    for (const [key, item] of views) {
        item.view.setVisible(key === viewKey);
    }

    // Ensure it is mounted and brought to the top
    mainWindow.contentView.addChildView(entry.view);
    entry.view.setBounds(getContentArea());

    // The find bar is a sibling child view: adding the content view just put it in front of
    // (and visually hid) the bar. Re-raise it so an open find bar stays visible and keeps
    // receiving input across view switches.
    if (findBarVisible && findView && !findView.webContents.isDestroyed() && findViewAttached()) {
        try { mainWindow.contentView.addChildView(findView); } catch (e) { }
        positionFindBar();
    }

    // Work around an Electron quirk where the first time a WebContentsView becomes
    // visible its internal viewport can be smaller than the view bounds, leaving a
    // blank strip at the bottom. Re-apply the bounds once the renderer has laid out
    // and force a repaint so the page fills the entire content area.
    setTimeout(() => {
        if (!entry.view || entry.view.webContents.isDestroyed()) return;
        entry.view.setBounds(getContentArea());
        try { entry.view.webContents.invalidate(); } catch (e) { }
    }, 60);

    currentViewKey = viewKey;
    // Track idle time of protected content: switching away from it starts the timer,
    // returning to a protected tab resets it.
    if (lockEnabled()) {
        const switchedBm = entry.bookmarkId ? bookmarks.find(b => b.id === entry.bookmarkId) : null;
        if (switchedBm && switchedBm.locked && unlockedBookmarks.has(switchedBm.id)) {
            protectedIdleSince = 0;
        } else if (unlockedBookmarks.size > 0 && !protectedIdleSince) {
            protectedIdleSince = Date.now();
        }
    }
    // Ensure the newly activated view actually receives keyboard events
    // (Ctrl+F and other shortcuts are captured by the view's preload). Without
    // this, a freshly started window may have no focused WebContentsView and
    // Ctrl+F does nothing until the user clicks into the page first.
    try { entry.view.webContents.focus(); } catch (e) { }
    syncTitle();
    notifyRenderer('view-switched', viewKey);
    syncToolbar();
    syncMenu();

    // If the find bar is open, point it at the newly active view
    if (findBarVisible) {
        // Clear highlights on the previous view first
        clearPageFind();
        findActiveWebContents = entry.view.webContents;
        // Re-run the last query against the new page
        if (findActiveWebContents && !findActiveWebContents.isDestroyed()) {
            const q = lastFindQuery;
            if (q) findInPage(q, true);
        }
    }

    // Keep the custom toolbar row above any content view so it stays visible/clickable
    if (toolbarView && mainWindow.contentView) {
        try { mainWindow.contentView.addChildView(toolbarView); } catch (e) { }
        const w = mainWindow.getContentBounds().width;
        toolbarView.setBounds({ x: 0, y: 0, width: Math.max(0, w - RESIZE_GUTTER), height: TOOLBAR_H });
    }
    return true;
}

function notifyRenderer(channel, payload) {
    if (sidebarView && !sidebarView.webContents.isDestroyed()) {
        sidebarView.webContents.send(channel, payload);
    }
}

// The webContents of the currently active view (target of menu actions)
function getActiveWebContents() {
    if (!currentViewKey) return null;
    const entry = views.get(currentViewKey);
    if (!entry || entry.view.webContents.isDestroyed()) return null;
    return entry.view.webContents;
}

// About dialog (previously a native menu item; now triggered from the custom title bar)
function showAboutDialog() {
    const isZh = appConfig.lang === 'zh';
    const version = app.getVersion();
    const ico = (() => {
        const png = path.join(__dirname, 'assets', 'icon.png');
        return fs.existsSync(png) ? png : undefined;
    })();
    dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: isZh ? '关于 MAB' : 'About MAB',
        message: isZh ? 'Mervyn 的 AI 浏览器' : "Mervyn's AI Browser",
        detail: isZh
            ? `版本 ${version}\n\n基于 Electron 构建的多会话 AI 浏览器，可并排打开 ${servicesList.map(t => t.name).join('、')} 等，每个会话相互独立并保留登录态。\n\n© 2026 Mervyn`
            : `Version ${version}\n\nA multi-session AI browser built with Electron. Open ${servicesList.map(t => t.name).join(', ')} side by side in isolated, persistent sessions.\n\n© 2026 Mervyn`,
        buttons: isZh ? ['观看视频', '支持开发', '确定'] : ['Watch video', 'Sponsor', 'OK'],
        defaultId: 2,
        cancelId: 2,
        icon: ico,
        noLink: true
    }).then(({ response }) => {
        if (response === 0) shell.openExternal(VIDEO_URL);
        else if (response === 1) shell.openExternal(SPONSOR_URL);
    });
}

// Update check state
let updateAvailable = false; // Whether an update is available (set by checkForUpdate)
let latestVersion = ''; // Latest version string (set by checkForUpdate)

function compareVersions(a, b) {
    const pa = String(a).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b).replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || 0;
        const y = pb[i] || 0;
        if (x > y) return 1;
        if (x < y) return -1;
    }
    return 0;
}

function checkForUpdate() {
    const current = app.getVersion();
    fetch('https://api.github.com/repos/200890234/mab/releases/latest', {
        headers: { 'User-Agent': 'mab-updater' }
    }).then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }).then(data => {
        const tag = (data.tag_name || '').replace(/^v/, '');
        if (!tag) return;
        const newer = compareVersions(tag, current) > 0;
        if (newer !== updateAvailable || tag !== latestVersion) {
            updateAvailable = newer;
            latestVersion = tag;
            pushUpdateInfo();
        }
    }).catch(err => console.error('[update] check failed:', err));
}

// Check for updates on demand (triggered by the Help > Check for Updates menu item) and
// show a dialog with the result instead of jumping straight to the download page.
function checkForUpdateAndNotify() {
    const isZh = appConfig.lang === 'zh';
    const current = app.getVersion();
    fetch('https://api.github.com/repos/200890234/mab/releases/latest', {
        headers: { 'User-Agent': 'mab-updater' }
    }).then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
    }).then(data => {
        const tag = (data.tag_name || '').replace(/^v/, '');
        const body = data.body || '';
        const newer = compareVersions(tag, current) > 0;
        // Keep the silent state (badge + menu label) in sync
        if (newer !== updateAvailable || tag !== latestVersion) {
            updateAvailable = newer;
            latestVersion = tag;
            pushUpdateInfo();
        }
        if (newer) {
            dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: isZh ? '发现新版本' : 'Update Available',
                message: isZh ? `新版本 v${tag} 已发布` : `Version v${tag} is available`,
                detail: (isZh ? `当前版本：v${current}\n\n更新内容：\n` : `Current version: v${current}\n\nRelease notes:\n`) + body,
                buttons: [isZh ? '打开下载页' : 'Open Download', isZh ? '稍后' : 'Later'],
                noLink: true
            }).then(({ response }) => {
                if (response === 0) shell.openExternal('https://github.com/200890234/mab/releases/latest');
            });
        } else {
            dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: isZh ? '已是最新' : 'Up to Date',
                message: isZh ? `当前已是最新版本 v${current}` : `You are on the latest version v${current}`,
                buttons: [isZh ? '确定' : 'OK'],
                noLink: true
            });
        }
    }).catch(err => {
        console.error('[update] check failed:', err);
        dialog.showMessageBox(mainWindow, {
            type: 'error',
            title: isZh ? '检查更新失败' : 'Update Check Failed',
            message: isZh ? '无法连接到更新服务器，请稍后重试。' : 'Could not reach the update server. Please try again later.',
            buttons: [isZh ? '确定' : 'OK'],
            noLink: true
        });
    });
}

// Push update availability to the sidebar (HTML badge) and the custom title bar
function pushUpdateInfo() {
    if (sidebarView && !sidebarView.webContents.isDestroyed()) {
        sidebarView.webContents.send('update-info', { available: updateAvailable, version: latestVersion });
    }
}

// ---- Custom menu items exposed to the web toolbar (Plan 2: native menu removed) ----
// The toolbar.html renders File / View / Help as HTML dropdowns on the same row.
// These action handlers are invoked via IPC from toolbar-preload.js.
function getMenuItems() {
    const isZh = appConfig.lang === 'zh';
    const t = (en, zh) => (isZh ? zh : en);
    const wc = getActiveWebContents();

    const fileItems = [
        {
            label: t('New Session', '新建会话'),
            // submenu: each AI tool -> addSession(key)
            submenu: Object.entries(AI_TOOLS)
                .filter(([key]) => key !== 'customWeb')
                .map(([key, tool]) => ({
                    label: `${tool.icon || ''} ${tool.name}`.trim(),
                    action: 'new-session',
                    arg: key
                }))
        },
        { separator: true },
        {
            label: t('Close Current Tab', '关闭当前标签页'),
            action: 'close-current',
            disabled: !currentViewKey
        },
        {
            // English-only by design, independent of the UI language
            label: 'Lock Now',
            action: 'lock-now',
            disabled: !lockEnabled()
        },
        {
            label: t('Open services.json', '打开 services.json 配置文件'),
            action: 'open-services-json'
        },
        { separator: true },
        { label: t('Quit', '退出'), action: 'quit' }
    ];

    const viewItems = [
        { label: t('Back', '后退'), action: 'back', disabled: !wc || !wc.canGoBack() },
        { label: t('Forward', '前进'), action: 'forward', disabled: !wc || !wc.canGoForward() },
        { label: t('Reload', '重新加载'), action: 'reload' },
        { label: t('Force Reload', '强制重新加载'), action: 'force-reload' },
        { separator: true },
        { label: t('Reset Zoom', '重置缩放'), action: 'reset-zoom' },
        { label: t('Zoom In', '放大'), action: 'zoom-in' },
        { label: t('Zoom Out', '缩小'), action: 'zoom-out' },
        { separator: true },
        { label: t('Open DevTools', '打开开发者工具'), action: 'devtools' }
    ];

    const helpItems = [
        { label: t('Watch Intro Video', '观看介绍视频'), action: 'watch-video' },
        { separator: true },
        { label: t('Check for Updates', '检查更新'), action: 'check-update' },
        { label: t('About', '关于'), action: 'about' }
    ];

    return {
        labels: { file: t('File', '文件'), view: t('View', '视图'), help: t('Help', '帮助') },
        file: fileItems,
        view: viewItems,
        help: helpItems
    };
}

// Execute a menu action requested from the web toolbar.
function runMenuAction(action, arg) {
    const wc = getActiveWebContents();
    switch (action) {
        case 'new-session': if (arg) addSession(arg); break;
        case 'open-services-json': openServicesJsonFile(false); break;
        case 'lock-now': lockNow(); break;
        case 'close-current': {
            const entry = currentViewKey && views.get(currentViewKey);
            if (entry) {
                if (entry.toolKey === 'customWeb') closeWebTool(currentViewKey);
                else closeSession(currentViewKey);
            }
            break;
        }
        case 'quit': app.quit(); break;
        case 'back': if (wc && wc.canGoBack()) wc.goBack(); break;
        case 'forward': if (wc && wc.canGoForward()) wc.goForward(); break;
        case 'reload': if (wc) wc.reload(); break;
        case 'force-reload': if (wc) wc.reloadIgnoringCache(); break;
        case 'reset-zoom': if (wc) wc.setZoomLevel(0); break;
        case 'zoom-in': if (wc) wc.setZoomLevel(wc.getZoomLevel() + 1); break;
        case 'zoom-out': if (wc) wc.setZoomLevel(wc.getZoomLevel() - 1); break;
        case 'devtools': if (wc) wc.toggleDevTools(); break;
        case 'check-update': checkForUpdateAndNotify(); break;
        case 'about': showAboutDialog(); break;
        case 'watch-video': shell.openExternal(VIDEO_URL); break;
    }
}

// Push the current menu items to the web toolbar (called on startup, language change, and
// whenever the active web-contents changes so enabled/disabled states stay correct).
function syncMenu() {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
        toolbarView.webContents.send('menu-items', getMenuItems());
    }
}

// Convert our custom menu item tree to an Electron Menu template for native popup menus.
function itemsToMenuTemplate(items) {
    return items.map(it => {
        if (it.separator) return { type: 'separator' };
        if (it.submenu) {
            return { label: it.label, submenu: itemsToMenuTemplate(it.submenu) };
        }
        return {
            label: it.label,
            enabled: !it.disabled,
            click: () => {
                runMenuAction(it.action, it.arg);
                syncMenu();
            }
        };
    });
}

function buildPopupMenu(type) {
    const items = (getMenuItems()[type] || []);
    return Menu.buildFromTemplate(itemsToMenuTemplate(items));
}

// Name prompt for creating/renaming a bookmark group. Uses a small dedicated window: the
// sidebar layout turned out to be unreliable for this (the prompt could be clipped or never
// shown), while a BrowserWindow is simple and always visible.
let pendingGroupPrompt = null;
let groupNameWin = null;

function openGroupNameWindow(mode, groupId = null, bookmarkId = null) {
    pendingGroupPrompt = { mode, groupId, bookmarkId };
    if (groupNameWin && !groupNameWin.isDestroyed()) {
        groupNameWin.focus();
        return;
    }
    const g = groupId ? bookmarkGroups.find(x => x.id === groupId) : null;
    const isRename = mode === 'rename';
    groupNameWin = new BrowserWindow({
        width: 330,
        height: 165,
        resizable: false,
        minimizable: false,
        maximizable: false,
        autoHideMenuBar: true,
        title: isRename
            ? (appConfig.lang === 'zh' ? '重命名分组' : 'Rename group')
            : (appConfig.lang === 'zh' ? '新建分组' : 'New group'),
        webPreferences: {
            preload: path.join(__dirname, 'groupname-preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });
    groupNameWin.setBackgroundColor(appConfig.theme === 'light' ? '#ECEFF4' : '#1e1e1e');
    groupNameWin.loadFile(path.join(__dirname, 'groupname.html'), {
        query: { mode, value: g ? g.name : '' }
    });
    groupNameWin.on('closed', () => {
        groupNameWin = null;
        pendingGroupPrompt = null;
    });
    groupNameWin.webContents.on('did-finish-load', () => {
        if (!groupNameWin || groupNameWin.isDestroyed()) return;
        try { groupNameWin.webContents.send('theme-changed', appConfig.theme); } catch (e) {}
        try { groupNameWin.webContents.send('lang-changed', appConfig.lang); } catch (e) {}
    });
}

function promptGroupName(mode, groupId = null, bookmarkId = null) {
    console.log('[group] prompt requested:', mode, groupId, bookmarkId);
    openGroupNameWindow(mode, groupId, bookmarkId);
}

// Applies whatever the prompt was collecting (create with optional bookmark assignment, or rename)
function applyGroupName(name) {
    const p = pendingGroupPrompt;
    pendingGroupPrompt = null;
    if (!p) return;
    const n = String(name || '').trim();
    if (!n) return;
    if (p.mode === 'rename') {
        renameBookmarkGroup(p.groupId, n);
    } else {
        const g = addBookmarkGroup(n);
        if (g && p.bookmarkId) setBookmarkGroup(p.bookmarkId, g.id);
    }
}

// Native context menu for a toolbar bookmark (kind='bookmark') or an ad-hoc web-tool tab
// (kind='tool'). Bookmark tabs show Edit/Remove; ad-hoc tabs can be converted into bookmarks.
function showCtxPopup(kind, id, x, y) {
    if (!mainWindow) return;
    const isZh = appConfig.lang === 'zh';
    const t = (en, zh) => (isZh ? zh : en);
    let template = [];
    if (kind === 'bookmark') {
        const bm = bookmarks.find(b => b.id === id);
        if (!bm) return;
        const tabKey = findBookmarkTab(id);
        template = [
            tabKey
                ? { label: t('Close Tab', '关闭标签'), click: () => closeWebTool(tabKey) }
                : { label: t('Open', '打开'), click: () => openBookmark(id) },
            { type: 'separator' },
            { label: t('Edit…', '编辑…'), click: () => notifyToolbar('bookmark-edit', id, bm.name, bm.url, bm.group || null) },
            {
                label: t('Move to group', '移动到分组'),
                submenu: [
                    {
                        label: t('No group', '不分组'),
                        type: 'checkbox',
                        checked: !bm.group,
                        click: () => setBookmarkGroup(id, null)
                    },
                    ...bookmarkGroups.map(g => ({
                        label: g.name,
                        type: 'checkbox',
                        checked: bm.group === g.id,
                        click: () => setBookmarkGroup(id, g.id)
                    })),
                    { type: 'separator' },
                    { label: t('New group…', '新建分组…'), click: () => promptGroupName('create', null, id) }
                ]
            },
            {
                // English-only by design (security feature), independent of the UI language.
                // Not disabled when no password exists: clicking it opens the setup window and
                // flags this bookmark as soon as the password is saved.
                label: bm.locked ? 'Remove Password Protection' : 'Require Password',
                click: () => {
                    if (!lockEnabled()) {
                        openLockWindow('set', () => toggleBookmarkLock(id));
                        return;
                    }
                    if (bm.locked) {
                        // Removing protection always requires the password, even when unlocked
                        openLockWindow('unprotect', () => toggleBookmarkLock(id));
                        return;
                    }
                    toggleBookmarkLock(id);
                }
            },
            { type: 'separator' },
            { label: t('Remove Bookmark', '移除书签'), click: () => removeBookmark(id) }
        ];
    } else if (kind === 'grouplist') {
        // One folder button lists every group; each group cascades into its bookmarks + actions
        const buildGroupEntry = (g) => {
            const items = bookmarks.filter(b => b.group === g.id);
            const submenu = items.length
                ? items.map(bm => {
                    const tabKey = findBookmarkTab(bm.id);
                    const bmMenu = [
                        {
                            label: tabKey ? t('Focus Tab', '切换到标签') : t('Open', '打开'),
                            click: () => openBookmark(bm.id)
                        }
                    ];
                    if (tabKey) bmMenu.push({ label: t('Close Tab', '关闭标签'), click: () => closeWebTool(tabKey) });
                    bmMenu.push({ type: 'separator' });
                    bmMenu.push({ label: t('Edit…', '编辑…'), click: () => notifyToolbar('bookmark-edit', bm.id, bm.name, bm.url, bm.group || null) });
                    bmMenu.push({ label: t('Remove Bookmark', '移除书签'), click: () => removeBookmark(bm.id) });
                    return {
                        label: (lockEnabled() && bm.locked ? '🔒 ' : '') + bm.name + (tabKey ? '  · open' : ''),
                        submenu: bmMenu
                    };
                })
                : [{ label: t('(empty)', '（空）'), enabled: false }];
            submenu.push({ type: 'separator' });
            submenu.push({ label: t('Rename…', '重命名…'), click: () => promptGroupName('rename', g.id) });
            submenu.push({ label: t('Delete group', '删除分组'), click: () => removeBookmarkGroup(g.id) });
            return { label: g.name, submenu };
        };
        template = bookmarkGroups.length
            ? bookmarkGroups.map(buildGroupEntry)
            : [{ label: t('No groups yet', '还没有分组'), enabled: false }];
        template.push({ type: 'separator' });
        template.push({ label: t('New group…', '新建分组…'), click: () => promptGroupName('create') });
    } else {
        const entry = views.get(id);
        if (!entry || entry.toolKey !== 'customWeb') return;
        const url = getLiveURL(entry) || entry.view.webContents.getURL() || '';
        template = [
            { label: t('Add to Bookmarks', '收藏'), click: () => addBookmark(url, entry.name) },
            { type: 'separator' },
            { label: t('Close Tab', '关闭标签'), click: () => closeWebTool(id) }
        ];
    }
    Menu.buildFromTemplate(template).popup({ window: mainWindow, x, y });
}

// Right-click context menu (bound to a specific WebContentsView)
function attachContextMenu(view) {
    const wc = view.webContents;

    wc.on('context-menu', (_e, params) => {
        const sel = (params.selectionText || '').trim();
        const tpl = [];
        // Link / image actions first, worded so they cannot be confused with "Copy page URL"
        if (params.linkURL) {
            tpl.push({
                label: appConfig.lang === 'zh' ? '复制链接地址' : 'Copy Link Address',
                click: () => { try { clipboard.writeText(params.linkURL); } catch (e) { } }
            });
            if (/^https?:/i.test(params.linkURL)) {
                tpl.push({
                    label: appConfig.lang === 'zh' ? '在新标签页打开链接' : 'Open Link in New Tab',
                    click: () => addWebTool(params.linkURL, null, { activate: true })
                });
            }
            tpl.push({ type: 'separator' });
        }
        if (params.mediaType === 'image' && params.srcURL) {
            tpl.push({
                label: appConfig.lang === 'zh' ? '复制图片地址' : 'Copy Image Address',
                click: () => { try { clipboard.writeText(params.srcURL); } catch (e) { } }
            });
            tpl.push({ type: 'separator' });
        }
        tpl.push(
            {
                label: 'Back',
                enabled: wc.canGoBack(),
                click: () => wc.canGoBack() && wc.goBack()
            },
            {
                label: 'Forward',
                enabled: wc.canGoForward(),
                click: () => wc.canGoForward() && wc.goForward()
            },
            {
                label: 'Reload',
                click: () => wc.reload()
            },
            { type: 'separator' },
            { role: 'copy', enabled: params.editFlags.canCopy, label: 'Copy' },
            { role: 'paste', enabled: params.editFlags.canPaste, label: 'Paste' },
            { role: 'cut', enabled: params.editFlags.canCut, label: 'Cut' },
            { role: 'selectAll', label: 'Select All' },
            { type: 'separator' },
            {
                label: 'Open DevTools Here',
                click: () => wc.toggleDevTools()
            },
            { type: 'separator' },
            {
                label: appConfig.lang === 'zh' ? '复制页面地址' : 'Copy page URL',
                click: () => { try { clipboard.writeText(wc.getURL()); } catch (e) { } }
            }
        );
        if (sel) {
            tpl.push({ type: 'separator' });
            // "Pronunciation" only makes sense for a word (phonetic lookup)
            if (looksLikeWord(sel)) {
                tpl.push({
                    label: appConfig.lang === 'zh' ? '查看发音' : 'Pronunciation',
                    click: () => showPronunciation(wc, params.x, params.y, 'phonetic')
                });
            }
            tpl.push({
                label: appConfig.lang === 'zh' ? '朗读' : 'Read aloud',
                click: () => showPronunciation(wc, params.x, params.y, 'read')
            });
        }
        const menu = Menu.buildFromTemplate(tpl);
        menu.popup();
    });
}

// ---------------- Pronunciation (select-word -> phonetic + neural TTS) ----------------

let pronWin = null;
let pronActiveWebContents = null;
const edgeTts = require('./tts-edge');

function isChinese(text) {
    return /[一-鿿]/.test(text);
}
// A "word" for phonetic lookup: no spaces, reasonably short, single script.
function looksLikeWord(text) {
    const t = text.trim();
    if (t.length > 40) return false;
    if (/\s/.test(t)) return false;
    // pure ascii word (allow apostrophes/hyphens) or pure CJK
    return /^[A-Za-z][A-Za-z'’-]*$/.test(t) || /^[一-鿿]+$/.test(t);
}

function hasSel(wc) {
    return wc.executeJavaScript("window.getSelection ? window.getSelection().toString() : ''")
        .then(s => (s || '').trim());
}

// Fetch phonetics for a word. Returns { phonetics:[{pos,text}], audioUrl, note }.
async function fetchPhonetics(text) {
    const word = text.trim();
    if (isChinese(word)) {
        // Chinese: show pinyin with tone marks (multiple chars -> space separated).
        const py = pinyin(word, { toneType: 'symbol', type: 'array' }).join(' ');
        return { phonetics: [{ text: py }], audioUrl: null, note: '' };
    }
    // English word via Free Dictionary API (free, no key).
    const url = 'https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word.toLowerCase());
    console.log('[Phonetic Lookup]', { word, url });
    try {
        let statusCode = null;
        const resp = await new Promise((resolve, reject) => {
            https.get(url, res => {
                statusCode = res.statusCode;
                if (res.statusCode !== 200) {
                    let body = '';
                    res.setEncoding('utf8');
                    res.on('data', d => body += d);
                    return reject(new Error('status ' + res.statusCode + ': ' + body));
                }
                let body = '';
                res.setEncoding('utf8');
                res.on('data', d => body += d);
                res.on('end', () => resolve(body));
            }).on('error', reject);
        });
        console.log('[Phonetic Response Status]', statusCode);
        const data = JSON.parse(resp);
        const entries = Array.isArray(data) ? data : [];
        const phonetics = [];
        let audioUrl = null;
        for (const e of entries) {
            const pos = e.partOfSpeech || '';
            const phs = e.phonetics || [];
            for (const p of phs) {
                if (p.text) phonetics.push({ pos, text: p.text });
                if (!audioUrl && p.audio) audioUrl = p.audio.startsWith('http') ? p.audio : 'https:' + p.audio;
            }
            if (phonetics.length >= 3) break;
        }
        if (phonetics.length) return { phonetics: phonetics.slice(0, 3), audioUrl, note: '' };
        return { phonetics: [], audioUrl: null, note: '（无音标）' };
    } catch (e) {
        // 调试日志：打印错误详情
        console.error('[Phonetic Lookup Error]', {
            word,
            url,
            error: e.message || e,
            stack: e.stack ? e.stack.split('\n').slice(0, 3).join('\n') : 'N/A'
        });
        return { phonetics: [], audioUrl: null, note: '（音标获取失败，可朗读）' };
    }
}

// Synthesize speech via Edge online neural TTS, returns base64 mp3.
async function speakText(text, lang) {
    const voice = lang === 'zh' ? 'zh-CN-XiaoxiaoNeural' : 'en-US-AriaNeural';
    const buf = await edgeTts.tts(text, { voice });
    return buf.toString('base64');
}

// Open (or reposition) the pronunciation floating panel near the cursor,
// performing the requested action (phonetic lookup or read-aloud).
async function showPronunciation(wc, x, y, mode) {
    const sel = await hasSel(wc);
    if (!sel) return;
    pronActiveWebContents = wc;
    openPronWindow();
    if (!pronWin || pronWin.isDestroyed()) return;

    // Position near the cursor. params.x/y are in the view's CSS coordinate space,
    // which already accounts for page zoom. Translate into main-window content bounds.
    const ca = getContentArea();
    const b = mainWindow.getContentBounds();
    let px = b.x + ca.x + x + 4;
    let py = b.y + ca.y + y + 8;
    const { width: pw, height: ph } = pronWin.getBounds();
    const maxX = b.x + b.width - pw - 8;
    const maxY = b.y + b.height - ph - 8;
    if (px > maxX) px = maxX;
    if (py > maxY) py = maxY;
    if (py < b.y + ca.y) py = b.y + ca.y;
    pronWin.setPosition(Math.round(px), Math.round(py));
    if (!pronWin.isVisible()) pronWin.show();

    const lang = isChinese(sel) ? 'zh' : 'en';
    if (mode === 'phonetic') {
        const info = await fetchPhonetics(sel);
        pronSend('pron-show', { text: sel, ...info });
    } else {
        // Read aloud: show the text, then ask main to synthesize and stream audio back.
        pronSend('pron-show', { text: sel, phonetics: [], note: '' });
        try {
            const b64 = await speakText(sel, lang);
            pronSend('pron-audio', b64);
        } catch (e) {
            console.error('[pron] tts failed:', e);
            pronSend('pron-audio', '');
        }
    }
}

// Safely send IPC to the pronunciation window (no-op if it was closed).
function pronSend(channel, data) {
    if (pronWin && !pronWin.isDestroyed()) {
        try { pronWin.webContents.send(channel, data); } catch (e) { }
    }
}

function openPronWindow() {
    if (pronWin && !pronWin.isDestroyed()) return;
    try {
        pronWin = new BrowserWindow({
            width: 360,
            height: 56,
            frame: false,
            transparent: true,
            resizable: false,
            movable: false,
            skipTaskbar: true,
            alwaysOnTop: true,
            show: false,
            title: 'Pronunciation',
            webPreferences: { nodeIntegration: true, contextIsolation: false }
        });
        pronWin.setBackgroundColor('#00000000');
        pronWin.webContents.loadFile(path.join(__dirname, 'pronunciation.html'));
        pronWin.on('closed', () => { pronWin = null; });
        pronWin.webContents.on('did-finish-load', () => {
            if (!pronWin || pronWin.isDestroyed()) return;
            try { pronWin.webContents.send('theme-changed', appConfig.theme); } catch (e) { }
        });
        // When it loses focus (user clicked the page / another app), return keyboard
        // focus to the underlying page so its inputs stay typeable, then hide.
        pronWin.on('blur', () => {
            if (pronActiveWebContents && !pronActiveWebContents.isDestroyed()) {
                try { pronActiveWebContents.focus(); } catch (e) { }
            }
            try { pronWin.hide(); } catch (e) { }
        });
    } catch (e) {
        console.error('[pron] openPronWindow failed:', e);
        pronWin = null;
    }
}

ipcMain.on('pron-play-tts', (_e, text) => {
    if (!pronWin || pronWin.isDestroyed()) return;
    const lang = isChinese(text) ? 'zh' : 'en';
    speakText(text, lang)
        .then(b64 => pronSend('pron-audio', b64))
        .catch(() => pronSend('pron-audio', ''));
});

ipcMain.on('pron-hide', () => {
    if (pronWin && !pronWin.isDestroyed()) { try { pronWin.hide(); } catch (e) { } }
});

function serializeView(key, entry) {
    const tool = AI_TOOLS[entry.toolKey];
    return {
        key,
        toolKey: entry.toolKey,
        name: entry.name,
        icon: tool ? tool.icon : '🌐',
        logo: tool ? (tool.logo || null) : null,
        color: tool ? tool.color : '#888888'
    };
}

// Rename a session tab (only changes the display name; does not affect partition/login state)
function renameSession(viewKey, newName) {
    const entry = views.get(viewKey);
    if (!entry) return;
    const trimmed = String(newName || '').trim();
    if (!trimmed) return;
    entry.name = trimmed;
    notifyRenderer('view-renamed', { key: viewKey, name: trimmed });
    if (viewKey === currentViewKey) syncTitle();
    saveStateNow();
}

function reorderView(fromKey, toKey, after = false) {
    if (fromKey === toKey) return;
    if (!views.has(fromKey) || !views.has(toKey)) return;
    if (views.get(fromKey).toolKey !== views.get(toKey).toolKey) return; // only allow reordering within the same group
    const entry = views.get(fromKey);
    views.delete(fromKey);
    const newMap = new Map();
    for (const [k, v] of views) {
        if (k === toKey) {
            if (after) {
                // Insert after toKey: put toKey first, then fromKey
                newMap.set(k, v);
                newMap.set(fromKey, entry);
            } else {
                // Insert before toKey: put fromKey first, then toKey
                newMap.set(fromKey, entry);
                newMap.set(k, v);
            }
        } else {
            newMap.set(k, v);
        }
    }
    // Fallback (should not trigger in practice)
    if (!newMap.has(fromKey)) newMap.set(fromKey, entry);
    views = newMap;
    saveStateNow();
    notifyRenderer('state-sync', {
        tools: Object.fromEntries(
            Object.entries(AI_TOOLS).map(([k, t]) => [k, { name: t.name, icon: t.icon, color: t.color, logo: t.logo || null }])
        ),
        views: [...views].map(([key, e]) => serializeView(key, e)),
        activeKey: currentViewKey
    });
}

function addSession(toolKey, { notify = true, activate = true, restore = null } = {}) {
    const tool = AI_TOOLS[toolKey];
    if (!tool || !mainWindow) return null;

    let viewKey, partitionName, name;

    if (restore) {
        // On restore, must reuse the original key and partition, otherwise saved login state can't be read
        viewKey = restore.key;
        partitionName = restore.partition;
        name = restore.name || tool.name;
        if (views.has(viewKey)) return null; // prevent duplicate restore
    } else {
        // Globally incrementing sequence; keys are never reused, to avoid overwriting existing views
        seqCounter += 1;
        viewKey = `${toolKey}-${seqCounter}`;
        // The same AI tool shares one partition, so login state is reused across new tabs (no re-login)
        partitionName = `${toolKey}_account`;
        let ordinal = 1;
        for (const entry of views.values()) {
            if (entry.toolKey === toolKey) ordinal += 1;
        }
        name = `${tool.name} #${ordinal}`;
    }

    const view = createView(tool, partitionName, restore && restore.url);

    // Diagnostics: on restore, print the number of saved cookies for this partition to confirm login state persistence
    if (restore) {
        const sess = session.fromPartition(partitionName);
        sess.cookies.get({}).then(cookies => {
            console.log(`[persist] restore ${toolKey} (${partitionName}): found ${cookies.length} cookies, url=${restore.url}`);
        }).catch(() => { });
    }
    const entry = {
        view,
        toolKey,
        name,
        partition: partitionName
    };
    views.set(viewKey, entry);

    mainWindow.contentView.addChildView(view);
    view.setBounds(getContentArea());
    view.setVisible(false);

    if (notify) notifyRenderer('view-created', serializeView(viewKey, entry));
    if (activate) switchView(viewKey);
    saveStateNow();
    return viewKey;
}

function destroyView(entry) {
    try {
        const wc = entry.view.webContents;
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.contentView.removeChildView(entry.view);
        }
        // WebContentsView has no destroy(); closing its webContents is enough to release it
        if (!wc.isDestroyed()) wc.close();
    } catch (err) {
        console.error('failed to destroy view:', err);
    }
}

function closeSession(viewKey) {
    if (views.size <= 1) {
        notifyRenderer('show-notification', 'Keep at least one session open');
        return;
    }
    const entry = views.get(viewKey);
    if (!entry) return;

    const toolName = (AI_TOOLS[entry.toolKey] && AI_TOOLS[entry.toolKey].name) || entry.toolKey;
    const zh = appConfig.lang === 'zh';
    const response = dialog.showMessageBoxSync(mainWindow, {
        type: 'question',
        buttons: zh ? ['关闭', '取消'] : ['Close', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        title: zh ? '关闭会话' : 'Close session',
        message: zh ? `关闭“${entry.name || toolName}”？` : `Close "${entry.name || toolName}"?`,
        detail: zh
            ? '会话标签页将被移除。登录状态会保留，重新打开同一 AI 工具即可恢复。'
            : 'The session tab will be removed. Login state is kept and can be restored by reopening the same AI tool.',
    });
    // showMessageBoxSync returns a button index (number); Cancel is 1, selecting it aborts the close
    if (response === 1) return;

    // Note: actively closing a tab no longer clears login state; login data is auto-persisted by the
    // persist: partition. Reopening the same AI tool (same partition) keeps the login state. To fully
    // clear an account's data, the user must trigger it explicitly.
    destroyView(entry);
    views.delete(viewKey);

    if (currentViewKey === viewKey) {
        currentViewKey = null;
        const nextKey = views.keys().next().value;
        if (nextKey) switchView(nextKey);
    }
    notifyRenderer('view-closed', viewKey);
    saveStateNow();
}

// ---------------- Custom web toolbar ----------------
// Adds an arbitrary web page as a top-toolbar tab. These tabs live in the same `views` map as AI
// sessions, so switching keeps them mounted and state is preserved; closing destroys the renderer.
function addWebTool(url, title, { restore = null, activate = true, notify = true, bookmarkId = null, partitionName = null } = {}) {
    if (!mainWindow) return null;

    const viewKey = restore ? restore.key : `webtool-${++seqCounter}`;
    // Bookmark tabs get a stable per-bookmark partition (`bookmark_<id>`) so their login state
    // survives closing the tab — essential for daily check-in sites. Ad-hoc tabs keep the
    // per-key partition as before (closing one orphans it, which cache cleanup collects).
    const part = restore ? restore.partition : (partitionName || `webtool_${viewKey}`);
    // Use the supplied title when available; otherwise fall back to the host name (more
    // recognizable than a generic "Web"), and let the real page title take over once loaded.
    let name = restore ? restore.name : (title || hostFromUrl(url) || 'Web');
    const tool = AI_TOOLS.customWeb;

    const view = createView(tool, part, url || restore?.url || tool.url);
    const entry = {
        view,
        toolKey: 'customWeb',
        name,
        partition: part,
        bookmarkId: restore ? (restore.bookmarkId || null) : bookmarkId
    };
    views.set(viewKey, entry);

    // For freshly opened ad-hoc web tools (not restored, not bookmarks), adopt the page's real
    // title as the tab name once it loads, so the toolbar label reads e.g. "百度一下" instead of
    // the raw host. Bookmark tabs keep the bookmark's own name so it never drifts on navigation.
    if (!restore && !bookmarkId) {
        let titleAdopted = false;
        view.webContents.on('page-title-updated', (_e, pageTitle) => {
            if (titleAdopted) return;
            const trimmed = String(pageTitle || '').trim();
            if (!trimmed) return;
            titleAdopted = true;
            entry.name = trimmed;
            notifyRenderer('view-renamed', { key: viewKey, name: trimmed });
            if (viewKey === currentViewKey) syncTitle();
            syncToolbar();
        });
    }

    mainWindow.contentView.addChildView(view);
    view.setBounds(getContentArea());
    view.setVisible(false);

    syncToolbar();
    if (activate) switchView(viewKey);
    if (notify) saveStateNow();
    return viewKey;
}

// ---------------- Toolbar bookmarks ("favorites") ----------------
// Persistent shortcuts in the top toolbar (e.g. daily check-in sites). Clicking a bookmark
// opens a tab in its dedicated `bookmark_<id>` partition, or focuses the already-open one.
function findBookmarkTab(id) {
    for (const [key, entry] of views) {
        if (entry.toolKey === 'customWeb' && entry.bookmarkId === id) return key;
    }
    return null;
}

// ---------------- Bookmark password lock ----------------
// A single global password protects only the bookmarks flagged with `locked: true`.
// Unlock state is per-run: restarts, OS lock/suspend and idle time re-lock it.
// Locking never destroys pages — it only switches away from protected tabs, so unlocking
// resumes exactly where the user left off (no reload, no lost conversation).
// Bookmarks unlocked during this run, tracked per bookmark: unlocking one protected bookmark
// never unlocks another one. A password prompt records which bookmark it is for.
const unlockedBookmarks = new Set();
let lockPendingBookmark = null;
let lockWin = null;
let lockWinMode = null;     // 'unlock' | 'set' | 'reset' (current password window purpose)
let lockPendingAction = null;

function lockEnabled() {
    const l = appConfig.lock;
    return !!(l && l.enabled && l.hash && l.salt);
}

function setLockPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
    appConfig = saveConfig({ lock: { ...appConfig.lock, enabled: true, hash, salt } });
    // Enabling protection puts the app back into the locked state, so the very next
    // protected bookmark asks for the password (otherwise a fresh password would appear
    // to have no effect until the next restart).
    unlockedBookmarks.clear();
    lockPendingBookmark = null;
    mabBlurredAt = 0; // typing the new password is activity, don't count the prompt time
    protectedIdleSince = 0;
    hideProtectedTabs();
    syncToolbar();
    return true;
}

function verifyLockPassword(password) {
    if (!lockEnabled()) return false;
    try {
        const actual = crypto.scryptSync(String(password || ''), appConfig.lock.salt, 64);
        const expected = Buffer.from(appConfig.lock.hash, 'hex');
        return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    } catch (e) {
        return false;
    }
}

// Turning the lock off removes the password and every per-bookmark protection flag
function clearLockPassword() {
    appConfig = saveConfig({ lock: { ...appConfig.lock, enabled: false, hash: '', salt: '' } });
    unlockedBookmarks.clear();
    lockPendingBookmark = null;
    for (const bm of bookmarks) delete bm.locked;
    syncBookmarks();
    syncToolbar();
    saveStateNow();
}

function isBookmarkProtected(bm) {
    return !!(lockEnabled() && bm && bm.locked);
}

function toggleBookmarkLock(id) {
    if (!lockEnabled()) return;
    const bm = bookmarks.find(b => b.id === id);
    if (!bm) return;
    if (bm.locked) {
        delete bm.locked;
        unlockedBookmarks.delete(id);
    } else {
        bm.locked = true;
        // Marking a tab in front as protected leaves it immediately while it is locked
        if (!unlockedBookmarks.has(id)) hideProtectedTabs();
    }
    syncBookmarks();
    syncToolbar();
    saveStateNow();
}

// If a protected tab is in front, switch to a non-protected one (or blank the content area)
function hideProtectedTabs() {
    const entry = currentViewKey ? views.get(currentViewKey) : null;
    const currentBm = entry && entry.bookmarkId ? bookmarks.find(b => b.id === entry.bookmarkId) : null;
    console.log('[lock] hideProtectedTabs: current=', currentViewKey, 'bm=', currentBm && currentBm.id, 'locked=', !!(currentBm && currentBm.locked));
    if (!(currentBm && currentBm.locked && !unlockedBookmarks.has(currentBm.id))) return;
    const nextKey = [...views.keys()].find((k) => {
        const e = views.get(k);
        const b = e && e.bookmarkId ? bookmarks.find(x => x.id === e.bookmarkId) : null;
        return !(b && b.locked && !unlockedBookmarks.has(b.id));
    });
    if (nextKey) {
        switchView(nextKey);
    } else {
        for (const e of views.values()) e.view.setVisible(false);
        currentViewKey = null;
        syncTitle();
        notifyRenderer('view-switched', null);
    }
}

function lockNow() {
    if (!lockEnabled() || unlockedBookmarks.size === 0) return false;
    unlockedBookmarks.clear();
    lockPendingBookmark = null;
    protectedIdleSince = 0;
    hideProtectedTabs();
    syncToolbar();
    notifyToolbar('lock-state', { enabled: true, unlocked: false });
    return true;
}

function openLockWindow(mode, cb) {
    lockWinMode = mode;
    lockPendingAction = typeof cb === 'function' ? cb : null;
    if (lockWin && !lockWin.isDestroyed()) {
        // Reuse the window, but reload it so the requested mode / has-password state is right
        lockWin.loadFile(path.join(__dirname, 'lock.html'), { query: { mode, has: lockEnabled() ? '1' : '0' } });
        lockWin.show();
        lockWin.focus();
        return;
    }
    try {
        lockWin = new BrowserWindow({
            width: 380,
            height: 210,
            resizable: false,
            minimizable: false,
            maximizable: false,
            autoHideMenuBar: true,
            title: mode === 'set' ? 'Set Bookmark Password' : 'Unlock Bookmarks',
            // NOTE: no `parent` here — mainWindow is a BaseWindow, and BrowserWindow's `parent`
            // option requires a BrowserWindow; passing it made window creation throw silently.
            webPreferences: {
                preload: path.join(__dirname, 'lock-preload.js'),
                nodeIntegration: false,
                contextIsolation: true
            }
        });
    } catch (e) {
        console.error('[lock] failed to create password window:', e);
        lockWin = null;
        return;
    }
    lockWin.setBackgroundColor(appConfig.theme === 'light' ? '#ECEFF4' : '#1e1e1e');
    // Show explicitly once the page is ready (the window has no parent to anchor to)
    lockWin.once('ready-to-show', () => {
        if (!lockWin || lockWin.isDestroyed()) return;
        lockWin.show();
        lockWin.focus();
    });
    lockWin.webContents.on('preload-error', (_e, preloadPath, error) => {
        console.error('[lock] preload error:', preloadPath, error);
    });
    lockWin.webContents.on('console-message', (...args) => {
        const msg = args[1] && typeof args[1] === 'object' ? args[1].message : args[2];
        if (msg) console.log('[lock-renderer]', msg);
    });
    lockWin.webContents.on('did-fail-load', (_e, code, desc) => {
        console.error('[lock] password window failed to load:', code, desc);
    });
    console.log('[lock] password window created, mode=', mode);
    lockWin.on('close', () => {
        console.log('[lock] window close event fired, destroyed=', lockWin && lockWin.isDestroyed());
    });
    lockWin.on('closed', () => {
        console.log('[lock] password window closed. stack:\n' + new Error('closed').stack);
        lockWin = null;
        lockWinMode = null;
        lockPendingAction = null;
        lockPendingBookmark = null;
    });
    lockWin.loadFile(path.join(__dirname, 'lock.html'), { query: { mode, has: lockEnabled() ? '1' : '0' } });
    lockWin.webContents.on('did-finish-load', () => {
        if (!lockWin || lockWin.isDestroyed()) return;
        try { lockWin.webContents.send('theme-changed', appConfig.theme); } catch (e) { }
        try { lockWin.webContents.send('lang-changed', appConfig.lang); } catch (e) { }
    });
}

function promptUnlock(cb, bookmarkId = null) {
    console.log('[lock] promptUnlock: enabled=', lockEnabled(), 'unlockedCount=', unlockedBookmarks.size, 'for=', bookmarkId);
    if (!lockEnabled()) { if (cb) cb(); return; }
    lockPendingBookmark = bookmarkId;
    openLockWindow('unlock', cb);
}

// Timestamp of the last moment MAB lost focus (0 = currently focused). Used so that
// "idle" also counts time spent in other applications, not just missing keyboard input.
let mabBlurredAt = 0;
// Timestamp of the last moment protected content left the foreground (0 = a protected tab
// is in front, or nothing is unlocked). Keeping protected tabs in the background counts as
// idle even while the user keeps using MAB elsewhere.
let protectedIdleSince = 0;

// Idle / session-lock detection: only active while an unlock session is in effect
function setupBookmarkLock() {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.on('focus', () => { mabBlurredAt = 0; });
        mainWindow.on('blur', () => { mabBlurredAt = Date.now(); });
    }
    setInterval(() => {
        if (!lockEnabled() || unlockedBookmarks.size === 0) return;
        try {
            const idleMs = appConfig.lock.idleMinutes * 60000;
            // Idle means any of: protected tabs in the background, MAB not focused, or no
            // keyboard/mouse input at all while both are in front.
            let idleFor = 0;
            if (mabBlurredAt) idleFor = Date.now() - mabBlurredAt;
            if (protectedIdleSince) idleFor = Math.max(idleFor, Date.now() - protectedIdleSince);
            if (!mabBlurredAt && !protectedIdleSince) idleFor = powerMonitor.getSystemIdleTime() * 1000;
            if (idleFor >= idleMs) {
                console.log('[lock] auto lock, idle for', Math.round(idleFor / 1000), 's, blurred=', !!mabBlurredAt, 'protectedBg=', !!protectedIdleSince);
                lockNow();
            }
        } catch (e) { /* ignore */ }
    }, 15000);
    try {
        powerMonitor.on('lock-screen', () => lockNow());
        powerMonitor.on('suspend', () => lockNow());
    } catch (e) { /* ignore */ }
}

function syncBookmarks() {
    notifyToolbar('bookmarks-sync', bookmarks);
    notifyToolbar('groups-sync', bookmarkGroups);
}

// ---------------- Bookmark groups (single level) ----------------
function addBookmarkGroup(name) {
    const n = String(name || '').trim();
    if (!n) return null;
    bookmarkGroupSeq += 1;
    const g = { id: `bg-${bookmarkGroupSeq}`, name: n };
    bookmarkGroups.push(g);
    syncBookmarks();
    saveStateNow();
    return g;
}

function renameBookmarkGroup(id, name) {
    const g = bookmarkGroups.find(x => x.id === id);
    const n = String(name || '').trim();
    if (!g || !n) return;
    g.name = n;
    syncBookmarks();
    saveStateNow();
}

function removeBookmarkGroup(id) {
    const i = bookmarkGroups.findIndex(x => x.id === id);
    if (i === -1) return;
    bookmarkGroups.splice(i, 1);
    // Its bookmarks go back to the ungrouped row (never deleted)
    for (const bm of bookmarks) if (bm.group === id) delete bm.group;
    syncBookmarks();
    saveStateNow();
}

function setBookmarkGroup(bookmarkId, groupId) {
    const bm = bookmarks.find(b => b.id === bookmarkId);
    if (!bm) return;
    if (groupId && bookmarkGroups.some(g => g.id === groupId)) bm.group = groupId;
    else delete bm.group;
    syncBookmarks();
    saveStateNow();
}

function addBookmark(url, name, { activate = true, group = null } = {}) {
    url = (url || '').trim();
    if (!url || !mainWindow) return null;
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    bookmarkSeq += 1;
    const bm = { id: `bm-${bookmarkSeq}`, name: (name || '').trim() || hostFromUrl(url) || 'Web', url };
    if (group && bookmarkGroups.some(g => g.id === group)) bm.group = group;
    bookmarks.push(bm);
    syncBookmarks();
    openBookmark(bm.id, { activate });
    return bm.id;
}

function updateBookmark(id, patch) {
    const bm = bookmarks.find(b => b.id === id);
    if (!bm) return;
    if (patch && patch.name !== undefined) {
        const n = String(patch.name).trim();
        if (n) bm.name = n;
    }
    if (patch && patch.url !== undefined) {
        let u = String(patch.url).trim();
        if (u) {
            if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
            bm.url = u;
        }
    }
    // Keep the open tab's label in sync with the bookmark it belongs to
    const tabKey = findBookmarkTab(id);
    if (tabKey) {
        const entry = views.get(tabKey);
        entry.name = bm.name;
        if (tabKey === currentViewKey) syncTitle();
    }
    syncBookmarks();
    syncToolbar();
    saveStateNow();
}

function removeBookmark(id) {
    const idx = bookmarks.findIndex(b => b.id === id);
    if (idx === -1) return;
    bookmarks.splice(idx, 1);
    // If its tab is open, close it too: "remove bookmark" means the site is no longer wanted,
    // and leaving an orphan tab behind reads as "the bookmark would not go away".
    const tabKey = findBookmarkTab(id);
    if (tabKey) closeWebTool(tabKey);
    syncBookmarks();
    syncToolbar();
    saveStateNow();
}

function openBookmark(id, { activate = true } = {}) {
    const bm = bookmarks.find(b => b.id === id);
    if (!bm || !mainWindow) return;
    // Protected bookmarks ask for the global password first (once per unlock session)
    if (isBookmarkProtected(bm) && !unlockedBookmarks.has(bm.id)) {
        console.log('[lock] protected bookmark clicked, prompting unlock:', id);
        promptUnlock(() => openBookmark(id, { activate }), bm.id);
        return;
    }
    const existing = findBookmarkTab(id);
    if (existing) {
        if (activate) switchView(existing);
        return;
    }
    // Dedicated stable partition: login state survives closing the tab.
    addWebTool(bm.url, bm.name, { bookmarkId: id, partitionName: `bookmark_${id}`, activate });
}

// Drag & drop reordering from the toolbar: move the `fromId` bookmark onto `toId`'s slot.
function reorderBookmark(fromId, toId) {
    const from = bookmarks.findIndex(b => b.id === fromId);
    const to = bookmarks.findIndex(b => b.id === toId);
    if (from === -1 || to === -1 || from === to) return;
    const [bm] = bookmarks.splice(from, 1);
    bookmarks.splice(to, 0, bm);
    syncBookmarks();
    saveStateNow();
}

function closeWebTool(viewKey) {
    const entry = views.get(viewKey);
    if (!entry || entry.toolKey !== 'customWeb') return;

    // Closing a protected bookmark tab re-arms the lock: reopening it asks for the password
    // again, even without restarting the app.
    if (lockEnabled() && entry.bookmarkId) {
        const bm = bookmarks.find(b => b.id === entry.bookmarkId);
        if (bm && bm.locked) {
            unlockedBookmarks.delete(bm.id);
            protectedIdleSince = 0;
            console.log('[lock] protected tab closed, re-locking:', viewKey);
        }
    }

    destroyView(entry);
    views.delete(viewKey);

    if (currentViewKey === viewKey) {
        currentViewKey = null;
        const nextKey = views.keys().next().value;
        if (nextKey) switchView(nextKey);
    }
    syncToolbar();
    notifyRenderer('view-closed', viewKey);
    saveStateNow();
}

function notifyToolbar(channel, ...args) {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
        toolbarView.webContents.send(channel, ...args);
    }
}

// ---------------- Downloads ----------------
// Every content view lives in its own partition (session), so the watcher is attached once
// per session. Progress events are throttled before being pushed to the downloads window.
const downloadSessions = new Set();        // registered partition names
const downloadSessionsByIdentity = new Set(); // fallback when a session has no partition name
const downloads = [];       // newest first: { id, name, url, state, received, total, savePath, startedAt, item }
const DOWNLOADS_FILE = () => path.join(getUserDataDir(), 'downloads.json');
const DOWNLOADS_KEEP = 100;
let downloadSeq = 0;
let downloadsWin = null;

// Restore the download history. Anything still "progressing" when the app exited can never
// resume (Electron has no resume support), so it is restored as interrupted.
function loadDownloads() {
    try {
        const f = DOWNLOADS_FILE();
        if (!fs.existsSync(f)) return;
        const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
        const items = raw && Array.isArray(raw.items) ? raw.items : [];
        for (const it of items) {
            if (!it || typeof it.id !== 'string' || typeof it.name !== 'string') continue;
            downloads.push({
                id: it.id,
                name: it.name,
                url: typeof it.url === 'string' ? it.url : '',
                state: it.state === 'completed' ? 'completed' : (it.state === 'cancelled' ? 'cancelled' : 'interrupted'),
                received: Number(it.received) || 0,
                total: Number(it.total) || 0,
                savePath: typeof it.savePath === 'string' ? it.savePath : '',
                startedAt: Number(it.startedAt) || Date.now(),
                item: null
            });
        }
        if (downloads.length > DOWNLOADS_KEEP) downloads.length = DOWNLOADS_KEEP;
        // Keep the id counter ahead of restored ids
        for (const it of downloads) {
            const n = parseInt(String(it.id).replace(/^dl-/, ''), 10);
            if (Number.isFinite(n) && n > downloadSeq) downloadSeq = n;
        }
    } catch (e) {
        console.error('[downloads] load failed:', e);
    }
}

// Cheap atomic write (same tmp+rename pattern as sessions.json). Called only on structural
// changes (path chosen, finished, cancelled, cleared) — never from progress updates.
function saveDownloads() {
    try {
        const f = DOWNLOADS_FILE();
        fs.mkdirSync(path.dirname(f), { recursive: true });
        const data = {
            version: 1,
            items: downloads.slice(0, DOWNLOADS_KEEP).map(d => ({
                id: d.id,
                name: d.name,
                url: d.url,
                state: d.state,
                received: d.received,
                total: d.total,
                savePath: d.savePath,
                startedAt: d.startedAt
            }))
        };
        const tmp = f + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmp, f);
    } catch (e) {
        console.error('[downloads] save failed:', e);
    }
}

function downloadsPayload() {
    return downloads.map(d => {
        // Prefer the name the file was actually saved as: getFilename() only reports the
        // server-provided name and ignores a rename in the save dialog.
        let displayName = d.name;
        if (d.savePath) {
            try {
                const base = path.basename(d.savePath);
                if (base) displayName = base;
            } catch (e) { /* keep the server name */ }
        }
        return {
            id: d.id,
            name: displayName,
            originalName: d.name,
            url: d.url,
            state: d.state,
            received: d.received,
            total: d.total,
            savePath: d.savePath,
            startedAt: d.startedAt
        };
    });
}

function pushDownloads() {
    if (!downloadsWin || downloadsWin.isDestroyed()) return;
    try { downloadsWin.webContents.send('downloads-state', downloadsPayload()); } catch (e) { /* ignore */ }
}

function ensureDownloadWatcher(sess) {
    if (!sess) return;
    // Key by partition name: session objects are not guaranteed to be identical wrappers,
    // so an object-keyed Set could register the same partition twice (two save dialogs).
    let partition = '';
    try {
        partition = typeof sess.getPartition === 'function' ? (sess.getPartition() || '') : '';
    } catch (e) { partition = ''; }
    if (partition) {
        if (downloadSessions.has(partition)) return;
        downloadSessions.add(partition);
    } else {
        // No partition name: dedupe by the session object, otherwise every session would
        // collapse into the same empty key and only the first one would get a listener.
        if (downloadSessionsByIdentity.has(sess)) return;
        downloadSessionsByIdentity.add(sess);
    }

    sess.on('will-download', (_event, item) => {
        const url = item.getURL();
        const now = Date.now();
        // One click can emit twice (the link plus a window.open target). Suppress a duplicate
        // download of the same URL that arrived right after an active one.
        const duplicate = downloads.find(d => d.url === url && d.state === 'progressing' && now - d.startedAt < 2000);
        if (duplicate) {
            console.log('[download] duplicate suppressed:', url);
            try { item.cancel(); } catch (e) { }
            return;
        }
        const id = 'dl-' + (++downloadSeq);
        const name = item.getFilename() || 'download';
        const entry = {
            id,
            name,
            url: item.getURL(),
            state: 'progressing',
            received: 0,
            total: item.getTotalBytes(),
            savePath: '',
            startedAt: Date.now(),
            item
        };
        downloads.unshift(entry);
        if (downloads.length > DOWNLOADS_KEEP) downloads.length = DOWNLOADS_KEEP;

        // Do NOT pause or set the save path here: without a save path Chromium shows its own
        // save dialog, and pausing a (possibly redirecting) download made it fail silently.
        try {
            item.setSaveDialogOptions({
                title: 'Save file',
                defaultPath: path.join(app.getPath('downloads'), name)
            });
        } catch (e) { /* older Electron versions ignore this */ }
        console.log('[download] start:', name, url);

        let lastPush = 0;
        item.on('updated', (_e, state) => {
            entry.received = item.getReceivedBytes();
            entry.total = item.getTotalBytes();
            try {
                const savePath = item.getSavePath();
                if (savePath) entry.savePath = savePath;
            } catch (e) { /* ignore */ }
            if (state === 'interrupted') entry.state = 'interrupted';
            const now = Date.now();
            if (now - lastPush > 300) { lastPush = now; pushDownloads(); }
        });
        item.on('done', (_e, state) => {
            entry.state = state; // completed | cancelled | interrupted
            entry.received = item.getReceivedBytes();
            entry.total = item.getTotalBytes() || entry.received;
            try {
                const savePath = item.getSavePath();
                if (savePath) entry.savePath = savePath;
            } catch (e) { /* ignore */ }
            entry.item = null;
            console.log('[download] done:', name, state, entry.savePath);
            pushDownloads();
            saveDownloads();
        });
    });
}

function openDownloadsWindow() {
    if (downloadsWin && !downloadsWin.isDestroyed()) {
        downloadsWin.show();
        downloadsWin.focus();
        return;
    }
    downloadsWin = new BrowserWindow({
        width: 520,
        height: 420,
        minWidth: 420,
        minHeight: 260,
        autoHideMenuBar: true,
        title: 'Downloads',
        webPreferences: {
            preload: path.join(__dirname, 'downloads-preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });
    downloadsWin.setBackgroundColor(appConfig.theme === 'light' ? '#ECEFF4' : '#1e1e1e');
    downloadsWin.webContents.on('preload-error', (_e, preloadPath, error) => {
        console.error('[downloads] preload error:', preloadPath, error);
    });
    downloadsWin.webContents.on('console-message', (...args) => {
        const msg = args[1] && typeof args[1] === 'object' ? args[1].message : args[2];
        if (msg) console.log('[downloads-renderer]', msg);
    });
    downloadsWin.webContents.on('did-fail-load', (_e, code, desc) => {
        console.error('[downloads] window failed to load:', code, desc);
    });
    downloadsWin.loadFile(path.join(__dirname, 'downloads.html'));
    downloadsWin.on('closed', () => { downloadsWin = null; });
    downloadsWin.webContents.on('did-finish-load', () => {
        if (!downloadsWin || downloadsWin.isDestroyed()) return;
        try { downloadsWin.webContents.send('theme-changed', appConfig.theme); } catch (e) { }
        try { downloadsWin.webContents.send('lang-changed', appConfig.lang); } catch (e) { }
        pushDownloads();
    });
}

function syncToolbar() {
    if (!toolbarView || toolbarView.webContents.isDestroyed()) return;
    const list = [];
    for (const [key, entry] of views) {
        if (entry.toolKey === 'customWeb') {
            list.push({ key, name: entry.name, bookmarkId: entry.bookmarkId || null });
        }
    }
    notifyToolbar('webtools-sync', list);
    notifyToolbar('webtool-active', currentViewKey);
    notifyToolbar('lock-state', { enabled: lockEnabled(), unlocked: unlockedBookmarks.size > 0 });
}

// ---------------- AI tools management window (Settings > AI Tools > Manage) ----------------
let toolsWin = null;
function openToolsWindow() {
    if (toolsWin && !toolsWin.isDestroyed()) { toolsWin.focus(); return; }
    toolsWin = new BrowserWindow({
        width: 560,
        height: 540,
        title: 'Manage AI Services',
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'tools-preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });
    toolsWin.setBackgroundColor(appConfig.theme === 'light' ? '#ECEFF4' : '#1e1e1e');
    toolsWin.loadFile(path.join(__dirname, 'tools.html'));
    toolsWin.on('closed', () => { toolsWin = null; });
    toolsWin.webContents.on('did-finish-load', () => {
        if (toolsWin && !toolsWin.isDestroyed()) {
            try { toolsWin.webContents.send('theme-changed', appConfig.theme); } catch (e) { }
            try { toolsWin.webContents.send('lang-changed', appConfig.lang); } catch (e) { }
        }
    });
}

// One-shot state payload for the sidebar (tool list + open sessions + active key).
// `customWeb` is not exposed: web pages are added via the toolbar "+" only. The sidebar
// badge falls back to the tool's initial when no icon is defined (custom tools).
function sidebarStatePayload() {
    return {
        tools: Object.fromEntries(
            Object.entries(AI_TOOLS)
                .filter(([k]) => k !== 'customWeb')
                .map(([k, t]) => [k, {
                    name: t.name,
                    icon: t.icon || (t.name || '?')[0].toUpperCase(),
                    color: t.color,
                    logo: t.logo || null
                }])
        ),
        views: [...views]
            .filter(([key, entry]) => entry.toolKey !== 'customWeb')
            .map(([key, entry]) => serializeView(key, entry)),
        activeKey: currentViewKey
    };
}

function refreshSidebarState() {
    notifyRenderer('state-sync', sidebarStatePayload());
}

function clearPartitionData(partitionName) {
    try {
        const ses = session.fromPartition(`persist:${partitionName}`);
        ses.clearStorageData().catch(err => console.error('failed to clear session data:', err));
    } catch (err) {
        console.error('failed to clear session data:', err);
    }
}

// ---------------- Disk usage / cache maintenance (Settings > Cache) ----------------
// Every tab runs in its own `persist:` partition, and Chromium keeps a full set of on-disk caches
// per partition (HTTP cache + V8 code cache + GPU caches). A dozen tabs easily reach several GB,
// and closing a tab deliberately keeps its data so the login survives. The Settings panel
// therefore offers an explicit "Clean" action, which does two things:
//   1. Clears the HTTP + code caches of every partition still in use, through Electron's own APIs
//      (never by deleting files) — cookies / local storage / login state are left untouched.
//   2. Deletes partition directories that no tab references any more: closed web-tool tabs and
//      leftovers from older partition naming schemes. Their login data is unreachable regardless.
// Anything not provably unreferenced is kept.
const PARTITIONS_DIR = () => path.join(getUserDataDir(), 'Partitions');
// Cache dirs sitting directly under userData (shared by the sidebar / toolbar / find-bar renderers)
const ROOT_CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnWebGPUCache', 'DawnGraphiteCache'];

// Partition names that must never be touched: tabs currently mounted in the window, plus tabs
// recorded in sessions.json. The state file matters because a partition's login state is only
// loaded when its view is created — deleting a recorded partition early would log the user out.
function getActivePartitions() {
    const active = new Set();
    for (const entry of views.values()) {
        if (entry && entry.partition) active.add(entry.partition);
    }
    try {
        const raw = JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8'));
        for (const s of (Array.isArray(raw.sessions) ? raw.sessions : [])) {
            if (s && typeof s.partition === 'string') active.add(s.partition);
        }
        // Web-tool records only store their key; derive the partition the way addWebTool builds it
        for (const w of (Array.isArray(raw.webTools) ? raw.webTools : [])) {
            if (w && typeof w.key === 'string') active.add(`webtool_${w.key}`);
        }
        // Bookmark partitions hold the login state of the bookmarked sites even while their
        // tab is closed — deleting one would log the user out of a daily-use site.
        for (const b of (Array.isArray(raw.bookmarks) ? raw.bookmarks : [])) {
            if (b && typeof b.id === 'string') active.add(`bookmark_${b.id}`);
        }
    } catch (e) { /* unreadable state file: fall back to the mounted views only */ }
    return active;
}

// Recursive directory size. Async so scanning several GB never blocks the main thread.
// Stats are issued in parallel batches: a store this size holds tens of thousands of files, and
// awaiting them one by one turns a sub-second scan into a multi-second one.
const STAT_BATCH_SIZE = 500;
async function dirSize(root) {
    let total = 0;
    let batch = [];
    const flush = async () => {
        if (!batch.length) return;
        const paths = batch;
        batch = [];
        const sizes = await Promise.all(paths.map(p => fs.promises.stat(p).then(s => s.size, () => 0)));
        for (const size of sizes) total += size;
    };
    const stack = [root];
    while (stack.length) {
        const dir = stack.pop();
        let entries;
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch (e) {
            continue; // missing or locked directory
        }
        for (const ent of entries) {
            if (ent.isDirectory()) {
                stack.push(path.join(dir, ent.name));
            } else if (ent.isFile()) {
                batch.push(path.join(dir, ent.name));
                if (batch.length >= STAT_BATCH_SIZE) await flush();
            }
        }
    }
    await flush();
    return total;
}

// Total disk usage of the partition store, split into "in use" and "orphaned"
async function getCacheUsage() {
    const usage = { total: 0, activeSize: 0, orphanSize: 0, partitionCount: 0, orphanCount: 0 };
    const active = getActivePartitions();
    let entries = [];
    try {
        entries = await fs.promises.readdir(PARTITIONS_DIR(), { withFileTypes: true });
    } catch (e) { /* no partitions yet */ }
    for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        usage.partitionCount += 1;
        const size = await dirSize(path.join(PARTITIONS_DIR(), ent.name));
        usage.total += size;
        if (active.has(ent.name)) {
            usage.activeSize += size;
        } else {
            usage.orphanSize += size;
            usage.orphanCount += 1;
        }
    }
    for (const name of ROOT_CACHE_DIRS) {
        usage.total += await dirSize(path.join(getUserDataDir(), name));
    }
    return usage;
}

// Delete partition directories no tab references any more
async function removeOrphanPartitions() {
    let entries = [];
    try {
        entries = await fs.promises.readdir(PARTITIONS_DIR(), { withFileTypes: true });
    } catch (e) {
        return { removed: 0, failed: 0, bytes: 0 };
    }
    let removed = 0, failed = 0, bytes = 0;
    for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        // Re-check the live whitelist for every entry, so a tab opened while we run is never deleted
        if (getActivePartitions().has(ent.name)) continue;
        const full = path.join(PARTITIONS_DIR(), ent.name);
        const size = await dirSize(full);
        try {
            await fs.promises.rm(full, { recursive: true, force: true });
            removed += 1;
            bytes += size;
            console.log(`[cleanup] removed orphan partition ${ent.name} (${Math.round(size / 1048576)} MB)`);
        } catch (e) {
            failed += 1;
            console.warn(`[cleanup] could not remove ${ent.name}:`, e.message);
        }
    }
    return { removed, failed, bytes };
}

// Run the cleanup and report what was freed (used by the Settings > Cache button)
async function cleanCache() {
    const before = await getCacheUsage();
    let failed = 0;

    // 1) Clear the caches of every partition still in use, via Electron (login state is unaffected)
    for (const partition of getActivePartitions()) {
        const ses = session.fromPartition(`persist:${partition}`);
        try { await ses.clearCache(); } catch (e) { failed += 1; }
        try { await ses.clearCodeCaches({}); } catch (e) { failed += 1; }
    }
    // The sidebar / toolbar / find-bar renderers all live in the default session
    try { await session.defaultSession.clearCache(); } catch (e) { failed += 1; }
    try { await session.defaultSession.clearCodeCaches({}); } catch (e) { failed += 1; }

    // 2) Drop partition directories that no tab references any more
    const orphans = await removeOrphanPartitions();

    const after = await getCacheUsage();
    console.log(`[cleanup] freed ${Math.round((before.total - after.total) / 1048576)} MB `
        + `(${orphans.removed} orphan partition(s), ${orphans.failed} failed)`);
    return {
        beforeTotal: before.total,
        afterTotal: after.total,
        freed: Math.max(0, before.total - after.total),
        partitionCount: after.partitionCount,
        removedPartitions: orphans.removed,
        removeFailed: orphans.failed,
        failed
    };
}

function createWindow() {
    // Apply saved language / theme (app is ready, safe to read userData)
    appConfig = loadConfig();
    applyTheme(appConfig.theme);

    const saved = loadState();
    const bounds = saved && saved.windowBounds;
    if (saved && Number.isInteger(saved.sidebarWidth)) {
        sidebarWidth = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, saved.sidebarWidth));
    }

    mainWindow = new BaseWindow({
        width: (bounds && bounds.width) || 1400,
        height: (bounds && bounds.height) || 900,
        ...(bounds && Number.isInteger(bounds.x) ? { x: bounds.x, y: bounds.y } : {}),
        minWidth: 800,
        minHeight: 600,
        // Native title bar is kept (its own row). Our custom web-toolbar lives in a row just below it.
        title: `MAB - ${APP_FULL_NAME}`,
        backgroundColor: '#1e1e1e',
        icon: (() => {
            const ico = path.join(__dirname, 'assets', 'icon.ico');
            const png = path.join(__dirname, 'assets', 'icon.png');
            return fs.existsSync(ico) ? ico : (fs.existsSync(png) ? png : undefined);
        })()
    });
    lastWindowBounds = mainWindow.getBounds();

    // Apply saved auto-start preference
    try { setAutoStart(getAutoStart()); } catch (e) { console.error('[autostart] apply preference failed:', e); }

    // Plan 2: native menu removed. The web toolbar (toolbar.html) renders File / View / Help
    // as HTML dropdowns on the same row as the web-tool buttons. Push the menu items there.
    Menu.setApplicationMenu(null);
    syncMenu();
    // Check for updates after launch (shows a hint in the sidebar when an update is available)
    checkForUpdate();

    // Sidebar as a WebContentsView
    sidebarView = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        }
    });
    mainWindow.contentView.addChildView(sidebarView);
    sidebarView.webContents.loadFile(path.join(__dirname, 'index.html'));
    // Ctrl+F from the sidebar searches the active page (not the sidebar itself)
    attachFindShortcut(sidebarView.webContents, false);
    // Auto-recover the sidebar if its renderer crashes, otherwise the whole UI goes blank
    sidebarView.webContents.on('crashed', () => { if (!sidebarView.webContents.isDestroyed()) sidebarView.webContents.reload(); });
    sidebarView.webContents.on('render-process-gone', () => { if (!sidebarView.webContents.isDestroyed()) sidebarView.webContents.reload(); });
    // Clicking outside the sidebar (an AI page, the toolbar, another app) never reaches the
    // sidebar's own outside-click handler, because the sidebar is a separate WebContentsView.
    // Losing focus is the reliable signal for "the user went elsewhere" — collapse the panel.
    sidebarView.webContents.on('blur', () => {
        if (sidebarView && !sidebarView.webContents.isDestroyed()) {
            sidebarView.webContents.send('settings-hide');
        }
    });

    // Top toolbar for arbitrary web pages (its own row, just below the native title bar)
    toolbarView = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'toolbar-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            transparent: true
        }
    });
    toolbarView.webContents.loadFile(path.join(__dirname, 'toolbar.html'));
    // Ctrl+F while typing in the toolbar URL box searches the active page
    attachFindShortcut(toolbarView.webContents, false);
    toolbarView.webContents.on('crashed', () => { if (!toolbarView.webContents.isDestroyed()) toolbarView.webContents.reload(); });
    toolbarView.webContents.on('render-process-gone', () => { if (!toolbarView.webContents.isDestroyed()) toolbarView.webContents.reload(); });
    // Make the toolbar view transparent; only the visible 30px row and opened dropdowns draw backgrounds.
    toolbarView.setBackgroundColor('#00000000');
    // Ensure the toolbar is a child view from the start (layout() re-adds it on top as needed)
    try { mainWindow.contentView.addChildView(toolbarView); } catch (e) { console.error('[toolbar] addChildView failed:', e); }
    // Give it an initial position/size at the top of the content area (below the native menu bar).
    toolbarView.setBounds({ x: 0, y: 0, width: Math.max(0, mainWindow.getContentBounds().width - RESIZE_GUTTER), height: TOOLBAR_H });
    // Sync toolbar once it is ready; messages sent before this are lost.
    toolbarView.webContents.once('did-finish-load', () => {
        try { toolbarView.webContents.send('theme-changed', appConfig.theme); } catch (e) { }
        syncToolbar();
        syncMenu();
        syncBookmarks();
        try { toolbarView.webContents.send('set-sidebar-width', sidebarWidth); } catch (e) { }
    });

    // Ctrl+wheel zoom: zoom-preload.js listens inside the renderer and notifies the main process via
    // this channel. e.sender is the content view's webContents that initiated the wheel; setZoomLevel on it.
    // Reload requested by the renderer fallback (zoom-preload.js)
ipcMain.on('reload-page', (event, hard) => {
    const wc = event.sender;
    if (!wc || wc.isDestroyed()) return;
    console.log('[reload] via renderer, hard=', !!hard, 'url=', wc.getURL());
    try {
        if (hard) wc.reloadIgnoringCache();
        else wc.reload();
    } catch (e) { /* ignore */ }
});
ipcMain.on('zoom-wheel', (e, delta) => {
        const wc = e.sender;
        if (!wc || wc.isDestroyed()) return;
        const lvl = wc.getZoomLevel(); // synchronous return value (number)
        wc.setZoomLevel(lvl + delta);
    });

    // Windows keeps a stale non-client hit-test after child WebContentsViews are re-laid out for
    // a new size: the right/bottom edge stops showing the resize cursor after the first manual
    // resize. A 1px width round-trip after the drag ends is invisible but forces the OS to
    // refresh the frame region, restoring the resize handles on both edges.
    let resizeNudgeTimer = null;
    let lastNudgeAt = 0;
    mainWindow.on('resize', () => {
        layout();
        scheduleSave();
        // During a drag getContentBounds() can still report the previous size, leaving views a
        // little larger than the window and covering the resize border of that edge. Re-layout
        // once the drag settles, then nudge the window 1px so Windows refreshes the hit-test.
        const now = Date.now();
        if (now - lastNudgeAt < 600) return; // ignore resize events caused by the nudge itself
        clearTimeout(resizeNudgeTimer);
        resizeNudgeTimer = setTimeout(() => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            layout();
            if (mainWindow.isMaximized() || mainWindow.isFullScreen() || focusMode) return;
            try {
                const b = mainWindow.getBounds();
                lastNudgeAt = Date.now();
                mainWindow.setBounds({ x: b.x, y: b.y, width: b.width + 1, height: b.height });
                mainWindow.setBounds(b);
            } catch (e) { /* ignore */ }
        }, 350);
    });
    mainWindow.on('move', () => {
        saveStateNow();
        if (findView && !findView.webContents.isDestroyed()) positionFindBar();
    });
    mainWindow.on('maximize', layout);
    mainWindow.on('unmaximize', layout);
    // Full-screen transitions are the main source of stale view bounds (right/bottom resize
    // border stops responding). Re-layout once the OS has finished changing the window state.
    mainWindow.on('enter-full-screen', () => setTimeout(() => { if (mainWindow) layout(); }, 60));
    mainWindow.on('leave-full-screen', () => setTimeout(() => { if (mainWindow) layout(); }, 60));
    // Re-layout when the window is restored from minimized / shown again (e.g. after lock screen).
    // Without this the WebContentsView bounds can stay stale and the content area appears blank
    // until the next manual resize.
    mainWindow.on('restore', () => {
        layout();
        if (findView && !findView.webContents.isDestroyed()) positionFindBar();
    });
    mainWindow.on('show', () => {
        if (findView && !findView.webContents.isDestroyed()) positionFindBar();
    });
    // The find bar is a child view of the main window's contentView, so it follows the
    // main window automatically (no separate show/hide needed). Reposition it when the
    // app regains focus and a search is active.
    mainWindow.on('focus', () => {
        if (findView && !findView.webContents.isDestroyed() && findBarVisible) {
            positionFindBar();
        }
    });
    // Save while the window is still alive, so we can read the real bounds and page URL
    mainWindow.on('close', () => {
        // Window is still alive here, so we can read the real bounds and page URL.
        // This is the LAST legitimate write to sessions.json.
        clearTimeout(saveTimer);
        saveState();
        shuttingDown = true; // no further writes, even from lingering renderers
        savedAtExit = true;
    });
    mainWindow.on('closed', () => {
        shuttingDown = true;
        clearTimeout(saveTimer);
        // Destroy every WebContents before clearing the map. Hidden floaters and child
        // views otherwise keep Chromium renderers alive, so window-all-closed never
        // fires and the process lingers in Task Manager.
        mainWindow = null; // makes destroyView() skip removeChildView on a dead window
        for (const entry of views.values()) destroyView(entry);
        views.clear();
        currentViewKey = null;
        for (const v of [sidebarView, toolbarView, findView]) {
            try {
                if (v && v.webContents && !v.webContents.isDestroyed()) v.webContents.close();
            } catch (e) { /* already gone */ }
        }
        sidebarView = null;
        toolbarView = null;
        findView = null;
        if (toolsWin && !toolsWin.isDestroyed()) {
            try { toolsWin.destroy(); } catch (e) { }
        }
        toolsWin = null;
        if (pronWin && !pronWin.isDestroyed()) {
            try { pronWin.destroy(); } catch (e) { }
        }
        pronWin = null;
        // Force a clean exit on Windows: relying on window-all-closed proved unreliable
        // while a hidden BrowserWindow or child WebContents was still alive.
        if (process.platform !== 'darwin') app.exit(0);
    });

    // Wait until the sidebar is ready before creating sessions, so the UI can receive events
    sidebarView.webContents.once('did-finish-load', () => {
        layout();
        // Work around a sidebar-only quirk: the first time it is laid out the internal
        // viewport lags, leaving a blank strip at the bottom (resizing the window fixes it).
        // A few spaced-out layout() re-runs have the same effect as dragging the window.
        kickLayout();
        if (views.size === 0) {
            if (saved) {
                // Restore last tabs; seqCounter must be restored first to avoid new sessions colliding with old keys
                seqCounter = saved.seqCounter;
                // Restore toolbar bookmarks (user data, independent of open tabs)
                bookmarks = Array.isArray(saved.bookmarks) ? saved.bookmarks : [];
                bookmarkSeq = bookmarks.reduce((m, b) => {
                    const n = parseInt(String(b.id || '').replace(/^bm-/, ''), 10);
                    return Number.isFinite(n) && n > m ? n : m;
                }, 0);
                bookmarkGroups = Array.isArray(saved.bookmarkGroups) ? saved.bookmarkGroups : [];
                bookmarkGroupSeq = bookmarkGroups.reduce((m, g) => {
                    const n = parseInt(String(g.id || '').replace(/^bg-/, ''), 10);
                    return Number.isFinite(n) && n > m ? n : m;
                }, 0);
                for (const s of saved.sessions) {
                    addSession(s.toolKey, { notify: false, activate: false, restore: s });
                }
                // Restore arbitrary web tools stored in the top toolbar
                for (const w of saved.webTools) {
                    addWebTool(w.url, w.name, { notify: false, activate: false, restore: w });
                }
                // Fallback: if all restores fail, fall back to default sessions
                if (views.size === 0) {
                    DEFAULT_SESSIONS.forEach(k => addSession(k, { notify: false, activate: false }));
                }
                let target = views.has(saved.activeKey)
                    ? saved.activeKey
                    : views.keys().next().value;
                // A protected bookmark tab must never be restored into view while locked:
                // pick the first unprotected tab instead (or show nothing when there is none).
                if (target && lockEnabled()) {
                    const tEntry = views.get(target);
                    const tBm = tEntry && tEntry.bookmarkId ? bookmarks.find(b => b.id === tEntry.bookmarkId) : null;
                    if (tBm && tBm.locked && !unlockedBookmarks.has(tBm.id)) {
                        console.log('[lock] startup: active tab is protected, switching away:', target);
                        target = [...views.keys()].find((k) => {
                            const e = views.get(k);
                            const b = e && e.bookmarkId ? bookmarks.find(x => x.id === e.bookmarkId) : null;
                            return !(b && b.locked);
                        }) || null;
                    }
                }
                if (target) switchView(target);
            } else {
                DEFAULT_SESSIONS.forEach(k => addSession(k, { notify: false, activate: false }));
                const firstKey = views.keys().next().value;
                if (firstKey) switchView(firstKey);
            }
        }
        // Push the full state to the renderer in one shot (custom web tools live only in the top toolbar)
        refreshSidebarState();
        // Never restore a protected tab into view before the password is entered
        if (lockEnabled()) {
            unlockedBookmarks.clear();
            hideProtectedTabs();
        }
        // Keep the top toolbar in sync with the restored web tools and bookmarks
        syncToolbar();
        syncBookmarks();
        // Push update availability so the sidebar can show its HTML badge
        pushUpdateInfo();
    });

    // Window focus hooks (restore keyboard into the active view, hide floaters on leave)
    setupWindowHooks();
    // Idle / OS-lock detection for protected bookmarks
    setupBookmarkLock();

    layout();

    // Make sure the active content view has keyboard focus once the first page
    // has settled, so Ctrl+F (and other in-page shortcuts) work immediately on
    // launch. Doing this right away is unreliable — the view isn't focusable
    // until the window is actually shown and the page starts loading.
    setTimeout(() => {
        if (!currentViewKey) return;
        const v = views.get(currentViewKey);
        if (v && v.view && v.view.webContents && !v.view.webContents.isDestroyed()) {
            try { v.view.webContents.focus(); } catch (e) { }
        }
    }, 800);
}

// The lock is scoped to the userData directory: two instances sharing one profile would
// overwrite each other's sessions.json. An isolated MAB_USER_DATA demo instance uses a
// different directory and can still run side by side with the normal one.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
        }
    });
}

app.whenReady().then(() => {
    if (!gotSingleInstanceLock) return;
    // Attach the download watcher to every session as webContents are created. Doing it here
    // (instead of only in createView) guarantees that whatever session performs the download
    // has a listener, including chrome views and future views.
    app.on('web-contents-created', (_e, contents) => {
        try { ensureDownloadWatcher(contents.session); } catch (err) { console.error('[download] attach failed:', err); }
    });
    app.on('session-created', (ses) => {
        try { ensureDownloadWatcher(ses); } catch (err) { console.error('[download] attach failed:', err); }
    });
    initServices(); // load services.json (or seed defaults) before any window can render the tool list
    // Archive the state left by the previous run on the first launch of each day, even if
    // nothing changes in this session. Guarantees one dated backup per day the app is used.
    dailyBackup(STATE_FILE(), 'sessions');
    dailyBackup(SERVICES_FILE(), 'services');
    loadDownloads(); // restore download history (unfinished entries become interrupted)
    createWindow();

    app.on('activate', () => {
        if (!mainWindow) createWindow();
    });
});

// IPC communication
ipcMain.on('switch-view', (_event, viewKey) => switchView(viewKey));
ipcMain.on('open-external', (_event, url) => { if (url) shell.openExternal(url); });
// Guard: customWeb must never become a sidebar session (it would be an unusable blank page).
ipcMain.on('create-new-view', (_event, toolKey) => { if (toolKey && toolKey !== 'customWeb') addSession(toolKey); });
ipcMain.on('close-view', (_event, viewKey) => closeSession(viewKey));
ipcMain.on('rename-view', (_event, viewKey, newName) => renameSession(viewKey, newName));
ipcMain.on('reorder-view', (_event, fromKey, toKey, after) => reorderView(fromKey, toKey, !!after));
// Top toolbar: arbitrary web pages
ipcMain.on('add-webtool', (_event, url, name) => { addWebTool(url, name); });
// Top toolbar bookmarks ("favorites")
ipcMain.on('bookmark-open', (_event, id) => openBookmark(id));
ipcMain.on('bookmark-add', (_event, url, name, group) => { addBookmark(url, name, { group: group || null }); });
ipcMain.on('bookmark-update', (_event, id, patch) => { updateBookmark(id, patch || {}); });
ipcMain.on('reorder-bookmark', (_event, fromId, toId) => reorderBookmark(fromId, toId));
// Bookmark groups (single level)
ipcMain.on('bookmark-set-group', (_event, bookmarkId, groupId) => setBookmarkGroup(bookmarkId, groupId || null));
ipcMain.on('group-remove', (_event, id) => removeBookmarkGroup(id));
ipcMain.on('group-name-window-submit', (_event, name) => {
    applyGroupName(name);
    if (groupNameWin && !groupNameWin.isDestroyed()) groupNameWin.close();
});
ipcMain.on('group-name-window-cancel', () => {
    pendingGroupPrompt = null;
    if (groupNameWin && !groupNameWin.isDestroyed()) groupNameWin.close();
});
// Right-click context menu on a bookmark / ad-hoc toolbar tab
ipcMain.on('show-ctx-popup', (_event, kind, id, x, y) => { showCtxPopup(kind, id, x, y); });
ipcMain.on('switch-webtool', (_event, viewKey) => switchView(viewKey));
ipcMain.on('close-webtool', (_event, viewKey) => closeWebTool(viewKey));
ipcMain.on('sidebar-resize', (_event, width) => {
    const w = Math.round(Number(width) || sidebarWidth);
    sidebarWidth = Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, w));
    layout(); // layout() already pushes set-sidebar-width to the toolbar
    saveStateNow();
});
ipcMain.on('get-autostart', (event) => {
    event.returnValue = getAutoStart();
});
ipcMain.on('set-autostart', (_event, enabled) => {
    setAutoStart(enabled);
});
// Show a native popup menu at the requested position (used by the self-drawn File/View/Help buttons).
ipcMain.on('show-menu-popup', (_event, type, x, y) => {
    if (!mainWindow) return;
    const menu = buildPopupMenu(type);
    menu.popup({ window: mainWindow, x, y });
});
// Settings > AI Tools: open the management window and CRUD / reorder tools in services.json.
// Every mutation saves the file, rebuilds AI_TOOLS and pushes fresh state to the sidebar,
// so the session list and File -> New Session menu pick up the change immediately.
ipcMain.on('open-tools-editor', () => openToolsWindow());
// Bookmark lock: open the password window, verify / set / reset it
ipcMain.on('open-lock-settings', () => openLockWindow('set'));
ipcMain.on('lock-cancel', () => {
    console.log('[lock] cancel requested from window');
    if (lockWin && !lockWin.isDestroyed()) lockWin.close();
});
ipcMain.handle('lock-submit', (_e, password) => {
    const verified = verifyLockPassword(password);
    console.log('[lock] submit: mode=', lockWinMode, 'verified=', verified, 'len=', String(password || '').length);
    if (!verified) return { ok: false, error: 'wrong' };
    // Removing protection requires the current password (same verification as unlocking)
    if (lockWinMode === 'reset') {
        clearLockPassword();
        if (lockWin && !lockWin.isDestroyed()) lockWin.close();
        notifyRenderer('lock-changed', { enabled: false });
        return { ok: true };
    }
    // Only the requested bookmark becomes accessible; other protected ones still ask
    if (lockPendingBookmark) unlockedBookmarks.add(lockPendingBookmark);
    lockPendingBookmark = null;
    // A successful unlock counts as activity: reset the background/idle timers and bring MAB back
    mabBlurredAt = 0;
    protectedIdleSince = 0;
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus(); } catch (e) { }
    const action = lockPendingAction;
    lockPendingAction = null;
    if (lockWin && !lockWin.isDestroyed()) lockWin.close();
    syncToolbar();
    notifyToolbar('lock-state', { enabled: lockEnabled(), unlocked: true });
    if (action) setTimeout(action, 0);
    return { ok: true };
});
ipcMain.handle('lock-set', (_e, password) => {
    const p = String(password || '');
    if (p.length < 4) return { ok: false, error: 'short' };
    setLockPassword(p);
    const action = lockPendingAction;
    lockPendingAction = null;
    if (lockWin && !lockWin.isDestroyed()) lockWin.close();
    notifyRenderer('lock-changed', { enabled: true });
    // Continue the action that opened the setup window (e.g. protect this bookmark)
    if (action) setTimeout(action, 0);
    return { ok: true };
});
// Downloads
ipcMain.on('open-downloads', () => openDownloadsWindow());
ipcMain.handle('downloads-get', () => downloadsPayload());
ipcMain.on('download-cancel', (_e, id) => {
    const d = downloads.find(x => x.id === id);
    if (d && d.item) { try { d.item.cancel(); } catch (e) { } }
});
ipcMain.on('download-open', (_e, id) => {
    const d = downloads.find(x => x.id === id);
    if (d && d.savePath) shell.openPath(d.savePath).catch(() => { });
});
ipcMain.on('download-show', (_e, id) => {
    const d = downloads.find(x => x.id === id);
    if (d && d.savePath) shell.showItemInFolder(d.savePath);
});
ipcMain.on('downloads-clear', () => {
    for (let i = downloads.length - 1; i >= 0; i--) {
        if (downloads[i].state !== 'progressing') downloads.splice(i, 1);
    }
    pushDownloads();
    saveDownloads();
});

// Removing protection: the settings window switches to an in-place "current password" view
ipcMain.handle('lock-remove', (_e, password) => {
    const verified = verifyLockPassword(password);
    console.log('[lock] remove protection: verified=', verified);
    if (!verified) return { ok: false, error: 'wrong' };
    clearLockPassword();
    if (lockWin && !lockWin.isDestroyed()) lockWin.close();
    notifyRenderer('lock-changed', { enabled: false });
    return { ok: true };
});
ipcMain.on('tools-open-json', (_e, inFolder) => openServicesJsonFile(!!inFolder));
ipcMain.handle('tools-get', () => {
    // Re-read the file on every fetch so manual external edits show up even if
    // fs.watch missed them (opening the management window therefore always syncs).
    const fresh = loadServicesFile();
    if (fresh) {
        servicesList = fresh;
        rebuildToolMap();
    }
    return {
        tools: servicesList.map(t => ({ ...t })),
        usage: servicesList.reduce((m, t) => {
            m[t.key] = [...views.values()].filter(e => e.toolKey === t.key).length;
            return m;
        }, {})
    };
});
ipcMain.handle('tools-add', (_e, name, url) => { const r = addCustomTool(name, url); refreshSidebarState(); return r; });
ipcMain.handle('tools-update', (_e, key, patch) => { const r = updateCustomTool(key, patch); refreshSidebarState(); return r; });
ipcMain.handle('tools-remove', (_e, key) => { const r = removeCustomTool(key); if (r.ok) refreshSidebarState(); return r; });
ipcMain.handle('tools-reorder', (_e, fromKey, toKey) => { const r = reorderCustomTool(fromKey, toKey); if (r.ok) refreshSidebarState(); return r; });
// Settings > Cache: report disk usage / run the cleanup
ipcMain.handle('get-cache-usage', () => getCacheUsage());
ipcMain.handle('clean-cache', () => cleanCache());
// Language / theme config
ipcMain.handle('get-config', () => loadConfig());
ipcMain.handle('set-config', async (_event, patch) => {
    const cfg = saveConfig(patch || {});
    const langChanged = patch && appConfig.lang !== cfg.lang;
    appConfig = cfg;
    if (patch && patch.theme) applyTheme(cfg.theme);
    if (langChanged) {
        syncMenu(); // rebuild the custom toolbar menu when language changes
        if (toolbarView && !toolbarView.webContents.isDestroyed()) {
            toolbarView.webContents.send('lang-changed', cfg.lang);
        }
        if (toolsWin && !toolsWin.isDestroyed()) {
            try { toolsWin.webContents.send('lang-changed', cfg.lang); } catch (e) { }
        }
        if (lockWin && !lockWin.isDestroyed()) {
            try { lockWin.webContents.send('lang-changed', cfg.lang); } catch (e) { }
        }
        if (downloadsWin && !downloadsWin.isDestroyed()) {
            try { downloadsWin.webContents.send('lang-changed', cfg.lang); } catch (e) { }
        }
        if (groupNameWin && !groupNameWin.isDestroyed()) {
            try { groupNameWin.webContents.send('lang-changed', cfg.lang); } catch (e) { }
        }
    }
    return cfg;
});
ipcMain.on('reload-view', (_event, viewKey) => {
    const entry = views.get(viewKey);
    if (!entry || entry.view.webContents.isDestroyed()) return;
    // A data: error page cannot reload back to the original site, so reload a real URL:
    // web tabs prefer the live/bookmark URL; AI sessions go back to their tool home page.
    let url = null;
    if (entry.toolKey === 'customWeb') {
        const live = getLiveURL(entry);
        if (live) {
            url = live;
        } else if (entry.bookmarkId) {
            const bm = bookmarks.find(b => b.id === entry.bookmarkId);
            if (bm) url = bm.url;
        }
        if (!url) {
            const current = entry.view.webContents.getURL() || '';
            if (current && !current.startsWith('data:')) url = current;
        }
    } else {
        const tool = AI_TOOLS[entry.toolKey];
        url = tool && tool.url;
    }
    if (url) entry.view.webContents.loadURL(url).catch(err => console.error('reload failed:', err));
});

app.on('before-quit', () => {
    // The close event already saved the full state (window still alive then). If before-quit fires
    // after closed, views is already cleared, and calling saveState() would overwrite the file with
    // empty data, losing all tabs on next restart. So only save as a fallback when not yet saved.
    clearTimeout(saveTimer);
    if (!savedAtExit) {
        console.log('[persist] before-quit fallback save (views=' + views.size + ')');
        saveState();
    } else {
        console.log('[persist] before-quit: already saved by close, skip overwrite');
    }
    for (const entry of views.values()) destroyView(entry);
    views.clear();
    // The pronunciation panel is a separate always-on-top BrowserWindow. If it was
    // only hidden (not destroyed) it would keep the app alive after the main window
    // closes, leaving the process (and the npm console) running. Destroy it on quit.
    if (pronWin && !pronWin.isDestroyed()) {
        try { pronWin.destroy(); } catch (e) { }
        pronWin = null;
    }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
