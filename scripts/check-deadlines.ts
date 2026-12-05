import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/**
 * TA-116: every synchronous call carries a deadline, and the table in
 * docs/grpc-deadlines.md says what it is and why.
 *
 * A gRPC invocation here is a method call that passes gRPC `metadata`. Such a
 * call must also pass a deadline, either inline (`{ deadline }`) or through an
 * options parameter typed `{ deadline: number }`, which the compiler enforces.
 * Run with --list to print every call site the scanner sees.
 */

const TABLE = 'docs/grpc-deadlines.md';
const ROOTS = ['apps', 'libs'];

export interface CallSite {
  file: string;
  line: number;
  method: string;
  deadline: string | null;
}

export interface Finding {
  code: 'missing-deadline' | 'untabled-budget' | 'table-mismatch' | 'not-shrinking';
  message: string;
}

export interface BudgetRow {
  caller: string;
  callee: string;
  constant: string;
  deadlineMs: number;
  inside: string;
}

function productionFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(path);
      } else if (
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.spec.ts') &&
        !entry.name.endsWith('.d.ts')
      ) {
        found.push(path);
      }
    }
  };
  walk(root);
  return found;
}

/**
 * gRPC metadata as an argument, in the forms the services actually use:
 * a `metadata` variable, a fresh `new Metadata()`, or one of the
 * createGrpcMetadata* helpers, including `a ?? b` combinations.
 *
 * Deliberately not a text match on the argument: Stripe objects carry their
 * own `metadata`, and an arrow function mentioning it would look the same.
 */
function isMetadataArgument(node: ts.Expression): boolean {
  if (ts.isIdentifier(node)) return node.text.toLowerCase() === 'metadata';
  if (ts.isNewExpression(node)) {
    return /(^|\.)Metadata$/.test(node.expression.getText());
  }
  if (ts.isCallExpression(node)) {
    return /^create\w*Metadata\w*$/i.test(node.expression.getText());
  }
  if (ts.isBinaryExpression(node)) {
    return isMetadataArgument(node.left) || isMetadataArgument(node.right);
  }
  if (ts.isParenthesizedExpression(node)) {
    return isMetadataArgument(node.expression);
  }
  return false;
}

function passesMetadata(call: ts.CallExpression): boolean {
  return call.arguments.some((argument) => isMetadataArgument(argument));
}

/**
 * A remote stub is always reached through something (`this.client.x`,
 * `catalog.x`); `this.x` is a local helper. Server-side controllers pass the
 * caller's metadata to their own authorisation helpers, and those are not
 * outbound calls that could carry a deadline.
 */
function callsOwnMethod(call: ts.CallExpression): boolean {
  return (
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.expression.kind === ts.SyntaxKind.ThisKeyword
  );
}

/**
 * Accepts an options identifier as well as an inline deadline: the helpers it
 * names are typed `{ deadline: number }`, so a missing deadline is a type
 * error rather than something this check must catch twice.
 */
function deadlineArgument(call: ts.CallExpression): string | null {
  for (const argument of call.arguments) {
    if (ts.isObjectLiteralExpression(argument)) {
      const property = argument.properties.find(
        (candidate) =>
          candidate.name !== undefined &&
          ts.isIdentifier(candidate.name) &&
          candidate.name.text === 'deadline',
      );
      if (property) return argument.getText();
    }
    if (ts.isIdentifier(argument) && /^(options|deadline)$/.test(argument.text)) {
      return argument.text;
    }
  }
  return null;
}

function methodNameOf(call: ts.CallExpression): string {
  const expression = call.expression;
  if (ts.isPropertyAccessExpression(expression)) {
    const receiver = expression.expression.getText().replace(/^this\./, '');
    return `${receiver}.${expression.name.text}`;
  }
  return expression.getText();
}

export function scanCallSites(files: string[]): CallSite[] {
  const sites: CallSite[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    // Case-insensitive: a file may only ever say `new Metadata()`, and
    // skipping it would leave its calls unchecked.
    if (!/metadata/i.test(text)) continue;

    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.ES2023,
      true,
    );
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        passesMetadata(node) &&
        !callsOwnMethod(node)
      ) {
        sites.push({
          file: relative(process.cwd(), file).replace(/\\/g, '/'),
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          method: methodNameOf(node),
          deadline: deadlineArgument(node),
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

/** Reads the pipe table, ignoring its header and separator rows. */
export function parseTable(markdown: string): BudgetRow[] {
  const rows: BudgetRow[] = [];
  for (const line of markdown.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 6) continue;
    const [caller, callee, , constant, deadline, inside] = cells;
    if (!/^[A-Z][A-Z0-9_]*$/.test(constant)) continue;
    rows.push({
      caller,
      callee,
      constant,
      deadlineMs: Number(deadline.replace(/[^0-9]/g, '')),
      inside,
    });
  }
  return rows;
}

/**
 * Declared call budgets, by name, with the file that declares them.
 *
 * A grace constant is not a budget: it is the margin that lets the gRPC
 * deadline fire before rxjs stops waiting for it.
 */
export function declaredBudgets(
  files: string[],
): Map<string, { value: number; file: string }> {
  const budgets = new Map<string, { value: number; file: string }>();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(
      /(?:export )?const ([A-Z][A-Z0-9_]*_MS)\s*=\s*([0-9_]+)/g,
    )) {
      const name = match[1];
      if (!/TIMEOUT|DEADLINE/.test(name) || /GRACE/.test(name)) continue;
      budgets.set(name, {
        value: Number(match[2].replace(/_/g, '')),
        file: relative(process.cwd(), file).replace(/\\/g, '/'),
      });
    }
  }
  return budgets;
}

export function audit(
  sites: CallSite[],
  rows: BudgetRow[],
  budgets: Map<string, { value: number; file: string }>,
): Finding[] {
  const findings: Finding[] = [];
  const valueOf = (name: string): number | undefined => budgets.get(name)?.value;
  // Only budgets declared where a call is actually made need explaining; a
  // Redis or handler timeout is not a synchronous call budget.
  const callFiles = new Set(sites.map((site) => site.file));

  // AC: a gRPC call added without a deadline fails the build.
  for (const site of sites) {
    if (site.deadline === null) {
      findings.push({
        code: 'missing-deadline',
        message: `${site.file}:${site.line} calls ${site.method} with metadata but no deadline`,
      });
    }
  }

  // The table must agree with the code, or it is worse than no table.
  for (const row of rows) {
    const declared = valueOf(row.constant);
    if (declared === undefined) {
      findings.push({
        code: 'table-mismatch',
        message: `${TABLE} names ${row.constant}, which no service declares`,
      });
      continue;
    }
    if (declared !== row.deadlineMs) {
      findings.push({
        code: 'table-mismatch',
        message: `${TABLE} says ${row.constant} is ${row.deadlineMs}ms; the code says ${declared}ms`,
      });
    }
  }

  const tabled = new Set(rows.map((row) => row.constant));
  for (const [name, declared] of budgets) {
    if (!tabled.has(name) && callFiles.has(declared.file)) {
      findings.push({
        code: 'untabled-budget',
        message: `${declared.file} calls with ${name} (${declared.value}ms), which ${TABLE} does not explain`,
      });
    }
  }

  // Deadlines shrink down the chain: a call never waits longer than its caller.
  for (const row of rows) {
    if (row.inside === 'entry') continue;
    const parent = valueOf(row.inside);
    if (parent === undefined) {
      findings.push({
        code: 'table-mismatch',
        message: `${row.constant} claims to sit inside ${row.inside}, which does not exist`,
      });
      continue;
    }
    if (row.deadlineMs >= parent) {
      findings.push({
        code: 'not-shrinking',
        message: `${row.constant} (${row.deadlineMs}ms) does not fit inside ${row.inside} (${parent}ms)`,
      });
    }
  }

  return findings;
}

function main(): void {
  const files = ROOTS.flatMap(productionFiles);
  const sites = scanCallSites(files);
  const budgets = declaredBudgets(files);

  if (process.argv.includes('--list')) {
    for (const site of sites) {
      console.log(
        `${site.deadline ? 'ok  ' : 'MISS'} ${site.file}:${site.line} ${site.method} -> ${site.deadline ?? 'no deadline'}`,
      );
    }
    console.log(`\n${sites.length} gRPC call sites.`);
    console.log('budget constants at a call boundary:');
    const callFiles = new Set(sites.map((site) => site.file));
    for (const [name, declared] of budgets) {
      const mark = callFiles.has(declared.file) ? 'call' : '    ';
      console.log(`  ${mark} ${name} = ${declared.value}  (${declared.file})`);
    }
    return;
  }

  const rows = parseTable(readFileSync(TABLE, 'utf8'));
  const findings = audit(sites, rows, budgets);

  if (findings.length > 0) {
    console.error('gRPC deadline check failed:\n');
    for (const finding of findings) {
      console.error(`  [${finding.code}] ${finding.message}`);
    }
    console.error(
      `\nEvery synchronous call needs a deadline and a row in ${TABLE}.`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `gRPC deadline check passed: ${sites.length} call sites, ${rows.length} documented budgets.`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    main();
  } catch (error) {
    console.error('gRPC deadline check failed:', error);
    process.exitCode = 1;
  }
}
