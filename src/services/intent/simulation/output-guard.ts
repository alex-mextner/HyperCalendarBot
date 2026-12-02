// The coverage harness writes per-case results that stay private. Its output directory must be the
// repository's ignored `logs/` tree or a path outside the repository; anything else is refused so a
// run can never drop private results into tracked directories such as docs/ or test/. Symlinks are
// resolved first, so a link under logs/ or outside the repository cannot point back into it; a
// dangling link, whose destination cannot be resolved yet, is refused.
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function refuse(target: string, root: string): never {
  throw new Error(
    `Refusing output directory ${target}: private results go under ${join(root, 'logs')} or outside ${root}`,
  );
}

export function assertPrivateOutputDir(dir: string, repoRoot: string): string {
  const root = realpathSync(resolve(repoRoot));
  // The nearest path component that exists as an entry (lstat: a dangling link exists here),
  // resolved through every symlink; the components below it are appended as given.
  const missing: string[] = [];
  let existing = resolve(dir);
  while (lstatSync(existing, { throwIfNoEntry: false }) === undefined && dirname(existing) !== existing) {
    missing.unshift(basename(existing));
    existing = dirname(existing);
  }
  let real: string;
  try {
    real = realpathSync(existing);
  } catch {
    refuse(resolve(dir), root);
  }
  const target = join(real, ...missing);
  const inside = relative(root, target);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return target;
  if (inside === 'logs' || inside.startsWith(`logs${sep}`)) return target;
  refuse(target, root);
}
