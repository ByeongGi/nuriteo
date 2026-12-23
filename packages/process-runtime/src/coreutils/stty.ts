import { ERRNO, SYSCALL_FLAGS } from "../../../protocol/src/syscall-abi.ts";
import { Termios, Winsize } from "../../../protocol/src/sys/index.ts";
import { errnoOf, errnoText, quote, quotef } from "./lib/errors.ts";
import { utility } from "./lib/util.ts";
import type { Run } from "./lib/util.ts";

const { at: AT, open: O, fcntl: F } = SYSCALL_FLAGS;

/**
 * GNU coreutils 9.1 `stty` on Linux and glibc: the same tables, the same order of checks and the
 * same messages. A terminal's modes are held as glibc's `struct termios` holds them, with 32
 * control characters, of which the kernel keeps the first 19.
 */

/** glibc's NCCS, as `-g` prints and reads them; the kernel's struct has 19. */
const NCCS = 32;
const KERNEL_NCCS = 19;
/** glibc's marker in `c_iflag` for an input speed of 0; `tcsetattr` strips it. */
const IBAUD0 = 0x8000_0000;
const CBAUD = 0o10017;
const CIBAUD = 0o2003600000;

/** glibc's `struct termios`: the kernel's fields, 32 control characters, and the speeds `cfset*speed` record. */
type Mode = {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  line: number;
  cc: Uint8Array;
  ispeed: number;
  ospeed: number;
};
type Field = "cflag" | "iflag" | "oflag" | "lflag";

const SANE_SET = 1;
const SANE_UNSET = 2;
const REV = 4;
const OMIT = 8;

type ModeInfo = {
  readonly name: string;
  readonly field: Field | undefined;
  readonly flags: number;
  readonly bits: number;
  readonly mask: number;
};

const m = (name: string, field: Field | undefined, flags: number, bits = 0, mask = 0): ModeInfo => ({
  name,
  field,
  flags,
  bits,
  mask
});

/** Linux's bits, in the order GNU lists and prints them. */
const MODES: readonly ModeInfo[] = [
  m("parenb", "cflag", REV, 0o400),
  m("parodd", "cflag", REV, 0o1000),
  m("cmspar", "cflag", REV, 0o10000000000),
  m("cs5", "cflag", 0, 0, 0o60),
  m("cs6", "cflag", 0, 0o20, 0o60),
  m("cs7", "cflag", 0, 0o40, 0o60),
  m("cs8", "cflag", 0, 0o60, 0o60),
  m("hupcl", "cflag", REV, 0o2000),
  m("hup", "cflag", REV | OMIT, 0o2000),
  m("cstopb", "cflag", REV, 0o100),
  m("cread", "cflag", SANE_SET | REV, 0o200),
  m("clocal", "cflag", REV, 0o4000),
  m("crtscts", "cflag", REV, 0o20000000000),

  m("ignbrk", "iflag", SANE_UNSET | REV, 0o1),
  m("brkint", "iflag", SANE_SET | REV, 0o2),
  m("ignpar", "iflag", REV, 0o4),
  m("parmrk", "iflag", REV, 0o10),
  m("inpck", "iflag", REV, 0o20),
  m("istrip", "iflag", REV, 0o40),
  m("inlcr", "iflag", SANE_UNSET | REV, 0o100),
  m("igncr", "iflag", SANE_UNSET | REV, 0o200),
  m("icrnl", "iflag", SANE_SET | REV, 0o400),
  m("ixon", "iflag", REV, 0o2000),
  m("ixoff", "iflag", SANE_UNSET | REV, 0o10000),
  m("tandem", "iflag", REV | OMIT, 0o10000),
  m("iuclc", "iflag", SANE_UNSET | REV, 0o1000),
  m("ixany", "iflag", SANE_UNSET | REV, 0o4000),
  m("imaxbel", "iflag", SANE_SET | REV, 0o20000),
  m("iutf8", "iflag", SANE_UNSET | REV, 0o40000),

  m("opost", "oflag", SANE_SET | REV, 0o1),
  m("olcuc", "oflag", SANE_UNSET | REV, 0o2),
  m("ocrnl", "oflag", SANE_UNSET | REV, 0o10),
  m("onlcr", "oflag", SANE_SET | REV, 0o4),
  m("onocr", "oflag", SANE_UNSET | REV, 0o20),
  m("onlret", "oflag", SANE_UNSET | REV, 0o40),
  m("ofill", "oflag", SANE_UNSET | REV, 0o100),
  m("ofdel", "oflag", SANE_UNSET | REV, 0o200),
  m("nl1", "oflag", SANE_UNSET, 0o400, 0o400),
  m("nl0", "oflag", SANE_SET, 0, 0o400),
  m("cr3", "oflag", SANE_UNSET, 0o3000, 0o3000),
  m("cr2", "oflag", SANE_UNSET, 0o2000, 0o3000),
  m("cr1", "oflag", SANE_UNSET, 0o1000, 0o3000),
  m("cr0", "oflag", SANE_SET, 0, 0o3000),
  m("tab3", "oflag", SANE_UNSET, 0o14000, 0o14000),
  m("tab2", "oflag", SANE_UNSET, 0o10000, 0o14000),
  m("tab1", "oflag", SANE_UNSET, 0o4000, 0o14000),
  m("tab0", "oflag", SANE_SET, 0, 0o14000),
  m("bs1", "oflag", SANE_UNSET, 0o20000, 0o20000),
  m("bs0", "oflag", SANE_SET, 0, 0o20000),
  m("vt1", "oflag", SANE_UNSET, 0o40000, 0o40000),
  m("vt0", "oflag", SANE_SET, 0, 0o40000),
  m("ff1", "oflag", SANE_UNSET, 0o100000, 0o100000),
  m("ff0", "oflag", SANE_SET, 0, 0o100000),

  m("isig", "lflag", SANE_SET | REV, 0o1),
  m("icanon", "lflag", SANE_SET | REV, 0o2),
  m("iexten", "lflag", SANE_SET | REV, 0o100000),
  m("echo", "lflag", SANE_SET | REV, 0o10),
  m("echoe", "lflag", SANE_SET | REV, 0o20),
  m("crterase", "lflag", REV | OMIT, 0o20),
  m("echok", "lflag", SANE_SET | REV, 0o40),
  m("echonl", "lflag", SANE_UNSET | REV, 0o100),
  m("noflsh", "lflag", SANE_UNSET | REV, 0o200),
  m("xcase", "lflag", SANE_UNSET | REV, 0o4),
  m("tostop", "lflag", SANE_UNSET | REV, 0o400),
  m("echoprt", "lflag", SANE_UNSET | REV, 0o2000),
  m("prterase", "lflag", REV | OMIT, 0o2000),
  m("echoctl", "lflag", SANE_SET | REV, 0o1000),
  m("ctlecho", "lflag", REV | OMIT, 0o1000),
  m("echoke", "lflag", SANE_SET | REV, 0o4000),
  m("crtkill", "lflag", REV | OMIT, 0o4000),
  m("flusho", "lflag", SANE_UNSET | REV, 0o10000),
  m("extproc", "lflag", SANE_UNSET | REV, 0o200000),

  ...["evenp", "parity", "oddp", "nl"].map((name) => m(name, undefined, REV | OMIT)),
  m("ek", undefined, OMIT),
  m("sane", undefined, OMIT),
  ...["cooked", "raw", "pass8", "litout", "cbreak", "decctlq", "tabs", "lcase", "LCASE"].map((name) =>
    m(name, undefined, REV | OMIT)
  ),
  m("crt", undefined, OMIT),
  m("dec", undefined, OMIT)
];

const B = {
  ISIG: 0o1,
  ICANON: 0o2,
  XCASE: 0o4,
  ECHOE: 0o20,
  ECHOCTL: 0o1000,
  ECHOKE: 0o4000,
  BRKINT: 0o2,
  IGNPAR: 0o4,
  ISTRIP: 0o40,
  INLCR: 0o100,
  IGNCR: 0o200,
  ICRNL: 0o400,
  IUCLC: 0o1000,
  IXON: 0o2000,
  IXANY: 0o4000,
  OPOST: 0o1,
  OLCUC: 0o2,
  ONLCR: 0o4,
  OCRNL: 0o10,
  ONLRET: 0o40,
  TABDLY: 0o14000,
  CSIZE: 0o60,
  CS7: 0o40,
  CS8: 0o60,
  PARENB: 0o400,
  PARODD: 0o1000
} as const;

const V = {
  INTR: 0,
  QUIT: 1,
  ERASE: 2,
  KILL: 3,
  EOF: 4,
  TIME: 5,
  MIN: 6,
  SWTC: 7,
  START: 8,
  STOP: 9,
  SUSP: 10,
  EOL: 11,
  REPRINT: 12,
  DISCARD: 13,
  WERASE: 14,
  LNEXT: 15,
  EOL2: 16
} as const;

type ControlInfo = { readonly name: string; readonly sane: number; readonly offset: number };

/** GNU's control characters for Linux: `swtch` has its own slot, `flush` is the old name of `discard`. */
const CONTROLS: readonly ControlInfo[] = [
  { name: "intr", sane: 3, offset: V.INTR },
  { name: "quit", sane: 28, offset: V.QUIT },
  { name: "erase", sane: 127, offset: V.ERASE },
  { name: "kill", sane: 21, offset: V.KILL },
  { name: "eof", sane: 4, offset: V.EOF },
  { name: "eol", sane: 0, offset: V.EOL },
  { name: "eol2", sane: 0, offset: V.EOL2 },
  { name: "swtch", sane: 0, offset: V.SWTC },
  { name: "start", sane: 17, offset: V.START },
  { name: "stop", sane: 19, offset: V.STOP },
  { name: "susp", sane: 26, offset: V.SUSP },
  { name: "rprnt", sane: 18, offset: V.REPRINT },
  { name: "werase", sane: 23, offset: V.WERASE },
  { name: "lnext", sane: 22, offset: V.LNEXT },
  { name: "flush", sane: 15, offset: V.DISCARD },
  { name: "discard", sane: 15, offset: V.DISCARD },
  { name: "min", sane: 1, offset: V.MIN },
  { name: "time", sane: 0, offset: V.TIME }
];

/** Linux's speed codes; `134.5`, `exta` and `extb` are other names for codes listed too. */
const SPEEDS: readonly (readonly [string, number, number])[] = [
  ["0", 0, 0],
  ["50", 1, 50],
  ["75", 2, 75],
  ["110", 3, 110],
  ["134", 4, 134],
  ["134.5", 4, 134],
  ["150", 5, 150],
  ["200", 6, 200],
  ["300", 7, 300],
  ["600", 8, 600],
  ["1200", 9, 1200],
  ["1800", 10, 1800],
  ["2400", 11, 2400],
  ["4800", 12, 4800],
  ["9600", 13, 9600],
  ["19200", 14, 19200],
  ["38400", 15, 38400],
  ["exta", 14, 19200],
  ["extb", 15, 38400],
  ["57600", 0o10001, 57600],
  ["115200", 0o10002, 115200],
  ["230400", 0o10003, 230400],
  ["460800", 0o10004, 460800],
  ["500000", 0o10005, 500000],
  ["576000", 0o10006, 576000],
  ["921600", 0o10007, 921600],
  ["1000000", 0o10010, 1000000],
  ["1152000", 0o10011, 1152000],
  ["1500000", 0o10012, 1500000],
  ["2000000", 0o10013, 2000000],
  ["2500000", 0o10014, 2500000],
  ["3000000", 0o10015, 3000000],
  ["3500000", 0o10016, 3500000],
  ["4000000", 0o10017, 4000000]
];

function stringToBaud(arg: string): number | undefined {
  return SPEEDS.find(([name]) => name === arg)?.[1];
}

function baudValue(speed: number): number {
  return SPEEDS.find(([, code]) => code === speed)?.[2] ?? 0;
}

/**
 * glibc `cfsetispeed` and `cfsetospeed`: a code outside the table is refused, an input speed of 0
 * is a flag. Each records its speed in the struct, which `tcgetattr` fills from `c_cflag` alone,
 * so setting one speed reads back as a change GNU stty reports.
 */
function setSpeed(which: "in" | "out" | "both", speed: number, mode: Mode): void {
  if ((speed & ~CBAUD) !== 0) return;
  if (which !== "out") {
    mode.ispeed = speed;
    if (speed === 0) mode.iflag = (mode.iflag | IBAUD0) >>> 0;
    else {
      mode.iflag = (mode.iflag & ~IBAUD0) >>> 0;
      mode.cflag = ((mode.cflag & ~CBAUD) | speed) >>> 0;
    }
  }
  if (which !== "in") {
    mode.ospeed = speed;
    mode.cflag = ((mode.cflag & ~CBAUD) | speed) >>> 0;
  }
}

const inputSpeed = (mode: Mode): number => ((mode.iflag & IBAUD0) !== 0 ? 0 : mode.cflag & CBAUD);
const outputSpeed = (mode: Mode): number => mode.cflag & CBAUD;

/** `cat -v`'s rendering of a control character, with 0 as `<undef>`. */
function visible(ch: number): string {
  if (ch === 0) return "<undef>";
  if (ch >= 32) {
    if (ch < 127) return String.fromCharCode(ch);
    if (ch === 127) return "^?";
    if (ch >= 128 + 32) return ch < 128 + 127 ? `M-${String.fromCharCode(ch - 128)}` : "M-^?";
    return `M-^${String.fromCharCode(ch - 128 + 64)}`;
  }
  return `^${String.fromCharCode(ch + 64)}`;
}

/** strtoul: leading blanks, a sign, `0x` in base 16 or base 0's prefixes; `end` is where it stopped. */
function strtoul(s: string, base: number): { value: bigint; end: number; overflow: boolean } {
  let at = 0;
  while (at < s.length && " \t\n\v\f\r".includes(s[at] as string)) at += 1;
  let negative = false;
  if (s[at] === "+" || s[at] === "-") {
    negative = s[at] === "-";
    at += 1;
  }
  let radix = base;
  const hexPrefix = (s[at] === "0" &&
    (s[at + 1] === "x" || s[at + 1] === "X") &&
    /[0-9a-fA-F]/.test(s[at + 2] ?? "")) as boolean;
  if ((radix === 16 || radix === 0) && hexPrefix) {
    at += 2;
    radix = 16;
  } else if (radix === 0) radix = s[at] === "0" ? 8 : 10;
  const digits = radix === 16 ? /[0-9a-fA-F]/ : radix === 8 ? /[0-7]/ : /[0-9]/;
  const start = at;
  let value = 0n;
  while (at < s.length && digits.test(s[at] as string)) {
    value = value * BigInt(radix) + BigInt(Number.parseInt(s[at] as string, radix));
    at += 1;
  }
  if (at === start) return { value: 0n, end: 0, overflow: false };
  const max = (1n << 64n) - 1n;
  const overflow = value > max;
  if (overflow) value = max;
  else if (negative) value = -value & max;
  return { value, end: at, overflow };
}

/** GNU's `xnumtoumax (s, 0, 0, max, "bB", ...)`: C-style bases, `b` (512) and `B` (1024) suffixes, or the end of stty. */
function integerArg(run: Run, s: string, max: number): number {
  const invalid = (errno: number | undefined): never =>
    run.fail(
      `invalid integer argument: ${quote(s)}${errno === undefined ? "" : `: ${errno === ERRNO.EOVERFLOW ? "Value too large for defined data type" : errnoText(errno)}`}`
    );
  const blank = s.replace(/^[ \t\n\v\f\r]+/, "");
  if (blank.startsWith("-")) invalid(undefined);
  let { value, end, overflow } = strtoul(s, 0);
  if (end === 0) {
    if (s.length > 0 && "bB".includes(s[0] as string)) value = 1n;
    else invalid(undefined);
  }
  const suffix = s.slice(end);
  if (suffix !== "") {
    const multiplier = suffix[0] === "b" ? 512n : suffix[0] === "B" ? 1024n : undefined;
    if (multiplier === undefined) invalid(undefined);
    value *= multiplier as bigint;
    if (value > (1n << 64n) - 1n) overflow = true;
    if (suffix.length > 1) invalid(undefined);
  }
  if (overflow) invalid(ERRNO.EOVERFLOW);
  if (value > BigInt(max)) invalid(value > BigInt(0x3fff_ffff) ? ERRNO.EOVERFLOW : ERRNO.ERANGE);
  return Number(value);
}

/** The first byte of `arg` as it would be in C: UTF-8 encoded. */
function firstByte(arg: string): number {
  return arg === "" ? 0 : (new TextEncoder().encode(arg)[0] as number);
}

function byteLength(arg: string): number {
  return new TextEncoder().encode(arg).byteLength;
}

function setControlChar(run: Run, info: ControlInfo, arg: string, mode: Mode): void {
  let value: number;
  if (info.name === "min" || info.name === "time") value = integerArg(run, arg, 255);
  else if (byteLength(arg) <= 1) value = firstByte(arg);
  else if (arg === "^-" || arg === "undef") value = 0;
  else if (arg[0] === "^") value = arg[1] === "?" ? 127 : firstByte(arg.slice(1)) & ~0o140;
  else value = integerArg(run, arg, 255);
  mode.cc[info.offset] = value;
}

/** GNU's `sane_mode`; Linux keeps VMIN apart from VEOF, so `min` and `time` are reset too. */
function sane(mode: Mode): void {
  for (const info of CONTROLS) mode.cc[info.offset] = info.sane;
  for (const info of MODES) {
    if (info.field === undefined) continue;
    if ((info.flags & SANE_SET) !== 0) mode[info.field] = ((mode[info.field] & ~info.mask) | info.bits) >>> 0;
    else if ((info.flags & SANE_UNSET) !== 0) mode[info.field] = (mode[info.field] & ~info.mask & ~info.bits) >>> 0;
  }
}

/** GNU's `set_mode`: false when `-NAME` names a setting that cannot be reversed. */
function setMode(info: ModeInfo, reversed: boolean, mode: Mode): boolean {
  if (reversed && (info.flags & REV) === 0) return false;
  const or = (field: Field, bits: number): void => void (mode[field] = (mode[field] | bits) >>> 0);
  const clear = (field: Field, bits: number): void => void (mode[field] = (mode[field] & ~bits) >>> 0);
  const csize = (bits: number): void => void (mode.cflag = ((mode.cflag & ~B.CSIZE) | bits) >>> 0);
  if (info.field !== undefined) {
    if (reversed) mode[info.field] = (mode[info.field] & ~info.mask & ~info.bits) >>> 0;
    else mode[info.field] = ((mode[info.field] & ~info.mask) | info.bits) >>> 0;
    return true;
  }
  switch (info.name) {
    case "evenp":
    case "parity":
    case "oddp":
      if (reversed) {
        clear("cflag", B.PARENB);
        csize(B.CS8);
      } else {
        if (info.name !== "oddp") clear("cflag", B.PARODD);
        csize(B.CS7 | B.PARENB | (info.name === "oddp" ? B.PARODD : 0));
      }
      break;
    case "nl":
      if (reversed) {
        mode.iflag = ((mode.iflag | B.ICRNL) & ~B.INLCR & ~B.IGNCR) >>> 0;
        mode.oflag = ((mode.oflag | B.ONLCR) & ~B.OCRNL & ~B.ONLRET) >>> 0;
      } else {
        clear("iflag", B.ICRNL);
        clear("oflag", B.ONLCR);
      }
      break;
    case "ek":
      mode.cc[V.ERASE] = 127;
      mode.cc[V.KILL] = 21;
      break;
    case "sane":
      sane(mode);
      break;
    case "cbreak":
      if (reversed) or("lflag", B.ICANON);
      else clear("lflag", B.ICANON);
      break;
    case "pass8":
    case "litout":
      if (reversed) {
        csize(B.CS7 | B.PARENB);
        or("iflag", B.ISTRIP);
        if (info.name === "litout") or("oflag", B.OPOST);
      } else {
        clear("cflag", B.PARENB);
        csize(B.CS8);
        clear("iflag", B.ISTRIP);
        if (info.name === "litout") clear("oflag", B.OPOST);
      }
      break;
    case "raw":
    case "cooked":
      if ((info.name === "raw") === reversed) {
        or("iflag", B.BRKINT | B.IGNPAR | B.ISTRIP | B.ICRNL | B.IXON);
        or("oflag", B.OPOST);
        or("lflag", B.ISIG | B.ICANON);
      } else {
        mode.iflag = 0;
        clear("oflag", B.OPOST);
        clear("lflag", B.ISIG | B.ICANON | B.XCASE);
        mode.cc[V.MIN] = 1;
        mode.cc[V.TIME] = 0;
      }
      break;
    case "decctlq":
      if (reversed) or("iflag", B.IXANY);
      else clear("iflag", B.IXANY);
      break;
    case "tabs":
      mode.oflag = ((mode.oflag & ~B.TABDLY) | (reversed ? B.TABDLY : 0)) >>> 0;
      break;
    case "lcase":
    case "LCASE":
      if (reversed) {
        clear("lflag", B.XCASE);
        clear("iflag", B.IUCLC);
        clear("oflag", B.OLCUC);
      } else {
        or("lflag", B.XCASE);
        or("iflag", B.IUCLC);
        or("oflag", B.OLCUC);
      }
      break;
    case "crt":
      or("lflag", B.ECHOE | B.ECHOCTL | B.ECHOKE);
      break;
    case "dec":
      mode.cc[V.INTR] = 3;
      mode.cc[V.ERASE] = 127;
      mode.cc[V.KILL] = 21;
      or("lflag", B.ECHOE | B.ECHOCTL | B.ECHOKE);
      clear("iflag", B.IXANY);
      break;
  }
  return true;
}

/** glibc `tcgetattr`: the kernel's 19 control characters, the rest zero. */
function getMode(run: Run, fd: number): Mode {
  const raw = Termios.decode(run.sys.ioctl(fd, "TCGETS"));
  const cc = new Uint8Array(NCCS);
  cc.set(raw.c_cc.subarray(0, KERNEL_NCCS));
  const speed = raw.c_cflag & CBAUD;
  return {
    iflag: raw.c_iflag,
    oflag: raw.c_oflag,
    cflag: raw.c_cflag,
    lflag: raw.c_lflag,
    line: raw.c_line,
    cc,
    ispeed: speed,
    ospeed: speed
  };
}

const PARENB_CREAD = 0o600;

/** A failed call with `errno`, as the kernel's would be. */
class Errno extends Error {
  readonly errno: number;

  constructor(errno: number) {
    super(errnoText(errno));
    this.errno = errno;
  }
}

/**
 * glibc `tcsetattr`: without glibc's input-speed flag and with the first 19 control characters.
 * A pty keeps `cs8 cread -parenb` whatever it is given, so glibc reads the modes back and fails
 * with EINVAL when PARENB, CREAD or a non-zero CSIZE did not take.
 */
function putMode(run: Run, fd: number, mode: Mode, drain: boolean): void {
  const bytes = Termios.encode({
    c_iflag: (mode.iflag & ~IBAUD0) >>> 0,
    c_oflag: mode.oflag,
    c_cflag: mode.cflag,
    c_lflag: mode.lflag,
    c_line: mode.line,
    c_cc: mode.cc.subarray(0, KERNEL_NCCS)
  });
  run.sys.ioctl(fd, drain ? "TCSETSW" : "TCSETS", bytes);
  const { cflag } = getMode(run, fd);
  const csize = mode.cflag & B.CSIZE;
  if ((mode.cflag & PARENB_CREAD) !== (cflag & PARENB_CREAD) || (csize !== 0 && csize !== (cflag & B.CSIZE)))
    throw new Errno(ERRNO.EINVAL);
}

function sameMode(a: Mode, b: Mode): boolean {
  return (
    a.ispeed === b.ispeed &&
    a.ospeed === b.ospeed &&
    a.iflag === b.iflag &&
    a.oflag === b.oflag &&
    a.cflag === b.cflag &&
    a.lflag === b.lflag &&
    a.line === b.line &&
    a.cc.every((value, index) => value === b.cc[index])
  );
}

/** Parses `-g` output: four flag words and NCCS control characters, in hex, `:`-separated. */
function recoverMode(arg: string, mode: Mode): boolean {
  let rest = arg;
  const take = (max: bigint, delim: string): number | undefined => {
    const { value, end, overflow } = strtoul(rest, 16);
    if (overflow || end === 0 || (rest[end] ?? "") !== delim || value > max) return undefined;
    rest = rest.slice(end + 1);
    return Number(value);
  };
  const flags: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const value = take(0xffff_ffffn, ":");
    if (value === undefined) return false;
    flags.push(value);
  }
  [mode.iflag, mode.oflag, mode.cflag, mode.lflag] = flags as [number, number, number, number];
  for (let i = 0; i < NCCS; i += 1) {
    const value = take(0xffn, i < NCCS - 1 ? ":" : "");
    if (value === undefined) return false;
    mode.cc[i] = value;
  }
  return true;
}

/** Output that wraps at the screen's width, as GNU's `wrapf` does. */
class Wrap {
  readonly #run: Run;
  maxCol = 80;
  col = 0;

  constructor(run: Run) {
    this.#run = run;
  }

  put(text: string): void {
    if (this.col > 0) {
      if (this.maxCol - this.col < text.length) {
        this.#run.out.text("\n");
        this.col = 0;
      } else {
        this.#run.out.text(" ");
        this.col += 1;
      }
    }
    this.#run.out.text(text);
    this.col += text.length;
  }

  newline(): void {
    this.#run.out.text("\n");
    this.col = 0;
  }
}

/** Stdout's width when it is a terminal, else a valid COLUMNS, else 80. */
function screenColumns(run: Run): number {
  try {
    const size = Winsize.decode(run.sys.ioctl(1, "TIOCGWINSZ"));
    if (size.ws_col > 0) return size.ws_col;
  } catch (error) {
    if (errnoOf(error) === undefined) throw error;
  }
  const text = run.env["COLUMNS"];
  if (text !== undefined) {
    const { value, end, overflow } = strtoul(text, 0);
    if (end > 0 && end === text.length && !overflow && !/^\s*-/.test(text) && value > 0n && value <= 0x7fff_ffffn)
      return Number(value);
  }
  return 80;
}

class Stty {
  readonly run: Run;
  readonly device: string;
  readonly wrap: Wrap;
  fd = 0;
  drain = true;
  speedWasSet = false;
  requireSetAttr = false;

  constructor(run: Run, device: string) {
    this.run = run;
    this.device = device;
    this.wrap = new Wrap(run);
  }

  /** `stty: DEVICE: strerror`, and the end of stty. */
  die(errno: number): never {
    return this.run.fail(`${quotef(this.device)}: ${errnoText(errno)}`);
  }

  /** Runs a syscall; a failure ends stty with the device's name and the errno. */
  sys<T>(call: () => T): T {
    try {
      return call();
    } catch (error) {
      const errno = error instanceof Errno ? error.errno : errnoOf(error);
      if (errno === undefined) throw error;
      return this.die(errno);
    }
  }

  winsize(): Winsize | { readonly errno: number } {
    try {
      return Winsize.decode(this.run.sys.ioctl(this.fd, "TIOCGWINSZ"));
    } catch (error) {
      const errno = errnoOf(error);
      if (errno === undefined) throw error;
      return { errno };
    }
  }

  setWindowSize(rows: number, cols: number): void {
    let size = this.winsize();
    if ("errno" in size) {
      if (size.errno !== ERRNO.EINVAL) this.die(size.errno);
      size = { ws_row: 0, ws_col: 0, ws_xpixel: 0, ws_ypixel: 0 };
    }
    const next = {
      ...size,
      ...(rows >= 0 ? { ws_row: rows & 0xffff } : {}),
      ...(cols >= 0 ? { ws_col: cols & 0xffff } : {})
    };
    this.sys(() => this.run.sys.ioctl(this.fd, "TIOCSWINSZ", Winsize.encode(next)));
  }

  displayWindowSize(fancy: boolean): void {
    const size = this.winsize();
    if ("errno" in size) {
      if (size.errno !== ERRNO.EINVAL) this.die(size.errno);
      if (!fancy) this.run.fail(`${quotef(this.device)}: no size information for this device`);
      return;
    }
    this.wrap.put(fancy ? `rows ${size.ws_row}; columns ${size.ws_col};` : `${size.ws_row} ${size.ws_col}\n`);
    if (!fancy) this.wrap.col = 0;
  }

  displaySpeed(mode: Mode, fancy: boolean): void {
    const input = inputSpeed(mode);
    const output = outputSpeed(mode);
    if (input === 0 || input === output)
      this.wrap.put(fancy ? `speed ${baudValue(output)} baud;` : `${baudValue(output)}\n`);
    else
      this.wrap.put(
        fancy
          ? `ispeed ${baudValue(input)} baud; ospeed ${baudValue(output)} baud;`
          : `${baudValue(input)} ${baudValue(output)}\n`
      );
    if (!fancy) this.wrap.col = 0;
  }

  displayChanged(mode: Mode): void {
    const { wrap } = this;
    this.displaySpeed(mode, true);
    wrap.put(`line = ${mode.line};`);
    wrap.newline();
    let empty = true;
    for (const info of CONTROLS) {
      if (info.name === "min") break;
      if (mode.cc[info.offset] === info.sane) continue;
      if (info.name === "flush") continue;
      empty = false;
      wrap.put(`${info.name} = ${visible(mode.cc[info.offset] as number)};`);
    }
    if ((mode.lflag & B.ICANON) === 0) wrap.put(`min = ${mode.cc[V.MIN]}; time = ${mode.cc[V.TIME]};\n`);
    else if (!empty) this.run.out.text("\n");
    wrap.col = 0;
    empty = true;
    let previous: Field | undefined = "cflag";
    for (const info of MODES) {
      if ((info.flags & OMIT) !== 0 || info.field === undefined) continue;
      if (info.field !== previous) {
        if (!empty) {
          wrap.newline();
          empty = true;
        }
        previous = info.field;
      }
      const mask = info.mask === 0 ? info.bits : info.mask;
      if ((mode[info.field] & mask) === info.bits) {
        if ((info.flags & SANE_UNSET) !== 0) {
          wrap.put(info.name);
          empty = false;
        }
      } else if ((info.flags & (SANE_SET | REV)) === (SANE_SET | REV)) {
        wrap.put(`-${info.name}`);
        empty = false;
      }
    }
    if (!empty) this.run.out.text("\n");
    wrap.col = 0;
  }

  displayAll(mode: Mode): void {
    const { wrap } = this;
    this.displaySpeed(mode, true);
    this.displayWindowSize(true);
    wrap.put(`line = ${mode.line};`);
    wrap.newline();
    for (const info of CONTROLS) {
      if (info.name === "min") break;
      if (info.name === "flush") continue;
      wrap.put(`${info.name} = ${visible(mode.cc[info.offset] as number)};`);
    }
    wrap.put(`min = ${mode.cc[V.MIN]}; time = ${mode.cc[V.TIME]};`);
    if (wrap.col !== 0) this.run.out.text("\n");
    wrap.col = 0;
    let previous: Field | undefined = "cflag";
    for (const info of MODES) {
      if ((info.flags & OMIT) !== 0 || info.field === undefined) continue;
      if (info.field !== previous) {
        wrap.newline();
        previous = info.field;
      }
      const mask = info.mask === 0 ? info.bits : info.mask;
      if ((mode[info.field] & mask) === info.bits) wrap.put(info.name);
      else if ((info.flags & REV) !== 0) wrap.put(`-${info.name}`);
    }
    wrap.newline();
  }

  displayRecoverable(mode: Mode): void {
    const hex = (value: number): string => value.toString(16);
    this.run.out.text(`${[mode.iflag, mode.oflag, mode.cflag, mode.lflag, ...mode.cc].map(hex).join(":")}\n`);
  }

  /** GNU's `apply_settings`; with `checking` it only validates, touching no device. */
  apply(checking: boolean, settings: readonly (string | undefined)[], mode: Mode): void {
    const { run } = this;
    for (let k = 0; k < settings.length; k += 1) {
      const original = settings[k];
      if (original === undefined) continue;
      let arg = original;
      let reversed = false;
      const argument = (): string => {
        const next = settings[k + 1];
        if (next === undefined) run.usage(`missing argument to ${quote(arg)}`);
        k += 1;
        return next as string;
      };
      if (arg.startsWith("-")) {
        arg = arg.slice(1);
        reversed = true;
      }
      if (arg === "drain") {
        this.drain = !reversed;
        continue;
      }
      let matched = false;
      const info = MODES.find((entry) => entry.name === arg);
      if (info !== undefined) {
        matched = setMode(info, reversed, mode);
        this.requireSetAttr = true;
      }
      if (!matched && reversed) run.usage(`invalid argument ${quote(original)}`);
      if (!matched) {
        const control = CONTROLS.find((entry) => entry.name === arg);
        if (control !== undefined) {
          matched = true;
          setControlChar(run, control, argument(), mode);
          this.requireSetAttr = true;
        }
      }
      if (matched) continue;
      if (arg === "ispeed" || arg === "ospeed") {
        const value = argument();
        if (checking) continue;
        setSpeed(arg === "ispeed" ? "in" : "out", stringToBaud(value) ?? -1, mode);
        this.speedWasSet = true;
        this.requireSetAttr = true;
      } else if (arg === "rows" || arg === "cols" || arg === "columns") {
        const value = argument();
        if (checking) continue;
        const n = integerArg(run, value, 0x7fff_ffff);
        if (arg === "rows") this.setWindowSize(n, -1);
        else this.setWindowSize(-1, n);
      } else if (arg === "size") {
        if (checking) continue;
        this.wrap.maxCol = screenColumns(run);
        this.wrap.col = 0;
        this.displayWindowSize(false);
      } else if (arg === "line") {
        const value = argument();
        const n = integerArg(run, value, Number.MAX_SAFE_INTEGER);
        mode.line = n & 0xff;
        if (mode.line !== n) run.error(`invalid line discipline ${quote(value)}`, run.status);
        this.requireSetAttr = true;
      } else if (arg === "speed") {
        if (checking) continue;
        this.wrap.maxCol = screenColumns(run);
        this.displaySpeed(mode, false);
      } else if (stringToBaud(arg) !== undefined) {
        if (checking) continue;
        setSpeed("both", stringToBaud(arg) as number, mode);
        this.speedWasSet = true;
        this.requireSetAttr = true;
      } else {
        if (!recoverMode(arg, mode)) run.usage(`invalid argument ${quote(arg)}`);
        this.requireSetAttr = true;
      }
    }
  }
}

const LONG = ["all", "save", "file", "help", "version"] as const;

const HELP = `Usage: stty [-F DEVICE | --file=DEVICE] [SETTING]...
  or:  stty [-F DEVICE | --file=DEVICE] [-a|--all]
  or:  stty [-F DEVICE | --file=DEVICE] [-g|--save]
Print or change terminal characteristics.

  -a, --all          print all current settings in human-readable form
  -g, --save         print all current settings in a stty-readable form
  -F, --file=DEVICE  open and use the specified DEVICE instead of stdin
      --help        display this help and exit
      --version     output version information and exit

Optional - before SETTING indicates negation. Settings are GNU stty's for
Linux: the control, input, output and local modes (for example echo, icanon,
isig, tostop, opost, onlcr, icrnl, ixon, cs8), the control characters (intr,
quit, erase, kill, eof, eol, eol2, swtch, start, stop, susp, rprnt, werase,
lnext, discard, min, time, each taking ^c, 0x37, 0177, 127, ^- or undef),
speeds, rows N, cols N, size, speed, line N, and the combinations sane, raw,
cooked, cbreak, evenp, oddp, nl, ek, pass8, litout, decctlq, tabs, lcase, crt
and dec. A saved -g string restores every setting at once.
`;

export default utility({
  name: "stty",
  usage: "[-F DEVICE | --file=DEVICE] [SETTING]...",
  summary: "Print or change terminal characteristics.",
  options: [],
  parse: false,
  main(run) {
    const argv: (string | undefined)[] = [...run.operands];
    let verbose = false;
    let recoverable = false;
    let noargs = true;
    let file: string | undefined;
    const setFile = (value: string): void => {
      if (file !== undefined) run.fail("only one device may be specified");
      file = value;
    };
    /** getopt_long with "-agF:": an element that is not entirely options stays a setting. */
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i] as string;
      if (arg === "--") break;
      const keep = (): void => {
        if (arg !== "-drain" && arg !== "drain") noargs = false;
      };
      if (arg.startsWith("--")) {
        const eq = arg.indexOf("=");
        const name = arg.slice(2, eq === -1 ? undefined : eq);
        const value = eq === -1 ? undefined : arg.slice(eq + 1);
        const exact = LONG.find((entry) => entry === name);
        const candidates = exact === undefined ? LONG.filter((entry) => entry.startsWith(name)) : [exact];
        const long = candidates.length === 1 ? candidates[0] : undefined;
        const operand = long === "file" ? (value ?? argv[i + 1]) : undefined;
        if (long === undefined || (long === "file" ? operand === undefined : value !== undefined)) {
          keep();
          continue;
        }
        if (long === "help") {
          run.out.text(HELP);
          return 0;
        }
        if (long === "version") {
          run.out.text("stty (nuriteo coreutils) 0.1\n");
          return 0;
        }
        if (long === "all") verbose = true;
        else if (long === "save") recoverable = true;
        else setFile(operand as string);
        argv[i] = undefined;
        if (long === "file" && value === undefined) {
          argv[i + 1] = undefined;
          i += 1;
        }
        continue;
      }
      if (!arg.startsWith("-") || arg === "-") {
        keep();
        continue;
      }
      let whole = true;
      let consumedNext = false;
      for (let at = 1; at < arg.length; at += 1) {
        const c = arg[at];
        if (c === "a") verbose = true;
        else if (c === "g") recoverable = true;
        else if (c === "F") {
          const rest = arg.slice(at + 1);
          if (rest !== "") setFile(rest);
          else if (argv[i + 1] !== undefined) {
            setFile(argv[i + 1] as string);
            consumedNext = true;
          } else whole = false;
          break;
        } else {
          whole = false;
          break;
        }
      }
      if (!whole) {
        keep();
        continue;
      }
      argv[i] = undefined;
      if (consumedNext) {
        argv[i + 1] = undefined;
        i += 1;
      }
    }

    if (verbose && recoverable)
      run.fail("the options for verbose and stty-readable output styles are\nmutually exclusive");
    if (!noargs && (verbose || recoverable)) run.fail("when specifying an output style, modes may not be set");

    const device = file ?? "standard input";
    const stty = new Stty(run, device);
    if (!noargs && !verbose && !recoverable) {
      const check: Mode = {
        iflag: 0,
        oflag: 0,
        cflag: 0,
        lflag: 0,
        line: 0,
        cc: new Uint8Array(NCCS),
        ispeed: 0,
        ospeed: 0
      };
      stty.apply(true, argv, check);
    }

    if (file !== undefined) {
      const path = file;
      stty.fd = stty.sys(() => run.sys.openat(AT.AT_FDCWD, path, O.O_RDONLY | O.O_NONBLOCK | O.O_CLOEXEC, 0));
      const flags = run.sys.fcntl(stty.fd, F.F_GETFL, 0);
      run.sys.fcntl(stty.fd, F.F_SETFL, flags & ~O.O_NONBLOCK);
    }

    const mode = stty.sys(() => getMode(run, stty.fd));

    if (verbose || recoverable || noargs) {
      stty.wrap.maxCol = screenColumns(run);
      stty.wrap.col = 0;
      if (verbose) stty.displayAll(mode);
      else if (recoverable) stty.displayRecoverable(mode);
      else stty.displayChanged(mode);
      return 0;
    }

    stty.speedWasSet = false;
    stty.requireSetAttr = false;
    stty.apply(false, argv, mode);

    if (stty.requireSetAttr) {
      stty.sys(() => putMode(run, stty.fd, mode, stty.drain));
      const after = stty.sys(() => getMode(run, stty.fd));
      if (!sameMode(mode, after)) {
        after.cflag = (after.cflag & ~CIBAUD) >>> 0;
        if (stty.speedWasSet || !sameMode(mode, after))
          run.fail(`${quotef(device)}: unable to perform all requested operations`);
      }
    }
    return 0;
  }
});
