'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appPath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  console.log(`Ad-hoc signing ${appPath} with bound Info.plist for macOS Local Network permission...`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--identifier', 'com.landrop.desktop', appPath], {
    stdio: 'inherit',
  });
};
