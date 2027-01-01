import { rmSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { RELEASE_DEFAULT, readTlsConfig, type StateMode } from '../settings/config.js';
import { serverTls, sidecarTls } from '../common/commands.js';
import { loadCertificate, validityOf } from '../inspect/inspect.js';
import { recover } from '../ca/journal.js';
import { paths, priv, pub, readState, writeState, type Layout } from '../ca/layout.js';
import { checkCa, checkLeaf, repairPublic, type CaFiles } from '../ca/material.js';
import {
  confirm,
  ensureTlsDirs,
  isoDate,
  operatorConfigured,
  usage,
  type Context
} from './cli-common.js';

/** The recorded mode; a damaged state.json is reported and counts as none (enable/disable replace it). */
function previousMode(ctx: Context): StateMode | undefined {
  try {
    return readState(ctx.layout);
  } catch (error) {
    ctx.err(`warning: ${(error as Error).message}`);
    return undefined;
  }
}

function putBack(layout: Layout, previous: StateMode | undefined): void {
  if (previous) writeState(layout, previous);
  else rmSync(paths(layout).state, { force: true });
}

/** putBack that reports instead of throwing (a full disk must not hide why we were backing out). */
function tryPutBack(ctx: Context, previous: StateMode | undefined): void {
  try {
    putBack(ctx.layout, previous);
  } catch (error) {
    ctx.err(
      `could NOT put state.json back (${(error as Error).message}): it still says what this command wrote; fix it by hand (${paths(ctx.layout).state}) or run ${sidecarTls(previous === 'https' ? 'enable' : 'disable')}`
    );
  }
}

/** Records the new mode; the server reads it when it next starts. */
function switchMode(ctx: Context, to: StateMode, previous: StateMode | undefined): boolean {
  // After an install with an operator certificate there may be no TLS folder yet.
  ensureTlsDirs(ctx.layout, ctx.hook);
  writeState(ctx.layout, to, ctx.hook);
  try {
    const mode = readTlsConfig(ctx.env, { releaseDefault: RELEASE_DEFAULT }).mode;
    if (mode !== (to === 'https' ? 'https' : 'http'))
      throw new Error(`the settings still resolve to ${mode}`);
  } catch (error) {
    ctx.err(`not switching: ${(error as Error).message}`);
    tryPutBack(ctx, previous);
    return false;
  }
  ctx.out(
    `state.json now says ${to}: restart the server container to apply it (docker compose restart pipulse)`
  );
  return true;
}

export async function enable(ctx: Context, args: string[]): Promise<number> {
  const { values } = usage(() =>
    parseArgs({
      args,
      options: { yes: { type: 'boolean' }, 'allow-expired': { type: 'boolean' } },
      strict: true
    })
  );
  const layout = ctx.layout;
  if (ctx.env['PIPULSE_TLS']?.trim() === 'off') {
    ctx.err(
      'PIPULSE_TLS=off in pipulse.env overrides state.json: remove that line first, then run enable again'
    );
    return 1;
  }
  const summary: string[] = [];
  let toRepair: CaFiles | undefined;
  let caFingerprint: string | undefined;
  let leafFingerprint: string;
  if (operatorConfigured(ctx.env)) {
    try {
      const config = readTlsConfig(
        { ...ctx.env, PIPULSE_TLS: 'on' },
        { releaseDefault: RELEASE_DEFAULT }
      );
      const cert = loadCertificate(config.source!, { names: config.names });
      leafFingerprint = cert.fingerprint;
      if (validityOf(cert, ctx.now(), 0) === 'expired' && !values['allow-expired']) {
        ctx.err(
          `your certificate expired on ${isoDate(cert.notAfter)}: browsers would refuse it. Replace it first, or pass --allow-expired to switch anyway`
        );
        return 1;
      }
      summary.push(
        'Serving your certificate (PIPULSE_TLS_CERT)',
        `  names: ${[...cert.sans.dns, ...cert.sans.ip].join(', ')}`
      );
    } catch (error) {
      ctx.err(`your certificate can't be served: ${(error as Error).message}`);
      return 1;
    }
  } else {
    recover(layout, ctx.hook); // not for an operator pair, which has no generated CA
    const check = checkCa(paths(layout).caDir, priv(layout));
    if (check.kind !== 'ok') {
      ctx.err(
        check.kind === 'none'
          ? `there is no CA yet: run ${sidecarTls('init')} first`
          : `the CA is incomplete: ${check.problem}`
      );
      return 1;
    }
    const leaf = checkLeaf(paths(layout).bundle, check.ca, pub(layout));
    if (leaf.kind !== 'ok') {
      ctx.err(
        `the certificate is not usable (${leaf.kind === 'refused' ? leaf.problem : 'missing'}): run ${sidecarTls('renew --force')}`
      );
      return 1;
    }
    // checkLeaf never judges dates: a leaf that expired (or isn't valid yet) would be served
    // and every browser would refuse it, so HTTPS is not switched on over it.
    if (leaf.notAfter <= ctx.now()) {
      ctx.err(
        `the certificate expired on ${isoDate(leaf.notAfter)}: run ${sidecarTls('renew --force')} first`
      );
      return 1;
    }
    if (leaf.notBefore > ctx.now()) {
      ctx.err(
        `the certificate is not valid until ${isoDate(leaf.notBefore)}: check the clock (timedatectl), then run enable again`
      );
      return 1;
    }
    toRepair = check.ca; // the public copies are repaired after the confirmation, never before
    caFingerprint = check.ca.fingerprint;
    leafFingerprint = leaf.fingerprint;
    const ip = check.ca.constraints.subnets;
    summary.push(
      `Serving names: ${[...leaf.sans.dns, ...leaf.sans.ip].join(', ')}`,
      `IP scope: ${ip.length ? ip.join(', ') : 'none (IP addresses will show a warning)'}`,
      `CA SHA-256: ${caFingerprint}`
    );
  }
  const previous = previousMode(ctx);
  if (previous === 'https') {
    // Already on: a restart would only cause an outage for nothing.
    let mode: string | undefined;
    try {
      mode = readTlsConfig(ctx.env, { releaseDefault: RELEASE_DEFAULT }).mode;
    } catch {
      mode = undefined;
    }
    if (mode === 'https' && (await ctx.health(ctx.env)).code === 0) {
      ctx.out('HTTPS is already on and healthy: nothing to do');
      return 0;
    }
  }
  for (const line of summary) ctx.out(line);
  if (!(await confirm(ctx, values.yes, 'Switch PiPulse to HTTPS?'))) {
    ctx.err('nothing changed');
    return 1;
  }
  if (toRepair) for (const file of repairPublic(ctx, toRepair)) ctx.out(`repaired ${file}`);
  if (!switchMode(ctx, 'https', previous)) return 1;
  ctx.out(`Certificate SHA-256: ${leafFingerprint}`);
  ctx.out('Old http:// bookmarks now fail: change them to https://.');
  if (caFingerprint) ctx.out(`Trust the CA on each device first: ${serverTls('export-ca')}`);
  return 0;
}

export async function disable(ctx: Context, args: string[]): Promise<number> {
  const { values } = usage(() =>
    parseArgs({
      args,
      options: { 'allow-insecure': { type: 'boolean' }, yes: { type: 'boolean' } },
      strict: true
    })
  );
  if (!operatorConfigured(ctx.env)) recover(ctx.layout, ctx.hook); // finish an interrupted CA change
  if (ctx.env['PIPULSE_TLS']?.trim() === 'on') {
    ctx.err(
      'PIPULSE_TLS=on in pipulse.env overrides state.json: remove that line first, then run disable again'
    );
    return 1;
  }
  const signIn = Boolean(ctx.env['PIPULSE_ADMIN_PASSWORD_HASH_FILE']?.trim());
  if (signIn && !values['allow-insecure']) {
    ctx.err(
      'sign-in is on (PIPULSE_ADMIN_PASSWORD_HASH_FILE): over plain HTTP the password and the session cookie cross the network readable. Pass --allow-insecure to do it anyway.'
    );
    return 1;
  }
  ctx.out(
    `PiPulse will serve plain HTTP: anyone on the network can read the pages${signIn ? ', the password and the session cookie' : ''}. The certificates stay; ${sidecarTls('enable')} switches back.`
  );
  if (!(await confirm(ctx, values.yes, 'Switch PiPulse to plain HTTP?'))) {
    ctx.err('nothing changed');
    return 1;
  }
  return switchMode(ctx, 'legacy-http', previousMode(ctx)) ? 0 : 1;
}
