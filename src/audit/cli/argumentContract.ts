// sites-pinned: none - Test-suite reduction removed the bound test.
/** Declared beside each CLI route; parsing and help share the same supported surface. */
export interface AuditArgumentContract {
  values?: readonly string[];
  switches?: readonly string[];
  positionals?: number;
  acceptsSemanticResults?: boolean;
}
const COMMON_VALUES = ["--root", "--artifacts-dir"] as const;
export const NEXT_STEP_ARGUMENTS: AuditArgumentContract = {
  values: ["--guidance", "--guidance-file", "--timeout", "--since"],
  switches: ["--auto-fix", "--dry-run", "--pause-audit", "--retry-coverage", "--retry-synthesis", "--start-new"],
};
export function auditArgumentNames(contract: AuditArgumentContract): string[] {
  return [...auditValueNames(contract), ...(contract.switches ?? []), "--help", "-h"];
}

/** Detect help as an option, not as the operand of a declared value flag. */
export function auditHelpRequested(args: readonly string[], contract: AuditArgumentContract): boolean {
  const values = auditValueNames(contract);
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === "--") break;
    if (token === "--help" || token === "-h") return true;
    if (values.includes(token) && args[index + 1] !== "--") index++;
  }
  return false;
}

function auditValueNames(contract: AuditArgumentContract): string[] {
  return [...COMMON_VALUES, ...(contract.values ?? [])];
}

/** Validate options and return only positional arguments, respecting option values and `--`. */
export function validateAuditArguments(command: string, args: readonly string[], contract: AuditArgumentContract): string[] {
  const values = new Set(auditValueNames(contract));
  const switches = new Set(["--help", "-h", ...(contract.switches ?? [])]);
  const positionals: string[] = [];
  let positionalOnly = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!;
    if (token === "--" && !positionalOnly) { positionalOnly = true; continue; }
    if (!positionalOnly && token.startsWith("-")) {
      const equal = token.indexOf("=");
      const name = equal < 0 ? token : token.slice(0, equal);
      if (switches.has(name)) {
        if (equal >= 0) throw new Error(`${command}: ${name} does not take a value.`);
        continue;
      }
      if (!values.has(name)) throw new Error(`${command}: unsupported argument ${name}. Supported options: ${auditArgumentNames(contract).join(", ")}`);
      if (equal >= 0) {
        if (token.slice(equal + 1).length === 0) throw new Error(`${command}: ${name} requires a value.`);
      } else {
        const value = args[++index];
        if (!value || value.startsWith("--")) throw new Error(`${command}: ${name} requires a value; use ${name}=<value> for a value beginning with --.`);
      }
    } else {
      positionals.push(token);
      if (positionals.length > (contract.positionals ?? 0)) {
        throw new Error(`${command}: unexpected positional argument ${token}.`);
      }
    }
  }
  return positionals;
}
