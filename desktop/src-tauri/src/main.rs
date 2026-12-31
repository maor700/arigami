// Arigami desktop shell. Built and run for real on Linux, on Windows 11 and
// on macOS (Apple Silicon) — see docs/DESKTOP.md. The Tauri v2 API calls
// below are compiler-checked and were exercised live, so they are no longer
// the first suspects when something misbehaves. Still unexercised on macOS
// specifically: the tray (NSStatusItem), the app menu and multi-window
// switching — the macOS run proved boot, handoff sign-in and shutdown only.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Arigami desktop shell — one app that is EITHER this computer's own Arigami
//! or a mirror of a remote one (the VPS over Tailscale).
//!
//! The law that dictates the whole shape (docs/DESKTOP.md, decision #1): the
//! window's ORIGIN must be exactly the machine serving the API.
//! web/src/lib/hostUrl.js builds every tab and every call from
//! window.location.origin, and the auth cookie is SameSite=Lax per origin.
//! So "switching machines" is a NAVIGATION of the window to another origin —
//! never a client-side merge of two machines' data, which isn't possible at
//! all. Each machine keeps its own cookie in the app's jar, so switching is a
//! navigation and not a re-login.
//!
//! Everything in this file was compiled AND run on Linux (see docs/DESKTOP.md
//! for what is and isn't proven). macOS is still unbuilt.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use hmac::{Hmac, Mac};
use sha2::Sha256;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

// Decision #3 (docs/DESKTOP.md): the shell IS the supervisor. This value is
// what server/host-control.ts's detectManager() recognizes as "some launcher
// is committed to relaunching us after exit(0)" — without it, the cockpit's
// restart/upgrade button gets a 409 (NoSupervisorError).
const SUPERVISOR_ENV_VALUE: &str = "self";

// The machine chip's click channel. Decision #2 forbids IPC to a machine
// origin, so the chip cannot `invoke()` — instead it navigates the window to
// this same-origin path, `on_navigation` recognises it, cancels the
// navigation and opens the machines window. Nothing is ever fetched. The
// path is under a `__arigami-shell/` prefix the server does not route, so if
// a cancel were ever missed the worst case is a 404 — and `on_page_load`
// catches that too and puts the window back.
const MACHINES_SENTINEL_PATH: &str = "/__arigami-shell/machines";

// The other half of the same channel: "this window has no session, sign it
// in". The handoff in decision #6 only ran on the FIRST boot, so anything
// that invalidated the cookie afterwards — a full import replaces users.json
// and sessions.json and restarts the host — stranded the user on a pairing
// screen whose code an installed app gives no way to read. Reported live.
const SIGNIN_SENTINEL_PATH: &str = "/__arigami-shell/signin";

const MAIN_WINDOW: &str = "main";
const PICKER_WINDOW: &str = "picker";
const LOCAL_ID: &str = "local";
const LOCAL_NAME: &str = "This computer";
// The local machine keeps the brand colour; remotes get visibly different
// ones. Two machines show a byte-identical cockpit, so colour + name is the
// only thing standing between the human and running something heavy on the
// wrong box (see paint_badge()).
const LOCAL_COLOR: &str = "#F9D312";
const REMOTE_COLORS: [&str; 4] = ["#7DD3FC", "#C4B5FD", "#86EFAC", "#FCA5A5"];

// Decision #5 (REVISED): the desktop app is its own INSTANCE, not a second
// copy of the `~/.arigami` one.
//
// It used to hardcode :3099 and share `~/.arigami` with whatever `bin/host`
// the user runs. That is the same identity twice, and hostlock.ts correctly
// refuses it — which in practice meant the app simply could not start on a
// machine where the host was already running. Giving it only a different
// PORT does not fix that: judgeHostInfo() lets a differing port through, but
// then warns "two hosts sharing one dir share state.json/chat and is
// unsupported". Sharing state is the actual hazard, not the port.
//
// So the app gets its own dir AND its own port, which is exactly the
// convention the rest of the system already uses: server/lib/config.ts says a
// non-default ARIGAMI_DIR "also shifts every default port range (+1000) so a
// second instance started with no config at all doesn't fight the first one
// for ports", and bin/host encodes the same rule (`[ "$DIR" != "$HOME/.arigami" ]
// && PORT=4099`). We follow it rather than inventing a number.
//
// Auto-probing for a free port used to be ruled out here, and the reasoning
// was right at the time: launching the app twice would start a SECOND host
// sharing ~/.arigami-desktop on some other port — the unsupported shared-state
// case above, which judgeHostInfo() only WARNS about once the ports differ.
// A fixed port was what made the second launch refuse.
//
// The single-instance plugin (see main()) now refuses the second launch
// directly, on the dir rather than on the port, so that argument no longer
// applies and the fixed port only costs us: a foreign process holding :4099 —
// another app, a stale host from a crashed session — left this one unable to
// start at all, with a 60s wait and a generic error page. So :4099 stays the
// PREFERRED port, and a fallback range exists for when it is taken.
//
// All three are overridable by env for anyone who wants a different layout.
const DEFAULT_PORT: u16 = 4099;
const DESKTOP_DIR_NAME: &str = ".arigami-desktop";
/// Fallback range, scanned in order when DEFAULT_PORT is taken.
/// `ARIGAMI_DESKTOP_PORT_RANGE=3300-4000` overrides it.
const PORT_RANGE: (u16, u16) = (3300, 4000);

static PORT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();

/// Parse `ARIGAMI_DESKTOP_PORT_RANGE` ("low-high"), falling back to PORT_RANGE.
/// A reversed or unparseable value is ignored rather than fatal: a typo in an
/// env var must not stop the app from starting.
fn port_range() -> (u16, u16) {
    std::env::var("ARIGAMI_DESKTOP_PORT_RANGE")
        .ok()
        .and_then(|v| {
            let (a, b) = v.trim().split_once('-')?;
            let lo: u16 = a.trim().parse().ok()?;
            let hi: u16 = b.trim().parse().ok()?;
            if lo == 0 || hi < lo { None } else { Some((lo, hi)) }
        })
        .unwrap_or(PORT_RANGE)
}

/// Is something already serving this port?
///
/// Probed with connect(), NOT by trying to bind. Binding is the obvious test
/// and it is wrong here: a listener on the IPv6 wildcard `[::]` does not stop
/// a bind to `127.0.0.1`, so the bind test called an occupied port free and
/// the sidecar was handed a port it could not have. Both families are checked
/// because the reverse is equally true.
fn port_occupied(port: u16) -> bool {
    let t = Duration::from_millis(120);
    ["127.0.0.1", "[::1]"].iter().any(|h| {
        format!("{h}:{port}")
            .parse::<SocketAddr>()
            .map(|a| TcpStream::connect_timeout(&a, t).is_ok())
            .unwrap_or(false)
    })
}

/// Where the chosen port is remembered, inside this instance's own dir.
fn port_memo_path(app: &AppHandle) -> PathBuf {
    arigami_dir(app).join("run").join("desktop-port")
}

/// End a server that an earlier run of this app left behind (the app crashed, or the task manager ended it).
/// It still holds the port and this directory, so a new server would share the data with it.
///
/// On Unix that server watches its parent and ends by itself, so waiting is enough.
fn end_leftover_server(app: &AppHandle) {
    let info = std::fs::read_to_string(arigami_dir(app).join("run").join("host.json")).unwrap_or_default();
    let Some((pid, port)) = leftover_server(&info) else { return };
    #[cfg(windows)]
    terminate(pid);
    #[cfg(unix)]
    let _ = pid;
    let deadline = Instant::now() + Duration::from_secs(if cfg!(windows) { 8 } else { 4 });
    while port_occupied(port) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// (pid, port) of the server that run/host.json names, when a desktop app started it and it still answers.
/// The file can be old and the port can belong to another person's server, so the server must confirm the pid.
fn leftover_server(host_json: &str) -> Option<(u32, u16)> {
    let info: serde_json::Value = serde_json::from_str(host_json).ok()?;
    let pid = u32::try_from(info.get("pid")?.as_u64()?).ok()?;
    let port = u16::try_from(info.get("port")?.as_u64()?).ok()?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    let (code, body) = http_get(stream, "127.0.0.1", port, "/__api/config")?;
    // The server sends the answer in chunks and http_get keeps the chunk sizes, so take only the JSON object.
    let json = body.get(body.find('{')?..=body.rfind('}')?)?;
    let config: serde_json::Value = serde_json::from_str(json).ok()?;
    let theirs = config.get("instanceId")?.as_str()?;
    let confirmed = config.get("pid")?.as_u64()? == u64::from(pid);
    (code == 200 && confirmed && !theirs.is_empty() && theirs != instance_id()).then_some((pid, port))
}

/// Resolve the port ONCE, at startup, while the AppHandle is available.
///
/// Order: an explicit `ARIGAMI_PORT` (a pin — honoured even if occupied, so a
/// deliberate override still produces the sidecar's own clear bind error
/// rather than being silently moved), then the port we used last time, then
/// DEFAULT_PORT, then the fallback range.
///
/// The memo is the reason the last-used port outranks DEFAULT_PORT. The auth
/// cookie is per ORIGIN, so a port that moves between launches is a silent
/// sign-out. Once this app has fallen back to, say, :3417 it stays there even
/// after :4099 frees up — stability beats tidiness for something the user
/// never sees.
fn init_port(app: &AppHandle) {
    if let Some(p) = std::env::var("ARIGAMI_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|p| *p != 0)
    {
        let _ = PORT.set(p);
        return;
    }
    let memo = std::fs::read_to_string(port_memo_path(app))
        .ok()
        .and_then(|t| t.trim().parse::<u16>().ok())
        .filter(|p| *p != 0);

    let (lo, hi) = port_range();
    let chosen = memo
        .into_iter()
        .chain(std::iter::once(DEFAULT_PORT))
        .chain(lo..=hi)
        .find(|p| !port_occupied(*p))
        // Everything taken: hand back DEFAULT_PORT and let the sidecar fail
        // with its own message. Inventing a port we know is busy is no worse,
        // and a None here would mean a second error path to maintain.
        .unwrap_or(DEFAULT_PORT);

    let memo_path = port_memo_path(app);
    if let Some(d) = memo_path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let _ = std::fs::write(&memo_path, chosen.to_string());
    let _ = PORT.set(chosen);
}

/// The port this app's sidecar binds and this window points at. init_port()
/// sets it in setup(); the fallback keeps this total for any caller that
/// somehow runs first.
fn arigami_port() -> u16 {
    *PORT.get_or_init(|| {
        std::env::var("ARIGAMI_PORT")
            .ok()
            .and_then(|v| v.trim().parse::<u16>().ok())
            .filter(|p| *p != 0)
            .unwrap_or(DEFAULT_PORT)
    })
}

/// This launch's identity, handed to the sidecar as ARIGAMI_INSTANCE_ID and
/// checked back out of /__api/config before a window is pointed at it.
///
/// Without it "the local server is ready" means only "something answered on
/// the port", and something else answering is not hypothetical: with a
/// fallback range in play the window could attach to an unrelated Arigami —
/// another copy, a `bin/host` from a checkout — and then show that host's
/// sessions as if they were this machine's. Not a secret and not a credential:
/// it is only ever compared against the value this process generated.
fn instance_id() -> &'static str {
    static ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ID.get_or_init(|| {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("{:x}-{:x}", std::process::id(), t)
    })
}

/// This instance's ARIGAMI_DIR. `ARIGAMI_DIR` env wins; otherwise
/// `<home>/.arigami-desktop` — deliberately NOT `~/.arigami`, so the app never
/// shares state with a `bin/host` checkout.
fn arigami_dir(app: &AppHandle) -> PathBuf {
    if let Ok(d) = std::env::var("ARIGAMI_DIR") {
        let d = d.trim().to_string();
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    app.path()
        .home_dir()
        .map(|h| h.join(DESKTOP_DIR_NAME))
        .unwrap_or_else(|_| PathBuf::from(DESKTOP_DIR_NAME))
}

// CREATE_NO_WINDOW. `arigami-server` is a console-subsystem binary (that is
// what `bun build --compile` emits), and Rust's Command on Windows gives a
// console child its own console WINDOW. One flash at startup would be ugly
// enough; combined with the respawn loop below it was a genuine bug report:
// launching the app while a `bin/host` already owned :3099 popped a fresh
// console window twice a second, without end. Linux never showed this —
// there is no console to pop — so it only surfaced once a human ran the
// Windows build.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// Crash-loop guard. A sidecar that stays up at least this long counts as a
// real boot, so an ordinary restart/upgrade cycle resets the counter; exiting
// faster than this, this many times in a row, means it is never coming up and
// respawning again just burns CPU.
const HEALTHY_RUN: Duration = Duration::from_secs(10);
const MAX_FAST_EXITS: u32 = 5;

// ---------------------------------------------------------------- machines

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Machine {
    id: String,
    name: String,
    /// scheme://host[:port], no trailing slash and no path — this IS the
    /// browser origin the window will sit on.
    origin: String,
    #[serde(default)]
    local: bool,
}

fn local_machine() -> Machine {
    Machine {
        id: LOCAL_ID.into(),
        name: LOCAL_NAME.into(),
        origin: format!("http://127.0.0.1:{}", arigami_port()),
        local: true,
    }
}

/// Only the remote machines and the last choice are persisted; "this
/// computer" is synthesised at runtime so its port always matches this build.
#[derive(Default, Serialize, Deserialize)]
struct StoredConfig {
    #[serde(default)]
    machines: Vec<Machine>,
    #[serde(default)]
    last: Option<String>,
}

/// "vps.tailnet.ts.net" -> https://vps.tailnet.ts.net
/// "192.168.1.5:3099"   -> http://192.168.1.5:3099
/// An explicit scheme always wins. Anything with a path/query is reduced to
/// its origin — a machine is an origin, not a URL.
fn normalize_origin(input: &str) -> Result<String, String> {
    let s = input.trim();
    if s.is_empty() {
        return Err("An address is required".into());
    }
    let with_scheme = if s.contains("://") {
        s.to_string()
    } else {
        let host_part = s.split('/').next().unwrap_or(s);
        let host = host_part.rsplit_once(':').map(|(h, _)| h).unwrap_or(host_part);
        // Tailscale/MagicDNS names are served over https by `tailscale serve`;
        // bare IPs and localhost are almost always a plain http dev host.
        let plain = host == "localhost" || host.parse::<std::net::IpAddr>().is_ok();
        format!("{}://{}", if plain { "http" } else { "https" }, s)
    };
    let u = url::Url::parse(&with_scheme).map_err(|e| format!("Invalid address: {e}"))?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("Only http or https".into());
    }
    let host = u.host_str().ok_or_else(|| "The address has no host name".to_string())?;
    let mut origin = format!("{}://{}", u.scheme(), host);
    if let Some(p) = u.port() {
        origin.push_str(&format!(":{p}"));
    }
    Ok(origin)
}

fn host_url(origin: &str) -> String {
    format!("{origin}/__host/")
}

fn window_title(m: &Machine) -> String {
    if m.local {
        format!("Arigami — {} (local)", m.name)
    } else {
        format!("Arigami — {} (remote)", m.name)
    }
}

// ------------------------------------------------------------------ state

struct WinState {
    machine: Machine,
    /// "connecting" | "ready" | "error"
    phase: String,
    message: String,
    /// Bumped on every switch so a slow connect thread that lost the race
    /// can't navigate the window out from under a newer choice.
    generation: u64,
    /// This window's own local page (tauri://localhost/index.html), captured
    /// at creation instead of reconstructed per-platform.
    shell_url: String,
    /// True while the window shows a page of OURS. The navigation guard uses
    /// it to refuse any attempt by a machine origin to walk itself back into
    /// the app scheme (where capabilities/default.json would hand it IPC).
    local_page: Arc<AtomicBool>,
}

struct Shell {
    cfg_path: PathBuf,
    cfg: Mutex<StoredConfig>,
    windows: Mutex<HashMap<String, WinState>>,
    local_pid: Mutex<Option<u32>>,
    /// The local sidecar runs only while some window is actually pointed at
    /// it. Every `claude` is 300MB+; a local server nobody is looking at is
    /// real waste, not an aesthetic one.
    local_wanted: AtomicBool,
    local_error: Mutex<Option<String>>,
    /// Set by run_supervisor() when it refuses to keep trying: the port is
    /// held by something that is not our child, or the sidecar crash-looped.
    /// Lives here rather than inside the loop so the shell page's "try again"
    /// (retry_connect → go_to_machine) can clear it — with one machine there
    /// is no "switch away and back" to fall back on.
    local_blocked: AtomicBool,
    quitting: Arc<AtomicBool>,
    /// One quit dialog at a time. A single Cmd/Ctrl+Q produced TWO stacked
    /// confirmation dialogs, every time: the app-level on_menu_event and the
    /// tray's own on_menu_event both fire for the same menu id (they are both
    /// global listeners, not per-menu), so handle_menu ran twice. Both
    /// registrations are kept — the tray path can't be exercised here to
    /// prove which one is redundant — and the destructive action is made
    /// idempotent instead.
    asking_quit: AtomicBool,
    seq: AtomicU64,
    tray: Mutex<Option<TrayIcon<Wry>>>,
    /// What the menus and the tray currently SAY. refresh_chrome() is called
    /// on every focus change, so without this the whole app menu (and its
    /// accelerators) got rebuilt every time a window was clicked — on macOS
    /// that is the application menu, rebuilt under the user's cursor.
    chrome_sig: Mutex<String>,
    /// Which machine window the picker / menu / shortcut acts on.
    focused: Mutex<String>,
    win_seq: AtomicU64,
}

impl Shell {
    fn all_machines(&self) -> Vec<Machine> {
        let mut v = vec![local_machine()];
        v.extend(self.cfg.lock().unwrap().machines.iter().cloned());
        v
    }
    fn find(&self, id: &str) -> Option<Machine> {
        self.all_machines().into_iter().find(|m| m.id == id)
    }
    fn color_of(&self, id: &str) -> String {
        if id == LOCAL_ID {
            return LOCAL_COLOR.into();
        }
        match self.all_machines().iter().position(|m| m.id == id) {
            Some(i) if i > 0 => REMOTE_COLORS[(i - 1) % REMOTE_COLORS.len()].into(),
            _ => "#9CA3AF".into(),
        }
    }
    fn save(&self) {
        if let Some(dir) = self.cfg_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let cfg = self.cfg.lock().unwrap();
        if let Ok(txt) = serde_json::to_string_pretty(&*cfg) {
            let _ = std::fs::write(&self.cfg_path, txt);
        }
    }
    fn machine_of(&self, label: &str) -> Option<Machine> {
        self.windows.lock().unwrap().get(label).map(|w| w.machine.clone())
    }
    /// The machine window the menu/tray/picker should act on: the last one
    /// focused, falling back to main.
    fn target_label(&self) -> String {
        let f = self.focused.lock().unwrap().clone();
        if self.windows.lock().unwrap().contains_key(&f) {
            f
        } else {
            MAIN_WINDOW.into()
        }
    }
}

fn recompute_local_wanted(shell: &Shell) {
    let wanted = shell.windows.lock().unwrap().values().any(|w| w.machine.local);
    shell.local_wanted.store(wanted, Ordering::SeqCst);
}

// ------------------------------------------------------------- the sidecar

fn resolve_server_binary(app: &AppHandle) -> Option<PathBuf> {
    let base = app.path().resource_dir().ok()?.join("resources-staged");
    let name = if cfg!(windows) { "arigami-server.exe" } else { "arigami-server" };
    Some(base.join(name))
}

fn log_path(app: &AppHandle) -> PathBuf {
    let dir = app.path().app_log_dir().unwrap_or_else(|_| std::env::temp_dir());
    let _ = std::fs::create_dir_all(&dir);
    dir.join("arigami-server.log")
}

fn open_log_file(app: &AppHandle) -> Stdio {
    match std::fs::OpenOptions::new().create(true).append(true).open(log_path(app)) {
        Ok(f) => Stdio::from(f),
        Err(_) => Stdio::null(),
    }
}

/// Variables the AppImage launcher sets to a fixed value, with no path inside the image to recognise them by.
const APPIMAGE_FIXED_VARS: [&str; 7] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GDK_BACKEND", "GTK_THEME", "PYTHONDONTWRITEBYTECODE"];

/// The variables to change so that a program of this computer runs with this computer's libraries: (name, None = remove).
/// The AppImage launcher points LD_LIBRARY_PATH, PYTHONHOME and others into the image. With those, curl, git and python3 fail to start.
fn appimage_env_fixes(appdir: &str, vars: impl Iterator<Item = (String, String)>) -> Vec<(String, Option<String>)> {
    let root = appdir.trim_end_matches('/');
    if root.is_empty() {
        return Vec::new();
    }
    let inside = |p: &str| p == root || p.strip_prefix(root).is_some_and(|rest| rest.starts_with('/'));
    vars.filter_map(|(name, value)| {
        if APPIMAGE_FIXED_VARS.contains(&name.as_str()) {
            return Some((name, None));
        }
        if !value.split(':').any(|p| inside(p)) {
            return None;
        }
        // An empty entry means "the current directory" in a search path, so it goes too.
        let kept: Vec<&str> = value.split(':').filter(|p| !p.is_empty() && !inside(p)).collect();
        Some((name, if kept.is_empty() { None } else { Some(kept.join(":")) }))
    })
    .collect()
}

/// Give a child process the environment of the desktop session, not the one of the AppImage.
fn clean_env(cmd: &mut Command) {
    let Ok(appdir) = std::env::var("APPDIR") else { return };
    let vars = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
    for (name, value) in appimage_env_fixes(&appdir, vars) {
        match value {
            Some(v) => cmd.env(name, v),
            None => cmd.env_remove(name),
        };
    }
}

/// Open a web address in the default browser of this computer.
fn open_in_browser(u: &url::Url) {
    if !matches!(u.scheme(), "http" | "https" | "mailto") {
        return;
    }
    let commands = open::commands(u.as_str());
    std::thread::spawn(move || {
        for mut cmd in commands {
            clean_env(&mut cmd);
            cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            if cmd.status().map(|s| s.success()).unwrap_or(false) {
                return;
            }
        }
        eprintln!("[arigami-desktop] could not open the browser");
    });
}

/// Windows: the kernel ends the sidecar when this process ends, also after End task or a crash.
/// The job handle stays open for the whole life of the process, because closing it is what ends the members.
#[cfg(windows)]
fn end_with_us(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::*;
    static JOB: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    let job = *JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = std::mem::size_of_val(&info) as u32;
        if SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info as *const _ as *const _, size) == 0 {
            return 0;
        }
        job as usize
    });
    let ok = job != 0 && unsafe { AssignProcessToJobObject(job as HANDLE, child.as_raw_handle() as HANDLE) } != 0;
    if !ok {
        eprintln!("[arigami-desktop] the local server is not in a job object: {}", std::io::Error::last_os_error());
    }
}

fn spawn_server(app: &AppHandle) -> std::io::Result<Child> {
    let bin = resolve_server_binary(app).ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::NotFound, "could not resolve resource_dir()")
    })?;
    let mut cmd = Command::new(&bin);
    clean_env(&mut cmd);
    if std::env::var_os("APPIMAGE").is_some() {
        cmd.env("ARIGAMI_PACKAGE", "appimage");
    }
    // Decision #3: commit to relaunching after exit(0) (restart/upgrade).
    let dir = arigami_dir(app);
    // The sidecar creates this itself on boot, but doing it here means a
    // failure to create it surfaces as a spawn error rather than a silent
    // fallback to some other directory.
    let _ = std::fs::create_dir_all(&dir);
    cmd.env("ARIGAMI_SUPERVISOR", SUPERVISOR_ENV_VALUE)
        .env("ARIGAMI_PORT", arigami_port().to_string())
        .env("ARIGAMI_INSTANCE_ID", instance_id())
        .env("ARIGAMI_DIR", &dir)
        .stdin(Stdio::null())
        .stdout(open_log_file(app))
        .stderr(open_log_file(app));

    // No pairing code on this machine — WITHOUT disarming auth for everyone.
    //
    // Pairing exists to stop a stranger on the network reaching the host, and
    // docs/AUTH.md states the premise: "possession of the code == possession
    // of the host's filesystem". Whoever double-clicked this app already has
    // the filesystem, so the code proves nothing HERE. It is also physically
    // unreachable: it is printed next to the listen line and written to
    // run/pairing-code, and an installed .exe/.msi gives the user no terminal
    // — pairing became a dead end at the first screen.
    //
    // The obvious fix, ARIGAMI_AUTH=off, is the wrong trade: the gate has no
    // notion of a request's origin (auth.ts's principal() returns {kind:'off'}
    // for EVERY request), so it also admits any second device that can reach
    // the port. Loopback bind is not the protection it looks like — the
    // supported way to reach a host remotely is `tailscale serve`, which
    // forwards TO loopback, so validateAuthBind() still passes while the
    // tailnet gets in unauthenticated. index.ts:382 warns exactly this.
    //
    // So auth stays at its default (`pairing`) and only THIS window is let in,
    // via server/handoff.ts — a mechanism already in the codebase for the same
    // problem in a different shape ("the code it would ask for lives inside a
    // pod the user cannot open a shell on"). It is threat-modelled there:
    // single-use via jti, a 10-minute ceiling enforced by the verifier, and
    // entirely inert unless ARIGAMI_HANDOFF_SECRET is set.
    //
    // The secret is random per app run and never touches disk — the only two
    // parties that need it are this process and the child it just spawned. If
    // the OS gives us no randomness we simply don't set it, and the user gets
    // the ordinary pairing screen rather than a weak key.
    if let Some(secret) = handoff_secret() {
        cmd.env("ARIGAMI_HANDOFF_SECRET", secret);
    }
    // Keep the console-subsystem sidecar from opening a window of its own.
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let child = cmd.spawn()?;
    #[cfg(windows)]
    end_with_us(&child);
    Ok(child)
}

const B64: base64::engine::general_purpose::GeneralPurpose =
    base64::engine::general_purpose::URL_SAFE_NO_PAD;

/// This run's handoff secret, or None when the OS gave us no randomness (in
/// which case handoff stays off and pairing behaves normally). 32 random bytes
/// base64url'd is 43 chars — well past handoff.ts's 16-char minimum.
fn handoff_secret() -> Option<&'static str> {
    static SECRET: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    SECRET
        .get_or_init(|| {
            let mut buf = [0u8; 32];
            getrandom::getrandom(&mut buf).ok().map(|_| B64.encode(buf))
        })
        .as_deref()
}

/// The identity the local window signs in as. handoff.ts requires something
/// email-shaped (`/^[^@\s]+@[^@\s]+$/`), so the OS username is stripped to
/// characters that cannot break either that regex or the JSON below.
fn local_email() -> String {
    let raw = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_default();
    let user: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_' || *c == '-')
        .collect();
    let user = if user.is_empty() { "desktop".to_string() } else { user.to_lowercase() };
    format!("{user}@desktop.local")
}

/// Mint a token in server/handoff.ts's exact wire format:
///   base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, payloadB64))
/// Note base64url here is NO-PAD, matching Node's 'base64url' encoding — a
/// padded encoder would fail the signature comparison.
fn mint_handoff(secret: &str) -> Option<String> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as u64;
    // 2 minutes: this is minted immediately before we navigate to it. The
    // verifier caps anything over 10 regardless of what we ask for.
    let exp = now_ms + 2 * 60_000;
    let mut jti_raw = [0u8; 12];
    getrandom::getrandom(&mut jti_raw).ok()?;
    let jti = B64.encode(jti_raw);
    // Hand-built rather than pulling in serde: every value here is either a
    // number or already restricted to characters that need no JSON escaping.
    let payload = format!(
        "{{\"kind\":\"handoff\",\"email\":\"{}\",\"exp\":{},\"jti\":\"{}\"}}",
        local_email(),
        exp,
        jti
    );
    let p = B64.encode(payload);
    let mut mac = <Hmac<Sha256>>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(p.as_bytes());
    let sig = B64.encode(mac.finalize().into_bytes());
    Some(format!("{p}.{sig}"))
}

/// Where the window should land on first boot: the handoff URL when we can
/// mint one (endpoint sets the cookie, then 302s to /__host/), else the plain
/// cockpit — which shows the pairing screen, the honest fallback.
fn first_boot_url() -> String {
    handoff_secret()
        .and_then(mint_handoff)
        .map(|t| format!("http://127.0.0.1:{}/__api/auth/handoff?t={}", arigami_port(), t))
        .unwrap_or_else(|| host_url(&local_machine().origin))
}

/// Someone else is already serving our port. Split out from
/// crash_loop_message() because this one is detected BEFORE we spawn anything,
/// so it can say plainly what to do instead of talking about exits.
fn port_taken_message() -> String {
    format!(
        "Arigami is already running on port {port}.{nl}{nl}This is usually a second copy of this app, or a `bin/host` started from a checkout with the same ARIGAMI_DIR. Close that one first, then reopen Arigami.",
        port = arigami_port(),
        nl = "\n"
    )
}

/// Why the sidecar will not stay up, in words a user can act on. The port
/// answering while OUR child keeps dying is the tell for the common case: a
/// `bin/host` checkout, a Docker container, or a second copy of this app
/// already owns it, and hostlock.ts is correctly refusing to run twice.
fn crash_loop_message(app: &AppHandle) -> String {
    let log_hint = app
        .path()
        .app_log_dir()
        .map(|d| d.join("arigami-server.log").display().to_string())
        .unwrap_or_else(|_| "arigami-server.log (log dir unknown)".into());
    if config_endpoint_ready() {
        format!(
            "Port {port} is already served by another Arigami host — most likely a second copy of this app, since this one uses its own directory.{nl}{nl}Close that one first, then reopen Arigami.{nl}{nl}Details: {log_hint}",
            port = arigami_port(),
            nl = "\n"
        )
    } else {
        format!(
            "The Arigami server kept exiting right after start.{0}{0}Check the log:{0}{log_hint}",
            "\n"
        )
    }
}

/// Decision #4: hand-rolled HTTP/1.1 GET over a raw TcpStream instead of
/// pulling in an HTTP client crate — this app makes exactly one request ever,
/// so a dependency for it isn't worth the extra unverified surface. A 2xx-ish
/// "HTTP/1.1 200" status line is treated as ready; anything else (connection
/// refused, timeout, non-200) is not.
fn config_endpoint_ready() -> bool {
    let addr = match format!("127.0.0.1:{}", arigami_port())
        .parse::<std::net::SocketAddr>()
    {
        Ok(a) => a,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(500)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let req = format!(
        "GET /__api/config HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        arigami_port()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = Vec::new();
    // Ignore the error deliberately: a peer that keeps the connection open
    // (no `Connection: close` honoured) times out here with the status line
    // already in the buffer, and treating that as "nothing answered" is what
    // makes the port look free when it is not. Same as http_get().
    let _ = stream.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200")
}


/// Decision #3, the graceful half: server/index.ts's shutdown() (which calls
/// killAll() on every active session) only runs on SIGTERM/SIGINT/SIGBREAK/
/// SIGHUP — never on SIGKILL. std::process::Child::kill() sends SIGKILL on
/// Unix, so it would skip that handler entirely; libc::kill(pid, SIGTERM) is
/// used instead. Windows has no SIGTERM/SIGBREAK equivalent reachable without
/// FFI I can't verify here (see docs/DESKTOP.md) — taskkill /F is a
/// deliberately honest fallback: it guarantees no orphaned process (unlike
/// leaving it undone), but it does NOT run killAll(), same as any other
/// `taskkill /F` today per the comment in server/index.ts.
fn terminate(pid: u32) {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW here too: taskkill is a console program, and the
        // quit path runs it once per sidecar.
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
}

/// SIGTERM, then wait — but not forever: a sidecar wedged in shutdown must
/// not wedge a machine switch, so it gets 8s and then SIGKILL.
fn stop_child(child: &mut Child) {
    terminate(child.id());
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

// ------------------------------------------------------------------ probes

fn resolve_addr(host: &str, port: u16) -> Option<SocketAddr> {
    (host, port).to_socket_addrs().ok()?.next()
}

/// What a machine said when it was asked for a page.
#[derive(Debug)]
struct Answer {
    code: u16,
    /// Where a redirect points, as a full address.
    location: Option<url::Url>,
    body: String,
}

/// Hand-rolled HTTP/1.1 GET — this shell makes a handful of requests ever, so
/// an HTTP client crate isn't worth the surface.
fn http_answer(mut stream: TcpStream, host: &str, port: u16, path: &str) -> Option<Answer> {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    let req =
        format!("GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf).to_string();
    let code = text.lines().next()?.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    // Headers end at the first blank line; everything after is the body.
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_str(), ""));
    let location = head
        .lines()
        .skip(1)
        .filter_map(|l| l.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("location"))
        // A redirect may name only a path, so it is read against the address that was asked.
        .and_then(|(_, to)| url::Url::parse(&format!("http://{host}:{port}{path}")).ok()?.join(to.trim()).ok());
    Some(Answer { code, location, body: body.to_string() })
}

fn http_get(stream: TcpStream, host: &str, port: u16, path: &str) -> Option<(u16, String)> {
    http_answer(stream, host, port, path).map(|a| (a.code, a.body))
}

fn http_status(stream: TcpStream, host: &str, port: u16, path: &str) -> Option<u16> {
    http_get(stream, host, port, path).map(|(code, _)| code)
}

/// The same question over https. There is no TLS client in this shell, so it asks `curl`,
/// which ships with macOS and with Windows 10+.
fn curl_answer(url: &str, host: &str) -> Result<Answer, String> {
    let mut c = Command::new("curl");
    // --no-location: a redirect is an answer to read, also when the person's own curl settings follow redirects.
    c.args(["-sS", "--no-location", "--max-time", "6", "-w", "\\n%{http_code} %{redirect_url}", url]);
    clean_env(&mut c);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    let out = c
        .output()
        .map_err(|_| "Could not check an https address — curl is not available on this machine".to_string())?;
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr);
        let why = why.lines().next().unwrap_or("").trim_start_matches("curl: ").trim();
        return Err(if why.is_empty() { format!("No answer from {host}") } else { format!("No answer from {host} — {why}") });
    }
    // The body, then one last line that curl adds: the status code and the address of a redirect.
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let (body, last) = text.rsplit_once('\n').unwrap_or(("", text.as_str()));
    let (code, to) = last.split_once(' ').unwrap_or((last, ""));
    let code = code.parse::<u16>().map_err(|_| format!("{host} answered, but not as an HTTP server"))?;
    Ok(Answer { code, location: url::Url::parse(to.trim()).ok(), body: body.to_string() })
}

const CONFIG_PATH: &str = "/__api/config";

/// What the check of a new machine found.
#[derive(Debug, PartialEq)]
enum Checked {
    /// It answered with its own config.
    Arigami,
    /// The sign-in of an Arigami control plane stands in front of it. The window signs in there.
    Gated,
    /// Another sign-in stands in front of it, so nothing says what is behind. The text is for the person, who decides.
    Unknown(String),
}

/// The redirect of the control plane's gate (control-plane/src/gate.ts): its /auth/login,
/// with `rd` set to the address that was asked on this same machine.
fn is_our_gate(origin: &url::Url, to: &url::Url) -> bool {
    to.path() == "/auth/login"
        && to
            .query_pairs()
            .any(|(k, v)| k == "rd" && url::Url::parse(&v).is_ok_and(|rd| rd.origin() == origin.origin()))
}

/// Is this origin an Arigami host? `/__api/config` is public on a host and its body names two fields
/// that no other site returns. A host behind a sign-in answers with a redirect or 401/403 instead.
fn judge(origin: &url::Url, a: &Answer) -> Result<Checked, String> {
    let host = origin.host_str().unwrap_or_default();
    let not_arigami = || Err(format!("{host} answers, but it is not an Arigami host"));
    match a.code {
        200 if a.body.contains("\"authMode\"") && a.body.contains("\"version\"") => Ok(Checked::Arigami),
        200 => not_arigami(),
        301 | 302 | 303 | 307 | 308 => {
            let Some(to) = a.location.as_ref().filter(|u| matches!(u.scheme(), "http" | "https")) else {
                return not_arigami();
            };
            if is_our_gate(origin, to) {
                return Ok(Checked::Gated);
            }
            let same_place = to.origin() == origin.origin();
            if to.path() == CONFIG_PATH && !same_place {
                // The same page at another address: the machine moved, nobody asks to sign in.
                let there = to.origin().ascii_serialization();
                return Err(if to.host_str() == origin.host_str() && origin.scheme() == "http" && to.scheme() == "https" {
                    format!("{host} answers on https, not on http. Add it as {there}")
                } else {
                    format!("{host} has moved to {there}. Add that address instead")
                });
            }
            if to.path() == CONFIG_PATH {
                return not_arigami();
            }
            let there = if same_place { format!("{host}{}", to.path()) } else { to.host_str().unwrap_or_default().to_string() };
            Ok(Checked::Unknown(format!(
                "{host} sends you to {there} before it answers, as a sign-in page does, so it cannot be checked."
            )))
        }
        401 | 403 => Ok(Checked::Unknown(format!(
            "{host} asks you to sign in first (it answered {}), so it cannot be checked.",
            a.code
        ))),
        code => Err(format!("The server answered {code} instead of 200")),
    }
}

/// Ask the origin for its config and judge the answer. `add_machine()` used to take any address
/// at all, so a typo — or any website — became a "machine" that the window would then navigate to.
///
/// http goes over the raw TcpStream this file already uses, https goes through curl. If curl is
/// missing the add is refused rather than silently allowed.
fn verify_arigami(origin: &str) -> Result<Checked, String> {
    let u = url::Url::parse(origin).map_err(|e| format!("Invalid address: {e}"))?;
    let https = u.scheme() == "https";
    let host = u
        .host_str()
        .ok_or_else(|| "The address has no host name".to_string())?
        .to_string();
    let port = u.port().unwrap_or(if https { 443 } else { 80 });

    let answer = if https {
        curl_answer(&format!("{origin}{CONFIG_PATH}"), &host)?
    } else {
        let addr = resolve_addr(&host, port)
            .ok_or_else(|| format!("Couldn't resolve {host} to an address — is Tailscale connected?"))?;
        let stream = TcpStream::connect_timeout(&addr, Duration::from_millis(3000))
            .map_err(|_| format!("No answer from {host}:{port}"))?;
        http_answer(stream, &host, port, CONFIG_PATH)
            .ok_or_else(|| format!("{host}:{port} answered, but not as an HTTP server"))?
    };
    judge(&u, &answer)
}

/// Is this machine there at all? A TCP connect for https, any HTTP answer for http.
/// A sign-in in front of the machine is not an error here: the window goes there and the person signs in.
fn probe(origin: &str, require_ok: bool) -> Result<(), String> {
    let u = url::Url::parse(origin).map_err(|e| format!("Invalid address: {e}"))?;
    let https = u.scheme() == "https";
    let host = u
        .host_str()
        .ok_or_else(|| "The address has no host name".to_string())?
        .to_string();
    let port = u.port().unwrap_or(if https { 443 } else { 80 });
    let addr = resolve_addr(&host, port)
        .ok_or_else(|| format!("Couldn't resolve {host} to an address — is Tailscale connected?"))?;
    let stream = TcpStream::connect_timeout(&addr, Duration::from_millis(3000))
        .map_err(|_| format!("No answer from {host}:{port} — the machine is off, or Tailscale is disconnected"))?;
    if https {
        return Ok(());
    }
    let code = http_status(stream, &host, port, "/__api/config")
        .ok_or_else(|| format!("{host}:{port} answered, but not as an HTTP server"))?;
    if require_ok && code != 200 {
        return Err(format!("The server answered {code} instead of 200"));
    }
    Ok(())
}

fn busy_sessions(origin: &str) -> u32 {
    let Ok(u) = url::Url::parse(origin) else { return 0 };
    if u.scheme() != "http" {
        return 0;
    }
    let Some(host) = u.host_str() else { return 0 };
    let port = u.port().unwrap_or(80);
    let Some(addr) = resolve_addr(host, port) else { return 0 };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(1500)) else {
        return 0;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let req = format!("GET /__health HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return 0;
    }
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let Some(i) = text.find("\"busySessions\":") else { return 0 };
    text[i + 15..]
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or(0)
}

// -------------------------------------------------------------- supervisor

/// Runs for the whole life of the app and follows `local_wanted`: spawn the
/// sidecar when some window is on "this computer", stop it when the last one
/// leaves, respawn it when it exits on its own (restart/upgrade/crash).
/// try_wait() rather than wait() so a stop request is never blocked behind a
/// still-running child.
///
/// Two guards, both merged in from the Windows branch, both reported by a
/// real user rather than imagined:
///
///  1. PRE-FLIGHT. Before every spawn — and we only ever spawn while holding
///     no child — ask whether the port already answers. If it does, it is not
///     ours: a second copy of this app, or a `bin/host` on the same
///     ARIGAMI_DIR. hostlock.ts would refuse our sidecar, the port would keep
///     answering anyway, and we would then hand THEIR host a handoff token
///     minted with OUR per-run secret → "Sign-in failed". Once a child of
///     ours is up, "the port answers" can no longer tell us whose it is,
///     which is exactly why the question is asked here and not later.
///  2. CRASH-LOOP. A sidecar that exits faster than HEALTHY_RUN, MAX_FAST_EXITS
///     times running, is never coming up; respawning it every 250ms just
///     burns CPU (on Windows it also popped a console window each time).
///
/// Both surface through `local_error` rather than the branch's
/// show_fatal_and_quit(): under the machine-switcher a window may be sitting
/// on a REMOTE machine that is working fine, so killing the whole app over a
/// broken local sidecar would be wrong. wait_local_ready() already watches
/// local_error, so the message lands on the shell page with a retry button.
/// Pointing the last window away from "this computer" clears the block.
fn run_supervisor(app: AppHandle, shell: Arc<Shell>) {
    let mut child: Option<Child> = None;
    let mut started: Option<Instant> = None;
    let mut fast_exits: u32 = 0;
    loop {
        // Someone cleared the block (go_to_machine, i.e. "try again" or a
        // switch back to this computer). Give the guard a full budget again.
        if fast_exits >= MAX_FAST_EXITS && !shell.local_blocked.load(Ordering::SeqCst) {
            fast_exits = 0;
        }
        if shell.quitting.load(Ordering::SeqCst) {
            if let Some(mut c) = child.take() {
                stop_child(&mut c);
            }
            *shell.local_pid.lock().unwrap() = None;
            return;
        }
        let want = shell.local_wanted.load(Ordering::SeqCst);
        match (child.is_some(), want) {
            (true, false) => {
                let mut c = child.take().unwrap();
                stop_child(&mut c);
                *shell.local_pid.lock().unwrap() = None;
                started = None;
            }
            (true, true) => {
                let exited = matches!(child.as_mut().unwrap().try_wait(), Ok(Some(_)));
                if exited {
                    child = None;
                    *shell.local_pid.lock().unwrap() = None;
                    // Ran long enough to count as a real boot? Then this was
                    // an ordinary restart/upgrade and the counter resets.
                    if started.map(|t| t.elapsed() < HEALTHY_RUN).unwrap_or(false) {
                        fast_exits += 1;
                        if fast_exits >= MAX_FAST_EXITS {
                            shell.local_blocked.store(true, Ordering::SeqCst);
                            *shell.local_error.lock().unwrap() = Some(crash_loop_message(&app));
                        }
                    } else {
                        fast_exits = 0;
                    }
                    started = None;
                }
            }
            (false, true) if shell.local_blocked.load(Ordering::SeqCst) => {}
            (false, true) if config_endpoint_ready() => {
                shell.local_blocked.store(true, Ordering::SeqCst);
                *shell.local_error.lock().unwrap() = Some(port_taken_message());
            }
            (false, true) => match spawn_server(&app) {
                Ok(c) => {
                    *shell.local_pid.lock().unwrap() = Some(c.id());
                    *shell.local_error.lock().unwrap() = None;
                    started = Some(Instant::now());
                    child = Some(c);
                }
                Err(e) => {
                    *shell.local_error.lock().unwrap() = Some(format!(
                        "Couldn't start the local Arigami server: {e}\nLog: {}",
                        log_path(&app).display()
                    ));
                    std::thread::sleep(Duration::from_secs(2));
                }
            },
            (false, false) => {
                // Nobody wants the local machine — drop the block so pointing
                // a window back at "this computer" tries again from scratch.
                shell.local_blocked.store(false, Ordering::SeqCst);
                fast_exits = 0;
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Ready AND ours: `/__api/config` answers 200 and reports the instance id
/// this process generated. The route is public, so no cookie is needed.
///
/// A missing `instanceId` counts as not-ours. That is deliberate and it is
/// only safe because the sidecar is bundled inside this same app, so it can
/// never be an older build that does not echo the field — a server and a shell
/// from different versions cannot meet here.
fn local_is_ours(origin: &str) -> bool {
    let Ok(u) = url::Url::parse(origin) else { return false };
    let Some(host) = u.host_str().map(|h| h.to_string()) else { return false };
    let port = u.port().unwrap_or(80);
    let Some(addr) = resolve_addr(&host, port) else { return false };
    let Ok(stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(1000)) else {
        return false;
    };
    let Some((code, body)) = http_get(stream, &host, port, "/__api/config") else {
        return false;
    };
    code == 200 && body.contains(&format!("\"instanceId\":\"{}\"", instance_id()))
}

fn wait_local_ready(shell: &Arc<Shell>, origin: &str, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(err) = shell.local_error.lock().unwrap().clone() {
            return Err(err);
        }
        // A port that answers is NOT proof that it is ours, and this is the
        // one place where getting that wrong is dangerous: navigating hands
        // the host a handoff token minted with OUR per-run secret, so a
        // foreign Arigami on this port answers with "Sign-in failed".
        //
        // `local_pid` is a cheap pre-check — Some only while the supervisor
        // holds a child — but it is a proxy, not proof, and it cannot settle
        // the race on its own: the supervisor's child can be alive and yet
        // have lost the bind (hostlock refuses, it is on its way out) while a
        // foreign Arigami holds the port and answers every probe. Then the
        // proxy says "ours" about somebody else's host. local_is_ours() asks
        // the server directly instead, and only the sidecar this process
        // spawned knows the id.
        let ours = shell.local_pid.lock().unwrap().is_some();
        if ours && local_is_ours(origin) {
            return Ok(());
        }
        if Instant::now() > deadline {
            return Err(format!(
                "The local Arigami server didn't answer in time on {origin}. Is something else holding the port?"
            ));
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

// ------------------------------------------------------------ the indicator

/// The two machines render a byte-identical cockpit. Without a marker the
/// human will one day run something heavy on the wrong one — so every machine
/// page gets a coloured strip along the top and a name pill in the corner,
/// re-applied on every page load (a server restart reloads the page) and
/// re-checked every few seconds in case the SPA wipes it.
///
/// This is one-way script injection from Rust (eval), NOT IPC: it hands the
/// page no window.__TAURI__ and no invoke. The pill says so out loud — if IPC
/// ever does leak into a machine origin, the badge shows "⚠ IPC" instead of
/// failing silently. See decision #2 in docs/DESKTOP.md.
const BADGE_JS: &str = r#"
(function(){
  try{
    if (window.top !== window.self) return;
    var DATA = __DATA__, ID = '__arigami_machine_strip__';
    // The colour strip is the shell's only remaining pixels. The machine chip
    // itself is the COCKPIT's now (web/src/components/Rail.jsx): it belongs
    // beside the wordmark, in the product's own colours, and it must not
    // appear at all until there is a second machine to switch to. All the
    // shell does here is hand the page the facts and a way to call back.
    var old = document.getElementById('__arigami_machine_badge__');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    if (window.__arigamiBadgeTimer) { clearInterval(window.__arigamiBadgeTimer); }

    // One machine means there is nothing to tell apart, so there is nothing
    // for the strip to say — same rule as the chip. It appears with the
    // second machine and disappears if you forget your way back to one.
    var many = (DATA.machines || []).length > 1;
    var mk = function(){
      var root = document.documentElement;
      if (!root) return;
      var strip = document.getElementById(ID);
      if (!many) {
        if (strip && strip.parentNode) strip.parentNode.removeChild(strip);
        return;
      }
      if (!strip) {
        strip = document.createElement('div');
        strip.id = ID;
        root.appendChild(strip);
      }
      strip.style.cssText = 'position:fixed;top:0;left:0;right:0;height:3px;z-index:2147483647;'
        + 'pointer-events:none;background:' + DATA.color;
    };
    mk();
    window.__arigamiBadgeTimer = setInterval(mk, 3000);

    // Decision #2 forbids IPC to this origin, so the callback is a navigation
    // the shell cancels — see MACHINES_SENTINEL_PATH in main.rs.
    DATA.openPicker = function(){ location.href = location.origin + DATA.sentinel; };
    DATA.signIn = function(){
      if (!DATA.canSignIn) return false;
      location.href = location.origin + DATA.signinSentinel;
      return true;
    };
    window.__arigami = DATA;
    try { window.dispatchEvent(new CustomEvent('arigami:shell', { detail: DATA })); } catch (e) {}

    // Tauri injects __TAURI_INTERNALS__ (and, with withGlobalTauri, __TAURI__)
    // into EVERY page in the webview, machine origins included — so the mere
    // presence of those objects says nothing. What decides it is whether a
    // command actually runs: the ACL rejects invoke() from an origin no
    // capability covers ("shell_status not allowed. Plugin not found",
    // observed live). So probe for real, once, and only warn if it resolves.
    var inv = (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke)
           || (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
    if (inv) {
      try {
        var p = inv('shell_status');
        if (p && p.then) p.then(function(){
          window.__arigami.ipcLeak = true;
          try { window.dispatchEvent(new CustomEvent('arigami:shell', { detail: window.__arigami })); } catch (e) {}
        }, function(){});
      } catch (e) {}
    }
  }catch(e){}
})();
"#;

/// Is this page one of the machine's own? The window also shows the pages of a sign-in on the way
/// to a machine, and those get nothing from us: the badge carries the names and addresses of every machine.
fn on_machine(page: &url::Url, machine: &Machine) -> bool {
    url::Url::parse(&machine.origin).is_ok_and(|o| o.origin() == page.origin())
}

fn badge_js(shell: &Arc<Shell>, current: &Machine) -> String {
    // Everything the cockpit needs to draw (or hide) the switcher: the list,
    // which one this window is on, this machine's colour for the strip, and
    // the sentinel path for the callback. `machines.length < 2` is what the
    // cockpit checks — one machine means there is nothing to switch to and
    // the chip must not exist.
    let payload = serde_json::json!({
        "machines": shell.all_machines(),
        "current": current.id,
        "color": shell.color_of(&current.id),
        "sentinel": MACHINES_SENTINEL_PATH,
        "signinSentinel": SIGNIN_SENTINEL_PATH,
        // Only a LOCAL window may ask for a sign-in: the token is signed with
        // the secret we handed our own sidecar, and a remote machine holds a
        // different one — sending it there is the "Sign-in failed" case.
        "canSignIn": current.local,
    });
    BADGE_JS.replace(
        "__DATA__",
        &serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into()),
    )
}

// ------------------------------------------------------------- navigation

/// tauri://localhost (or http://tauri.localhost on Windows) — the app scheme,
/// where capabilities/default.json grants IPC.
fn is_app_url(u: &url::Url) -> bool {
    u.scheme() == "tauri" || matches!(u.host_str(), Some("tauri.localhost"))
}

fn nav(app: &AppHandle, label: &str, target: String, local_page: bool) {
    let app2 = app.clone();
    let label = label.to_string();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = app2.get_webview_window(&label) {
            if let Some(st) = app2.state::<Arc<Shell>>().windows.lock().unwrap().get(&label) {
                st.local_page.store(local_page, Ordering::SeqCst);
            }
            if let Ok(u) = url::Url::parse(&target) {
                let _ = w.navigate(u);
            }
        }
    });
}

/// window.open() and target=_blank. Without this the webview drops them on Linux and macOS, and a click does nothing.
/// Another site opens in the browser, where the person is already signed in. A page of this machine opens in a
/// window of the app, because only the app has the machine's cookie. That window's label is in no capability, so it has no IPC.
fn open_new_window_request(app: &AppHandle, from: Option<url::Url>, target: url::Url) {
    if from.map(|f| f.origin() == target.origin()) != Some(true) {
        open_in_browser(&target);
        return;
    }
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        let n = app2.state::<Arc<Shell>>().win_seq.fetch_add(1, Ordering::SeqCst);
        let app3 = app2.clone();
        let origin = target.clone();
        let res = WebviewWindowBuilder::new(&app2, format!("page-{n}"), WebviewUrl::External(target))
            .title("Arigami")
            .inner_size(1100.0, 760.0)
            .on_navigation(|u| !is_app_url(u))
            .on_new_window(move |u, _| {
                open_new_window_request(&app3, Some(origin.clone()), u);
                NewWindowResponse::Deny
            })
            .build();
        if let Err(e) = res {
            eprintln!("[arigami-desktop] could not open a page window: {e}");
        }
    });
}

/// Point one window at one machine: show our own page while connecting, probe
/// (the local sidecar is started/stopped by the supervisor as a side effect
/// of local_wanted), then navigate — or park on an error the page can render
/// with a way out. Never a white screen.
fn go_to_machine(app: &AppHandle, shell: &Arc<Shell>, label: &str, machine: Machine, reset_view: bool) {
    let gen = shell.seq.fetch_add(1, Ordering::SeqCst) + 1;
    let shell_url = {
        let mut ws = shell.windows.lock().unwrap();
        let Some(w) = ws.get_mut(label) else { return };
        w.machine = machine.clone();
        w.phase = "connecting".into();
        w.message = String::new();
        w.generation = gen;
        w.shell_url.clone()
    };
    {
        let mut cfg = shell.cfg.lock().unwrap();
        cfg.last = Some(machine.id.clone());    }
    shell.save();
    recompute_local_wanted(shell);
    if machine.local {
        *shell.local_error.lock().unwrap() = None;
        // "try again" has to actually try again: without this the supervisor
        // stays parked and wait_local_ready() just times out after 60s.
        shell.local_blocked.store(false, Ordering::SeqCst);
    }

    let title = window_title(&machine);
    {
        let app2 = app.clone();
        let label2 = label.to_string();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = app2.get_webview_window(&label2) {
                let _ = w.set_title(&title);
                // Bring it forward. The main window's [x] only HIDES it, so
                // without this a switch from the picker (or the tray) while
                // it was hidden changed the machine and showed nothing at
                // all — a dead end with no way back. Seen live.
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        });
    }
    if reset_view {
        nav(app, label, shell_url, true);
    }
    refresh_chrome(app, shell);

    let app2 = app.clone();
    let shell2 = shell.clone();
    let label2 = label.to_string();
    std::thread::spawn(move || {
        let res = if machine.local {
            wait_local_ready(&shell2, &machine.origin, Duration::from_secs(60))
        } else {
            let mut last = Err("".to_string());
            for attempt in 0..3 {
                last = probe(&machine.origin, false);
                if last.is_ok() {
                    break;
                }
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(1200));
                }
            }
            last
        };
        // Lost the race to a newer switch? Leave the window alone.
        {
            let ws = shell2.windows.lock().unwrap();
            match ws.get(&label2) {
                Some(w) if w.generation == gen => {}
                _ => return,
            }
        }
        match res {
            Ok(()) => {
                {
                    let mut ws = shell2.windows.lock().unwrap();
                    if let Some(w) = ws.get_mut(&label2) {
                        w.phase = "ready".into();
                    }
                }
                // The local machine signs itself in: first_boot_url() mints a
                // single-use handoff token (server/handoff.ts) against the
                // secret we handed this sidecar, so the window lands in the
                // cockpit instead of on a pairing screen whose code the user
                // has no terminal to read. A remote machine keeps its own
                // cookie in the app's jar and just navigates.
                let target = if machine.local {
                    first_boot_url()
                } else {
                    host_url(&machine.origin)
                };
                nav(&app2, &label2, target, false);
            }
            Err(msg) => {
                let mut ws = shell2.windows.lock().unwrap();
                if let Some(w) = ws.get_mut(&label2) {
                    w.phase = "error".into();
                    w.message = msg;
                }
            }
        }
    });
}

// ----------------------------------------------------------------- windows

fn create_machine_window(
    app: &AppHandle,
    shell: &Arc<Shell>,
    label: String,
    machine: Machine,
) -> tauri::Result<()> {
    let local_page = Arc::new(AtomicBool::new(true));

    let guard = local_page.clone();
    let app_nav = app.clone();
    let shell_nav = shell.clone();
    let label_nav = label.clone();
    let shell_pl = shell.clone();
    let shell_sn = shell.clone();
    let label_sn = label.clone();
    let label_pl = label.clone();
    let shell_ev = shell.clone();
    let app_ev = app.clone();
    let label_ev = label.clone();
    let quitting = shell.quitting.clone();
    let app_nw = app.clone();
    let shell_nw = shell.clone();
    let label_nw = label.clone();
    let is_main = label == MAIN_WINDOW;

    let w = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title(window_title(&machine))
        .inner_size(1280.0, 800.0)
        .min_inner_size(800.0, 600.0)
        // A machine origin must never be able to walk itself into the app
        // scheme (history.back(), location.href, a link) — that origin is
        // where IPC lives. Only our own navigations set the flag.
        .on_navigation(move |u| {
            // The machine chip asking for the machines window. Cancelled, so
            // the cockpit stays exactly where it is; all this navigation ever
            // does is carry the click across the origin boundary.
            if u.path() == MACHINES_SENTINEL_PATH {
                open_picker(&app_nav);
                return false;
            }
            // Re-run the handoff for THIS window. Cancelled like the other
            // sentinel; the navigation that matters is the one we do here,
            // to a freshly minted single-use token.
            if u.path() == SIGNIN_SENTINEL_PATH {
                if shell_nav.machine_of(&label_nav).map(|m| m.local).unwrap_or(false) {
                    nav(&app_nav, &label_nav, first_boot_url(), false);
                }
                return false;
            }
            if is_app_url(u) {
                guard.load(Ordering::SeqCst)
            } else {
                true
            }
        })
        .on_new_window(move |u, _| {
            let origin = shell_nw.machine_of(&label_nw).and_then(|m| url::Url::parse(&m.origin).ok());
            open_new_window_request(&app_nw, origin, u);
            NewWindowResponse::Deny
        })
        .on_page_load(move |webview, payload| {
            // Belt and braces: if the sentinel ever gets past on_navigation,
            // the window is sitting on a 404 instead of the cockpit. Put it
            // back and honour the click anyway, rather than leaving a dead
            // page behind.
            if payload.url().path() == MACHINES_SENTINEL_PATH {
                if let Some(m) = shell_sn.machine_of(&label_sn) {
                    if let Ok(u) = url::Url::parse(&host_url(&m.origin)) {
                        let _ = webview.navigate(u);
                    }
                }
                open_picker(&webview.app_handle().clone());
                return;
            }
            if !matches!(payload.event(), PageLoadEvent::Finished) || is_app_url(payload.url()) {
                return;
            }
            if let Some(m) = shell_pl.machine_of(&label_pl).filter(|m| on_machine(payload.url(), m)) {
                let _ = webview.eval(&badge_js(&shell_pl, &m));
            }
        })
        .build()?;

    let shell_url = w
        .url()
        .map(|u| u.to_string())
        .unwrap_or_else(|_| "tauri://localhost/index.html".into());

    let w_hide = w.clone();
    w.on_window_event(move |event| match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            // The tray/menu quit is the only real quit for the main window —
            // [x] just hides it; the sidecar and tray live on. Extra windows
            // close for real.
            if is_main && !quitting.load(Ordering::SeqCst) {
                api.prevent_close();
                let _ = w_hide.hide();
            }
        }
        tauri::WindowEvent::Destroyed => {
            shell_ev.windows.lock().unwrap().remove(&label_ev);
            recompute_local_wanted(&shell_ev);
            refresh_chrome(&app_ev, &shell_ev);
        }
        tauri::WindowEvent::Focused(true) => {
            *shell_ev.focused.lock().unwrap() = label_ev.clone();
            refresh_chrome(&app_ev, &shell_ev);
        }
        _ => {}
    });

    shell.windows.lock().unwrap().insert(
        label.clone(),
        WinState {
            machine: machine.clone(),
            phase: "connecting".into(),
            message: String::new(),
            generation: 0,
            shell_url,
            local_page,
        },
    );
    *shell.focused.lock().unwrap() = label.clone();
    go_to_machine(app, shell, &label, machine, false);
    Ok(())
}

fn open_picker(app: &AppHandle) {
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = app2.get_webview_window(PICKER_WINDOW) {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
            return;
        }
        let _ = WebviewWindowBuilder::new(&app2, PICKER_WINDOW, WebviewUrl::App("picker.html".into()))
            .title("Machines — Arigami")
            .inner_size(560.0, 620.0)
            .min_inner_size(420.0, 420.0)
            .build();
    });
}

// ------------------------------------------------------------------- menus

fn machines_submenu(app: &AppHandle, shell: &Arc<Shell>, current: &str) -> tauri::Result<Submenu<Wry>> {
    let machines = shell.all_machines();
    let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<Wry>>> = Vec::new();
    for (i, m) in machines.iter().enumerate() {
        let mark = if m.id == current { "●" } else { "○" };
        let accel = if i < 9 { Some(format!("CmdOrCtrl+Alt+{}", i + 1)) } else { None };
        items.push(Box::new(MenuItem::with_id(
            app,
            format!("m:{}", m.id),
            format!("{mark}  {}", m.name),
            true,
            accel.as_deref(),
        )?));
    }
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    // The way back when the window is left on a page that is not the machine: a sign-in that failed or ran out.
    items.push(Box::new(MenuItem::with_id(
        app,
        "reload",
        "Reload this machine",
        true,
        Some("CmdOrCtrl+Shift+R"),
    )?));
    items.push(Box::new(MenuItem::with_id(
        app,
        "picker",
        "Machines…",
        true,
        Some("CmdOrCtrl+Shift+M"),
    )?));
    let refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = items.iter().map(|b| b.as_ref()).collect();
    let title = machines
        .iter()
        .find(|m| m.id == current)
        .map(|m| format!("Machine: {}", m.name))
        .unwrap_or_else(|| "Machine".into());
    Submenu::with_items(app, title, true, &refs)
}

/// The window/app menu. Deliberately not Menu::default(): every item here is
/// a cross-platform predefined item, so the exact menu that ships to macOS is
/// the one compiled and clicked on Linux. The first submenu becomes the
/// application menu on macOS, and the Edit submenu is what keeps ⌘C/⌘V alive
/// there once an app sets a custom menu at all.
fn build_app_menu(app: &AppHandle, shell: &Arc<Shell>, current: &str) -> tauri::Result<Menu<Wry>> {
    let quit = MenuItem::with_id(app, "quit", "Quit Arigami", true, Some("CmdOrCtrl+Q"))?;
    let app_menu = Submenu::with_items(
        app,
        "Arigami",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::close_window(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let machines = machines_submenu(app, shell, current)?;
    Menu::with_items(app, &[&app_menu, &edit, &machines])
}

fn build_tray_menu(app: &AppHandle, shell: &Arc<Shell>, current: &str) -> tauri::Result<Menu<Wry>> {
    let machines = shell.all_machines();
    let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<Wry>>> = Vec::new();
    for m in machines.iter() {
        let mark = if m.id == current { "●" } else { "○" };
        items.push(Box::new(MenuItem::with_id(
            app,
            format!("m:{}", m.id),
            format!("{mark}  {}", m.name),
            true,
            None::<&str>,
        )?));
    }
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(MenuItem::with_id(app, "picker", "Machines…", true, None::<&str>)?));
    items.push(Box::new(MenuItem::with_id(app, "show", "Open Arigami", true, None::<&str>)?));
    items.push(Box::new(MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?));
    let refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> = items.iter().map(|b| b.as_ref()).collect();
    Menu::with_items(app, &refs)
}

/// Rebuild everything that displays "which machine am I on" — the menu title,
/// the machine list, the tray tooltip. Called on every switch, every window
/// focus change and every edit of the machine list.
fn refresh_chrome(app: &AppHandle, shell: &Arc<Shell>) {
    let app2 = app.clone();
    let shell2 = shell.clone();
    let _ = app.run_on_main_thread(move || {
        let target = shell2.target_label();
        let cur = shell2
            .machine_of(&target)
            .map(|m| m.id)
            .unwrap_or_else(|| LOCAL_ID.into());
        let sig = format!(
            "{cur}\u{1}{}",
            shell2
                .all_machines()
                .iter()
                .map(|m| format!("{}={}", m.id, m.name))
                .collect::<Vec<_>>()
                .join("\u{2}")
        );
        {
            let mut prev = shell2.chrome_sig.lock().unwrap();
            if *prev == sig {
                return;
            }
            *prev = sig;
        }
        if let Ok(menu) = build_app_menu(&app2, &shell2, &cur) {
            let _ = app2.set_menu(menu);
        }
        if let Ok(menu) = build_tray_menu(&app2, &shell2, &cur) {
            if let Some(tray) = shell2.tray.lock().unwrap().as_ref() {
                let _ = tray.set_menu(Some(menu));
                let name = shell2.find(&cur).map(|m| m.name).unwrap_or_default();
                let _ = tray.set_tooltip(Some(format!("Arigami — {name}")));
            }
        }
        // The cockpit draws the switcher from window.__arigami, so the list it
        // holds has to move with the menus — adding the second machine is
        // exactly the moment the chip has to appear, without a reload.
        //
        // Snapshot first, THEN eval: machine_of() takes the same `windows`
        // lock, and std::sync::Mutex is not reentrant, so doing this inside
        // the iteration deadlocked the main thread — the app came up with no
        // window and no sidecar at all.
        let targets: Vec<(String, Machine)> = shell2
            .windows
            .lock()
            .unwrap()
            .iter()
            .map(|(label, w)| (label.clone(), w.machine.clone()))
            .collect();
        for (label, m) in targets {
            if let Some(w) = app2.get_webview_window(&label) {
                if w.url().is_ok_and(|u| on_machine(&u, &m)) {
                    let _ = w.eval(&badge_js(&shell2, &m));
                }
            }
        }
    });
}

// -------------------------------------------------------------------- quit

fn quit_now(app: &AppHandle, shell: &Arc<Shell>) {
    shell.quitting.store(true, Ordering::SeqCst);
    shell.local_wanted.store(false, Ordering::SeqCst);
    if let Some(pid) = *shell.local_pid.lock().unwrap() {
        terminate(pid);
    }
    // Give the sidecar's own shutdown() (killAll) a moment before the process
    // group goes away with us.
    std::thread::sleep(Duration::from_millis(400));
    app.exit(0);
}

/// The dialog plugin's blocking_show() waits for a message from the main
/// thread — calling it ON the main thread deadlocks. Everything here runs on
/// a worker thread on purpose.
fn confirm_and_quit(app: &AppHandle, shell: &Arc<Shell>) {
    if shell.asking_quit.swap(true, Ordering::SeqCst) {
        return;
    }
    let app2 = app.clone();
    let shell2 = shell.clone();
    // Decision from the task brief: "confirm before quitting, and don't
    // downplay it" — say plainly that quitting kills every active session, don't
    // soften it into generic "quit?" copy.
    std::thread::spawn(move || {
        let extra = if shell2.local_wanted.load(Ordering::SeqCst) {
            let n = busy_sessions(&local_machine().origin);
            if n > 0 {
                format!("

There are {n} active sessions on this computer — they will be closed.")
            } else {
                String::new()
            }
        } else {
            String::new()
        };
        let confirmed = app2
            .dialog()
            .message(format!(
                "Quitting shuts down the local Arigami server and ends every active session on it.{extra}\n\nContinue?"
            ))
            .title("Quit Arigami")
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show();
        shell2.asking_quit.store(false, Ordering::SeqCst);
        if confirmed {
            quit_now(&app2, &shell2);
        }
    });
}

// ---------------------------------------------------------------- commands

#[derive(Serialize)]
struct MachineView {
    id: String,
    name: String,
    origin: String,
    local: bool,
    color: String,
    current: bool,
    open_in: Vec<String>,
}

fn machine_views(shell: &Arc<Shell>, current: &str) -> Vec<MachineView> {
    let open: HashMap<String, Vec<String>> = {
        let ws = shell.windows.lock().unwrap();
        let mut m: HashMap<String, Vec<String>> = HashMap::new();
        for (label, st) in ws.iter() {
            m.entry(st.machine.id.clone()).or_default().push(label.clone());
        }
        m
    };
    shell
        .all_machines()
        .iter()
        .map(|m| MachineView {
            id: m.id.clone(),
            name: m.name.clone(),
            origin: m.origin.clone(),
            local: m.local,
            color: shell.color_of(&m.id),
            current: m.id == current,
            open_in: open.get(&m.id).cloned().unwrap_or_default(),
        })
        .collect()
}

fn target_of(window: &tauri::Window, shell: &Arc<Shell>) -> String {
    if window.label() == PICKER_WINDOW {
        shell.target_label()
    } else {
        window.label().to_string()
    }
}

#[tauri::command]
fn shell_status(window: tauri::Window, state: State<'_, Arc<Shell>>) -> serde_json::Value {
    let shell = state.inner().clone();
    let target = target_of(&window, &shell);
    let (machine, phase, message) = {
        let ws = shell.windows.lock().unwrap();
        match ws.get(&target) {
            Some(w) => (Some(w.machine.clone()), w.phase.clone(), w.message.clone()),
            None => (None, "connecting".into(), String::new()),
        }
    };
    let cur_id = machine.as_ref().map(|m| m.id.clone()).unwrap_or_default();
    serde_json::json!({
        "role": if window.label() == PICKER_WINDOW { "picker" } else { "machine" },
        "label": window.label(),
        "target": target,
        "phase": phase,
        "message": message,
        "machine": machine.as_ref().map(|m| serde_json::json!({
            "id": m.id, "name": m.name, "origin": m.origin, "local": m.local,
            "color": shell.color_of(&m.id),
        })),
        "machines": machine_views(&shell, &cur_id),
    })
}

#[tauri::command]
fn switch_machine(
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, Arc<Shell>>,
    id: String,
) -> Result<(), String> {
    let shell = state.inner().clone();
    let target = target_of(&window, &shell);
    let machine = shell.find(&id).ok_or_else(|| "No such machine".to_string())?;
    let current = shell.machine_of(&target);
    if current.as_ref().map(|m| m.id.clone()).as_deref() == Some(id.as_str()) {
        // Already there: don't reload the cockpit, but do surface the window —
        // this is the only "bring it back" the picker has when the main
        // window is hidden.
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = app2.get_webview_window(&target) {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        });
        return Ok(());
    }
    // Is this switch the thing that turns the local server off? Say so before
    // it takes live sessions down with it.
    let leaving_local = current.as_ref().map(|m| m.local).unwrap_or(false)
        && !machine.local
        && shell
            .windows
            .lock()
            .unwrap()
            .iter()
            .filter(|(l, _)| l.as_str() != target)
            .all(|(_, w)| !w.machine.local);
    std::thread::spawn(move || {
        if leaving_local {
            let n = busy_sessions(&local_machine().origin);
            if n > 0 {
                let ok = app
                    .dialog()
                    .message(format!(
                        "Switching to {} shuts down the local server — {n} active sessions on it will be closed.\n\nContinue?",
                        machine.name
                    ))
                    .title("Switch machine")
                    .buttons(MessageDialogButtons::OkCancel)
                    .blocking_show();
                if !ok {
                    return;
                }
            }
        }
        let shell = app.state::<Arc<Shell>>().inner().clone();
        go_to_machine(&app, &shell, &target, machine, true);
    });
    Ok(())
}

#[tauri::command]
// `async` on purpose: a sync command runs on the main thread, and
// verify_arigami() blocks on the network for up to ~6s — that would freeze
// every window, cockpit included, while the dialog waits. The blocking parts
// (the check, and the question it can end in) go to spawn_blocking.
async fn add_machine(
    app: AppHandle,
    state: State<'_, Arc<Shell>>,
    name: String,
    address: String,
) -> Result<String, String> {
    let shell = state.inner().clone();
    let origin = normalize_origin(&address)?;
    if shell.all_machines().iter().any(|m| m.origin == origin) {
        return Err("That machine is already on the list".into());
    }
    // A machine is an Arigami host, not any URL. Checked before it is stored,
    // so a bad address is a message in the dialog rather than an entry that
    // navigates the window somewhere else entirely.
    let checked = {
        let o = origin.clone();
        tauri::async_runtime::spawn_blocking(move || verify_arigami(&o))
            .await
            .map_err(|_| "The address check failed".to_string())??
    };
    // A sign-in that is not ours hides what is behind it. Refusing would lock out a real machine and
    // accepting would take any site, so the person decides.
    if let Checked::Unknown(why) = checked {
        let app2 = app.clone();
        let add = tauri::async_runtime::spawn_blocking(move || {
            let mut ask = app2
                .dialog()
                .message(format!("{why}\n\nAdd it only if you know it is your Arigami. Add it anyway?"))
                .title("Add machine")
                .buttons(MessageDialogButtons::OkCancelCustom("Add anyway".into(), "Cancel".into()));
            if let Some(picker) = app2.get_webview_window(PICKER_WINDOW) {
                ask = ask.parent(&picker);
            }
            ask.blocking_show()
        })
        .await
        .unwrap_or(false);
        if !add {
            return Err("Not added".into());
        }
        if shell.all_machines().iter().any(|m| m.origin == origin) {
            return Err("That machine is already on the list".into());
        }
    }
    let name = {
        let n = name.trim();
        if n.is_empty() {
            url::Url::parse(&origin)
                .ok()
                .and_then(|u| u.host_str().map(|h| h.to_string()))
                .unwrap_or_else(|| origin.clone())
        } else {
            n.to_string()
        }
    };
    let id = format!(
        "m{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    shell.cfg.lock().unwrap().machines.push(Machine {
        id: id.clone(),
        name,
        origin,
        local: false,
    });
    shell.save();
    refresh_chrome(&app, &shell);
    Ok(id)
}

#[tauri::command]
fn forget_machine(app: AppHandle, state: State<'_, Arc<Shell>>, id: String) -> Result<(), String> {
    let shell = state.inner().clone();
    if id == LOCAL_ID {
        return Err("This computer can't be removed".into());
    }
    if shell.windows.lock().unwrap().values().any(|w| w.machine.id == id) {
        return Err("The machine is open in a window — switch to another machine first".into());
    }
    shell.cfg.lock().unwrap().machines.retain(|m| m.id != id);
    shell.save();
    refresh_chrome(&app, &shell);
    Ok(())
}

#[tauri::command]
fn open_new_window(app: AppHandle, state: State<'_, Arc<Shell>>, id: String) -> Result<(), String> {
    let shell = state.inner().clone();
    let machine = shell.find(&id).ok_or_else(|| "No such machine".to_string())?;
    let label = format!("machine-{}", shell.win_seq.fetch_add(1, Ordering::SeqCst) + 2);
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        let shell = app2.state::<Arc<Shell>>().inner().clone();
        if let Err(e) = create_machine_window(&app2, &shell, label, machine) {
            eprintln!("[arigami-desktop] could not open window: {e}");
        }
    });
    Ok(())
}

#[tauri::command]
fn retry_connect(app: AppHandle, window: tauri::Window, state: State<'_, Arc<Shell>>) {
    let shell = state.inner().clone();
    let target = target_of(&window, &shell);
    if let Some(m) = shell.machine_of(&target) {
        go_to_machine(&app, &shell, &target, m, true);
    }
}

#[tauri::command]
fn show_picker(app: AppHandle) {
    open_picker(&app);
}

#[tauri::command]
fn close_window(window: tauri::Window) {
    let _ = window.close();
}

// -------------------------------------------------------------------- main

fn handle_menu(app: &AppHandle, id: &str) {
    let shell = app.state::<Arc<Shell>>().inner().clone();
    if let Some(mid) = id.strip_prefix("m:") {
        let target = shell.target_label();
        if let Some(m) = shell.find(mid) {
            if shell.machine_of(&target).map(|c| c.id) == Some(m.id.clone()) {
                return;
            }
            let app2 = app.clone();
            let shell2 = shell.clone();
            std::thread::spawn(move || {
                go_to_machine(&app2, &shell2, &target, m, true);
            });
        }
        return;
    }
    match id {
        "picker" => open_picker(app),
        "reload" => {
            let target = shell.target_label();
            if let Some(m) = shell.machine_of(&target) {
                let app2 = app.clone();
                std::thread::spawn(move || go_to_machine(&app2, &shell, &target, m, true));
            }
        }
        "show" => {
            if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }
        "quit" => confirm_and_quit(app, &shell),
        _ => {}
    }
}

fn main() {
    tauri::Builder::default()
        // Refuse a second copy of the app, and raise the one already running
        // instead. This is what makes the fallback port range safe: two shells
        // sharing ~/.arigami-desktop on two different ports is the state
        // corruption judgeHostInfo() warns about but does not prevent (it only
        // refuses when the DIR *and* the port match). With the second launch
        // stopped here, there is never a second sidecar to give a port to.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window(MAIN_WINDOW) {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            shell_status,
            switch_machine,
            add_machine,
            forget_machine,
            open_new_window,
            retry_connect,
            show_picker,
            close_window
        ])
        .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
        .setup(|app| {
            let handle = app.handle().clone();
            // Before anything reads arigami_port(): local_machine() bakes the
            // port into the origin, and that origin is the window's identity.
            end_leftover_server(&handle);
            init_port(&handle);

            let cfg_path = handle
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .join("machines.json");
            let cfg: StoredConfig = std::fs::read_to_string(&cfg_path)
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or_default();

            let shell = Arc::new(Shell {
                cfg_path,
                cfg: Mutex::new(cfg),
                windows: Mutex::new(HashMap::new()),
                local_pid: Mutex::new(None),
                local_wanted: AtomicBool::new(false),
                local_error: Mutex::new(None),
                local_blocked: AtomicBool::new(false),
                quitting: Arc::new(AtomicBool::new(false)),
                asking_quit: AtomicBool::new(false),
                seq: AtomicU64::new(0),
                tray: Mutex::new(None),
                chrome_sig: Mutex::new(String::new()),
                focused: Mutex::new(MAIN_WINDOW.into()),
                win_seq: AtomicU64::new(0),
            });
            app.manage(shell.clone());

            // Remember the machine we were on; fall back to this computer if
            // it was forgotten in the meantime.
            // The remembered id is read into its own binding FIRST, on
            // purpose. Chaining `.and_then(|id| shell.find(&id))` straight
            // off `cfg.lock().unwrap()` keeps that temporary guard alive for
            // the whole statement, and find() -> all_machines() locks `cfg`
            // again — std::sync::Mutex is not reentrant, so setup() hung on a
            // futex here, forever, on every launch that had a remembered
            // machine (i.e. every launch after the first, since save() always
            // writes `last`). Found by running it; it compiles fine.
            let last_id = shell.cfg.lock().unwrap().last.clone();
            let start = last_id
                .and_then(|id| shell.find(&id))
                .unwrap_or_else(local_machine);

            let tray = TrayIconBuilder::new()
                .menu(&build_tray_menu(&handle, &shell, &start.id)?)
                .icon(app.default_window_icon().cloned().ok_or("no default window icon")?)
                .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
                .build(app)?;
            *shell.tray.lock().unwrap() = Some(tray);

            create_machine_window(&handle, &shell, MAIN_WINDOW.into(), start)?;

            {
                let handle = handle.clone();
                let shell = shell.clone();
                std::thread::spawn(move || run_supervisor(handle, shell));
            }

            // SIGTERM/SIGINT straight to this process (shutdown, `kill`) has
            // no handler otherwise — found live: it orphaned the sidecar. No
            // confirmation here on purpose; a signal handler must act now.
            {
                let handle = handle.clone();
                let shell = shell.clone();
                let _ = ctrlc::set_handler(move || {
                    quit_now(&handle, &shell);
                });
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building arigami-desktop")
        // The last word on the sidecar. quit_now() covers our own quit paths
        // (the menu item, the tray, a signal), but it is not the only way out:
        // macOS's Dock → Quit and anything else that terminates the app
        // through the event loop never touch it, and the sidecar was left
        // running — reparented to launchd, still holding :4099, which then
        // trips the port guard on the next launch. Seen three times on macOS.
        // RunEvent::Exit is the one place every ordinary exit passes through.
        //
        // This cannot cover a SIGKILL / Force Quit; nothing in this process
        // can. server/index.ts's own parent watch is what handles that.
        .run(|handle, event| {
            if let tauri::RunEvent::Exit = event {
                let shell = handle.state::<Arc<Shell>>().inner().clone();
                shell.quitting.store(true, Ordering::SeqCst);
                shell.local_wanted.store(false, Ordering::SeqCst);
                let pid = *shell.local_pid.lock().unwrap();
                if let Some(pid) = pid {
                    terminate(pid);
                    // shutdown() → killAll() needs a moment, and we are the
                    // last thing holding the process alive.
                    std::thread::sleep(Duration::from_millis(600));
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn port_range_parses_and_rejects_nonsense() {
        // No env set: the compiled-in default.
        assert_eq!(port_range(), PORT_RANGE);

        // The parser is the part worth testing; drive it directly rather than
        // mutating process env, which is shared by every test in this binary.
        let parse = |v: &str| -> Option<(u16, u16)> {
            let (a, b) = v.trim().split_once('-')?;
            let lo: u16 = a.trim().parse().ok()?;
            let hi: u16 = b.trim().parse().ok()?;
            if lo == 0 || hi < lo { None } else { Some((lo, hi)) }
        };
        assert_eq!(parse("3300-4000"), Some((3300, 4000)));
        assert_eq!(parse(" 3300 - 4000 "), Some((3300, 4000)));
        assert_eq!(parse("4000-3300"), None, "reversed range is ignored");
        assert_eq!(parse("0-4000"), None, "port 0 is ignored");
        assert_eq!(parse("3300"), None, "missing separator is ignored");
        assert_eq!(parse("abc-def"), None);
    }

    #[test]
    fn port_occupied_sees_a_live_listener_and_not_a_dead_one() {
        let l = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = l.local_addr().unwrap().port();
        assert!(port_occupied(port), "a bound port must read as occupied");
        drop(l);
        assert!(!port_occupied(port), "a released port must read as free");
    }

    #[test]
    fn appimage_paths_are_removed_and_the_persons_own_values_stay() {
        let vars = [
            ("LD_LIBRARY_PATH", "/tmp/.mount_a/usr/lib/:/tmp/.mount_a/usr/lib64/:/opt/own/lib:"),
            ("PYTHONHOME", "/tmp/.mount_a/usr/"),
            ("PATH", "/tmp/.mount_a/usr/bin:/home/dana/.local/bin:/usr/bin"),
            ("GDK_BACKEND", "x11"),
            ("APPDIR", "/tmp/.mount_a"),
            ("HOME", "/home/dana"),
            ("OTHER", "/tmp/.mount_abc/usr:/x"),
        ];
        let fixes: HashMap<String, Option<String>> =
            appimage_env_fixes("/tmp/.mount_a", vars.iter().map(|(k, v)| (k.to_string(), v.to_string()))).into_iter().collect();
        assert_eq!(fixes["LD_LIBRARY_PATH"].as_deref(), Some("/opt/own/lib"));
        assert_eq!(fixes["PYTHONHOME"], None);
        assert_eq!(fixes["PATH"].as_deref(), Some("/home/dana/.local/bin:/usr/bin"));
        assert_eq!(fixes["GDK_BACKEND"], None);
        assert_eq!(fixes["APPDIR"], None);
        assert!(!fixes.contains_key("HOME"));
        assert!(!fixes.contains_key("OTHER"), "a path that only starts with the same letters is not inside the image");
    }

    #[test]
    fn leftover_server_is_only_one_that_a_desktop_app_started() {
        let host_json = |origin: &str| format!("{{\"pid\":4242,\"port\":{}}}", origin.rsplit(':').next().unwrap());
        let theirs = serve_once("200 OK", "39\r\n{\"version\":\"1\",\"instanceId\":\"an-earlier-run\",\"pid\":4242}\r\n0\r\n\r\n");
        assert_eq!(leftover_server(&host_json(&theirs)).map(|(pid, _)| pid), Some(4242));

        let another = serve_once("200 OK", "{\"version\":\"1\",\"instanceId\":\"another-person\",\"pid\":77}");
        assert_eq!(leftover_server(&host_json(&another)), None, "the file is old and its pid can belong to any program now");

        let by_hand = serve_once("200 OK", "{\"version\":\"1\",\"instanceId\":null}");
        assert_eq!(leftover_server(&host_json(&by_hand)), None, "a server started by hand is not ours to end");
        assert_eq!(leftover_server("{\"pid\":4242,\"port\":1}"), None, "nothing answers");
        assert_eq!(leftover_server(""), None);
    }

    #[test]
    fn local_is_ours_only_accepts_our_own_instance_id() {
        // Right shape, wrong id — a foreign Arigami on the port.
        let origin = serve_once("200 OK", "{\"version\":\"1\",\"instanceId\":\"somebody-else\"}");
        assert!(!local_is_ours(&origin));

        // No instanceId at all — a plain `bin/host start`.
        let origin = serve_once("200 OK", "{\"version\":\"1\",\"authMode\":\"pair\"}");
        assert!(!local_is_ours(&origin));

        // Our own sidecar.
        let body: &'static str =
            Box::leak(format!("{{\"version\":\"1\",\"instanceId\":\"{}\"}}", instance_id()).into_boxed_str());
        let origin = serve_once("200 OK", body);
        assert!(local_is_ours(&origin));
    }

    /// One-shot HTTP server on a free port; returns its origin.
    fn serve_once(status: &'static str, body: &'static str) -> String {
        let l = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let res = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(res.as_bytes());
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    /// One-shot server that answers with a redirect. `to` gets the server's own origin and returns the Location.
    fn serve_redirect(status: &'static str, to: impl FnOnce(&str) -> String) -> String {
        let l = TcpListener::bind("127.0.0.1:0").expect("bind");
        let origin = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let location = to(&origin);
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let res = format!("HTTP/1.1 {status}\r\nLocation: {location}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                let _ = s.write_all(res.as_bytes());
            }
        });
        origin
    }

    /// The verdict on an answer that a machine at `origin` gave, with no network.
    fn judged(origin: &str, code: u16, location: Option<&str>, body: &str) -> Result<Checked, String> {
        let answer = Answer { code, location: location.map(|l| url::Url::parse(l).unwrap()), body: body.into() };
        judge(&url::Url::parse(origin).unwrap(), &answer)
    }

    fn unknown(r: Result<Checked, String>) -> String {
        match r {
            Ok(Checked::Unknown(why)) => why,
            other => panic!("expected a question for the person, got {other:?}"),
        }
    }

    const TENANT: &str = "https://u-1a2b.lab.example";

    #[test]
    fn accepts_a_real_arigami_config() {
        let origin = serve_once("200 OK", r#"{"version":"0.1.0","authMode":"pairing","hasAdmin":true}"#);
        assert_eq!(verify_arigami(&origin), Ok(Checked::Arigami));
    }

    #[test]
    fn accepts_a_machine_behind_the_control_plane_gate() {
        // Caddy forward_auth passes the gate's own redirect on: the whole `rd` is escaped.
        let caddy = "https://cp.lab.example/auth/login?rd=https%3A%2F%2Fu-1a2b.lab.example%2F__api%2Fconfig";
        assert_eq!(judged(TENANT, 302, Some(caddy), ""), Ok(Checked::Gated));
        // ingress-nginx builds it itself (auth-signin) and escapes only the path.
        let nginx = "https://cp.lab.example/auth/login?rd=https://u-1a2b.lab.example%2F__api%2Fconfig";
        assert_eq!(judged(TENANT, 302, Some(nginx), ""), Ok(Checked::Gated));
        assert_eq!(judged(TENANT, 307, Some(caddy), ""), Ok(Checked::Gated));
    }

    #[test]
    fn the_gate_redirect_is_read_off_the_wire_over_http() {
        let origin = serve_redirect("302 Found", |me| format!("http://cp.lab.example/auth/login?rd={me}%2F__api%2Fconfig"));
        assert_eq!(verify_arigami(&origin), Ok(Checked::Gated));
        // A Location with only a path is read against the address that was asked.
        let origin = serve_redirect("302 Found", |_| "/login?next=%2F__api%2Fconfig".into());
        let why = unknown(verify_arigami(&origin));
        assert!(why.contains("127.0.0.1/login"), "{why}");
    }

    #[test]
    fn curl_reports_the_status_the_redirect_and_the_body() {
        if Command::new("curl").arg("--version").output().is_err() {
            eprintln!("curl is not installed, the https path is not tested");
            return;
        }
        // curl is the https path; a plain http server is enough to test what is read from it.
        let origin = serve_redirect("302 Found", |me| format!("http://cp.lab.example/auth/login?rd={me}%2F__api%2Fconfig"));
        let a = curl_answer(&format!("{origin}{CONFIG_PATH}"), "127.0.0.1").expect("curl");
        assert_eq!(a.code, 302);
        assert_eq!(judge(&url::Url::parse(&origin).unwrap(), &a), Ok(Checked::Gated));

        let origin = serve_redirect("302 Found", |_| "/login".into());
        let a = curl_answer(&format!("{origin}{CONFIG_PATH}"), "127.0.0.1").expect("curl");
        assert_eq!(a.location.map(|u| u.to_string()), Some(format!("{origin}/login")));

        let origin = serve_once("200 OK", r#"{"version":"0.1.0","authMode":"pairing"}"#);
        let a = curl_answer(&format!("{origin}{CONFIG_PATH}"), "127.0.0.1").expect("curl");
        assert_eq!((a.code, a.location.is_none()), (200, true));
        assert_eq!(judge(&url::Url::parse(&origin).unwrap(), &a), Ok(Checked::Arigami));

        let origin = serve_once("403 Forbidden", "this workspace is not open to you");
        let a = curl_answer(&format!("{origin}{CONFIG_PATH}"), "127.0.0.1").expect("a 403 is an answer, not a failure");
        assert_eq!(a.code, 403);

        assert!(curl_answer("http://127.0.0.1:1/__api/config", "127.0.0.1").unwrap_err().starts_with("No answer from 127.0.0.1"));
    }

    #[test]
    fn asks_the_person_about_any_other_sign_in() {
        let sso = "https://sso.example.net/oauth2/authorize?client_id=abc&redirect_uri=https%3A%2F%2Fu-1a2b.lab.example%2Fcallback";
        assert!(unknown(judged(TENANT, 302, Some(sso), "")).contains("sends you to sso.example.net"));
        let own_page = "https://u-1a2b.lab.example/login?next=%2F__api%2Fconfig";
        assert!(unknown(judged(TENANT, 302, Some(own_page), "")).contains("u-1a2b.lab.example/login"));
        assert!(unknown(judged(TENANT, 401, None, "sign in first")).contains("answered 401"));
        assert!(unknown(judged(TENANT, 403, None, "")).contains("answered 403"));

        // /auth/login that does not lead back to this machine is not our gate.
        let elsewhere = "https://cp.lab.example/auth/login?rd=https%3A%2F%2Fu-9f9f.lab.example%2F__api%2Fconfig";
        unknown(judged(TENANT, 302, Some(elsewhere), ""));
        unknown(judged(TENANT, 302, Some("https://cp.lab.example/auth/login"), ""));
        unknown(judged(TENANT, 302, Some("https://cp.lab.example/auth/login?rd=%2Fworkspace"), ""));
        // The same host on another port is another origin.
        let other_port = "https://cp.lab.example/auth/login?rd=https%3A%2F%2Fu-1a2b.lab.example%3A8443%2F__api%2Fconfig";
        unknown(judged(TENANT, 302, Some(other_port), ""));
    }

    #[test]
    fn says_where_a_moved_machine_is() {
        let http = "http://box.lab.example";
        let err = judged(http, 301, Some("https://box.lab.example/__api/config"), "").unwrap_err();
        assert_eq!(err, "box.lab.example answers on https, not on http. Add it as https://box.lab.example");
        let err = judged(http, 308, Some("https://www.lab.example/__api/config"), "").unwrap_err();
        assert_eq!(err, "box.lab.example has moved to https://www.lab.example. Add that address instead");
    }

    #[test]
    fn still_refuses_what_is_not_a_sign_in() {
        let not_arigami = "u-1a2b.lab.example answers, but it is not an Arigami host";
        assert_eq!(judged(TENANT, 200, None, "<!doctype html><title>Sign in</title>").unwrap_err(), not_arigami);
        // A redirect with no address, to itself, or out of the web.
        assert_eq!(judged(TENANT, 302, None, "").unwrap_err(), not_arigami);
        assert_eq!(judged(TENANT, 302, Some("https://u-1a2b.lab.example/__api/config"), "").unwrap_err(), not_arigami);
        assert_eq!(judged(TENANT, 302, Some("ftp://files.lab.example/x"), "").unwrap_err(), not_arigami);
        for code in [204, 300, 304, 400, 404, 407, 500, 503] {
            assert!(judged(TENANT, code, None, "").is_err(), "{code}");
        }
    }

    #[test]
    fn only_the_machines_own_pages_get_the_badge() {
        let m = Machine { id: "m1".into(), name: "Lab".into(), origin: TENANT.into(), local: false };
        let page = |u: &str| on_machine(&url::Url::parse(u).unwrap(), &m);
        assert!(page("https://u-1a2b.lab.example/__host/"));
        assert!(page("https://u-1a2b.lab.example:443/__host/?session=1"));
        assert!(!page("https://cp.lab.example/auth/login?rd=https%3A%2F%2Fu-1a2b.lab.example%2F__host%2F"));
        assert!(!page("https://accounts.sso.example.net/signin"));
        assert!(!page("http://u-1a2b.lab.example/__host/"), "another scheme is another origin");
        assert!(!page("https://u-1a2b.lab.example.evil.example/__host/"));
        assert!(!page("about:blank"));
    }

    #[test]
    fn rejects_a_site_that_is_not_arigami() {
        // 200, valid HTTP, just not us — the case the picker used to accept.
        let origin = serve_once("200 OK", "<!doctype html><title>hello</title>");
        assert!(verify_arigami(&origin).is_err());
    }

    #[test]
    fn rejects_a_host_with_no_config_route() {
        let origin = serve_once("404 Not Found", "nope");
        assert!(verify_arigami(&origin).is_err());
    }

    #[test]
    fn rejects_an_address_nothing_answers() {
        // Port 1 on loopback: bindable only by root, never listening here.
        assert!(verify_arigami("http://127.0.0.1:1").is_err());
    }
}
