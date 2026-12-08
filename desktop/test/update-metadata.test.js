'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const yaml = require('js-yaml');
const { Arch, Platform } = require('electron-builder');
const { CancellationToken } = require('builder-util-runtime');
const { PublishManager } = require('app-builder-lib/out/publish/PublishManager');
const { createBlockmap } = require('app-builder-lib/out/targets/differentialUpdateInfoBuilder');
const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider');
const { NsisUpdater } = require('electron-updater/out/NsisUpdater');
const { writePrereleaseMetadata } = require('../build/windows-update-metadata');
const pkg = require('../package.json');
const semver = createRequire(require.resolve('electron-updater/package.json'))('semver');

async function generateWithBuilder(t, version) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'release-metadata-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const resources = path.join(dir, 'resources');
  await fs.mkdir(resources);
  const appInfo = { version, updaterCacheDirName: 'douyin-barrage-mini-desktop-updater' };
  const platformPackager = {
    appInfo, config: pkg.build, info: { metadata: pkg }, platform: Platform.WINDOWS,
    platformSpecificBuildOptions: pkg.build.win,
    expandMacro: (value) => value, getResource: async () => null, getResourcesDir: () => resources,
    isForceCodeSigningVerification: true,
    signingManager: { value: Promise.resolve({ computedPublisherName: { value: Promise.resolve(undefined) } }) },
  };
  let afterPack;
  let onArtifact;
  const manager = new PublishManager({
    cancellationToken: new CancellationToken(),
    appInfo, config: pkg.build,
    onAfterPack: (listener) => { afterPack = listener; },
    onArtifactCreated: (listener) => { onArtifact = listener; },
    emitArtifactCreated: async () => {},
  }, { publish: 'never' });
  assert.equal(manager.isPublish, false);
  const target = { name: 'nsis', outDir: dir, options: pkg.build.nsis };
  await afterPack({ packager: platformPackager, electronPlatformName: 'win32', targets: [target], arch: Arch.x64 });
  const appConfig = yaml.load(await fs.readFile(path.join(resources, 'app-update.yml'), 'utf8'));

  const filename = 'DouyinBarrageMini-' + version + '-win-x64.exe';
  const bytes = Buffer.from('unsigned NSIS installer fixture for ' + version);
  const file = path.join(dir, filename);
  await fs.writeFile(file, bytes);
  platformPackager.info.emitArtifactBuildCompleted = onArtifact;
  const updateInfo = await createBlockmap(file, target, platformPackager, filename);
  assert.ok((await fs.stat(file + '.blockmap')).size > 0);
  await onArtifact({ file, target, arch: Arch.x64, packager: platformPackager, updateInfo, isWriteUpdateInfo: true });
  await manager.awaitTasks();
  const beforeAlias = (await fs.readdir(dir)).filter((name) => name.endsWith('.yml'));
  assert.deepEqual(beforeAlias, ['latest.yml']);
  const meta = yaml.load(await fs.readFile(path.join(dir, 'latest.yml'), 'utf8'));
  assert.equal(meta.version, version);
  assert.equal(meta.files[0].url, filename);
  assert.equal(meta.files[0].sha512, createHash('sha512').update(bytes).digest('base64'));

  await writePrereleaseMetadata(dir, version);
  return { dir, appConfig, file, filename };
}

test('builder emits unsigned latest-channel metadata and provides the GitHub prerelease aliases', async (t) => {
  const beta3 = await generateWithBuilder(t, '0.1.0-beta.3');
  const { updaterCacheDirName, ...feed } = beta3.appConfig;
  assert.deepEqual(feed, pkg.build.publish);
  assert.ok(updaterCacheDirName);
  assert.equal(pkg.build.win.publisherName, undefined);
  assert.deepEqual(await fs.readFile(path.join(beta3.dir, 'beta.yml')),
    await fs.readFile(path.join(beta3.dir, 'latest.yml')));

  const signatureCheck = t.mock.fn(async () => null);
  const verify = (config) => NsisUpdater.prototype.verifySignature.call({
    configOnDisk: { value: Promise.resolve(config) },
    _verifyUpdateCodeSignature: signatureCheck,
  }, beta3.file);
  assert.equal(await verify(beta3.appConfig), null);
  assert.equal(signatureCheck.mock.callCount(), 0);
  await verify({ ...beta3.appConfig, publisherName: 'Example Publisher' });
  assert.deepEqual(signatureCheck.mock.calls[0].arguments, [['Example Publisher'], beta3.file]);
});

for (const { target, channel } of [
  { target: '0.1.0-beta.4', channel: 'beta' },
  { target: '0.1.0', channel: 'latest' },
]) {
  test('GitHubProvider selects ' + channel + '.yml directly when updating beta.3 to ' + target, async (t) => {
    const config = await generateWithBuilder(t, target);
    const requests = [];
    const releasePath = '/muli00/douyin-barrage-mini/releases';
    const tags = ['v0.1.1-alpha.1', 'v' + target, 'v0.1.0-beta.3'];
    const executor = {
      async request(options) {
        requests.push(options.path);
        if (options.path === releasePath + '.atom') {
          return '<feed>' + tags.map((tag) => '<entry><title>' + tag +
            '</title><link href="https://github.com' + releasePath + '/tag/' + tag + '" /></entry>').join('') + '</feed>';
        }
        return fs.readFile(path.join(config.dir, path.basename(options.path)), 'utf8');
      },
    };
    const provider = new GitHubProvider(config.appConfig, {
      currentVersion: semver.parse('0.1.0-beta.3'), allowPrerelease: true, channel: null,
    }, { platform: 'win32', executor });
    const update = await provider.getLatestVersion();
    assert.equal(update.version, target);
    assert.equal(update.tag, 'v' + target);
    assert.deepEqual(requests, [
      releasePath + '.atom', releasePath + '/download/v' + target + '/' + channel + '.yml',
    ]);
    const [{ url }] = provider.resolveFiles(update);
    assert.equal(url.pathname, releasePath + '/download/v' + target + '/' + config.filename);
    const [previous, next] = provider.getBlockMapFiles(url, '0.1.0-beta.3', target);
    assert.equal(previous.pathname, releasePath + '/download/v0.1.0-beta.3/DouyinBarrageMini-0.1.0-beta.3-win-x64.exe.blockmap');
    assert.equal(next.pathname, url.pathname + '.blockmap');
  });
}
