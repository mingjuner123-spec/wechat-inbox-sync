'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const bindingRecoveryUtils = require('../obsidian-plugin/wechat-inbox-sync/src/binding-recovery-utils.js');

// Pure helpers: device state path stays outside the vault and is scoped per vault.
const devicePath = bindingRecoveryUtils.getDeviceBindingStatePath({
  homeDir: '/home/user',
  vaultPath: '/vaults/Notes',
  platform: 'linux',
});
assert.ok(devicePath.startsWith(path.join('/home/user', '.wechat-inbox-sync')));
assert.ok(!devicePath.includes('Notes'));
assert.strictEqual(
  devicePath,
  bindingRecoveryUtils.getDeviceBindingStatePath({
    homeDir: '/home/user',
    vaultPath: '/vaults/Notes/',
    platform: 'linux',
  }),
);
assert.notStrictEqual(
  devicePath,
  bindingRecoveryUtils.getDeviceBindingStatePath({
    homeDir: '/home/user',
    vaultPath: '/vaults/Other',
    platform: 'linux',
  }),
);
assert.strictEqual(
  bindingRecoveryUtils.getDeviceBindingStatePath({
    homeDir: '/home/user',
    vaultPath: '',
    platform: 'linux',
  }),
  '',
);
assert.strictEqual(
  bindingRecoveryUtils.getDeviceBindingStatePath({
    homeDir: 'C:\\Users\\Dev',
    vaultPath: 'C:\\Vaults\\Notes',
    platform: 'win32',
  }),
  bindingRecoveryUtils.getDeviceBindingStatePath({
    homeDir: 'C:\\Users\\Dev',
    vaultPath: 'c:\\vaults\\notes',
    platform: 'win32',
  }),
);

assert.deepStrictEqual(
  bindingRecoveryUtils.mergeBindingLists(
    [{ token: 'AAA-111', label: 'local' }],
    [{ token: 'AAA-111', label: 'synced' }, { token: 'BBB-222', label: 'synced' }],
  ).map((item) => `${item.token}:${item.label}`),
  ['AAA-111:local', 'BBB-222:synced'],
);
const invalidEvent = bindingRecoveryUtils.normalizeBindingInvalidEvent({
  at: '2026-12-22T01:02:03.000Z',
  path: '/records?token=secret&x=1',
  status: 403,
  message: 'Invalid or expired token',
});
assert.deepStrictEqual(invalidEvent, {
  at: '2026-12-22T01:02:03.000Z',
  path: '/records',
  status: 403,
  message: 'Invalid or expired token',
});
assert.strictEqual(
  bindingRecoveryUtils.formatBindingInvalidDiagnostic(invalidEvent),
  '2026-12-22T01:02:03.000Z /records 403 Invalid or expired token',
);
assert.strictEqual(bindingRecoveryUtils.formatBindingInvalidDiagnostic(null), '无');

let requestUrlMock = async () => ({ status: 200, json: { success: true } });
const notices = [];
const originalLoad = Module._load;
let PluginClass;
try {
  Module._load = function loadWithObsidianStub(name, ...args) {
    if (name === 'obsidian') {
      return {
        Plugin: class {},
        PluginSettingTab: class {},
        Modal: class {},
        Setting: class {},
        Notice: class {
          constructor(message) { notices.push(String(message)); }
        },
        requestUrl: (options) => requestUrlMock(options),
      };
    }
    return originalLoad.call(this, name, ...args);
  };
  PluginClass = require('../obsidian-plugin/wechat-inbox-sync/main.js');
} finally {
  Module._load = originalLoad;
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-inbox-binding-recovery-'));

function makePaths(label) {
  return {
    guardPath: path.join(tempRoot, `${label}-guard.json`),
    devicePath: path.join(tempRoot, `${label}-device.json`),
  };
}

async function createPlugin({ settings = {}, paths }) {
  const plugin = new PluginClass();
  plugin.settings = PluginClass.__test.mergeSettings(settings);
  plugin.app = { vault: {}, metadataCache: {} };
  plugin.getSettingsGuardPath = () => paths.guardPath;
  plugin.getDeviceBindingStatePath = () => paths.devicePath;
  plugin.writeSettingsGuard = PluginClass.prototype.writeSettingsGuard.bind(plugin);
  plugin.readDeviceBindingState = PluginClass.prototype.readDeviceBindingState.bind(plugin);
  plugin.writeDeviceBindingState = PluginClass.prototype.writeDeviceBindingState.bind(plugin);
  plugin.applySettingsRollbackGuard = PluginClass.prototype.applySettingsRollbackGuard.bind(plugin);
  plugin.trySilentRebindBinding = PluginClass.prototype.trySilentRebindBinding.bind(plugin);
  plugin.recordBindingInvalidEvent = PluginClass.prototype.recordBindingInvalidEvent.bind(plugin);
  plugin.savedSnapshots = [];
  plugin.saveData = async (next) => {
    plugin.savedSnapshots.push(JSON.parse(JSON.stringify(next)));
  };
  return plugin;
}

function requestJsonSource(plugin) {
  return PluginClass.prototype.requestJson.bind(plugin);
}

async function main() {
  const bindingA = { token: 'ABC-DEF', label: '微信 1', enabled: true, status: 'bound' };
  const originalSyncBase = 'https://he02-d8gebzv050ed6c4ef-1428610652.ap-shanghai.app.tcloudbase.com/sync';

  // A. saveSettings writes a device-local copy; another device's synced
  // data.json (different clientId, no binding) cannot strip this machine's
  // identity or bindings.
  {
    const paths = makePaths('device-a');
    const pluginA = await createPlugin({
      settings: { clientId: 'obsidian-device-a', token: bindingA.token, bindings: [bindingA] },
      paths,
    });
    await pluginA.saveSettings(pluginA.settings);
    assert.ok(fs.existsSync(paths.guardPath));
    assert.ok(fs.existsSync(paths.devicePath));
    const stored = JSON.parse(fs.readFileSync(paths.devicePath, 'utf8'));
    assert.strictEqual(stored.clientId, 'obsidian-device-a');
    assert.deepStrictEqual(stored.bindings.map((item) => item.token), [bindingA.token]);

    const otherGuardPath = path.join(tempRoot, 'device-a-other-guard.json');
    const pluginB = await createPlugin({
      settings: { clientId: 'obsidian-device-b', bindings: [] },
      paths: { guardPath: otherGuardPath, devicePath: paths.devicePath },
    });
    notices.length = 0;
    await pluginB.applySettingsRollbackGuard();
    assert.strictEqual(pluginB.settings.clientId, 'obsidian-device-a');
    assert.strictEqual(pluginB.settings.token, bindingA.token);
    assert.deepStrictEqual(pluginB.settings.bindings.map((item) => item.token), [bindingA.token]);
    assert.ok(pluginB.savedSnapshots.length >= 1);
    assert.ok(notices.some((message) => message.includes('已从本机设备记录自动恢复')));

    const saveCount = pluginB.savedSnapshots.length;
    await pluginB.applySettingsRollbackGuard();
    assert.strictEqual(pluginB.savedSnapshots.length, saveCount, 'second startup must be a no-op');
  }

  // B. Without a device-local copy, the vault guard still repairs a rolled-back
  // or binding-less data.json.
  {
    const paths = makePaths('guard-only');
    fs.writeFileSync(paths.guardPath, JSON.stringify({
      schema: 1,
      revision: 7,
      updatedAt: '2026-12-20T00:00:00.000Z',
      bindings: [bindingA],
      token: bindingA.token,
      clientId: 'obsidian-guarded',
      apiBase: '',
    }));
    const plugin = await createPlugin({
      settings: { clientId: 'obsidian-fresh', bindings: [], settingsRevision: 1 },
      paths,
    });
    await plugin.applySettingsRollbackGuard();
    assert.strictEqual(plugin.settings.clientId, 'obsidian-guarded');
    assert.deepStrictEqual(plugin.settings.bindings.map((item) => item.token), [bindingA.token]);
    assert.ok(plugin.settings.settingsRevision >= 7);
  }

  // C. A binding-invalid response keeps the raw server message in settings so
  // support diagnostics can show it; the user-facing error stays unchanged.
  {
    const paths = makePaths('diagnostic');
    const plugin = await createPlugin({
      settings: {
        apiBase: originalSyncBase,
        clientId: 'obsidian-diag',
        token: bindingA.token,
        bindings: [bindingA],
      },
      paths,
    });
    requestUrlMock = async () => ({
      status: 403,
      json: { success: false, errMsg: 'Invalid or expired token' },
    });
    plugin.requestJson = requestJsonSource(plugin);
    await assert.rejects(
      () => plugin.requestJson('/records?recordId=abc', 'POST', {}),
      /绑定码未绑定或已失效/,
    );
    assert.deepStrictEqual(plugin.settings.lastBindingInvalid, {
      at: plugin.settings.lastBindingInvalid.at,
      path: '/records',
      status: 403,
      message: 'Invalid or expired token',
    });
    assert.ok(plugin.settings.lastBindingInvalid.at);
    plugin.getConfiguredLocalAsrPlatform = () => 'win32';
    plugin.getConfiguredLocalAsrInstallRoot = () => tempRoot;
    plugin.getLocalOcrInstallStatus = () => ({
      ready: false, hasPython: false, hasScript: false, missingReasons: [],
    });
    const diagnostic = plugin.getLocalAsrDiagnosticText();
    assert.ok(diagnostic.includes('最近绑定失效：'));
    assert.ok(diagnostic.includes('/records 403 Invalid or expired token'));
    requestUrlMock = async () => ({ status: 200, json: { success: true } });
  }

  function stubSyncRunPlugin(plugin) {
    plugin.showSyncProgress = () => {};
    plugin.clearSyncProgressNotice = () => {};
    plugin.getConfiguredLocalAsrInstallRoot = () => tempRoot;
    plugin.getRecentXiaohongshuCommentResults = () => [];
    plugin.getRecentXiaohongshuBrowserResults = () => [];
    plugin.updateRecentSyncFailures = async () => {};
    plugin.getRecentSyncFailures = () => [];
  }

  function emptySyncResult() {
    return {
      written: [],
      failed: [],
      skipped: [],
      conversionWarnings: [],
      completionWarnings: [],
      pendingReview: {},
    };
  }

  function createRecoveryPlugin(label, clientId) {
    const paths = makePaths(label);
    return createPlugin({
      settings: {
        apiBase: originalSyncBase,
        clientId,
        token: bindingA.token,
        bindings: [bindingA],
      },
      paths,
    });
  }

  function stubInvalidThenOkSync(plugin) {
    const syncAttempts = [];
    plugin.getActiveBindings = () => plugin.settings.bindings;
    plugin.syncBinding = async (binding) => {
      syncAttempts.push(binding.status);
      if (syncAttempts.length === 1) {
        throw new Error('绑定码未绑定或已失效，请在插件设置里粘贴小程序绑定码后点击「立即绑定」');
      }
      return emptySyncResult();
    };
    return syncAttempts;
  }

  function createBindLimitError(message = 'Bind code already bound') {
    const error = new Error(message);
    error.status = 409;
    error.statusCode = 409;
    return error;
  }

  // D. A free device slot is used first: plain /bind without replaceOldest.
  {
    const plugin = await createRecoveryPlugin('silent-recover-free', 'obsidian-recover');
    stubSyncRunPlugin(plugin);
    const syncAttempts = stubInvalidThenOkSync(plugin);
    const bindRequests = [];
    plugin.requestJson = async (requestPath, method, body, binding) => {
      bindRequests.push({ requestPath, method, body, binding });
      return { success: true };
    };
    notices.length = 0;
    const result = await plugin.runSyncInboxOnce(false);
    assert.strictEqual(bindRequests.length, 1);
    assert.strictEqual(bindRequests[0].requestPath, '/bind');
    assert.strictEqual(bindRequests[0].method, 'POST');
    assert.strictEqual(bindRequests[0].body.clientId, 'obsidian-recover');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(bindRequests[0].body, 'replaceOldest'), false);
    assert.strictEqual(bindRequests[0].binding.token, bindingA.token);
    assert.deepStrictEqual(syncAttempts, ['bound', 'bound']);
    assert.strictEqual(plugin.settings.bindings[0].status, 'bound');
    assert.strictEqual(plugin.settings.bindings[0].enabled, true);
    assert.strictEqual(result.pollFailed, false);
    assert.strictEqual(notices.some((message) => message.includes('已失效')), false);
  }

  // D2. When the device limit is full (409), replace the oldest device once.
  {
    const plugin = await createRecoveryPlugin('silent-recover-full', 'obsidian-recover-full');
    stubSyncRunPlugin(plugin);
    const syncAttempts = stubInvalidThenOkSync(plugin);
    const bindRequests = [];
    plugin.requestJson = async (requestPath, method, body, binding) => {
      bindRequests.push({ requestPath, method, body, binding });
      if (requestPath === '/bind' && body.replaceOldest !== true) {
        throw createBindLimitError();
      }
      return { success: true };
    };
    notices.length = 0;
    const result = await plugin.runSyncInboxOnce(false);
    assert.strictEqual(bindRequests.length, 2);
    assert.strictEqual(bindRequests[0].requestPath, '/bind');
    assert.strictEqual(bindRequests[0].body.clientId, 'obsidian-recover-full');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(bindRequests[0].body, 'replaceOldest'), false);
    assert.strictEqual(bindRequests[1].requestPath, '/bind');
    assert.strictEqual(bindRequests[1].body.clientId, 'obsidian-recover-full');
    assert.strictEqual(bindRequests[1].body.replaceOldest, true);
    assert.deepStrictEqual(syncAttempts, ['bound', 'bound']);
    assert.strictEqual(plugin.settings.bindings[0].status, 'bound');
    assert.strictEqual(result.pollFailed, false);
  }

  // D3. Pausing/unbinding after the 409 must cancel before any destructive replace.
  {
    const plugin = await createRecoveryPlugin("silent-pause-race", "obsidian-pause-race");
    stubSyncRunPlugin(plugin);
    plugin.getActiveBindings = () => plugin.settings.bindings;
    let syncCalls = 0;
    plugin.syncBinding = async () => {
      syncCalls += 1;
      throw new Error("绑定码未绑定或已失效，请在插件设置里粘贴小程序绑定码后点击「立即绑定」");
    };
    const bindRequests = [];
    plugin.requestJson = async (requestPath, method, body) => {
      bindRequests.push({ requestPath, body });
      plugin.settings = {
        ...plugin.settings,
        bindings: plugin.settings.bindings.map((item) => ({ ...item, enabled: false, status: "paused" })),
      };
      throw createBindLimitError();
    };
    const result = await plugin.runSyncInboxOnce(false);
    assert.strictEqual(bindRequests.length, 1);
    assert.strictEqual(plugin.settings.bindings[0].status, "paused");
    assert.strictEqual(plugin.settings.bindings[0].enabled, false);
    assert.strictEqual(syncCalls, 1);
    assert.strictEqual(result.pollFailed, true);
  }

  // F. A transient failure during recovery must not disable the binding.
  {
    const plugin = await createRecoveryPlugin('silent-transient', 'obsidian-transient');
    stubSyncRunPlugin(plugin);
    let syncCalls = 0;
    let bindCalls = 0;
    plugin.getActiveBindings = () => plugin.settings.bindings;
    plugin.syncBinding = async () => {
      syncCalls += 1;
      throw new Error('绑定码未绑定或已失效，请在插件设置里粘贴小程序绑定码后点击「立即绑定」');
    };
    plugin.requestJson = async () => {
      bindCalls += 1;
      throw new Error('网络连接失败：timeout');
    };
    const result = await plugin.runSyncInboxOnce(false);
    assert.strictEqual(bindCalls, 1);
    assert.strictEqual(syncCalls, 1);
    assert.strictEqual(plugin.settings.bindings[0].status, 'bound');
    assert.strictEqual(plugin.settings.bindings[0].enabled, true);
    assert.strictEqual(result.pollFailed, true);
  }

  // F2. A transient failure on the replace retry also keeps the binding active.
  {
    const plugin = await createRecoveryPlugin("silent-transient-replace", "obsidian-transient-replace");
    stubSyncRunPlugin(plugin);
    plugin.getActiveBindings = () => plugin.settings.bindings;
    plugin.syncBinding = async () => {
      throw new Error("绑定码未绑定或已失效，请在插件设置里粘贴小程序绑定码后点击「立即绑定」");
    };
    let bindCalls = 0;
    plugin.requestJson = async (requestPath, method, body) => {
      bindCalls += 1;
      if (body.replaceOldest === true) throw new Error("网络连接失败：reset");
      throw createBindLimitError();
    };
    const result = await plugin.runSyncInboxOnce(false);
    assert.strictEqual(bindCalls, 2);
    assert.strictEqual(plugin.settings.bindings[0].status, "bound");
    assert.strictEqual(plugin.settings.bindings[0].enabled, true);
    assert.strictEqual(result.pollFailed, true);
  }

  // G. If the user unbinds while /bind is in flight, undo the server bind
  // instead of silently resurrecting the binding.
  {
    const plugin = await createRecoveryPlugin('silent-race', 'obsidian-race');
    stubSyncRunPlugin(plugin);
    plugin.getActiveBindings = () => plugin.settings.bindings;
    plugin.syncBinding = async () => {
      throw new Error('绑定码未绑定或已失效，请在插件设置里粘贴小程序绑定码后点击「立即绑定」');
    };
    const requests = [];
    plugin.requestJson = async (requestPath, method, body) => {
      requests.push({ requestPath, method, body });
      if (requestPath === '/bind') {
        plugin.settings = { ...plugin.settings, token: '', bindings: [] };
      }
      return { success: true };
    };
    const result = await plugin.runSyncInboxOnce(false);
    assert.deepStrictEqual(requests.map((item) => item.requestPath), ['/bind', '/unbind-self']);
    assert.strictEqual(requests[1].body.clientId, 'obsidian-race');
    assert.strictEqual(plugin.settings.bindings.length, 0);
    assert.strictEqual(result.pollFailed, true);
  }

  // E. When silent re-registration is rejected, the existing needs_rebind
  // behavior is preserved.
  {
    const paths = makePaths('silent-reject');
    const plugin = await createPlugin({
      settings: {
        apiBase: originalSyncBase,
        clientId: 'obsidian-reject',
        token: bindingA.token,
        bindings: [bindingA],
      },
      paths,
    });
    stubSyncRunPlugin(plugin);
    let syncCalls = 0;
    let bindCalls = 0;
    plugin.getActiveBindings = () => plugin.settings.bindings;
    plugin.syncBinding = async () => {
      syncCalls += 1;
      throw new Error('绑定码未绑定或已失效，请在插件设置里粘贴小程序绑定码后点击「立即绑定」');
    };
    plugin.requestJson = async () => {
      bindCalls += 1;
      throw new Error('Invalid bind code');
    };
    const result = await plugin.runSyncInboxOnce(false);
    assert.strictEqual(bindCalls, 1);
    assert.strictEqual(syncCalls, 1);
    assert.strictEqual(plugin.settings.bindings[0].status, 'needs_rebind');
    assert.strictEqual(plugin.settings.bindings[0].enabled, false);
    assert.strictEqual(result.pollFailed, true);
  }

  console.log('plugin-binding-recovery.test.js passed');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
