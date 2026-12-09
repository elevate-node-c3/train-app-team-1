import { execSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';

describe('package scripts a newcomer will run', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const e2eSpecs = globSync('**/*.e2e-spec.ts', {
    exclude: (p) => p.includes('node_modules'),
  });

  it('keeps --passWithNoTests on test:e2e, which is what makes it exit 0 today', () => {
    expect(pkg.scripts['test:e2e']).toContain('--passWithNoTests');
  });

  // Avoid running the e2e suite twice once it has tests.
  it.skipIf(e2eSpecs.length > 0)(
    'test:e2e succeeds while there are no e2e specs',
    () => {
      expect(() =>
        execSync('npm run test:e2e', { stdio: 'pipe' }),
      ).not.toThrow();
    },
    180_000,
  );
});

/**
 * TA-117 AC-1: a reviewer follows the root README and the system runs.
 *
 * Whether it works on a cold machine can only be answered by a cold machine —
 * `npm run check:clean-clone` does that, and it is slow. What is checked here
 * is the half that rots silently: that every command the README tells a
 * reviewer to run still exists, and that none of them is a manual database
 * edit. A README naming a script that was renamed is the most common way a
 * clean clone fails, and it fails for the reviewer rather than for us.
 */
describe('the root README is runnable (TA-117 AC-1)', () => {
  const readme = readFileSync('README.md', 'utf8');
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const compose = parse(readFileSync('docker-compose.yml', 'utf8'), {
    merge: true,
  });

  /**
   * Both pages a reviewer is told to follow. `docs/go-live.md` lists the
   * commands that prove each acceptance criterion, so a renamed script rots it
   * exactly the way it rots the README.
   */
  it.each(['README.md', 'docs/go-live.md'])(
    '%s names only npm scripts that exist',
    (page) => {
      const named = [
        ...new Set(
          [...readFileSync(page, 'utf8').matchAll(/npm run ([a-z0-9:-]+)/g)].map(
            (match) => match[1],
          ),
        ),
      ];

      expect(named.length).toBeGreaterThan(0);
      const missing = named.filter((script) => !pkg.scripts[script]);
      expect(missing, `${page} names scripts that do not exist`).toEqual([]);
    },
  );

  it('names only Compose services that exist', () => {
    const named = [
      ...new Set(
        [
          ...readme.matchAll(
            /docker compose (?:run --rm|up -d|start|stop|exec|logs) ([a-z0-9][a-z0-9-]*)/g,
          ),
        ]
          .map((match) => match[1])
          // `run --rm -e VAR=…` puts a flag where a service name would be.
          .filter((name) => !name.startsWith('-')),
      ),
    ];

    expect(named.length).toBeGreaterThan(0);
    const missing = named.filter((service) => !compose.services?.[service]);
    expect(missing, 'the README names services that do not exist').toEqual([]);
  });

  it('ships the example environment the README tells a reviewer to copy', () => {
    expect(readme).toContain('cp .env.example .env');
    expect(existsSync('.env.example')).toBe(true);
  });

  /**
   * `.env.example` ships a secret blank when it has no development fallback,
   * and the service that needs it refuses to boot rather than inventing one.
   * So every blank must be something `keys:generate` fills, or a clean clone
   * copies the example, runs the documented commands, and still cannot start.
   */
  it('generates every secret the example environment leaves blank', () => {
    const blanks = [
      ...readFileSync('.env.example', 'utf8').matchAll(
        /^([A-Z][A-Z0-9_]*)=\s*$/gm,
      ),
    ]
      .map((match) => match[1])
      // Ports and hosts left blank mean "use the compose default".
      .filter((name) => !/_PORT$|_HOST$|_URL$/.test(name))
      // Blank on purpose: no key has been retired yet, and the list holds
      // public halves, so there is nothing to generate. Rotation adds to it.
      .filter((name) => name !== 'TICKET_RETIRED_PUBLIC_KEYS');

    const generator = readFileSync('scripts/generate-dev-keys.mjs', 'utf8');
    const ungenerated = blanks.filter((name) => !generator.includes(name));

    expect(
      ungenerated,
      'these are blank in .env.example and nothing generates them, so a clean clone cannot boot',
    ).toEqual([]);
  });

  it('gets its data from the seeder, never from a manual database edit', () => {
    expect(readme).toContain('docker compose run --rm seeder');
    expect(compose.services?.seeder).toBeDefined();

    // A getting-started path that reaches for SQL is a path a reviewer cannot
    // follow. Diagnostic SELECTs in the runbooks are fine; writes are not.
    const writes = readme.match(
      /\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM|TRUNCATE)\b/gi,
    );
    expect(writes, 'the README asks for a manual database write').toBeNull();
  });
});
