/**
 * Declares one area's text in both languages side by side. The English half must have exactly
 * the Korean half's keys: a missing or extra key is a compile error.
 */
export function defineMessages<Shape extends object>(
  ko: Shape,
  en: NoInfer<Shape>
): { readonly en: Shape; readonly ko: Shape } {
  return { en, ko };
}
