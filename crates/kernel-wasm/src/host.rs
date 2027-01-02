//! The kernel's [`Host`] backed by functions the kernel worker passes in at instantiation.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, SocketAddrV6};

use system_core::abi::{Errno, SockaddrIn, SockaddrIn6, Timespec, socket};
use system_core::host::{ConnId, Host, PortEvent};
use system_core::{ImageKind, Pid, ProcessImage, TaskId};

const NANOS_PER_SEC: i64 = 1_000_000_000;

/// Functions the kernel worker provides in the `nuriteo_kernel_host` import module.
#[cfg(target_arch = "wasm32")]
mod imports {
    #[link(wasm_import_module = "nuriteo_kernel_host")]
    unsafe extern "C" {
        pub(super) fn now_ns() -> i64;
        pub(super) fn monotonic_ns() -> i64;
        pub(super) fn random(ptr: *mut u8, len: usize);
        pub(super) fn wake_at_ns(deadline: i64);
        pub(super) fn cpu_count() -> u32;
        pub(super) fn memory_bytes() -> u64;
        pub(super) fn panic(ptr: *const u8, len: usize);
        pub(super) fn start_process(pid: u32, image: *const u8, len: usize) -> u32;
        pub(super) fn stop_process(pid: u32);
        pub(super) fn signal_pending(task: u32, pending: u32);
        pub(super) fn instructions(task: u32) -> u64;
        pub(super) fn watch_ready();
        pub(super) fn net_connect(conn: u32, addr: *const u8, len: usize) -> u32;
        pub(super) fn net_send_ready(conn: u32);
        pub(super) fn net_recv_ready(conn: u32);
        pub(super) fn net_reset(conn: u32);
        pub(super) fn net_routes(v6: u32) -> u32;
        pub(super) fn net_datagram(
            port: u32,
            addr: *const u8,
            addr_len: usize,
            data: *const u8,
            len: usize,
        );
        pub(super) fn port_event(pid: u32, listening: u32, addr: *const u8, len: usize);
    }
}

/// Native stand-ins so the exports compile and lint on the build host; tests use `TestHost`.
#[cfg(not(target_arch = "wasm32"))]
mod imports {
    use std::sync::OnceLock;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    fn start() -> Instant {
        static START: OnceLock<Instant> = OnceLock::new();
        *START.get_or_init(Instant::now)
    }

    pub(super) unsafe fn now_ns() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| {
                i64::try_from(since.as_nanos()).unwrap_or(i64::MAX)
            })
    }

    pub(super) unsafe fn monotonic_ns() -> i64 {
        i64::try_from(start().elapsed().as_nanos()).unwrap_or(i64::MAX)
    }

    pub(super) unsafe fn random(ptr: *mut u8, len: usize) {
        // SAFETY: callers pass a live, writable buffer of `len` bytes.
        let buf = unsafe { std::slice::from_raw_parts_mut(ptr, len) };
        buf.fill(0x5a);
    }

    pub(super) unsafe fn wake_at_ns(_deadline: i64) {}

    pub(super) unsafe fn cpu_count() -> u32 {
        1
    }

    pub(super) unsafe fn memory_bytes() -> u64 {
        1 << 30
    }

    pub(super) unsafe fn panic(_ptr: *const u8, _len: usize) {}

    pub(super) unsafe fn start_process(_pid: u32, _image: *const u8, _len: usize) -> u32 {
        38
    }

    pub(super) unsafe fn stop_process(_pid: u32) {}

    pub(super) unsafe fn signal_pending(_task: u32, _pending: u32) {}

    pub(super) unsafe fn instructions(_task: u32) -> u64 {
        0
    }

    pub(super) unsafe fn watch_ready() {}

    pub(super) unsafe fn net_connect(_conn: u32, _addr: *const u8, _len: usize) -> u32 {
        101
    }

    pub(super) unsafe fn net_send_ready(_conn: u32) {}

    pub(super) unsafe fn net_recv_ready(_conn: u32) {}

    pub(super) unsafe fn net_reset(_conn: u32) {}

    pub(super) unsafe fn net_routes(_v6: u32) -> u32 {
        0
    }

    pub(super) unsafe fn net_datagram(
        _port: u32,
        _addr: *const u8,
        _addr_len: usize,
        _data: *const u8,
        _len: usize,
    ) {
    }

    pub(super) unsafe fn port_event(_pid: u32, _listening: u32, _addr: *const u8, _len: usize) {}
}

/// Reports a panic message to the kernel worker just before the module traps.
pub fn report_panic(message: &str) {
    // SAFETY: the import only reads `len` bytes at `ptr`, which `message` keeps alive.
    unsafe { imports::panic(message.as_ptr(), message.len()) }
}

/// The host the browser or Node kernel worker provides through imports.
#[derive(Debug, Default)]
pub struct WasmHost;

impl Host for WasmHost {
    fn now(&self) -> Timespec {
        // SAFETY: the import takes no arguments.
        timespec(unsafe { imports::now_ns() })
    }

    fn monotonic(&self) -> Timespec {
        // SAFETY: the import takes no arguments.
        timespec(unsafe { imports::monotonic_ns() })
    }

    fn random(&mut self, buf: &mut [u8]) {
        // SAFETY: the import writes at most `buf.len()` bytes into `buf`.
        unsafe { imports::random(buf.as_mut_ptr(), buf.len()) }
    }

    fn wake_at(&mut self, deadline: Timespec) {
        let nanos = deadline
            .tv_sec
            .saturating_mul(NANOS_PER_SEC)
            .saturating_add(deadline.tv_nsec);
        // SAFETY: the import takes a plain integer.
        unsafe { imports::wake_at_ns(nanos) }
    }

    fn cpu_count(&self) -> u32 {
        // SAFETY: the import takes no arguments.
        unsafe { imports::cpu_count() }
    }

    fn memory_bytes(&self) -> u64 {
        // SAFETY: the import takes no arguments.
        unsafe { imports::memory_bytes() }
    }

    fn kernel_bytes(&self) -> u64 {
        crate::heap::MOST
    }

    fn low_memory(&mut self) -> bool {
        crate::heap::is_low()
    }

    /// The host must not call back into the module from this import: the kernel is mid-call.
    fn start_process(&mut self, pid: Pid, image: ProcessImage) -> Result<(), Errno> {
        let bytes = encode_image(&image);
        // SAFETY: the import only reads `bytes.len()` bytes at the pointer, which `bytes` keeps
        // alive for the call.
        let errno = unsafe { imports::start_process(pid.as_u32(), bytes.as_ptr(), bytes.len()) };
        match errno {
            0 => Ok(()),
            raw => Err(i32::try_from(raw)
                .ok()
                .and_then(Errno::from_raw)
                .unwrap_or(Errno::EAGAIN)),
        }
    }

    fn stop_process(&mut self, pid: Pid) {
        // SAFETY: the import takes a plain integer.
        unsafe { imports::stop_process(pid.as_u32()) }
    }

    fn signal_pending(&mut self, task: TaskId, pending: bool) {
        // SAFETY: the import takes plain integers.
        unsafe { imports::signal_pending(task.as_u32(), u32::from(pending)) }
    }

    fn instructions(&self, task: TaskId) -> u64 {
        // SAFETY: the import takes a plain integer.
        unsafe { imports::instructions(task.as_u32()) }
    }

    fn watch_ready(&mut self) {
        // SAFETY: the import takes no arguments.
        unsafe { imports::watch_ready() }
    }

    /// The host must not call back into the module from this import; it answers later with
    /// `kernel_net_event`.
    fn net_connect(&mut self, conn: ConnId, addr: SocketAddr) -> Result<(), Errno> {
        let bytes = encode_sockaddr(addr);
        // SAFETY: the import only reads `bytes.len()` bytes at the pointer.
        let errno = unsafe { imports::net_connect(conn.0, bytes.as_ptr(), bytes.len()) };
        match errno {
            0 => Ok(()),
            raw => Err(i32::try_from(raw)
                .ok()
                .and_then(Errno::from_raw)
                .unwrap_or(Errno::ENETUNREACH)),
        }
    }

    fn net_send_ready(&mut self, conn: ConnId) {
        // SAFETY: the import takes a plain integer.
        unsafe { imports::net_send_ready(conn.0) }
    }

    fn net_recv_ready(&mut self, conn: ConnId) {
        // SAFETY: the import takes a plain integer.
        unsafe { imports::net_recv_ready(conn.0) }
    }

    fn net_reset(&mut self, conn: ConnId) {
        // SAFETY: the import takes a plain integer.
        unsafe { imports::net_reset(conn.0) }
    }

    fn net_routes(&self, dest: IpAddr) -> bool {
        // SAFETY: the import takes a plain integer.
        unsafe { imports::net_routes(u32::from(dest.is_ipv6())) != 0 }
    }

    fn net_datagram(&mut self, port: u16, dest: SocketAddr, data: &[u8]) {
        let addr = encode_sockaddr(dest);
        // SAFETY: the import only reads the given lengths at the two pointers.
        unsafe {
            imports::net_datagram(
                u32::from(port),
                addr.as_ptr(),
                addr.len(),
                data.as_ptr(),
                data.len(),
            );
        }
    }

    fn port_event(&mut self, event: PortEvent) {
        let bytes = encode_sockaddr(event.addr);
        // SAFETY: the import only reads `bytes.len()` bytes at the pointer.
        unsafe {
            imports::port_event(
                event.pid.as_u32(),
                u32::from(event.listening),
                bytes.as_ptr(),
                bytes.len(),
            );
        }
    }
}

/// `addr` as Linux lays it out: a 16-byte `sockaddr_in` or a 28-byte `sockaddr_in6`.
#[must_use]
pub fn encode_sockaddr(addr: SocketAddr) -> Vec<u8> {
    match addr {
        SocketAddr::V4(v4) => {
            let mut bytes = vec![0; SockaddrIn::SIZE];
            SockaddrIn {
                sin_family: u16::try_from(socket::AF_INET).expect("small"),
                sin_port: v4.port().to_be_bytes(),
                sin_addr: v4.ip().octets(),
                sin_zero: [0; 8],
            }
            .encode(&mut bytes);
            bytes
        }
        SocketAddr::V6(v6) => {
            let mut bytes = vec![0; SockaddrIn6::SIZE];
            SockaddrIn6 {
                sin6_family: u16::try_from(socket::AF_INET6).expect("small"),
                sin6_port: v6.port().to_be_bytes(),
                sin6_flowinfo: v6.flowinfo().to_be_bytes(),
                sin6_addr: v6.ip().octets(),
                sin6_scope_id: v6.scope_id(),
            }
            .encode(&mut bytes);
            bytes
        }
    }
}

/// An IP address the host passed as `sockaddr_in` or `sockaddr_in6`, or `None`.
#[must_use]
pub fn decode_sockaddr(bytes: &[u8]) -> Option<SocketAddr> {
    let family = u32::from(u16::from_le_bytes(bytes.get(..2)?.try_into().ok()?));
    if family == socket::AF_INET && bytes.len() >= SockaddrIn::SIZE {
        let sin = SockaddrIn::decode(bytes);
        let ip = IpAddr::V4(Ipv4Addr::from(sin.sin_addr));
        return Some(SocketAddr::new(ip, u16::from_be_bytes(sin.sin_port)));
    }
    if family == socket::AF_INET6 && bytes.len() >= SockaddrIn6::SIZE {
        let sin6 = SockaddrIn6::decode(bytes);
        return Some(SocketAddr::V6(SocketAddrV6::new(
            Ipv6Addr::from(sin6.sin6_addr),
            u16::from_be_bytes(sin6.sin6_port),
            u32::from_be_bytes(sin6.sin6_flowinfo),
            sin6.sin6_scope_id,
        )));
    }
    None
}

/// Lays out `image` for the `start_process` import, all integers little-endian `u32`:
/// `kind` (`0` script, `1` wasm, `2` ELF), the path and the path it was called by as
/// `len, bytes`, then `argc` and each argument as `len, bytes`, then `envc` and each environment
/// string as `len, bytes`, then whether the process resumes a fork (`0` or `1`) and the fork's
/// token.
#[must_use]
pub fn encode_image(image: &ProcessImage) -> Vec<u8> {
    fn put(out: &mut Vec<u8>, value: usize) {
        let value = u32::try_from(value).expect("image parts fit in u32");
        out.extend_from_slice(&value.to_le_bytes());
    }
    fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
        put(out, bytes.len());
        out.extend_from_slice(bytes);
    }
    let kind: u32 = match image.kind {
        ImageKind::Script => 0,
        ImageKind::Wasm => 1,
        ImageKind::Elf => 2,
    };
    let mut out = kind.to_le_bytes().to_vec();
    put_bytes(&mut out, &image.path);
    put_bytes(&mut out, &image.called);
    for strings in [&image.argv, &image.envp] {
        put(&mut out, strings.len());
        for string in strings {
            put_bytes(&mut out, string);
        }
    }
    put(&mut out, usize::from(image.resume.is_some()));
    out.extend_from_slice(&image.resume.unwrap_or(0).to_le_bytes());
    out
}

fn timespec(nanos: i64) -> Timespec {
    Timespec {
        tv_sec: nanos.div_euclid(NANOS_PER_SEC),
        tv_nsec: nanos.rem_euclid(NANOS_PER_SEC),
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_sockaddr, encode_image, encode_sockaddr, timespec};
    use system_core::{ImageKind, ProcessImage};

    #[test]
    fn an_image_is_laid_out_as_length_prefixed_parts() {
        let image = ProcessImage {
            path: b"/bin/cat".to_vec(),
            called: b"cat".to_vec(),
            argv: vec![b"cat".to_vec(), b"-".to_vec()],
            envp: vec![b"A=1".to_vec()],
            kind: ImageKind::Wasm,
            resume: Some(7),
        };
        let mut expected = vec![1, 0, 0, 0, 8, 0, 0, 0];
        expected.extend_from_slice(b"/bin/cat");
        expected.extend_from_slice(&[3, 0, 0, 0]);
        expected.extend_from_slice(b"cat");
        expected.extend_from_slice(&[2, 0, 0, 0, 3, 0, 0, 0]);
        expected.extend_from_slice(b"cat");
        expected.extend_from_slice(&[1, 0, 0, 0, b'-', 1, 0, 0, 0, 3, 0, 0, 0]);
        expected.extend_from_slice(b"A=1");
        expected.extend_from_slice(&[1, 0, 0, 0, 7, 0, 0, 0]);
        assert_eq!(encode_image(&image), expected);
    }

    #[test]
    fn socket_addresses_round_trip_as_linux_lays_them_out() {
        for text in ["127.0.0.1:8080", "[::1]:443", "[fe80::1%3]:9"] {
            let addr = text.parse().expect("an address");
            let bytes = encode_sockaddr(addr);
            assert_eq!(decode_sockaddr(&bytes), Some(addr), "{text}");
        }
        assert_eq!(
            encode_sockaddr("127.0.0.1:8080".parse().expect("an address"))[..8],
            [2, 0, 0x1f, 0x90, 127, 0, 0, 1]
        );
        assert_eq!(
            decode_sockaddr(&[1, 0, b'/', 0]),
            None,
            "AF_UNIX is not an IP address"
        );
        assert_eq!(decode_sockaddr(&[2, 0, 0, 80]), None, "too short");
    }

    #[test]
    fn nanoseconds_split_into_a_normalized_timespec() {
        let ts = timespec(-1);
        assert_eq!((ts.tv_sec, ts.tv_nsec), (-1, 999_999_999));
        let ts = timespec(3_000_000_007);
        assert_eq!((ts.tv_sec, ts.tv_nsec), (3, 7));
    }
}
