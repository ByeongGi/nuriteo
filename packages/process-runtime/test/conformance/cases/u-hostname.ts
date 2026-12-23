import type { Case, Deviations } from "../cases.ts";

export const CASES: readonly Case[] = [
  { name: "print", script: "hostname" },
  { name: "short", script: "hostname -s; hostname --short" },
  { name: "fqdn", script: "hostname -f; hostname --fqdn; hostname --long" },
  { name: "domain", script: "hostname -d; echo status $?" },
  { name: "last-wins", script: "hostname -f -s; hostname -s -f" },
  { name: "set-refused", script: "hostname other; echo $?; hostname", stderr: "exact" },
  { name: "bad-option", script: "hostname -Z; echo $?" }
];

export const DEVIATIONS: Deviations = {
  "bad-option":
    "the reference hostname (net-tools) prints its whole usage on stdout and exits 255; ours reports a usage error on stderr and exits 1, as the coreutils do"
};
