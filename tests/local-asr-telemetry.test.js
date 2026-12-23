'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../obsidian-plugin/wechat-inbox-sync');
for (const file of ['main.js', 'src/main.js', 'src/sync-diagnostic-reporter.js']) {
  const code = fs.readFileSync(path.join(root, file), 'utf8');
  assert.doesNotMatch(code, /\/telemetry\/|\/diagnostics\/events|localAsrTelemetry|reportLocalAsrTelemetry|createLocalAsrTelemetry|createSyncDiagnosticReporter|queueSyncDiagnostic|postEvents\(/);
  assert.doesNotMatch(code, /this\.maybeCheckPluginUpdate\(/);
}
assert.equal(fs.existsSync(path.join(root, 'src/local-asr-telemetry.js')), false);
console.log('No client event senders in source or bundle');

const Module=require('node:module'), old=Module._load;
const network = [], registrations = [], saves = [], updates = [];
process.env.WECHAT_INBOX_OPERATOR_NODE_ENABLED='0';
Module._load=function(name,...rest){
 if(name==='obsidian')return {Modal:class{},Notice:class{},Plugin:class{},Setting:class{},PluginSettingTab:class{},requestUrl:async ({url})=>{network.push(url);throw Error('offline')}};
 return old.call(this,name,...rest);
};
const Plugin=require('../obsidian-plugin/wechat-inbox-sync/main');
Module._load=old;
(async()=>{
 const p=new Plugin(), binding={token:'FIXTURE-ABC',status:'bound',enabled:true};
 p.settings=Plugin.__test.mergeSettings({clientId:'fixture1',bindings:[binding], token:binding.token});
 const oldData = {
   ...p.settings,
   syncDiagnosticOutbox: [{
     event: { eventId: 'event-prior-0001', syncRecordId: 'record-prior-0001', attemptId: 'attempt-00001',
       stage: 'sync', outcome: 'failed', errorCode: 'SYNC_FAILED', technicalReport: { text: 'local-only-test' } },
     createdAt: new Date().toISOString(), bindingFingerprint: 'a'.repeat(32),
   }],
 };
 p.loadData=async()=>oldData;
 p.saveData=async d=>saves.push(structuredClone(d));
 p.requestJson=async path=>network.push(path);
 p.maybeCheckPluginUpdate=async()=>updates.push('attempted');
 p.applySettingsRollbackGuard=async()=>{};
 p.getConfiguredLocalAsrPlatform=()=> 'darwin';
 p.startAutoSync=p.addCommand=p.addRibbonIcon=p.addSettingTab=p.startFeishuImageDisplay=p.setTranscriptionStopAvailable=()=>{};
 p.register=fn=>registrations.push(fn);
 await p.onload();
 // This test replaces external services only. Exercise ASR installation and
 // its failure cleanup, including any accidentally restored event hooks.
 const tracked = [];
 p.localAsrTelemetry = { track: event => tracked.push(event), flush: async () => tracked.push('flush') };
 p.doInstallLocalAsr = async () => ({skipped: false});
 await p.installLocalAsr();
 p.doInstallLocalAsr = async () => { throw Error('fixture install failure'); };
 await assert.rejects(p.installLocalAsr(), /fixture install failure/);
 assert.equal(p.localAsrInstallPromise, null);
 assert.equal(saves.length,1);
 assert.equal('syncDiagnosticOutbox' in saves[0],false);
 assert.equal(saves[0].bindings[0].token,binding.token);
 assert.equal(p.syncDiagnosticReporter, undefined);
 for(const fn of registrations) await fn();
 assert.deepEqual(network,[]);assert.deepEqual(updates,[]);assert.deepEqual(tracked,[]);
 assert.ok(!JSON.stringify(saves).includes('local-only-test'));
 console.log('startup + stale outbox disposal + unload: 0 HTTP, 0 auto update, binding retained');
})().catch(e=>{console.error(e);process.exitCode=1;});
