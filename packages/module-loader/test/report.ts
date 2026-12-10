let checks = 0;

export function check(label: string): void {
  checks += 1;
  console.log(`  ok ${label}`);
}

export function checksRun(): number {
  return checks;
}
