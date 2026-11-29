// @vitest-environment node
/**
 * How the UI finds the loader's interface.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { LOADER_API_GLOBAL, loaderApi } from './loader-api';

const scope = globalThis as Record<string, unknown>;

afterEach(() => {
  delete scope[LOADER_API_GLOBAL];
});

describe("the loader's interface", () => {
  it('is found when a loader published it', () => {
    const api = { apiVersion: 1 };
    scope[LOADER_API_GLOBAL] = api;

    expect(loaderApi()).toBe(api);
  });

  it('is not found on a page without a loader, or with something else under its name', () => {
    expect(loaderApi()).toBeUndefined();
    scope[LOADER_API_GLOBAL] = 'not an interface';
    expect(loaderApi()).toBeUndefined();
    scope[LOADER_API_GLOBAL] = { apiVersion: 0 };
    expect(loaderApi()).toBeUndefined();
  });
});
