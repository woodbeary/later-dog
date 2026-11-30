use std::fs::File;
use std::io::Write;
use std::net::Ipv4Addr;
use std::process::{Command, Stdio};

pub const NETWORK_BASE: u32 = (10 << 24) | (202 << 16);
pub const NETWORK_PREFIX: u8 = 16;
pub const LINK_PREFIX: &str = "ldp";
pub const MAX_SLOT: u32 = 16_382;

#[derive(Debug, PartialEq, Eq)]
pub struct ChatNetwork {
    pub namespace: String,
    pub host_link: String,
    pub chat_link: String,
    pub host_address: Ipv4Addr,
    pub chat_address: Ipv4Addr,
}

pub fn for_slot(slot: u32) -> Option<ChatNetwork> {
    if slot == 0 || slot > MAX_SLOT {
        return None;
    }
    let block = NETWORK_BASE + slot * 4;
    Some(ChatNetwork {
        namespace: format!("ldpool{slot}"),
        host_link: format!("{LINK_PREFIX}{slot}"),
        chat_link: format!("ldq{slot}"),
        host_address: Ipv4Addr::from(block + 1),
        chat_address: Ipv4Addr::from(block + 2),
    })
}

pub fn in_chat_network(address: Ipv4Addr) -> bool {
    u32::from(address) >> (32 - NETWORK_PREFIX) == NETWORK_BASE >> (32 - NETWORK_PREFIX)
}

pub fn rules() -> String {
    let network = format!("{}/{NETWORK_PREFIX}", Ipv4Addr::from(NETWORK_BASE));
    format!(
        "table inet laterdog_pool_net
delete table inet laterdog_pool_net
table inet laterdog_pool_net {{
  chain post {{
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr {network} oifname != \"{LINK_PREFIX}*\" masquerade
  }}
  chain forward {{
    type filter hook forward priority filter; policy accept;
    iifname \"{LINK_PREFIX}*\" oifname \"{LINK_PREFIX}*\" drop
    oifname \"{LINK_PREFIX}*\" ct state established,related accept
    oifname \"{LINK_PREFIX}*\" drop
  }}
  chain input {{
    type filter hook input priority filter; policy accept;
    iifname \"{LINK_PREFIX}*\" ct state established,related accept
    iifname \"{LINK_PREFIX}*\" drop
  }}
}}
"
    )
}

pub fn slot_script(network: &ChatNetwork) -> String {
    let ChatNetwork { namespace, host_link, chat_link, host_address, chat_address } = network;
    [
        format!("[ -e /run/netns/{namespace} ] || ip netns add {namespace}"),
        format!("ip -n {namespace} link set lo up"),
        format!("ip link show {host_link} >/dev/null 2>&1 || ip link add {host_link} type veth peer name {chat_link} netns {namespace}"),
        format!("ip addr replace {host_address}/30 dev {host_link}"),
        format!("ip link set {host_link} up"),
        format!("ip -n {namespace} addr replace {chat_address}/30 dev {chat_link}"),
        format!("ip -n {namespace} link set {chat_link} up"),
        format!("ip -n {namespace} route replace default via {host_address}"),
    ]
    .join(" && ")
}

pub fn prepare_host() -> bool {
    if let Err(error) = std::fs::write("/proc/sys/net/ipv4/ip_forward", "1") {
        eprintln!("laterdog pool: could not let chats' own networks reach out: {error}");
        return false;
    }
    let loaded = Command::new("nft")
        .args(["-f", "-"])
        .stdin(Stdio::piped())
        .spawn()
        .and_then(|mut child| {
            child.stdin.take().map(|mut input| input.write_all(rules().as_bytes())).transpose()?;
            child.wait()
        });
    match loaded {
        Ok(status) if status.success() => true,
        Ok(status) => {
            eprintln!("laterdog pool: the chats' network rules did not load ({status})");
            false
        }
        Err(error) => {
            eprintln!("laterdog pool: the chats' network rules did not load: {error}");
            false
        }
    }
}

pub fn open_slot(slot: u32) -> Result<File, String> {
    let network = for_slot(slot).ok_or_else(|| format!("slot {slot} has no network"))?;
    File::open(format!("/run/netns/{}", network.namespace)).map_err(|error| format!("could not open the chat's own network: {error}"))
}

pub fn prepare_slot(slot: u32) -> Result<File, String> {
    let network = for_slot(slot).ok_or_else(|| format!("slot {slot} has no network"))?;
    let output = Command::new("/bin/sh").args(["-c", &slot_script(&network)]).stdin(Stdio::null()).output().map_err(|error| format!("could not make the chat's own network: {error}"))?;
    if !output.status.success() {
        return Err(format!("could not make the chat's own network: {}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    open_slot(slot)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gives_every_slot_its_own_small_network_and_never_shares_one() {
        let first = for_slot(1).unwrap();
        assert_eq!(first.namespace, "ldpool1");
        assert_eq!(first.host_link, "ldp1");
        assert_eq!(first.chat_link, "ldq1");
        assert_eq!(first.host_address, Ipv4Addr::new(10, 202, 0, 5));
        assert_eq!(first.chat_address, Ipv4Addr::new(10, 202, 0, 6));
        let last = for_slot(MAX_SLOT).unwrap();
        assert!(in_chat_network(last.chat_address));
        assert!(last.chat_link.len() <= 15 && last.host_link.len() <= 15);
        assert!(for_slot(0).is_none() && for_slot(MAX_SLOT + 1).is_none());
        let mut seen = std::collections::HashSet::new();
        for slot in 1..=500 {
            let network = for_slot(slot).unwrap();
            assert!(seen.insert(network.host_address) && seen.insert(network.chat_address), "slot {slot}");
        }
    }

    #[test]
    fn knows_the_chats_networks_apart_from_the_outside() {
        assert!(in_chat_network(Ipv4Addr::new(10, 202, 3, 6)));
        assert!(!in_chat_network(Ipv4Addr::new(10, 201, 0, 6)));
        assert!(!in_chat_network(Ipv4Addr::new(10, 0, 0, 1)));
    }

    #[test]
    fn rules_keep_chats_from_each_other_and_from_this_machine_but_let_them_out() {
        let rules = rules();
        assert!(rules.contains("ip saddr 10.202.0.0/16 oifname != \"ldp*\" masquerade"));
        assert!(rules.contains("iifname \"ldp*\" oifname \"ldp*\" drop"));
        assert!(rules.contains("iifname \"ldp*\" drop"));
        assert!(rules.find("iifname \"ldp*\" ct state established,related accept").unwrap() < rules.rfind("iifname \"ldp*\" drop").unwrap());
    }

    #[test]
    fn makes_each_slot_network_once_and_routes_it_out_through_this_machine() {
        let script = slot_script(&for_slot(7).unwrap());
        assert!(script.starts_with("[ -e /run/netns/ldpool7 ] || ip netns add ldpool7"));
        assert!(script.contains("ip link add ldp7 type veth peer name ldq7 netns ldpool7"));
        assert!(script.contains("ip -n ldpool7 route replace default via 10.202.0.29"));
    }
}
