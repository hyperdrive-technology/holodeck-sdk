import assert from 'node:assert/strict';
import { test } from 'node:test';

import { assertNotExposed, assertPrivatePackage, assertPrivateRegistry, releaseManifest } from './private-release.mjs';

const source = {
  name: '@holodeck/library-discrete',
  version: '0.1.0',
  private: true,
  repository: { type: 'git', url: 'x' },
  dependencies: { '@holodeck/sdk': 'file:../../../holodeck-sdk/ts', react: '^19' },
  devDependencies: { '@holodeck/editor-2.5d-react': 'file:../editor-2.5d-react' },
  peerDependencies: { '@holodeck/editor-2.5d-react': '^0.1.0' },
};

test('renames to the owner scope and versions internal dependencies', () => {
  const out = releaseManifest(source, () => '0.2.0');
  assert.equal(out.name, '@hyperdrive-technology/holodeck-library-discrete');
  assert.deepEqual(out.dependencies, {
    '@holodeck/sdk': 'npm:@hyperdrive-technology/holodeck-sdk@^0.2.0',
    react: '^19',
  });
  assert.deepEqual(out.peerDependencies, source.peerDependencies);
  assert.equal(out.private, undefined);
  assert.equal(out.repository, undefined);
  assert.equal(out.devDependencies, undefined);
  assert.deepEqual(out.publishConfig, { registry: 'https://npm.pkg.github.com', access: 'restricted' });
});

test('a peer is never also a dependency', () => {
  const out = releaseManifest({ ...source, dependencies: { react: '19.2.5', three: '1' }, peerDependencies: { react: '^19' } }, () => '1');
  assert.deepEqual(out.dependencies, { three: '1' });
});

test('refuses a local path that is not a Holodeck package', () => {
  assert.throws(() => releaseManifest({ ...source, dependencies: { other: 'file:../x' } }, () => '1'), /unpublishable/);
});

test('publishes only to GitHub Packages or loopback', () => {
  assertPrivateRegistry('https://npm.pkg.github.com');
  assertPrivateRegistry('http://127.0.0.1:4873');
  for (const bad of ['https://registry.npmjs.org', 'http://example.com', 'https://npm.pkg.github.com.evil.test']) {
    assert.throws(() => assertPrivateRegistry(bad), /refusing/);
  }
});

const name = '@hyperdrive-technology/holodeck-sdk';
/** `api` answers api.github.com; `anonymous` answers every unauthenticated request. */
const github = (api, visibility, anonymous = 404) => async (url) =>
  url.startsWith('https://api.github.com')
    ? { status: api, json: async () => ({ visibility }) }
    : { status: anonymous };

test('before publishing, only a private or absent package passes', async () => {
  await assertNotExposed(name, 't', github(404));
  await assertNotExposed(name, 't', github(200, 'private'));
  for (const bad of [github(200, 'public'), github(200, 'internal'), github(403), github(500)]) {
    await assert.rejects(assertNotExposed(name, 't', bad), /STOP/);
  }
});

test('after publishing, requires private and no anonymous access', async () => {
  await assertPrivatePackage(name, 't', github(200, 'private', 401));
  for (const bad of [github(200, 'public'), github(404), github(200, 'private', 200)]) {
    await assert.rejects(assertPrivatePackage(name, 't', bad), /STOP/);
  }
});
