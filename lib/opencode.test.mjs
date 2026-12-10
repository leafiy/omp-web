import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
const jiti = createJiti(import.meta.url);
const { OpenCodeAcp } = await jiti.import('./opencode-acp.ts');
const { WebSessionTranscript } = await jiti.import('./web-session-transcript.ts');
const { parseEngine, sessionKey, engineForSession, nativeSessionId, supportsSessionDeletion } = await jiti.import('./engine.ts');

test('OpenCode web identity and projection stay separate from UUID engines', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'opencode-history-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const id = 'ses_test', key = sessionKey(parseEngine('opencode'), id);
  assert.equal(engineForSession(key), 'opencode'); assert.equal(nativeSessionId(key), id);
  assert.equal(supportsSessionDeletion('opencode'), false);
  const log = new WebSessionTranscript(id, cwd, cwd, 'opencode');
  log.append({ role: 'user', content: 'hello' });
  assert.equal(new WebSessionTranscript(id, cwd, cwd, 'opencode', log.path).getMessages().length, 1);
  assert.throws(() => new WebSessionTranscript('ses_../escape', cwd, cwd, 'opencode'));
  assert.throws(() => new WebSessionTranscript(id, cwd, cwd, 'codex-cli'));
});

test('fake ACP: new/load, session-scoped updates, model, permissions and cancellation', { timeout: 8000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'opencode-acp-')), exe = join(cwd, 'fake.cjs');
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(exe, `#!${process.execPath}\nconst lines = require('node:readline').createInterface({input:process.stdin});
const send = f => console.log(JSON.stringify({jsonrpc:'2.0',...f})); let promptId;
lines.on('line',line=>{const f=JSON.parse(line), reply=result=>send({id:f.id,result});
switch(f.method){
case 'initialize':reply({protocolVersion:1,agentCapabilities:{loadSession:true}});break;
case 'session/new':reply({sessionId:'ses_fixture'});break;
case 'session/load':if(f.params.sessionId==='ses_fixture') reply({});break;
case 'session/set_model':reply({});break;
case 'session/prompt':promptId=f.id;for(const sessionId of ['ses_other','ses_fixture']) send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:sessionId}}}});
send({id:1,method:'session/request_permission',params:{sessionId:'ses_fixture',options:[]}});break;
case 'session/cancel':send({id:promptId,result:{stopReason:'cancelled'}});break;
case undefined:if(f.id===1 && f.result.outcome.outcome==='cancelled')send({method:'session/update',params:{sessionId:'ses_fixture',update:{sessionUpdate:'denied'}}});break;
}});`, {mode:0o700});
  const previous = process.env.OMP_WEB_OPENCODE_EXECUTABLE;
  process.env.OMP_WEB_OPENCODE_EXECUTABLE = exe;
  t.after(() => { if (previous === undefined) delete process.env.OMP_WEB_OPENCODE_EXECUTABLE; else process.env.OMP_WEB_OPENCODE_EXECUTABLE = previous; });
  const updates = []; let denied;
  const sawDenial = new Promise(resolve => { denied = resolve; });
  const client = new OpenCodeAcp(cwd, u => { updates.push(u); if (u.sessionUpdate === 'denied') denied(); }, () => {}, (_p, finish) => finish());
  t.after(() => client.close()); assert.equal(await client.start(), 'ses_fixture');
  await client.setModel('provider/model'); assert.equal(client.model, 'provider/model');
  const turn = client.prompt('mock only'); await sawDenial;
  assert.deepEqual(updates.filter(u => u.content).map(u => u.content.text), ['ses_fixture']);
  client.cancel(); assert.equal((await turn).stopReason, 'cancelled'); client.close();
  const resumed = new OpenCodeAcp(cwd, () => {}, () => {}, (_p, finish) => finish());
  t.after(() => resumed.close()); assert.equal(await resumed.start('ses_fixture'), 'ses_fixture');
});
