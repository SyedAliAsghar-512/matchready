//! Windows: TCP/UDP owner tables + process names + svchost services. Read-only.

use super::known::classify;
use super::ProcNet;
use mrtypes::AppError;
use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::NetworkManagement::IpHelper::*;
use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6};
use windows::Win32::System::Services::*;
use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

const ERROR_INSUFFICIENT_BUFFER: u32 = 122;

fn table(tcp: bool, af: u32) -> Option<Vec<u64>> {
    let mut size: u32 = 64 * 1024;
    for _ in 0..5 {
        let mut buf = vec![0u64; (size as usize).div_ceil(8)];
        // SAFETY: buffer of `size` bytes, 8-byte aligned; size is updated on overflow.
        let rc = unsafe {
            if tcp {
                GetExtendedTcpTable(Some(buf.as_mut_ptr().cast()), &mut size, false, af, TCP_TABLE_OWNER_PID_ALL, 0)
            } else {
                GetExtendedUdpTable(Some(buf.as_mut_ptr().cast()), &mut size, false, af, UDP_TABLE_OWNER_PID, 0)
            }
        };
        match rc {
            0 => return Some(buf),
            ERROR_INSUFFICIENT_BUFFER => size = size.saturating_add(16 * 1024),
            _ => return None,
        }
    }
    None
}

fn v4_remote(addr: u32) -> bool {
    let ip = Ipv4Addr::from(addr.to_ne_bytes());
    !(ip.is_loopback() || ip.is_unspecified() || ip.is_link_local())
}

fn v6_remote(b: &[u8; 16]) -> bool {
    let ip = Ipv6Addr::from(*b);
    if let Some(v4) = ip.to_ipv4_mapped() {
        return !(v4.is_loopback() || v4.is_unspecified());
    }
    !(ip.is_loopback() || ip.is_unspecified() || (ip.segments()[0] & 0xffc0) == 0xfe80)
}

fn count_connections() -> HashMap<u32, u32> {
    let mut per_pid: HashMap<u32, u32> = HashMap::new();
    const ESTABLISHED: u32 = 5;
    if let Some(buf) = table(true, AF_INET.0 as u32) {
        // SAFETY: MIB_TCPTABLE_OWNER_PID header followed by dwNumEntries rows inside `buf`.
        unsafe {
            let t = buf.as_ptr() as *const MIB_TCPTABLE_OWNER_PID;
            let n = (*t).dwNumEntries as usize;
            let first = std::ptr::addr_of!((*t).table) as *const MIB_TCPROW_OWNER_PID;
            let max = (buf.len() * 8) / std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
            for i in 0..n.min(max) {
                let r = &*first.add(i);
                if r.dwState == ESTABLISHED && v4_remote(r.dwRemoteAddr) {
                    *per_pid.entry(r.dwOwningPid).or_default() += 1;
                }
            }
        }
    }
    if let Some(buf) = table(true, AF_INET6.0 as u32) {
        // SAFETY: as above for the IPv6 table.
        unsafe {
            let t = buf.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID;
            let n = (*t).dwNumEntries as usize;
            let first = std::ptr::addr_of!((*t).table) as *const MIB_TCP6ROW_OWNER_PID;
            let max = (buf.len() * 8) / std::mem::size_of::<MIB_TCP6ROW_OWNER_PID>();
            for i in 0..n.min(max) {
                let r = &*first.add(i);
                if r.dwState == ESTABLISHED && v6_remote(&r.ucRemoteAddr) {
                    *per_pid.entry(r.dwOwningPid).or_default() += 1;
                }
            }
        }
    }
    // UDP sockets have no remote address; count bound non-loopback sockets, which catches
    // torrent clients, QUIC in browsers and game launchers.
    if let Some(buf) = table(false, AF_INET.0 as u32) {
        // SAFETY: MIB_UDPTABLE_OWNER_PID header followed by rows.
        unsafe {
            let t = buf.as_ptr() as *const MIB_UDPTABLE_OWNER_PID;
            let n = (*t).dwNumEntries as usize;
            let first = std::ptr::addr_of!((*t).table) as *const MIB_UDPROW_OWNER_PID;
            let max = (buf.len() * 8) / std::mem::size_of::<MIB_UDPROW_OWNER_PID>();
            for i in 0..n.min(max) {
                let r = &*first.add(i);
                let ip = Ipv4Addr::from(r.dwLocalAddr.to_ne_bytes());
                if !ip.is_loopback() && r.dwOwningPid > 4 {
                    *per_pid.entry(r.dwOwningPid).or_default() += 1;
                }
            }
        }
    }
    per_pid
}

fn process_name(pid: u32) -> Option<String> {
    match pid {
        0 => return Some("System Idle".into()),
        4 => return Some("System".into()),
        _ => {}
    }
    // SAFETY: limited-information handle, closed below.
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, windows_core::PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
        let _ = CloseHandle(h);
        if !ok {
            return None;
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit('\\').next().map(str::to_string)
    }
}

/// pid -> service short names for running Win32 services.
fn services_by_pid() -> HashMap<u32, Vec<String>> {
    let mut map: HashMap<u32, Vec<String>> = HashMap::new();
    // SAFETY: service manager handle closed below; buffer sized by the first call.
    unsafe {
        let Ok(scm) = OpenSCManagerW(None, None, SC_MANAGER_CONNECT | SC_MANAGER_ENUMERATE_SERVICE) else { return map };
        let mut needed = 0u32;
        let mut count = 0u32;
        let mut resume = 0u32;
        let _ = EnumServicesStatusExW(scm, SC_ENUM_PROCESS_INFO, SERVICE_WIN32, SERVICE_ACTIVE, None, &mut needed, &mut count, Some(&mut resume), None);
        if needed > 0 {
            let mut buf = vec![0u64; (needed as usize + 4096).div_ceil(8)];
            let bytes = std::slice::from_raw_parts_mut(buf.as_mut_ptr() as *mut u8, buf.len() * 8);
            resume = 0;
            if EnumServicesStatusExW(scm, SC_ENUM_PROCESS_INFO, SERVICE_WIN32, SERVICE_ACTIVE, Some(bytes), &mut needed, &mut count, Some(&mut resume), None).is_ok() {
                let first = buf.as_ptr() as *const ENUM_SERVICE_STATUS_PROCESSW;
                for i in 0..count as usize {
                    let s = &*first.add(i);
                    if let Ok(name) = s.lpServiceName.to_string() {
                        map.entry(s.ServiceStatusProcess.dwProcessId).or_default().push(name.to_ascii_lowercase());
                    }
                }
            }
        }
        let _ = CloseServiceHandle(scm);
    }
    map
}

pub(super) fn list() -> Result<Vec<ProcNet>, AppError> {
    let per_pid = count_connections();
    let services = services_by_pid();
    let mut out = Vec::new();
    for (pid, connections) in per_pid {
        let name = match process_name(pid) {
            Some(n) if n.eq_ignore_ascii_case("svchost.exe") => {
                let svc = services.get(&pid).and_then(|list| {
                    list.iter().find(|s| classify(&format!("svc:{s}")).is_some()).or_else(|| list.first()).cloned()
                });
                match svc {
                    Some(s) => format!("svc:{s}"),
                    None => "svc:svchost".into(),
                }
            }
            Some(n) => n,
            None => continue,
        };
        out.push(ProcNet { pid, name, connections });
    }
    Ok(out)
}
