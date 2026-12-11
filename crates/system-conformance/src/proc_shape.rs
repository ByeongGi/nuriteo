//! What a `/proc` read shows that Linux and the virtual kernel must agree on. Ids and states
//! compare by value; CPU times, memory sizes, and the runner's own signal handlers differ
//! between machines, so they compare by shape.

use crate::outcome::Run;

/// A `/proc` file whose read is compared by [`render`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProcFile {
    /// `/proc/<pid>/stat`.
    PidStat,
    /// `/proc/<pid>/status`.
    PidStatus,
    /// `/proc/meminfo`.
    Meminfo,
    /// `/proc/loadavg`.
    Loadavg,
    /// `/proc/uptime`.
    Uptime,
    /// `/proc/cpuinfo`.
    Cpuinfo,
    /// `/proc/version`.
    Version,
    /// `/proc/mounts`.
    Mounts,
    /// `/proc/stat`.
    Stat,
}

/// How a `status` value compares.
#[derive(Clone, Copy)]
enum Value {
    Exact,
    /// A pid, named by label.
    Pid,
    /// Real, effective, saved, and filesystem ids, each named against the runner's.
    Ids,
    /// A decimal number.
    Number,
    /// `%8lu kB`.
    Kb,
    /// Sixteen hex digits.
    Mask,
    /// `queued/limit`.
    Ratio,
    /// Decimal ids, each followed by a space.
    List,
    /// Anything without a tab or newline.
    Text,
}

/// The `status` fields `ps`, `top`, and Node read, in Linux order.
const STATUS_FIELDS: [(&str, Value); 31] = [
    ("Name", Value::Text),
    ("Umask", Value::Exact),
    ("State", Value::Exact),
    ("Tgid", Value::Pid),
    ("Ngid", Value::Exact),
    ("Pid", Value::Pid),
    ("PPid", Value::Pid),
    ("TracerPid", Value::Exact),
    ("Uid", Value::Ids),
    ("Gid", Value::Ids),
    ("FDSize", Value::Number),
    ("Groups", Value::List),
    ("VmPeak", Value::Kb),
    ("VmSize", Value::Kb),
    ("VmRSS", Value::Kb),
    ("Threads", Value::Number),
    ("SigQ", Value::Ratio),
    ("SigPnd", Value::Mask),
    ("ShdPnd", Value::Mask),
    ("SigBlk", Value::Mask),
    ("SigIgn", Value::Mask),
    ("SigCgt", Value::Mask),
    ("CapInh", Value::Mask),
    ("CapPrm", Value::Mask),
    ("CapEff", Value::Mask),
    ("CapBnd", Value::Mask),
    ("CapAmb", Value::Mask),
    ("NoNewPrivs", Value::Number),
    ("Seccomp", Value::Number),
    ("voluntary_ctxt_switches", Value::Number),
    ("nonvoluntary_ctxt_switches", Value::Number),
];

/// The `meminfo` rows `free`, `top`, and Node read.
const MEMINFO_KEYS: [&str; 7] = [
    "MemTotal",
    "MemFree",
    "MemAvailable",
    "Buffers",
    "Cached",
    "SwapTotal",
    "SwapFree",
];

/// Renders the bytes a read returned from `file`.
#[must_use]
pub fn render(file: ProcFile, bytes: &[u8], run: &Run) -> String {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return "not utf-8".to_string();
    };
    let shown = match file {
        ProcFile::PidStat => pid_stat(text, run),
        ProcFile::PidStatus => Some(pid_status(text, run)),
        ProcFile::Meminfo => Some(meminfo(text)),
        ProcFile::Loadavg => loadavg(text),
        ProcFile::Uptime => uptime(text),
        ProcFile::Cpuinfo => Some(cpuinfo(text)),
        ProcFile::Version => Some(format!(
            "linux version {}",
            text.starts_with("Linux version ") && text.contains(" #") && text.ends_with('\n')
        )),
        ProcFile::Mounts => Some(mounts(text)),
        ProcFile::Stat => Some(stat(text)),
    };
    shown.unwrap_or_else(|| format!("malformed {text:?}"))
}

fn number(text: &str) -> bool {
    text.parse::<i64>().is_ok() || text.parse::<u64>().is_ok()
}

fn decimals(text: &str) -> bool {
    text.split_once('.').is_some_and(|(whole, hundredths)| {
        number(whole) && hundredths.len() == 2 && number(hundredths)
    })
}

fn pid(text: &str, run: &Run) -> String {
    text.parse::<i64>()
        .map_or_else(|_| format!("bad {text}"), |pid| run.ids.name(pid))
}

/// Field count, ids, state, terminal, and that every field after the command is a number.
fn pid_stat(text: &str, run: &Run) -> Option<String> {
    let line = text.strip_suffix('\n')?;
    let (head, rest) = line.split_once(" (")?;
    let (_, tail) = rest.rsplit_once(") ")?;
    let fields: Vec<&str> = tail.split(' ').collect();
    let at = |number: usize| fields.get(number - 3).copied().unwrap_or("");
    let tty = if (at(7), at(8)) == ("0", "-1") {
        "none".to_string()
    } else {
        format!("{} tpgid {}", at(7), pid(at(8), run))
    };
    Some(format!(
        "fields {} pid {} state {} ppid {} pgrp {} session {} tty {tty} numeric {}",
        fields.len() + 2,
        pid(head, run),
        at(3),
        pid(at(4), run),
        pid(at(5), run),
        pid(at(6), run),
        fields[1..].iter().all(|field| number(field)),
    ))
}

/// The [`STATUS_FIELDS`] lines in file order, each value as its [`Value`] compares it.
fn pid_status(text: &str, run: &Run) -> String {
    let shown: Vec<String> = text
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(":\t")?;
            let (_, kind) = STATUS_FIELDS.iter().find(|(known, _)| *known == key)?;
            let value = match kind {
                Value::Exact => value.to_string(),
                Value::Pid => pid(value, run),
                Value::Ids => {
                    let own = if key == "Uid" { run.uid } else { run.gid };
                    value
                        .split('\t')
                        .map(|id| {
                            if id.parse::<u32>().ok() == Some(own) {
                                "self".to_string()
                            } else {
                                id.to_string()
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(",")
                }
                Value::Number => number(value).to_string(),
                Value::Kb => {
                    (value.len() == 11 && value.ends_with(" kB") && number(value[..8].trim_start()))
                        .to_string()
                }
                Value::Mask => (value.len() == 16
                    && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
                .to_string(),
                Value::Ratio => value
                    .split_once('/')
                    .is_some_and(|(queued, limit)| number(queued) && number(limit))
                    .to_string(),
                Value::List => {
                    (value.ends_with(' ') && value.split_whitespace().all(number)).to_string()
                }
                Value::Text => (!value.is_empty()).to_string(),
            };
            Some(format!("{key}={value}"))
        })
        .collect();
    shown.join(" ")
}

/// Whether each [`MEMINFO_KEYS`] row is there, as Linux pads it: a 16-column label and an
/// 8-column value.
fn meminfo(text: &str) -> String {
    MEMINFO_KEYS
        .iter()
        .map(|key| {
            let row = text
                .lines()
                .find(|line| line.split_once(':').is_some_and(|(label, _)| label == *key));
            let padded = row.is_some_and(|row| {
                row.len() == 27 && row.ends_with(" kB") && number(row[16..24].trim_start())
            });
            format!("{key}={padded}")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// `l1 l5 l15 running/total last`.
fn loadavg(text: &str) -> Option<String> {
    let fields: Vec<&str> = text.strip_suffix('\n')?.split(' ').collect();
    let [l1, l5, l15, threads, last] = fields.as_slice() else {
        return None;
    };
    let (running, total) = threads.split_once('/')?;
    Some(format!(
        "loads {} threads {} last {}",
        [l1, l5, l15].iter().all(|load| decimals(load)),
        number(running) && number(total),
        number(last)
    ))
}

/// `uptime idle`, both in seconds with two decimals.
fn uptime(text: &str) -> Option<String> {
    let fields: Vec<&str> = text.strip_suffix('\n')?.split(' ').collect();
    Some(format!(
        "fields {} seconds {}",
        fields.len(),
        fields.iter().all(|field| decimals(field))
    ))
}

/// One block per processor, numbered from 0, each opening with its `processor` line.
fn cpuinfo(text: &str) -> String {
    let blocks: Vec<&str> = text.split_terminator("\n\n").collect();
    let numbered = !blocks.is_empty()
        && blocks
            .iter()
            .enumerate()
            .all(|(index, block)| block.starts_with(&format!("processor\t: {index}\n")));
    format!("processors numbered {numbered}")
}

/// Six fields per line ending in `0 0`, a mount on `/`, and the `/proc` line in full.
fn mounts(text: &str) -> String {
    let lines: Vec<Vec<&str>> = text.lines().map(|line| line.split(' ').collect()).collect();
    let well_formed = !lines.is_empty()
        && lines.iter().all(|fields| {
            fields.len() == 6
                && fields[4..] == ["0", "0"]
                && (fields[3].starts_with("rw") || fields[3].starts_with("ro"))
        });
    let root = lines.iter().any(|fields| fields.get(1) == Some(&"/"));
    let proc = lines
        .iter()
        .find(|fields| fields.get(1) == Some(&"/proc"))
        .map_or_else(|| "none".to_string(), |fields| fields.join(" "));
    format!("lines {well_formed} root {root} proc {proc:?}")
}

/// The aggregate `cpu` line first and the counters `ps` and `vmstat` read.
fn stat(text: &str) -> String {
    let keys: Vec<&str> = ["btime", "processes", "procs_running", "procs_blocked"]
        .into_iter()
        .filter(|key| {
            text.lines().any(|line| {
                line.split_once(' ')
                    .is_some_and(|(label, value)| label == *key && number(value))
            })
        })
        .collect();
    format!("cpu {} counters {keys:?}", text.starts_with("cpu  "))
}
