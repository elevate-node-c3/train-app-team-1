import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  audit,
  declaredBudgets,
  parseTable,
  scanCallSites,
  type BudgetRow,
} from '../../scripts/check-deadlines.js';

/** Writes a throwaway source file for the scanner to read. */
function sourceFile(contents: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'deadline-check-'));
  const file = join(directory, 'client.ts');
  writeFileSync(file, contents);
  return file;
}

const budgets = (entries: Record<string, number>) =>
  new Map(
    Object.entries(entries).map(([name, value]) => [
      name,
      { value, file: 'apps/x/client.ts' },
    ]),
  );

describe('gRPC deadline check (TA-116 AC-5)', () => {
  describe('finding call sites', () => {
    it('accepts a call that passes an inline deadline', () => {
      const file = sourceFile(`
        class C {
          go() {
            return this.client.getThing(request, metadata, {
              deadline: Date.now() + THING_TIMEOUT_MS,
            });
          }
        }
      `);
      const [site] = scanCallSites([file]);
      expect(site.method).toBe('client.getThing');
      expect(site.deadline).toContain('deadline');
    });

    it('accepts an options parameter, which the compiler types as a deadline', () => {
      const file = sourceFile(`
        class C {
          go() {
            return this.call((metadata, options) =>
              this.client.getThing(request, metadata, options),
            );
          }
        }
      `);
      expect(scanCallSites([file])[0].deadline).toBe('options');
    });

    it('sees a freshly constructed Metadata, not only a variable', () => {
      const file = sourceFile(`
        class C {
          go() {
            return this.service.getThing(request, new Metadata(), {
              deadline: Date.now() + T_MS,
            });
          }
        }
      `);
      expect(scanCallSites([file])).toHaveLength(1);
    });

    it('reports a call that carries metadata but no deadline', () => {
      const file = sourceFile(`
        class C {
          go() {
            return this.client.getThing(request, metadata);
          }
        }
      `);
      const [site] = scanCallSites([file]);
      expect(site.deadline).toBeNull();
      expect(
        audit([site], [], new Map()).filter(
          (finding) => finding.code === 'missing-deadline',
        ),
      ).toHaveLength(1);
    });

    it('ignores a controller handing the caller metadata to its own guard', () => {
      const file = sourceFile(`
        class C {
          handle(request: R, metadata: Metadata) {
            const actor = this.requireActor(metadata);
            return this.service.doThing(request);
          }
        }
      `);
      expect(scanCallSites([file])).toEqual([]);
    });

    it('ignores an unrelated object that merely has a metadata property', () => {
      const file = sourceFile(`
        class C {
          go(intents: Intent[]) {
            return intents.map((pi) => referenceOf(pi.metadata));
          }
        }
      `);
      expect(scanCallSites([file])).toEqual([]);
    });
  });

  describe('reading the budget constants', () => {
    it('takes call budgets and leaves the grace margins out', () => {
      const file = sourceFile(`
        export const BOOKING_REQUEST_TIMEOUT_MS = 6_000;
        const TIMEOUT_GRACE_MS = 250;
        const FLOW_GRPC_DEADLINE_MS = 1800;
        export const REDIS_OP_LIMIT = 150;
      `);
      const found = declaredBudgets([file]);

      expect([...found.keys()].sort()).toEqual([
        'BOOKING_REQUEST_TIMEOUT_MS',
        'FLOW_GRPC_DEADLINE_MS',
      ]);
      expect(found.get('BOOKING_REQUEST_TIMEOUT_MS')?.value).toBe(6000);
    });
  });

  describe('keeping the table honest', () => {
    const row = (overrides: Partial<BudgetRow> = {}): BudgetRow => ({
      caller: 'gateway',
      callee: 'booking',
      constant: 'BOOKING_REQUEST_TIMEOUT_MS',
      deadlineMs: 6000,
      inside: 'entry',
      ...overrides,
    });

    it('parses a row of the real table', () => {
      const rows = parseTable(
        [
          '| Caller | Callee | Methods | Budget | Deadline | Inside | Why |',
          '| --- | --- | --- | --- | --- | --- | --- |',
          '| gateway | booking | submitBooking | BOOKING_REQUEST_TIMEOUT_MS | 6000 | entry | Checkout. |',
        ].join('\n'),
      );
      expect(rows).toEqual([row()]);
    });

    it('fails when the documented number is not the one in the code', () => {
      const findings = audit(
        [],
        [row({ deadlineMs: 9000 })],
        budgets({ BOOKING_REQUEST_TIMEOUT_MS: 6000 }),
      );
      expect(findings.map((finding) => finding.code)).toContain(
        'table-mismatch',
      );
    });

    it('fails when a call budget has no row explaining it', () => {
      const findings = audit(
        [{ file: 'apps/x/client.ts', line: 1, method: 'c.go', deadline: 'options' }],
        [],
        budgets({ TICKETS_REQUEST_TIMEOUT_MS: 6000 }),
      );
      expect(findings.map((finding) => finding.code)).toContain(
        'untabled-budget',
      );
    });

    it('passes over a timeout that is not used at a call boundary', () => {
      const findings = audit(
        [],
        [],
        new Map([
          ['REDIS_OP_TIMEOUT_MS', { value: 150, file: 'libs/common/cache.ts' }],
        ]),
      );
      expect(findings).toEqual([]);
    });
  });

  describe('deadlines shrinking down the chain', () => {
    it('accepts a call that fits inside its caller', () => {
      const findings = audit(
        [],
        [
          {
            caller: 'booking',
            callee: 'catalog',
            constant: 'FLOW_GRPC_DEADLINE_MS',
            deadlineMs: 1800,
            inside: 'BOOKING_REQUEST_TIMEOUT_MS',
          },
        ],
        budgets({
          FLOW_GRPC_DEADLINE_MS: 1800,
          BOOKING_REQUEST_TIMEOUT_MS: 6000,
        }),
      );
      expect(findings).toEqual([]);
    });

    it('fails a call that would outlive its caller', () => {
      const findings = audit(
        [],
        [
          {
            caller: 'booking',
            callee: 'catalog',
            constant: 'FLOW_GRPC_DEADLINE_MS',
            deadlineMs: 7000,
            inside: 'BOOKING_REQUEST_TIMEOUT_MS',
          },
        ],
        budgets({
          FLOW_GRPC_DEADLINE_MS: 7000,
          BOOKING_REQUEST_TIMEOUT_MS: 6000,
        }),
      );
      expect(findings.map((finding) => finding.code)).toContain(
        'not-shrinking',
      );
    });

    it('fails a deadline equal to its caller, which leaves no time to answer', () => {
      const findings = audit(
        [],
        [
          {
            caller: 'booking',
            callee: 'catalog',
            constant: 'FLOW_GRPC_DEADLINE_MS',
            deadlineMs: 6000,
            inside: 'BOOKING_REQUEST_TIMEOUT_MS',
          },
        ],
        budgets({
          FLOW_GRPC_DEADLINE_MS: 6000,
          BOOKING_REQUEST_TIMEOUT_MS: 6000,
        }),
      );
      expect(findings.map((finding) => finding.code)).toContain(
        'not-shrinking',
      );
    });
  });
});
