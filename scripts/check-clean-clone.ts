/**
 * TA-117 AC-1: a clean clone, the README's commands, a running seeded system.
 *
 *   npm run check:clean-clone
 *
 * Clones this repository's HEAD into a temporary directory and follows the
 * root README exactly — copy the example environment, generate the keys, bring
 * Compose up, run the seeder — then asks the gateway whether it is ready and
 * whether the seed is searchable. No step edits a database by hand; if one
 * were needed, this script could not pass.
 *
 * It is slow (a full image build from a cold cache) and it uses its own
 * Compose project name, so it never touches the stack you are working in.
 * Everything it created is removed at the end, including on failure.
 *
 * Stripe is the one thing it cannot supply: the example ships placeholder
 * keys, so payment boots and refuses to charge. That is the documented
 * behaviour, and the journey past the charge is the demo's job, not this one's.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
/** Its own project, so `down -v` here cannot remove your volumes. */
const PROJECT = 'train-app-cleanclone';
const GATEWAY_PORT = process.env.CLEAN_CLONE_GATEWAY_PORT ?? '3100';

let step = 0;

function announce(title: string): void {
  step += 1;
  console.log(`\n${step}. ${title}`);
}

/**
 * `npm` on Windows is a `.cmd` shim, not an executable: bare `npm` is ENOENT
 * and `npm.cmd` is EINVAL, because Node refuses to execFile a batch file
 * directly. A shell is the only way, and only npm needs one — `git` and
 * `docker` are real executables. The arguments here are fixed literals, so
 * concatenation has nothing to escape.
 */
function needsShell(command: string): boolean {
  return process.platform === 'win32' && command === 'npm';
}

function run(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 30 * 60_000,
): string {
  try {
    return execFileSync(command, args, {
      shell: needsShell(command),
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      env: {
        ...process.env,
        COMPOSE_PROJECT_NAME: PROJECT,
        GATEWAY_PORT,
        // Keep every published port clear of the stack you are running.
        POSTGRES_HOST_PORT: process.env.CLEAN_CLONE_PG_PORT ?? '15532',
        REDIS_HOST_PORT: process.env.CLEAN_CLONE_REDIS_PORT ?? '16479',
        AMQP_HOST_PORT: process.env.CLEAN_CLONE_AMQP_PORT ?? '15773',
        RABBITMQ_MANAGEMENT_PORT: process.env.CLEAN_CLONE_RABBIT_UI ?? '15772',
        MAILPIT_UI_PORT: process.env.CLEAN_CLONE_MAILPIT_PORT ?? '8125',
        JAEGER_UI_PORT: process.env.CLEAN_CLONE_JAEGER_PORT ?? '16786',
      },
    });
  } catch (error: unknown) {
    const failure = error as {
      stderr?: string;
      stdout?: string;
      message?: string;
    };
    throw new Error(
      `step ${step}: \`${command} ${args.join(' ')}\` failed\n${
        failure.stderr || failure.stdout || failure.message
      }`,
    );
  }
}

async function until(
  what: string,
  attempt: () => Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await attempt().catch(() => false)) return;
    await new Promise((settle) => setTimeout(settle, 2_000));
  }
  throw new Error(`step ${step}: ${what} did not happen within ${timeoutMs}ms`);
}

async function main(): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), 'train-app-clean-'));
  const clone = join(workspace, 'train-app');

  try {
    announce('Clone the repository, as a reviewer would');
    run('git', ['clone', '--local', '--no-hardlinks', ROOT, clone], workspace);
    console.log(`   cloned HEAD into ${clone}`);

    announce('Copy the example environment (README: `cp .env.example .env`)');
    cpSync(join(clone, '.env.example'), join(clone, '.env'));
    if (!existsSync(join(clone, '.env'))) {
      throw new Error('step 2: the clone has no .env.example to copy');
    }
    console.log('   .env written from the example, nothing else edited');

    announce('Install dependencies');
    run('npm', ['ci'], clone);

    announce('Generate the development keys (README: `npm run keys:generate`)');
    const keys = run('npm', ['run', 'keys:generate'], clone);
    console.log(
      `   ${keys
        .split('\n')
        .filter((line) => line.includes('Generated'))
        .join('\n   ')}`,
    );

    announce('Bring the stack up (README: `docker compose up`)');
    run(
      'docker',
      ['compose', 'up', '-d', '--build', '--wait', '--wait-timeout', '900'],
      clone,
    );

    announce('Wait for every service to report ready');
    await until(
      'all seven services to be ready',
      async () => {
        const response = await fetch(
          `http://localhost:${GATEWAY_PORT}/health/ready`,
        );
        if (!response.ok) return false;
        const body = (await response.json()) as {
          data?: { services?: Record<string, { status?: string }> };
        };
        const services = Object.values(body.data?.services ?? {});
        return (
          services.length > 0 &&
          services.every((service) => service.status === 'ready')
        );
      },
      600_000,
    );
    console.log('   /health/ready reports every dependency reachable');

    announce('Seed it (README: `docker compose run --rm seeder`)');
    const seeded = run('docker', ['compose', 'run', '--rm', 'seeder'], clone);
    console.log(
      `   ${seeded
        .split('\n')
        .filter((line) => line.startsWith('seed'))
        .slice(-2)
        .join('\n   ')}`,
    );

    announce('Ask the gateway for the seeded network');
    const stations = await fetch(
      `http://localhost:${GATEWAY_PORT}/api/v1/stations?query=Ramsis`,
    ).then((response) => response.json() as Promise<any>);
    const found =
      stations?.data?.stations ?? stations?.data?.governorates ?? [];
    if ((Array.isArray(found) ? found.length : 0) === 0) {
      throw new Error(
        `step ${step}: the seeded network is not searchable: ${JSON.stringify(stations).slice(0, 300)}`,
      );
    }
    console.log('   the station picker answers from seeded data');

    console.log(
      '\nAC-1 PASSED: a clean clone reached a running, seeded system in ' +
        `${step} documented steps, with no manual database edit.`,
    );
  } finally {
    console.log('\nCleaning up the throwaway stack and clone…');
    try {
      run(
        'docker',
        ['compose', 'down', '-v', '--remove-orphans'],
        clone,
        10 * 60_000,
      );
    } catch {
      console.error(
        `Could not bring the throwaway stack down. Remove it with:\n` +
          `  COMPOSE_PROJECT_NAME=${PROJECT} docker compose -p ${PROJECT} down -v`,
      );
    }
    rmSync(workspace, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(
    `\nAC-1 FAILED: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
