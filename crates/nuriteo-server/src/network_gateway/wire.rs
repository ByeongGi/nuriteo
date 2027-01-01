//! The frames between a kernel's network relay and the gateway. The relay's side is
//! `packages/browser-host/src/net/gateway-wire.ts`, which describes them; both are held to
//! `tests/fixtures/network-gateway/wire.json`.

use std::net::{IpAddr, SocketAddr};

use bytes::Bytes;

pub(crate) const VERSION: u32 = 1;
/// Bytes of one connection each side may send before the other grants more.
pub(crate) const WINDOW: u32 = 262_144;
/// The most bytes one data frame carries.
pub(crate) const CHUNK: usize = 65_536;
const HEADER: usize = 5;
/// The longest frame: a datagram with its address.
pub(crate) const MAX_FRAME: usize = HEADER + CHUNK + 32;

/// Why a connection was not made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub(crate) enum Failure {
    Refused = 0,
    NoRoute = 1,
    NoHost = 2,
    TimedOut = 3,
    Policy = 4,
    Limit = 5,
}

/// What the relay asks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Request {
    Open {
        id: u32,
        to: SocketAddr,
    },
    Data {
        id: u32,
        bytes: Bytes,
    },
    End {
        id: u32,
    },
    Reset {
        id: u32,
    },
    Credit {
        id: u32,
        bytes: u32,
    },
    Resolve {
        id: u32,
        name: String,
    },
    /// From the guest's UDP port `port`.
    Datagram {
        port: u16,
        to: SocketAddr,
        bytes: Bytes,
    },
}

/// What the gateway answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Reply<'a> {
    Hello {
        v6: bool,
    },
    Opened {
        id: u32,
    },
    Failed {
        id: u32,
        reason: Failure,
    },
    Data {
        id: u32,
        bytes: &'a [u8],
    },
    End {
        id: u32,
    },
    Reset {
        id: u32,
    },
    Credit {
        id: u32,
        bytes: u32,
    },
    /// No addresses say the name does not exist, or that the policy closes it.
    Resolved {
        id: u32,
        addresses: &'a [IpAddr],
    },
    LookupFailed {
        id: u32,
    },
    Datagram {
        port: u16,
        from: SocketAddr,
        bytes: &'a [u8],
    },
}

/// Bytes that are not one whole request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NotAFrame;

fn endpoint(bytes: &Bytes) -> Result<(SocketAddr, Bytes), NotAFrame> {
    let port = || Some(u16::from_be_bytes([*bytes.get(1)?, *bytes.get(2)?]));
    let port = port().ok_or(NotAFrame)?;
    let (ip, length): (IpAddr, usize) = match bytes[0] {
        4 => {
            let octets: [u8; 4] = bytes
                .get(3..7)
                .and_then(|octets| octets.try_into().ok())
                .ok_or(NotAFrame)?;
            (octets.into(), 7)
        }
        6 => {
            let octets: [u8; 16] = bytes
                .get(3..19)
                .and_then(|octets| octets.try_into().ok())
                .ok_or(NotAFrame)?;
            (octets.into(), 19)
        }
        _ => return Err(NotAFrame),
    };
    Ok((SocketAddr::new(ip, port), bytes.slice(length..)))
}

impl Request {
    pub(crate) fn decode(frame: &Bytes) -> Result<Self, NotAFrame> {
        if frame.len() < HEADER || frame.len() > MAX_FRAME {
            return Err(NotAFrame);
        }
        let id = u32::from_le_bytes([frame[1], frame[2], frame[3], frame[4]]);
        let rest = frame.slice(HEADER..);
        let empty = |request: Self| {
            if rest.is_empty() {
                Ok(request)
            } else {
                Err(NotAFrame)
            }
        };
        match frame[0] {
            1 => match endpoint(&rest)? {
                (to, more) if more.is_empty() => Ok(Self::Open { id, to }),
                _ => Err(NotAFrame),
            },
            2 if (1..=CHUNK).contains(&rest.len()) => Ok(Self::Data { id, bytes: rest }),
            3 => empty(Self::End { id }),
            4 => empty(Self::Reset { id }),
            5 => {
                let bytes: [u8; 4] = rest[..].try_into().map_err(|_| NotAFrame)?;
                Ok(Self::Credit {
                    id,
                    bytes: u32::from_le_bytes(bytes),
                })
            }
            6 if (1..=255).contains(&rest.len()) => Ok(Self::Resolve {
                id,
                name: std::str::from_utf8(&rest)
                    .map_err(|_| NotAFrame)?
                    .to_owned(),
            }),
            7 => {
                let port = u16::try_from(id)
                    .ok()
                    .filter(|port| *port > 0)
                    .ok_or(NotAFrame)?;
                let (to, bytes) = endpoint(&rest)?;
                Ok(Self::Datagram { port, to, bytes })
            }
            _ => Err(NotAFrame),
        }
    }
}

fn put_ip(out: &mut Vec<u8>, ip: IpAddr, port: Option<u16>) {
    out.push(if ip.is_ipv4() { 4 } else { 6 });
    if let Some(port) = port {
        out.extend_from_slice(&port.to_be_bytes());
    }
    match ip {
        IpAddr::V4(ip) => out.extend_from_slice(&ip.octets()),
        IpAddr::V6(ip) => out.extend_from_slice(&ip.octets()),
    }
}

impl Reply<'_> {
    pub(crate) fn encode(&self) -> Bytes {
        let (kind, id) = match *self {
            Self::Data { id, .. } => (2_u8, id),
            Self::End { id } => (3, id),
            Self::Reset { id } => (4, id),
            Self::Credit { id, .. } => (5, id),
            Self::Datagram { port, .. } => (7, u32::from(port)),
            Self::Hello { .. } => (16, VERSION),
            Self::Opened { id } => (17, id),
            Self::Failed { id, .. } => (18, id),
            Self::Resolved { id, .. } | Self::LookupFailed { id } => (19, id),
        };
        let size = match self {
            Self::Data { bytes, .. } | Self::Datagram { bytes, .. } => bytes.len(),
            _ => 0,
        };
        let mut out = Vec::with_capacity(HEADER + 32 + size);
        out.push(kind);
        out.extend_from_slice(&id.to_le_bytes());
        match *self {
            Self::Data { bytes, .. } => out.extend_from_slice(bytes),
            Self::Credit { bytes, .. } => out.extend_from_slice(&bytes.to_le_bytes()),
            Self::Datagram { from, bytes, .. } => {
                put_ip(&mut out, from.ip(), Some(from.port()));
                out.extend_from_slice(bytes);
            }
            Self::Hello { v6 } => out.push(u8::from(v6)),
            Self::Failed { reason, .. } => out.push(reason as u8),
            Self::Resolved { addresses, .. } => {
                out.push(u8::from(addresses.is_empty()));
                for ip in addresses {
                    put_ip(&mut out, *ip, None);
                }
            }
            Self::LookupFailed { .. } => out.push(2),
            Self::End { .. } | Self::Reset { .. } | Self::Opened { .. } => {}
        }
        out.into()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::*;

    fn unhex(text: &str) -> Bytes {
        (0..text.len() / 2)
            .map(|at| u8::from_str_radix(&text[at * 2..at * 2 + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn reads_and_writes_the_shared_frames() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/network-gateway/wire.json"
        ))
        .unwrap();
        for case in fixture["frames"].as_array().unwrap() {
            let (bytes, frame) = (unhex(case["hex"].as_str().unwrap()), &case["frame"]);
            let number = |key: &str| u32::try_from(frame[key].as_u64().unwrap()).unwrap();
            let id = number("id");
            let address = || {
                SocketAddr::new(
                    frame["address"].as_str().unwrap().parse().unwrap(),
                    u16::try_from(number("port")).unwrap(),
                )
            };
            let data = || unhex(frame["bytes"].as_str().unwrap());
            let request = match frame["kind"].as_str().unwrap() {
                "open" => Some(Request::Open { id, to: address() }),
                "data" => Some(Request::Data { id, bytes: data() }),
                "end" => Some(Request::End { id }),
                "reset" => Some(Request::Reset { id }),
                "credit" => Some(Request::Credit {
                    id,
                    bytes: number("credit"),
                }),
                "resolve" => Some(Request::Resolve {
                    id,
                    name: frame["name"].as_str().unwrap().into(),
                }),
                "datagram" => Some(Request::Datagram {
                    port: u16::try_from(id).unwrap(),
                    to: address(),
                    bytes: data(),
                }),
                _ => None,
            };
            assert_eq!(Request::decode(&bytes).ok(), request, "{case}");
            let held = if frame["bytes"].is_string() {
                data()
            } else {
                Bytes::new()
            };
            let addresses: Vec<IpAddr> = frame["addresses"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|ip| ip.as_str().unwrap().parse().unwrap())
                .collect();
            let reply = match frame["kind"].as_str().unwrap() {
                "data" => Reply::Data { id, bytes: &held },
                "end" => Reply::End { id },
                "reset" => Reply::Reset { id },
                "credit" => Reply::Credit {
                    id,
                    bytes: number("credit"),
                },
                "datagram" => Reply::Datagram {
                    port: u16::try_from(id).unwrap(),
                    from: address(),
                    bytes: &held,
                },
                "hello" => Reply::Hello {
                    v6: frame["v6"].as_bool().unwrap(),
                },
                "opened" => Reply::Opened { id },
                "failed" => Reply::Failed {
                    id,
                    reason: match frame["reason"].as_str().unwrap() {
                        "refused" => Failure::Refused,
                        "no-route" => Failure::NoRoute,
                        "no-host" => Failure::NoHost,
                        "timed-out" => Failure::TimedOut,
                        "policy" => Failure::Policy,
                        "limit" => Failure::Limit,
                        other => panic!("unknown failure {other}"),
                    },
                },
                "resolved" if frame["result"] == "failed" => Reply::LookupFailed { id },
                "resolved" => Reply::Resolved {
                    id,
                    addresses: &addresses,
                },
                _ => continue,
            };
            assert_eq!(reply.encode(), bytes, "{case}");
        }
        for text in fixture["invalid"].as_array().unwrap() {
            let bytes = unhex(text.as_str().unwrap());
            assert_eq!(Request::decode(&bytes), Err(NotAFrame), "{text}");
        }
    }
}
