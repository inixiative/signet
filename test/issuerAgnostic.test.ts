import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  accessTokenPattern,
  authorizingServerOrigin,
  signetCredentialsSchema,
  viewerServerFrameSchema,
  viewerSocketCloseToServerFrameSchema,
  viewerSocketMessageToServerFrameSchema,
} from '../src';

const suffix = 'A'.repeat(43);

const collectFiles = (directory: string): string[] =>
  readdirSync(directory).flatMap((entry) => {
    const full = join(directory, entry);
    return statSync(full).isDirectory() ? collectFiles(full) : [full];
  });

describe('accessTokenPattern', () => {
  test('accepts any lowercase alphanumeric issuer prefix with a 43-character base64url token', () => {
    const valid = [
      `signet_${suffix}`,
      `kingdom_${suffix}`,
      `acme1_${suffix}`,
      `a_${suffix}`,
      `verylongissuerprefix1234567890_${suffix}`,
      `${'a'.repeat(512)}_${suffix}`,
      'issuer_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk0123-_',
    ];
    for (const token of valid) expect(accessTokenPattern.test(token)).toBe(true);
  });

  test('rejects multi-segment prefixes, uppercase/non-alphanumeric prefixes, and wrong lengths', () => {
    const invalid = [
      `signet_renew_${suffix}`,
      `kingdom_run_${suffix}`,
      `kingdom_refresh_${suffix}`,
      `kingdom_bootstrap_${suffix}`,
      `a_b_${suffix}`,
      `Signet_${suffix}`,
      `KINGDOM_${suffix}`,
      `1acme_${suffix}`,
      `my-issuer_${suffix}`,
      `_${suffix}`,
      suffix,
      `signet_${'a'.repeat(42)}`,
      `signet_${'a'.repeat(44)}`,
      `signet_${'a'.repeat(42)}=`,
      `signet_${'a'.repeat(42)}+`,
      `signet_${'a'.repeat(42)}/`,
      `signet_${suffix}\n`,
      `\nsignet_${suffix}`,
      `prefix\nsignet_${suffix}`,
      `signet_${suffix}\r`,
      `sïgnet_${suffix}`,
      `signet_é${'a'.repeat(42)}`,
      `signet_${suffix}\u200b`,
    ];
    for (const token of invalid) expect(accessTokenPattern.test(token)).toBe(false);
  });

  test('signetCredentialsSchema accepts issuer-agnostic prefixes and rejects renewal tokens', () => {
    const base = {
      enrollmentId: Bun.randomUUIDv7(),
      lifecycle: 'ongoing' as const,
      taskId: null,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      renewalExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      idleExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      tokenType: 'DPoP' as const,
    };
    expect(
      signetCredentialsSchema.safeParse({ ...base, accessToken: `signet_${suffix}` }).success,
    ).toBe(true);
    expect(
      signetCredentialsSchema.safeParse({ ...base, accessToken: `acme1_${suffix}` }).success,
    ).toBe(true);
    expect(
      signetCredentialsSchema.safeParse({ ...base, accessToken: `signet_renew_${suffix}` }).success,
    ).toBe(false);
  });
});

describe('authorizingServerOrigin', () => {
  test('accepts HTTPS origins and loopback HTTP origins', () => {
    expect(authorizingServerOrigin('https://api.example.com')).toBe('https://api.example.com');
    expect(authorizingServerOrigin('https://api.example.com/')).toBe('https://api.example.com');
    expect(authorizingServerOrigin('https://API.Example.COM:8443/')).toBe(
      'https://api.example.com:8443',
    );
    expect(authorizingServerOrigin('http://localhost:3000')).toBe('http://localhost:3000');
    expect(authorizingServerOrigin('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080');
    expect(authorizingServerOrigin('http://[::1]:3000')).toBe('http://[::1]:3000');
  });

  test('rejects non-loopback HTTP, paths, queries, hashes, credentials, and non-HTTP schemes', () => {
    const rejected = [
      'http://api.example.com',
      'http://192.168.1.1:3000',
      'http://127.0.0.2:3000',
      'http://localhost.example.com',
      'https://api.example.com/api',
      'http://localhost:3000/v1',
      'https://api.example.com/?a=1',
      'https://api.example.com?a=1',
      'https://api.example.com/#section',
      'https://api.example.com#section',
      'https://user@api.example.com',
      'https://user:pass@api.example.com',
      'https://:pass@api.example.com',
      'ftp://api.example.com',
      'wss://api.example.com',
      'ws://localhost:3000',
    ];
    for (const candidate of rejected) {
      expect(() => authorizingServerOrigin(candidate)).toThrow(
        'Authorizing server requires an HTTPS origin or loopback HTTP',
      );
    }
    expect(() => authorizingServerOrigin('not-a-url')).toThrow();
    expect(() => authorizingServerOrigin('')).toThrow();
  });
});

describe('viewer server frame schemas', () => {
  test('preserve wire format under issuer-agnostic schema names', () => {
    const socketId = Bun.randomUUIDv7();
    const message = { action: 'viewer.socket.message' as const, socketId, data: 'hello' };
    const close = {
      action: 'viewer.socket.close' as const,
      socketId,
      code: 1000,
      reason: 'done',
    };
    expect(viewerSocketMessageToServerFrameSchema.parse(message)).toEqual(message);
    expect(viewerSocketCloseToServerFrameSchema.parse(close)).toEqual(close);
    expect(viewerServerFrameSchema.parse(message)).toEqual(message);
    expect(viewerServerFrameSchema.parse(close)).toEqual(close);
  });
});

describe('issuer-agnostic source tree', () => {
  test('contains zero references to Kingdom in src/', () => {
    const srcRoot = join(import.meta.dir, '..', 'src');
    const offenders = collectFiles(srcRoot).flatMap((file) => {
      const content = readFileSync(file, 'utf8');
      return /kingdom/i.test(content) ? [file] : [];
    });
    expect(offenders).toEqual([]);
  });
});
