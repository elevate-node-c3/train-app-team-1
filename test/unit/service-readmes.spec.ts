import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { documented } from '../../scripts/check-event-catalogue.js';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');

const SERVICES = [
  'gateway',
  'identity',
  'catalog',
  'inventory',
  'booking',
  'payment',
  'notification',
] as const;

/**
 * What a reviewer must find in every service's README (TA-117). The headings
 * are fixed so the seven read the same way round and nothing is "covered
 * somewhere further down".
 */
const REQUIRED_HEADINGS = [
  '## Owner',
  '## What it owns',
  '## Contracts',
  '## Events',
  '## Cache keys',
  '## Environment',
  '## Tests',
  '## Runbook',
] as const;

/** A runbook that does not answer these is a heading, not a runbook. */
const REQUIRED_RUNBOOK_ANSWERS = [
  '### When it is down',
  '### Replaying its dead letters',
  '### Drill outcome',
] as const;

function readme(service: string): string {
  return readFileSync(join(ROOT, 'apps', service, 'README.md'), 'utf8');
}

/** The backticked routing keys inside one section. */
function eventsListedIn(markdown: string): Set<string> {
  const start = markdown.indexOf('## Events');
  expect(start, 'no ## Events section').toBeGreaterThan(-1);
  const rest = markdown.slice(start + 1);
  const end = rest.indexOf('\n## ');
  const section = end === -1 ? rest : rest.slice(0, end);

  return new Set(
    [...section.matchAll(/`([a-z-]+(?:\.[a-z-]+)+)`/g)].map(
      (match) => match[1],
    ),
  );
}

describe('Every service README (TA-117 AC-11)', () => {
  for (const service of SERVICES) {
    describe(service, () => {
      const text = readme(service);

      for (const heading of REQUIRED_HEADINGS) {
        it(`has ${heading}`, () => {
          expect(text).toContain(heading);
        });
      }

      for (const answer of REQUIRED_RUNBOOK_ANSWERS) {
        it(`answers ${answer}`, () => {
          expect(text).toContain(answer);
        });
      }

      it('names an owner rather than leaving the heading empty', () => {
        const owner = /## Owner\s*\n+(.+)/.exec(text)?.[1]?.trim() ?? '';
        expect(owner.length).toBeGreaterThan(0);
        expect(owner).not.toMatch(/^(tbd|todo|\?+)$/i);
      });
    });
  }
});

/**
 * The lists would drift the moment a consumer moved, so they are checked
 * against the catalogue rather than trusted — and the catalogue is itself
 * checked against the code by `npm run check:catalogue:events`. Between the
 * two, a README cannot claim an event the code does not carry.
 */
describe('Service READMEs agree with the event catalogue', () => {
  const rows = documented(
    readFileSync(join(ROOT, 'docs/event-catalogue.md'), 'utf8'),
  );

  for (const service of SERVICES) {
    it(`${service} lists exactly the events it produces and consumes`, () => {
      const expected = new Set(
        rows
          .filter(
            (row) =>
              row.producer === service || row.consumers.includes(service),
          )
          .map((row) => row.event),
      );

      const listed = eventsListedIn(readme(service));

      expect([...listed].sort()).toEqual([...expected].sort());
    });
  }
});
