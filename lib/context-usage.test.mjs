import assert from 'node:assert/strict';
import test from 'node:test';
import {createJiti} from 'jiti';
import {mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const jiti=createJiti(import.meta.url);
const {resolveContextUsage,claudeContextUsage,codexContextUsage}=await jiti.import('./context-usage.ts');
const {ClaudeContextCache}=await jiti.import('./claude-context-cache.ts');
const {rememberContextUsage,lastContextUsage,forgetContextUsage,enableContextUsagePersistence,flushContextUsage}=await jiti.import('./context-usage-cache.ts');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const summary=(window=1000000)=>({maxTokens:window,rawMaxTokens:2000000,totalTokens:12000,percentage:1});

test('unknown capacity is not replaced by an invented 128K window or token percentage',()=>{
 assert.equal(resolveContextUsage(null),undefined);
 assert.equal(resolveContextUsage({contextWindow:0,tokens:123,percent:4}),undefined);
 assert.deepEqual(resolveContextUsage(null,1000000),{contextWindow:1000000,tokens:null,percent:null});
 for(const value of [NaN,Infinity,-1,0,1.5])assert.equal(resolveContextUsage(null,value),undefined);
});
test('native capacity and percentage win even when smaller than a catalog entry',()=>{
 for(const contextWindow of [128000,200000,1000000]){
  const native={contextWindow,tokens:12000,percent:1};assert.deepEqual(resolveContextUsage(native,2000000),native);
 }
 assert.deepEqual(claudeContextUsage(summary()),{contextWindow:1000000,tokens:12000,percent:1});
 assert.deepEqual(claudeContextUsage({maxTokens:200000}),{contextWindow:200000,tokens:null,percent:null});
 assert.deepEqual(claudeContextUsage({maxTokens:200000,totalTokens:0,percentage:0}),{contextWindow:200000,tokens:0,percent:0});
 assert.equal(claudeContextUsage({rawMaxTokens:1000000}),null);
 assert.equal(claudeContextUsage({maxTokens:NaN}),null);
});
test('context cache coalesces calls, caches successful reads and never reads while blocked',async()=>{
 let calls=0,time=0;const cache=new ClaudeContextCache(async()=>{calls++;return summary()},{now:()=>time});
 const [a,b]=await Promise.all([cache.get(),cache.get()]);assert.deepEqual(a,b);assert.equal(calls,1);
 await cache.get();assert.equal(calls,1);assert.deepEqual(await cache.get(true),a,'a busy turn keeps the last native summary');assert.equal(calls,1);
 time=10001;await cache.get();assert.equal(calls,2);
});
test('turn invalidation keeps the last summary; a model reset makes it unknown',async()=>{
 let calls=0,window=1000000,finish;const updates=[];
 const cache=new ClaudeContextCache(()=>{calls++;return calls===2?new Promise(resolve=>{finish=resolve}):Promise.resolve(summary(window))},{timeoutMs:5,onUpdate:usage=>updates.push(usage)});
 const first=await cache.get();assert.equal(first.contextWindow,1000000);assert.deepEqual(updates,[first]);
 cache.invalidate();assert.deepEqual(await cache.get(true),first);
 assert.deepEqual(await cache.get(),first,'a slow post-turn read shows the previous summary, not unknown');
 finish(summary(1000000));await tick();assert.equal(updates.length,2,'the settled read is pushed once it arrives');
 cache.reset();assert.equal(await cache.get(true),null);
 window=200000;assert.equal((await cache.get()).contextWindow,200000);
});
test('late summaries cannot survive model/turn invalidation',async()=>{
 let finish,calls=0;const cache=new ClaudeContextCache(()=>{calls++;return calls===1?new Promise(resolve=>{finish=resolve}):Promise.resolve(summary(200000))});
 const old=cache.get();await tick();cache.invalidate();finish(summary());assert.equal(await old,undefined,'no summary yet in this query');
 const current=await cache.get();assert.equal(current.contextWindow,200000);assert.equal(calls,2);
});
test('failed or unsupported summary metadata is unknown without failing chat or leaking diagnostics',async()=>{
 let calls=0;const cache=new ClaudeContextCache(async()=>{calls++;throw Error('private-native-error')});
 assert.equal(await cache.get(),null);assert.equal(await cache.get(),null);assert.equal(calls,1);
 cache.invalidate();assert.equal(await cache.get(),null);assert.equal(calls,2);
});
test('a timed-out read stays single-flight and can never restore invalidated data',async()=>{
 let finish,calls=0;const cache=new ClaudeContextCache(()=>{calls++;return new Promise(resolve=>{finish=resolve})},{timeoutMs:5});
 assert.equal(await cache.get(),undefined);assert.equal(await cache.get(),undefined);assert.equal(calls,1);
 cache.invalidate();finish(summary());await tick();assert.equal(await cache.get(true),undefined);
});
test('no summary yet is undefined; a reset or a completed read without a window is unknown',async()=>{
 let raw={};const cache=new ClaudeContextCache(async()=>raw);
 assert.equal(await cache.get(true),undefined,'blocked before any read: no answer');
 assert.equal(await cache.get(),null,'native answered without a window');
 cache.reset();assert.equal(await cache.get(true),null);
 raw=summary(400000);cache.invalidate();assert.equal((await cache.get()).contextWindow,400000);
});
test('Codex context is the latest native request against its reported window, not cumulative billing',()=>{
 const tokenUsage={total:{totalTokens:900000,inputTokens:880000,cachedInputTokens:500000,outputTokens:20000,reasoningOutputTokens:1000},last:{totalTokens:54000,inputTokens:50000,cachedInputTokens:40000,outputTokens:4000,reasoningOutputTokens:500},modelContextWindow:272000};
 const usage=codexContextUsage(tokenUsage);
 assert.equal(usage.contextWindow,272000);assert.equal(usage.tokens,54000);assert.ok(Math.abs(usage.percent-54000/272000*100)<1e-9);
 assert.equal(codexContextUsage({...tokenUsage,modelContextWindow:null}),null);
 assert.deepEqual(codexContextUsage({modelContextWindow:272000}),{contextWindow:272000,tokens:null,percent:null});
 assert.equal(codexContextUsage(undefined),null);
});
test('last native context is remembered per session and forgotten on explicit unknown',()=>{
 const id='context-cache-test';forgetContextUsage(id);
 rememberContextUsage(id,undefined);assert.equal(lastContextUsage(id),undefined);
 rememberContextUsage(id,{contextWindow:200000,tokens:50000,percent:25});assert.deepEqual(lastContextUsage(id),{contextWindow:200000,tokens:50000,percent:25});
 rememberContextUsage(id,undefined);assert.equal(lastContextUsage(id)?.tokens,50000,'an absent field is not a reset');
 rememberContextUsage(id,{contextWindow:0,tokens:1,percent:1});assert.equal(lastContextUsage(id),undefined);
 rememberContextUsage(id,{contextWindow:200000,tokens:null,percent:null});assert.deepEqual(lastContextUsage(id),{contextWindow:200000,tokens:null,percent:null});
 rememberContextUsage(id,null);assert.equal(lastContextUsage(id),undefined);
 forgetContextUsage(id);
});
test('last native context survives a service restart only when the server enables persistence',t=>{
 const dir=mkdtempSync(join(tmpdir(),'omp-web-context-')),path=join(dir,'state','context-usage.json');
 const restart=()=>{clearTimeout(globalThis.__ompWebContextUsagePersistence?.timer);globalThis.__ompWebContextUsagePersistence=undefined;globalThis.__ompWebLastContextUsage=undefined;};
 t.after(()=>{restart();rmSync(dir,{recursive:true,force:true});});
 restart();
 rememberContextUsage('memory-only',{contextWindow:200000,tokens:1,percent:0});
 flushContextUsage();
 assert.throws(()=>statSync(path),'nothing is written before the server enables persistence');
 restart();
 enableContextUsagePersistence(path);
 rememberContextUsage('claude-idle',{contextWindow:1000000,tokens:120000,percent:12});
 rememberContextUsage('pi:forgotten',{contextWindow:200000,tokens:5,percent:0});
 rememberContextUsage('pi:forgotten',null);
 rememberContextUsage('codex-deleted',{contextWindow:272000,tokens:68000,percent:25});
 forgetContextUsage('codex-deleted');
 flushContextUsage();
 assert.equal(statSync(path).mode&0o777,0o600);
 restart();
 rememberContextUsage('claude-idle',{contextWindow:200000,tokens:9,percent:0});
 enableContextUsagePersistence(path);
 assert.deepEqual(lastContextUsage('claude-idle'),{contextWindow:200000,tokens:9,percent:0},'a report from the new process beats the saved one');
 restart();
 enableContextUsagePersistence(path);
 assert.deepEqual(lastContextUsage('claude-idle'),{contextWindow:1000000,tokens:120000,percent:12});
 assert.equal(lastContextUsage('pi:forgotten'),undefined,'an explicit unknown is not restored');
 assert.equal(lastContextUsage('codex-deleted'),undefined,'a deleted session is not restored');
 restart();
 writeFileSync(path,JSON.stringify({version:1,sessions:[['bad',{contextWindow:0}],[42,{contextWindow:1}],'junk',['ok',{contextWindow:128000,tokens:-1,percent:'x'}]]}));
 enableContextUsagePersistence(path);
 assert.equal(lastContextUsage('bad'),undefined);
 assert.deepEqual(lastContextUsage('ok'),{contextWindow:128000,tokens:null,percent:null},'saved values are revalidated');
 restart();
 writeFileSync(path,'not json');
 enableContextUsagePersistence(path);
 assert.equal(lastContextUsage('ok'),undefined,'an unreadable file starts empty');
 assert.match(readFileSync(path,'utf8'),/not json/,'loading never rewrites the file');
});
