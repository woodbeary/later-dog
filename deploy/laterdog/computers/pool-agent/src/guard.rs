use std::collections::HashSet;
use std::fs;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, TcpListener};
use std::os::fd::FromRawFd;
use std::sync::atomic::{AtomicU64, Ordering};

pub const KEY_HEADER: &str = "x-laterdog-pool-key";
pub const KEY_ENV: &str = "LATERDOG_POOL_KEY";

pub mod mount {
    pub const READ_ONLY: u64 = 1;
    pub const NO_SUID: u64 = 2;
    pub const NO_DEV: u64 = 4;
    pub const NO_EXEC: u64 = 8;
    pub const NO_ATIME: u64 = 1024;
    pub const RELATIME: u64 = 1 << 21;
}

pub struct Key(Vec<u8>);

impl Key {
    pub fn new(value: &str) -> Option<Key> {
        let well_formed = (32..=256).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit());
        well_formed.then(|| Key(value.as_bytes().to_vec()))
    }

    pub fn from_env() -> Option<Key> {
        let value = std::env::var(KEY_ENV).ok();
        std::env::remove_var(KEY_ENV);
        value.as_deref().and_then(Key::new)
    }

    pub fn admits(&self, presented: Option<&str>) -> bool {
        let Some(presented) = presented.map(str::as_bytes) else { return false };
        presented.len() == self.0.len() && presented.iter().zip(&self.0).fold(0u8, |differs, (a, b)| differs | (a ^ b)) == 0
    }
}

#[derive(Default)]
pub struct Refusals {
    pub inside: AtomicU64,
    pub key: AtomicU64,
}

impl Refusals {
    pub fn note_inside(&self) -> u64 {
        self.inside.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn note_key(&self) -> u64 {
        self.key.fetch_add(1, Ordering::Relaxed) + 1
    }
}

fn plain(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        other => other,
    }
}

pub fn from_inside(peer: IpAddr, local: &HashSet<IpAddr>) -> bool {
    let peer = plain(peer);
    peer.is_loopback() || peer.is_unspecified() || local.contains(&peer)
}

pub fn local_addresses() -> HashSet<IpAddr> {
    let mut found = HashSet::new();
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return found;
    }
    let mut at = list;
    while !at.is_null() {
        let entry = unsafe { &*at };
        if !entry.ifa_addr.is_null() {
            let family = unsafe { (*entry.ifa_addr).sa_family } as i32;
            if family == libc::AF_INET {
                let address = unsafe { &*(entry.ifa_addr as *const libc::sockaddr_in) };
                found.insert(IpAddr::V4(Ipv4Addr::from(u32::from_be(address.sin_addr.s_addr))));
            } else if family == libc::AF_INET6 {
                let address = unsafe { &*(entry.ifa_addr as *const libc::sockaddr_in6) };
                found.insert(plain(IpAddr::V6(Ipv6Addr::from(address.sin6_addr.s6_addr))));
            }
        }
        at = entry.ifa_next;
    }
    unsafe { libc::freeifaddrs(list) };
    found
}

pub fn default_interface(routes: &str) -> Option<String> {
    routes.lines().skip(1).find_map(|line| {
        let mut fields = line.split_whitespace();
        let name = fields.next()?;
        let destination = fields.next()?;
        (destination == "00000000" && name != "lo").then(|| name.to_string())
    })
}

pub fn listen(port: u16) -> io::Result<(TcpListener, Option<String>)> {
    let device = default_interface(&fs::read_to_string("/proc/net/route").unwrap_or_default());
    let listener = bind(port, device.as_deref())?;
    Ok((listener, device))
}

fn check(result: libc::c_int) -> io::Result<()> {
    if result < 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

fn bind(port: u16, device: Option<&str>) -> io::Result<TcpListener> {
    let fd = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
    check(fd)?;
    let listener = unsafe { TcpListener::from_raw_fd(fd) };
    let one: libc::c_int = 1;
    check(unsafe { libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_REUSEADDR, &one as *const libc::c_int as *const libc::c_void, std::mem::size_of::<libc::c_int>() as libc::socklen_t) })?;
    if let Some(device) = device {
        bind_to_device(fd, device)?;
    }
    let mut address: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    address.sin_family = libc::AF_INET as libc::sa_family_t;
    address.sin_port = port.to_be();
    address.sin_addr = libc::in_addr { s_addr: u32::from(Ipv4Addr::UNSPECIFIED).to_be() };
    check(unsafe { libc::bind(fd, &address as *const libc::sockaddr_in as *const libc::sockaddr, std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t) })?;
    check(unsafe { libc::listen(fd, 1024) })?;
    Ok(listener)
}

#[cfg(target_os = "linux")]
fn bind_to_device(fd: libc::c_int, device: &str) -> io::Result<()> {
    let name = std::ffi::CString::new(device).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "bad interface name"))?;
    check(unsafe { libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_BINDTODEVICE, name.as_ptr() as *const libc::c_void, name.as_bytes().len() as libc::socklen_t) })
}

#[cfg(not(target_os = "linux"))]
fn bind_to_device(_fd: libc::c_int, _device: &str) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::Unsupported, "binding to one interface needs Linux"))
}

pub fn proc_mounts(mounts: &str) -> Vec<(String, u64)> {
    mounts
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let _source = fields.next()?;
            let target = fields.next()?;
            let kind = fields.next()?;
            let options = fields.next()?;
            if kind != "proc" {
                return None;
            }
            let flags = options.split(',').fold(0u64, |flags, option| {
                flags
                    | match option {
                        "nosuid" => mount::NO_SUID,
                        "nodev" => mount::NO_DEV,
                        "noexec" => mount::NO_EXEC,
                        "relatime" => mount::RELATIME,
                        "noatime" => mount::NO_ATIME,
                        "ro" => mount::READ_ONLY,
                        _ => 0,
                    }
            });
            Some((target.replace("\\040", " "), flags))
        })
        .collect()
}

#[cfg(target_os = "linux")]
pub fn hide_processes() -> Vec<String> {
    let mut hidden = Vec::new();
    for (target, flags) in proc_mounts(&fs::read_to_string("/proc/self/mounts").unwrap_or_default()) {
        let Ok(path) = std::ffi::CString::new(target.as_str()) else { continue };
        let source = std::ffi::CString::new("proc").unwrap();
        let data = std::ffi::CString::new("hidepid=invisible").unwrap();
        let done = unsafe { libc::mount(source.as_ptr(), path.as_ptr(), source.as_ptr(), (libc::MS_REMOUNT | flags as libc::c_ulong), data.as_ptr() as *const libc::c_void) } == 0;
        if done {
            hidden.push(target);
        } else {
            eprintln!("laterdog pool: could not hide other users' processes under {target}: {}", io::Error::last_os_error());
        }
    }
    hidden
}

#[cfg(not(target_os = "linux"))]
pub fn hide_processes() -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;

    #[test]
    fn a_key_admits_only_the_exact_value() {
        let key = Key::new(&"ab".repeat(32)).unwrap();
        assert!(key.admits(Some(&"ab".repeat(32))));
        assert!(!key.admits(Some(&"ab".repeat(31))));
        assert!(!key.admits(Some(&format!("{}ac", "ab".repeat(31)))));
        assert!(!key.admits(None));
        assert!(Key::new("short").is_none());
        assert!(Key::new(&"zz".repeat(32)).is_none());
    }

    #[test]
    fn the_key_leaves_the_agents_environment_once_read() {
        std::env::set_var(KEY_ENV, "cd".repeat(32));
        let key = Key::from_env().unwrap();
        assert!(key.admits(Some(&"cd".repeat(32))));
        assert!(std::env::var(KEY_ENV).is_err());
        assert!(Key::from_env().is_none());
    }

    #[test]
    fn counts_connections_from_this_machine_as_inside() {
        let local: HashSet<IpAddr> = ["10.0.0.1".parse().unwrap(), "fd00::11".parse().unwrap()].into_iter().collect();
        for inside in ["127.0.0.1", "127.8.9.1", "::1", "10.0.0.1", "fd00::11", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "0.0.0.0"] {
            assert!(from_inside(inside.parse().unwrap(), &local), "{inside}");
        }
        for outside in ["10.1.0.0", "10.0.0.2", "fd00::12", "::ffff:10.1.0.0"] {
            assert!(!from_inside(outside.parse().unwrap(), &local), "{outside}");
        }
    }

    #[test]
    fn finds_this_machines_own_addresses() {
        let local = local_addresses();
        assert!(local.contains(&IpAddr::V4(Ipv4Addr::LOCALHOST)));
    }

    #[test]
    fn picks_the_interface_that_carries_the_default_route() {
        let routes = "Iface\tDestination\tGateway\tFlags\nlo\t00000000\t00000000\t0001\ncfeth0\t0000000A\t00000000\t0001\ncfeth0\t00000000\t0100000A\t0003\n";
        assert_eq!(default_interface(routes), Some("cfeth0".into()));
        assert_eq!(default_interface("Iface\tDestination\n"), None);
    }

    #[test]
    fn reads_every_proc_mount_with_its_flags() {
        let mounts = "proc /proc proc rw,relatime 0 0\nsysfs /sys sysfs rw 0 0\nproc /run/cloudchamber/proc proc rw,nosuid,nodev,noexec,relatime 0 0\n";
        assert_eq!(
            proc_mounts(mounts),
            vec![("/proc".to_string(), mount::RELATIME), ("/run/cloudchamber/proc".to_string(), mount::NO_SUID | mount::NO_DEV | mount::NO_EXEC | mount::RELATIME)]
        );
    }

    #[test]
    fn listens_on_every_address_when_no_interface_is_named() {
        let listener = bind(0, None).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(TcpStream::connect(("127.0.0.1", port)).is_ok());
    }

    #[cfg(target_os = "linux")]
    fn connect_as(uid: u32, address: IpAddr, port: u16) -> bool {
        let pid = unsafe { libc::fork() };
        if pid == 0 {
            let dropped = unsafe { libc::setgroups(0, std::ptr::null()) == 0 && libc::setgid(uid) == 0 && libc::setuid(uid) == 0 };
            let reached = dropped && TcpStream::connect_timeout(&(address, port).into(), std::time::Duration::from_secs(2)).is_ok();
            unsafe { libc::_exit(if !dropped { 3 } else if reached { 0 } else { 1 }) };
        }
        let mut status = 0;
        unsafe { libc::waitpid(pid, &mut status, 0) };
        assert_ne!(libc::WEXITSTATUS(status), 3, "could not become uid {uid}");
        libc::WEXITSTATUS(status) == 0
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_chat_user_cannot_reach_a_listener_bound_to_the_outside_interface() {
        if unsafe { libc::geteuid() } != 0 {
            eprintln!("needs root to bind to an interface and to act as a chat user; run with sudo");
            return;
        }
        let device = default_interface(&fs::read_to_string("/proc/net/route").unwrap()).expect("a default route");
        let open = bind(0, None).unwrap();
        let open_port = open.local_addr().unwrap().port();
        let guarded = bind(0, Some(&device)).unwrap();
        let port = guarded.local_addr().unwrap().port();
        let own: Vec<IpAddr> = local_addresses().into_iter().filter(|address| address.is_ipv4() && !address.is_loopback()).collect();
        assert!(!own.is_empty());
        assert!(connect_as(20001, IpAddr::V4(Ipv4Addr::LOCALHOST), open_port), "the unguarded control listener is reachable");
        assert!(!connect_as(20001, IpAddr::V4(Ipv4Addr::LOCALHOST), port), "loopback");
        for address in own {
            assert!(connect_as(20001, address, open_port), "control {address}");
            assert!(!connect_as(20001, address, port), "{address}");
        }
        assert!(!connect_as(0, IpAddr::V4(Ipv4Addr::LOCALHOST), port), "even root inside the machine");
    }
}
