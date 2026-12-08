// Runs after electron-builder puts the app together, before the installer is made.
//
// macOS only, and only when there is no Apple certificate to sign with: the app
// is signed "ad hoc" (a signature with no identity behind it). A Mac with an
// Apple chip refuses to start an app with no signature at all; with this one it
// starts, after the person allows it once in the system's privacy settings.
// ffmpeg travels outside the app's archive and gets its own signature first.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK || process.env.CSC_NAME) return; // a real certificate: electron-builder signs
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const ffmpeg = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'ffmpeg-static', 'ffmpeg');
  if (fs.existsSync(ffmpeg)) {
    fs.chmodSync(ffmpeg, 0o755);
    execFileSync('codesign', ['--force', '--sign', '-', ffmpeg], { stdio: 'inherit' });
  }
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  console.log(`  • signed ad hoc (no Apple certificate)  app=${app} ffmpeg=${fs.existsSync(ffmpeg)}`);
};
