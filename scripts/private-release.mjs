#!/usr/bin/env node
// Pack and publish Holodeck packages to a PRIVATE npm registry (never registry.npmjs.org).
//
//   node private-release.mjs pack --out <dir> <packageDir>...      (build the packages first)
//   node private-release.mjs publish --out <dir> [--registry <url>] --yes
//
// Source manifests keep their @holodeck/* names and `file:` dev links. `pack` writes release
// tarballs whose names live under the GitHub owner's scope (a GitHub Packages rule) and whose
// internal dependencies are versioned npm aliases, so consumers keep importing @holodeck/*:
//
//   "@holodeck/sdk": "npm:@hyperdrive-technology/holodeck-sdk@^0.2.0"
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCOPE = '@hyperdrive-technology';
export const REGISTRY = 'https://npm.pkg.github.com';

export const releaseName = (name) => {
  if (!name.startsWith('@holodeck/')) throw new Error(`not a Holodeck package: ${name}`);
  return `${SCOPE}/holodeck-${name.slice('@holodeck/'.length)}`;
};

/** The published form of a source manifest. `versionOf(name, fileSpec)` reads a linked package's version. */
export function releaseManifest(source, versionOf) {
  const out = { ...source, name: releaseName(source.name) };
  for (const key of ['private', 'repository', 'devDependencies', 'scripts', 'packageManager']) delete out[key];
  // `repository` is dropped on purpose: a package linked to a public repo inherits its access rules.
  out.publishConfig = { registry: REGISTRY, access: 'restricted' };
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (!out[key]) continue;
    out[key] = Object.fromEntries(
      Object.entries(out[key]).map(([name, spec]) => {
        if (key !== 'peerDependencies' && spec.startsWith('file:') && name.startsWith('@holodeck/')) {
          return [name, `npm:${releaseName(name)}@^${versionOf(name, spec)}`];
        }
        if (/^(file|link|workspace):/.test(spec)) throw new Error(`${source.name}: unpublishable ${key}.${name}: ${spec}`);
        return [name, spec];
      }),
    );
  }
  // A package must not install its own copy of a peer (two Reacts in one app break hooks).
  for (const name of Object.keys(out.peerDependencies ?? {})) {
    if (out.dependencies) out.dependencies = Object.fromEntries(Object.entries(out.dependencies).filter(([d]) => d !== name));
  }
  return out;
}

export function assertPrivateRegistry(registry) {
  const url = new URL(registry);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  if (url.origin !== REGISTRY && !loopback) {
    throw new Error(`refusing to publish to ${registry}: only ${REGISTRY} or a loopback verification registry`);
  }
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const npm = (args, cwd) => execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function pack(dirs, out) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const packed = [];
  for (const dir of dirs.map((d) => resolve(d))) {
    const source = readJson(join(dir, 'package.json'));
    if (!existsSync(join(dir, 'dist'))) throw new Error(`${source.name}: no dist/, build it first`);
    const manifest = releaseManifest(source, (_name, spec) =>
      readJson(join(dir, spec.slice('file:'.length), 'package.json')).version,
    );
    const work = mkdtempSync(join(tmpdir(), 'holodeck-pack-'));
    try {
      const [first] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', work], dir));
      execFileSync('tar', ['-xzf', join(work, first.filename), '-C', work]);
      writeFileSync(join(work, 'package', 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      const [final] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', out], join(work, 'package')));
      packed.push({ name: manifest.name, version: manifest.version, file: final.filename, integrity: final.integrity });
      console.log(`packed ${manifest.name}@${manifest.version}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  writeFileSync(join(out, 'release.json'), `${JSON.stringify(packed, null, 2)}\n`);
}

const LOCAL = /^(file|link|workspace):/;

/** Reads the manifest inside the tarball, i.e. what would really be published. */
export function assertPublishable(tarball, expected) {
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], { encoding: 'utf8' }));
  if (manifest.name !== expected.name || manifest.version !== expected.version || !manifest.name.startsWith(`${SCOPE}/`)) {
    throw new Error(`${tarball}: holds ${manifest.name}@${manifest.version}, not ${expected.name}@${expected.version}`);
  }
  for (const [key, deps] of Object.entries(manifest)) {
    if (!/ependencies$/.test(key)) continue;
    for (const [name, spec] of Object.entries(deps ?? {})) {
      if (LOCAL.test(spec)) throw new Error(`${expected.name}: local dependency ${key}.${name}: ${spec}`);
    }
  }
}

const apiVisibility = async (name, token, request) => {
  const [owner, short] = name.slice(1).split('/');
  const res = await request(`https://api.github.com/orgs/${owner}/packages/npm/${short}`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
  });
  return { status: res.status, visibility: res.status === 200 ? (await res.json()).visibility : undefined };
};

/** Before publishing: an existing package must be private. Only a real 404 (a new package) passes otherwise. */
export async function assertNotExposed(name, token, request = fetch) {
  const { status, visibility } = await apiVisibility(name, token, request);
  if (status === 404 || visibility === 'private') return;
  throw new Error(`STOP: ${name} visibility is ${visibility ?? `unknown (HTTP ${status})`}; nothing was published.`);
}

/** After publishing: the API must say private AND anonymous requests must be refused. Fails closed. */
export async function assertPrivatePackage(name, token, request = fetch) {
  const stop = (why) => {
    throw new Error(`STOP: ${name}: ${why}. Check it in the organization's Packages settings now` +
      ' (delete it if it is public); nothing further was published.');
  };
  const { status, visibility } = await apiVisibility(name, token, request);
  if (visibility !== 'private') stop(`visibility is ${visibility ?? `unknown (HTTP ${status})`}`);
  const [owner, short] = name.slice(1).split('/');
  // The registry asks everyone for a token; the web page is what a public package shows to anyone.
  for (const url of [`${REGISTRY}/${name.replace('/', '%2f')}`, `https://github.com/orgs/${owner}/packages/npm/package/${short}`]) {
    const res = await request(url, { redirect: 'manual' });
    if (![401, 403, 404].includes(res.status)) stop(`anonymous request to ${url} returned HTTP ${res.status}`);
  }
  console.log(`verified private: ${name}`);
}

async function publish(out, registry, yes) {
  assertPrivateRegistry(registry);
  const packed = readJson(join(out, 'release.json'));
  for (const p of packed) assertPublishable(join(out, p.file), p);
  if (!yes) {
    for (const p of packed) console.log(`would publish ${p.name}@${p.version} to ${registry}`);
    console.log('dry run: pass --yes to publish');
    return;
  }
  const github = new URL(registry).origin === REGISTRY;
  const token = process.env.NODE_AUTH_TOKEN;
  if (github && !token) throw new Error('NODE_AUTH_TOKEN is required to publish and to verify visibility');
  if (github) for (const p of packed) await assertNotExposed(p.name, token);
  const target = [`--registry=${registry}`, `--${SCOPE}:registry=${registry}`];
  for (const p of packed) {
    if (published(p, target)) {
      console.log(`${p.name}@${p.version} is already published: skipping`);
    } else {
      npm(['publish', join(out, p.file), '--ignore-scripts', '--access', 'restricted', ...target]);
      console.log(`published ${p.name}@${p.version} to ${registry}`);
    }
    // One at a time: nothing else is published unless this one is confirmed private.
    if (github) await assertPrivatePackage(p.name, token);
  }
}

function published({ name, version }, target) {
  try {
    return npm(['view', `${name}@${version}`, 'version', ...target]).trim() === version;
  } catch (error) {
    if (/E404/.test(String(error.stderr))) return false;
    process.stderr.write(String(error.stderr));
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [command, ...rest] = process.argv.slice(2);
  const option = (flag, fallback) => {
    const i = rest.indexOf(flag);
    return i < 0 ? fallback : rest.splice(i, 2)[1];
  };
  const out = resolve(option('--out', 'dist-release'));
  const registry = option('--registry', REGISTRY);
  if (command === 'pack' && rest.length) pack(rest, out);
  else if (command === 'publish') await publish(out, registry, rest.includes('--yes'));
  else {
    console.error('usage: private-release.mjs pack --out <dir> <packageDir>... | publish --out <dir> [--registry <url>] [--yes]');
    process.exit(2);
  }
}
