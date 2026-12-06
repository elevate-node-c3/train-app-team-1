import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RequestMethod } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { GatewayModule } from '../../apps/gateway/src/gateway.module.js';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const COLLECTION = join(
  ROOT,
  'postman/train-app-platform.postman_collection.json',
);

/**
 * The collection is how a reviewer drives the platform by hand, so a route
 * with no request in it is a route nobody will try. The comparison is done
 * against the routes Nest actually registers, not against a list someone
 * maintains, because the list is the thing that goes stale.
 *
 * Eleven endpoints were missing when this check was written: the push-token
 * pair, mark-all-read, and the whole reconciliation, saga and dead-letter
 * operator surface.
 */

const METHODS: Readonly<Record<number, string>> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.DELETE]: 'DELETE',
  [RequestMethod.OPTIONS]: 'OPTIONS',
  [RequestMethod.HEAD]: 'HEAD',
  [RequestMethod.ALL]: 'ALL',
};

function moduleEntry(value: unknown): {
  type?: Function;
  imports: unknown[];
  controllers: unknown[];
} {
  if (typeof value === 'function') {
    return {
      type: value,
      imports: Reflect.getMetadata('imports', value) ?? [],
      controllers: Reflect.getMetadata('controllers', value) ?? [],
    };
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as {
      module?: unknown;
      imports?: unknown[];
      controllers?: unknown[];
    };
    return {
      type:
        typeof record.module === 'function'
          ? (record.module as Function)
          : undefined,
      imports: record.imports ?? [],
      controllers: record.controllers ?? [],
    };
  }
  return { imports: [], controllers: [] };
}

function registeredRoutes(): string[] {
  const controllers = new Set<Function>();
  const seenModules = new Set<Function>();
  const seenEntries = new Set<object>();

  const visit = (entry: unknown): void => {
    if (typeof entry === 'object' && entry !== null) {
      if (seenEntries.has(entry)) return;
      seenEntries.add(entry);
    }
    const { type, imports, controllers: declared } = moduleEntry(entry);
    if (type && seenModules.has(type)) return;
    if (type) seenModules.add(type);
    for (const controller of declared) {
      if (typeof controller === 'function') controllers.add(controller);
    }
    for (const imported of imports) visit(imported);
  };

  visit(GatewayModule);

  const path = (...parts: unknown[]): string =>
    `/${parts
      .flatMap((part) => (Array.isArray(part) ? part : [part]))
      .filter(
        (part): part is string => typeof part === 'string' && part.length > 0,
      )
      .map((part) => part.replace(/^\/+|\/+$/g, ''))
      .filter((part) => part.length > 0)
      .join('/')}`;

  const routes: string[] = [];
  for (const controller of controllers) {
    const prototype = (controller as { prototype: object }).prototype;
    for (const name of Object.getOwnPropertyNames(prototype)) {
      if (name === 'constructor') continue;
      const handler = Object.getOwnPropertyDescriptor(prototype, name)
        ?.value as Function | undefined;
      if (typeof handler !== 'function') continue;
      const method = Reflect.getMetadata('method', handler) as
        number | undefined;
      if (method === undefined) continue;
      routes.push(
        `${METHODS[method]} ${path(
          Reflect.getMetadata('path', controller),
          Reflect.getMetadata('path', handler),
        )}`,
      );
    }
  }
  return routes;
}

/** `{{tripId}}` and `:tripId` are the same route with different spelling. */
function shape(path: string): string {
  return (
    path
      .replace('/api/v1', '')
      .replace(/\{\{[^}]*\}\}/g, '*')
      .replace(/:[A-Za-z0-9_]+/g, '*')
      .replace(/\/+$/, '') || '/'
  );
}

function collectionRoutes(): Set<string> {
  const collection = JSON.parse(readFileSync(COLLECTION, 'utf8'));
  const found = new Set<string>();

  const walk = (items: any[]): void => {
    for (const item of items ?? []) {
      if (item.item) {
        walk(item.item);
        continue;
      }
      if (!item.request) continue;
      const request = item.request;
      const raw =
        typeof request.url === 'string'
          ? request.url
          : (request.url?.raw ?? '');
      // The collection also drives services directly on their own dev ports;
      // those are not gateway routes.
      if (/^https?:\/\//.test(raw) && !raw.includes('localhost:3000')) continue;
      const withoutBase = raw.replace(/^\{\{[^}]*\}\}/, '').split('?')[0];
      found.add(`${request.method} ${shape(withoutBase)}`);
    }
  };

  walk(collection.item);
  return found;
}

describe('The Postman collection covers the gateway (TA-117)', () => {
  it('has a request for every registered route', () => {
    const covered = collectionRoutes();
    const missing = registeredRoutes()
      .filter((route) => {
        const [method, path] = route.split(' ');
        return !covered.has(`${method} ${shape(path)}`);
      })
      .sort();

    expect(missing).toEqual([]);
  });

  /**
   * A request referring to a variable that exists nowhere fails with an
   * unresolved `{{placeholder}}` in the URL, which reads like a server fault
   * rather than a missing environment entry. Either the environment file
   * defines it or a script sets it before it is used.
   */
  it('refers only to variables the environment file or a script provides', () => {
    const collection = JSON.parse(readFileSync(COLLECTION, 'utf8'));
    const environment = JSON.parse(
      readFileSync(
        join(ROOT, 'postman/train-app-local.postman_environment.json'),
        'utf8',
      ),
    );

    const used = new Set<string>();
    const assigned = new Set<string>();
    const scan = (node: unknown): void => {
      if (typeof node === 'string') {
        for (const match of node.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) {
          used.add(match[1]);
        }
        for (const match of node.matchAll(
          /pm\.(?:environment|collectionVariables|variables)\.set\(\s*["']([A-Za-z0-9_]+)["']/g,
        )) {
          assigned.add(match[1]);
        }
        return;
      }
      if (Array.isArray(node)) {
        node.forEach(scan);
        return;
      }
      if (node && typeof node === 'object') {
        Object.values(node).forEach(scan);
      }
    };
    scan(collection);

    const provided = new Set<string>([
      ...environment.values.map((entry: { key: string }) => entry.key),
      ...(collection.variable ?? []).map((entry: { key: string }) => entry.key),
      ...assigned,
    ]);

    expect([...used].filter((key) => !provided.has(key)).sort()).toEqual([]);
  });

  it('drives the gateway through {{baseUrl}} rather than a hardcoded host', () => {
    const collection = JSON.parse(readFileSync(COLLECTION, 'utf8'));
    const hardcoded: string[] = [];

    const walk = (items: any[]): void => {
      for (const item of items ?? []) {
        if (item.item) {
          walk(item.item);
          continue;
        }
        const raw =
          typeof item.request?.url === 'string'
            ? item.request.url
            : (item.request?.url?.raw ?? '');
        if (raw.includes('localhost:3000')) hardcoded.push(item.name);
      }
    };

    walk(collection.item);
    expect(hardcoded).toEqual([]);
  });
});
