import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const DOC = join(ROOT, 'docs/rulings-and-edge-cases.md');

/**
 * The rulings table is only worth reading if every path in it is real. A row
 * naming a file that was renamed or a test that was deleted is exactly the
 * failure this table exists to prevent, so it is checked rather than trusted
 * (requirements §9).
 */

interface Row {
  ruling: string;
  enforcedBy: string[];
  provenBy: string[];
}

/** Backticked paths — anything with a slash and a recognised extension. */
function paths(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1])
    .filter((value) => /\.(ts|md)$/.test(value) || value.endsWith('/'));
}

function rows(): Row[] {
  const text = readFileSync(DOC, 'utf8');
  const found: Row[] = [];

  for (const line of text.split('\n')) {
    // `| D` alone also matches the "| Down |" header of the §2.2 outage table.
    if (!/^\| D\d+\s/.test(line)) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 4) continue;
    found.push({
      ruling: cells[0],
      enforcedBy: paths(cells[2]),
      provenBy: paths(cells[3]),
    });
  }

  return found;
}

describe('The rulings table (requirements §9)', () => {
  const table = rows();

  /** The one ruling with no implementation; the row says so in full. */
  const NOT_IMPLEMENTED = 'D12';

  it('has a row for all fourteen rulings, in order', () => {
    expect(table.map((row) => row.ruling)).toEqual([
      'D1',
      'D2',
      'D3',
      'D4',
      'D5',
      'D6',
      'D7',
      'D8',
      'D9',
      'D10',
      'D11',
      'D12',
      'D13',
      'D14',
    ]);
  });

  for (const row of table) {
    it(`${row.ruling} names only files that exist`, () => {
      expect(row.enforcedBy.length).toBeGreaterThan(0);

      for (const path of [...row.enforcedBy, ...row.provenBy]) {
        expect(
          existsSync(join(ROOT, path)),
          `${row.ruling} names ${path}, which does not exist`,
        ).toBe(true);
      }
    });

    if (row.ruling === NOT_IMPLEMENTED) {
      it(`${row.ruling} is marked not implemented rather than left blank`, () => {
        const text = readFileSync(DOC, 'utf8');
        const line =
          text
            .split('\n')
            .find((candidate) => candidate.startsWith(`| ${row.ruling} `)) ??
          '';
        expect(line).toContain('Not implemented');
        expect(row.provenBy).toEqual([]);
      });
      continue;
    }

    it(`${row.ruling} is proven by something that is actually a test`, () => {
      expect(row.provenBy.length).toBeGreaterThan(0);
      for (const path of row.provenBy) {
        expect(path).toMatch(/\.(spec|int-spec|e2e-spec)\.ts$/);
      }
    });
  }
});
