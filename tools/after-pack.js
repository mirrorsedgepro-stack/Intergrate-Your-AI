// electron-builder afterPack hook.
//
// 1. Native files for other systems are removed from the package (node-pty ships Windows and macOS binaries side by
//    side; a Windows installer has no use for macOS programs, and the reverse).
// 2. A macOS app must carry at least an ad-hoc signature to start on Apple Silicon, and setting the Electron fuses
//    invalidates the one Electron ships with. When no Developer ID is configured (mac.identity is null) the fuses
//    are set here first, then the app is signed ad hoc: `codesign` on a Mac, `rcodesign` (apple-codesign) when
//    cross-building on Linux. electron-builder sets the same fuses again afterwards, which changes no byte.
//    A build signed with a real identity is left to electron-builder.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ARCH = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
const has = (cmd) => { try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } };

function find(dir, name, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name === name) out.push(p); else find(p, name, out); }
  }
  return out;
}

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName; // win32 | darwin | linux
  const arch = ARCH[context.arch] || String(context.arch);

  for (const dir of find(context.appOutDir, 'prebuilds')) {
    if (!/node-pty/.test(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const keep = arch === 'universal' ? name.startsWith(`${platform}-`) : name === `${platform}-${arch}`;
      if (!keep) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    }
  }

  if (platform !== 'darwin') return;
  if ((context.packager.platformSpecificBuildOptions || {}).identity !== null) return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const fuses = context.packager.config.electronFuses;
  if (fuses) await context.packager.addElectronFuses(context, await context.packager.generateFuseConfig(fuses));
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  } else if (has('rcodesign')) {
    execFileSync('rcodesign', ['sign', app], { stdio: ['ignore', 'ignore', 'pipe'] });
  } else {
    console.warn(`  ! ${path.basename(app)} is not signed, not even ad hoc (no rcodesign here): it will not start on Apple Silicon`);
    return;
  }
  console.log(`  • ad-hoc signed   ${path.basename(app)} (${arch})`);
};
