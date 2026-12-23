import { utility } from "./lib/util.ts";

export const trueUtil = utility({
  name: "true",
  usage: "[ignored command line arguments]",
  summary: "Exit with a status code indicating success.",
  options: [],
  main: () => 0
});
export const falseUtil = utility({
  name: "false",
  usage: "[ignored command line arguments]",
  summary: "Exit with a status code indicating failure.",
  options: [],
  main: () => 1
});
