'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const pluginRoot = path.join(repoRoot, 'obsidian-plugin', 'wechat-inbox-sync');
const sourceRoot = path.join(pluginRoot, 'src');
const sourcePath = path.join(sourceRoot, 'main.js');
const bundlePath = path.join(pluginRoot, 'main.js');
const manifestPath = path.join(pluginRoot, 'manifest.json');
const versionsPath = path.join(pluginRoot, 'versions.json');

const expectedModules = [
  'article-transport-diagnostic',
  'douyin-browser-safety',
  'douyin-diagnostic-utils',
  'ai-metadata-error-utils',
  'ai-metadata-utils',
  'asr-diagnostic-evidence',
  'asr-language-script-utils',
  'asr-recovery-utils',
  'asr-startup-timeout',
  'asr-timeout-process-group',
  'silence-proof',
  'auto-sync-controller',
  'binding-recovery-utils',
  'bilibili-diagnostic-utils',
  'channels-asr-quality-recovery',
  'channels-feed-kind-utils',
  'channels-vad-optional-assets',
  'cloud-cost-poll-policy',
  'cloud-fallback-job-utils',
  'cloud-fallback-status-snapshot',
  'cloud-media-upload',
  'cloud-transcription-response-utils',
  'compact-sync-diagnostic',
  'component-diagnostic-summary',
  'date-utils',
  'diagnostic-redaction-utils',
  'document-text-extraction-utils',
  'douyin-media-utils',
  'feishu-image-display',
  'feishu-markdown-utils',
  'feishu-media-utils',
  'failure-diagnostic-scope',
  'failure-technical-report',
  'fallback-decision',
  'fallback-delivery-marker',
  'failure-reason-utils',
  'image-ocr',
  'input-normalization-utils',
  'local-asr-quality-retry',
  'local-asr-telemetry',
  'local-douyin-resolver-utils',
  'mac-legacy-asr-compat',
  'media-file-utils',
  'note-output-plan-utils',
  'operator-media-node',
  'operator-zhihu-deadline',
  'operator-recovery',
  'operator-linux-asr',
  'operator-doubao-task',
  'platform-article-utils',
  'progress-notice-utils',
  'readable-content-utils',
  'record-body-markdown-utils',
  'record-identity-utils',
  'record-metadata-utils',
  'record-state-utils',
  'result-packet',
  'smart-app-control-utils',
  'social-article-folder-utils',
  'social-comments-markdown-utils',
  'social-engagement-utils',
  'social-media-context-utils',
  'social-media-diagnostic-utils',
  'social-platform-content-utils',
  'sync-diagnostic-reporter',
  'sync-lifecycle-utils',
  'transcript-correction-client',
  'transcript-correction-utils',
  'x-article',
  'x-video-download',
  'transcript-segment-utils',
  'transcription-note-title-utils',
  'transcription-partial-note-utils',
  'transcription-quality-utils',
  'transcription-setup-utils',
  'vault-path-utils',
  'wechat-access-recovery',
  'wechat-article-pipeline',
  'wechat-article-utils',
  'wechat-channels-decrypt-utils',
  'wechat-channels-diagnostic-utils',
  'wechat-placeholder-utils',
  'wechat-request-gate',
  'windows-run-log',
  'xiaohongshu-diagnostic-utils',
  'xiaohongshu-markdown-utils',
  'xiaohongshu-runtime-snapshot',
  'xiaohongshu-operator-redirect',
].sort();

const source = fs.readFileSync(sourcePath, 'utf8');
const referencedModules = Array.from(source.matchAll(/require\(['"]\.\/([^'"]+)['"]\)/g))
  .map((match) => match[1])
  .sort();

assert.deepStrictEqual(
  referencedModules,
  expectedModules,
  'src/main.js must wire the complete frozen module set without hidden or missing local modules',
);

assert.match(fs.readFileSync(path.join(sourceRoot, 'operator-media-node.js'), 'utf8'),
  /require\(['"]\.\/operator-media-stall['"]\)/, 'operator lanes must wire the media watchdog');

for (const moduleName of [...expectedModules, 'operator-media-stall', 'operator-duration', 'operator-result-retention']) {
  const modulePath = path.join(sourceRoot, `${moduleName}.js`);
  assert.ok(fs.existsSync(modulePath), `integrated module must exist: ${moduleName}.js`);
  assert.doesNotThrow(() => new Function(fs.readFileSync(modulePath, 'utf8')),
    `integrated module must parse: ${moduleName}.js`);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const versions = JSON.parse(fs.readFileSync(versionsPath, 'utf8'));
assert.strictEqual(manifest.id, 'wechat-inbox-sync');
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.ok(Object.prototype.hasOwnProperty.call(versions, '1.3.92'));

const builder = require(path.join(pluginRoot, 'build-plugin.js'));
assert.strictEqual(builder.checkPluginBuild(), true, 'committed bundle must match the integrated source');
const firstBuild = builder.getPluginBuildBytes();
const secondBuild = builder.getPluginBuildBytes();
assert.deepStrictEqual(firstBuild, secondBuild, 'integrated builds must be byte-for-byte deterministic');
assert.deepStrictEqual(firstBuild, fs.readFileSync(bundlePath), 'generated bundle must be committed without drift');

console.log(`plugin architecture integration passed (${expectedModules.length} modules, ${manifest.version})`);
