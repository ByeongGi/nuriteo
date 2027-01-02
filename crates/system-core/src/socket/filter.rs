//! The filter of a socket: a program that reads what came for the socket and says how much of it
//! the socket gets. That of `SO_ATTACH_FILTER` is classic BPF; that of `SO_ATTACH_BPF` is eBPF.

use std::rc::Rc;

use crate::bpf::Program;
use crate::bpf::classic::Classic;

#[derive(Debug, Clone)]
pub(crate) enum Reader {
    Classic(Rc<Classic>),
    Extended(Rc<Program>),
}
