// @ts-nocheck
/**
 * Host-derived ProfileContext (SP-27A).
 *
 * A ProfileContext is created ONLY by the host lifecycle layer
 * (bin/host-bootstrap.mjs, standing in for the DSH host in this Lab) from the
 * host's own DSH_HOME and profile layout. Callers of the shared Core cannot
 * designate an arbitrary profile path: every path is derived from the trusted
 * home + profileName and the context file is re-validated on every load.
 *
 * Threat model (D04 trusted same-UID host): this refuses a model/client that
 * supplies its own context object, a stale context, a context pointing at a
 * copied/replaced directory, and a context with unsafe file permissions. It
 * does not claim to resist arbitrary same-UID malicious code rewriting the
 * host context directory.
 */
import { isAbsolute, join, relative, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { CoreError, assert } from './errors.ts';
import {
  assertPrivateFile, atomicWriteJson, fileExists, lstatSafe, nowIso, physicalIdentity, randomId, readJsonStrict,
} from './util.ts';

export const CONTEXT_SCHEMA = 2;
const BRAND = Symbol('r4.host-context');
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateProfileName(name) {
  assert(typeof name === 'string' && PROFILE_NAME.test(name) && name !== '.' && name !== '..',
    'context-invalid', 'invalid profile name', { name: String(name).slice(0, 80) });
  return name;
}

/** Trusted host home. The only source is the host environment, never a client arg. */
export function hostHomeFromEnv(env = process.env) {
  const raw = env.DSH_HOME;
  assert(typeof raw === 'string' && raw !== '' && isAbsolute(raw),
    'host-context-missing', 'the host must provide an absolute DSH_HOME');
  let real;
  try { real = realpathSync.native(raw); } catch (error) {
    throw new CoreError('host-context-missing', 'DSH_HOME is not a readable directory', { cause: error.code });
  }
  const stat = statSync(real);
  assert(stat.isDirectory(), 'host-context-missing', 'DSH_HOME is not a directory');
  assert(Number(stat.uid) === process.getuid(), 'home-not-trusted', 'DSH_HOME is owned by another user');
  assert((Number(stat.mode) & 0o077) === 0, 'home-not-trusted', 'DSH_HOME must not be group/world accessible',
    { mode: (Number(stat.mode) & 0o777).toString(8) });
  return real;
}

export const profilesRoot = (home) => join(home, 'profiles');
export const profileDirFor = (home, profileName) => join(profilesRoot(home), validateProfileName(profileName));
export const hostDir = (home) => join(home, 'host');
export const contextPathFor = (home, profileName) => join(hostDir(home), 'context-' + validateProfileName(profileName) + '.json');
export const capabilitiesDir = (home) => join(hostDir(home), 'capabilities');
export const confirmationsDir = (home) => join(hostDir(home), 'confirmations');

function inside(root, path) {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Host lifecycle only: materialize the profile directory and its context file.
 * The profile directory must be created by the host (or already exist empty).
 */
export function createHostContext({ home, profileName, sessionId, hostId }) {
  validateProfileName(profileName);
  const profileDir = profileDirFor(home, profileName);
  assert(fileExists(profileDir), 'context-missing', 'the host must create the profile directory before its context');
  const binding = physicalIdentity(profileDir);
  const ctx = {
    schema: CONTEXT_SCHEMA,
    hostId: hostId ?? randomId(),
    contextId: randomId(),
    sessionId: sessionId ?? randomId(),
    home,
    profileName,
    profileDir: binding.realpath,
    binding: { realpath: binding.realpath, dev: binding.dev, ino: binding.ino },
    uid: process.getuid(),
    createdAt: nowIso(),
  };
  atomicWriteJson(contextPathFor(home, profileName), ctx, 0o600);
  return loadHostContext({ home, profileName });
}

/**
 * Load and re-validate a host context. This is the single constructor of a
 * trusted ProfileContext; the returned object is frozen and branded.
 */
export function loadHostContext({ home, profileName, env = process.env }) {
  const trustedHome = hostHomeFromEnv(env);
  assert(typeof home === 'string' && home !== '', 'home-not-trusted', 'a home is required');
  assert(resolve(home) === trustedHome, 'home-not-trusted', 'the requested home is not the host home',
    { requested: resolve(home), host: trustedHome });
  validateProfileName(profileName);
  const path = contextPathFor(trustedHome, profileName);
  assert(fileExists(path), 'context-missing', 'the host has not created a ProfileContext for this profile', { path });
  if (lstatSafe(path)?.isSymbolicLink()) throw new CoreError('context-untrusted', 'ProfileContext must not be a symlink');
  try { assertPrivateFile(path, { mode: 0o600 }); } catch (error) {
    throw new CoreError('context-untrusted', String(error.message), { cause: error.code });
  }
  const ctx = readJsonStrict(path, 'context-invalid');
  assert(ctx !== null && typeof ctx === 'object', 'context-invalid', 'ProfileContext is not an object');
  assert(ctx.schema === CONTEXT_SCHEMA, 'context-invalid', 'unsupported ProfileContext schema', { schema: ctx.schema ?? null });
  assert(ctx.home === trustedHome, 'home-not-trusted', 'ProfileContext home does not match the host home');
  assert(ctx.profileName === profileName, 'context-invalid', 'ProfileContext profile name mismatch');
  assert(typeof ctx.hostId === 'string' && ctx.hostId.length > 0, 'context-invalid', 'ProfileContext lacks hostId');
  assert(typeof ctx.uid === 'number' && ctx.uid === process.getuid(), 'context-untrusted', 'ProfileContext uid mismatch');
  let expectedDir;
  try { expectedDir = realpathSync.native(profileDirFor(trustedHome, profileName)); } catch (error) {
    throw new CoreError('context-missing', 'the host profile directory does not exist', { cause: error.code });
  }
  assert(ctx.profileDir === expectedDir, 'context-invalid', 'ProfileContext profileDir is not the host layout path',
    { context: ctx.profileDir, expected: expectedDir });
  if (lstatSafe(expectedDir)?.isSymbolicLink()) throw new CoreError('symlink-profile', 'the profile directory must not be a symlink');
  const current = physicalIdentity(expectedDir);
  assert(ctx.binding && ctx.binding.dev === current.dev && ctx.binding.ino === current.ino && ctx.binding.realpath === current.realpath,
    'context-binding-mismatch', 'ProfileContext physical binding does not match the profile directory',
    { context: ctx.binding, current: { realpath: current.realpath, dev: current.dev, ino: current.ino } });
  assert(relative(trustedHome, path) !== '' && inside(trustedHome, path), 'context-untrusted', 'ProfileContext is outside the host home');
  return brand(ctx, trustedHome, path);
}

function brand(raw, home, path) {
  const snapshot = Object.freeze({ ...raw, binding: Object.freeze({ ...raw.binding }) });
  const ctx = Object.freeze({
    ...snapshot,
    [BRAND]: true,
    contextPath: path,
    /** Re-derive and re-check the trusted facts; used before every store gate. */
    assertCurrent() {
      const trustedHome = hostHomeFromEnv();
      assert(trustedHome === home, 'home-not-trusted', 'the host home changed while a context was in use');
      const current = physicalIdentity(snapshot.profileDir);
      assert(current.realpath === snapshot.binding.realpath && current.dev === snapshot.binding.dev && current.ino === snapshot.binding.ino,
        'context-binding-mismatch', 'the profile directory changed after the context was loaded',
        { recorded: snapshot.binding, current: { realpath: current.realpath, dev: current.dev, ino: current.ino } });
      try { assertPrivateFile(path, { mode: 0o600 }); } catch (error) {
        throw new CoreError('context-untrusted', String(error.message), { cause: error.code });
      }
      return snapshot;
    },
    toJSON() {
      return { schema: snapshot.schema, hostId: snapshot.hostId, contextId: snapshot.contextId, sessionId: snapshot.sessionId,
        home: snapshot.home, profileName: snapshot.profileName, profileDir: snapshot.profileDir, binding: snapshot.binding,
        uid: snapshot.uid, createdAt: snapshot.createdAt };
    },
  });
  return ctx;
}

export function isHostContext(value) {
  return Boolean(value && typeof value === 'object' && value[BRAND] === true && typeof value.assertCurrent === 'function');
}

export function requireHostContext(value) {
  assert(isHostContext(value), 'context-missing',
    'store access requires a host-derived ProfileContext created by the host lifecycle layer');
  return value;
}

/** Host lifecycle only: re-materialize a context after a real rename. */
export function rewriteHostContext({ home, profileName, sessionId, hostId }) {
  return createHostContext({ home, profileName, sessionId, hostId });
}
