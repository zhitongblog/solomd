//! #253 / #200 / #828 — keep a wedged or broken accessibility bus from
//! freezing or crashing the window on Linux.
//!
//! On Linux, three separate pieces of our stack look up the AT-SPI bus address
//! with a *blocking* D-Bus call on the UI thread:
//!
//! * GTK's atk-bridge → `atspi_get_a11y_bus()`, which passes `-1` to
//!   `dbus_connection_send_with_reply_and_block()` — libdbus's default 25 s;
//! * WebKitGTK's `queryAccessibilityBusAddress()` in the UI process —
//!   `g_dbus_connection_send_message_with_reply_sync(..., 30000, ...)`;
//! * the same lookup again from the web process side.
//!
//! Two failure modes hurt real desktops:
//! 1. **Wedged bus (#253)** — `org.a11y.Bus` is present but never replies, so
//!    each layer burns its full 25–30 s timeout back to back.
//! 2. **Broken / unreachable socket (#828)** — `org.a11y.Bus.GetAddress` (or a
//!    stale `AT_SPI_BUS_ADDRESS` exported by the desktop session, e.g. Deepin 25
//!    DDE) returns a `unix:path=...` address whose socket cannot be connected.
//!    `libatk-bridge` 2.59+ logs `dbind-WARNING: Couldn't connect to
//!    accessibility bus: Failed to connect to socket ...` and leaves its global
//!    object register NULL; as soon as WebKitGTK 2.54+ builds its ATK tree on
//!    startup, `spi_register_object_to_path` dereferences `0x18` → SIGSEGV.
//!
//! So before GTK initializes: query the a11y bus address (or use an existing
//! `AT_SPI_BUS_ADDRESS`) and actually verify that the returned D-Bus endpoint
//! accepts a client connection within `PROBE_BUDGET`. If it succeeds, change
//! nothing — accessibility keeps working normally. If it fails or times out,
//! set `NO_AT_BRIDGE=1` and point AT-SPI/WebKit at a fast-failing address so
//! `libatk-bridge` is never loaded.

#[cfg(target_os = "linux")]
use std::sync::mpsc;
use std::time::Duration;

/// Env vars set when disabling accessibility for this process.
#[cfg(test)]
const DISABLE_KEYS: [&str; 3] = [
    "NO_AT_BRIDGE",
    "AT_SPI_BUS_ADDRESS",
    "WEBKIT_A11Y_BUS_ADDRESS",
];

/// An address that is syntactically valid but cannot connect, so every
/// consumer fails immediately instead of waiting out a timeout.
const DEAD_ADDRESS: &str = "unix:path=/nonexistent/solomd-a11y-unavailable";

/// How long we give the a11y bus to answer and accept a connection before
/// declaring it unusable.
///
/// A healthy bus replies and authenticates in milliseconds; the only case that
/// needs real time here is D-Bus *activation* of `at-spi-bus-launcher` on a
/// desktop that doesn't start it at login. Two seconds leaves room for a cold,
/// loaded boot while still being 12x better than the 25 s timeout.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const PROBE_BUDGET: Duration = Duration::from_millis(2000);

/// True when the user hasn't explicitly pinned `NO_AT_BRIDGE`.
///
/// Note (#828): unlike `NO_AT_BRIDGE`, a desktop session may export a stale
/// `AT_SPI_BUS_ADDRESS` pointing at a dead socket — we still validate that
/// address (without querying the session bus) and only disable `atk-bridge` if
/// connecting to it actually fails.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn should_probe<F: Fn(&str) -> bool>(is_set: F) -> bool {
    !is_set("NO_AT_BRIDGE")
}

/// What to export when the bus did not answer or its socket is unreachable.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn disable_vars() -> [(&'static str, &'static str); 3] {
    [
        // GTK: don't load atk-bridge at all (avoids both the 25 s timeout and
        // the #828 SIGSEGV in `spi_register_object_to_path`).
        ("NO_AT_BRIDGE", "1"),
        // libatspi: short-circuit its own lookup with an address that fails fast.
        ("AT_SPI_BUS_ADDRESS", DEAD_ADDRESS),
        // WebKitGTK: set means "don't query", for the UI and web processes both.
        ("WEBKIT_A11Y_BUS_ADDRESS", DEAD_ADDRESS),
    ]
}

/// Decode D-Bus address percent-escapes (`%XX`) in a parameter value.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn unescape_dbus_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parsed endpoint kind from a D-Bus address string.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
enum DbusEndpoint {
    UnixPath(String),
    Other,
}

/// Parse a `;`-separated D-Bus address list (e.g.
/// `unix:path=/run/user/1000/at-spi/bus_0,guid=...`) into endpoints.
/// Returns an empty vector for empty/whitespace-only addresses.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_dbus_endpoints(address: &str) -> Vec<DbusEndpoint> {
    let mut endpoints = Vec::new();
    for entry in address.split(';') {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let Some((transport, params)) = entry.split_once(':') else {
            endpoints.push(DbusEndpoint::Other);
            continue;
        };
        if transport == "unix" {
            let mut found_path = None;
            for kv in params.split(',') {
                if let Some((k, v)) = kv.split_once('=') {
                    if k == "path" && !v.is_empty() {
                        found_path = Some(unescape_dbus_value(v));
                        break;
                    }
                }
            }
            if let Some(p) = found_path {
                endpoints.push(DbusEndpoint::UnixPath(p));
            } else {
                endpoints.push(DbusEndpoint::Other);
            }
        } else {
            endpoints.push(DbusEndpoint::Other);
        }
    }
    endpoints
}

/// Fast pre-check for a D-Bus address: rejects empty addresses and addresses
/// where every entry is a filesystem `unix:path=...` that does not exist.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn address_passes_fast_check<F: Fn(&str) -> bool>(address: &str, path_exists: F) -> bool {
    let trimmed = address.trim();
    if trimmed.is_empty() || trimmed == DEAD_ADDRESS {
        return false;
    }
    let endpoints = parse_dbus_endpoints(trimmed);
    if endpoints.is_empty() {
        return false;
    }
    endpoints.iter().any(|ep| match ep {
        DbusEndpoint::UnixPath(p) => path_exists(p),
        DbusEndpoint::Other => true,
    })
}

/// Ask `org.a11y.Bus` for the bus address (or use `env_address` if already set)
/// and verify that we can actually connect to it within `PROBE_BUDGET`.
///
/// Runs on a throwaway thread: `GetAddress`, connecting to the session bus,
/// and connecting to the a11y bus can each block without reliable cancellation.
/// A detached thread that finishes late costs nothing; a blocked or crashing
/// main thread is the bug we're fixing.
#[cfg(target_os = "linux")]
fn bus_is_healthy_in_time(env_address: Option<String>) -> bool {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("a11y-bus-probe".into())
        .spawn(move || {
            let healthy = probe_once(env_address);
            let _ = tx.send(healthy);
        })
        .ok();

    // A late answer is the same as no answer: we've already decided by then.
    rx.recv_timeout(PROBE_BUDGET).unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn probe_address_connectable(addr: &str) -> bool {
    let trimmed = addr.trim();
    if !address_passes_fast_check(trimmed, |p| std::path::Path::new(p).exists()) {
        return false;
    }
    // Actually open & authenticate a client connection to the a11y bus (#828).
    // If the socket is stale, permission-denied, or refuses connections (the
    // exact condition that causes `dbind-WARNING: Couldn't connect to
    // accessibility bus` followed by SIGSEGV in `spi_register_object_to_path`),
    // `for_address_sync` returns `Err` here before GTK ever loads atk-bridge.
    gio::DBusConnection::for_address_sync(
        trimmed,
        gio::DBusConnectionFlags::AUTHENTICATION_CLIENT
            | gio::DBusConnectionFlags::MESSAGE_BUS_CONNECTION,
        None::<&gio::DBusAuthObserver>,
        gio::Cancellable::NONE,
    )
    .is_ok()
}

#[cfg(target_os = "linux")]
fn probe_once(env_address: Option<String>) -> bool {
    if let Some(addr) = env_address {
        return probe_address_connectable(&addr);
    }

    let Ok(bus) = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) else {
        // No session bus at all (bare TTY, container, broken session env).
        // Without a session bus, atk-bridge may still probe X11's AT_SPI_BUS
        // root property and crash on a dead socket (#828), so disable cleanly.
        return false;
    };

    let Ok(reply) = bus.call_sync(
        Some("org.a11y.Bus"),
        "/org/a11y/bus",
        "org.a11y.Bus",
        "GetAddress",
        None,
        None,
        gio::DBusCallFlags::NONE,
        PROBE_BUDGET.as_millis() as i32,
        gio::Cancellable::NONE,
    ) else {
        return false;
    };

    let Some((addr,)) = reply.get::<(String,)>() else {
        return false;
    };

    probe_address_connectable(&addr)
}

/// Called once, before GTK is initialised.
#[cfg(target_os = "linux")]
pub fn guard_against_wedged_a11y_bus() {
    if !should_probe(|k| std::env::var_os(k).is_some()) {
        return;
    }
    let env_address = std::env::var("AT_SPI_BUS_ADDRESS")
        .ok()
        .filter(|v| !v.trim().is_empty());
    if bus_is_healthy_in_time(env_address) {
        return;
    }
    for (key, value) in disable_vars() {
        std::env::set_var(key, value);
    }
    eprintln!(
        "SoloMD: the accessibility bus was unreachable or did not answer within {} ms — \
         starting with NO_AT_BRIDGE=1 for this process to prevent startup hangs/crashes (#253/#828).",
        PROBE_BUDGET.as_millis()
    );
}

#[cfg(not(target_os = "linux"))]
pub fn guard_against_wedged_a11y_bus() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probes_when_no_at_bridge_is_unset() {
        assert!(should_probe(|_| false));
        // Even if the desktop exported AT_SPI_BUS_ADDRESS, we still validate
        // that its socket is actually reachable (#828).
        assert!(should_probe(|k| k == "AT_SPI_BUS_ADDRESS"));
    }

    #[test]
    fn respects_explicit_no_at_bridge() {
        assert!(!should_probe(|k| k == "NO_AT_BRIDGE"));
    }

    #[test]
    fn disable_set_covers_gtk_atspi_and_webkit() {
        let vars = disable_vars();
        let keys: Vec<&str> = vars.iter().map(|(k, _)| *k).collect();
        assert_eq!(keys, DISABLE_KEYS.to_vec());
        // Every consumer must get something non-empty: WebKit treats an empty
        // string as "set", but libatspi ignores an empty AT_SPI_BUS_ADDRESS
        // and falls back to the blocking lookup we're trying to avoid.
        assert!(vars.iter().all(|(_, v)| !v.is_empty()));
    }

    #[test]
    fn probe_budget_is_far_below_the_timeouts_it_replaces() {
        // libdbus defaults to 25 s and WebKit asks for 30 s; the whole point is
        // to decide long before either of those, while still leaving room for
        // D-Bus activation of at-spi on a cold boot.
        assert!(PROBE_BUDGET < Duration::from_secs(5));
        assert!(PROBE_BUDGET >= Duration::from_secs(1));
    }

    #[test]
    fn dead_address_is_a_unix_socket_path_that_cannot_exist() {
        assert!(DEAD_ADDRESS.starts_with("unix:path=/"));
        assert!(!std::path::Path::new(&DEAD_ADDRESS["unix:path=".len()..]).exists());
    }

    #[test]
    fn issue_828_parses_dbus_unix_paths_and_rejects_missing_or_empty_addresses() {
        assert!(!address_passes_fast_check("", |_| true));
        assert!(!address_passes_fast_check("   ", |_| true));
        assert!(!address_passes_fast_check(DEAD_ADDRESS, |_| true));

        let addr = "unix:path=/run/user/1000/at-spi/bus_0,guid=abc123";
        assert_eq!(
            parse_dbus_endpoints(addr),
            vec![DbusEndpoint::UnixPath("/run/user/1000/at-spi/bus_0".into())]
        );
        assert!(!address_passes_fast_check(addr, |_| false));
        assert!(address_passes_fast_check(addr, |p| {
            p == "/run/user/1000/at-spi/bus_0"
        }));

        // Percent-escaped spaces in socket path
        let escaped = "unix:path=/tmp/my%20bus/at-spi";
        assert_eq!(
            parse_dbus_endpoints(escaped),
            vec![DbusEndpoint::UnixPath("/tmp/my bus/at-spi".into())]
        );

        // Abstract unix sockets pass the fast check and proceed to D-Bus connect
        let abstract_addr = "unix:abstract=/tmp/dbus-xyz,guid=123";
        assert!(address_passes_fast_check(abstract_addr, |_| false));
    }
}
