import type { Case } from "../cases.ts";

/** The local, input, output and control modes a script turns on and off. */
const FLAGS = [
  "echo",
  "echoe",
  "echok",
  "echoctl",
  "echoke",
  "echonl",
  "icanon",
  "isig",
  "iexten",
  "noflsh",
  "tostop",
  "opost",
  "onlcr",
  "ocrnl",
  "icrnl",
  "inlcr",
  "igncr",
  "ixon",
  "ixoff",
  "ixany",
  "imaxbel",
  "iutf8",
  "brkint",
  "istrip",
  "cread",
  "clocal",
  "hupcl",
  "parenb",
  "cstopb"
];
const COMBINATIONS = [
  "evenp",
  "-evenp",
  "parity",
  "-parity",
  "oddp",
  "-oddp",
  "nl",
  "-nl",
  "ek",
  "pass8",
  "-pass8",
  "litout",
  "-litout",
  "decctlq",
  "-decctlq",
  "tabs",
  "-tabs",
  "lcase",
  "-lcase",
  "LCASE",
  "crt",
  "dec",
  "cs7",
  "cs5",
  "nl1",
  "cr2",
  "tab1",
  "bs1",
  "vt1",
  "ff1"
];

const tty = (name: string, script: string, stderr?: "exact"): Case => ({
  name,
  script,
  tty: true,
  ...(stderr === undefined ? {} : { stderr })
});

export const CASES: readonly Case[] = [
  tty("all", "stty -a"),
  tty("all-long", "stty --all"),
  tty("save", "stty -g; stty --save"),
  tty("changed-fresh", "stty"),
  tty("file-dev-tty", "stty -F /dev/tty -a; stty --file=/dev/tty -g; stty --file /dev/tty size"),
  tty("size-fresh", "stty size; echo $?", "exact"),
  tty("size", "stty rows 24 cols 80; stty size; stty -a"),
  tty("columns", "stty columns 132; stty size; stty rows 50; stty size"),
  tty("rows-wrap", "stty rows 70000 cols 65537; stty size"),
  tty("rows-invalid", "stty rows abc; echo $?; stty rows -1; echo $?; stty rows 99999999999; echo $?", "exact"),
  tty("speed", "stty speed; stty 9600; stty speed; stty -a | head -n 1; stty 115200; stty speed; stty -g"),
  tty(
    "ispeed-ospeed",
    "stty ospeed 2400; stty speed; stty ispeed 4800; stty speed; stty ispeed 0; echo $?; stty speed",
    "exact"
  ),
  tty("speed-invalid", "stty ospeed 12345; echo $?; stty speed", "exact"),
  tty("sane", "stty -echo -icanon min 5 time 3 intr ^A tostop iutf8; stty sane; stty -a"),
  tty("raw", "stty raw; stty -a; stty -g; stty"),
  tty("cooked", "stty raw; stty cooked; stty -a"),
  tty("minus-raw", "stty raw; stty -raw; stty -g"),
  tty("cbreak", "stty cbreak; stty; stty -cbreak; stty"),
  tty("flags-off", FLAGS.map((flag) => `stty -${flag}; echo "-${flag}"; stty`).join("; ")),
  tty("flags-on", FLAGS.map((flag) => `stty sane; stty ${flag}; echo "${flag}"; stty -g`).join("; ")),
  tty(
    "combinations",
    COMBINATIONS.map((setting) => `stty sane; stty ${setting}; echo "${setting}"; stty -g`).join("; ")
  ),
  tty(
    "controls",
    "stty intr ^A quit undef erase ^? kill 0x15 eof 4 eol ^- eol2 X start 021 stop ^S susp 26 rprnt '^r' werase 0 lnext M discard ^O; stty -a; stty"
  ),
  tty("controls-raw-display", "stty -icanon min 7 time 9 eof ^B; stty -a; stty"),
  tty("control-high", "stty intr 200 quit 255 erase 128 kill 160; stty -a"),
  tty("control-empty", "stty intr ''; stty -g"),
  tty(
    "control-invalid",
    "stty intr ab; echo $?; stty min 256; echo $?; stty time abc; echo $?; stty min 10b; echo $?; stty min 99999999999999999999; echo $?; stty min 1x; echo $?; stty min -1; echo $?",
    "exact"
  ),
  tty(
    "control-forms",
    "stty min 0x10 time 010; stty -icanon; stty -g; stty min 1b; echo $?; stty intr ^; stty -g",
    "exact"
  ),
  tty("missing-argument", "stty intr; echo $?; stty rows; echo $?; stty sane min; echo $?", "exact"),
  tty(
    "save-restore",
    'g=$(stty -g); stty raw -echo intr ^B rows 5; stty "$g"; test "$(stty -g)" = "$g" && echo restored; stty -a'
  ),
  tty("save-invalid", "stty 1:2:3; echo $?; stty 500:5:bf:8a3b; echo $?", "exact"),
  tty(
    "save-extra-cc",
    "stty 500:5:bf:8a3b:3:1c:7f:15:4:0:1:0:11:13:1a:0:12:f:17:16:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:7; echo $?; stty -g",
    "exact"
  ),
  tty(
    "save-hex-prefix",
    "stty 0x500:5:bf:8a3b:3:1c:7f:15:4:0:1:0:11:13:1a:0:12:f:17:16:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0:0; echo $?; stty -g",
    "exact"
  ),
  tty(
    "invalid-argument",
    "stty foo; echo $?; stty -foo; echo $?; stty -sane; echo $?; stty -ek; echo $?; stty --nosuch; echo $?",
    "exact"
  ),
  tty(
    "output-style-conflict",
    "stty -a -g; echo $?; stty -a echo; echo $?; stty -g -drain; echo $?; stty -ag; echo $?",
    "exact"
  ),
  tty("drain", "stty drain; stty -drain -echo; stty; stty echo"),
  tty("two-devices", "stty -F /dev/tty -F /dev/tty; echo $?", "exact"),
  tty(
    "file-errors",
    "stty -F /nonexistent; echo $?; stty -F /dev/null; echo $?; stty -F 'a b'; echo $?; stty -F; echo $?",
    "exact"
  ),
  tty("line", "stty line 1; stty -a | head -n 1; stty line 0; stty line 300; echo $?", "exact"),
  tty("columns-env", "env COLUMNS=40 stty -a; env COLUMNS=x stty -a | head -n 2; env COLUMNS=0 stty | head -n 1"),
  tty("unsupported-op", "stty -F /dev/tty echo; echo $?"),
  {
    name: "not-a-tty",
    script: "stty; echo $?; stty -a; echo $?; stty -g; echo $?; stty size; echo $?; stty echo; echo $?",
    stderr: "exact"
  },
  { name: "pipe", script: "echo | stty; echo $?", stderr: "exact" },
  {
    name: "check-before-open",
    script: "stty foo; echo $?; stty min abc; echo $?; stty rows abc; echo $?",
    stderr: "exact"
  }
];
