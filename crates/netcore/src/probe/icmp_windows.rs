//! ICMP echo on Windows via `IcmpSendEcho2` (IP Helper). Works without admin rights.
//! TTL and the Don't-Fragment flag are set through `IP_OPTION_INFORMATION`; a TTL that runs out
//! on the way comes back as `IP_TTL_EXPIRED_TRANSIT` with the hop's address. Each probe runs on
//! the blocking thread pool (the call is synchronous with its own timeout).

use super::packet::EchoKind;
use super::EchoResult;
use mrtypes::AppError;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{GetLastError, HANDLE};
use windows::Win32::NetworkManagement::IpHelper::{
    IcmpCloseHandle, IcmpCreateFile, IcmpSendEcho2, ICMP_ECHO_REPLY, IP_DEST_HOST_UNREACHABLE, IP_DEST_NET_UNREACHABLE,
    IP_DEST_PORT_UNREACHABLE, IP_DEST_PROT_UNREACHABLE, IP_DEST_UNREACHABLE, IP_FLAG_DF, IP_OPTION_INFORMATION,
    IP_PACKET_TOO_BIG, IP_REQ_TIMED_OUT, IP_SUCCESS, IP_TTL_EXPIRED_TRANSIT,
};

struct HandleBox(isize);

impl Drop for HandleBox {
    fn drop(&mut self) {
        // SAFETY: the handle came from IcmpCreateFile and is closed exactly once.
        unsafe {
            let _ = IcmpCloseHandle(HANDLE(self.0 as *mut core::ffi::c_void));
        }
    }
}

pub struct WinIcmp {
    handle: Arc<HandleBox>,
}

impl WinIcmp {
    pub fn new() -> Result<Self, AppError> {
        // SAFETY: plain Win32 call without arguments.
        let h = unsafe { IcmpCreateFile() }.map_err(|e| AppError::new("icmp-unavailable", format!("IcmpCreateFile failed: {e}")))?;
        Ok(Self { handle: Arc::new(HandleBox(h.0 as isize)) })
    }

    pub fn is_alive(&self) -> bool {
        true
    }

    pub async fn echo(&self, dst: Ipv4Addr, ttl: Option<u8>, payload_len: usize, timeout: Duration) -> Result<Option<EchoResult>, AppError> {
        self.echo_opts(dst, ttl, payload_len, false, timeout).await
    }

    /// Echo with optional Don't-Fragment flag (used for path-MTU discovery).
    pub async fn echo_opts(&self, dst: Ipv4Addr, ttl: Option<u8>, payload_len: usize, dont_fragment: bool, timeout: Duration) -> Result<Option<EchoResult>, AppError> {
        let handle = self.handle.clone();
        let timeout_ms = timeout.as_millis().clamp(1, u32::MAX as u128) as u32;
        let task = tokio::task::spawn_blocking(move || send_blocking(&handle, dst, ttl, payload_len, dont_fragment, timeout_ms));
        match task.await {
            Ok(r) => r,
            Err(e) => Err(AppError::new("icmp-failed", format!("ping task failed: {e}"))),
        }
    }
}

fn send_blocking(handle: &HandleBox, dst: Ipv4Addr, ttl: Option<u8>, payload_len: usize, dont_fragment: bool, timeout_ms: u32) -> Result<Option<EchoResult>, AppError> {
    let payload_len = payload_len.min(65_000);
    let data: Vec<u8> = (0..payload_len).map(|i| b"MatchReady network check "[i % 25]).collect();
    let mut opts = IP_OPTION_INFORMATION {
        Ttl: ttl.unwrap_or(128).max(1),
        Tos: 0,
        Flags: if dont_fragment { IP_FLAG_DF as u8 } else { 0 },
        OptionsSize: 0,
        OptionsData: std::ptr::null_mut(),
    };
    // Reply buffer: one ICMP_ECHO_REPLY + payload + 8 bytes for an ICMP error + IO_STATUS_BLOCK slack.
    let reply_size = std::mem::size_of::<ICMP_ECHO_REPLY>() + payload_len + 8 + 64;
    // u64 backing store keeps the buffer aligned for ICMP_ECHO_REPLY.
    let mut buf: Vec<u64> = vec![0u64; reply_size.div_ceil(8)];
    let dest = u32::from_ne_bytes(dst.octets());
    let start = Instant::now();
    // SAFETY: all pointers are valid for the duration of the call; sizes match the buffers.
    let n = unsafe {
        IcmpSendEcho2(
            HANDLE(handle.0 as *mut core::ffi::c_void),
            HANDLE::default(),
            None,
            None,
            dest,
            data.as_ptr() as *const core::ffi::c_void,
            payload_len as u16,
            Some(&mut opts as *const IP_OPTION_INFORMATION),
            buf.as_mut_ptr() as *mut core::ffi::c_void,
            (buf.len() * 8) as u32,
            timeout_ms,
        )
    };
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    // SAFETY: the buffer is at least size_of::<ICMP_ECHO_REPLY>() bytes and 8-byte aligned.
    let reply: ICMP_ECHO_REPLY = unsafe { std::ptr::read(buf.as_ptr() as *const ICMP_ECHO_REPLY) };
    let status = if n > 0 {
        reply.Status
    } else {
        // SAFETY: reads the calling thread's last-error value.
        unsafe { GetLastError() }.0
    };
    let from = Ipv4Addr::from(reply.Address.to_ne_bytes());
    let from = if reply.Address == 0 { dst } else { from };
    // Prefer our own sub-millisecond timing; the API only reports whole milliseconds.
    let rtt_ms = if n > 0 && (reply.RoundTripTime as f64) > elapsed_ms + 1.0 { reply.RoundTripTime as f64 } else { elapsed_ms };
    let kind = match status {
        IP_SUCCESS => Some(EchoKind::Reply),
        IP_TTL_EXPIRED_TRANSIT => Some(EchoKind::TtlExceeded),
        IP_PACKET_TOO_BIG => Some(EchoKind::PacketTooBig),
        IP_DEST_NET_UNREACHABLE | IP_DEST_HOST_UNREACHABLE | IP_DEST_PROT_UNREACHABLE | IP_DEST_PORT_UNREACHABLE | IP_DEST_UNREACHABLE => {
            Some(EchoKind::Unreachable)
        }
        IP_REQ_TIMED_OUT => None,
        // 11000..11050 are other IP_* statuses (bad route, TTL expired in reassembly, ...): lost.
        s if (11000..11100).contains(&s) => None,
        // ERROR_NETWORK_UNREACHABLE / ERROR_HOST_UNREACHABLE and friends: lost probe.
        1231 | 1232 | 1214 | 1168 => None,
        s if n == 0 => {
            return Err(AppError::new("icmp-failed", format!("IcmpSendEcho2 failed with error {s}")));
        }
        _ => None,
    };
    if kind.is_some() && reply.Address == 0 && status != IP_SUCCESS {
        // An error status without an address cannot be attributed to a hop.
        return Ok(None);
    }
    Ok(kind.map(|kind| EchoResult { kind, from, rtt_ms }))
}
