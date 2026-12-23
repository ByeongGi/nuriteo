import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";

type Edit = { readonly file: string; readonly find: string; readonly replace: string };
type Mutant = { readonly name: string; readonly edits: readonly Edit[] };

const store = `${import.meta.dirname}/src/store.rs`;
const record = `${import.meta.dirname}/src/record.rs`;
const tree = `${import.meta.dirname}/src/tree.rs`;
const cache = `${import.meta.dirname}/src/cache.rs`;
const core = `${import.meta.dirname}/../system-core/src`;

const mutants: readonly Mutant[] = [
  {
    name: "rename is journaled as unlink, link, unlink",
    edits: [
      {
        file: store,
        find: `        self.meta(MetaOp::Rename {
            from_parent,
            from_name: from_name.to_vec(),
            to_parent,
            to_name: to_name.to_vec(),
            mode,
            now,
        })
    }`,
        replace: `        let src = self.image.tree.lookup(from_parent, from_name).ok();
        let replaced = self.image.tree.lookup(to_parent, to_name).ok();
        let file = src
            .and_then(|i| self.image.tree.get(i).ok())
            .is_some_and(|i| i.kind() != FileKind::Directory);
        let op = MetaOp::Rename {
            from_parent,
            from_name: from_name.to_vec(),
            to_parent,
            to_name: to_name.to_vec(),
            mode,
            now,
        };
        if mode != RenameMode::Replace || !file || src == replaced {
            return self.meta(op);
        }
        self.emit_data();
        let freed = self.image.tree.apply(&op)?;
        let freed = self.forget_inodes(freed);
        if replaced.is_some() {
            self.log(&Record::Meta(MetaOp::Unlink { parent: to_parent, name: to_name.to_vec(), now }));
        }
        let ino = src.expect("looked up");
        self.log(&Record::Meta(MetaOp::Link { parent: to_parent, name: to_name.to_vec(), ino, now }));
        self.log(&Record::Meta(MetaOp::Unlink { parent: from_parent, name: from_name.to_vec(), now }));
        Ok(freed)
    }`
      }
    ]
  },
  {
    name: "replay skips the record checksum",
    edits: [
      {
        file: record,
        find: "    if len == 0 || len > MAX_RECORD || record_crc(&header[..4], body) != crc {",
        replace: "    let _ = crc;\n    if len == 0 || len > MAX_RECORD {"
      }
    ]
  },
  {
    name: "checkpoint switches the superblock before its image is durable",
    edits: [
      {
        file: store,
        find: "        write_all(&mut self.dev, &ckpt, 0, &image)?;\n        self.dev.flush(&ckpt)?;\n",
        replace: "        write_all(&mut self.dev, &ckpt, 0, &image)?;\n"
      },
      {
        file: store,
        find: "        write_super(&mut self.dev, sup)?;\n        self.super_seq = sup.seq;",
        replace:
          "        write_super(&mut self.dev, sup)?;\n        self.dev.flush(&ckpt)?;\n        self.super_seq = sup.seq;"
      }
    ]
  },
  {
    name: "compaction retires a pack a snapshot pins",
    edits: [{ file: store, find: "                    && !pinned.contains(id)\n", replace: "" }]
  },
  {
    name: "replay applies a torn tail record",
    edits: [
      {
        file: record,
        find: `    let Some(body) = buf.get(at + HEADER..at + HEADER + body_len) else {
        return Ok(Parsed::Damaged);
    };`,
        replace: `    let Some(body) = buf.get(at + HEADER..at + HEADER + body_len) else {
        let mut padded = buf[at + HEADER..].to_vec();
        padded.resize(body_len.min(1 << 20), 0);
        let mut r = Reader::new(&padded, "journal record");
        return Ok(match decode_payload(&mut r) {
            Ok(record) => Parsed::Record(record, buf.len()),
            Err(_) => Parsed::Damaged,
        });
    };`
      }
    ]
  },
  {
    name: "commit writes the journal without flushing packs first",
    edits: [{ file: store, find: "            self.dev.flush(&pack_name(id))?;\n", replace: "" }]
  },
  {
    name: "recovery keeps the torn journal tail",
    edits: [{ file: store, find: "            dev.truncate(&jname, end)?;\n", replace: "" }]
  },
  {
    name: "file data is journaled at commit, after later namespace records",
    edits: [
      {
        file: store,
        find: "        self.emit_data();\n        record::frame(record, &mut self.pending);",
        replace: "        record::frame(record, &mut self.pending);"
      },
      {
        file: store,
        find: "        self.emit_data();\n        let freed = self.image.tree.apply(&op)?;\n        let freed = self.forget_inodes(freed);\n        self.log(",
        replace:
          "        let freed = self.image.tree.apply(&op)?;\n        let freed = self.forget_inodes(freed);\n        self.log("
      }
    ]
  },
  {
    name: "rename leaves a moved file listed under its old directory",
    edits: [
      { file: tree, find: "            inode.parents.remove(from);\n            inode.parents.add(to);\n", replace: "" }
    ]
  },
  {
    name: "a removed directory held open does not keep its parent",
    edits: [
      {
        file: tree,
        find: "            if held {\n                p.refs += 1;\n            }\n",
        replace: "            let _ = held;\n"
      }
    ]
  },
  {
    name: "maintenance compacts every qualifying pack in one step",
    edits: [{ file: store, find: "victims.get(..1).unwrap_or_default()", replace: "&victims" }]
  },
  {
    name: "the kernel never arms the commit timer",
    edits: [
      {
        file: `${core}/kernel.rs`,
        find: "            self.upkeep = Some(crate::time::add(self.host.monotonic(), COMMIT_INTERVAL));\n",
        replace: ""
      }
    ]
  },
  {
    name: "a write keeps the read windows it overlaps",
    edits: [
      { file: cache, find: "        self.forget(name, off, off.saturating_add(data.len() as u64));\n", replace: "" }
    ]
  },
  {
    name: "a truncate keeps the read windows past the new end",
    edits: [{ file: cache, find: "        self.forget(name, len, u64::MAX);\n", replace: "" }]
  },
  {
    name: "read-ahead keeps doubling after a read jumps elsewhere",
    edits: [
      {
        file: cache,
        find: "            Some(a) if a.name == name && a.next == at => a.size * 2,\n            _ => FIRST_WINDOW,",
        replace: "            Some(a) => a.size * 2,\n            None => FIRST_WINDOW,"
      }
    ]
  },
  {
    name: "a process exit does not commit",
    edits: [
      {
        file: `${core}/task/control.rs`,
        find: "        self.vfs.commit().ok();\n        self.notify_exit(pid, status);",
        replace: "        self.notify_exit(pid, status);"
      }
    ]
  },
  {
    name: "syncfs commits nothing",
    edits: [
      {
        file: `${core}/syscall/io.rs`,
        find: "        if self.vfs.mount_entry(mount).fs == Fs::Memfs(Backing::Storage) {\n            self.vfs.commit()?;\n        }",
        replace: "        let _ = mount;"
      }
    ]
  },
  {
    name: "seeding replaces entries the root already holds",
    edits: [
      {
        file: `${core}/vfs/seed.rs`,
        find: "        (_, Some(_)) => {}\n",
        replace:
          "        (Seed::File(_, _, contents), Some(file)) => {\n            vfs.truncate(file, 0, now)?;\n            vfs.write(file, 0, contents.as_bytes(), now)?;\n        }\n        (_, Some(_)) => {}\n"
      }
    ]
  }
];

const CARGO_RUNS: readonly (readonly string[])[] = [
  ["test", "--release", "-p", "system-storage"],
  [
    "test",
    "--release",
    "-p",
    "system-core",
    "--features",
    "kernel",
    "--test",
    "reboot",
    "--test",
    "system",
    "--test",
    "programs"
  ]
];

function test(): { readonly ok: boolean; readonly failed: string; readonly why: string; readonly seconds: number } {
  const started = performance.now();
  const runs = CARGO_RUNS.map((args) => spawnSync("cargo", [...args, ...process.argv.slice(2)], { encoding: "utf8" }));
  const run = { status: runs.every((one) => one.status === 0) ? 0 : 1 };
  const output = runs.map((one) => `${one.stdout}\n${one.stderr}`).join("\n");
  const failed = [...output.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((m) => m[1]).join(", ");
  const why =
    output.match(/panicked at [^\n]*\n([^\n]*)/)?.[1] ?? output.match(/^error(\[E\d+\])?: [^\n]*/m)?.[0] ?? "";
  return { ok: run.status === 0, failed, why: why.slice(0, 160), seconds: (performance.now() - started) / 1000 };
}

function clean(): boolean {
  return spawnSync("git", ["diff", "--quiet", "--", import.meta.dirname, core]).status === 0;
}

assert(clean(), "crates/system-storage or system-core has uncommitted changes; commit them before mutating");
const baseline = test();
assert(baseline.ok, `the suite fails before any mutation: ${baseline.failed} ${baseline.why}`);
console.log(`baseline: green in ${baseline.seconds.toFixed(1)} s`);

const originals = new Map<string, string>();
const restore = () => {
  for (const [file, text] of originals) fs.writeFileSync(file, text);
};
process.on("SIGINT", () => {
  restore();
  process.exit(130);
});

let survived = 0;
try {
  for (const mutant of mutants) {
    for (const edit of mutant.edits) {
      if (!originals.has(edit.file)) originals.set(edit.file, fs.readFileSync(edit.file, "utf8"));
      const text = fs.readFileSync(edit.file, "utf8");
      assert.equal(
        text.split(edit.find).length,
        2,
        `${mutant.name}: the text to replace occurs exactly once in ${edit.file}`
      );
      fs.writeFileSync(
        edit.file,
        text.replace(edit.find, () => edit.replace)
      );
    }
    const result = test();
    restore();
    if (result.ok) survived += 1;
    console.log(
      result.ok
        ? `SURVIVED  ${mutant.name} (${result.seconds.toFixed(1)} s)`
        : `caught    ${mutant.name} (${result.seconds.toFixed(1)} s) by ${result.failed || "a build error"}: ${result.why}`
    );
  }
} finally {
  restore();
}
assert(clean(), "crates/system-storage and system-core are back to their committed state");
console.log(`tree clean; ${mutants.length - survived} of ${mutants.length} mutants caught`);
process.exitCode = survived === 0 ? 0 : 1;
