// Whether this module is the script Node was asked to run. Node gives the module its real path but leaves argv[1] as
// typed, so comparing them directly fails when macbuild is reached through a symlink, and the script does nothing.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function isMain(url) {
  try { return Boolean(process.argv[1]) && url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
