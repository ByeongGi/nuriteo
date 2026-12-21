export type MessageValues = Readonly<Record<string, number | string>>;

/**
 * Fills `{name}` placeholders. A placeholder without a value is left as written so a missing
 * value shows up on screen instead of disappearing.
 */
export function formatMessage(template: string, values: MessageValues): string {
  return template.replace(/\{(\w+)\}/gu, (placeholder, name: string) => {
    const value = values[name];
    return value === undefined ? placeholder : String(value);
  });
}
