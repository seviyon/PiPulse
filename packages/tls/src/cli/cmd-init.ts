import { sidecarTls } from '../common/commands.js';
import { parseArgs } from 'node:util';
import { opensslVersion } from '../ca/issue.js';
import { issuanceClock, CLOCK_WAIT_MS } from './clock-gate.js';
import {
  buildConstraints,
  checkSubnet,
  consequenceText,
  subnetWarning
} from '../ca/constraints.js';
import { removeTree } from '../common/files.js';
import { runTransaction } from '../ca/journal.js';
import { listBackups, paths, priv, pub, readState, writeState } from '../ca/layout.js';
import {
  checkCa,
  checkLeaf,
  makeLeaf,
  namesSetting,
  prepareWork,
  recoveryHint,
  repairPublic,
  stageNewCa,
  subnetsSetting,
  validateStage,
  writeLeaf
} from '../ca/material.js';
import { recover } from '../ca/journal.js';
import {
  confirm,
  isoDate,
  ensureTlsDirs,
  operatorConfigured,
  tlsOff,
  printCa,
  reportOutside,
  usage,
  type Context
} from './cli-common.js';

type InitValues = {
  subnet?: string[] | undefined;
  yes?: boolean | undefined;
  /** The sidecar only: it prints the CA facts itself. */
  quiet?: boolean | undefined;
};

const INIT_OPTIONS = {
  subnet: { type: 'string', multiple: true },
  yes: { type: 'boolean' }
} as const;

export async function init(ctx: Context, args: string[]): Promise<number> {
  const { values } = usage(() => parseArgs({ args, options: INIT_OPTIONS, strict: true }));
  return material(ctx, values);
}

/**
 * The sidecar's first start: make whatever is missing and, on a volume without state.json,
 * record the transport: HTTPS, or plain HTTP under PIPULSE_TLS=off (so removing that setting
 * later never flips it by itself). A failure leaves no state.json: the server refuses rather
 * than serve something half made.
 */
export async function firstStart(ctx: Context): Promise<number> {
  if (tlsOff(ctx.env)) {
    ctx.out('PIPULSE_TLS=off: plain HTTP; no CA made');
    if (readState(ctx.layout) === undefined) {
      ensureTlsDirs(ctx.layout, ctx.hook);
      writeState(ctx.layout, 'legacy-http', ctx.hook);
    }
    return 0;
  }
  const fresh = readState(ctx.layout) === undefined;
  const code = await material(ctx, { yes: true, quiet: true });
  if (code !== 0 || !fresh) return code;
  ensureTlsDirs(ctx.layout, ctx.hook); // an operator certificate leaves material() before any folder exists
  writeState(ctx.layout, 'https', ctx.hook);
  return 0;
}

async function material(ctx: Context, values: InitValues): Promise<number> {
  const layout = ctx.layout;
  if (operatorConfigured(ctx.env)) {
    ctx.out(
      'operator certificate in use (PIPULSE_TLS_CERT/PIPULSE_TLS_KEY); managed CA not created'
    );
    return 0;
  }
  recover(layout, ctx.hook);
  const subnets = values.subnet ?? subnetsSetting(ctx.env);
  ensureTlsDirs(layout, ctx.hook);
  prepareWork(layout, ctx.hook);
  try {
    const check = checkCa(paths(layout).caDir, priv(layout));
    if (check.kind === 'partial') {
      ctx.err(`the CA is incomplete: ${check.problem}`);
      ctx.err(`to recover: ${recoveryHint(layout, check.problem)}`);
      return 1;
    }
    if (check.kind === 'none') {
      let built;
      try {
        built = buildConstraints({
          hostname: ctx.hostname(),
          names: namesSetting(ctx.env),
          subnets
        });
      } catch (error) {
        const message = (error as Error).message;
        ctx.err(`not creating a CA: ${message}`);
        if (message.includes('is not a valid host name')) {
          ctx.err(
            'the host name comes from PIPULSE_HOSTNAME, else from the system (letters, digits and hyphens only); set PIPULSE_HOSTNAME in pipulse.env to a valid name, and fix PIPULSE_TLS_NAMES if it lists the bad one'
          );
        }
        return 1;
      }
      const { constraints, warnings } = built;
      for (const warning of warnings) ctx.err(`warning: ${warning}`);
      for (const subnet of constraints.subnets) {
        const warning = subnetWarning(subnet, ctx.interfaces());
        if (warning) ctx.err(`warning: ${warning}`);
      }
      if (constraints.subnets.length > 0) {
        // printCa shows the same text once the CA exists, so a consented, non-quiet run needs it once.
        if (!(values.yes && !values.quiet))
          for (const line of consequenceText(constraints)) ctx.out(line);
        if (!(await confirm(ctx, values.yes, 'Create this CA?'))) {
          ctx.err('nothing changed');
          return 1;
        }
      }
      await opensslVersion(ctx.openssl); // a missing or non-conforming openssl says so by name
      const gate = await issuanceClock(ctx, { lenient: true, waitMs: CLOCK_WAIT_MS });
      if (!gate.ok) {
        ctx.err(`not issuing: ${gate.reason}`);
        return 1;
      }
      let outside: string[] = [];
      await runTransaction(layout, {
        kind: 'init',
        now: ctx.now(),
        hook: ctx.hook,
        stage: async (dirs) => {
          ({ outside } = await stageNewCa(ctx, dirs, constraints, listBackups(layout)));
        },
        validate: (dirs) => {
          validateStage(dirs, pub(layout), priv(layout));
        }
      });
      reportOutside(ctx, outside);
      if (!values.quiet) printCa(ctx);
      return 0;
    }

    const ca = check.ca;
    if (values.subnet) {
      const wanted = values.subnet
        .map((subnet) => checkSubnet(subnet).text)
        .sort()
        .join(',');
      if (wanted !== [...ca.constraints.subnets].sort().join(',')) {
        ctx.err(
          `warning: the CA already exists with IP scope [${ca.constraints.subnets.join(', ') || 'none'}]; init never replaces a CA. To change the scope: ${sidecarTls('new-ca --subnet …')}`
        );
      }
    }
    for (const file of repairPublic(ctx, ca)) ctx.out(`repaired ${file}`);
    const leaf = checkLeaf(paths(layout).bundle, ca, pub(layout));
    if (leaf.kind === 'ok' && leaf.notAfter > ctx.now() && leaf.notBefore <= ctx.now()) {
      ctx.out(
        `the CA and certificate are in place (the certificate is valid until ${isoDate(leaf.notAfter)}); nothing to do`
      );
      return 0;
    }
    if (leaf.kind === 'ok')
      ctx.err(
        leaf.notAfter <= ctx.now()
          ? `replacing the certificate: it expired on ${isoDate(leaf.notAfter)}`
          : `replacing the certificate: it is dated in the future (from ${isoDate(leaf.notBefore)})`
      );
    if (leaf.kind === 'refused') ctx.err(`replacing the certificate: ${leaf.problem}`);
    await opensslVersion(ctx.openssl);
    const gate = await issuanceClock(ctx, { lenient: true, waitMs: CLOCK_WAIT_MS });
    if (!gate.ok) {
      ctx.err(`not issuing: ${gate.reason}`);
      return 1;
    }
    const made = await makeLeaf(ctx, ca);
    writeLeaf(layout.tlsDir, layout, made.issued, ctx.hook);
    reportOutside(ctx, made.outside);
    ctx.out(`issued a certificate: SHA-256 ${made.issued.fingerprint}`);
    return 0;
  } finally {
    removeTree(paths(layout).work);
  }
}
