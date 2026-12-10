//! The golden request frames shared with the TypeScript encoder: `FrameBuilder` must build each
//! record's bytes from its ops, and `decode_request` must accept them as the record's syscall.

use system_core::abi::{FrameBuilder, decode_request};

const GOLDEN: &str =
    include_str!("../../../packages/protocol/test/kernel-channel/golden-frames.txt");

struct Golden<'a> {
    name: &'a str,
    nr: u32,
    frame: Vec<u8>,
    bytes: Vec<u8>,
}

fn hex(digits: &str) -> Vec<u8> {
    let compact: Vec<u8> = digits.bytes().filter(|byte| *byte != b' ').collect();
    assert!(
        compact.len().is_multiple_of(2),
        "odd hex length in {digits}"
    );
    compact
        .chunks(2)
        .map(|pair| {
            let pair = std::str::from_utf8(pair).expect("ASCII hex");
            u8::from_str_radix(pair, 16).unwrap_or_else(|_| panic!("bad hex {pair}"))
        })
        .collect()
}

fn buffers(text: &str) -> Vec<Vec<u8>> {
    text.split(',')
        .map(|part| if part == "-" { Vec::new() } else { hex(part) })
        .collect()
}

fn parts(text: &str) -> [&str; 3] {
    let parts: Vec<&str> = text.split('/').collect();
    parts
        .try_into()
        .unwrap_or_else(|_| panic!("bad msghdr op {text}"))
}

fn number<T: std::str::FromStr>(text: &str) -> T {
    text.parse().unwrap_or_else(|_| panic!("bad number {text}"))
}

fn parse(line: &str) -> Golden<'_> {
    let fields: Vec<&str> = line.split('|').map(str::trim).collect();
    let [name, ops, bytes] = fields[..] else {
        panic!("bad golden record {line}");
    };
    let mut nr = None;
    let mut tid = None;
    let mut ops_after_header = Vec::new();
    for op in ops.split_whitespace() {
        let (key, value) = op.split_once('=').expect("op is key=value");
        match key {
            "nr" => nr = Some(number(value)),
            "tid" => tid = Some(number(value)),
            _ => ops_after_header.push((key, value)),
        }
    }
    let nr = nr.expect("record has nr");
    let mut builder = FrameBuilder::new(nr, tid.expect("record has tid"));
    let mut next_index = 0;
    for (key, value) in ops_after_header {
        let split = key
            .find(|c: char| c.is_ascii_digit())
            .expect("op names its argument index");
        let (kind, index) = key.split_at(split);
        let index: usize = number(index);
        assert!(
            index >= next_index,
            "{name}: op {key} is out of argument order"
        );
        next_index = index + 1;
        match kind {
            "arg" => builder.arg(index, number(value)),
            "in" => builder.input(index, &hex(value)),
            "out" => builder.output(index, number(value)),
            "inout" => builder.inout(index, &hex(value)),
            "iovin" => {
                let owned = buffers(value);
                let borrowed: Vec<&[u8]> = owned.iter().map(Vec::as_slice).collect();
                builder.input_iovec(index, &borrowed)
            }
            "iovout" => {
                let lens: Vec<usize> = value.split(',').map(number).collect();
                builder.output_iovec(index, &lens)
            }
            "msgin" => {
                let [name, iov, control] = parts(value);
                let name = (name != "~").then(|| buffers(name).concat());
                let owned = buffers(iov);
                let borrowed: Vec<&[u8]> = owned.iter().map(Vec::as_slice).collect();
                builder.msghdr_in(
                    index,
                    name.as_deref(),
                    &borrowed,
                    &buffers(control).concat(),
                )
            }
            "msgout" => {
                let [name, iov, control] = parts(value);
                let lens: Vec<usize> = iov.split(',').map(number).collect();
                builder.msghdr_out(index, number(name), &lens, number(control))
            }
            _ => panic!("{name}: unknown op {key}"),
        };
    }
    Golden {
        name,
        nr,
        frame: builder.build(),
        bytes: hex(bytes),
    }
}

fn records() -> Vec<Golden<'static>> {
    GOLDEN
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(parse)
        .collect()
}

#[test]
fn the_builder_produces_every_golden_frame() {
    let records = records();
    assert!(records.len() >= 10, "the fixture lost records");
    for golden in &records {
        assert_eq!(golden.frame, golden.bytes, "{}", golden.name);
    }
}

#[test]
fn the_decoder_accepts_every_golden_frame() {
    for golden in records() {
        let mut frame = golden.bytes;
        let request = decode_request(&mut frame)
            .unwrap_or_else(|errno| panic!("{}: decode failed with {errno:?}", golden.name));
        assert_eq!(request.call.nr(), golden.nr, "{}", golden.name);
    }
}
