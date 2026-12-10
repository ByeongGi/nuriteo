import { binBytes, utf8Bin } from "./lib/bytes.ts";
import { writeAll } from "./lib/io.ts";
import { utility } from "./lib/util.ts";

const BLOCK = 65_536;

export default utility({
  name: "yes",
  usage: "[STRING]...",
  summary: "Repeatedly output a line with all specified STRING(s), or 'y', until the reader goes away.",
  options: [],
  main(run) {
    const line = `${run.operands.length === 0 ? "y" : run.operands.map(utf8Bin).join(" ")}\n`;
    const block = binBytes(line.repeat(Math.max(1, Math.floor(BLOCK / line.length))));
    for (;;) writeAll(run.sys, 1, block);
  }
});
