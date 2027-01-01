/** The size of a page of the guest's memory, and addresses rounded to one. */
export const PAGE = 4096;

export function pageDown(value: number): number {
  return value - (value % PAGE);
}

export function pageUp(value: number): number {
  return pageDown(value + PAGE - 1);
}
