//! What one socket does to another: resets, end of file, connection setup, and close.

use std::rc::Rc;

use super::net::{Net, Proto};
use super::queue::Record;
use super::{Domain, Kind, Link, Pending, Phase, RCV_SHUTDOWN, SHUTDOWN_MASK, Socket, SocketRef};
use crate::abi::Errno;
use crate::file::OpenFile;
use crate::host::{Host, PortEvent};
use crate::task::Pid;
use crate::wait::WaitKey;

/// Linux `tcp_reset`: the connection is gone and the next call reports why.
pub(crate) fn reset(sock: &mut Socket, woken: &mut Vec<WaitKey>) {
    let errno = match sock.link {
        Link::Pending(_) => Errno::ECONNREFUSED,
        _ if sock.shutdown & RCV_SHUTDOWN != 0 => Errno::EPIPE,
        _ => Errno::ECONNRESET,
    };
    sock.error = Some(errno);
    sock.shutdown = SHUTDOWN_MASK;
    sock.link = Link::Closed;
    sock.queues.wake_all(woken);
}

/// The peer sent its last byte: TCP's FIN.
pub(crate) fn end_of_file(sock: &mut Socket, woken: &mut Vec<WaitKey>) {
    sock.rx.release();
    sock.fin_received = true;
    sock.shutdown |= RCV_SHUTDOWN;
    sock.queues.wake_all(woken);
}

/// Joins a connecting socket and the server-side socket a listener hands to `accept`.
pub(crate) fn join(client: &SocketRef, server: &SocketRef) {
    let mut c = client.borrow_mut();
    let mut s = server.borrow_mut();
    c.link = Link::Peer(Rc::downgrade(server));
    s.link = Link::Peer(Rc::downgrade(client));
    s.phase = Phase::Connected;
    s.remote = c.local.clone().or(Some(super::addr::SockAddr::Unix(
        super::addr::UnixAddr::Unnamed,
    )));
    for side in [&mut *c, &mut *s] {
        if side.tcp() && !side.opts.sndbuf_locked {
            side.opts.sndbuf = super::TCP_SNDBUF_CONNECTED;
        }
    }
    c.peer_cred = Some(s.cred);
    s.peer_cred = Some(c.cred);
}

/// Whether a TCP client is still waiting for room in `listener`'s backlog.
pub(crate) fn still_waiting(
    waiter: &std::rc::Weak<std::cell::RefCell<Socket>>,
    listener: &SocketRef,
) -> bool {
    waiter.upgrade().is_some_and(|client| {
        matches!(&client.borrow().link, Link::Pending(Pending::Listener(target))
            if std::ptr::eq(target.as_ptr(), Rc::as_ptr(listener)))
    })
}

/// Closes the last file of a socket: tells its peer, ends listening and relaying, and gives
/// back the descriptors its queue held so the caller can release them.
pub(crate) fn close(
    sock: &SocketRef,
    net: &mut Net,
    host: &mut dyn Host,
    woken: &mut Vec<WaitKey>,
) -> Vec<Rc<OpenFile>> {
    let mut orphans = Vec::new();
    let link = std::mem::replace(&mut sock.borrow_mut().link, Link::Closed);
    let (tcp, unread, abort) = {
        let s = sock.borrow();
        (s.tcp(), !s.rx.is_empty(), s.opts.linger == (true, 0))
    };
    match link {
        Link::Listen(listener) => {
            stop_listening(sock, host);
            for child in listener.ready {
                let client = child.borrow().peer();
                if let Some(client) = client {
                    let mut c = client.borrow_mut();
                    if tcp {
                        reset(&mut c, woken);
                    } else {
                        c.shutdown = SHUTDOWN_MASK;
                        c.error = Some(Errno::ECONNRESET);
                        c.queues.wake_all(woken);
                    }
                }
                let link = std::mem::replace(&mut child.borrow_mut().link, Link::Closed);
                if let Link::Remote(conn) = link {
                    net.reset(host, conn);
                }
                orphans.extend(close(&child, net, host, woken));
            }
            for waiter in listener.waiting {
                if let Some(client) = waiter.upgrade()
                    && still_waiting(&waiter, sock)
                {
                    reset(&mut client.borrow_mut(), woken);
                }
            }
        }
        Link::Peer(peer) => {
            if let Some(peer) = peer.upgrade().filter(|peer| !Rc::ptr_eq(peer, sock)) {
                let mut p = peer.borrow_mut();
                match (tcp, p.kind) {
                    (true, _) if unread || abort => reset(&mut p, woken),
                    (true, _) => end_of_file(&mut p, woken),
                    (false, Kind::Stream | Kind::Seqpacket) => {
                        p.shutdown = SHUTDOWN_MASK;
                        if unread {
                            p.error = Some(Errno::ECONNRESET);
                        }
                        p.queues.wake_all(woken);
                    }
                    (false, Kind::Dgram | Kind::Raw) => {}
                }
            }
        }
        Link::Remote(conn) | Link::Pending(Pending::Relay(conn)) => {
            if unread || abort {
                net.reset(host, conn);
            } else {
                net.finish(host, conn);
            }
        }
        Link::Pending(Pending::Listener(_)) | Link::Closed => {}
    }
    net.unbind(sock);
    net.unbind_unix(sock);
    let mut gone = sock.borrow_mut();
    for record in gone.rx.drain() {
        let Record { fds, charge, .. } = record;
        orphans.extend(fds);
        if let Some(charge) = charge {
            charge.free(woken);
        }
    }
    // Who waits for room to send it a datagram finds that there is nobody.
    gone.queues.wake_all(woken);
    orphans
}

/// Reports that a listener stopped, for the preview.
pub(crate) fn stop_listening(sock: &SocketRef, host: &mut dyn Host) {
    let s = sock.borrow();
    if let Some(addr) = s.local.as_ref().and_then(super::addr::SockAddr::inet)
        && s.ns.is_boot()
    {
        host.port_event(PortEvent {
            addr,
            pid: Pid::from_raw(s.cred.pid),
            listening: false,
        });
    }
}

/// Joins `client` to a new server-side socket queued on `listener` and wakes both.
pub(crate) fn establish(
    client: &SocketRef,
    server: &SocketRef,
    listener: &SocketRef,
    woken: &mut Vec<WaitKey>,
) {
    join(client, server);
    client.borrow_mut().queues.wake_all(woken);
    let mut l = listener.borrow_mut();
    if let Link::Listen(queue) = &mut l.link {
        server.borrow_mut().unaccepted = true;
        queue.ready.push_back(Rc::clone(server));
    }
    l.queues.wake_readers(woken);
}

/// Which port table a socket binds in.
pub(crate) fn proto(sock: &Socket) -> Proto {
    if sock.kind == Kind::Stream {
        Proto::Tcp
    } else {
        Proto::Udp
    }
}

/// Whether `sock` reports IPv6 addresses.
pub(crate) fn v6(sock: &Socket) -> bool {
    sock.domain == Domain::Inet6
}
