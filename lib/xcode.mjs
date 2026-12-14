// Native Xcode apps: no eas.json. macbuild builds them with xcodebuild.
//   node lib/xcode.mjs kind DIR
//   node lib/xcode.mjs inspect DIR
//   node lib/xcode.mjs fingerprint DIR
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const SKIP_DIR = new Set(['Pods', 'build', 'DerivedData', '.build', 'node_modules', '.git', 'Carthage', 'vendor']);
const HASH_EXT = new Set(['.swift', '.m', '.mm', '.h', '.c', '.cpp', '.metal', '.plist', '.xcconfig', '.entitlements', '.pbxproj', '.yml', '.yaml', '.json']);

export const XCODE_PROFILES = [
  { name: 'development', distribution: 'internal', developmentClient: false, channel: '', environment: '', ios: { artifact: 'ipa', simulator: false }, android: { artifact: 'apk', simulator: false } },
  { name: 'simulator', distribution: 'internal', developmentClient: false, channel: '', environment: '', ios: { artifact: 'tar.gz', simulator: true }, android: { artifact: 'apk', simulator: false } },
  { name: 'production', distribution: 'store', developmentClient: false, channel: '', environment: '', ios: { artifact: 'ipa', simulator: false }, android: { artifact: 'apk', simulator: false } },
];

function entries(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

function yamlName(file) {
  try { return readFileSync(file, 'utf8').match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? ''; } catch { return ''; }
}

export function xcodeProject(dir) {
  if (!dir || !existsSync(dir)) return null;
  const names = entries(dir);
  const workspace = names.find((name) => name.endsWith('.xcworkspace') && name !== 'project.xcworkspace');
  const project = names.find((name) => name.endsWith('.xcodeproj'));
  if (workspace) return { kind: 'workspace', path: join(dir, workspace), name: workspace.replace(/\.xcworkspace$/, '') };
  if (project) return { kind: 'project', path: join(dir, project), name: project.replace(/\.xcodeproj$/, '') };
  if (names.includes('project.yml')) {
    const name = yamlName(join(dir, 'project.yml')) || basename(dir);
    return { kind: 'xcodegen', path: join(dir, 'project.yml'), name, generated: join(dir, `${name}.xcodeproj`) };
  }
  return null;
}

export function isXcodeApp(dir) {
  if (!dir || existsSync(join(dir, 'eas.json'))) return false;
  return Boolean(xcodeProject(dir));
}

function schemeOf(found) {
  const root = found.kind === 'xcodegen' ? found.generated : found.path;
  const dir = join(root, 'xcshareddata/xcschemes');
  const names = entries(dir).filter((name) => name.endsWith('.xcscheme')).map((name) => name.replace(/\.xcscheme$/, ''));
  return names.find((name) => name === found.name) || names[0] || found.name;
}

function bundleIdOf(dir) {
  for (const name of ['Local.xcconfig', 'Config.xcconfig', 'Release.xcconfig', 'Debug.xcconfig']) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    const match = text.match(/^\s*(?:PRODUCT_BUNDLE_IDENTIFIER|[\w]*BUNDLE_ID)\s*=\s*(\S+)/m);
    if (match?.[1] && !match[1].includes('$(')) return match[1];
  }
  const found = xcodeProject(dir);
  const pbx = found?.kind === 'project' ? join(found.path, 'project.pbxproj') : found?.kind === 'xcodegen' && existsSync(found.generated) ? join(found.generated, 'project.pbxproj') : '';
  if (pbx && existsSync(pbx)) {
    const match = readFileSync(pbx, 'utf8').match(/PRODUCT_BUNDLE_IDENTIFIER = ([^;]+);/);
    const value = match?.[1]?.trim().replace(/^"/, '').replace(/"$/, '');
    if (value && !value.includes('$(')) return value;
  }
  return '';
}

export function inspectXcode(dir) {
  const found = xcodeProject(dir);
  if (!found) return null;
  const projectPath = found.kind === 'xcodegen' ? (existsSync(found.generated) ? found.generated : found.path) : found.path;
  return {
    kind: 'xcode',
    framework: 'xcode',
    title: found.name,
    projectKind: found.kind,
    flag: found.kind === 'workspace' ? '-workspace' : '-project',
    project: found.kind === 'workspace' || found.kind === 'project' ? found.path : (existsSync(found.generated) ? found.generated : ''),
    generate: found.kind === 'xcodegen' ? found.path : '',
    scheme: schemeOf(found),
    bundleId: bundleIdOf(dir),
    platforms: ['ios'],
  };
}

function walkFiles(dir, files, depth = 0) {
  if (depth > 8) return;
  for (const name of entries(dir)) {
    if (name.startsWith('.') || SKIP_DIR.has(name)) continue;
    const path = join(dir, name);
    let stat;
    try { stat = statSync(path); } catch { continue; }
    if (stat.isDirectory()) {
      if (name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace')) {
        const pbx = join(path, 'project.pbxproj');
        if (existsSync(pbx)) files.push(pbx);
        continue;
      }
      walkFiles(path, files, depth + 1);
    } else if (HASH_EXT.has(extname(name)) || name === 'project.yml' || name === 'Package.resolved') {
      files.push(path);
    }
  }
}

export function fingerprintXcode(dir) {
  const files = [];
  walkFiles(dir, files);
  files.sort();
  const hash = createHash('sha1');
  for (const file of files) {
    try {
      const stat = statSync(file);
      hash.update(`${file}\0${stat.size}\0${Math.floor(stat.mtimeMs)}\n`);
    } catch { /* skip a file that vanished while hashing */ }
  }
  return hash.digest('hex');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, dir] = process.argv.slice(2);
  const target = dir || process.cwd();
  if (command === 'kind') {
    process.stdout.write(`${isXcodeApp(target) ? 'xcode' : 'none'}\n`);
  } else if (command === 'inspect') {
    const info = inspectXcode(target);
    if (!info) process.exit(1);
    for (const [key, value] of Object.entries(info)) process.stdout.write(`${key}=${value}\n`);
  } else if (command === 'fingerprint') {
    if (!isXcodeApp(target)) process.exit(1);
    process.stdout.write(`${fingerprintXcode(target)}\n`);
  } else {
    process.stderr.write('usage: node lib/xcode.mjs kind|inspect|fingerprint DIR\n');
    process.exit(2);
  }
}
