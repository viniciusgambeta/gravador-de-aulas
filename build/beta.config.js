// Side-by-side test build: its own name, install folder, settings, temp files
// and Start menu entry, so it can be tried while the installed app is in use.
// On first run it copies the installed app's settings (see importStableSettings).
//   npm run dist:beta
const base = require('../package.json').build;

module.exports = {
  ...base,
  appId: 'com.agenciadebolso.gravadordeaulas.beta',
  productName: 'Gravador de Aulas Beta',
  extraMetadata: { productName: 'Gravador de Aulas Beta', channel: 'beta' },
  nsis: {
    ...base.nsis,
    shortcutName: 'Gravador de Aulas Beta',
    artifactName: 'Gravador-de-Aulas-Beta-Setup-${version}.exe',
  },
};
