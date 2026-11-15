// Side-by-side test build: its own name, install folder, settings, temp files
// and Start menu entry, so it can be tried while the installed app is in use.
// On first run it starts from the installed app's settings (see adoptEarlierData).
//   npm run dist:beta
const base = require('../package.json').build;

module.exports = {
  ...base,
  appId: 'com.agenciadebolso.honk.beta',
  productName: 'Honk! Beta',
  executableName: 'Honk Beta',
  extraMetadata: { productName: 'Honk! Beta', channel: 'beta' },
  nsis: {
    ...base.nsis,
    shortcutName: 'Honk! Beta',
    uninstallDisplayName: 'Honk! Beta',
    artifactName: 'Honk-Beta-Setup-${version}.exe',
  },
};
