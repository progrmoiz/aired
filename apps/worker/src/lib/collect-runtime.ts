/**
 * window.aired, the data layer's script API, put into a published page
 * before its own scripts (like the sandbox shim). Only pages whose HTML
 * names aired.collect, aired.data, aired.db, aired.room or aired.viewer get
 * it (usesDataLayer), so every other page is served as before, with no
 * cookie and no token.
 *
 *   aired.collect.save(record, { key })  → Promise<entry>
 *   aired.collect.mine()                 → Promise<entry[]>  this viewer's own
 *   aired.collect.all()                  → Promise<entry[]>  everyone's, when the owner made results public
 *   aired.collect.remove(idOrKey)        → Promise<boolean>
 *   aired.collect.notice                 the sentence to show viewers
 *   aired.data.get()                     → Promise<data | null>  what update_data pushed
 *   aired.data.subscribe(fn)             → unsubscribe; fn(data) now and on every push
 *   aired.data.get(name)                 → Promise<value | null>  a named dataset (lib/page-data-write.ts)
 *   aired.data.subscribe(name, fn)       → unsubscribe; fn(value, meta) now and on every write
 *   aired.viewer                         { id, kind, email?, name? } (lib/viewer-identity.ts);
 *                                        its toString() and toJSON() give the id, as the plain
 *                                        id it used to be did. null on pages without an owner.
 *   aired.viewer.requireSignIn()         → Promise<viewer>; shows "Sign in to save as you"
 *   aired.db.collection(path)            add, set, update, delete, get, list, where, orderBy,
 *                                        (a row: { id, data, author, editor, mine, created_at, updated_at })
 *                                        limit, onSnapshot (routes/page-db.ts, lib/db-rules.ts)
 *   aired.room.presence(state) / onPeers(fn) / emit(event, data) / on(event, fn)
 *   aired.sources.connect(name)          → Promise<state>; opens aired's own page where this viewer
 *                                        connects their account to a per-viewer source
 *                                        (lib/viewer-sources.ts), resolves once connected
 *   aired.sources.status(name)           → Promise<state> { connected, status, rows_mode, rows?, … }
 *   aired.sources.refresh(name)          → Promise<state>, running the tool for this viewer now
 *   aired.sources.disconnect(name)       → Promise<boolean>
 *   For a per-viewer source, aired.data.get(name) / subscribe(name, fn) give this viewer's own
 *   rows (rows mode "page"; null in "private", where only aired's page shows them) and a meta
 *   with per_viewer, connected, status and connect_url.
 *
 * Pushed when it can be: the live channel (lib/live-channel.ts) brings
 * db changes, data and dataset signals within a second; while it's down
 * this falls back to polling (data every LIVE_DATA_POLL_SECONDS, watched
 * collections every DB_POLL_SECONDS), and catches up when it comes back.
 *
 * The tokens (lib/collect-token.ts for collect and data, lib/viewer-identity.ts
 * for db) live in this closure. Calls go to /c/:id/* as text/plain POSTs: a
 * simple CORS request, so no preflight, and no cookies (the page's origin
 * is opaque). Errors reject with an Error whose .code says why
 * (sign_in_required, closed, limit, rate_limited, blocked, too_large,
 * invalid_record, private, expired, unavailable; for db also forbidden,
 * not_yours, wrong_id, not_found, exists, invalid_query).
 *
 * Elements with a data-aired-notice attribute get the notice text.
 */

import { LIVE_DATA_POLL_SECONDS } from "./collect-limits.ts";
import { DB_POLL_SECONDS } from "./db-limits.ts";

/** Whether the page uses the data layer: it names aired.collect, aired.data, aired.db, aired.room, aired.viewer or aired.sources. */
export function usesDataLayer(html: string): boolean {
  return /\baired\s*\.\s*(?:collect|data|db|room|viewer|sources)\b/.test(html);
}

export const VIEWER_NOTICE = "This page saves what you enter here. Its owner can see it.";

export type RuntimeViewer = { id: string; kind: "anonymous" | "email" | "aired"; email: string | null; name: string | null };

export type RuntimeConfig =
  | {
      enabled: true;
      origin: string;
      id: string;
      token: string;
      viewer: string;
      /** Where the page itself opens (lib/pages-origin.ts pageBase), for links to aired's pages about it. Default: origin. */
      pageOrigin?: string;
      /** aired.db and the viewer object: the db token and who the viewer is. */
      db?: { token: string; viewer: RuntimeViewer };
    }
  | { enabled: false; reason: "sign_in_required" };

/** A JSON value safe inside <script>: no </script>, no <!--, no line separators. */
export function scriptJson(v: unknown): string {
  return JSON.stringify(v)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function collectRuntime(config: RuntimeConfig): string {
  const cfg = config.enabled
    ? { on: true, base: `${config.origin}/c/${encodeURIComponent(config.id)}`, page: `${config.pageOrigin ?? config.origin}/p/${encodeURIComponent(config.id)}`, token: config.token, viewer: config.viewer }
    : { on: false, reason: config.reason };
  const db = config.enabled && config.db
    ? {
        on: true,
        token: config.db.token,
        me: { id: config.db.viewer.id, kind: config.db.viewer.kind, email: config.db.viewer.email, name: config.db.viewer.name },
        signIn: `${config.origin}/p/${encodeURIComponent(config.id)}/as-me`,
      }
    : { on: false };
  return `<script>(function(){
var C=${scriptJson(cfg)},F=window.fetch&&window.fetch.bind(window),N=${scriptJson(VIEWER_NOTICE)};
var D=${scriptJson(db)},CH=window.__airedCh||null,d=document;
function fail(code,msg){var e=new Error(msg||code);e.code=code;return e}
function later(e){setTimeout(function(){throw e})}
function post(path,token,body){
if(!C.on)return Promise.reject(fail(C.reason,"This page needs an owner signed in to aired to save data. Publish it from an aired account."));
if(!F)return Promise.reject(fail("unavailable","fetch is not available"));
var b={token:token};for(var k in body)b[k]=body[k];
return F(C.base+"/"+path,{method:"POST",headers:{"Content-Type":"text/plain"},body:JSON.stringify(b),credentials:"omit",cache:"no-store"})
.then(function(r){return r.json().catch(function(){return{}}).then(function(j){if(!r.ok)throw fail(j.code||"unavailable",j.error||("aired answered "+r.status));return j})},
function(){throw fail("unavailable","Couldn't reach aired. Check the connection and try again.")})}
function call(op,body){return post(op,C.token,body)}
function dcall(op,body){if(C.on&&!D.on)return Promise.reject(fail("unavailable","Reload the page to use aired.db."));return post("db/"+op,D.token,body)}
function live(){return !!(CH&&CH.open())}
var collect={notice:N,
save:function(record,opts){return call("save",{record:record,key:opts&&opts.key!=null?opts.key:null}).then(function(j){return j.entry})},
mine:function(){return call("mine",{}).then(function(j){return j.entries})},
all:function(){return call("all",{}).then(function(j){return j.entries})},
remove:function(idOrKey){return call("remove",{id:String(idOrKey)}).then(function(j){return j.removed})}};
var ver=-1,last=null,subs=[],timer=null,named={};
function pull(){return call("data",{since:ver}).then(function(j){if(j.changed!==false){ver=j.version;last=j.data;
for(var i=0;i<subs.length;i++){try{subs[i](last)}catch(e){later(e)}}
try{window.dispatchEvent(new CustomEvent("aired:data",{detail:last}))}catch(_){}}return last})}
function vs(name,refresh){if(!C.on)return Promise.reject(fail(C.reason,"This page needs an owner signed in to aired."));
if(!D.on)return Promise.reject(fail("unavailable","Reload the page to use aired.sources."));
return post("vsource",D.token,{name:name,refresh:!!refresh}).then(function(j){var s=named[name];if(s){s.pv=true;s.state=j;
var m={per_viewer:true,connected:!!j.connected,status:j.status,rows_mode:j.rows_mode,app:j.app,connect_url:j.connect_url,updated_at:j.updated_at||null,error:j.error||null};
if(j.meta)for(var k in j.meta)if(!(k in m))m[k]=j.meta[k];
if(j.version!==s.v||!s.meta||s.meta.connected!==m.connected||s.meta.status!==m.status){s.v=j.version;s.val=j.rows===undefined?null:j.rows;s.meta=m;
for(var i=0;i<s.subs.length;i++){try{s.subs[i](s.val,s.meta)}catch(e){later(e)}}}}return j})}
function pullViewer(name){return vs(name,false).then(function(){var s=named[name];return s?s.val:null})}
function pullNamed(name){var s=named[name];if(!s)return Promise.resolve(null);
if(s.pv)return pullViewer(name);
return call("dataset",{name:name,since:s.v}).then(function(j){if(j.per_viewer){s.pv=true;return pullViewer(name)}if(j.changed!==false){s.v=j.version;s.val=j.value;s.meta=j.meta||null;
for(var i=0;i<s.subs.length;i++){try{s.subs[i](s.val,s.meta)}catch(e){later(e)}}}return s.val})}
function tick(){if(d.visibilityState==="hidden")return;for(var v in named)if(named[v].pv&&named[v].subs.length&&!(named[v].state&&named[v].state.connected))pullViewer(v).catch(function(){});
if(live())return;if(subs.length)pull().catch(function(){});for(var n in named)if(named[n].subs.length&&!named[n].pv)pullNamed(n).catch(function(){})}
function start(){if(timer||!C.on)return;timer=setInterval(tick,${LIVE_DATA_POLL_SECONDS * 1000});
d.addEventListener("visibilitychange",function(){if(d.visibilityState==="visible")tick()})}
function slot(name){return named[name]||(named[name]={v:-1,val:null,meta:null,subs:[]})}
var data={get:function(name){if(name===undefined)return ver>=0?Promise.resolve(last):pull();var s=slot(String(name));return s.v>=0?Promise.resolve(s.val):pullNamed(String(name))},
subscribe:function(name,fn){if(typeof name==="function"){fn=name;name=undefined}if(typeof fn!=="function")throw new TypeError("subscribe takes a function");
if(name===undefined){subs.push(fn);
if(ver>=0){try{fn(last)}catch(e){later(e)}}else pull().catch(function(){});start();
return function(){subs=subs.filter(function(f){return f!==fn})}}
var s=slot(String(name));s.subs.push(fn);if(s.v>=0){try{fn(s.val,s.meta)}catch(e){later(e)}}else pullNamed(String(name)).catch(function(){});start();
return function(){s.subs=s.subs.filter(function(f){return f!==fn})}}};
var me=D.on?D.me:null,viewer=null;
if(C.on){me=me||{id:C.viewer,kind:"anonymous",email:null,name:null};viewer={id:me.id,kind:me.kind};if(me.email)viewer.email=me.email;if(me.name)viewer.name=me.name;
var pill=null;
function showPill(label){if(pill||!d.documentElement)return;pill=d.createElement("aired-sign-in");var root=pill.attachShadow?pill.attachShadow({mode:"closed"}):pill;
var b=d.createElement("button");b.type="button";b.textContent=label||"Sign in to save as you";
b.setAttribute("style","all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;cursor:pointer;padding:9px 14px;border-radius:999px;font:500 13px/1.2 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;background:#0a0a0b;color:#fff;box-shadow:0 6px 20px rgba(10,10,11,.25)");
b.addEventListener("click",function(e){if(!e.isTrusted)return;location.assign(D.signIn)});root.appendChild(b);(d.body||d.documentElement).appendChild(pill)}
Object.defineProperty(viewer,"requireSignIn",{value:function(opts){if(me.kind!=="anonymous")return Promise.resolve(viewer);
if(!D.on||!D.signIn)return Promise.reject(fail("unavailable","Reload the page to sign in."));
var go=function(){showPill(opts&&typeof opts.label==="string"?opts.label.slice(0,60):null)};if(d.readyState==="loading")d.addEventListener("DOMContentLoaded",go);else go();
return new Promise(function(){})}});
Object.defineProperty(viewer,"toString",{value:function(){return me.id}});
Object.defineProperty(viewer,"toJSON",{value:function(){return me.id}});
Object.freeze(viewer)}
function row(r){return{id:r.id,data:r.data,author:r.author,editor:r.editor||r.author,mine:!!(me&&r.author&&r.author.id===me.id),created_at:r.created_at,updated_at:r.updated_at}}
var watchers=[],dbVer=-1,pollT=0;
function watchedSet(){var s={},out=[];for(var i=0;i<watchers.length;i++)if(!s[watchers[i].q.p]){s[watchers[i].q.p]=1;out.push(watchers[i].q.p)}return out}
function resub(){if(CH)CH.send({t:"sub",c:watchedSet()})}
function simple(q){return q.w.length===0&&!q.o&&!q.l}
function emitW(w){try{w.fn(w.rows.slice())}catch(e){later(e)}}
function refresh(w){if(w.dead)return;if(w.busy){w.again=true;return}w.busy=true;
w.q.list().then(function(rows){w.busy=false;if(w.dead)return;w.rows=rows;emitW(w);if(w.again){w.again=false;refresh(w)}},
function(e){w.busy=false;if(w.err){try{w.err(e)}catch(x){later(x)}}})}
function soon(w){clearTimeout(w.t);w.t=setTimeout(function(){refresh(w)},150)}
function apply(c,op,id,r){for(var i=0;i<watchers.length;i++){var w=watchers[i];if(w.q.p!==c)continue;
if(!simple(w.q)||!w.rows){soon(w);continue}
var at=-1;for(var j=0;j<w.rows.length;j++)if(w.rows[j].id===id){at=j;break}
if(op==="del"){if(at<0)continue;w.rows.splice(at,1)}else if(at>=0)w.rows[at]=row(r);else w.rows.push(row(r));emitW(w)}}
function poll(){if(!watchers.length||live()||d.visibilityState==="hidden")return;
dcall("version",{c:watchedSet()}).then(function(j){var v=JSON.stringify(j.stamps||{});if(v!==dbVer){var first=dbVer===-1;dbVer=v;if(!first)for(var i=0;i<watchers.length;i++)refresh(watchers[i])}},function(){})}
function startPoll(){if(pollT)return;pollT=setInterval(poll,${DB_POLL_SECONDS * 1000});poll()}
function Q(p,w,o,l){this.p=p;this.w=w||[];this.o=o||null;this.l=l||0}
function q(x){return{where:x.w,orderBy:x.o,limit:x.l||null}}
function sid(id){return id===undefined?(me?me.id:""):String(id)}
Q.prototype.where=function(f,op,v){return new Q(this.p,this.w.concat([{field:String(f),op:String(op),value:v}]),this.o,this.l)};
Q.prototype.orderBy=function(f,dir){return new Q(this.p,this.w,{field:String(f),dir:dir==="desc"?"desc":"asc"},this.l)};
Q.prototype.limit=function(n){return new Q(this.p,this.w,this.o,Math.max(1,Math.floor(Number(n))||1))};
Q.prototype.list=function(){return dcall("list",{c:this.p,q:q(this)}).then(function(j){return j.rows.map(row)})};
Q.prototype.get=function(id){return dcall("get",{c:this.p,id:sid(id)}).then(function(j){return j.row?row(j.row):null})};
function wrote(c){return function(j){if(j.row)apply(c,"put",j.row.id,j.row);return row(j.row)}}
Q.prototype.add=function(v){return dcall("add",{c:this.p,data:v}).then(wrote(this.p))};
Q.prototype.set=function(id,v){if(v===undefined&&id!==null&&typeof id==="object"){v=id;id=undefined}return dcall("set",{c:this.p,id:sid(id),data:v}).then(wrote(this.p))};
Q.prototype.update=function(id,v){if(v===undefined&&id!==null&&typeof id==="object"){v=id;id=undefined}return dcall("update",{c:this.p,id:sid(id),data:v}).then(wrote(this.p))};
Q.prototype["delete"]=function(id){var c=this.p,i=sid(id);return dcall("delete",{c:c,id:i}).then(function(j){if(j.deleted)apply(c,"del",i);return j.deleted})};
Q.prototype.onSnapshot=function(fn,err){if(typeof fn!=="function")throw new TypeError("onSnapshot takes a function");
var w={q:this,fn:fn,err:typeof err==="function"?err:null,rows:null,busy:false,again:false,dead:false,t:0};watchers.push(w);resub();refresh(w);startPoll();
return function(){w.dead=true;clearTimeout(w.t);watchers=watchers.filter(function(x){return x!==w});resub()}};
var db={collection:function(path){return new Q(String(path))}};
var joined=false,myState,hasState=false,myPeer=null,peers=[],pmap={},peerSubs=[],events={};
function join(){if(joined)return;joined=true;if(CH)CH.send({t:"join"})}
var room={presence:function(state){hasState=true;myState=state;joined=true;if(CH)CH.send({t:"presence",state:state});if(myPeer&&pmap[myPeer]){pmap[myPeer].state=state;firePeers()}return room},
onPeers:function(fn){if(typeof fn!=="function")throw new TypeError("onPeers takes a function");peerSubs.push(fn);join();try{fn(peers.slice())}catch(e){later(e)}
return function(){peerSubs=peerSubs.filter(function(f){return f!==fn})}},
emit:function(e,v){join();return CH?CH.send({t:"emit",e:String(e),d:v===undefined?null:v}):false},
on:function(e,fn){if(typeof fn!=="function")throw new TypeError("on takes a function");e=String(e);(events[e]||(events[e]=[])).push(fn);join();
return function(){events[e]=(events[e]||[]).filter(function(f){return f!==fn})}}};
Object.defineProperty(room,"connected",{get:function(){return live()}});
Object.defineProperty(room,"peer",{get:function(){return myPeer}});
if(CH){CH.on("hello",function(m){myPeer=m.peer});
CH.on("db",function(m){if(typeof m.c==="string")apply(m.c,m.op,m.id,m.row)});
CH.on("data",function(m){if(subs.length&&m.v!==ver)pull().catch(function(){})});
CH.on("dataset",function(m){var s=named[m.name];if(s&&s.subs.length&&m.v!==s.v)pullNamed(m.name).catch(function(){})});
CH.on("vsource",function(m){var s=named[m.name];if(s&&s.pv)pullViewer(m.name).catch(function(){})});
function firePeers(){peers=[];for(var k in pmap)peers.push(pmap[k]);for(var i=0;i<peerSubs.length;i++){try{peerSubs[i](peers.slice())}catch(e){later(e)}}}
function toPeer(p){return{peer:p.peer,id:p.id,kind:p.kind,name:p.name||null,state:p.state===undefined?null:p.state,me:p.peer===myPeer}}
CH.on("peers",function(m){pmap={};var l=m.peers||[];for(var i=0;i<l.length;i++)pmap[l[i].peer]=toPeer(l[i]);if(myPeer&&joined)pmap[myPeer]={peer:myPeer,id:me?me.id:null,kind:me?me.kind:null,name:me?me.name:null,state:hasState?myState:null,me:true};firePeers()});
CH.on("peer",function(m){if(m.peer&&m.peer.peer){pmap[m.peer.peer]=toPeer(m.peer);firePeers()}});
CH.on("peer_left",function(m){if(pmap[m.peer]){delete pmap[m.peer];firePeers()}});
CH.on("resync",function(){for(var i=0;i<watchers.length;i++)refresh(watchers[i])});
CH.on("emit",function(m){var l=events[m.e];if(!l)return;l=l.slice();for(var i=0;i<l.length;i++){try{l[i](m.d,m.from)}catch(e){later(e)}}});
CH.on("state",function(s){if(s!=="open")return;pmap={};resub();if(hasState)CH.send({t:"presence",state:myState});else if(joined)CH.send({t:"join"});
for(var i=0;i<watchers.length;i++)refresh(watchers[i]);if(subs.length)pull().catch(function(){});for(var n in named)if(named[n].subs.length)pullNamed(n).catch(function(){})})}
var vsrc={status:function(name){return vs(String(name),false)},refresh:function(name){return vs(String(name),true)},
disconnect:function(name){name=String(name);if(!D.on)return Promise.reject(fail("unavailable","Reload the page to use aired.sources."));
return post("vsource/disconnect",D.token,{name:name}).then(function(j){if(named[name]&&named[name].pv)pullViewer(name).catch(function(){});return !!j.disconnected})},
connect:function(name){name=String(name);if(!C.on||!D.on)return Promise.reject(fail("unavailable","Reload the page to connect."));
try{window.open(C.page+"/source/"+encodeURIComponent(name),"_blank","noopener")}catch(e){}
return new Promise(function(res,rej){var n=0,t=setInterval(function(){n++;vs(name,false).then(function(j){if(j.connected){clearInterval(t);res(j)}else if(n>200){clearInterval(t);rej(fail("timeout","Not connected yet."))}},function(e){if(e&&(e.code==="not_found"||e.code==="named_people_only")){clearInterval(t);rej(e)}})},3000)})}};
var a=window.aired&&typeof window.aired==="object"?window.aired:{};a.collect=collect;a.data=data;a.viewer=viewer;a.db=db;a.room=room;
var srcs=a.sources&&typeof a.sources==="object"?a.sources:{};for(var sk in vsrc)srcs[sk]=vsrc[sk];a.sources=srcs;window.aired=a;
function notice(){var els=d.querySelectorAll("[data-aired-notice]");for(var i=0;i<els.length;i++)if(!els[i].textContent)els[i].textContent=N}
if(d.readyState==="loading")d.addEventListener("DOMContentLoaded",notice);else notice();
})();</script>`;
}
