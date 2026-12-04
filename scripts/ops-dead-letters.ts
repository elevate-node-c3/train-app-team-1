#!/usr/bin/env tsx
/**
 * Operator CLI for inspecting and safely replaying dead-lettered AMQP messages.
 *
 * Usage:
 *   npm run ops:dlq -- list [--service booking] [--queue <name>] [--status dead_lettered|replayed|all] [--limit 50]
 *   npm run ops:dlq -- replay --service <name> --id <uuid> [--actor <accountId>]
 *   npm run ops:dlq -- replay-queue --service <name> --queue <queueName> [--actor <accountId>]
 */
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {
  DEAD_LETTER_PACKAGE_NAME,
  DEAD_LETTER_SERVICE_NAME,
  getDeadLetterProtoPath,
} from '@app/contracts';

const SERVICES = [
  'identity',
  'catalog',
  'inventory',
  'booking',
  'payment',
  'notification',
] as const;

function parseArgs(argv: string[]) {
  const command = argv[0];
  const flags: Record<string, string> = {};
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const val = argv[i + 1];
      if (val && !val.startsWith('--')) {
        flags[key] = val;
        i += 1;
      } else {
        flags[key] = 'true';
      }
    }
  }
  return { command, flags };
}

function grpcUrlFor(service: string): string {
  const envKey = `${service.toUpperCase()}_GRPC_URL`;
  return process.env[envKey]?.trim() || `${service}:50051`;
}

function createClient(service: string): Record<string, Function> {
  const pkgDef = protoLoader.loadSync(getDeadLetterProtoPath(), {
    enums: String,
    arrays: true,
    keepCase: false,
    defaults: false,
    oneofs: true,
  });
  const loaded = grpc.loadPackageDefinition(pkgDef) as Record<string, any>;
  const pkg = loaded[DEAD_LETTER_PACKAGE_NAME];
  const ClientCtor = pkg[DEAD_LETTER_SERVICE_NAME];
  return new ClientCtor(grpcUrlFor(service), grpc.credentials.createInsecure());
}

function callUnary<T>(
  client: Record<string, Function>,
  method: string,
  req: Record<string, unknown>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    client[method](req, (err: Error | null, res: T) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === '--help' || command === 'help') {
    console.log(
      [
        'Usage:',
        '  npm run ops:dlq -- list [--service <svc>] [--queue <name>] [--status dead_lettered|replayed|all] [--limit 50]',
        '  npm run ops:dlq -- replay --service <svc> --id <uuid> [--actor <accountId>]',
        '  npm run ops:dlq -- replay-queue --service <svc> --queue <queueName> [--actor <accountId>]',
      ].join('\n'),
    );
    return;
  }

  if (command === 'list') {
    const targets = flags.service ? [flags.service] : [...SERVICES];
    const limit = flags.limit ? Number(flags.limit) : 50;
    const status = flags.status || 'dead_lettered';
    const queueName = flags.queue || '';
    const allItems: unknown[] = [];

    for (const service of targets) {
      const client = createClient(service);
      const res = await callUnary<{ items?: unknown[] }>(
        client,
        'listDeadLetters',
        { queueName, status, limit },
      );
      allItems.push(...(res.items ?? []));
    }

    console.log(JSON.stringify({ items: allItems }, null, 2));
    return;
  }

  if (command === 'replay') {
    if (!flags.service || !flags.id) {
      throw new Error('replay requires --service and --id');
    }
    const client = createClient(flags.service);
    const res = await callUnary(client, 'replayDeadLetter', {
      id: flags.id,
      actorAccountId: flags.actor || 'cli-operator',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (command === 'replay-queue') {
    if (!flags.service || !flags.queue) {
      throw new Error('replay-queue requires --service and --queue');
    }
    const client = createClient(flags.service);
    const res = await callUnary(client, 'replayDeadLetterQueue', {
      queueName: flags.queue,
      actorAccountId: flags.actor || 'cli-operator',
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
