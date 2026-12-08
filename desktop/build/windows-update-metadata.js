'use strict';

const { copyFile, stat } = require('node:fs/promises');
const path = require('node:path');
const { version, build } = require('../package.json');

async function writePrereleaseMetadata(dist, appVersion) {
  const manifest = path.join(dist, 'latest.yml');
  if ((await stat(manifest)).size === 0) throw new Error('Windows latest.yml is empty');

  const channel = /^\d+\.\d+\.\d+-([0-9A-Za-z-]+)(?:[.+]|$)/.exec(appVersion)?.[1];
  // GitHubProvider requests the tag's prerelease channel first, even with latest in app-update.yml.
  if (channel && channel !== 'latest') await copyFile(manifest, path.join(dist, channel + '.yml'));
}

if (require.main === module) {
  writePrereleaseMetadata(path.resolve(__dirname, '..', build.directories.output), version).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { writePrereleaseMetadata };
