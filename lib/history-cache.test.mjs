import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,appendFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createJiti} from 'jiti';
import {fileURLToPath} from 'node:url';
import {useTestWebLogin} from './web-auth-test-helper.mjs';
const jiti=createJiti(import.meta.url,{alias:{'@':fileURLToPath(new URL('..',import.meta.url))}});
const {readSessionSnapshot}=await jiti.import('./session-file-cache.ts');
const {cacheSessionPath}=await jiti.import('./session-reader.ts');
const {GET}=await jiti.import('../app/api/sessions/[id]/route.ts');
const {GET:turnGET}=await jiti.import('../app/api/sessions/[id]/entries/[entryId]/turn/route.ts');
const {createHistoryClientCache,historyUrl,fetchHistoryTurn}=await jiti.import('./history-client-cache.ts');
const {turnRanges,summarizeTurn}=await jiti.import('./history-turns.ts');

let cookie='';
async function fixture(t,count=180){
 cookie=(await useTestWebLogin(t)).cookie;
 const dir=await mkdtemp(join(tmpdir(),'history-fixture-')),id=randomUUID(),path=join(dir,id+'.jsonl');t.after(()=>rm(dir,{recursive:true,force:true}));
 const entries=[{type:'session',id,cwd:dir,version:3,timestamp:'2026-01-01T00:00:00Z'}];
 for(let i=0;i<count;i++)entries.push({type:'message',id:'e'+i,parentId:i?'e'+(i-1):null,timestamp:'2026-01-01T00:00:00Z',message:{role:i%2?'assistant':'user',content:[{type:'text',text:'synthetic '+i}],...(i%2?{model:'m',provider:'synthetic',usage:{input:10,output:2}}:{})}});
 await writeFile(path,entries.map(e=>JSON.stringify(e)).join('\n')+'\n');cacheSessionPath(id,path);return {dir,id,path,entries};
}
const request=(id,query='',headers={})=>new Request('http://localhost'+historyUrl(id)+(query?'&'+query:''),{headers:{host:'localhost',cookie,...headers}});
const turnRequest=(id,entryId,query='',headers={})=>turnGET(new Request(`http://localhost/api/sessions/${id}/entries/${entryId}/turn?deferThinking=1${query?'&'+query:''}`,{headers:{host:'localhost',cookie,...headers}}),{params:Promise.resolve({id,entryId})});
async function rewrite(f){await writeFile(f.path,f.entries.map(e=>JSON.stringify(e)).join('\n')+'\n');}

test('session snapshots reuse unchanged parses and invalidate on append or file replacement',async t=>{
 const f=await fixture(t);const first=readSessionSnapshot(f.path);assert.equal(readSessionSnapshot(f.path),first);
 await appendFile(f.path,JSON.stringify({type:'session_info',id:'title',parentId:'e179',name:'new'})+'\n');assert.notEqual(readSessionSnapshot(f.path),first);
 await rm(f.path);await writeFile(f.path,JSON.stringify(f.entries[0])+'\n');assert.equal(readSessionSnapshot(f.path).entries.length,1);
});

test('history windows hold whole recent turns, outline older turns, and keep totals aligned',async t=>{
 const f=await fixture(t),context={params:Promise.resolve({id:f.id})};const response=await GET(request(f.id),context),data=await response.json();
 // 180 alternating messages = 90 prompt turns; the newest 10 arrive whole.
 assert.equal(data.context.messages.length,20);assert.equal(data.context.entryIds[0],'e160');assert.equal(data.page.before,'e160');
 assert.equal(data.page.total,180);assert.equal(data.page.prefix.totalMessages,160);assert.equal(data.page.prefix.tokens.input,800);
 assert.equal(data.page.turns.length,80);
 assert.deepEqual(data.page.turns[0],{id:'e0',lastId:'e1',count:2,kind:'user',text:'synthetic 0',images:0,toolCalls:0,endsWithAssistant:true});
 assert.equal(data.page.turns.at(-1).id,'e158');
 const tag=response.headers.get('etag');assert.ok(tag);assert.equal(response.headers.get('cache-control'),'private, no-store');
 const unchanged=await GET(request(f.id,'',{'If-None-Match':tag}),context);assert.equal(unchanged.status,304);assert.equal(await unchanged.text(),'');
 const turn=await (await turnRequest(f.id,'e100',`leafId=${data.leafId}`)).json();
 assert.deepEqual(turn.entryIds,['e100','e101']);assert.equal(turn.messages[1].content[0].text,'synthetic 101');assert.equal(turn.turn.id,'e100');
 await appendFile(f.path,JSON.stringify({type:'session_info',id:'new-title',parentId:'e179',name:'new'})+'\n');
 assert.equal((await GET(request(f.id,`version=${data.page.version}`),context)).status,409);
 assert.equal((await GET(request(f.id,'',{'If-None-Match':tag}),context)).status,200);
 // Older turns are immutable along the branch, so the outline's leaf still resolves them after an append.
 assert.equal((await turnRequest(f.id,'e100',`leafId=${data.leafId}`)).status,200);
});

test('turns are never split: large content arrives whole in the window or through the turn route',async t=>{
 const f=await fixture(t,2);f.entries[2].message.content=[{type:'text',text:'LARGE_MARKER_'+'x'.repeat(100000)}];await rewrite(f);
 const newest=await (await GET(request(f.id),{params:Promise.resolve({id:f.id})})).json();
 assert.equal(newest.context.messages[1].content[0].text.length,100013);assert.equal(newest.page.turns.length,0);assert.equal(newest.page.before,null);

 const g=await fixture(t,40);g.entries[2].message.content=[{type:'text',text:'LARGE_MARKER_'+'x'.repeat(100000)}];await rewrite(g);
 const data=await (await GET(request(g.id),{params:Promise.resolve({id:g.id})})).json();
 assert.equal(data.context.entryIds[0],'e20');assert.ok(JSON.stringify(data).length<20000);assert.equal(data.page.turns[0].text,'synthetic 0');
 const full=await (await turnRequest(g.id,'e0',`leafId=${data.leafId}`)).json();assert.equal(full.messages[1].content[0].text.length,100013);
 // Only turn starts on the selected branch resolve.
 assert.equal((await turnRequest(g.id,'e1',`leafId=${data.leafId}`)).status,409);
 assert.equal((await turnRequest(g.id,'foreign',`leafId=${data.leafId}`)).status,409);
 assert.equal((await turnRequest(g.id,'e30',`leafId=e20`)).status,409);
});

test('the window budget keeps at least the newest turn and stops before an oversized older one',async t=>{
 const f=await fixture(t,6);f.entries[6].message.content=[{type:'text',text:'y'.repeat(1_200_000)}];await rewrite(f);
 const data=await (await GET(request(f.id),{params:Promise.resolve({id:f.id})})).json();
 assert.deepEqual(data.context.entryIds,['e4','e5']);assert.deepEqual(data.page.turns.map(turn=>turn.id),['e0','e2']);
 const g=await fixture(t,6);g.entries[4].message.content=[{type:'text',text:'z'.repeat(1_200_000)}];await rewrite(g);
 const older=await (await GET(request(g.id),{params:Promise.resolve({id:g.id})})).json();
 assert.deepEqual(older.context.entryIds,['e4','e5']);assert.deepEqual(older.page.turns.map(turn=>turn.id),['e0','e2']);
});

test('turn segmentation covers every message once; compaction anchors and preambles get their own turn',()=>{
 const messages=[
  {role:'custom',customType:'branch_summary',content:'s',display:true},
  {role:'assistant',content:[{type:'toolCall',toolCallId:'a',toolName:'read',input:{}}],model:'m',provider:'p'},
  {role:'user',content:[{type:'text',text:'  look\n at   this '},{type:'image',source:{type:'base64',media_type:'image/png',data:'AA=='}}],timestamp:5},
  {role:'assistant',content:[{type:'text',text:'ok'}],model:'m',provider:'p'},
  {role:'custom',customType:'compaction',content:'summary',display:true},
  {role:'toolResult',toolCallId:'b',content:[]},
 ],ids=['p0','p1','u0','a0','c0','r0'];
 assert.deepEqual(turnRanges(messages),[{start:0,end:2},{start:2,end:4},{start:4,end:6}]);
 assert.deepEqual(turnRanges([]),[]);
 assert.deepEqual(summarizeTurn(messages,ids,0,2),{id:'p0',lastId:'p1',count:2,kind:'preamble',text:'',images:0,toolCalls:1,endsWithAssistant:true});
 assert.deepEqual(summarizeTurn(messages,ids,2,4),{id:'u0',lastId:'a0',count:2,kind:'user',text:'  look\n at   this ',images:1,toolCalls:0,timestamp:5,endsWithAssistant:true});
 assert.equal(summarizeTurn(messages,ids,4,6).kind,'compaction');assert.equal(summarizeTurn(messages,ids,4,6).endsWithAssistant,false);
 // A folded turn hides the reply, never the prompt: its text is not clipped.
 const long='x'.repeat(5000);
 assert.equal(summarizeTurn([{role:'user',content:[{type:'text',text:long},{type:'text',text:'tail'}]}],['u1'],0,1).text,`${long}\ntail`);
});

test('the browser rejects a turn response that does not match its outline entry',async()=>{
 const turn={id:'e0',lastId:'e1',count:2,kind:'user',text:'',images:0,toolCalls:0,endsWithAssistant:true};
 const reply=body=>async()=>Response.json(body);
 const good={sessionId:'s',leafId:'e1',turn,messages:[{role:'user',content:'a'},{role:'assistant',content:[]}],entryIds:['e0','e1']};
 assert.deepEqual((await fetchHistoryTurn('s',turn,'e1',reply(good))).entryIds,['e0','e1']);
 await assert.rejects(fetchHistoryTurn('s',turn,'e1',reply({...good,entryIds:['e0','e9']})),{status:409});
 await assert.rejects(fetchHistoryTurn('s',turn,'e1',reply({...good,sessionId:'other'})),{status:409});
 await assert.rejects(fetchHistoryTurn('s',turn,'e1',async()=>new Response('',{status:503})),{status:503});
});

test('conditional history requests still require authentication and origin checks',async t=>{
 const f=await fixture(t),context={params:Promise.resolve({id:f.id})};const good=await GET(request(f.id),context);const tag=good.headers.get('etag');
 assert.equal(good.status,200);
 assert.equal((await GET(request(f.id,'',{cookie:'','If-None-Match':tag}),context)).status,401);
 assert.equal((await GET(request(f.id,'',{cookie:'omp_web_session=forged.value','If-None-Match':tag}),context)).status,401);
 assert.equal((await GET(request(f.id,'',{cookie:'',origin:'https://evil.invalid','If-None-Match':tag}),context)).status,403);
 assert.equal((await turnRequest(f.id,'e0','',{cookie:''})).status,401);
 assert.equal((await turnRequest(f.id,'e0','',{origin:'https://evil.invalid'})).status,403);
});

const dto=id=>({sessionId:id,filePath:'/fake',tree:[],leafId:'e',context:{messages:[],entryIds:[],thinkingLevel:'off',model:null}});
test('browser history coalesces loads, supports conditional responses and enforces LRU bounds',async()=>{
 let calls=0,now304=false,seenHeaders;
 const cache=createHistoryClientCache(async(_url,options)=>{calls++;seenHeaders=options.headers;return now304?new Response(null,{status:304}):Response.json(dto(decodeURIComponent(new URL(_url,'http://localhost').pathname.split('/').at(-1))),{headers:{etag:'"v1"'}})},10000,1);
 const url=historyUrl('a');const [a,b]=await Promise.all([cache.load(url),cache.load(url)]);assert.equal(a,b);assert.equal(calls,1);assert.equal(cache.peek(url),a);
 await new Promise(r=>setTimeout(r,320));now304=true;assert.equal(await cache.load(url),a);assert.equal(seenHeaders['If-None-Match'],'"v1"');
 now304=false;await cache.load(historyUrl('b'));assert.equal(cache.peek(url),undefined);
});
test('a title update invalidating a pending load never rejects the chat that awaits it',async()=>{
 // Real fetch rejects with "AbortError: signal is aborted without reason" when aborted.
 let finish;const cache=createHistoryClientCache((_url,options)=>new Promise((resolve,reject)=>{
  options?.signal?.addEventListener('abort',()=>reject(new DOMException('signal is aborted without reason','AbortError')));finish=resolve;
 }));
 const url=historyUrl('a'),work=cache.load(url);await new Promise(r=>setImmediate(r));
 cache.invalidate('a');finish(Response.json(dto('a')));
 assert.equal((await work).sessionId,'a');assert.equal(cache.peek(url),undefined);
});
test('invalidated or unauthorized requests cannot repopulate browser history',async()=>{
 let finish;const cache=createHistoryClientCache(()=>new Promise(r=>{finish=r}));const url=historyUrl('a'),work=cache.load(url);await new Promise(r=>setImmediate(r));cache.invalidate('a');finish(Response.json(dto('a')));await work;assert.equal(cache.peek(url),undefined);
 let denied=false;const other=createHistoryClientCache(async()=>denied?new Response('',{status:401}):Response.json(dto('a')));
 await other.load(url);await new Promise(r=>setTimeout(r,320));denied=true;await assert.rejects(other.load(url));assert.equal(other.peek(url),undefined);
});
test('a live session before its first transcript flush has empty history, not 404, and is not cached',async t=>{
 cookie=(await useTestWebLogin(t)).cookie;
 const dir=await mkdtemp(join(tmpdir(),'history-unpersisted-')),id=randomUUID(),path=join(dir,id+'.jsonl'),context={params:Promise.resolve({id})};
 t.after(()=>rm(dir,{recursive:true,force:true}));cacheSessionPath(id,path);
 assert.equal((await GET(request(id),context)).status,404);
 const sessions=globalThis.__ompWebSessions??=new Map();sessions.set(id,{isAlive:()=>true,sessionFile:path});t.after(()=>sessions.delete(id));
 const response=await GET(request(id),context),data=await response.json();
 assert.equal(response.status,200);assert.equal(response.headers.get('etag'),null);assert.equal(data.unpersisted,true);
 assert.equal(data.sessionId,id);assert.deepEqual(data.context.messages,[]);assert.deepEqual(data.context.entryIds,[]);
 sessions.set(id,{isAlive:()=>false,sessionFile:path});assert.equal((await GET(request(id),context)).status,404);
 const cache=createHistoryClientCache(async()=>Response.json({...dto('a'),unpersisted:true})),url=historyUrl('a');
 assert.equal((await cache.load(url)).unpersisted,true);assert.equal(cache.peek(url),undefined);
});

const turnDto=(id,ids,extra={})=>({...dto(id),leafId:ids.at(-1),context:{messages:ids.map(entry=>({role:'user',content:entry})),entryIds:ids,thinkingLevel:'off',model:null},page:{version:'v1',before:null,total:ids.length,prefix:{totalMessages:0},turns:[],cursor:'cursor-1'},...extra});
const tick=()=>new Promise(r=>setImmediate(r));

test('a browser that holds a window receives only the messages appended after it',async t=>{
 const f=await fixture(t),context={params:Promise.resolve({id:f.id})};
 const first=await (await GET(request(f.id),context)).json();assert.ok(first.page.cursor);
 const append=(id,parentId,role)=>appendFile(f.path,JSON.stringify({type:'message',id,parentId,timestamp:'2026-01-01T00:00:01Z',message:{role,content:[{type:'text',text:id}],...(role==='assistant'?{model:'m',provider:'synthetic',usage:{input:1,output:1}}:{})}})+'\n');
 await append('n0','e179','user');await append('n1','n0','assistant');
 const response=await GET(request(f.id,'',{'X-OMP-History-Cursor':first.page.cursor}),context),delta=await response.json();
 assert.ok(response.headers.get('etag'));assert.equal(delta.page,undefined);
 assert.deepEqual(delta.context.entryIds,['n0','n1']);assert.equal(delta.leafId,'n1');
 assert.deepEqual([delta.delta.from,delta.delta.total],[180,182]);
 // The merged window continues from the delta's own cursor.
 await append('n2','n1','user');
 const next=await (await GET(request(f.id,'',{'X-OMP-History-Cursor':delta.delta.cursor}),context)).json();
 assert.deepEqual(next.context.entryIds,['n2']);assert.equal(next.delta.from,182);
 // Without a usable cursor the whole window is sent, exactly as before.
 for(const cursor of ['','nonsense',first.page.cursor.replace(/.$/,c=>c==='0'?'1':'0')]){
  const full=await (await GET(request(f.id,'',{'X-OMP-History-Cursor':cursor}),context)).json();
  assert.equal(full.delta,undefined);assert.equal(full.page.total,183);assert.equal(full.context.entryIds.at(-1),'n2');
 }
});

test('a changed branch, a replaced file or a grown window is sent whole again',async t=>{
 const f=await fixture(t,40),context={params:Promise.resolve({id:f.id})};
 const first=await (await GET(request(f.id),context)).json(),held={'X-OMP-History-Cursor':first.page.cursor};
 // Another branch below the window's end.
 await appendFile(f.path,JSON.stringify({type:'message',id:'b0',parentId:'e30',timestamp:'2026-01-01T00:00:01Z',message:{role:'user',content:'branch'}})+'\n');
 const branched=await (await GET(request(f.id,'',held),context)).json();
 assert.equal(branched.delta,undefined);assert.equal(branched.context.entryIds.at(-1),'b0');
 // The same entries in another file are not a continuation.
 const replaced=await (await GET(request(f.id,'',{'X-OMP-History-Cursor':first.page.cursor.replace(/^[0-9a-f]{16}/,'0'.repeat(16))}),context)).json();
 assert.equal(replaced.delta,undefined);assert.ok(replaced.page);
 // Far more turns than a fresh window holds: fold the older ones again.
 const g=await fixture(t,20),start=await (await GET(request(g.id),{params:Promise.resolve({id:g.id})})).json();
 for(let i=20;i<60;i++)g.entries.push({type:'message',id:'e'+i,parentId:'e'+(i-1),timestamp:'2026-01-01T00:00:00Z',message:{role:i%2?'assistant':'user',content:[{type:'text',text:'more '+i}],...(i%2?{model:'m',provider:'synthetic'}:{})}});
 await appendFile(g.path,g.entries.slice(21).map(e=>JSON.stringify(e)).join('\n')+'\n');
 const grown=await (await GET(request(g.id,'',{'X-OMP-History-Cursor':start.page.cursor}),{params:Promise.resolve({id:g.id})})).json();
 assert.equal(grown.delta,undefined);assert.equal(grown.context.messages.length,20);assert.equal(grown.page.turns.length,20);
});

test('the browser appends a delta to its snapshot and keeps the list when nothing was added',async()=>{
 const replies=[
  Response.json(turnDto('a',['e0','e1']),{headers:{etag:'"1"'}}),
  Response.json({...dto('a'),leafId:'e2',context:{messages:[{role:'user',content:'e2'}],entryIds:['e2'],thinkingLevel:'high',model:null},delta:{from:2,version:'v2',total:3,cursor:'cursor-2'}},{headers:{etag:'"2"'}}),
  Response.json({...dto('a'),leafId:'e3',context:{messages:[],entryIds:[],thinkingLevel:'high',model:null},delta:{from:3,version:'v3',total:3,cursor:'cursor-3'}},{headers:{etag:'"3"'}}),
  Response.json({...dto('a'),context:{messages:[],entryIds:[],thinkingLevel:'off',model:null},delta:{from:9,version:'v4',total:9,cursor:'cursor-4'}},{headers:{etag:'"4"'}}),
  Response.json(turnDto('a',['e0']),{headers:{etag:'"5"'}}),
 ],sent=[];
 const cache=createHistoryClientCache(async(_url,options)=>{sent.push(options.headers);return replies.shift();}),url=historyUrl('a');
 const first=await cache.load(url),second=await cache.load(url);
 assert.equal(sent[0]['X-OMP-History-Cursor'],undefined);assert.equal(sent[1]['X-OMP-History-Cursor'],'cursor-1');assert.equal(sent[1]['If-None-Match'],'"1"');
 assert.deepEqual(second.context.entryIds,['e0','e1','e2']);assert.equal(second.context.messages[0],first.context.messages[0]);
 assert.equal(second.leafId,'e2');assert.equal(second.page.total,3);assert.equal(second.delta,undefined);assert.equal(cache.peek(url),second);
 const third=await cache.load(url);assert.equal(third.context.messages,second.context.messages);assert.equal(third.page.cursor,'cursor-3');
 // A delta that does not continue the snapshot is refused, and the next read starts over.
 await assert.rejects(cache.load(url));
 const fresh=await cache.load(url);assert.deepEqual(sent[4],{});assert.deepEqual(fresh.context.entryIds,['e0']);
});

test('new messages keep the old snapshot on display; deletion and 404 remove it',async()=>{
 let status=200;const cache=createHistoryClientCache(async()=>status===200?Response.json(turnDto('a',['e0']),{headers:{etag:'"1"'}}):new Response('',{status})),url=historyUrl('a');
 const snapshot=await cache.load(url);cache.invalidate('a');assert.equal(cache.peek(url),snapshot);
 cache.forget('a');assert.equal(cache.peek(url),undefined);
 cache.remember(url,snapshot);assert.equal(cache.peek(url),undefined,'a deleted conversation is not remembered when its view closes');
 await cache.load(url);assert.ok(cache.peek(url));
 status=404;await assert.rejects(cache.load(url),{status:404});assert.equal(cache.peek(url),undefined);
});

test('leaving a conversation remembers messages its snapshot does not have yet',async()=>{
 let reply=()=>Response.json(turnDto('a',['e0']),{headers:{etag:'"1"'}});
 const cache=createHistoryClientCache(async()=>reply()),url=historyUrl('a'),snapshot=await cache.load(url);
 cache.remember(url,{...snapshot,context:{...snapshot.context}});assert.equal(cache.peek(url),snapshot,'nothing new to remember');
 const view={...snapshot,context:{...snapshot.context,messages:[...snapshot.context.messages,{role:'user',content:'just sent'}]}};
 cache.remember(url,view);assert.equal(cache.peek(url),view);
 // The server's answer, not the remembered view, is what a load returns.
 reply=()=>new Response(null,{status:304});assert.equal(await cache.load(url),snapshot);
 reply=()=>Response.json(turnDto('a',['e0','e1']),{headers:{etag:'"2"'}});
 const current=await cache.load(url);assert.equal(cache.peek(url),current);
 // A new chat whose transcript is not written yet has only its view.
 const fresh=historyUrl('new');cache.remember(fresh,{...view,sessionId:'new'});assert.equal(cache.peek(fresh).sessionId,'new');
});

function network(){
 const requests=[];
 const fetcher=(url,options)=>new Promise((resolve,reject)=>{
  const id=decodeURIComponent(new URL(url,'http://localhost').pathname.split('/').at(-1));
  const item={id,options,aborted:false,reply:()=>resolve(Response.json(turnDto(id,['e0']),{headers:{etag:'"1"'}}))};
  options.signal.addEventListener('abort',()=>{item.aborted=true;reject(options.signal.reason);});requests.push(item);
 });
 return {requests,fetcher};
}
test('switching away keeps the download for the cache, unless the next conversation has nothing to show',async()=>{
 const {requests,fetcher}=network(),cache=createHistoryClientCache(fetcher);
 const open=id=>{const controller=new AbortController(),work=cache.load(historyUrl(id),{signal:controller.signal});work.catch(()=>{});return {controller,work};};
 const a=open('a');await tick();assert.equal(cache.busy(),true);
 a.controller.abort();assert.equal(requests[0].aborted,false);assert.equal(cache.busy(),false);
 requests[0].reply();await a.work;assert.ok(cache.peek(historyUrl('a')),'finished in the background');
 const b=open('b');await tick();b.controller.abort();
 const back=open('a');await tick();assert.equal(requests[1].aborted,false,'a is on screen already, so b may continue');
 const c=open('c');await tick();assert.equal(requests[1].aborted,true,'c has nothing to show: b gives way');
 await assert.rejects(b.work,{name:'AbortError'});
 assert.equal(requests[2].id,'a');assert.equal(requests[2].aborted,false,'a conversation someone waits for is never dropped');
 requests[2].reply();requests[3].reply();await Promise.all([back.work,c.work]);
 // Coming back joins the same download instead of starting another.
 const d=open('d');await tick();d.controller.abort();const again=open('d');await tick();assert.equal(requests.length,5);requests[4].reply();await again.work;
});

test('a response outdated by a newer message is dropped once nobody waits for it',async()=>{
 const {requests,fetcher}=network(),cache=createHistoryClientCache(fetcher),url=historyUrl('a');
 const first=new AbortController(),old=cache.load(url,{signal:first.signal});old.catch(()=>{});await tick();
 cache.invalidate('a');assert.equal(requests[0].aborted,false,'its caller still gets an answer');
 const current=cache.load(url);await tick();assert.equal(requests.length,2,'a newer read never shares the outdated response');
 first.abort();assert.equal(requests[0].aborted,true);await assert.rejects(old,{name:'AbortError'});
 requests[1].reply();assert.equal(cache.peek(url)===undefined,true);assert.equal(await current,cache.peek(url));
});

test('prefetches are low priority, never count as waiting, and give way to an opened conversation',async()=>{
 const {requests,fetcher}=network(),cache=createHistoryClientCache(fetcher);
 const ahead=cache.load(historyUrl('next'),{background:true});ahead.catch(()=>{});await tick();
 assert.equal(requests[0].options.priority,'low');assert.equal(cache.busy(),false);
 const opened=cache.load(historyUrl('opened'));await tick();
 assert.equal(requests[0].aborted,true);await assert.rejects(ahead,{name:'AbortError'});
 requests[1].reply();await opened;
 // Opening the conversation that is being prefetched takes the request over.
 const second=cache.load(historyUrl('second'),{background:true});await tick();
 const taken=cache.load(historyUrl('second'));await tick();assert.equal(requests.length,3);assert.equal(cache.busy(),true);
 requests[2].reply();assert.equal(await taken,await second);
});

test('a connection that delivers nothing is given up, so a retry can start',async()=>{
 const progress=[];let body;
 const hang=createHistoryClientCache(()=>new Promise(()=>{}),undefined,undefined,{firstByte:20,idle:20});
 await assert.rejects(hang.load(historyUrl('a')),{name:'HistoryStalledError'});assert.equal(hang.peek(historyUrl('a')),undefined);assert.equal(hang.busy(),false);
 const stall=createHistoryClientCache(async()=>new Response(new ReadableStream({start(c){body=c;c.enqueue(new TextEncoder().encode('{"part'));}})),undefined,undefined,{firstByte:20,idle:20});
 await assert.rejects(stall.load(historyUrl('a'),{onProgress:bytes=>progress.push(bytes)}),{name:'HistoryStalledError'});
 assert.deepEqual(progress,[6]);assert.ok(body);
});

function memoryDisk(records={}){
 const map=new Map(Object.entries(records)),log=[];
 return {map,log,store:{read:async key=>{log.push(['read',key]);return map.get(key);},write:(key,value)=>{log.push(['write',key]);map.set(key,value);},remove:prefix=>{log.push(['remove',prefix]);for(const key of [...map.keys()])if(key.startsWith(prefix))map.delete(key);}}};
}
const withDisk=(fetcher,disk)=>createHistoryClientCache(fetcher,undefined,undefined,undefined,disk.store);

test('after a reload the disk copy shows first and is then revalidated, as a delta when it changed',async()=>{
 const url=historyUrl('a'),disk=memoryDisk({[url]:{data:turnDto('a',['e0','e1']),etag:'"1"',bytes:300,viewBytes:0}}),sent=[],order=[];
 const cache=withDisk(async(_url,options)=>{sent.push(options.headers);order.push('network');return sent.length>1?new Response(null,{status:304}):Response.json({...dto('a'),leafId:'e2',context:{messages:[{role:'user',content:'e2'}],entryIds:['e2'],thinkingLevel:'off',model:null},delta:{from:2,version:'v2',total:3,cursor:'cursor-2'}},{headers:{etag:'"2"'}});},disk);
 const data=await cache.load(url,{onSnapshot:snapshot=>order.push(snapshot.context.entryIds.join())});
 assert.deepEqual(order,['e0,e1','network']);
 assert.equal(sent[0]['If-None-Match'],'"1"');assert.equal(sent[0]['X-OMP-History-Cursor'],'cursor-1');
 assert.deepEqual(data.context.entryIds,['e0','e1','e2']);assert.equal(disk.map.get(url).data,data);assert.equal(disk.map.get(url).etag,'"2"');
 await cache.load(url);assert.equal(disk.log.filter(([action])=>action==='read').length,1,'RAM answers from then on');
});

test('a disk copy stays on screen when the network fails, and a missing one changes nothing',async()=>{
 const url=historyUrl('a'),shown=[],disk=memoryDisk({[url]:{data:turnDto('a',['e0']),etag:'"1"',bytes:100,view:turnDto('a',['e0','just sent']),viewBytes:50}});
 const cache=withDisk(async()=>{throw new TypeError('Failed to fetch');},disk);
 await assert.rejects(cache.load(url,{onSnapshot:snapshot=>shown.push(snapshot.context.entryIds.at(-1))}));
 assert.deepEqual(shown,['just sent']);assert.equal(cache.peek(url).context.entryIds.at(-1),'just sent');
 await assert.rejects(cache.load(historyUrl('b'),{onSnapshot:()=>assert.fail('nothing to show')}));
 assert.equal(cache.peek(historyUrl('b')),undefined);
});

test('what is forgotten in a tab is removed from disk; previewed branches are never stored',async()=>{
 let status=200;const url=historyUrl('a'),disk=memoryDisk();
 const cache=withDisk(async()=>status===200?Response.json(turnDto('a',['e0']),{headers:{etag:'"1"'}}):new Response('',{status}),disk);
 await cache.load(historyUrl('a',{leafId:'e0'}));assert.equal(disk.map.size,0);
 const snapshot=await cache.load(url);assert.equal(disk.map.get(url).data,snapshot);
 cache.remember(url,{...snapshot,context:{...snapshot.context,messages:[...snapshot.context.messages,{role:'user',content:'new'}]}});
 assert.equal(disk.map.get(url).view.context.messages.length,2);
 cache.forget('a');assert.equal(disk.map.size,0);
 const reads=disk.log.filter(([action])=>action==='read').length;
 await cache.load(url);assert.equal(disk.log.filter(([action])=>action==='read').length,reads,'a forgotten conversation is not read back');
 assert.equal(disk.map.size,1);status=404;await assert.rejects(cache.load(url));assert.equal(disk.map.size,0);
 status=200;await cache.load(url);disk.map.clear();cache.persist();assert.ok(disk.map.get(url),'turning the disk cache on stores what the tab holds');
});

test('a disk copy that a delta does not continue is dropped instead of failing every reload',async()=>{
 const url=historyUrl('a'),disk=memoryDisk({[url]:{data:turnDto('a',['e0']),etag:'"1"',bytes:100,viewBytes:0}});
 const replies=[Response.json({...dto('a'),delta:{from:9,version:'v',total:9,cursor:'c'}}),Response.json(turnDto('a',['e0','e1']))],sent=[];
 const cache=withDisk(async(_url,options)=>{sent.push(options.headers);return replies.shift();},disk);
 await assert.rejects(cache.load(url));assert.equal(disk.map.size,0);
 assert.deepEqual((await cache.load(url)).context.entryIds,['e0','e1']);assert.deepEqual(sent[1],{});
});
