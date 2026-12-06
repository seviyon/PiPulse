import { chmodSync, cpSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers.js';

/** Every path under `root` (relative), directories before what they hold. */
function walk(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, rel))) {
    const path = join(rel, name);
    out.push(path);
    if (lstatSync(join(root, path)).isDirectory()) out.push(...walk(root, path));
  }
  return out;
}

export type Snapshot = {
  /**
   * Replace what is in `dir` with a copy of the snapshot (bytes, modes, mtimes); `dir` keeps its own path.
   * With `clear: false` only the snapshot's own top-level entries are replaced, so a test can put a second
   * snapshot next to the first.
   */
  restore(dir: string, options?: { clear?: boolean }): void;
  dispose(): void;
};

/**
 * Build a starting state once (in `beforeAll`) and copy it into each test's own folder, so a test that
 * only needs "an initialised CA" does not pay for four openssl runs and a few dozen fsyncs again.
 *
 * `build` runs in a folder of its own. The snapshot refuses to exist if any file names that folder (a state
 * that remembers its absolute path could not be copied), and every restore checks that each copied path
 * kept the mode of the original, so the 0600/0700/setgid layout the tests depend on survives.
 */
export async function takeSnapshot(build: (dir: string) => Promise<void>): Promise<Snapshot> {
  const source = tempDir();
  await build(source);
  const paths = walk(source);
  for (const path of paths) {
    const full = join(source, path);
    if (!lstatSync(full).isDirectory() && readFileSync(full).includes(source))
      throw new Error(`snapshot: ${path} holds the folder's own path, so a copy would be wrong`);
  }
  const modes = new Map(paths.map((path) => [path, statSync(join(source, path)).mode]));
  const rootMode = statSync(source).mode;
  return {
    restore(dir, { clear = true } = {}) {
      for (const name of clear ? readdirSync(dir) : readdirSync(source))
        rmSync(join(dir, name), { recursive: true, force: true });
      for (const name of readdirSync(source))
        cpSync(join(source, name), join(dir, name), {
          recursive: true,
          preserveTimestamps: true
        });
      // cpSync makes directories with the umask, not the source's mode: put each mode back.
      if (clear) chmodSync(dir, rootMode & 0o7777);
      for (const [path, mode] of modes) chmodSync(join(dir, path), mode & 0o7777);
      for (const [path, mode] of modes) {
        const got = statSync(join(dir, path)).mode;
        if (got !== mode)
          throw new Error(
            `snapshot: ${path} has mode ${got.toString(8)}, wanted ${mode.toString(8)}`
          );
      }
    },
    dispose() {
      rmSync(source, { recursive: true, force: true });
    }
  };
}
