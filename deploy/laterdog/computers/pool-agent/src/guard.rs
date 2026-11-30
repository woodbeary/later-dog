use std::collections::HashSet;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, TcpListener};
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
    let chat = matches!(peer, IpAddr::V4(v4) if crate::net::in_chat_network(v4));
    peer.is_loopback() || peer.is_unspecified() || chat || local.contains(&peer)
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

pub fn listen(port: u16) -> io::Result<TcpListener> {
    TcpListener::bind((Ipv4Addr::UNSPECIFIED, port))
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
    for (target, flags) in proc_mounts(&std::fs::read_to_string("/proc/self/mounts").unwrap_or_default()) {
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
        for inside in ["127.0.0.1", "127.8.9.1", "::1", "10.0.0.1", "fd00::11", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "0.0.0.0", "10.202.0.6", "::ffff:10.202.9.2"] {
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
    fn reads_every_proc_mount_with_its_flags() {
        let mounts = "proc /proc proc rw,relatime 0 0\nsysfs /sys sysfs rw 0 0\nproc /run/cloudchamber/proc proc rw,nosuid,nodev,noexec,relatime 0 0\n";
        assert_eq!(
            proc_mounts(mounts),
            vec![("/proc".to_string(), mount::RELATIME), ("/run/cloudchamber/proc".to_string(), mount::NO_SUID | mount::NO_DEV | mount::NO_EXEC | mount::RELATIME)]
        );
    }
}
