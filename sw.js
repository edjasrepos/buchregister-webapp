// Service Worker (Bau 2dcedb2149167973): hält nur die App-Dateien auf dem Gerät, damit sie schnell startet.
// Buchdaten, GitHub und Gemini laufen immer übers Netz; fremde Adressen werden nicht angefasst.
var BAU='2dcedb2149167973';
var BEREICH=new URL(self.registration.scope).pathname;
var PRAEFIX='buchregister:'+BEREICH+':';
var SPEICHER=PRAEFIX+BAU;
var DATEIEN=["./","app.js","ebook.js","style.css","manifest.webmanifest","icon-192.png","icon-512.png"];
self.addEventListener('install',function(e){
  e.waitUntil(caches.open(SPEICHER).then(function(c){
    return c.addAll(DATEIEN.map(function(u){ return new Request(u,{cache:'reload'}); }));
  }));
});
// neue Version erst übernehmen, wenn auf „Neue Version – tippen zum Laden“ getippt wurde
self.addEventListener('message',function(e){ if(e.data==='uebernehmen') self.skipWaiting(); });
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(k){
    return Promise.all(k.filter(function(n){ return n.indexOf(PRAEFIX)===0&&n!==SPEICHER; }).map(function(n){ return caches.delete(n); }));
  }).then(function(){ return self.clients.claim(); }));
});
self.addEventListener('fetch',function(e){
  var r=e.request, u=new URL(r.url);
  if(r.method!=='GET'||u.origin!==self.location.origin||u.pathname.indexOf(BEREICH)!==0) return;
  var ziel=r.mode==='navigate'?new URL('./',self.registration.scope).href:r;
  e.respondWith(caches.open(SPEICHER).then(function(c){
    return c.match(ziel,{ignoreSearch:true}).then(function(t){ return t||fetch(r); });
  }));
});
