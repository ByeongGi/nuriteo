import { z } from "zod";

/** One message for every input problem: the form never says which of the two fields was wrong. */
export function createSignInSchema(inputError: string) {
  return z.object({
    email: z.string(inputError).min(1, inputError).max(320, inputError),
    password: z.string(inputError).min(1, inputError)
  });
}
