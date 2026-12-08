const assert = require('assert');
const Module = require('module');

const originalLoad = Module._load;
Module._load = function mockObsidian(request, parent, isMain) {
  if (request === 'obsidian') {
    return {
      Modal: class Modal {},
      Notice: class Notice { constructor() {} },
      Plugin: class Plugin {},
      PluginSettingTab: class PluginSettingTab {},
      Setting: class Setting {},
      requestUrl: async () => ({}),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const PluginClass = require('../obsidian-plugin/wechat-inbox-sync/main');
Module._load = originalLoad;

const helpers = PluginClass.__test;

// The SenseVoice wrapper replaces transcribe.ps1. It must be recognized as a
// current script instead of being treated as an outdated whisper script.
assert.deepStrictEqual(
  helpers.getLocalAsrScriptVersionStatus('C:\\root\\transcribe.ps1', {
    existsSync: () => true,
    readFileSync: () => '$SenseVoiceEngineVersion = "sensevoice-native-v1"\nparam()\n',
  }),
  {
    scriptVersion: 'sensevoice-native-v1',
    scriptOutdated: false,
  },
);

assert.deepStrictEqual(
  helpers.getLocalAsrScriptVersionStatus('/Users/demo/.wechat-inbox-local-asr/transcribe.sh', {
    existsSync: () => true,
    readFileSync: () => 'SENSEVOICE_ENGINE_VERSION="sensevoice-native-v1"\n#!/bin/bash\n',
  }),
  {
    scriptVersion: 'sensevoice-native-v1',
    scriptOutdated: false,
  },
);

const macFiles = [
  '/Users/demo/.wechat-inbox-local-asr/transcribe.sh',
  '/Users/demo/.wechat-inbox-local-asr/whisper/whisper-cli',
  '/Users/demo/.wechat-inbox-local-asr/ffmpeg/ffmpeg',
  '/Users/demo/.wechat-inbox-local-asr/models/ggml-small.bin',
];
const oldMacInstall = helpers.getLocalAsrInstallStatus(
  '/Users/demo/.wechat-inbox-local-asr',
  (filePath) => macFiles.includes(filePath),
  'darwin',
);
assert.strictEqual(oldMacInstall.ready, true);
assert.strictEqual(oldMacInstall.senseVoiceReady, false);
assert.strictEqual(oldMacInstall.upgradeRecommended, true);

const newMacInstall = helpers.getLocalAsrInstallStatus(
  '/Users/demo/.wechat-inbox-local-asr',
  (filePath) => macFiles.includes(filePath)
    || filePath === '/Users/demo/.wechat-inbox-local-asr/sensevoice-native/bin/sherpa-onnx-vad-with-offline-asr'
    || filePath === '/Users/demo/.wechat-inbox-local-asr/sensevoice-native/models/sensevoice/model.int8.onnx'
    || filePath === '/Users/demo/.wechat-inbox-local-asr/sensevoice-native/models/sensevoice/tokens.txt'
    || filePath === '/Users/demo/.wechat-inbox-local-asr/sensevoice-native/models/silero_vad.onnx',
  'darwin',
);
assert.strictEqual(newMacInstall.senseVoiceReady, true);
assert.strictEqual(newMacInstall.upgradeRecommended, false);

const windowsFiles = [
  'C:\\root\\transcribe.ps1',
  'C:\\root\\whisper\\whisper-cli.exe',
  'C:\\root\\ffmpeg\\ffmpeg.exe',
  'C:\\root\\models\\ggml-small.bin',
];
const oldWindowsInstall = helpers.getLocalAsrInstallStatus(
  'C:\\root',
  (filePath) => windowsFiles.includes(filePath),
  'win32',
);
assert.strictEqual(oldWindowsInstall.ready, true);
assert.strictEqual(oldWindowsInstall.senseVoiceReady, false);
assert.strictEqual(oldWindowsInstall.upgradeRecommended, true);

const newWindowsInstall = helpers.getLocalAsrInstallStatus(
  'C:\\root',
  (filePath) => windowsFiles.includes(filePath)
    || filePath === 'C:\\root\\sensevoice-native\\bin\\sherpa-onnx-vad-with-offline-asr.exe'
    || filePath === 'C:\\root\\sensevoice-native\\models\\sensevoice\\model.int8.onnx'
    || filePath === 'C:\\root\\sensevoice-native\\models\\sensevoice\\tokens.txt'
    || filePath === 'C:\\root\\sensevoice-native\\models\\silero_vad.onnx',
  'win32',
);
assert.strictEqual(newWindowsInstall.senseVoiceReady, true);
assert.strictEqual(newWindowsInstall.upgradeRecommended, false);

// A SenseVoice-only upgrade must stay on the light path: it is required, but
// it must not force a full whisper component reinstall.
const senseVoiceOnlyPlan = helpers.buildLocalComponentRefreshPlan({
  asrStatus: {
    ready: true,
    senseVoiceReady: false,
    scriptUpgradeRecommended: false,
    upgradeRecommended: true,
  },
  ocrStatus: { ready: true },
}, { includeOptionalUpdates: true });
assert.strictEqual(senseVoiceOnlyPlan.requireAsr, true);
assert.strictEqual(senseVoiceOnlyPlan.forceAsr, false);
assert.deepStrictEqual(senseVoiceOnlyPlan.updateComponents, ['音视频转写']);

const legacyScriptPlan = helpers.buildLocalComponentRefreshPlan({
  asrStatus: {
    ready: true,
    senseVoiceReady: true,
    scriptUpgradeRecommended: true,
    upgradeRecommended: true,
  },
  ocrStatus: { ready: true },
}, { includeOptionalUpdates: true });
assert.strictEqual(legacyScriptPlan.forceAsr, true);

function createUpgradePlugin(installResult) {
  const plugin = new PluginClass();
  const calls = { saved: [], events: [], install: [] };
  plugin.settings = {
    ...(plugin.settings || {}),
    localAsrPlatform: 'win32',
    localAsrInstallMode: 'default',
  };
  plugin.ensureLocalTranscriptionAccess = async () => {};
  plugin.getConfiguredLocalAsrPlatform = () => 'win32';
  plugin.getConfiguredLocalAsrInstallRoot = () => 'C:\\root';
  plugin.getLocalAsrInstallStatus = () => ({
    ready: true,
    senseVoiceReady: false,
    installRoot: 'C:\\root',
  });
  plugin.assertLocalComponentNotBlockedBySmartAppControl = async () => {
    calls.smartAppControlChecked = true;
  };
  plugin.getAuthorizedLocalComponentManifest = async () => ({
    assets: [{ id: 'sensevoice-native', downloadUrl: 'https://cdn.example/sensevoice.zip', sha256: 'abc' }],
  });
  plugin.installSenseVoiceNative = async (installRoot, options) => {
    calls.install.push({ installRoot, options });
    return installResult;
  };
  plugin.saveSettings = async (settings) => {
    calls.saved.push(settings);
  };
  plugin.localAsrTelemetry = {
    track: (event, payload) => calls.events.push({ event, payload }),
  };
  return { plugin, calls };
}

(async () => {
  {
    const { plugin, calls } = createUpgradePlugin({ success: true, stdout: 'SENSEVOICE_INSTALL_OK' });
    const result = await plugin.doInstallLocalAsr({});
    assert.strictEqual(result.reason, 'sensevoice-upgrade');
    assert.strictEqual(result.skipped, false);
    assert.strictEqual(calls.smartAppControlChecked, true);
    assert.strictEqual(calls.install.length, 1);
    assert.strictEqual(calls.install[0].installRoot, 'C:\\root');
    assert.strictEqual(calls.install[0].options.asset.downloadUrl, 'https://cdn.example/sensevoice.zip');
    assert.strictEqual(calls.saved.length, 1);
    assert.strictEqual(calls.saved[0].aiProvider, 'local');
    assert.deepStrictEqual(calls.events.map((entry) => entry.event), ['engine_selected']);
  }

  {
    const { plugin, calls } = createUpgradePlugin({
      success: false,
      error: Object.assign(new Error('download failed'), { code: 'SENSEVOICE_DOWNLOAD_FAILED' }),
    });
    const result = await plugin.doInstallLocalAsr({});
    assert.strictEqual(result.reason, 'sensevoice-upgrade');
    assert.strictEqual(result.skipped, true);
    assert.strictEqual(calls.saved.length, 0);
    assert.deepStrictEqual(calls.events, [{
      event: 'install_failed',
      payload: {
        engine: 'sensevoice',
        stage: 'download',
        code: 'SENSEVOICE_DOWNLOAD_FAILED',
      },
    }]);
  }

  {
    const { plugin, calls } = createUpgradePlugin({ success: true, stdout: 'SENSEVOICE_INSTALL_OK' });
    plugin.settings = { ...plugin.settings, localAsrPlatform: 'win32' };
    plugin.getLocalAsrInstallStatus = () => ({
      ready: true,
      senseVoiceReady: true,
      installRoot: 'C:\\root',
    });
    const result = await plugin.doInstallLocalAsr({});
    assert.strictEqual(result.reason, 'already-ready');
    assert.strictEqual(calls.install.length, 0);
  }

  {
    // macOS installer runs through /bin/bash and receives the authorized zip.
    const childProcess = require('child_process');
    const originalExecFile = childProcess.execFile;
    const invocations = [];
    childProcess.execFile = (file, args, options, callback) => {
      invocations.push({ file, args, options });
      callback(null, 'SENSEVOICE_INSTALL_OK\n', '');
    };
    try {
      const plugin = new PluginClass();
      plugin.settings = {};
      plugin.getConfiguredLocalAsrPlatform = () => 'darwin';
      plugin.getPluginBaseDir = () => require('path').join(__dirname, '..', 'obsidian-plugin', 'wechat-inbox-sync');
      const result = await plugin.installSenseVoiceNative('/Users/demo/.wechat-inbox-local-asr', {
        asset: { downloadUrl: 'https://cdn.example/sensevoice-native-macos.zip', sha256: 'a'.repeat(64) },
      });
      assert.strictEqual(result.success, true);
      assert.strictEqual(invocations.length, 1);
      assert.strictEqual(invocations[0].file, '/bin/bash');
      assert.ok(invocations[0].args[0].endsWith('install-sensevoice-native.sh'));
      assert.ok(invocations[0].args.includes('--install-root'));
      assert.ok(invocations[0].args.includes('/Users/demo/.wechat-inbox-local-asr'));
      assert.ok(invocations[0].args.includes('--zip-url'));
      assert.ok(invocations[0].args.includes('https://cdn.example/sensevoice-native-macos.zip'));
      assert.ok(invocations[0].args.includes('--zip-sha256'));
    } finally {
      childProcess.execFile = originalExecFile;
    }
  }

  console.log('SenseVoice upgrade branch tests passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
