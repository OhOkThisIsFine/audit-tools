// sites-pinned: none - Test-suite reduction removed the bound test.
/** Format identifiers in their supplied order for Markdown prompts and diagnostics. */
export function backtickList(values: readonly string[]): string {
  return values.map(value => `\`${value}\``).join(", ");
}
