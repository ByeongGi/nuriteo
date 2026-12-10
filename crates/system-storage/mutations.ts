// Plants one bug at a time in system-storage, runs its tests, and requires each run to fail.
// Run from the repository root: node crates/system-storage/mutations.ts [cargo test filters]
// Extra arguments narrow the suite, e.g. `--test crash` shows what the crash tests alone catch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";

type Edit = { readonly file: string; readonly find: string; readonly replace: string };
type Mutant = { readonly name: string; readonly edits: readonly Edit[] };

const store = "crates/system-storage/src/store.rs";
const record = "crates/system-storage/src/record.rs";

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
        self.forget_inodes(freed);
        if replaced.is_some() {
            self.log(&Record::Meta(MetaOp::Unlink { parent: to_parent, name: to_name.to_vec(), now }));
        }
        let ino = src.expect("looked up");
        self.log(&Record::Meta(MetaOp::Link { parent: to_parent, name: to_name.to_vec(), ino, now }));
        self.log(&Record::Meta(MetaOp::Unlink { parent: from_parent, name: from_name.to_vec(), now }));
        Ok(())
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
        replace: "        write_super(&mut self.dev, sup)?;\n        self.dev.flush(&ckpt)?;\n        self.super_seq = sup.seq;"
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
        find: "        self.emit_data();\n        let freed = self.image.tree.apply(&op)?;\n        self.forget_inodes(freed);\n        self.log(",
        replace: "        let freed = self.image.tree.apply(&op)?;\n        self.forget_inodes(freed);\n        self.log("
      }
    ]
  }
];

function test(): { readonly ok: boolean; readonly failed: string; readonly why: string; readonly seconds: number } {
  const started = performance.now();
  const run = spawnSync("cargo", ["test", "--release", "-p", "system-storage", ...process.argv.slice(2)], {
    encoding: "utf8"
  });
  const output = `${run.stdout}\n${run.stderr}`;
  const failed = [...output.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((m) => m[1]).join(", ");
  const why = output.match(/panicked at [^\n]*\n([^\n]*)/)?.[1] ?? output.match(/^error(\[E\d+\])?: [^\n]*/m)?.[0] ?? "";
  return { ok: run.status === 0, failed, why: why.slice(0, 160), seconds: (performance.now() - started) / 1000 };
}

function clean(): boolean {
  return spawnSync("git", ["diff", "--quiet", "--", "crates/system-storage"]).status === 0;
}

assert(clean(), "crates/system-storage has uncommitted changes; commit them before mutating");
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
      assert.equal(text.split(edit.find).length, 2, `${mutant.name}: the text to replace occurs exactly once in ${edit.file}`);
      fs.writeFileSync(edit.file, text.replace(edit.find, () => edit.replace));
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
assert(clean(), "crates/system-storage is back to its committed state");
console.log(`tree clean; ${mutants.length - survived} of ${mutants.length} mutants caught`);
process.exitCode = survived === 0 ? 0 : 1;
