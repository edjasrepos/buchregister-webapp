// Buchregister – App (Einstellungen, Verbindungstest, Sperre ohne Internet, Laden und Speichern der Bücher, Erfassen per Foto, Inhaltsverzeichnis, Bestandsliste und Buchansicht)
'use strict';

// ---------- Einstellungen (nur localStorage dieses Browsers) ----------
// Vorsilbe, weil sich alle Seiten unter edjasrepos.github.io denselben Speicher teilen.
var SPEICHER = 'buchregister:';
var DATEN_REPO = 'edjasrepos/buchregister-daten', DATEN_DATEI = 'daten/buecher.json';
var MODELLE = [
  ['gemini-helium', 'Gemini Helium (empfohlen)'],
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen (Ausweichmodell)'],
  ['gemini-3.5-flash', 'Gemini 3.5 Flash (langsam)']
];
var WARNTAGE = 30;
function lies(name) { try { return localStorage.getItem(SPEICHER + name) || ''; } catch (e) { return ''; } }
function schreib(name, wert) {
  if (wert) localStorage.setItem(SPEICHER + name, wert); else localStorage.removeItem(SPEICHER + name);
}
function modell() {
  var m = lies('modell');
  return MODELLE.some(function (x) { return x[0] === m; }) ? m : MODELLE[0][0];
}
// ganze Tage bis zum eingetragenen Ablaufdatum (JJJJ-MM-TT), null ohne Datum
function tageBisAblauf(datum) {
  var t = /^(\d{4})-(\d\d)-(\d\d)$/.exec(datum);
  if (!t) return null;
  var h = new Date();
  return Math.round((Date.UTC(+t[1], t[2] - 1, +t[3]) - Date.UTC(h.getFullYear(), h.getMonth(), h.getDate())) / 864e5);
}

// ---------- Netz ----------
// Fehler tragen nur eigene Texte, nie Schlüssel oder rohe Antworten.
// senden: Inhalt; opt: { methode (sonst PUT), zeit (ms), signal (Abbruch durch den Nutzer) }
var Netz = { offen: 0, zuletzt: 0 }; // laufende Anfragen: solange lädt sich die App nicht selbst neu
function hole(url, kopf, senden, opt) {
  opt = opt || {}; Netz.offen++;
  var abbruch = new AbortController(), ab = function () { abbruch.abort(); };
  var uhr = setTimeout(ab, opt.zeit || (senden ? 60000 : 20000));
  if (opt.signal) { if (opt.signal.aborted) ab(); opt.signal.addEventListener('abort', ab); }
  var o = { headers: kopf, cache: 'no-store', signal: abbruch.signal };
  if (senden) { o.method = opt.methode || 'PUT'; o.body = JSON.stringify(senden); }
  return fetch(url, o)
    .then(function (r) { return r.text().then(function (t) { return { status: r.status, ok: r.ok, json: alsJson(t) }; }); })
    .catch(function () { throw fehler('netz', 'keine Verbindung'); }) // auch wenn die Antwort mittendrin abreißt
    .finally(function () { Netz.offen--; Netz.zuletzt = Date.now(); clearTimeout(uhr); if (opt.signal) opt.signal.removeEventListener('abort', ab); });
}
function alsJson(t) { try { return JSON.parse(t); } catch (e) { return null; } }
function bytesInBase64(b) {
  var s = '';
  for (var i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
  return btoa(s);
}
function fehler(art, text) { var e = new Error(text); e.art = art; return e; }

// ---------- Bücher laden und speichern (GitHub, daten/buecher.json) ----------
// Nichts davon bleibt auf dem Gerät. Jedes Buch wird einzeln gespeichert (ein Commit). GitHub nimmt eine Änderung nur mit
// der SHA des letzten Stands an; hat ein anderes Gerät inzwischen gespeichert, wird neu geladen, nur das eigene Buch
// eingesetzt und noch einmal geschrieben. Wurde dasselbe Buch geändert, wird nie still überschrieben (art 'konflikt').
// o: { datei, dies: Bezeichnung in Meldungen, name(buch): Text im Verlauf, pruefe(buch): Eintrag brauchbar?, darfFehlen: Datei entsteht beim ersten Speichern }
function macheSpeicher(o) {
  var API = 'https://api.github.com/repos/' + DATEN_REPO + '/', DATEI = API + 'contents/' + o.datei, KAPUTT = o.datei.split('/').pop() + ' ist beschädigt';
  var VERSUCHE = 4;
  var stand = null;                    // { sha, buecher }
  var reihe = Promise.resolve();       // Änderungen nacheinander
  var eigene = {};                     // id → geaendert_am eigener Fassungen, bei denen unklar blieb, ob sie ankamen

  function kopf(art) { return { Authorization: 'Bearer ' + lies('pat'), Accept: art || 'application/vnd.github+json' }; }
  function pruefe(a) {
    if (a.status === 401) throw fehler('zugang', 'PAT ungültig oder abgelaufen');
    if (a.status === 429 || (a.status === 403 && /rate limit/i.test(a.json && a.json.message))) throw fehler('grenze', 'GitHub bremst gerade, später noch einmal');
    if (a.status === 403) throw fehler('zugang', 'Zugriff verweigert (Rechte des PAT prüfen: Contents)');
    if (a.status === 404) throw fehler('zugang', 'Datei nicht gefunden – gilt der PAT für buchregister-daten?');
    if (!a.ok) throw fehler('github', 'GitHub antwortet mit Fehler ' + a.status);
    return a.json;
  }
  function ausBase64(t) {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(t.replace(/\s/g, '')), function (c) { return c.charCodeAt(0); }));
  }
  function inBase64(t) { return bytesInBase64(new TextEncoder().encode(t)); }
  // eine Zeile je Buch: klein, und im Verlauf sieht man, welches Buch sich geändert hat
  function alsText(buecher) { return buecher.length ? '[\n' + buecher.map(function (b) { return JSON.stringify(b); }).join(',\n') + '\n]\n' : '[]\n'; }
  // Beschädigte Datei nie annehmen, sonst würde das nächste Speichern sie überschreiben
  function gueltig(l) {
    var ids = {};
    return Array.isArray(l) && l.every(function (b) {
      if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !b.id || ids['_' + b.id]) return false;
      return ids['_' + b.id] = true;
    });
  }
  function holeStand() {
    if (!lies('pat')) return Promise.reject(fehler('zugang', 'kein PAT gespeichert'));
    return hole(DATEI, kopf()).then(function (a) { return o.darfFehlen && a.status === 404 ? null : pruefe(a); }).then(function (d) {
      if (!d && o.darfFehlen) return { sha: null, buecher: [] };
      if (!d || typeof d.sha !== 'string') throw fehler('daten', 'Antwort von GitHub unvollständig');
      if (d.encoding === 'base64') {
        try { return { sha: d.sha, buecher: JSON.parse(ausBase64(d.content)) }; } catch (e) { throw fehler('daten', KAPUTT); }
      }
      // über 1 MB liefert GitHub den Inhalt nur über die Blob-Adresse
      return hole(API + 'git/blobs/' + d.sha, kopf('application/vnd.github.raw+json')).then(pruefe).then(function (l) { return { sha: d.sha, buecher: l }; });
    }).then(function (s) {
      if (!gueltig(s.buecher) || !s.buecher.every(o.pruefe || Boolean)) throw fehler('daten', KAPUTT);
      return s;
    });
  }
  function lade() { return holeStand().then(function (s) { stand = s; return s.buecher; }); }
  function sende(sha, buecher, text) { var x = { message: text, content: inBase64(alsText(buecher)) }; if (sha) x.sha = sha; return hole(DATEI, kopf(), x); }

  // id: Buch; basis: geaendert_am beim Öffnen (null = neues Buch); neu: Buch oder null zum Löschen
  function aendere(id, basis, neu, text) {
    var finde = function (l) { return l.find(function (b) { return b.id === id; }); };
    // Steht die eigene Änderung schon drin (Antwort ging verloren)? Nur nach einem unklaren Versuch von Belang.
    var steht = function (l) { var b = finde(l); return neu ? !!b && JSON.stringify(b) === JSON.stringify(neu) : !b; };
    function versuch(n, unklar) {
      if (unklar && steht(stand.buecher)) return stand.buecher;
      var alt = finde(stand.buecher);
      if (!alt && basis !== null) {
        if (!neu) return stand.buecher; // schon gelöscht
        throw fehler('konflikt', o.dies + ' wurde inzwischen auf einem anderen Gerät gelöscht. Nichts gespeichert.');
      }
      // Neues Buch schon da: derselbe Entwurf nach einem unklaren Abbruch noch einmal gespeichert (die id ist einmalig)
      if (alt && basis !== null && alt.geaendert_am !== basis && alt.geaendert_am !== eigene[id]) throw fehler('konflikt', o.dies + ' wurde inzwischen auf einem anderen Gerät geändert. Nichts gespeichert.');
      var liste = !neu ? stand.buecher.filter(function (b) { return b.id !== id; })
        : alt ? stand.buecher.map(function (b) { return b.id === id ? neu : b; }) : stand.buecher.concat([neu]);
      return sende(stand.sha, liste, text).then(function (a) {
        if (a.ok && a.json && a.json.content && a.json.content.sha) { stand = { sha: a.json.content.sha, buecher: liste }; return liste; }
        // 422: Die Datei hat inzwischen ein anderes Gerät angelegt (ohne SHA geschickt)
        if (a.status === 409 || (a.status === 422 && !stand.sha)) return nochmal(n, false, fehler('konflikt', 'Es wird gerade von mehreren Geräten gespeichert. Nichts gespeichert, bitte noch einmal.'));
        if (a.ok || a.status >= 500) return nochmal(n, true, fehler('github', 'GitHub antwortet nicht richtig. Nichts gespeichert.'));
        if (a.status === 403 && !/rate limit/i.test(a.json && a.json.message) || a.status === 404) throw fehler('zugang', 'Der PAT darf nicht schreiben (Contents: Read and write nötig). Nichts gespeichert.');
        pruefe(a);
      }, function () { return nochmal(n, true, fehler('netz', 'Keine Verbindung. Nichts gespeichert.')); });
    }
    function nochmal(n, unklar, letzter) {
      return new Promise(function (w) { setTimeout(w, n * 400); }).then(lade).catch(function (e) {
        if (unklar && neu) eigene[id] = neu.geaendert_am;
        if (unklar) throw fehler('unklar', 'Verbindung unterbrochen. Unklar, ob gespeichert wurde – bitte neu laden und nachsehen.');
        throw e;
      }).then(function () {
        if (unklar && steht(stand.buecher)) return stand.buecher;
        if (n >= VERSUCHE) throw letzter;
        return versuch(n + 1, unklar);
      });
    }
    var lauf = reihe.then(function () { return stand ? null : lade(); }).then(function () { return versuch(1, false); });
    reihe = lauf.catch(function () {});
    return lauf;
  }
  // geaendert_am muss sich bei jedem Speichern ändern, auch bei falsch gehender Uhr
  function zeit(vorher) {
    var t = new Date().toISOString();
    return t !== vorher ? t : new Date(Date.parse(t) + 1).toISOString();
  }

  return {
    werkzeug: { kopf: kopf, pruefe: pruefe, ausBase64: ausBase64, inBase64: inBase64, alsText: alsText, gueltig: gueltig },
    lade: function () { var l = reihe.then(lade); reihe = l.catch(function () {}); return l; },
    vergiss: function () { stand = null; },
    buecher: function () { return stand && stand.buecher; },
    // buch wie geladen und dann geändert (geaendert_am nicht anfassen), oder ohne geaendert_am = neues Buch
    // (mit eigener id lässt es sich gefahrlos noch einmal speichern). Ergebnis: gespeichertes Buch
    speichere: function (buch) {
      var neu = JSON.parse(JSON.stringify(buch)), basis = buch.geaendert_am || null;
      if (!neu.id) neu.id = crypto.randomUUID();
      if (basis === null) neu.erstellt_am = zeit();
      neu.geaendert_am = zeit(basis);
      return aendere(neu.id, basis, neu, (basis === null ? 'Neu: ' : 'Geändert: ') + o.name(neu)).then(function () { return neu; });
    },
    loesche: function (buch) { return aendere(buch.id, buch.geaendert_am, null, 'Gelöscht: ' + o.name(buch)); },
    // Schreibrecht prüfen, ohne zu schreiben: Mit falscher SHA lehnt GitHub immer ab – mit 409, wenn der PAT schreiben darf,
    // sonst mit 403/404. Mitgeschickt wird der unveränderte Inhalt.
    test: function () {
      return holeStand().then(function (s) {
        return sende('0'.repeat(40), s.buecher, 'Schreibprobe').then(function (a) {
          var text = 'Lesen klappt (Bücher: ' + s.buecher.length + '), ';
          if (a.status === 409) return text + 'Schreiben erlaubt.';
          if (a.status === 403 || a.status === 404) throw fehler('zugang', text + 'aber der PAT darf nicht schreiben (Contents: Read and write nötig).');
          return text + 'Schreibrecht nicht feststellbar (' + a.status + ').';
        });
      });
    }
  };
}
var Bestand = macheSpeicher({ datei: DATEN_DATEI, dies: 'Dieses Buch', name: function (b) { return b.titel || 'ohne Titel'; } });
window.__bestand = Bestand; // für die Browser-Tests
// ---------- Bibelstellenregister (daten/bibelstellen.json) ----------
// Eigene Datei, weil ein Register Tausende Stellen haben kann und sonst jedes Speichern eines Buches bremst. Je Buch eine Zeile:
// { id: die des Buches, teil: null oder Name des Teils, für den die Seitenzahlen gelten, baende: true, wenn es für alle verbundenen
// Bände gilt (Seiten dann „1: 45, 67f; 2: 12“), vollstaendig, eintraege: [[Stelle, Seiten]] }
var Register = macheSpeicher({ datei: 'daten/bibelstellen.json', dies: 'Dieses Bibelstellenregister', darfFehlen: true,
  name: function (g) { var b = (Bestand.buecher() || []).find(function (x) { return x.id === g.id; }); return 'Bibelstellenregister' + (b ? ' ' + b.titel : ''); },
  pruefe: function (g) { return Array.isArray(g.eintraege) && g.eintraege.every(function (e) { return Array.isArray(e) && typeof e[0] === 'string'; }); } });
Register.von = function (id) { return (Register.buecher() || []).find(function (g) { return g.id === id; }); };
// beim Löschen des Buches: Register frisch laden und mit entfernen, falls es eines gibt
Register.entferne = function (id) { return Register.lade().then(function () { var g = Register.von(id); return g ? Register.loesche(g) : null; }); };
window.__register = Register; // für die Browser-Tests

// ---------- Weitere Verzeichnisse: Stichwörter, Personen, Orte … (daten/verzeichnisse.json) ----------
// Ein Buch kann mehrere haben, je Verzeichnis eine Zeile: { id, buch_id, art: stichwort | person | ort | sonst, name: gedruckte Überschrift,
// teil, baende, vollstaendig: wie beim Bibelstellenregister, eintraege: [[Stichwort, Seiten oder null, Ebene (fehlt = 1), Verweis („siehe Gnade“)]] }
var Verz = macheSpeicher({ datei: 'daten/verzeichnisse.json', dies: 'Dieses Verzeichnis', darfFehlen: true,
  name: function (g) { var b = (Bestand.buecher() || []).find(function (x) { return x.id === g.buch_id; }); return g.name + (b ? ' ' + b.titel : ''); },
  pruefe: function (g) {
    return typeof g.buch_id === 'string' && typeof g.name === 'string' && Array.isArray(g.eintraege) && g.eintraege.every(function (e) { return Array.isArray(e) && typeof e[0] === 'string'; });
  } });
Verz.von = function (id) { return (Verz.buecher() || []).find(function (g) { return g.id === id; }); };
Verz.zu = function (buchId) { return (Verz.buecher() || []).filter(function (g) { return g.buch_id === buchId; }); };
// beim Löschen des Buches: frisch laden und alle seine Verzeichnisse nacheinander entfernen
Verz.entferne = function (buchId) { return Verz.lade().then(function () { return Verz.zu(buchId).reduce(function (p, g) { return p.then(function () { return Verz.loesche(g); }); }, Promise.resolve()); }); };
window.__verz = Verz; // für die Browser-Tests

// ---------- Leseliste: daten/listen.json ----------
// Ein Eintrag: { id, frage (Suchwort oder Frage, '' = ohne), buch_id, buch (Titel), eintrag: null = ganzes Buch oder
// { nr, titel, seite, weg }, grund, erstellt_am, gelesen_am }. Kapitel haben keine Nummer im Bestand, deshalb der Wortlaut.
// Änderungen sind Schritte, die sich gefahrlos wiederholen lassen: Bei einem Konflikt wird neu geladen und noch einmal angewendet.
var Listen = (function () {
  var W = Bestand.werkzeug, DATEI = 'https://api.github.com/repos/' + DATEN_REPO + '/contents/daten/listen.json', VERSUCHE = 4;
  var stand = null, reihe = Promise.resolve(), warten = [], sendend = [], uhr = 0, frisch = 0, ruf = function () {};
  function anwenden(l, schritte) { return schritte.reduce(function (a, s) { return s.tu(a); }, l); }
  function schluessel(x) { var e = x.eintrag; return JSON.stringify([x.frage.toLowerCase(), x.buch_id, e ? [e.nr || '', e.titel, e.seite || '', e.weg || ''] : 0]); }
  function lade() {
    if (!lies('pat')) return Promise.reject(fehler('zugang', 'kein PAT gespeichert'));
    return hole(DATEI, W.kopf()).then(function (a) {
      if (a.status === 404) return { sha: null, liste: [] }; // noch nie etwas vorgemerkt
      var d = W.pruefe(a), l;
      try { l = JSON.parse(W.ausBase64(d.content)); } catch (e) { l = null; }
      if (!W.gueltig(l) || !l.every(function (x) { return typeof x.buch_id === 'string' && typeof x.frage === 'string' && (!x.eintrag || typeof x.eintrag.titel === 'string'); })) throw fehler('daten', 'listen.json ist beschädigt');
      return { sha: d.sha, liste: l };
    }).then(function (s) { stand = s; frisch = Date.now(); });
  }
  function sende(n) {
    var neu = anwenden(stand.liste, sendend), text = W.alsText(neu);
    if (text === W.alsText(stand.liste)) return Promise.resolve(); // steht schon da
    var o = { message: 'Leseliste: ' + sendend[sendend.length - 1].text, content: W.inBase64(text) }; if (stand.sha) o.sha = stand.sha;
    function nochmal(e) {
      if (n >= VERSUCHE) throw e;
      return new Promise(function (w) { setTimeout(w, n * 400); }).then(lade).then(function () { return sende(n + 1); });
    }
    return hole(DATEI, W.kopf(), o).then(function (a) {
      if (a.ok && a.json && a.json.content && a.json.content.sha) { stand = { sha: a.json.content.sha, liste: neu }; frisch = Date.now(); return; }
      if (a.ok || a.status === 409 || a.status === 422 || a.status >= 500) return nochmal(fehler('github', 'GitHub antwortet nicht richtig'));
      if (a.status === 404 || (a.status === 403 && !/rate limit/i.test(a.json && a.json.message))) throw fehler('zugang', 'der PAT darf nicht schreiben');
      W.pruefe(a);
    }, nochmal);
  }
  function los() {
    clearTimeout(uhr); uhr = 0;
    reihe = reihe.then(function () {
      if (!warten.length) return;
      sendend = warten; warten = [];
      return (stand ? Promise.resolve() : lade()).then(function () { return sende(1); }).then(function () { sendend = []; ruf(''); },
        function (e) { sendend = []; ruf('Leseliste nicht gespeichert: ' + e.message + '. Bitte noch einmal.', true); });
    });
  }
  function schritt(text, tu) { warten.push({ text: text, tu: tu }); clearTimeout(uhr); uhr = setTimeout(los, 700); ruf(null); } // mehrere Häkchen kurz nacheinander = ein Commit
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden' && uhr) los(); });
  return {
    beiAenderung: function (f) { ruf = f; }, // f(null) = nur Anzeige, f('') = gespeichert oder geladen, f(Text, true) = Fehler beim Speichern
    schluessel: schluessel,
    geladen: function () { return !!stand; },
    offen: function () { return !!(warten.length || sendend.length); },
    vergiss: function () { stand = null; frisch = 0; },
    liste: function () { return anwenden(stand ? stand.liste : [], sendend.concat(warten)); },
    // kurz nach dem letzten Laden oder Speichern nicht noch einmal
    lade: function () {
      if (Date.now() - frisch < 30000) return;
      frisch = Date.now();
      reihe = reihe.then(lade).then(function () { ruf(''); }, function (e) { frisch = 0; ruf('Leseliste nicht geladen: ' + e.message + '.'); });
    },
    dazu: function (neue, text) {
      var t = new Date().toISOString();
      neue = neue.map(function (x) { return Object.assign({ id: crypto.randomUUID() }, x, { erstellt_am: t, gelesen_am: null }); });
      schritt('dazu: ' + text, function (l) {
        var da = {}; l.forEach(function (x) { da[schluessel(x)] = true; });
        return l.concat(neue.filter(function (x) { var k = schluessel(x); return da[k] ? false : (da[k] = true); }));
      });
    },
    weg: function (raus, text) {
      var k = {}; raus.forEach(function (x) { k[schluessel(x)] = true; });
      schritt('weg: ' + text, function (l) { return l.filter(function (x) { return !k[schluessel(x)]; }); });
    },
    gelesen: function (id, an, text) {
      var t = an ? new Date().toISOString() : null;
      schritt((an ? 'gelesen: ' : 'doch nicht gelesen: ') + text, function (l) { return l.map(function (x) { return x.id === id && !!x.gelesen_am !== an ? Object.assign({}, x, { gelesen_am: t }) : x; }); });
    }
  };
})();

// ---------- Zwischenablage auf dem Gerät (IndexedDB) ----------
// Nur für Angefangenes, damit es nach dem Schließen der App weitergeht: ungelesene Fotos und ungespeicherte Entwürfe.
// Ein Foto wird gelöscht, sobald Gemini es gelesen hat, der Entwurf nach dem Speichern oder Verwerfen. Zustand und Fotos
// werden in einem Zug geschrieben, so geht bei einem Abbruch keine Seite verloren und keine kommt doppelt.
// Text einer Seite aus einer eBook-Datei, je Bild-Blob. Ein Blob vom Typ text/plain hat kein Bild. Geht mit an Gemini und dient danach
// zum Vergleich, ob alles übernommen wurde.
var SeitenText = new WeakMap();
var Ablage = (function () {
  var db = null, reihe = Promise.resolve(), melde = function () {};
  function oeffne() {
    return new Promise(function (ja, nein) {
      var q = indexedDB.open('buchregister', 1);
      q.onupgradeneeded = function () { q.result.createObjectStore('ablage'); };
      q.onsuccess = function () { ja(q.result); }; q.onerror = function () { nein(q.error); };
    });
  }
  // Nur ein Fenster darf die Ablage benutzen, sonst läse jedes dieselben Fotos noch einmal
  function sperre() {
    if (!navigator.locks) return Promise.resolve(true);
    return new Promise(function (ja) {
      var ab = new AbortController(), uhr = setTimeout(function () { ab.abort(); }, 2000);
      navigator.locks.request('buchregister-ablage', { signal: ab.signal }, function () { clearTimeout(uhr); ja(true); return new Promise(function () {}); })
        .catch(function () { ja(false); });
    });
  }
  function fertig(tx) { return new Promise(function (ja, nein) { tx.oncomplete = ja; tx.onerror = tx.onabort = function () { nein(tx.error); }; }); }
  return {
    aktiv: function () { return !!db; },
    // liefert { art: { zustand, fotos: [{ id, blob }] } } des letzten Mals
    start: function (m) {
      melde = m;
      return sperre().then(function (frei) {
        if (!frei) { melde('Das Buchregister ist noch in einem anderen Fenster offen. Angefangenes wird hier nicht zwischengelagert.'); return {}; }
        return oeffne().then(function (d) {
          var tx = d.transaction('ablage'), st = tx.objectStore('ablage'), k = st.getAllKeys(), w = st.getAll();
          return fertig(tx).then(function () {
            var alle = {}, aus = {};
            k.result.forEach(function (n, i) { alle[n] = w.result[i]; });
            db = d; aus.dateien = Object.keys(alle).filter(function (n) { return n.indexOf('datei:') === 0; }).map(function (n) { return alle[n]; });
            ['buch', 'ivz'].forEach(function (art) {
              var z = alle[art]; if (!z) return;
              aus[art] = { zustand: z, fotos: z.fotos.map(function (id) { return { id: id, blob: alle['foto:' + art + ':' + id] }; }).filter(function (f) { return f.blob; }).map(function (f) { if (f.blob.blob) { SeitenText.set(f.blob.blob, f.blob.text); f.blob = f.blob.blob; } return f; }) };
            });
            return aus;
          });
        });
      }).catch(function () { melde('Dieser Browser kann Angefangenes nicht zwischenlagern. Bitte die App beim Erfassen offen lassen.'); return {}; });
    },
    // Ergebnisse der Warteschlange, je Datei ein Wert (mit Seitenbildern); null löscht
    datei: function (id, wert) {
      if (!db) return Promise.resolve();
      return reihe = reihe.then(function () { var tx = db.transaction('ablage', 'readwrite'), st = tx.objectStore('ablage'); if (wert) st.put(wert, 'datei:' + id); else st.delete('datei:' + id); return fertig(tx); })
        .catch(function () { melde('Zwischenlagern auf dem Gerät ist fehlgeschlagen (Speicher voll?). Bitte die App beim Einlesen offen lassen.'); });
    },
    // zustand null = alles dieser Art löschen
    schreibe: function (art, zustand, fotos) {
      if (!db) return;
      var z = zustand && JSON.parse(JSON.stringify(Object.assign({}, zustand, { fotos: fotos.map(function (f) { return f.id; }) }))), blobs = fotos.slice(), vor = 'foto:' + art + ':';
      reihe = reihe.then(function () {
        var tx = db.transaction('ablage', 'readwrite'), st = tx.objectStore('ablage'), k = st.getAllKeys();
        k.onsuccess = function () {
          var da = k.result.filter(function (n) { return n.indexOf(vor) === 0; }), soll = z ? blobs.map(function (f) { return vor + f.id; }) : [];
          da.forEach(function (n) { if (soll.indexOf(n) < 0) st.delete(n); });
          if (!z) { st.delete(art); return; }
          blobs.forEach(function (f) { if (da.indexOf(vor + f.id) < 0) st.put(SeitenText.has(f.blob) ? { blob: f.blob, text: SeitenText.get(f.blob) } : f.blob, vor + f.id); });
          st.put(z, art);
        };
        return fertig(tx);
      }).catch(function () { melde('Zwischenlagern auf dem Gerät ist fehlgeschlagen (Speicher voll?). Bitte die App beim Erfassen offen lassen.'); });
    }
  };
})();

// ---------- Bildschirm wach halten ----------
// Android gibt die Sperre frei, sobald die App in den Hintergrund geht; beim Zurückkehren neu anfordern.
var Wach = (function () {
  var n = 0, sperre = null;
  function hole() {
    if (!n || sperre || !navigator.wakeLock || document.visibilityState !== 'visible') return;
    navigator.wakeLock.request('screen').then(function (w) {
      if (!n || sperre) { w.release(); return; }
      sperre = w; w.addEventListener('release', function () { if (sperre === w) sperre = null; });
    }).catch(function () {}); // z. B. im Energiesparmodus verweigert
  }
  document.addEventListener('visibilitychange', hole);
  return {
    an: function () { n++; hole(); },
    aus: function () { n--; if (!n && sperre) { sperre.release().catch(function () {}); sperre = null; } },
    haelt: function () { return !!sperre; }
  };
})();

// ---------- Fotos verkleinern ----------
var FOTO_KANTE = 2212, FOTO_HOECHSTENS = 6;
// verkleinert auf höchstens FOTO_KANTE Pixel (lange Kante) und dreht richtig
function verkleinere(datei) {
  return createImageBitmap(datei, { imageOrientation: 'from-image' }).then(function (bild) {
    var f = Math.min(1, FOTO_KANTE / Math.max(bild.width, bild.height)), c = document.createElement('canvas');
    c.width = Math.round(bild.width * f); c.height = Math.round(bild.height * f);
    var x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(bild, 0, 0, c.width, c.height); bild.close();
    return new Promise(function (ja, nein) {
      c.toBlob(function (b) { c.width = c.height = 0; if (b) ja(b); else nein(); }, 'image/jpeg', 0.85);
    });
  }).catch(function () { throw fehler('foto', 'Dieses Bild kann der Browser nicht lesen.'); });
}

// ---------- Gemini ----------
// Gemini schreibt selten Reste seines Datenformats in ein Feld, z. B. nr = a)}{"titel":"Spener hatte einen Sohn"
// (gesehen am 22.12.2026). Den Rest abschneiden; steckt darin ein fehlendes Feld, den Wert von dort holen. Stecken darin
// ganze weitere Einträge, kommen sie nach mehr, damit nichts still verloren geht.
function entwirre(o, namen, mehr) {
  var aus = Object.assign({}, o), reste = [], start = new RegExp('"?[\\s},]*\\{?\\s*"(?:' + namen.join('|') + ')"\\s*:');
  function werte(teil) {
    var w = {};
    namen.forEach(function (n) {
      var m = new RegExp('(?:^|[^a-zäöü_])' + n + '"\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)|(\\d+))').exec(teil);
      if (m) w[n] = m[2] || m[1].replace(/\\(["\\/])/g, '$1');
    });
    return w;
  }
  namen.forEach(function (n) {
    if (typeof aus[n] !== 'string') return;
    var i = aus[n].search(start);
    if (i >= 0) { reste.push(aus[n].slice(i)); aus[n] = aus[n].slice(0, i); }
    aus[n] = aus[n].replace(/"?\s*\}[\s\]},{"]*$/, '');
  });
  reste.forEach(function (rest) {
    rest.replace(/^["\s]*[}\],\s]*\{?\s*/, '').split('}').forEach(function (teil, i) {
      var w = werte(teil);
      if (i === 0 && (!aus.titel || !w.titel || w.titel === aus.titel)) {
        namen.forEach(function (n) { if (!aus[n] && typeof aus[n] !== 'boolean' && w[n]) aus[n] = w[n]; });
      } else if (w.titel && mehr) mehr.push(Object.assign({ nr: null, seite: null, ebene: aus.ebene }, w));
    });
  });
  return aus;
}
window.__entwirre = entwirre; // für die Browser-Tests
var Gemini = (function () {
  var S = { type: 'STRING' }, SN = { type: 'STRING', nullable: true }, IN = { type: 'INTEGER', nullable: true };
  var META_FRAGE = [
    'Die Fotos zeigen Titelblatt und Impressum EINES Buches. Lies die Angaben ab.',
    'Regeln:',
    '- Text wie gedruckt (alte Rechtschreibung), nichts erfinden; was nicht dasteht, ist null.',
    '- titel ist der vollständige Haupttitel, auch wenn er in verschiedenen Schriftgrößen über mehrere Zeilen läuft. untertitel nur, wenn er deutlich abgesetzt ist.',
    '- Bei einem Nachdruck/Reprint: jahr und verlag = die des Nachdrucks; Originaljahr, -ort und -verlag in notiz („Reprint der Ausgabe …“).',
    '- isbn nur, wenn sie als ISBN dasteht. Bestellnummern sind keine ISBN.',
    '- auflage wie gedruckt, auflage_nr als Zahl; nur wenn eine Auflage genannt ist.',
    '- sprache als Kürzel (de, en, …). fraktur = true, wenn das Buch in gebrochener Schrift gesetzt ist.',
    '- notiz kurz: nur Angaben zum Nachdruck, Originaltitel, Übersetzer und Bearbeiter. Keine Bestellnummern, Anschriften, Druckereien oder Copyright-Zeilen.'
  ].join('\n');
  var META_FELDER = { titel: S, untertitel: SN, autor: SN, auflage: SN, auflage_nr: IN, isbn: SN, jahr: IN, verlag: SN, sprache: S, fraktur: { type: 'BOOLEAN' }, notiz: SN };
  var META_SCHEMA = { type: 'OBJECT', required: Object.keys(META_FELDER), properties: META_FELDER };
  var IVZ_FRAGE = [
    'Das Foto zeigt EINE Seite eines gedruckten Inhaltsverzeichnisses. Gib alle Einträge in Lesereihenfolge zurück.',
    'Sieh zuerst ans Ende der Seite (bei mehreren Spalten: Ende der letzten Spalte): letzter = Titel des letzten Eintrags, der dort steht. '
      + 'Zähle dann: mit_untertiteln = Zahl der Überschriften auf dieser Seite, unter denen direkt Untertitel stehen (0, wenn es keine gibt). Danach ivz = alle Einträge vom ersten bis genau zum letzten.',
    'Regeln:',
    '- Text buchstabengetreu wie gedruckt: alte Rechtschreibung, langes ſ als ſ, ß, Ersatzumlaute (ae, oe, ue) und Druckfehler nicht ändern.',
    '- Trennungen am Zeilenende zusammenfügen; der Doppelbindestrich = der Fraktur wird zu -.',
    '- Mehrspaltige Seiten: erst die linke Spalte ganz, dann die nächste.',
    '- nr = Nummer oder Buchstabe des Eintrags wie gedruckt („I.“, „1)“, „a)“), sonst null; dann nicht im titel wiederholen.',
    '- Jeder nummerierte Unterpunkt ist ein eigener Eintrag, auch wenn mehrere hintereinander in einer Zeile stehen.',
    '- Untertitel sind die oft kleiner oder kursiv gedruckten Zeilen unter einer Überschrift, meist ohne Nummer und ohne Seitenzahl. Jeder Untertitel ist ein eigener Eintrag, eine Ebene tiefer als seine Überschrift, auch wenn mehrere in einer Zeile stehen, getrennt durch „— —“. Keinen weglassen, keine zusammenfassen.',
    '- Ein einzelner Strich gehört zum Titel („Gesetz — Evangelium“ ist ein Eintrag). Läuft ein Titel über mehrere Zeilen, bleibt er ein Eintrag.',
    '- seite = Seitenzahl oder Bereich wie gedruckt, auch wenn sie falsch wirkt. Steht keine da: null, nie raten. Ist sie unleserlich: null.',
    '- Das Papier ist oft gewölbt: Zahlen am Rand können eine Zeile verrutscht sein. Ordne sie über die Reihenfolge richtig zu.',
    '- ebene = Gliederungsebene, 1 = oberste.',
    '- Keine Einträge: Kopfzeilen, Seitenzahl der Verzeichnisseite selbst, die Überschrift „Inhalt“, Fußnoten, Druckfehlerverzeichnis, durchscheinende Schrift.',
    '- Wiederkehrende Standardabschnitte je Kapitel weglassen: Übersicht, Lernziele, Zusammenfassung, Wichtige Begriffe, Wichtige Personen, Wichtige Orte, Wie war das noch?, Fragen, Literatur.'
  ].join('\n');
  var IVZ_SCHEMA = { type: 'OBJECT', required: ['letzter', 'mit_untertiteln', 'ivz'], propertyOrdering: ['letzter', 'mit_untertiteln', 'ivz'], properties: { letzter: SN, mit_untertiteln: { type: 'INTEGER' }, ivz: { type: 'ARRAY', items: { type: 'OBJECT',
    required: ['nr', 'titel', 'seite', 'ebene'], properties: { nr: SN, titel: S, seite: SN, ebene: { type: 'INTEGER' } } } } } };
  // Ende der vorigen Seite (Oberpunkte und letzte Einträge), damit die Ebenen über die Seiten hinweg zusammenpassen
  // rest = Einträge derselben Seite sind schon da, nur noch lesen, was danach kommt
  function vorherText(l, rest) {
    if (!l.length) return '';
    var zeigen = l.slice(-6), min = zeigen[0].ebene, i;
    for (i = l.length - 7; i >= 0 && min > 1; i--) if (l[i].ebene < min) { zeigen.unshift(l[i]); min = l[i].ebene; }
    return (rest ? '\n\nAusnahme: Diese Seite ist schon zum Teil gelesen. Gib in ivz nur die Einträge zurück, die auf dem Foto NACH dem letzten der folgenden Einträge stehen (ebene passend dazu); steht danach nichts mehr, ist ivz leer. Schon gelesen, nicht noch einmal ausgeben:\n'
      : '\n\nDie Seite setzt ein Verzeichnis fort. Bisherige Oberpunkte und letzte Einträge der vorigen Seiten (nur zur Bestimmung von ebene, nicht noch einmal ausgeben):\n') +
      zeigen.map(function (e) { return 'ebene ' + e.ebene + ': ' + (e.nr ? e.nr + ' ' : '') + e.titel.slice(0, 80); }).join('\n');
  }
  var REG_FRAGE = [
    'Das Foto zeigt EINE Seite eines gedruckten Bibelstellenregisters: Bibelstellen und dazu die Seiten des Buches, auf denen sie vorkommen. Gib alle Einträge in Lesereihenfolge zurück.',
    'Sieh zuerst ans Ende der Seite (bei mehreren Spalten: Ende der letzten Spalte): letzter = die letzte Bibelstelle dort, mit Bibelbuch, Kapitel und Vers („Johannes 3,16“). Danach stellen = alle Einträge vom ersten bis genau zu diesem.',
    'Regeln:',
    '- buch = Name des Bibelbuchs, bei jedem Eintrag, mit Nummer als Ziffer: „1. Mose“, „Psalm“, „Johannes“, „1. Korinther“. Es steht meist nur einmal als Zwischenüberschrift über seinen Stellen.',
    '- stelle = Kapitel und Verse, immer mit Kapitel: „3,16“, „3,1-10“, „2,23-3,8“, ganzes Kapitel „3“. Steht das Kapitel nur einmal da und darunter nur Verse, ergänze es bei jedem Eintrag.',
    '- Kapitel und Verse nie ändern, runden oder zusammenfassen; f und ff übernehmen („3,5ff“). Jede gedruckte Stelle ist ein eigener Eintrag.',
    '- seite = alle Seitenzahlen zu dieser Stelle wie gedruckt, mit Komma getrennt: „45, 67f, 102“. Zahlen in der nächsten Zeile gehören dazu, wenn dort keine neue Stelle beginnt. Steht keine da oder ist sie unleserlich: null, nie raten.',
    '- Bibelstelle und Seitenzahl nicht verwechseln: Die Stelle steht vorn, die Seiten stehen dahinter oder rechts.',
    '- Mehrspaltige Seiten: erst die linke Spalte ganz, dann die nächste.',
    '- Das Papier ist oft gewölbt: Zahlen am Rand können eine Zeile verrutscht sein. Ordne sie über die Reihenfolge richtig zu.',
    '- Keine Einträge: Kopfzeilen, Seitenzahl der Registerseite selbst, Überschriften, Fußnoten, durchscheinende Schrift. Zeigt das Foto kein Bibelstellenregister, ist stellen leer.'
  ].join('\n');
  // Zusatz, wenn ein Register für mehrere Bände gilt
  var REG_BAENDE = '\n\nDieses Register gilt für mehrere Bände eines Werkes. Die Bandangabe kann als römische oder arabische Zahl, fett, hochgestellt oder als „Bd.“ vor den Seitenzahlen stehen. '
    + 'Schreibe in seite deshalb jeden Band als Ziffer mit Doppelpunkt vor seine Seiten und trenne die Bände mit Strichpunkt: „1: 45, 67f; 2: 12“. Steht bei einer Stelle keine Bandangabe, gib nur die Seitenzahlen an und ergänze keinen Band.';
  var REG_SCHEMA = { type: 'OBJECT', required: ['letzter', 'stellen'], propertyOrdering: ['letzter', 'stellen'], properties: { letzter: SN, stellen: { type: 'ARRAY', items: { type: 'OBJECT',
    required: ['buch', 'stelle', 'seite'], propertyOrdering: ['buch', 'stelle', 'seite'], properties: { buch: S, stelle: S, seite: SN } } } } };
  function vorherStellen(l, rest) {
    if (!l.length) return '';
    return (rest ? '\n\nAusnahme: Diese Seite ist schon zum Teil gelesen. Gib in stellen nur die Einträge zurück, die auf dem Foto NACH dem letzten der folgenden stehen; steht danach nichts mehr, ist stellen leer. Schon gelesen, nicht noch einmal ausgeben:\n'
      : '\n\nDie Seite setzt ein Register fort. Letzte Einträge der vorigen Seite (nicht noch einmal ausgeben). Bibelbuch und Kapitel gelten oben auf dieser Seite weiter, bis ein neues dasteht:\n') +
      l.slice(-4).map(function (e) { return e.titel + (e.seite ? ' – S. ' + e.seite : ''); }).join('\n');
  }
  // Art eines Verzeichnisses von seiner ersten Seite erkennen
  var ART_FRAGE = [
    'Das Foto zeigt die erste Seite eines Verzeichnisses aus einem Buch. Was für ein Verzeichnis ist es? Lies nur Überschrift und Art ab, nicht die Einträge.',
    'Regeln:',
    '- ueberschrift = gedruckte Überschrift des Verzeichnisses, buchstabengetreu („Stichwortverzeichnis“, „Namen- und Sachregister“). Steht keine da: null, nie erfinden.',
    '- Endet oben auf der Seite ein anderes Verzeichnis oder Kapitel und beginnt darunter eines mit Überschrift, gilt das mit der Überschrift. Beginnen mehrere, gilt das erste.',
    '- art = stichwort (Begriffe, Sachen, Themen; auch gemischt mit Namen), person (nur Personen, Autoren), ort (nur Orte, Länder), bibel (Bibelstellen mit Kapitel und Vers), inhalt (Inhaltsverzeichnis: Kapitel in der Reihenfolge des Buches), '
      + 'sonst (anderes Verzeichnis mit Seitenzahlen, z. B. Lieder oder Abbildungen).',
    '- Bist du dir nicht sicher, passt mehreres gleich gut oder ist es gar kein Verzeichnis: unklar. Nie raten.'
  ].join('\n');
  var ART_SCHEMA = { type: 'OBJECT', required: ['ueberschrift', 'art'], propertyOrdering: ['ueberschrift', 'art'], properties: { ueberschrift: SN, art: { type: 'STRING', enum: ['stichwort', 'person', 'ort', 'bibel', 'inhalt', 'sonst', 'unklar'] } } };
  // Seiten der weiteren Verzeichnisse (Stichwörter, Personen, Orte …)
  var VERZ_FRAGE = [
    'Das Foto zeigt EINE Seite eines gedruckten Verzeichnisses hinten in einem Buch: Stichwörter, Namen oder Orte und dazu die Seiten des Buches, auf denen sie vorkommen. Gib alle Einträge in Lesereihenfolge zurück.',
    'Sieh zuerst ans Ende der Seite (bei mehreren Spalten: Ende der letzten Spalte): letzter = der letzte Eintrag dort, ohne Seitenzahlen. Danach eintraege = alle Einträge vom ersten bis genau zu diesem.',
    'Regeln:',
    '- titel = Stichwort buchstabengetreu wie gedruckt, ohne Seitenzahlen und ohne Füllpunkte: alte Rechtschreibung, langes ſ als ſ, ß, Anführungszeichen und Druckfehler nicht ändern. „Ansätze, normative“ bleibt ein Titel. Trennungen am Zeilenende zusammenfügen.',
    '- ebene = 1 für Stichwörter am Spaltenrand, 2 für eingerückte Unterstichwörter, 3 für noch weiter eingerückte. Unterstichwörter genau wie gedruckt, das Hauptwort nicht davorsetzen; ein Strich „–“ oder „~“ anstelle des Hauptworts fällt weg, die Ebene bleibt 2.',
    '- Eine eingerückte Zeile kann auch nur die Fortsetzung der Zeile davor sein: Endet diese ohne Seitenzahl und mitten im Satz oder Wort („aktive Gesprächshaltung des“ / „Seelsorgers 232“), ist beides zusammen EIN Eintrag.',
    '- Stehen Unterstichwörter hintereinander in einer Zeile, ist jedes ein eigener Eintrag der Ebene 2.',
    '- seite = alle Seitenzahlen zu diesem Eintrag wie gedruckt, mit Komma getrennt: „45, 67f, 102“. Auch f, ff, Bereiche und Zeichen wie * übernehmen. Zahlen in der nächsten Zeile gehören dazu, wenn dort kein neues Stichwort beginnt. Keine da oder unleserlich: null, nie raten.',
    '- verweis = Verweis auf ein anderes Stichwort wie gedruckt, mit dem Wort davor („siehe Rechtfertigung“, „s. auch Gnade“, „→ Buße“), sonst null. Nicht in titel oder seite wiederholen.',
    '- Mehrspaltige Seiten: erst die linke Spalte ganz, dann die nächste.',
    '- Das Papier ist oft gewölbt: Zahlen am Rand können eine Zeile verrutscht sein. Ordne sie über die Reihenfolge richtig zu.',
    '- Keine Einträge: Kopfzeilen, Seitenzahl der Verzeichnisseite selbst, Überschriften, einzelne Buchstaben als Zwischenüberschrift, Vorbemerkungen, Fußnoten, durchscheinende Schrift. Wiederholt die Seite oben nur das letzte Stichwort der vorigen („Gnade (Forts.)“), lass es weg.',
    '- Beginnt auf der Seite unter einer eigenen Überschrift ein anderes Verzeichnis, gib nur die Einträge des gesuchten zurück (letzter ebenso) und nenne die Überschrift des anderen in neues; sonst ist neues null. Zeigt das Foto nichts vom gesuchten Verzeichnis, ist eintraege leer.'
  ].join('\n');
  var VERZ_SCHEMA = { type: 'OBJECT', required: ['neues', 'letzter', 'eintraege'], propertyOrdering: ['neues', 'letzter', 'eintraege'], properties: { neues: SN, letzter: SN, eintraege: { type: 'ARRAY', items: { type: 'OBJECT',
    required: ['titel', 'ebene', 'seite', 'verweis'], propertyOrdering: ['titel', 'ebene', 'seite', 'verweis'], properties: { titel: S, ebene: { type: 'INTEGER' }, seite: SN, verweis: SN } } } } };
  function vorherVerz(l, rest) {
    if (!l.length) return '';
    var ab = Math.max(0, l.length - 4); while (ab > 0 && l[ab].ebene > 1) ab--; // Hauptwort mitnehmen
    return (rest ? '\n\nAusnahme: Diese Seite ist schon zum Teil gelesen. Gib in eintraege nur zurück, was auf dem Foto NACH dem letzten der folgenden Einträge steht (ebene passend dazu); steht danach nichts mehr, ist eintraege leer. Schon gelesen, nicht noch einmal ausgeben:\n'
      : '\n\nDie Seite setzt das Verzeichnis fort. Letzte Einträge der vorigen Seite (nicht noch einmal ausgeben). Eingerückte Zeilen ganz oben gehören zum letzten Stichwort der Ebene 1:\n') +
      l.slice(ab).slice(-12).map(function (e) { return 'ebene ' + e.ebene + ': ' + e.titel.slice(0, 80) + (e.seite ? ' – S. ' + e.seite : ''); }).join('\n');
  }
  // Scan eines eBooks: welche Seite ist was? Kleine Bilder, davor steht jeweils die Seitennummer
  var SUCH_FRAGE = [
    'Die Bilder zeigen einzelne Seiten EINES gescannten Buches, stark verkleinert. Vor jedem Bild steht seine PDF-Seite. Bestimme, was auf den Seiten steht.',
    'Regeln:',
    '- fraktur = true, wenn der Haupttext des Buches in gebrochener Schrift (Fraktur) gesetzt ist. Einzelne Zierzeilen auf Titelblatt oder Umschlag zählen nicht.',
    '- seiten = nur die Seiten dieser Arten, jede einzeln, mit der PDF-Seite, die vor dem Bild steht:',
    '- titel = Titelblatt mit Titel und Verfasser; impressum = Angaben zu Verlag, Jahr, Auflage oder ISBN;',
    '- inhalt = Inhaltsverzeichnis des Buches, auch jede Fortsetzungsseite ohne Überschrift, auch wenn es hinten steht;',
    '- register = alphabetisches Verzeichnis oder Bibelstellenverzeichnis mit Seitenzahlen, auch jede Fortsetzungsseite. name = gedruckte Überschrift, nur auf der Seite, auf der sie steht, sonst null.',
    '- Nicht nennen: Textseiten, leere Seiten, Bilder, Verlagswerbung und Bücherlisten.'
  ].join('\n');
  var SUCH_SCHEMA = { type: 'OBJECT', required: ['fraktur', 'seiten'], propertyOrdering: ['fraktur', 'seiten'], properties: { fraktur: { type: 'BOOLEAN' }, seiten: { type: 'ARRAY', items: { type: 'OBJECT',
    required: ['seite', 'art', 'name'], propertyOrdering: ['seite', 'art', 'name'], properties: { seite: { type: 'INTEGER' }, art: { type: 'STRING', enum: ['titel', 'impressum', 'inhalt', 'register'] }, name: SN } } } } };
  // Buch ohne gedrucktes Verzeichnis: Gemini wählt aus den auffälligen Zeilen nur Nummern aus, der Wortlaut kommt aus der Datei
  var WAHL_FRAGE = [
    'Ein Buch hat kein gedrucktes Inhaltsverzeichnis. Unten stehen Zeilen aus dem Buch in Lesereihenfolge, die Überschriften sein könnten: Nummer | Seite | Schriftgröße im Verhältnis zum Fließtext | Text.',
    'Welche davon sind Überschriften von Teilen, Kapiteln, Abschnitten oder Unterabschnitten?',
    'Regeln:',
    '- Alle echten Überschriften nennen, auch die kleinen Zwischenüberschriften; keine auslassen.',
    '- Nicht nennen: Titelblatt, Verfasser, Verlag, Impressum, Kopf- und Fußzeilen, Hervorhebungen mitten im Satz, Zitate, Fußnoten, Bildunterschriften, Werbung, abgebrochene Satzteile.',
    '- ebene = Gliederungsebene, 1 = oberste; gleichartige Überschriften bekommen dieselbe Ebene.',
    '- nr = Nummer der Zeile. Nichts umformulieren, nichts hinzufügen.'
  ].join('\n');
  var WAHL_SCHEMA = { type: 'OBJECT', required: ['ueberschriften'], properties: { ueberschriften: { type: 'ARRAY', items: { type: 'OBJECT', required: ['nr', 'ebene'], properties: { nr: { type: 'INTEGER' }, ebene: { type: 'INTEGER' } } } } } };
  var BILD_FRAGE = [
    'Die Bilder zeigen aufeinanderfolgende Seiten eines gescannten Buches ohne gedrucktes Inhaltsverzeichnis. Vor jedem Bild steht seine PDF-Seite. Gib alle Überschriften von Teilen, Kapiteln, Abschnitten und Unterabschnitten in Lesereihenfolge zurück.',
    'Regeln:',
    '- titel buchstabengetreu wie gedruckt; mehrzeilige Überschriften zusammenfügen. Nichts erfinden, nichts zusammenfassen.',
    '- Nicht nennen: Titelblatt, Impressum, Kopfzeilen, Hervorhebungen im Satz, Zitate, Fußnoten, Bildunterschriften, Werbung.',
    '- nr = Nummer der Überschrift wie gedruckt („I.“, „1.“), sonst null; dann nicht im titel wiederholen.',
    '- pdf_seite = Seite vor dem Bild. seite = auf der Seite gedruckte Seitenzahl, sonst null; nie raten.',
    '- ebene = Gliederungsebene, 1 = oberste, passend zu den bisherigen. Ohne Überschrift auf den Seiten ist ueberschriften leer.'
  ].join('\n');
  var BILD_SCHEMA = { type: 'OBJECT', required: ['ueberschriften'], properties: { ueberschriften: { type: 'ARRAY', items: { type: 'OBJECT', required: ['pdf_seite', 'seite', 'nr', 'titel', 'ebene'], propertyOrdering: ['pdf_seite', 'seite', 'nr', 'titel', 'ebene'],
    properties: { pdf_seite: { type: 'INTEGER' }, seite: SN, nr: SN, titel: S, ebene: { type: 'INTEGER' } } } } } };
  // Themen als Ergänzung in Klammern, nur ein Vorschlag
  var THEMA_FRAGE = [
    'Unten stehen Einträge aus dem Inhaltsverzeichnis EINES Buches, je mit Nummer, Titel und dem Anfang des Textes darunter. Manche Titel sagen nichts über den Inhalt („Das 3. Kapitel“, „Psalm 6“, „Am 4. Sonntag nach Trinitatis“).',
    'Gib für diese Einträge ein kurzes Thema an, damit man sie bei der Suche findet.',
    'Regeln:',
    '- Nur Einträge nennen, deren Titel das Thema nicht schon selbst nennt.',
    '- thema: 2 bis 10 Wörter, möglichst mit Wörtern aus dem Text darunter. Nur was dort steht; nichts aus eigenem Wissen, keine Deutung. Reicht der Text nicht: Eintrag weglassen.',
    '- nr = Nummer des Eintrags.'
  ].join('\n');
  var THEMA_SCHEMA = { type: 'OBJECT', required: ['themen'], properties: { themen: { type: 'ARRAY', items: { type: 'OBJECT', required: ['nr', 'thema'], properties: { nr: { type: 'INTEGER' }, thema: S } } } } };
  var SINN_FRAGE = [
    'Unten steht das Register einer privaten Bibliothek: je Buch eine Zeile „Nummer # Titel. Untertitel – Autor | weitere Angaben“, darunter die Einträge seines Inhaltsverzeichnisses, jeder mit einer Nummer am Zeilenanfang; Einrückung = Unterpunkt. Manche Bücher haben keine Einträge.',
    'Der Leser stellt eine Frage oder nennt ein Thema. Welche Einträge oder ganzen Bücher helfen ihm nach ihrem Sinn weiter, auch wenn die Wörter der Frage dort nicht vorkommen?',
    'Regeln:',
    '- Nur nennen, was wirklich zur Frage passt, zusammen höchstens 25, die besten zuerst. Passt nichts, ist treffer leer.',
    '- nr = Nummer des Eintrags oder des Buches genau wie im Register.',
    '- Passen ein Kapitel und seine Unterpunkte, nur die Einträge nennen, die am genauesten passen.',
    '- Ein ganzes Buch (Nummer vor „#“) nur nennen, wenn seine Angaben zur Frage passen und keiner seiner Einträge genauer passt.',
    '- Vermerke wie „Ohne gedrucktes Inhaltsverzeichnis“, Originaltitel, Übersetzer, Copyright, Verlag, Jahr und Standort sind kein Thema des Buches. Sie zählen nur, wenn die Frage danach fragt.',
    '- grund: höchstens 12 Wörter auf Deutsch, warum der Eintrag oder das Buch zur Frage passt. Nichts über den Inhalt behaupten, was hier nicht steht, auch nicht aus eigenem Wissen über das Buch.',
    '- Die Frage nicht beantworten.'
  ].join('\n');
  var SINN_SCHEMA = { type: 'OBJECT', required: ['treffer'], properties: { treffer: { type: 'ARRAY', items: { type: 'OBJECT', required: ['nr', 'grund'], properties: { nr: { type: 'INTEGER' }, grund: S } } } } };
  function text(x) { return typeof x === 'string' || typeof x === 'number' ? String(x).replace(/\s+/g, ' ').trim() : ''; }
  // Allgemeine Angaben eines Buches für die Sinnsuche, in einer Zeile
  function sinnBuch(b) {
    return text([b.titel, b.untertitel].filter(Boolean).join('. ') + (b.autor ? ' – ' + b.autor : '') + [bandName(b), b.jahr, b.verlag, b.standort && 'Standort: ' + b.standort, b.notiz && 'Notiz: ' + b.notiz]
      .filter(Boolean).map(function (x) { return ' | ' + x; }).join(''));
  }
  var WARTEN = [8, 16, 30]; // Sekunden, wenn Gemini überlastet ist (503)

  function pause(sek, signal) {
    return new Promise(function (ja, nein) {
      var u = setTimeout(ja, sek * 1000);
      signal.addEventListener('abort', function () { clearTimeout(u); nein(fehler('abbruch', 'Abgebrochen.')); });
    });
  }
  // blobs: JPEGs; melde(text): Zwischenstand; Ergebnis: Objekt nach Schema
  // namen: Text vor jedem Bild (oder nichts)
  function frage(blobs, text, schema, signal, melde, namen) {
    var m = modell(), url = 'https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent';
    if (!lies('gemini')) return Promise.reject(fehler('zugang', 'Kein Gemini-Schlüssel gespeichert.'));
    return Promise.all(blobs.map(function (b) { return b.arrayBuffer(); })).then(function (l) {
      var teile = [];
      l.forEach(function (b, i) {
        var t = SeitenText.get(blobs[i]), nur = blobs[i].type === 'text/plain';
        if (namen) { teile.push({ text: namen[i] }); t = ''; }
        if (!nur) teile.push({ inlineData: { mimeType: 'image/jpeg', data: bytesInBase64(new Uint8Array(b)) } });
        if (t) teile.push({ text: (nur ? 'Statt eines Fotos: der Text der Seite aus der Datei. „Foto“ meint unten diesen Text. Einrückung und Schriftgröße fehlen; ebene aus Nummern und Sinn bestimmen.'
          : 'Text der Seite im Bild davor, aus der Datei. Buchstaben und Zahlen hieraus übernehmen, Reihenfolge, Einrückung und Zuordnung der Seitenzahlen aus dem Bild. Jede Zeile muss vorkommen.') + '\n"""\n' + t + '\n"""' });
      });
      var inhalt = { contents: [{ parts: teile.concat([{ text: text }]) }], generationConfig: { responseMimeType: 'application/json', responseSchema: schema } };
      function versuch(n) {
        melde('Gemini liest');
        return hole(url, { 'x-goog-api-key': lies('gemini'), 'Content-Type': 'application/json' }, inhalt, { methode: 'POST', zeit: 180000, signal: signal })
          .catch(function (e) { throw signal.aborted ? fehler('abbruch', 'Abgebrochen.') : fehler(e.art, 'Keine Antwort von Gemini (Verbindung weg oder zu lange gedauert).'); })
          .then(function (a) {
            if (signal.aborted) throw fehler('abbruch', 'Abgebrochen.');
            if ((a.status === 503 || a.status === 500) && n < WARTEN.length) {
              melde('Gemini ist überlastet, neuer Versuch in ' + WARTEN[n] + ' s');
              return pause(WARTEN[n], signal).then(function () { return versuch(n + 1); });
            }
            return werte(a, m);
          });
      }
      return versuch(0);
    });
  }
  function werte(a, m) {
    if (a.status === 429) throw fehler('grenze', /PerDay/.test(JSON.stringify(a.json))
      ? 'Das Tageskontingent für ' + m + ' ist aufgebraucht. Morgen weiter oder in den Einstellungen ein anderes Modell wählen.'
      : 'Zu viele Anfragen in kurzer Zeit. Bitte eine Minute warten.');
    if (a.status === 503 || a.status === 500) throw fehler('last', 'Gemini ist überlastet. Bitte später noch einmal.');
    if (a.status === 404) throw fehler('zugang', 'Modell ' + m + ' gibt es nicht mehr – in den Einstellungen ein anderes wählen.');
    if (a.status === 401 || a.status === 403 || (a.status === 400 && /API_KEY/i.test(JSON.stringify(a.json)))) throw fehler('zugang', 'Der Gemini-Schlüssel wird nicht angenommen.');
    if (!a.ok) throw fehler('gemini', 'Gemini antwortet mit Fehler ' + a.status + '.');
    var k = a.json && a.json.candidates && a.json.candidates[0];
    // zu lang oder wegen Urheberrecht angehalten: kleinere Ausschnitte helfen, siehe liesSeiten
    if (k && k.finishReason === 'RECITATION') throw fehler('teilen', 'Gemini gibt den Text dieser Seite nicht heraus (Urheberrecht). Bitte die Einträge selbst ergänzen.');
    if (k && k.finishReason === 'MAX_TOKENS') throw fehler('teilen', 'Die Seite ist zu lang für eine Antwort von Gemini.');
    var t = ((k && k.content && k.content.parts) || []).filter(function (p) { return !p.thought; }).map(function (p) { return p.text || ''; }).join('');
    try { return JSON.parse(t); } catch (e) { throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.'); }
  }
  return {
    // Ergebnis: { fraktur, seiten: [{ seite, art, name }] }
    seitenArten: function (blobs, nummern, signal, melde) {
      return frage(blobs, SUCH_FRAGE, SUCH_SCHEMA, signal, melde, nummern.map(function (n) { return 'PDF-Seite ' + n + ':'; })).then(function (j) {
        if (!j || !Array.isArray(j.seiten)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        return { fraktur: j.fraktur === true, seiten: j.seiten.filter(function (s) { return s && SUCH_SCHEMA.properties.seiten.items.properties.art.enum.indexOf(s.art) >= 0; }).map(function (s) { return { seite: +s.seite, art: s.art, name: text(s.name).slice(0, 120) }; }) };
      });
    },
    // l: [{ titel, seite, groesse }]; Ergebnis: ausgewählte Einträge. WAHL Zeilen je Anfrage
    WAHL: 1200,
    waehle: async function (titel, l, signal, melde) {
      var aus = [], da = {}, ab;
      for (ab = 0; ab < l.length; ab += this.WAHL) {
        var j = await frage([], WAHL_FRAGE + '\n\nBuch: ' + titel + (aus.length ? '\n\nBisher ausgewählt (nur für die Ebenen):\n' + aus.slice(-8).map(function (e) { return 'ebene ' + e.ebene + ': ' + e.titel; }).join('\n') : '') + '\n\nZeilen:\n'
          + l.slice(ab, ab + this.WAHL).map(function (z, i) { return ab + i + ' | ' + (z.seite || '–') + ' | ' + z.groesse + (z.anders ? ' andere Schrift' : '') + ' | ' + z.titel; }).join('\n'), WAHL_SCHEMA, signal, melde);
        if (!j || !Array.isArray(j.ueberschriften)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        j.ueberschriften.filter(function (u) { return u && l[u.nr] && !da[u.nr] && (da[u.nr] = true); }).sort(function (a, b) { return a.nr - b.nr; }).forEach(function (u) { aus.push({ nr: null, titel: l[u.nr].titel, seite: l[u.nr].seite, ebene: Math.min(7, Math.max(1, Math.round(+u.ebene) || 1)), ki_schlagworte: [] }); });
      }
      return aus;
    },
    // Überschriften von Seitenbildern; Ergebnis: Einträge, ohne gedruckte Seitenzahl mit „PDF 12“
    bildUeberschriften: function (blobs, nummern, vorher, signal, melde) {
      return frage(blobs, BILD_FRAGE + (vorher.length ? '\n\nBisherige Überschriften (nur für die Ebenen, nicht noch einmal ausgeben):\n' + vorher.slice(-8).map(function (e) { return 'ebene ' + e.ebene + ': ' + (e.nr ? e.nr + ' ' : '') + e.titel; }).join('\n') : ''), BILD_SCHEMA, signal, melde, nummern.map(function (n) { return 'PDF-Seite ' + n + ':'; })).then(function (j) {
        if (!j || !Array.isArray(j.ueberschriften)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        return j.ueberschriften.filter(function (u) { return u && text(u.titel) && nummern.indexOf(+u.pdf_seite) >= 0; }).map(function (u) { return { nr: text(u.nr) || null, titel: text(u.titel), seite: text(u.seite) || null, ebene: Math.min(7, Math.max(1, Math.round(+u.ebene) || 1)), ki_schlagworte: [] }; });
      });
    },
    // l: [{ titel, text }]; Ergebnis: [{ i, thema }]. Themen, deren Wörter kaum im Text stehen, fallen weg.
    THEMEN: 120,
    themen: async function (titel, l, signal, melde) {
      var aus = [], ab;
      for (ab = 0; ab < l.length; ab += this.THEMEN) {
        var j = await frage([], THEMA_FRAGE + '\n\nBuch: ' + titel + '\n\n' + l.slice(ab, ab + this.THEMEN).map(function (x, i) { return ab + i + ' | ' + x.titel + '\n' + x.text; }).join('\n\n'), THEMA_SCHEMA, signal, melde);
        if (!j || !Array.isArray(j.themen)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        j.themen.forEach(function (t) {
          var x = t && l[t.nr], th = x && text(t.thema).replace(/[\[\]]/g, '').slice(0, 120); if (!th) return;
          var w = angleichen(th).split(' ').filter(function (y) { return y.length > 3; }), da = ' ' + angleichen(x.text);
          if (w.length && w.filter(function (y) { return da.indexOf(' ' + y.slice(0, 5)) >= 0; }).length >= w.length / 2) aus.push({ i: +t.nr, thema: th });
        });
      }
      return aus;
    },
    // name: Dateiname eines eBooks oder nichts
    metadaten: function (blobs, signal, melde, name) {
      return frage(blobs, META_FRAGE + (name ? '\n\nDateiname: „' + name + '“. Nur als Hinweis auf Titel und Verfasser, falls kein Titelblatt dabei ist; Gedrucktes gilt immer mehr.' : ''), META_SCHEMA, signal, melde).then(function (j) {
        if (!j || typeof j !== 'object' || Array.isArray(j)) throw fehler('gemini', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        return entwirre(j, Object.keys(META_FELDER));
      });
    },
    // Sinnsuche über Angaben und Einträge der Bücher, auch ohne Inhaltsverzeichnis. Ergebnis, das beste Buch zuerst:
    // [{ buch, ganz (das Buch selbst passt), grund (dazu), eintraege: [Nummern], gruende: { Nummer: Text } }]
    // Gemini nennt nur laufende Nummern; Titel und Seiten kommen immer aus dem Bestand.
    sinn: function (was, buecher, signal, melde) {
      var wo = [], zeilen = [];
      buecher.forEach(function (b) {
        zeilen.push(wo.length + ' # ' + sinnBuch(b)); wo.push({ buch: b, i: -1 });
        (b.ivz || []).forEach(function (e, i) { zeilen.push(wo.length + ' '.repeat(e.ebene) + e.titel); wo.push({ buch: b, i: i }); });
      });
      var register = zeilen.join('\n').replace(/ſ/g, 's');
      return frage([], SINN_FRAGE + '\n\nFrage des Lesers: ' + was + '\n\nRegister:\n' + register, SINN_SCHEMA, signal, melde).then(function (j) {
        if (!j || !Array.isArray(j.treffer)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        var aus = [];
        j.treffer.forEach(function (t) {
          var x = t && wo[t.nr]; if (!x) return; // Nummer gibt es nicht
          var f = aus.find(function (y) { return y.buch === x.buch; });
          if (!f) aus.push(f = { buch: x.buch, ganz: false, grund: '', eintraege: [], gruende: {} });
          var grund = entwirre({ grund: text(t.grund) }, ['nr', 'grund']).grund.slice(0, 160);
          if (x.i < 0) { if (!f.ganz) { f.ganz = true; f.grund = grund; } }
          else if (f.eintraege.indexOf(x.i) < 0) { f.eintraege.push(x.i); f.gruende[x.i] = grund; }
        });
        return aus;
      });
    },
    // Ergebnis: { art, name (gedruckte Überschrift oder '') }; „sonst“ ohne Überschrift ist nicht sicher erkannt
    verzArt: function (blob, signal, melde) {
      return frage([blob], ART_FRAGE, ART_SCHEMA, signal, melde).then(function (j) {
        if (!j || typeof j.art !== 'string') throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        var name = text(entwirre({ ueberschrift: j.ueberschrift }, ['ueberschrift', 'art']).ueberschrift).slice(0, 120), art = ART_SCHEMA.properties.art.enum.indexOf(j.art) < 0 || (j.art === 'sonst' && !name) ? 'unklar' : j.art;
        return { art: art, name: name };
      });
    },
    // eine Seite eines weiteren Verzeichnisses namens name; Ergebnis: { eintraege, letzter, abbruch, neues (Überschrift eines anderen, das hier beginnt) }
    verzSeite: function (blob, vorher, signal, melde, rest, name, baende) {
      return frage([blob], VERZ_FRAGE + (baende ? REG_BAENDE : '') + '\n\nGesucht ist nur dieses Verzeichnis: „' + name + '“.' + vorherVerz(vorher, rest), VERZ_SCHEMA, signal, melde).then(function (j) {
        if (!j || !Array.isArray(j.eintraege)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        var F = ['titel', 'ebene', 'seite', 'verweis'], kaputt = false, l = j.eintraege.reduce(function (a, e) {
          var mehr = [], x = entwirre(e || {}, F, mehr);
          kaputt = x.titel !== e.titel || x.seite !== e.seite || x.verweis !== e.verweis; // zählt nur beim letzten Eintrag
          return a.concat(x, mehr);
        }, []).map(function (e) {
          return { nr: null, titel: text(e.titel).replace(/[\s.…]{2,}$/, ''), seite: text(e.seite).replace(/^S\.\s*/, '') || null, ebene: Math.min(4, Math.max(1, Math.round(+e.ebene) || 1)), verweis: text(e.verweis) || null };
        }).filter(function (e) { return e.titel; });
        if (!l.length) throw fehler('leer', 'Auf dieser Seite wurde kein Eintrag gefunden.');
        return { eintraege: l, letzter: text(j.letzter), abbruch: kaputt ? l[l.length - 1].titel : '', neues: text(j.neues) };
      });
    },
    // eine Seite des Bibelstellenregisters; Ergebnis in derselben Form wie ivzSeite (titel = „Johannes 3,16“)
    regSeite: function (blob, vorher, signal, melde, rest, baende) {
      return frage([blob], REG_FRAGE + (baende ? REG_BAENDE : '') + vorherStellen(vorher, rest), REG_SCHEMA, signal, melde).then(function (j) {
        if (!j || !Array.isArray(j.stellen)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        var kaputt = false, buch = '', l = [];
        j.stellen.forEach(function (e) {
          var x = entwirre(e || {}, ['buch', 'stelle', 'seite']), st = text(x.stelle);
          kaputt = x.buch !== e.buch || x.stelle !== e.stelle || x.seite !== e.seite; // zählt nur beim letzten Eintrag
          buch = text(x.buch) || buch; if (!st) return;
          l.push({ nr: null, titel: bibelstellen(st, true).length ? st : (buch + ' ' + st).trim(), seite: text(x.seite).replace(/^S\.\s*/, '') || null, ebene: 1 });
        });
        if (!l.length) throw fehler('leer', 'Auf dieser Seite wurde keine Bibelstelle gefunden.');
        return { eintraege: l, letzter: text(j.letzter), abbruch: kaputt ? l[l.length - 1].titel : '' };
      });
    },
    // eine Verzeichnisseite; vorher: schon vorhandene Einträge. Ergebnis: { eintraege, letzter, abbruch, untertitel } (siehe seitenLuecke, untertitelFehlen)
    ivzSeite: function (blob, vorher, signal, melde, rest) {
      return frage([blob], IVZ_FRAGE + vorherText(vorher, rest), IVZ_SCHEMA, signal, melde).then(function (j) {
        if (!j || !Array.isArray(j.ivz)) throw fehler('kaputt', 'Die Antwort von Gemini war unvollständig. Bitte noch einmal.');
        var abbruch = false, l = j.ivz.reduce(function (a, e) {
          var mehr = [], x = entwirre(e, ['nr', 'titel', 'seite', 'ebene'], mehr);
          abbruch = x.nr !== e.nr || x.titel !== e.titel || x.seite !== e.seite; // zählt nur beim letzten Eintrag
          return a.concat(x, mehr);
        }, []).reduce(function (a, e) { return a.concat(trenneUntertitel(e)); }, []).filter(function (e) { return text(e.titel); }).map(function (e) {
          return { nr: text(e.nr) || null, titel: text(e.titel), seite: text(e.seite) || null, ebene: Math.min(7, Math.max(1, Math.round(+e.ebene) || 1)), ki_schlagworte: [] };
        });
        if (!l.length) throw fehler('leer', 'Auf dieser Seite wurde kein Eintrag gefunden.');
        return { eintraege: l, letzter: text(j.letzter), abbruch: abbruch ? l[l.length - 1].titel : '', untertitel: Math.max(0, Math.round(+j.mit_untertiteln) || 0) };
      });
    }
  };
})();

// ---------- Inhaltsverzeichnis prüfen ----------
// „25—30“ → 25, „xiv“ → römisch 14; null ohne Zahl, NaN wenn unlesbar
function seitenZahl(t) {
  if (!t) return null;
  var m = /^(\d{1,4})(?:\s*[-–—]\s*\d{1,4})?(?:\s*f{1,2}\.?)?\.?$/.exec(t);
  if (m) return { z: +m[1], r: false };
  if (!/^[ivxlc]+\.?$/i.test(t)) return NaN;
  var W = { i: 1, v: 5, x: 10, l: 50, c: 100 }, s = t.toLowerCase().replace('.', ''), z = 0, i;
  for (i = 0; i < s.length; i++) z += W[s[i]] < (W[s[i + 1]] || 0) ? -W[s[i]] : W[s[i]];
  return { z: z, r: true };
}
// Liste gleich lang wie l: Warntext oder ''. Aus der Reihe ist, was nicht zur längsten aufsteigenden Folge gehört – so wird
// bei 481, 401, 499 nur die 401 gemeldet und nicht auch alles danach.
function pruefeIvz(l) {
  var ab = teilAnfaenge(l);
  return [].concat.apply([], ab.map(function (a, k) { return pruefeTeil(l.slice(a, ab[k + 1])); }));
}
// Zwei Bände in einem Buch: Unter einer Überschrift der Ebene 1 ohne Seitenzahl kann die Zählung neu beginnen. Verglichen wird
// jeweils die mittlere von drei Zahlen, damit eine einzelne falsch gelesene Zahl nicht als Neubeginn gilt.
function teilAnfaenge(l) {
  var ab = [0], zahl = l.map(function (e) { var z = seitenZahl(e.seite); return z && !z.r ? z.z : 0; });
  function mitte(a) { return a.length < 3 ? NaN : a.sort(function (x, y) { return x - y; })[1]; }
  l.forEach(function (e, i) {
    if (!i || e.ebene !== 1 || e.seite || !l[i + 1] || l[i + 1].ebene <= 1) return;
    if (mitte(zahl.slice(i).filter(Boolean).slice(0, 3)) < mitte(zahl.slice(ab[ab.length - 1], i).filter(Boolean).slice(-3)) / 2) ab.push(i);
  });
  return ab;
}
// Nummern aus idx, die nicht zur längsten aufsteigenden Folge gehören
function ausDerReihe(idx, wert) {
  var enden = [], vor = {}, gut = {}, k;
  idx.forEach(function (i) {
    var a = 0, b = enden.length, m;
    while (a < b) { m = (a + b) >> 1; if (wert(enden[m]) <= wert(i)) a = m + 1; else b = m; }
    vor[i] = a ? enden[a - 1] : -1; enden[a] = i;
  });
  for (k = enden.length ? enden[enden.length - 1] : -1; k >= 0; k = vor[k]) gut[k] = true;
  return idx.filter(function (i) { return !gut[i]; });
}
function pruefeTeil(l) {
  var w = pruefeNummern(l), zahl = l.map(function (e) { return seitenZahl(e.seite); });
  [false, true].forEach(function (roemisch) {
    var idx = []; zahl.forEach(function (z, i) { if (z && z.r === roemisch) idx.push(i); });
    ausDerReihe(idx, function (i) { return zahl[i].z; }).forEach(function (i) { w[i] = 'Seitenzahl passt nicht in die Reihenfolge'; });
  });
  // fehlende Zahl nur melden, wo sie auf dieser Ebene sonst fast immer steht
  var blatt = l.map(function (e, i) { return !l[i + 1] || l[i + 1].ebene <= e.ebene; }), je = {};
  l.forEach(function (e, i) { if (!blatt[i]) return; var x = je[e.ebene] = je[e.ebene] || { n: 0, mit: 0 }; x.n++; if (e.seite) x.mit++; });
  l.forEach(function (e, i) {
    if (!e.titel.trim()) w[i] = 'Titel fehlt';
    else if (/[{}]/.test((e.nr || '') + e.titel + (e.seite || ''))) w[i] = 'Unerwartete Zeichen';
    else if (zahl[i] !== zahl[i]) w[i] = 'Seitenzahl unklar';
    else if (!e.seite && blatt[i] && je[e.ebene].mit >= 0.8 * je[e.ebene].n) w[i] = 'Seitenzahl fehlt';
  });
  return w;
}
window.__pruefeIvz = pruefeIvz; // für die Browser-Tests

// Lücken in der Zählung (1., 2., 4. oder a), c)) und doppelte Einträge unter demselben Oberpunkt; Zählung darf neu beginnen
var ROEMISCH = ',i,ii,iii,iv,v,vi,vii,viii,ix,x,xi,xii,xiii,xiv,xv,xvi,xvii,xviii,xix,xx,xxi,xxii,xxiii,xxiv,xxv,xxvi,xxvii,xxviii,xxix,xxx'.split(',');
function pruefeNummern(l) {
  var zahl = {}, buchst = {}, davor = {}, gesehen = {}; // je Ebene
  return l.map(function (e) {
    var b = e.ebene, nr = e.nr || '', warn = '', m = /^\D{0,12}?(\d+)[.):]*$/.exec(nr), s, neu, alt, k;
    [zahl, buchst, davor, gesehen].forEach(function (o) { Object.keys(o).forEach(function (x) { if (+x > b) delete o[x]; }); });
    if (m) {
      alt = zahl[b]; zahl[b] = { z: +m[1], nr: nr };
      if (alt && +m[1] !== 1 && +m[1] !== alt.z + 1) warn = 'Nach Nummer ' + alt.nr + ' kommt ' + nr + '. Fehlt davor etwas?';
    } else if ((s = nr.replace(/[^a-zäöü]/gi, '').toLowerCase())) {
      // „i“ kann Buchstabe oder römische Zahl sein: Es genügt, wenn eine der beiden Zählungen passt; nach i darf k kommen
      neu = { r: ROEMISCH.indexOf(s), b: s.length === 1 ? s.charCodeAt(0) - 96 : -1, nr: nr }; alt = buchst[b]; buchst[b] = neu;
      if (alt && (neu.r > 0 || neu.b > 0) && neu.r !== 1 && neu.b !== 1 && !(alt.r > 0 && neu.r === alt.r + 1) && !(alt.b > 0 && (neu.b === alt.b + 1 || (alt.b === 9 && neu.b === 11)))) warn = 'Nach ' + alt.nr + ' kommt ' + nr + '. Fehlt davor etwas?';
    }
    k = [nr, e.titel, e.seite || ''].join('|'); gesehen[b] = gesehen[b] || {};
    // gleiche Zwischentitel ohne Nummer und Seite („Der Inhalt“) kommen vor, aber nicht direkt nacheinander
    if (e.titel.trim() && (davor[b] === k || (gesehen[b][k] && (nr || e.seite)))) warn = 'Steht doppelt da?';
    gesehen[b][k] = true; davor[b] = k;
    return warn;
  });
}
// Fehlt am Ende einer Aufnahme etwas? g.letzter = letzter Eintrag laut Gemini, g.abbruch = letzter Titel, wenn die Antwort dort
// kaputt war. Wird nach jeder Korrektur neu geprüft; ergänzt man das Fehlende, verschwindet die Warnung.
function seitenLuecke(g) {
  var l = g.eintraege, ende = l[l.length - 1], soll = angleichen((g.letzter || '').replace(/[\s.…]*\d*\s*$/, '')) || angleichen(g.letzter);
  if (!ende || STANDARD.test(soll)) soll = '';
  if (!ende) return '';
  if (soll) {
    return l.slice(-3).some(function (e) { return aehnlich(soll, angleichen(e.titel)) || aehnlich(soll, angleichen((e.nr || '') + ' ' + e.titel)); }) ? ''
      : 'Danach fehlt vermutlich etwas. Auf dem Foto steht zuletzt: „' + g.letzter + '“';
  }
  return g.abbruch && g.abbruch === ende.titel ? 'Hier hat Gemini vermutlich abgebrochen. Fehlt danach etwas?' : '';
}
// Mehrere Untertitel in einem Eintrag („A — — B“) werden einzelne. Mit Seitenzahl ist es ein Titel („„Ich, Ich“ — — „um Meinetwillen““).
function trenneUntertitel(e) {
  var t = String(e.titel || '').trim().split(/(?:^|\s+)[—–-](?:\s+[—–-])+(?:\s+|$)/).filter(function (x) { return x.trim(); });
  if (String(e.seite || '').trim() || !t.length) return [e];
  return t.map(function (x, i) { return Object.assign({}, e, { titel: x, nr: i ? null : e.nr }); });
}
window.__trenneUntertitel = trenneUntertitel; // für die Browser-Tests
// g.untertitel = Überschriften mit Untertiteln laut Gemini. Kamen weniger an: Warntext, sonst ''. Wird wie seitenLuecke nach jeder Korrektur neu geprüft.
function mitUntertiteln(l) { return l.filter(function (e, i) { return l[i + 1] && l[i + 1].ebene > e.ebene; }).length; }
function untertitelFehlen(g) {
  var n = mitUntertiteln(g.eintraege), soll = g.untertitel || 0;
  return n >= soll ? '' : 'Auf dieser Seite fehlen vermutlich Untertitel: Auf dem Foto ' + (soll === 1 ? 'hat 1 Überschrift' : 'haben ' + soll + ' Überschriften') + ' welche, hier ' + (n ? 'nur ' + n : 'keine') + '.';
}
// Abschnitte, die laut Auftrag wegbleiben (angeglichen), auch in der Einzahl: „Wichtiger Ort“
var STANDARD = /^(uebersicht|lernziele?|zusammenfassung|wichtiger? (begriffe?|personen?|orte?)|wie war das noch|fragen?|literatur)$/;
// gleich bis auf Lesefehler, oder eines ist ein ganzer Teil des anderen (mehrzeilige Titel)
function aehnlich(a, b) {
  function paare(t) { var p = [], i; for (i = 0; i < t.length - 1; i++) p.push(t.substr(i, 2)); return p; }
  if (!a || !b) return false;
  if (a === b || (' ' + a + ' ').indexOf(' ' + b + ' ') >= 0 || (' ' + b + ' ').indexOf(' ' + a + ' ') >= 0) return true;
  var x = paare(a), y = paare(b), n = x.length + y.length, treffer = 0;
  x.forEach(function (p) { var i = y.indexOf(p); if (i >= 0) { treffer++; y.splice(i, 1); } });
  return n > 0 && 2 * treffer / n >= 0.7;
}
window.__seitenLuecke = seitenLuecke; // für die Browser-Tests
// Nachgelesenen Rest an die Seite hängen. Hat Gemini doch wieder mehr ausgegeben, zählt erst, was nach dem letzten bekannten
// Eintrag kommt. Der letzte Eintrag vor einem Abbruch kann verstümmelt sein: Steht er im Rest noch einmal, gilt der neue.
function restAnhaengen(l, abbruch, rest, gleich) {
  gleich = gleich || function (a, b) { return aehnlich(angleichen(a), angleichen(b)); };
  function k(e) { return e ? angleichen((e.nr || '') + ' ' + e.titel) : ''; }
  var alt = l[l.length - 1], b = l.slice(), i;
  if (abbruch && l.length > 1 && rest.some(function (e) { return gleich(e.titel, alt.titel); })) b.pop();
  for (i = rest.length - 1; i >= 0; i--) if (k(rest[i]) === k(b[b.length - 1]) && (!i || k(rest[i - 1]) === k(b[b.length - 2]))) break;
  rest = rest.slice(i + 1);
  return rest.length ? b.concat(rest) : l;
}
window.__restAnhaengen = restAnhaengen; // für die Browser-Tests

// ISBN ohne Striche, oder '' wenn die Prüfziffer nicht stimmt
function isbnNorm(t) {
  var s = String(t || '').replace(/[^0-9Xx]/g, '').toUpperCase(), i, summe = 0;
  if (/^\d{9}[\dX]$/.test(s)) { for (i = 0; i < 10; i++) summe += (10 - i) * (s[i] === 'X' ? 10 : +s[i]); return summe % 11 ? '' : s; }
  if (/^\d{13}$/.test(s)) { for (i = 0; i < 13; i++) summe += (i % 2 ? 3 : 1) * s[i]; return summe % 10 ? '' : s; }
  return '';
}

function isbn13(t) {
  var s = isbnNorm(t), i, summe = 0;
  if (s.length !== 10) return s;
  s = '978' + s.slice(0, 9);
  for (i = 0; i < 12; i++) summe += (i % 2 ? 3 : 1) * s[i];
  return s + (10 - summe % 10) % 10;
}

// ---------- Angleichen (nur zum Vergleichen, gespeichert wird wie gedruckt) ----------
// Seite aus einer Datei mit Text: Steht jede Zeile in einem Eintrag, und steht jeder Eintrag so im Text? Verglichen wird ohne
// Leerzeichen, damit Trennungen nicht stören; sonst müssen die meisten benachbarten Wortpaare vorkommen.
function dichtText(t) { return angleichen(String(t || '').normalize('NFKC')).replace(/ /g, ''); }
function stehtIn(t, alles) {
  var d = dichtText(t), w = angleichen(String(t).normalize('NFKC')).split(' ').filter(Boolean), i, ja = 0;
  if (alles.indexOf(d) >= 0) return true;
  for (i = 1; i < w.length; i++) if (alles.indexOf(w[i - 1] + w[i]) >= 0) ja++;
  return w.length > 2 && ja >= (w.length - 1) * .6;
}
var VERZ_KOPF = /^(inhalt(s?(verzeichni(s|ss)|uebersicht|angabe))?|contents|seite|page|(stichwort|sach|personen|namen|orts)?(verzeichnis|register)|index)+$/;
// ohne Füllpunkte, Seitenzahl, Nummer und Zählwort („Drittes Kapitel:“); „Zweiter Teil“ allein bleibt stehen
function schaele(z) {
  return String(z).replace(/[\s.…·_]*(S\.\s*)?\d[\d\s,.;\-–—f]*$/, '').replace(/^\s*[\d.)\s]+/, '').replace(/^\p{L}+te[rs]?\s+(Kapitel|Teil|Abschnitt)\b\s*[:.]?(?=.*\p{L})/iu, '').replace(/[\s.…·_]+$/, '').trim();
}
// Zeilen, die in keinem Eintrag vorkommen. Jeder Eintrag zählt nur für eine gleiche Zeile, sonst fiele ein fehlendes zweites
// „Einleitung“ nicht auf; längere Titel dürfen über mehrere Zeilen gehen.
function textFehlt(text, l, dazu) {
  if (!text) return [];
  var offen = l.map(function (e) { var g = (e.nr || '') + ' ' + e.titel; return { roh: dichtText(g), d: dichtText(schaele(g)), ganz: dichtText(g + ' ' + (e.verweis || '')) }; }), rahmen = (dazu || []).map(dichtText), l2 = [];
  function gleich(n) { return function (x) { var i = offen.findIndex(function (o) { return o[n] === x[n]; }); if (i >= 0) offen.splice(i, 1); return i < 0; }; }
  text.split(/\n|\s[—–]\s/).forEach(function (z) {
    // Vor Füllpunkten mit Seitenzahl gehört eine Zahl zum Titel („Psalm 4 ..... 40“); in einer Zeile können zwei Spalten stehen
    var t = z.split(/(?:[.…·_]\s?){3,}\s*\d{1,4}(?=\s|$)/);
    t.forEach(function (y, i) { y = y.trim(); var fest = i < t.length - 1; l2.push({ z: y, fest: fest, roh: dichtText(y), d: fest && schaele(y).length ? dichtText(y) : dichtText(schaele(y)) }); });
  });
  // „Zweites Kapitel“ allein ohne Seitenzahl ist oft nur die Zeile über dem Titel; zählt, wenn solche Wörter auch sonst übernommen wurden
  var ZAEHL = /^\p{L}+te[rs]?\s+(Kapitel|Teil|Abschnitt)\b/iu, mitZaehl = l.some(function (e) { return ZAEHL.test(e.titel); });
  l2 = l2.filter(function (x) { return mitZaehl || !/^\p{L}+te[rs]?\s+(Kapitel|Teil|Abschnitt)\s*[:.]?$/iu.test(x.z); });
  return l2.filter(function (x) { return x.d.replace(/\d/g, '').length > 3 && !VERZ_KOPF.test(x.d) && !STANDARD.test(angleichen(schaele(x.z))) && rahmen.indexOf(x.d) < 0; })
    .filter(gleich('roh')).filter(function (x) { return x.fest || gleich('d')(x); }).filter(function (x) {
      return !offen.some(function (o) { return o.ganz.indexOf(x.d) >= 0; }) && !stehtIn(x.fest ? x.z : schaele(x.z), offen.map(function (o) { return o.ganz; }).join(' '));
    }).map(function (x) { return x.z; });
}
function textFremd(text, e) { // Warntext oder ''; Ergänzungen in [Klammern] sind Absicht
  if (!stehtIn(e.titel.replace(/\s*\[[^\]]*\]\s*$/, ''), dichtText(text))) return 'Steht so nicht im Text der Datei';
  var da = text.match(/\d+/g) || [];
  return (String(e.seite || '').match(/\d+/g) || []).every(function (z) { return da.indexOf(z) >= 0; }) ? '' : 'Diese Seitenzahl steht nicht im Text der Datei';
}
window.__textFehlt = textFehlt; // für die Browser-Tests
// ſ→s, ä/ae, ß/ss, Thür/Tür, seyn/sein, Verzeichniß/Verzeichnis, Zahlwörter; Satzzeichen werden zu Leerzeichen
var ZAHLWORT = { eins: 1, zwei: 2, drei: 3, vier: 4, fuenf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10, elf: 11, zwoelf: 12 };
function angleichen(t) {
  return String(t || '').toLowerCase().normalize('NFC').replace(/ſ/g, 's').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/th/g, 't').replace(/ey/g, 'ei').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .split(' ').map(function (w) { return Object.prototype.hasOwnProperty.call(ZAHLWORT, w) ? String(ZAHLWORT[w]) : w.replace(/niss$/, 'nis'); }).join(' ');
}

// ---------- Suche ----------
// Angeglichene Schreibweise nur zum Vergleichen: Fraktur, Umlaute, alte Rechtschreibung (Thür, Theil, daß, Capitel, todt, Hülfe).
// Auf Suchwort und Text gleich angewendet; strenger als angleichen, weil hier keine Zahlwörter umgesetzt werden.
function suchForm(t) {
  return String(t || '').toLowerCase().normalize('NFC').replace(/ſ/g, 's').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/th/g, 't').replace(/ph/g, 'f').replace(/ey/g, 'ei')
    .replace(/c(?=[eiy])/g, 'z').replace(/c(?![hk])/g, 'k').replace(/niss(?![\p{L}])/gu, 'nis')
    .replace(/todt/g, 'tod').replace(/toedt/g, 'toet').replace(/brod(?![\p{L}])/gu, 'brot').replace(/huelf/g, 'hilf').replace(/gieb/g, 'gib').replace(/eilf/g, 'elf').replace(/seelig/g, 'selig');
}
function suchWoerter(t) { return suchForm(t).match(/[\p{L}\p{N}]+/gu) || []; }
// Wörter eines Textes: w = angeglichen, gross = im Text groß geschrieben (Hauptwort)
function textWoerter(t) {
  return (String(t || '').normalize('NFC').match(/[\p{L}\p{N}]+/gu) || []).map(function (x) { return { w: suchForm(x), gross: /^\p{Lu}/u.test(x) }; });
}
// Wörter, die das Suchwort nur zufällig enthalten (angeglichen, je Suchwort)
var NUR_AEHNLICH = { ehe: /^ehe(r|rn|dem|mal.*)$/, weg: /^weg(en|n.*)$/, hand: /^handel/, rat: /^ration/, art: /^artik|(wart|offart)/, not: /^noti[zs]/, test: /^testam/,
  ehre: /[lkmw]ehre/, ende: /^(?!(wochen|lebens|jahres|welt)ende).+ende/, erbe: /[dgkwt]erbe/, eid: /[lnr]eid/ };
// Passt Suchwort s zum Wort x? Am Wortanfang immer (Ehe → Ehestand), Zahlen nur ganz. Im Wortinneren nur als Teil eines
// zusammengesetzten Hauptworts (Tür → Haustür, Tod → Kreuzestod): nicht in Tätigkeitswörtern (bestehe), nicht nach bloßen
// Vorsilben (Bereich, Erlösung) und nicht im zweiten Zeichen eines Umlauts (Höhe = hoehe enthält kein „Ehe“).
function wortPasst(s, x) {
  var w = x.w, i, vor, nach;
  if (/^\d+$/.test(s)) return w === s;
  if (NUR_AEHNLICH[s] && NUR_AEHNLICH[s].test(w)) return false;
  if (w.indexOf(s) === 0) return true;
  if (s.length < 3 || !x.gross) return false;
  for (i = w.indexOf(s, 1); i > 0; i = w.indexOf(s, i + 1)) {
    vor = w.slice(0, i); nach = w.slice(i + s.length);
    if (s[0] === 'e' && /[aou]$/.test(vor)) continue;
    if (!/^(un|ur|um)$/.test(vor) && (vor.length < 3 || /^(un|vor|mit)?(ver|zer|ent|emp|aufer)$/.test(vor))) continue;
    if (s.length > 4 || /^(e?s|e?n|er|ern|e)?$/.test(nach)) return true; // kurze Wörter nur am Ende, auch gebeugt (Haustüren)
  }
  return false;
}
var suchVorrat = new WeakMap(); // Wörter je Buch, einmal berechnet
function suchVon(b) {
  var v = suchVorrat.get(b); if (v) return v;
  var oben = [];
  v = { titel: textWoerter([b.titel, b.untertitel].join(' ')), autor: textWoerter(b.autor), ivz: (b.ivz || []).map(function (e, i) {
    while (oben.length && b.ivz[oben[oben.length - 1]].ebene >= e.ebene) oben.pop();
    var x = { w: textWoerter(e.titel), oben: oben.slice() }; oben.push(i); return x;
  }) };
  suchVorrat.set(b, v); return v;
}
// Alle Suchwörter müssen vorkommen: im Eintrag selbst, in seinen Oberpunkten, im Buchtitel oder Autor; mindestens eines im Eintrag.
// Ergebnis: [{ buch, selbst (Titel oder Autor passt), eintraege: [Nummern] }], zuerst Bücher, deren Titel oder Autor passt
// ---------- Ausgabe: Tabelle und Fundstellen ----------
// Bücherliste als CSV für Excel (deutsch): UTF-8 mit BOM, Strichpunkt, Zeilenende CRLF; ſ wird rundes s wie in der Anzeige
function alsCsv(buecher) {
  // Excel soll nichts umdeuten: Formelzeichen am Anfang entschärfen, „3-4“ nicht zum Datum machen
  function text(t) {
    t = String(t || '').replace(/ſ/g, 's').trim();
    return /^[=+\-@\t]/.test(t) ? "'" + t : /^\d[\d.,:\/ -]*$/.test(t) ? '="' + t + '"' : t;
  }
  // ohne Striche würde aus der ISBN eine gerundete Zahl
  function isbn(t) { t = String(t || '').trim(); return /^\d{13}$/.test(t) ? t.slice(0, 3) + '-' + t.slice(3) : /^\d{9}[\dXx]$/.test(t) ? t.slice(0, 9) + '-' + t[9] : t; }
  function feld(w) { w = String(w === null || w === undefined ? '' : w); return /[";\r\n]/.test(w) ? '"' + w.replace(/"/g, '""') + '"' : w; }
  var zeilen = [['Titel', 'Untertitel', 'Autor', 'Auflage', 'Auflage Nr.', 'Jahr', 'Verlag', 'ISBN', 'Sprache', 'Fraktur', 'Standort', 'Exemplare', 'Notiz', 'Einträge im Inhaltsverzeichnis', 'Inhaltsverzeichnis vollständig', 'Band']];
  buecher.forEach(function (b) {
    var n = (b.ivz || []).length;
    zeilen.push([text(b.titel), text(b.untertitel), text(b.autor), text(b.auflage), b.auflage_nr, b.jahr, text(b.verlag), isbn(b.isbn), text(b.sprache), b.fraktur ? 'ja' : 'nein',
      text(b.standort), b.exemplare || 1, text(b.notiz), n, n && b.ivz_vollstaendig ? 'ja' : 'nein', bandNr(b)]);
  });
  return '\ufeff' + zeilen.map(function (z) { return z.map(feld).join(';') + '\r\n'; }).join('');
}
// Seitenangabe eines Eintrags; ohne eigene Seite: wo das Kapitel beginnt
function seiteVon(b, i) {
  if (i.verz) return [i.seite && i.seite + (i.teil ? ' (' + i.teil + ')' : ''), i.verweis].filter(Boolean).join('; ') || (i.unter ? 'siehe Unterstichwörter' : '');
  if (i.register) return i.seite;
  var ab = suchVon(b).ivz[i].oben.map(function (o) { return b.ivz[o].seite; }).filter(Boolean).pop();
  return b.ivz[i].seite ? 'S. ' + b.ivz[i].seite : ab ? 'ab S. ' + ab : '';
}
// Weg zum Eintrag: seine Oberpunkte
function wegText(b, i) { return i.register ? (i.name || 'Bibelstellenregister') + i.quelle : suchVon(b).ivz[i].oben.map(function (o) { return b.ivz[o].titel; }).join(' › '); }
// Fundstellen als Markdown. Die Seite steht vorn: „- 1. Die Ehe“ würde sonst als Liste in der Liste gelesen
function alsMarkdown(frage, funde) {
  function text(t) { return String(t || '').replace(/ſ/g, 's').replace(/\s+/g, ' ').trim().replace(/[\\`*_\[\]<>]/g, '\\$&'); }
  return '## Fundstellen zu „' + text(frage) + '“\n' + funde.map(function (f) {
    var b = f.buch, a = b.auflage || (b.auflage_nr ? b.auflage_nr + '. Auflage' : ''), jahr = b.jahr && a.indexOf(b.jahr) < 0 ? b.jahr : '';
    return '\n### ' + text(b.titel) + '\n' + text([bandName(b), b.autor, a, jahr, b.standort && 'Standort: ' + b.standort].filter(Boolean).join(' · ')) + '\n' + (f.eintraege.length || f.ganz ? '\n' : '')
      + (f.ganz ? '- Ganzes Buch' + (f.grund ? ' – ' + text(f.grund) : '') + '\n' : '')
      + f.eintraege.map(function (i) {
        var e = i.register ? i : b.ivz[i], oben = wegText(b, i);
        return '- ' + (seiteVon(b, i) || 'ohne Seite') + ': ' + text([e.nr, e.titel].filter(Boolean).join(' ')) + (oben ? ' (' + text(oben) + ')' : '') + (f.gruende && f.gruende[i] ? ' – ' + text(f.gruende[i]) : '') + '\n';
      }).join('');
  }).join('');
}
function suche(buecher, frage) {
  var s = suchWoerter(frage), aus = [];
  if (!s.length) return aus;
  function in_(l, x) { return l.some(function (w) { return wortPasst(x, w); }); }
  buecher.forEach(function (b) {
    var v = suchVon(b), buch = s.map(function (x) { return in_(v.titel, x) || in_(v.autor, x); }), l = [];
    var hier = v.ivz.map(function (e) { return s.map(function (x) { return in_(e.w, x); }); });
    v.ivz.forEach(function (e, i) {
      if (hier[i].some(Boolean) && s.every(function (x, k) { return hier[i][k] || buch[k] || e.oben.some(function (o) { return hier[o][k]; }); })) l.push(i);
    });
    // weitere Verzeichnisse: nur das Stichwort zählt, nicht der Verweis; das Hauptwort hilft wie ein Oberpunkt
    verzTeile(b).forEach(function (t) {
      t.zeilen.forEach(function (z, n) {
        if (z.nurKopf) return;
        z.w = z.w || textWoerter(z.wort); z.ganz = z.ganz || textWoerter(z.titel);
        if (s.some(function (x) { return in_(z.w, x); }) && s.every(function (x, k) { return buch[k] || in_(z.ganz, x); })) l.push(z);
      });
    });
    var selbst = buch.every(Boolean);
    if (selbst || l.length) aus.push({ buch: b, selbst: selbst, eintraege: l });
  });
  return aus.sort(function (a, b) { return b.selbst - a.selbst; });
}
window.__suche = suche; // für die Browser-Tests

// ---------- Bibelstellen ----------
// Eine Stelle ist { b: Nummer des Bibelbuchs, von, bis } mit Kapitel * 1000 + Vers; ganzes Kapitel 3 = 3000 bis 3999, „3,5ff“ bis 3999.
// Zeile: Name | Kapitel | Schreibweisen (angeglichen mit suchForm; Ziffer davor = nur mit dieser Nummer)
var BIBEL = [
  '1. Mose|50|1Mose 1Mos 1Mo 1Moses 1Mosis Genesis Gen Gn', '2. Mose|40|2Mose 2Mos 2Mo 2Moses 2Mosis Exodus Exod Ex', '3. Mose|27|3Mose 3Mos 3Mo 3Moses 3Mosis Levitikus Lev Lv',
  '4. Mose|36|4Mose 4Mos 4Mo 4Moses 4Mosis Numeri Num Nm', '5. Mose|34|5Mose 5Mos 5Mo 5Moses 5Mosis Deuteronomium Deut Dtn Dt', 'Josua|24|Josua Jos', 'Richter|21|Richter Richt Ri', 'Rut|4|Rut Ruth',
  '1. Samuel|31|1Samuel 1Samuelis 1Sam 1Sm 1Sa', '2. Samuel|24|2Samuel 2Samuelis 2Sam 2Sm 2Sa', '1. Könige|22|1Könige 1Kön 1Kg 1Kge 1Reg', '2. Könige|25|2Könige 2Kön 2Kg 2Kge 2Reg',
  '1. Chronik|29|1Chronik 1Chronika 1Chron 1Chr', '2. Chronik|36|2Chronik 2Chronika 2Chron 2Chr', 'Esra|10|Esra Esr', 'Nehemia|13|Nehemia Neh', 'Ester|10|Ester Esther Est', 'Hiob|42|Hiob Hi Ijob Job',
  'Psalm|150|Psalm Psalmen Pss Ps Psal', 'Sprüche|31|Sprüche SprücheSalomos SprücheSalomonis SprücheSalomo Sprichwörter Sprüchw Spr Sprch Proverbien Prov', 'Prediger|12|Prediger PredigerSalomo PredigerSalomos PredigerSalomonis Pred Prd Kohelet Koh',
  'Hoheslied|8|Hoheslied Hohelied HohesLied HoheLied Hohenlied HohenLied Hohesl Hohel Hld Hl', 'Jesaja|66|Jesaja Jesaia Jesaias Jes', 'Jeremia|52|Jeremia Jeremias Jerem Jer', 'Klagelieder|5|Klagelieder KlageliederJeremias KlageliederJeremiä Klagel Klgl Kla Threni',
  'Hesekiel|48|Hesekiel Hesek Hes Ezechiel Ezech Ez', 'Daniel|12|Daniel Dan', 'Hosea|14|Hosea Hos', 'Joel|4|Joel Joe', 'Amos|9|Amos Am', 'Obadja|1|Obadja Obad Ob', 'Jona|4|Jona Jonas Jon', 'Micha|7|Micha Mich Mi', 'Nahum|3|Nahum Nah Na',
  'Habakuk|3|Habakuk Habak Hab', 'Zefanja|3|Zefanja Zephanja Zephania Zeph Zef', 'Haggai|2|Haggai Hagg Hag', 'Sacharja|14|Sacharja Sacharia Zacharja Sach Sac', 'Maleachi|4|Maleachi Mal',
  'Matthäus|28|Matthäus Matthäi Matth Matt Mat Mt', 'Markus|16|Markus Marci Mark Mar Mk Mrk', 'Lukas|24|Lukas Lucä Luk Lk', 'Johannes|21|Johannes Johannis Joh Jh', 'Apostelgeschichte|28|Apostelgeschichte Apostelgesch Apostg Apgsch Apg Acta Act',
  'Römer|16|Römer Röm Rm', '1. Korinther|16|1Korinther 1Korinth 1Kor', '2. Korinther|13|2Korinther 2Korinth 2Kor', 'Galater|6|Galater Gal', 'Epheser|6|Epheser Ephes Eph', 'Philipper|4|Philipper Philip Phil', 'Kolosser|4|Kolosser Koloss Kol',
  '1. Thessalonicher|5|1Thessalonicher 1Thessal 1Thess 1Thes 1Th', '2. Thessalonicher|3|2Thessalonicher 2Thessal 2Thess 2Thes 2Th', '1. Timotheus|6|1Timotheus 1Timotheum 1Timoth 1Tim 1Ti', '2. Timotheus|4|2Timotheus 2Timotheum 2Timoth 2Tim 2Ti',
  'Titus|3|Titus Titum Tit', 'Philemon|1|Philemon Philem Phlm Phm', '1. Petrus|5|1Petrus 1Petri 1Petr 1Pet 1Pt', '2. Petrus|3|2Petrus 2Petri 2Petr 2Pet 2Pt', '1. Johannes|5|1Johannes 1Johannis 1Joh 1Jh', '2. Johannes|1|2Johannes 2Johannis 2Joh 2Jh', '3. Johannes|1|3Johannes 3Johannis 3Joh 3Jh',
  'Hebräer|13|Hebräer Hebr Heb Hbr', 'Jakobus|5|Jakobus Jakobi Jak Jac Jk', 'Judas|1|Judas Judä Jud', 'Offenbarung|22|Offenbarung OffenbarungJohannes OffenbarungJohannis Offenb Offb Off Apokalypse Apok Apk',
  'Judit|16|Judit Judith Jdt', 'Weisheit|19|Weisheit WeisheitSalomos WeisheitSalomonis Weish', 'Tobit|14|Tobit Tobias Tob', 'Sirach|51|Sirach JesusSirach Sir', 'Baruch|6|Baruch Bar', '1. Makkabäer|16|1Makkabäer 1Makk 1Mak', '2. Makkabäer|15|2Makkabäer 2Makk 2Mak'
].map(function (z) { z = z.split('|'); return { name: z[0], kapitel: +z[1], formen: z[2].split(' ') }; });
var BIBEL_NAMEN = {};
BIBEL.forEach(function (x, i) { x.formen.forEach(function (f) { BIBEL_NAMEN[suchForm(f)] = i; }); });
// gibt es auch als gewöhnliches Wort („Am 3. Sonntag“): nur mit Vers
var BIBEL_UNSICHER = /^(am|ob|na|mi|hi|ri|ex|hl|bar|mal|mark|mar|job|off|akt|est|num|weisheit)$/;
// Nummern der Bibelbücher zu einem Namen; ohne Nummer („Korinther“) alle, wenn mehrdeutig erlaubt ist
function bibelBuch(nr, name, mehrdeutig) {
  var w = suchForm(name).replace(/[^\p{L}]/gu, ''), formen = [w, w.replace(/(briefe?s?|evangeliums?|buche?s?)$/, ''), w.replace(/s$/, '')], i, n, aus = [];
  function da(k) { return Object.prototype.hasOwnProperty.call(BIBEL_NAMEN, k); }
  for (i = 0; i < formen.length; i++) if (nr && da(nr + formen[i])) return [BIBEL_NAMEN[nr + formen[i]]];
  for (i = 0; i < formen.length; i++) if (da(formen[i])) return [BIBEL_NAMEN[formen[i]]];
  if (mehrdeutig && !nr) for (i = 0; i < formen.length; i++) { for (n = 1; n < 6; n++) if (da(n + formen[i])) aus.push(BIBEL_NAMEN[n + formen[i]]); if (aus.length) return aus; }
  return [];
}
// Kapitel und Verse ab Stelle pos: „3,5“, „3:5“, „Kap. 3, V. 5“, „1-11“, „25,19-36,43“, „8,5-13.26-40“, „9,43; 10,6.17“, „3,5ff“.
// Ergebnis: { stellen, ende, vers: Vers oder „Kap.“ stand da } oder null
function kapitelVerse(t, pos, b) {
  var max = BIBEL[b].kapitel, stellen = [], ende = pos, sicher = false, kap, v, m, mm, bis;
  function nimm(re) { re.lastIndex = pos; var x = re.exec(t); if (x) pos = re.lastIndex; return x; }
  function dazu(von, zu) { if (von >= 1000 && zu >= von && Math.floor(zu / 1000) <= max && von % 1000 <= 176 && (zu % 1000 <= 176 || zu % 1000 === 999)) stellen.push({ b: b, von: von, bis: zu }); }
  function folge() { m = nimm(/\s*(ff?)(?!\p{L})\.?/iuy); return m ? m[1].length : 0; }
  while ((m = nimm(/\s*([CK]ap(?:itels?|\.)?\s*)?(\d{1,3})(?!\d)/iuy))) {
    // „; 1 Kor 3“ oder „; 2. Mose 4“: Die Zahl gehört schon zum nächsten Buch
    if (stellen.length && /^\s*\.?\s*(?!ff?(?!\p{L})|V(?:erse?)?[.\s\d])\p{L}/iu.test(t.slice(pos))) break;
    if (m[1]) sicher = true;
    kap = +m[2]; v = nimm(/\s*(?:[,:](\s*)(?:V(?:erse?|\.)?\s*)?|\.?\s*V(?:erse?|\.)\s*)(\d{1,3})(?!\d)(?:[a-d](?!\p{L}))?/iuy);
    // Obadja, Philemon, 2. und 3. Johannes, Judas haben nur ein Kapitel: „Judas 5“ und „Judas 1-2“ sind Verse; „Judas Kap. 1“ das Kapitel
    if (!v && max === 1 && !m[1]) { v = [0, '', kap]; kap = 1; }
    if (!v) {
      bis = nimm(/\s*-\s*(\d{1,3})(?!\d)(?!\s*[,:]\s*\d)/uy); mm = bis ? 0 : folge();
      dazu(kap * 1000, (bis ? +bis[1] : mm === 2 ? max : kap + mm) * 1000 + 999);
    } else {
      sicher = true; mm = +v[2];
      for (;;) {
        // „3,1-4,2“ geht bis Kapitel 4; „3,1-10, 12“ ist eine Aufzählung (Abstand nur beim zweiten Komma)
        bis = nimm(/\s*-\s*(\d{1,3})(?!\d)(?:\s*[,:](\s*)(\d{1,3})(?!\d))?(?:[a-d](?!\p{L}))?/uy);
        if (bis && bis[3] && bis[2] && !v[1]) { pos -= bis[0].length; bis = nimm(/\s*-\s*(\d{1,3})/uy); }
        if (bis && bis[3]) { dazu(kap * 1000 + mm, bis[1] * 1000 + +bis[3]); kap = +bis[1]; }
        else if (bis) dazu(kap * 1000 + mm, kap * 1000 + +bis[1]);
        else { m = folge(); dazu(kap * 1000 + mm, kap * 1000 + (m === 2 ? 999 : mm + m)); }
        m = nimm(/\s*[.,]\s*(\d{1,3})(?!\d)(?:[a-d](?!\p{L}))?(?!\s*[,:]\s*\d)(?!\s*\.?\s*(?!ff?(?!\p{L}))\p{L})/iuy);
        if (!m) break;
        mm = +m[1];
      }
    }
    ende = pos;
    if (!nimm(/\s*;/y)) break;
  }
  return stellen.length ? { stellen: stellen, ende: ende, vers: sicher } : null;
}
// Alle Bibelstellen eines Textes: [{ stellen, start, ende }]; suche = Eingabe im Suchfeld (klein geschrieben, „Korinther 13“ ohne Nummer).
// nurNamen: die genannten Bibelbücher (Nummern), ohne Kapitel zu verlangen
function bibelstellen(text, suche, nurNamen) {
  var t = String(text || '').normalize('NFC').replace(/[–—−]/g, '-'), aus = [], m, b, w, k, pos;
  var re = /(^|[^\p{L}\p{N}])((?:([1-5])|(III|II|I)(?=[\s.]))\s*\.?\s*(?:Buch(?:e?s)?\s+(?:der\s+)?)?(?:Brief(?:e?s)?\s+(?:des\s+(?:Apostels\s+)?(?:Paulus\s+)?)?(?:an\s+(?:die|den)\s+)?)?)?(\p{L}+)(\s+(?:Lied(?:es)?|Salomo(?:s|nis)?|Johannis|Johannes|Jeremi(?:ä|ae|as)|Sirach)(?!\p{L}))?/giu;
  while ((m = re.exec(t))) {
    var nr = m[3] || (m[4] ? String(m[4].length) : ''), anfang = m.index + m[1].length, wort = anfang + (m[2] || '').length + m[5].length;
    re.lastIndex = wort;
    if (!suche && !/^\p{Lu}/u.test(m[5])) continue;
    b = m[6] ? bibelBuch(nr, m[5] + m[6]) : []; pos = wort + (b.length ? m[6].length : 0); w = suchForm(m[5]);
    if (!b.length) b = bibelBuch(nr, m[5], suche);
    if (!b.length) continue;
    if (nurNamen) { if (w.length > 2 && !BIBEL_UNSICHER.test(w)) aus.push(b[0]); continue; }
    pos += /^\s*[.,]?\s*/.exec(t.slice(pos))[0].length;
    k = b.map(function (x) { return kapitelVerse(t, pos, x); }).filter(Boolean);
    if (!k.length || ((suche ? /^(am|na|ob)$/ : BIBEL_UNSICHER).test(w) && !k[0].vers)) continue;
    aus.push({ stellen: [].concat.apply([], k.map(function (x) { return x.stellen; })), start: anfang, ende: k[0].ende });
    re.lastIndex = k[0].ende;
  }
  return aus;
}
function ueberschneidet(x, y) { return x.b === y.b && x.von <= y.bis && y.von <= x.bis; }
function stelleText(x, ohneBuch) {
  var k = Math.floor(x.von / 1000), v = x.von % 1000, k2 = Math.floor(x.bis / 1000), v2 = x.bis % 1000, eins = BIBEL[x.b].kapitel === 1;
  var t = !v ? (k === k2 ? k : k + '-' + k2) : (eins ? '' : k + ',') + v + (k !== k2 ? '-' + k2 + ',' + v2 : v2 === 999 ? 'ff' : v2 !== v ? '-' + v2 : '');
  return (ohneBuch ? '' : BIBEL[x.b].name + ' ') + t;
}
// Reihenfolge der Bibel, engere Stellen vor weiteren
function nachBibel(x, y) { return x.b - y.b || x.von - y.von || x.bis - y.bis; }
window.__bibel = { stellen: bibelstellen, text: stelleText, ueberschneidet: ueberschneidet }; // für die Browser-Tests

// Bibelstellen aus den Titeln des Inhaltsverzeichnisses: [{ i: Nummer des Eintrags, stellen, ohneBuch }], wird nie gespeichert.
// Steht nur „(8,26-40)“ oder „(Kap. 3-11)“ da (ohneBuch), kommt das Bibelbuch vom nächsten Oberpunkt, der eines nennt; findet sich
// keines, bleibt der Eintrag weg. Ein Oberpunkt mit eigener Klammerstelle zählt nicht: In „Johannes (8,14-25)“ ist die Person gemeint.
var ivzStellenVorrat = new WeakMap();
function ivzStellen(b) {
  var aus = ivzStellenVorrat.get(b); if (aus) return aus;
  var l = b.ivz || [], KLAMMER = /\(\s*(?=\d{1,3}\s*[,:]\s*\d|[CK]ap)/i;
  aus = [];
  l.forEach(function (e, i) {
    var direkt = bibelstellen(e.titel), t = e.titel.replace(/[–—−]/g, '-'), m, k = null, oben, n;
    if (direkt.length) { aus.push({ i: i, stellen: [].concat.apply([], direkt.map(function (x) { return x.stellen; })), ohneBuch: false }); return; }
    if (!(m = KLAMMER.exec(t))) return;
    oben = suchVon(b).ivz[i].oben;
    for (n = oben.length - 1; n >= 0 && !k; n--) {
      if (KLAMMER.test(l[oben[n]].titel)) continue;
      bibelstellen(l[oben[n]].titel, false, true).some(function (buch) { return (k = kapitelVerse(t, m.index + m[0].length, buch)); });
    }
    if (k) aus.push({ i: i, stellen: k.stellen, ohneBuch: true });
  });
  ivzStellenVorrat.set(b, aus); return aus;
}
window.__ivzStellen = ivzStellen; // für die Browser-Tests
// Stellen eines Registereintrags („Johannes 3,1-10“) oder null, wenn etwas daran nicht zu verstehen ist
function registerStelle(t) {
  t = String(t || ''); var l = bibelstellen(t), rest = t.normalize('NFC');
  if (!l.length) l = bibelstellen(t, true);
  l.slice().reverse().forEach(function (x) { rest = rest.slice(0, x.start) + rest.slice(x.ende); });
  l = [].concat.apply([], l.map(function (x) { return x.stellen; }));
  return l.length && !/\d/.test(rest) && l.every(function (x) { return x.b === l[0].b; }) ? l : null;
}
// Warnungen zum fotografierten Register, gleich lang wie l; baende: Bücher, wenn es für mehrere Bände gilt
function pruefeRegister(l, baende) {
  var st = l.map(function (e) { return registerStelle(e.titel); }), je = {}, da = {}, w = l.map(function () { return ''; }), davor = -1, jeBand = baende ? pruefeBaende(l, baende) : [];
  st.forEach(function (x, i) {
    if (!x) return;
    var b = x[0].b;
    if (b !== davor && je[b]) w[i] = BIBEL[b].name + ' kam weiter oben schon. Richtiges Bibelbuch?';
    (je[b] = je[b] || []).push(i); davor = b;
  });
  Object.keys(je).forEach(function (b) { ausDerReihe(je[b], function (i) { return st[i][0].von; }).forEach(function (i) { w[i] = w[i] || 'Stelle passt nicht in die Reihenfolge'; }); });
  l.forEach(function (e, i) {
    var k = e.titel + '|' + e.seite;
    if (!e.titel.trim()) w[i] = 'Stelle fehlt';
    else if (!st[i]) w[i] = 'Bibelstelle nicht erkannt (Buch oder Kapitel unmöglich?)';
    else if (!e.seite) w[i] = 'Seitenzahl fehlt';
    else if (!baende && !/^[\d\sfn.,;*()–—-]+$/.test(e.seite) || !/\d/.test(e.seite)) w[i] = 'Seitenzahl unklar';
    else if (baende && jeBand[i]) w[i] = jeBand[i];
    else if (da[k]) w[i] = 'Steht doppelt da?';
    da[k] = true;
  });
  return w;
}
function gleicheStelle(a, b) {
  var x = registerStelle(a), y = registerStelle(b);
  return x && y ? x[0].b === y[0].b && x[0].von === y[0].von && x[0].bis === y[0].bis : angleichen(a) === angleichen(b);
}
// wie seitenLuecke, aber die letzte Stelle muss genau stimmen
function registerLuecke(g) {
  var ende = g.eintraege[g.eintraege.length - 1], soll = angleichen(g.letzter); if (!ende) return '';
  if (soll) {
    return g.eintraege.slice(-3).some(function (e) { return gleicheStelle(e.titel, g.letzter) || (!registerStelle(g.letzter) && (' ' + angleichen(e.titel)).endsWith(' ' + soll)); }) ? ''
      : 'Danach fehlt vermutlich etwas. Auf dem Foto steht zuletzt: „' + g.letzter + '“';
  }
  return g.abbruch && g.abbruch === ende.titel ? 'Hier hat Gemini vermutlich abgebrochen. Fehlt danach etwas?' : '';
}
window.__register6 = { pruefe: pruefeRegister, luecke: registerLuecke }; // für die Browser-Tests
// Zeilen des gespeicherten Registers; i ist hier kein Eintrag im Inhaltsverzeichnis, sondern { register, titel, seite, quelle }.
// Ein Register für alle Bände wird auf die verbundenen Bücher verteilt; was keinem gehört, bleibt bei dem Buch, in dem es gedruckt ist.
// quelle: „ in Band 3“, wenn die Stelle aus dem Register eines anderen Bandes kommt
var registerVorrat = new WeakMap();
function zeilenVon(e, i, z) { (registerStelle(e[0]) || []).forEach(function (x) { z.push({ x: x, i: i }); }); }
function verteiltesRegister(g, heim) {
  var alle = Bestand.buecher(), v = registerVorrat.get(g); if (v && v.alle === alle) return v.je;
  var je = {}, baende = baendeVon(heim), genug = baende.every(bandNr), quelle = ' in ' + (bandName(heim) || '„' + heim.titel + '“');
  baende.forEach(function (b) { je[b.id] = []; });
  g.eintraege.forEach(function (e) {
    var t = e[1] ? verteileSeiten(e[1], baende) : [{ buch: heim, seite: '' }];
    t.forEach(function (x) {
      var s = x.seite ? 'S. ' + x.seite : '', b = x.buch || heim;
      if (!x.buch) s = x.band ? 'Band ' + x.band + ', ' + s + (genug ? ' (nicht im Bestand)' : ' (Band noch nicht zugeordnet)') : s + ' (Band unklar)';
      zeilenVon(e, { register: true, titel: e[0], seite: s, quelle: b === heim ? '' : quelle }, je[b.id]);
    });
  });
  registerVorrat.set(g, { alle: alle, je: je }); return je;
}
function registerZeilen(b) {
  var g = Register.von(b.id), z = [];
  if (g && !g.baende) {
    z = registerVorrat.get(g);
    if (!z) {
      z = []; registerVorrat.set(g, z);
      g.eintraege.forEach(function (e) { zeilenVon(e, { register: true, titel: e[0], seite: e[1] ? 'S. ' + e[1] + (g.teil ? ' (' + g.teil + ')' : '') : '', quelle: '' }, z); });
    }
  }
  baendeVon(b).forEach(function (x) { var r = Register.von(x.id); if (r && r.baende) z = z.concat(verteiltesRegister(r, x)[b.id] || []); });
  return z;
}
// Zeilen des Bibelstellenregisters in der Reihenfolge der Bibel: { x: Stelle, i: Eintrag im Inhaltsverzeichnis oder im Register }
function stellenZeilen(b) {
  return registerZeilen(b).concat(ivzStellen(b).reduce(function (a, e) { return a.concat(e.stellen.map(function (x) { return { x: x, i: e.i }; })); }, [])).sort(function (a, c) { return nachBibel(a.x, c.x); });
}

// Bibelstellen in der Eingabe („arndt joh 3,5“, auch „joh 3 5“): { stellen, woerter (was sonst noch dasteht) } oder null
function frageStellen(frage) {
  var t = String(frage || '').normalize('NFC').replace(/[–—−]/g, '-').replace(/(\d)\s+(\d{1,3})(?!\d)(?!\s*\.?\s*\p{L})/gu, '$1,$2'), l = bibelstellen(t, true), rest = t;
  if (!l.length) return null;
  l.slice().reverse().forEach(function (x) { rest = rest.slice(0, x.start) + ' ' + rest.slice(x.ende); });
  return { stellen: [].concat.apply([], l.map(function (x) { return x.stellen; })), woerter: suchWoerter(rest) };
}
// Treffer ist jede Überschneidung: Joh 3,5 findet Joh 3,1-10 und Joh 3. Je Buch zuerst die genaue Stelle, dann was ganz in der
// gesuchten liegt, dann von eng nach weit. Weitere Wörter müssen im Eintrag, seinen Oberpunkten, im Buchtitel oder Autor stehen.
// Ergebnis wie suche; dahinter hängen die gewöhnlichen Treffer der Stichwortsuche.
function sucheStellen(buecher, frage) {
  var q = frageStellen(frage), wort = suche(buecher, frage); if (!q) return wort;
  function in_(l, w) { return l.some(function (x) { return wortPasst(w, x); }); }
  var aus = [];
  buecher.forEach(function (b) {
    var v = suchVon(b), treffer = [], da = new Set(), alt = wort.find(function (f) { return f.buch === b; }), gruende = {};
    var offen = q.woerter.filter(function (w) { return !in_(v.titel, w) && !in_(v.autor, w); });
    stellenZeilen(b).forEach(function (z) {
      var rang = null;
      q.stellen.forEach(function (s) {
        if (!ueberschneidet(s, z.x)) return;
        var neu = s.von === z.x.von && s.bis === z.x.bis ? [0, 0] : z.x.von >= s.von && z.x.bis <= s.bis ? [1, z.x.von] : [2, z.x.bis - z.x.von];
        if (!rang || neu[0] < rang[0] || (neu[0] === rang[0] && neu[1] < rang[1])) rang = neu;
      });
      if (!rang || !offen.every(function (w) { return !z.i.register && [z.i].concat(v.ivz[z.i].oben).some(function (i) { return in_(v.ivz[i].w, w); }); })) return;
      treffer.push({ z: z, rang: rang });
    });
    treffer.sort(function (x, y) { return x.rang[0] - y.rang[0] || x.rang[1] - y.rang[1]; });
    // Einträge mit eigener Bibelstelle zählen nur über diese, sonst käme „1. Johannes 3,5“ über die Wörter wieder herein
    var mit = {}; ivzStellen(b).forEach(function (e) { mit[e.i] = true; });
    var l = treffer.map(function (t) { return t.z.i; }).concat(alt ? alt.eintraege.filter(function (i) { return !mit[i]; }) : []).filter(function (i) { return da.has(i) ? false : !!da.add(i); });
    // „Der Eunuch (8,26-40)“ nennt das Bibelbuch nicht, also dazuschreiben
    ivzStellen(b).forEach(function (e) { if (e.ohneBuch && da.has(e.i)) gruende[e.i] = e.stellen.map(function (x) { return stelleText(x); }).join('; '); });
    if (l.length || (alt && alt.selbst)) aus.push({ buch: b, selbst: !!alt && alt.selbst, eintraege: l, gruende: gruende, n: treffer.length });
  });
  return aus.sort(function (a, b) { return !!b.n - !!a.n || b.selbst - a.selbst; });
}
window.__sucheStellen = sucheStellen; // für die Browser-Tests

// ---------- Weitere Verzeichnisse: Namen, Verweise, Prüfen ----------
// Voller Name je Eintrag: „platonisches“ unter „Denken“ → „Denken, platonisches“; „seelischer“ unter „Bereich, ekklesiogener“ → „Bereich, seelischer“,
// weil das Unterstichwort zum Wort vor dem Komma gehört. Bei Personen und Orten gehört das Komma zum Namen („Luther, Martin“).
// Ergebnis: [{ name, haupt: Nummer des Eintrags der Ebene 1 }]
function verzNamen(l, art) {
  var pfad = [];
  return l.map(function (e, i) {
    while (pfad.length && pfad[pfad.length - 1].ebene >= e.ebene) pfad.pop();
    var o = pfad[pfad.length - 1], m = !o && art !== 'person' && art !== 'ort' && /^([^,(]+),/.exec(e.titel), name = o ? o.kopf + ', ' + e.titel : e.titel;
    pfad.push({ ebene: e.ebene, kopf: m ? m[1].trim() : name, i: i });
    return { name: name, haupt: pfad[0].i };
  });
}
// Ziele eines Verweises: [{ text, i: Nummer des Eintrags oder -1 }]. „siehe Bereich, seelischer“ kann ein Stichwort sein oder zwei.
function verweisZiele(verweis, namen) {
  var t = String(verweis || '').replace(/^\s*[(→\s]*(?:(?:siehe|vgl\.?|s\.|unter|u\.|auch|a\.|dort|d\.|bei)(?=\s|$)\s*)*/i, '').replace(/[\s.)]+$/, '');
  if (!namen.index) {
    var x = { ganz: {}, worte: {} };
    namen.forEach(function (n, i) {
      var k = angleichen(n.name), kopf = angleichen(n.name.split(',')[0]), w = k.split(' ').sort().join(' ');
      if (!(('_' + k) in x.ganz)) x.ganz['_' + k] = i;
      if (n.haupt === i && !(('~' + kopf) in x.ganz)) x.ganz['~' + kopf] = i;
      if (!(('_' + w) in x.worte)) x.worte['_' + w] = i;
    });
    namen.index = x;
  }
  function finde(s) {
    var k = angleichen(s), x = namen.index, l = [x.ganz['_' + k], x.worte['_' + k.split(' ').sort().join(' ')], x.ganz['~' + k]].filter(function (i) { return i !== undefined; });
    return k && l.length ? l[0] : -1;
  }
  function teile(s, trenner) {
    var i = finde(s); if (i >= 0 || !trenner.length) return [{ text: s, i: i }];
    var l = s.split(trenner[0]).map(function (y) { return y.trim(); }).filter(Boolean), aus = [].concat.apply([], l.map(function (y) { return teile(y, trenner.slice(1)); }));
    return aus.some(function (y) { return y.i >= 0; }) || trenner[0].source === ';' ? aus : [{ text: s, i: -1 }]; // „Zorn, göttlicher“ nicht zerlegen, wenn beides fehlt
  }
  return t ? teile(t, [/;/, /,|\s+(?:und|u\.)\s+/]) : [];
}
// Warnungen, gleich lang wie l
var VERZ_SEITE = /^(?:S\.\s*)?(?:\d{1,4}|[ivxlc]+)(?:\s*[-–—]\s*(?:\d{1,4}|[ivxlc]+))?\s*(?:ff?\.?)?\s*(?:\*+|\([^()]*\)|(?:A|Anm|n|Fn)\.?\s*\d*)?\.?$/i;
function pruefeVerz(l, art, baende) {
  var jeBand = baende ? pruefeBaende(l, baende) : []; // Verzeichnis für alle Bände: „1: 45; 2: 12“
  var w = l.map(function () { return ''; }), namen = verzNamen(l, art), da = {}, haupt = [], beste = null;
  // Reihenfolge nur nach den ersten zwei Buchstaben: Innerhalb davon ordnet jedes Buch anders (ä wie a oder ae, Wort für Wort oder nicht).
  function wort(i) { return l[i].titel.replace(/ſ/g, 's').replace(/^[^\p{L}]+/u, ''); }
  function form(t, ae, sch) {
    t = t.toLowerCase().normalize('NFC'); if (ae) t = t.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue');
    t = t.normalize('NFD').replace(/ß/g, 'ss').replace(/[^a-z]/g, '').replace(/j/g, 'i');
    return sch && /^s(ch|t)/.test(t) ? (t[1] === 'c' ? 's{a' : 's{b') : t.slice(0, 2); // alte Register: S, Sch, St getrennt
  }
  l.forEach(function (e, i) { if (namen[i].haupt === i && /\p{L}/u.test(e.titel) && !/^(von|vom|van|de|den|der|die|das|du|la|le|zu|zum|zur|in|im|auf|am|an) /.test(wort(i))) haupt.push(i); });
  [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(function (v) {
    var f = {}; haupt.forEach(function (i) { f[i] = form(wort(i), v[0], v[1]); });
    var x = ausDerReihe(haupt, function (i) { return f[i]; }); if (!beste || x.length < beste.length) beste = x;
  });
  // Viele Ausreißer: Das Verzeichnis ist gar nicht nach dem Alphabet geordnet
  if (beste && beste.length <= Math.max(2, haupt.length / 5)) {
    beste.forEach(function (i) { w[i] = 'Passt nicht ins Alphabet. Richtig gelesen?'; });
    if (haupt.length >= 40) haupt.filter(function (i) { return beste.indexOf(i) < 0; }).forEach(function (i, n, a) { // ganze Buchstaben fehlen: vermutlich eine Seite vergessen
      var ABC = 'abdefghiklmnoprstuvwz', x = n ? ABC.indexOf(form(wort(a[n - 1]), 0, 0)[0]) : -1, y = ABC.indexOf(form(wort(i), 0, 0)[0]);
      if (x >= 0 && y - x > 3) w[i] = 'Nach „' + l[a[n - 1]].titel + '“ kommt „' + l[i].titel + '“. Fehlt dazwischen eine Seite?';
    });
  }
  var ende = haupt.length ? form(wort(haupt[haupt.length - 1]), 1, 0) : '';
  l.forEach(function (e, i) {
    var k = angleichen(namen[i].name) + '|' + e.seite + '|' + e.verweis, unter = !!l[i + 1] && l[i + 1].ebene > e.ebene, fehlt;
    if (!e.titel.trim()) w[i] = 'Stichwort fehlt';
    else if (/[{}]/.test(e.titel + (e.seite || '') + (e.verweis || ''))) w[i] = 'Unerwartete Zeichen';
    else if (e.ebene > (i ? l[i - 1].ebene : 0) + 1) w[i] = i ? 'Zu weit eingerückt?' : 'Unterstichwort ohne Stichwort davor';
    else if (!e.seite && !e.verweis && !unter) w[i] = 'Seitenzahl fehlt';
    else if (jeBand[i]) w[i] = jeBand[i];
    else if (!baende && e.seite && !e.seite.split(/\s*[;,]\s*|\.\s+(?=\d)/).filter(Boolean).every(function (s) { return VERZ_SEITE.test(s); })) w[i] = 'Seitenzahl unklar';
    else if (da[k]) w[i] = 'Steht doppelt da?';
    else if (e.verweis) {
      // Steht das Ziel im Alphabet erst nach dem letzten gelesenen Stichwort, kommt es wohl noch
      fehlt = verweisZiele(e.verweis, namen).filter(function (z) { return z.i < 0 && form(z.text, 1, 0) <= ende; });
      if (fehlt.length) w[i] = w[i] || 'Verweis auf „' + fehlt[0].text + '“: Dieses Stichwort steht nicht da.';
    }
    da[k] = true;
  });
  return w;
}
// wie seitenLuecke, aber die letzten Wörter müssen genau stimmen: Nachbarn sehen sich im Alphabet zu ähnlich
function verzLuecke(g) {
  var ende = g.eintraege[g.eintraege.length - 1], soll = angleichen((g.letzter || '').replace(/[\s.…,]*[\d,\s]*f{0,2}\.?\s*$/, '')); if (!ende) return '';
  if (soll) {
    return g.eintraege.slice(-2).some(function (e) { var t = angleichen(e.titel), v = angleichen(e.titel + ' ' + (e.verweis || '')); return t && (t === soll || v === soll || (' ' + soll + ' ').indexOf(' ' + t + ' ') >= 0 || (' ' + t + ' ').indexOf(' ' + soll + ' ') >= 0); }) ? ''
      : 'Danach fehlt vermutlich etwas. Auf dem Foto steht zuletzt: „' + g.letzter + '“';
  }
  return g.abbruch && g.abbruch === ende.titel ? 'Hier hat Gemini vermutlich abgebrochen. Fehlt danach etwas?' : '';
}
// gespeicherte Form ↔ Form in der Korrektur
function verzPaar(e) { return [e.titel, e.seite || null].concat(e.ebene > 1 || e.verweis ? [e.ebene] : [], e.verweis ? [e.verweis] : []); }
function verzEintrag(p) { return { nr: null, titel: p[0], seite: p[1] || null, ebene: p[2] || 1, verweis: p[3] || null }; }
// Zeilen der weiteren Verzeichnisse eines Buches: [{ g, zeilen }]; Zeile wie beim Bibelstellenregister { register, titel, seite, quelle }, dazu
// verz (Kennung), platz (Nummer des Eintrags), name (Überschrift), wort (nur dieses Wort), ebene, haupt, verweis
var verzVorrat = new WeakMap();
function verzBasis(g) {
  var l = verzVorrat.get(g); if (l) return l;
  var e = g.eintraege.map(verzEintrag), namen = verzNamen(e, g.art);
  l = e.map(function (x, i) {
    return { register: true, verz: g.id, platz: i, name: g.name, titel: namen[i].name, wort: x.titel, ebene: x.ebene, haupt: namen[i].haupt, verweis: x.verweis || '', roh: x.seite || '', seite: x.seite ? 'S. ' + x.seite : '', teil: g.teil || '', quelle: '' };
  });
  l.forEach(function (z, i) { z.unter = !!l[i + 1] && l[i + 1].ebene > z.ebene; });
  l.namen = namen; verzVorrat.set(g, l); return l;
}
// Ein Verzeichnis für alle Bände: jede Seite zum richtigen Buch, sonst (Band unklar oder fehlt, Verweis) zu dem, in dem es gedruckt ist.
// Fehlt einem Unterstichwort dort sein Hauptwort, kommt es als Überschrift dazu (nurKopf: kein Treffer der Suche)
var verzJeBand = new WeakMap();
function verteiltesVerz(g, heim) {
  var alle = Bestand.buecher(), v = verzJeBand.get(g); if (v && v.alle === alle) return v.je;
  var je = {}, baende = baendeVon(heim), genug = baende.every(bandNr), quelle = ' in ' + (bandName(heim) || '„' + heim.titel + '“'), l = verzBasis(g);
  function oben(i) { for (var k = i - 1; k >= 0; k--) if (l[k].ebene < l[i].ebene) return k; return -1; }
  baende.forEach(function (b) { je[b.id] = []; });
  l.forEach(function (z, i) {
    if (!z.roh && !z.verweis && z.unter) return; // nur Hauptwort: kommt mit seinen Unterstichwörtern
    (z.roh ? verteileSeiten(z.roh, baende) : [{ buch: heim, seite: '' }]).forEach(function (x) {
      var b = x.buch || heim, s = x.seite ? 'S. ' + x.seite : '', da = je[b.id];
      if (!x.buch) s = x.band ? 'Band ' + x.band + ', ' + s + (genug ? ' (nicht im Bestand)' : ' (Band noch nicht zugeordnet)') : s + ' (Band unklar)';
      for (var k = oben(i), fehlt = []; k >= 0 && !da.some(function (y) { return y.platz === k; }); k = oben(k)) fehlt.unshift(k);
      fehlt.forEach(function (k) { da.push(Object.assign({}, l[k], { seite: '', verweis: '', nurKopf: !!(l[k].roh || l[k].verweis), quelle: b === heim ? '' : quelle })); });
      da.push(Object.assign({}, z, { seite: s, verweis: b === heim ? z.verweis : '', quelle: b === heim ? '' : quelle }));
    });
  });
  verzJeBand.set(g, { alle: alle, je: je }); return je;
}
// Alle Verzeichnisse, die für dieses Buch gelten: seine eigenen und die anderer Bände für alle Bände
function verzTeile(b) {
  var aus = Verz.zu(b.id).map(function (g) { return { g: g, zeilen: g.baende ? verteiltesVerz(g, b)[b.id] || [] : verzBasis(g), quelle: '' }; });
  baendeVon(b).forEach(function (x) {
    if (x.id !== b.id) Verz.zu(x.id).forEach(function (g) { var z = g.baende ? verteiltesVerz(g, x)[b.id] || [] : []; if (z.length) aus.push({ g: g, zeilen: z, quelle: z[0].quelle }); });
  });
  return aus;
}
// Buchstabe zum Aufklappen: „Ärger“ → A, „»Setting«“ → S, „von Balthasar“ → B, sonst „#“
function verzBuchstabe(wort) {
  var t = wort.replace(/ſ/g, 's').replace(/^[^\p{L}\p{N}]+/u, '').replace(/^(?:(?:von|vom|van|zu|zur|zum|de|der|den|du|la|le)\s+)+(?=\p{Lu})/u, '').normalize('NFD').slice(0, 1).toUpperCase();
  return /[A-Z]/.test(t) ? t : /\p{L}/u.test(t) ? t : '#';
}
window.__verz9 = { namen: verzNamen, ziele: verweisZiele, pruefe: pruefeVerz, luecke: verzLuecke, paar: verzPaar, eintrag: verzEintrag }; // für die Browser-Tests

// ---------- Mehrere Bände ----------
// Jeder Band ist ein eigenes Buch. Verbunden sind Bücher mit derselben Kennung reihe_id; der zuerst gewählte Band braucht keine,
// für ihn gilt seine id. So wird beim Verbinden und Lösen immer nur ein Buch gespeichert.
// band: Nummer; band_von, band_bis: Seiten des Bandes, nur wenn die Seitenzahlen über alle Bände durchlaufen.
function reiheVon(b) { return b.reihe_id || b.id; }
// alle verbundenen Bände samt b selbst, nach Nummer
function baendeVon(b) {
  return [b].concat(andereBaende(b)).sort(function (x, y) { return (bandNr(x) || 1e4) - (bandNr(y) || 1e4); });
}
function andereBaende(b) { return (Bestand.buecher() || []).filter(function (x) { return x.id !== b.id && reiheVon(x) === reiheVon(b); }); }
// Eingetragene Bandnummer; fehlt sie bei einem verbundenen Buch, zählt die aus dem Titel, wenn kein anderer Band sie hat
function bandNr(b) {
  if (b.band) return b.band;
  var l = andereBaende(b), n = l.length ? bandAusTitel(b) : null;
  return n && !l.some(function (x) { return (x.band || bandAusTitel(x)) === n; }) ? n : null;
}
// Kann ein Register dieses Buches für mehrere Bände gelten? Auch wenn die anderen nicht im Bestand sind
function istBand(b) { return !!b.band || baendeVon(b).length > 1; }
function bandName(b) { var n = bandNr(b); return n ? 'Band ' + n : ''; }
function roemisch(t) { var w = { I: 1, V: 5, X: 10 }; return t.split('').reduce(function (n, z, i) { return n + (w[z] < (w[t[i + 1]] || 0) ? -w[z] : w[z]); }, 0); }
function bandZahl(t) { return /^\d+$/.test(t) ? +t : roemisch(t); }
// „Dogmatik, Band II“ → 2, sonst null
function bandAusTitel(b) { var m = /(?:^|[^\p{L}])(?:Band|Bd\.?)\s*(\d{1,2}|[IVX]+)(?![\p{L}\d])/u.exec([b.titel, b.untertitel].join(' ')); return m ? bandZahl(m[1]) : null; }

// Seitenangabe eines Registers für mehrere Bände: „1: 45, 67f; 2: 12“, auch „II, 45“, „Bd. 2, 45“ oder „2/45“
// → [{ band: 1, seite: „45, 67f“ }, …]; band null: Es steht keiner da. „3,45“ ist nicht eindeutig und zählt als ohne Band.
function seitenMitBand(t) {
  t = String(t || '').normalize('NFC').replace(/[–—−]/g, '-').trim();
  var MARKE = /(^|[\s;,.(])(?:(?:Band|Bd\.?)\s*(\d{1,2}|[IVX]+)(?![\p{L}\d])|([IVX]+)(?![\p{L}\d])|(\d{1,2})(?=\s*[:\/]))\s*[:,.\/]?\s*(?=(?:S\.\s*)?\d)/gu, l = [], m, ab = 0, band = null;
  function dazu(bis) { var x = t.slice(ab, bis).replace(/^[\s;,.]*(S\.\s*)?|[\s;,(]+$/g, ''); if (x) l.push({ band: band, seite: x }); }
  while ((m = MARKE.exec(t))) { dazu(m.index); band = bandZahl(m[2] || m[3] || m[4]); ab = MARKE.lastIndex; }
  dazu(t.length); return l;
}
// verteilt die Seiten auf die verbundenen Bände: [{ buch oder null, band oder null, seite }]; je Band ein Eintrag.
// Ohne Bandangabe entscheidet der Seitenbereich, aber nur, wenn er bei allen Bänden eingetragen ist
function verteileSeiten(t, baende) {
  var aus = [], alleBereiche = baende.every(function (b) { return b.band_von && b.band_bis; });
  function dazu(b, band, seite) {
    var x = aus.find(function (y) { return y.buch === b && y.band === band; });
    if (x) x.seite += ', ' + seite; else aus.push({ buch: b, band: band, seite: seite });
  }
  seitenMitBand(t).forEach(function (x) {
    if (x.band) return dazu(baende.find(function (b) { return bandNr(b) === x.band; }) || null, x.band, x.seite);
    x.seite.split(/\s*[;,.]\s*(?=\d)/).forEach(function (s) {
      var n = parseInt(s, 10), b = alleBereiche && baende.find(function (y) { return n >= y.band_von && n <= y.band_bis; });
      dazu(b || null, b ? bandNr(b) : null, s);
    });
  });
  return aus;
}
// Warnungen zu den Seiten eines Registers für alle Bände, gleich lang wie l
function pruefeBaende(l, baende) {
  var fremd = {}, w = l.map(function (e) {
    if (!e.seite) return '';
    var t = verteileSeiten(e.seite, baende), offen = t.find(function (x) { return !x.buch && !x.band; });
    if (!t.length || t.some(function (x) { return !/^[\d\sfn.,;*()-]+$/.test(x.seite) || !/\d/.test(x.seite); })) return 'Seitenzahl unklar';
    if (offen) return 'Band unklar bei S. ' + offen.seite + '. Bitte so schreiben: „2: 45“';
    var weit = t.find(function (x) { return x.buch && x.buch.band_von && x.seite.split(/\s*[;,.]\s*(?=\d)/).some(function (s) { var n = parseInt(s, 10); return n < x.buch.band_von || n > x.buch.band_bis; }); });
    return weit ? 'Band ' + weit.band + ' hat nur S. ' + weit.buch.band_von + '–' + weit.buch.band_bis : '';
  });
  // Ein Band, der fehlt, wird einmal gemeldet; kommt er nur selten vor, ist er wohl verlesen
  l.forEach(function (e, i) { if (e.seite) verteileSeiten(e.seite, baende).forEach(function (x) { if (!x.buch && x.band) (fremd[x.band] = fremd[x.band] || []).push(i); }); });
  Object.keys(fremd).forEach(function (b) { fremd[b].slice(0, fremd[b].length > 3 ? 1 : 3).forEach(function (i) { w[i] = w[i] || 'Band ' + b + ' ist mit diesem Buch nicht verbunden. Richtig gelesen?'; }); });
  return w;
}
window.__baende = { lies: seitenMitBand, verteile: verteileSeiten, pruefe: pruefeBaende }; // für die Browser-Tests

// ---------- Dubletten und Auflagen ----------
// Ergebnis: Liste { buch, art }, die eindeutigen zuerst:
//   'gleich'  sicher dasselbe Buch in derselben Ausgabe → nicht noch einmal speichern
//   'auflage' gleicher Titel und Autor, aber andere oder unklare Ausgabe → Nutzer entscheidet
//   'isbn'    gleiche ISBN, anderer Titel (Teilbücher eines Bandes, oder Titel einer neuen Auflage geändert) → Nutzer entscheidet
// Die ISBN allein beweist nichts: Manche Verlage behalten sie über alle Auflagen, Sammelbände teilen sie.
function findeDubletten(neu, buecher) {
  var FUELL = /^(und|von|der|die|das|dr|prof|hg|hrsg|lic|theol)$/;
  function namen(t) { return angleichen(t).split(' ').filter(function (w) { return w.length > 2 && !FUELL.test(w); }); }
  // 2 = passt, 1 = unklar, 0 = verschieden
  function autor(a, b) {
    a = namen(a); b = namen(b);
    if (!a.length || !b.length) return 1;
    var k = a.length <= b.length ? a : b, g = k === a ? b : a, n = k.filter(function (w) { return g.indexOf(w) >= 0; }).length;
    return n === k.length ? 2 : n ? 1 : 0;
  }
  function leer(x) { return x === null || x === undefined || x === ''; }
  function gleicheAusgabe(a, b) {
    var t = angleichen(a.untertitel), u = angleichen(b.untertitel);
    if (t && u && t !== u) return false;
    if (leer(a.auflage_nr) !== leer(b.auflage_nr) || (!leer(a.auflage_nr) && a.auflage_nr !== b.auflage_nr)) return false;
    return !leer(a.jahr) && a.jahr === b.jahr;
  }
  var titel = angleichen(neu.titel), isbn = isbn13(neu.isbn), l = [];
  buecher.forEach(function (b) {
    if (b.id === neu.id) return;
    var gleicheIsbn = !!isbn && isbn === isbn13(b.isbn), a = autor(neu.autor, b.autor);
    if (titel && titel === angleichen(b.titel) && (a || gleicheIsbn)) l.push({ buch: b, art: (a === 2 || gleicheIsbn) && gleicheAusgabe(neu, b) ? 'gleich' : 'auflage' });
    else if (gleicheIsbn) l.push({ buch: b, art: 'isbn' });
  });
  var rang = { gleich: 0, auflage: 1, isbn: 2 };
  return l.sort(function (x, y) { return rang[x.art] - rang[y.art]; });
}
window.__dubletten = findeDubletten; // für die Browser-Tests

// ---------- Verbindungstest ----------
// fragt nur die Angaben zum Modell ab; das zählt nicht als Leseanfrage im Tageskontingent
function testeGemini() {
  if (!lies('gemini')) return Promise.reject(new Error('kein Schlüssel gespeichert'));
  return hole('https://generativelanguage.googleapis.com/v1beta/models/' + modell(), { 'x-goog-api-key': lies('gemini') }).then(function (a) {
    if (a.status === 400 || a.status === 401 || a.status === 403) throw new Error('Schlüssel wird nicht angenommen');
    if (a.status === 404) throw new Error('Modell ' + modell() + ' gibt es nicht mehr – anderes wählen');
    if (a.status === 429) throw new Error('Kontingent aufgebraucht, später noch einmal');
    if (a.status === 503) throw new Error('Gemini ist gerade überlastet, später noch einmal');
    if (!a.ok) throw new Error('Gemini antwortet mit Fehler ' + a.status);
    return 'Schlüssel gültig, Modell ' + modell() + ' vorhanden.';
  });
}

// ---------- Oberfläche ----------
var unberuehrt = function () { return false; }; // true: ein Neuladen verliert nichts (für die Übernahme einer neuen Version)
(function () {
  var $ = function (id) { return document.getElementById(id); };
  MODELLE.forEach(function (m) { $('modell').add(new Option(m[1], m[0])); });

  function zeigeStand() {
    var pat = !!lies('pat'), gemini = !!lies('gemini'), tage = pat ? tageBisAblauf(lies('patAblauf')) : null;
    $('patStand').textContent = pat ? 'Gespeichert.' : 'Noch nicht eingetragen.';
    $('geminiStand').textContent = gemini ? 'Gespeichert.' : 'Noch nicht eingetragen.';
    $('patLoeschen').hidden = !pat; $('geminiLoeschen').hidden = !gemini;
    $('einrichten').hidden = pat && gemini; $('bestandStand').hidden = !pat; $('zuErfassen').hidden = !(pat && gemini); $('neuesBuch').hidden = !(pat && gemini); if (!pat) $('neuLaden').hidden = $('buchSucheTeil').hidden = true; $('zuSuche').hidden = $('zuLeseliste').hidden = !pat;
    var w = $('patWarnung');
    w.hidden = tage === null || tage > WARNTAGE;
    if (!w.hidden) w.textContent = (tage < 0 ? 'Der GitHub-PAT ist abgelaufen.' : tage === 0 ? 'Der GitHub-PAT läuft heute ab.'
      : 'Der GitHub-PAT läuft in ' + tage + (tage === 1 ? ' Tag' : ' Tagen') + ' ab.') + ' Bitte auf GitHub erneuern und hier eintragen.';
  }
  function leereFelder() {
    $('pat').value = ''; $('gemini').value = '';
    $('patAblauf').value = lies('patAblauf'); $('modell').value = modell();
    $('meldung').textContent = ''; $('testErgebnis').textContent = '';
  }
  // Aufnahme eines Verzeichnisses: #ivz/Buch, #register/Buch (Bibelstellen), #verzeichnis/Buch (neu) oder #verzeichnis/Buch/Verzeichnis
  function ivAdresse() {
    var m = /^#(ivz|register|verzeichnis)\/([^\/]+)(?:\/([^\/]+))?$/.exec(location.hash);
    return m && { art: m[1] === 'ivz' ? 'ivz' : m[1] === 'register' ? 'reg' : 'verz', id: m[2], vid: m[3] || null };
  }
  // Ansicht über die Adresse (#einstellungen), damit die Zurück-Taste des Handys geht
  function zeigeAnsicht() {
    var e = location.hash === '#einstellungen', f = location.hash === '#erfassen' && !!lies('pat') && !!lies('gemini');
    var v = lies('pat') && lies('gemini') ? ivAdresse() : null, reg = !!v && v.art === 'reg', verz = !!v && v.art === 'verz';
    var a = lies('pat') ? /^#aendern\/(.+)$/.exec(location.hash) : null;
    $('ivz').hidden = !v; $('aendern').hidden = !a;
    var u = lies('pat') ? /^#buch\/(.+)$/.exec(location.hash) : null;
    $('buch').hidden = !u;
    var s = location.hash === '#suche' && !!lies('pat');
    var eb = location.hash === '#ebooks' && !!lies('pat') && !!lies('gemini'); $('ebooks').hidden = !eb;
    var le = location.hash === '#leseliste' && !!lies('pat'); $('leseliste').hidden = !le;
    if (e || f || s || le || (!v && !u && !a)) herkunft = s ? 'suche' : le ? 'leseliste' : ''; // ein Buch gehört zu dem Reiter, aus dem es geöffnet wurde
    $('einstellungen').hidden = !e; $('erfassen').hidden = !f; $('suche').hidden = !s; $('start').hidden = e || f || eb || s || le || !!v || !!u || !!a;
    // Reiter unten markieren; oben steht, wo man gerade ist, „Zurück“ nur in den Unterseiten eines Buches
    [['zuBuecher', !e && !f && !eb && !herkunft], ['zuSuche', herkunft === 'suche'], ['zuLeseliste', herkunft === 'leseliste'], ['zuErfassen', f || eb], ['zuEinstellungen', e]].forEach(function (t) { if (t[1]) $(t[0]).setAttribute('aria-current', 'page'); else $(t[0]).removeAttribute('aria-current'); });
    $('zurueckOben').hidden = !(v || u || a || eb);
    $('ortName').textContent = a ? 'Angaben ändern' : e ? 'Einstellungen' : f ? 'Neues Buch' : eb ? 'eBook-Dateien' : u ? 'Buch' : reg ? 'Bibelstellenregister' : verz ? 'Verzeichnis' : v ? 'Inhaltsverzeichnis' : s ? 'Suche' : le ? 'Leseliste' : 'Bücher';
    leereFelder(); zeigeStand();
    if (u) { zeigeBuch(u[1]); $('buchHinweis').textContent = buchHinweis; buchHinweis = ''; }
    if (a) oeffneAendern(a[1]);
    if (f || eb || v || u || a) $('gespeichert').hidden = $('gespeichertIvz').hidden = true;
    if (!e) ladeBestand();
    if (s || u || a || f || eb || reg || verz) ladeRegister(); else if (le) ladeVerz();
    if (v) oeffneIvz(v.id, v.art, v.vid);
    if ((s || le || u) && lies('pat') && navigator.onLine) Listen.lade();
    if (le) zeigeLeseliste();
    if (e || f || eb) listeY = 0;
    if (eb) zeigeEbooks();
    if (f && $('buchSuche').value) { $('buchSuche').value = ''; zeigeBuecher(); } // das neue Buch soll danach in der Liste stehen
    window.scrollTo(0, s ? sucheY : le ? lesY : $('start').hidden ? 0 : listeY); // zurück in der Liste an dieselbe Stelle
    var fundstelle = u && ($('buchVerz').querySelector('.ziel') || $('buchEintraege').querySelector('.ziel')); if (fundstelle) fundstelle.scrollIntoView({ block: 'center' });
  }
  // Beim Start und nach neuem PAT laden; Fehler zeigen und „Erneut laden“ anbieten
  var ladeNr = 0;
  // Bestandsliste nach Titel
  var listeY = 0, sucheY = 0, lesY = 0, herkunft = '';
  function merkeStelle() { if (!$('start').hidden) listeY = window.scrollY; else if (!$('suche').hidden) sucheY = window.scrollY; else if (!$('leseliste').hidden) lesY = window.scrollY; }
  function sortiert(l) {
    return l.slice().sort(function (a, b) { return a.titel.localeCompare(b.titel, 'de', { numeric: true }) || (a.jahr || 0) - (b.jahr || 0); });
  }
  function auflage(b) { return b.auflage || (b.auflage_nr ? b.auflage_nr + '. Auflage' : ''); }
  // Nur für die Anzeige: gespeichert und beim Korrigieren bleibt das ſ wie gedruckt
  function rundesS(t) { return String(t || '').replace(/ſ/g, 's'); }
  function neu(art, text, klasse) { var x = document.createElement(art); if (text) x.textContent = text; if (klasse) x.className = klasse; return x; }
  function buchKnopf(b) {
    var li = neu('li'), k = neu('button', '', 'buch'), n = (b.ivz || []).length, jahr = b.jahr && auflage(b).indexOf(b.jahr) < 0 ? b.jahr : '';
    k.type = 'button';
    k.appendChild(neu('strong', rundesS(b.titel)));
    k.appendChild(neu('span', rundesS([bandName(b), b.autor, auflage(b), jahr].filter(Boolean).join(' · '))));
    if (b.standort) k.appendChild(neu('span', rundesS('Standort: ' + b.standort)));
    if (!b.ivz_vollstaendig) k.appendChild(neu('span', n ? 'Inhaltsverzeichnis unvollständig (' + n + ' Einträge)' : 'Inhaltsverzeichnis fehlt noch', 'fehlt'));
    k.addEventListener('click', function () { merkeStelle(); ansicht.ziel = -1; ansicht.vziel = null; location.hash = 'buch/' + b.id; });
    li.appendChild(k); return li;
  }
  // Bücherliste, beim Tippen auf passende Bücher verkürzt. Der Wortanfang wie getippt zählt immer, damit auch halbe Wörter
  // schon treffen („P“ → Philipper, „Art“ → Artikel); sonst gelten die Regeln der Stichwortsuche.
  function zeigeBuecher() {
    var l = sortiert(Bestand.buecher() || []), frage = $('buchSuche').value.trim();
    function roh(t) { return rundesS(t).toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) || []; }
    var s = roh(frage), da = !s.length ? l : l.filter(function (b) {
      var t = [bandName(b), b.titel, b.untertitel, b.autor, b.standort, b.jahr].filter(Boolean).join(' '), anfang = roh(t), w = textWoerter(t);
      return s.every(function (x) { return anfang.some(function (y) { return y.indexOf(x) === 0; }) || w.some(function (y) { return wortPasst(suchForm(x), y); }); });
    });
    $('buecher').textContent = ''; da.forEach(function (b) { $('buecher').appendChild(buchKnopf(b)); });
    $('start').classList.toggle('sucht', !!frage);
    $('buchSucheStand').textContent = !s.length ? '' : da.length ? da.length + ' von ' + mehrzahl(l.length, 'Buch', 'Büchern') : 'Kein Buch gefunden zu „' + frage + '“.';
  }
  function zeigeBestand() {
    var l = Bestand.buecher() || [];
    $('bestandStand').textContent = anzahl(l); $('neuLaden').hidden = false;
    $('buchSucheTeil').hidden = !l.length; zeigeBuecher(); if (!$('ebooks').hidden) zeigeEbooks();
    $('tabelleTeil').hidden = !l.length; $('tabelleStand').textContent = '';
    fuelleFilter(l); zeigeSuche(); if (!$('leseliste').hidden) zeigeLeseliste();
  }

  // ---------- eBook-Dateien (Stufe 12) ----------
  // Nur im Arbeitsspeicher; nacheinander angesehen, damit große Dateien das Handy nicht überlasten
  // { datei, e (Ergebnis), fehler, latein (Nutzer widerspricht Fraktur), buchId (gespeichertes Buch), neu (trotz gleicher Datei neu), meldung, arbeitet }
  var ebooks = [], ebookLaeuft = false, ebookVor = null; // ebookVor: { ort, seiten, eintraege } für die Verzeichnisansicht
  // „gesamt.md“ heißen alle Dateien des Konverters: Überschrift dazu, damit die Notiz etwas aussagt
  function ebookName(x) { return x.datei.name + (/^gesamt\.(md|txt)$/i.test(x.datei.name) && x.e && x.e.ueberschrift ? ' (Fraktur-Konverter, „' + rundesS(x.e.ueberschrift) + '“)' : ''); }
  function ebookBuch(x) {
    var l = Bestand.buecher() || [];
    if (x.buchId) return l.find(function (b) { return b.id === x.buchId; });
    var d = !x.neu && x.e && Ebook.dubletten(x.datei.name, x.e, l)[0]; return d && d.grund === 'gleiche Datei' ? d.buch : null;
  }
  function alsFotos(l) { return l.map(function (s) { SeitenText.set(s.blob, s.text); return { id: crypto.randomUUID(), blob: s.blob, url: URL.createObjectURL(s.blob) }; }); }
  // Seiten vorbereiten; danach übernehmen dieselben Ansichten wie bei Fotos
  function ebookArbeite(x, was, dann) {
    if (x.arbeitet || stapel) return;
    x.arbeitet = true; x.meldung = 'Seiten werden vorbereitet …'; zeigeEbooks();
    Ebook.seiten(x.datei, x.e, was).then(function (l) {
      if (ebookArt(x) === 'scan') l.forEach(function (s) { s.text = ''; }); // verlesener Text unter dem Scan hilft nicht
      x.arbeitet = false; x.meldung = ''; dann(l);
    }, function (f) { x.arbeitet = false; x.meldung = f && f.message || 'Die Datei lässt sich nicht lesen.'; })
      .finally(function () { if (!$('ebooks').hidden) zeigeEbooks(); });
  }
  // Scan: zuerst die Seiten finden (eine, höchstens zwei Anfragen), dann wie eine Datei mit Text
  function ebookSuche(x, dann) {
    ebookLauf(x, 'Seiten werden gesucht', function (signal, melde) {
      return Ebook.suche(x.datei, x.e, function (b, n) { return Gemini.seitenArten(b, n, signal, function (t) { melde('Seiten werden gesucht: ' + t, true); }); }, signal, melde).then(function () { return function () { if (ebookArt(x) !== 'fraktur') dann(); }; });
    });
  }
  // Längere Arbeit an einer Datei, abbrechbar. tu(signal, melde(Text, sofort zeigen)) → Promise auf eine Funktion für danach
  function ebookLauf(x, was, tu) {
    if (x.arbeitet || stapel) return;
    var ab = x.abbruch = new AbortController(), bild = 0;
    function melde(t, gleich) { if (gleich) bild = 0; x.meldung = t + ' …'; if (!$('ebooks').hidden && Date.now() - bild > 300) { bild = Date.now(); zeigeEbooks(); } }
    x.arbeitet = true; melde(was); Wach.an();
    tu(ab.signal, melde).then(function (dann) { x.arbeitet = false; x.meldung = ''; dann(); }, function (f) { x.arbeitet = false; x.meldung = f && f.message || 'Die Datei lässt sich nicht lesen.'; }).finally(function () { x.abbruch = null; Wach.aus(); if (!$('ebooks').hidden) zeigeEbooks(); });
  }
  // Ohne gedrucktes Verzeichnis: Überschriften aus dem Text, mit Auswahl durch Gemini oder nur nach Schriftgröße
  function ebookUeberschriften(x, mitGemini) {
    ebookLauf(x, 'Überschriften werden gesucht', function (signal, melde) {
      return Ebook.ueberschriften(x.datei, function (i, n) { if (signal.aborted) throw fehler('abbruch', 'Abgebrochen.'); melde('Überschriften werden gesucht: Seite ' + i + ' von ' + n); }).then(function (u) {
        if (signal.aborted) throw fehler('abbruch', 'Abgebrochen.');
        var b = ebookBuch(x);
        return (mitGemini && u.kandidaten.length ? Gemini.waehle(b ? b.titel : x.datei.name, u.kandidaten, signal, function (t) { melde('Überschriften: ' + t, true); }) : Promise.resolve(u.eintraege)).then(function (l) {
          if (!l.length) throw fehler('leer', 'Keine Überschriften gefunden.');
          return function () { ebookEinlesen(x, 'ivz', '', l, HINWEIS_OHNE + (u.gedruckt ? '' : ' Die Seitenzahlen sind die Seiten im PDF.')); };
        });
      });
    });
  }
  var HINWEIS_OHNE = 'Das Buch hat kein gedrucktes Verzeichnis. Diese Liste ist aus den Überschriften im Buch zusammengestellt; bitte prüfen, ob welche fehlen.';
  // Scan ohne Verzeichnis: alle Seiten ansehen, eine Anfrage je Gruppe. Bei einem Abbruch oder leerem Kontingent geht es dort weiter.
  function ebookScanAlles(x) {
    var s = x.scan = x.scan || { ab: 1, eintraege: [] };
    ebookLauf(x, 'Seiten werden vorbereitet', async function (signal, melde) {
      while (s.ab <= x.e.seiten) {
        var l = await Ebook.scanGruppe(x.datei, x.e, s.ab, signal, melde);
        if (l.length) s.eintraege = s.eintraege.concat(await Gemini.bildUeberschriften(l.map(function (y) { return y.blob; }), l.map(function (y) { return y.nr; }), s.eintraege, signal, function (t) { melde('Seite ' + s.ab + ' bis ' + Math.min(x.e.seiten, s.ab + Ebook.GRUPPE - 1) + ': ' + t, true); }));
        s.ab += Ebook.GRUPPE;
      }
      if (!s.eintraege.length) { x.scan = null; throw fehler('leer', 'Keine Überschriften gefunden.'); }
      return function () { ebookEinlesen(x, 'ivz', '', s.eintraege, HINWEIS_OHNE); };
    });
  }
  // ---------- Warteschlange: alle Dateien nacheinander einlesen, erst danach prüfen und speichern ----------
  // x.erg: { meta (Angaben) oder null, gruppen (wie iv.gruppen), bilder [{ id, blob }], lese (angefangene Seite), n (fertige Seiten), gelb: [Gründe], fertig }.
  // Liegt nach jedem Schritt auf dem Gerät. Nach einem Neustart fehlt nur die Datei selbst (x.ohne); zum Weiterlesen wählt man sie noch einmal.
  var stapel = null, stapelMeldung = '', stapelNr = Date.now(); // stapel: AbortController, solange sie läuft
  function ebookErgWeg(x) { x.erg = null; if (x.id) Ablage.datei(x.id, null); }
  function ebookSichern(x) {
    x.id = x.id || crypto.randomUUID(); x.nr = x.nr || stapelNr++;
    return Ablage.datei(x.id, { id: x.id, nr: x.nr, datei: { name: x.datei.name, size: x.datei.size, lastModified: x.datei.lastModified }, e: Object.assign({}, x.e, { volltext: '' }), latein: !!x.latein, neu: !!x.neu, buchId: x.buchId || null, erg: Object.assign({}, x.erg), scan: x.scan || null });
  }
  function ebookZurueck(v) { if (v && v.erg && v.e) ebooks.push(Object.assign({ ohne: true }, v)); }
  function stapelOffen(x) { // noch einzulesen?
    if (!x.e || x.fehler || ebookArt(x) === 'fraktur' || (x.erg && x.erg.fertig)) return false;
    var b = ebookBuch(x); return !b || !(b.ivz || []).length;
  }
  function stapelBereit() { return ebooks.filter(function (x) { return stapelOffen(x) && !x.ohne; }); }
  function stapelGruen() { return ebooks.filter(function (x) { return x.erg && x.erg.fertig && !x.erg.gelb.length; }); }
  async function stapelEine(x, signal, melde) {
    var g = x.erg = x.erg || { meta: null, gruppen: [], bilder: [], lese: {}, n: 0, gelb: [], fertig: false }, b = ebookBuch(x), scan, l, i;
    function hinweis(t) { if (g.gelb.indexOf(t) < 0) g.gelb.push(t); }
    if (ebookArt(x) === 'scan' && !x.e.gesucht) {
      await Ebook.suche(x.datei, x.e, function (blobs, n) { return Gemini.seitenArten(blobs, n, signal, melde); }, signal, melde);
      if (ebookArt(x) === 'fraktur') { x.erg = null; return; }
      await ebookSichern(x);
    }
    scan = ebookArt(x) === 'scan';
    function seiten(was) { return Ebook.seiten(x.datei, x.e, was).then(function (s) { s.forEach(function (y) { if (scan) y.text = ''; SeitenText.set(y.blob, y.text); }); return s; }); }
    if (!b && !g.meta) {
      melde('Angaben zum Buch'); l = await seiten('titel');
      g.meta = await Gemini.metadaten(l.map(function (s) { return s.blob; }), signal, function (t) { melde('Angaben zum Buch: ' + t); }, ebookName(x));
      metaHinweise(g.meta, scan ? '' : l.map(function (s) { return s.text; }).join('\n'), x).forEach(hinweis);
      await ebookSichern(x);
    }
    var ziel = { buch: b || { titel: String(g.meta.titel || '') }, gruppen: g.gruppen, lese: g.lese, ablegen: function () { ebookSichern(x); } };
    if (x.e.ivz.length || (x.e.bloecke || []).length) {
      l = await seiten('ivz');
      for (i = g.n; i < l.length; i++) { await stapelSeite(ziel, { id: x.id + '-' + i, blob: l[i].blob }, signal, 'Verzeichnis, Seite ' + (i + 1) + ' von ' + l.length + ': ', melde, g); g.n = i + 1; await ebookSichern(x); }
    } else if ((x.e.eintraege || []).length) g.gruppen.push({ name: 'Aus der Datei', eintraege: JSON.parse(JSON.stringify(x.e.eintraege)), warnung: '' });
    else if (!scan && x.e.typ === 'pdf') {
      var u = await Ebook.ueberschriften(x.datei, function (s, n) { if (signal.aborted) throw fehler('abbruch', 'Abgebrochen.'); melde('Überschriften: Seite ' + s + ' von ' + n); });
      l = u.kandidaten.length ? await Gemini.waehle(ziel.buch.titel, u.kandidaten, signal, function (t) { melde('Überschriften: ' + t); }) : [];
      if (l.length) g.gruppen.push({ name: 'Aus der Datei', eintraege: l, warnung: HINWEIS_OHNE + (u.gedruckt ? '' : ' Die Seitenzahlen sind die Seiten im PDF.') });
      hinweis(l.length ? 'Kein gedrucktes Verzeichnis, Liste aus Überschriften zusammengestellt' : 'Kein Inhaltsverzeichnis gefunden');
    } else hinweis('Kein Inhaltsverzeichnis gefunden');
    var alle = g.gruppen.reduce(function (a, y) { return a.concat(y.eintraege); }, []), w = pruefeIvz(alle), n; seitenWarnungen(ziel, alle, w);
    n = alle.filter(function (y, k) { return w[k]; }).length; if (n) hinweis(mehrzahl(n, 'Stelle', 'Stellen') + ' im Verzeichnis zu prüfen');
    if (g.gruppen.some(function (y) { return y.warnung; }) && !n && x.e.ivz.length) hinweis('Hinweis bei einer Verzeichnisseite');
    if (scan) hinweis('Scan: Es gibt keinen Text zum Vergleichen, bitte ansehen');
    g.lese = {}; g.fertig = true; await ebookSichern(x);
  }
  // wie liesSeiten, aber ohne Ansicht
  async function stapelSeite(ziel, f, signal, wo, melde, g) {
    var s; try { s = await liesSeite(ziel, f, signal, function (t) { melde(wo + t); }); } catch (x) {
      if (x.art !== 'teilen' || f.geteilt) throw x;
      var h = await halbiere(f), vor = g.gruppen.length;
      try { for (var i = 0; i < 2; i++) await stapelSeite(ziel, { id: f.id + 'ab'[i], blob: h[i].blob, geteilt: true }, signal, wo, melde, g); } catch (y) { g.gruppen.length = vor; throw y; } // Hälften nur zusammen
      return;
    }
    var schon = {}; g.gruppen.forEach(function (y) { y.eintraege.forEach(function (e) { schon[e.titel + '|' + e.seite] = true; }); });
    var bild = f.blob.type !== 'text/plain', e = { name: 'Aufnahme ' + (g.gruppen.length + 1), eintraege: s.eintraege, letzter: s.letzter, abbruch: s.abbruch, untertitel: s.untertitel, text: SeitenText.get(f.blob) || '',
      warnung: [s.eintraege.filter(function (y) { return schon[y.titel + '|' + y.seite]; }).length > s.eintraege.length / 2 ? 'Diese Seite scheint schon da zu sein.' : '', f.geteilt ? 'Diese Seite wurde in zwei Hälften gelesen. Bei mehreren Spalten bitte die Reihenfolge prüfen.' : ''].filter(Boolean).join(' ') };
    if (bild) e.bild = f.id; if (seitenLuecke(s)) e.foto = f.id;
    if (bild || e.foto) g.bilder.push({ id: f.id, blob: f.blob });
    g.gruppen.push(e);
  }
  // Gründe, warum die Angaben jemand ansehen soll. text: Titelblatt der Datei, wenn lesbar
  function metaHinweise(j, text, x) {
    var l = [], isbn = String(j.isbn || '').trim(), jahr = String(j.jahr || '').trim(), i = isbn13(isbn);
    if (!j.titel) l.push('Titel fehlt'); else if (text && textFremd(text, { titel: String(j.titel) })) l.push('Titel steht so nicht auf dem Titelblatt');
    if (!j.autor) l.push('Autor fehlt'); else if (text && !angleichen(j.autor).split(' ').some(function (w) { return w.length > 2 && (' ' + angleichen(text) + ' ').indexOf(' ' + w + ' ') >= 0; })) l.push('Autor steht so nicht auf dem Titelblatt');
    if (!jahr) l.push('Jahr fehlt'); else if (jahrFalsch(jahr)) l.push('Jahr ' + jahr + ' ist ungewöhnlich'); else if (text && text.indexOf(jahr) < 0) l.push('Jahr ' + jahr + ' steht nicht auf den gelesenen Seiten');
    if (isbn && !isbnNorm(isbn)) l.push('ISBN: Prüfziffer stimmt nicht'); else if (isbn && (x.e.isbns || []).length && x.e.isbns.indexOf(i) < 0) l.push('ISBN steht so nicht in der Datei');
    return l;
  }
  function stapelBuch(x) { // fertiges Buch aus den Angaben
    var j = x.erg.meta, b = {}, name = ebookName(x);
    TEXTE.concat(ZAHLEN).forEach(function (n) { var w = j[n]; w = typeof w === 'string' || typeof w === 'number' ? String(w).trim() : ''; b[n] = ZAHLEN.indexOf(n) >= 0 ? (/^\d{1,4}$/.test(w) ? +w : null) : w || null; });
    return Object.assign(b, { id: crypto.randomUUID(), werk_id: crypto.randomUUID(), fraktur: j.fraktur === true, standort: 'E-Book', exemplare: 1, notiz: ['E-Book: ' + name, b.notiz].filter(Boolean).join('. '), quelle_metadaten: 'gemini' });
  }
  async function stapelLies() {
    if (stapel) return;
    var ab = stapel = new AbortController(), bild = 0, x, pausen = 0, minuten = 0; stapelMeldung = ''; Wach.an();
    ebooks.forEach(function (y) { y.gescheitert = false; });
    function melde(t) { x.meldung = t + ' …'; if (!$('ebooks').hidden && Date.now() - bild > 300) { bild = Date.now(); zeigeEbooks(); } }
    try {
      while ((x = stapelBereit().find(function (y) { return !y.gescheitert && !y.arbeitet; }))) {
        x.arbeitet = true; melde('Wird eingelesen');
        var weg = document.visibilityState !== 'visible', merke = function () { if (document.visibilityState !== 'visible') weg = true; }; document.addEventListener('visibilitychange', merke);
        try { await bereit(ab.signal); await stapelEine(x, ab.signal, melde); x.meldung = ''; pausen = minuten = 0; } catch (f) {
          x.meldung = f && f.message || 'Die Datei lässt sich nicht lesen.';
          if (ab.signal.aborted) { x.meldung = ''; stapelMeldung = 'Angehalten.'; break; }
          if (f.art === 'netz' && (weg || !navigator.onLine) && ++pausen <= 5) continue;
          if (f.art === 'grenze' && !/Tageskontingent/.test(f.message) && ++minuten <= 3) { melde('Gemini braucht eine Minute Pause'); await warteMinute(ab.signal); continue; }
          if (/^(netz|grenze|last|zugang)$/.test(f.art)) { stapelMeldung = 'Angehalten: ' + f.message + ' Was fertig ist, bleibt gespeichert.'; break; }
          x.gescheitert = true; // liegt an dieser Datei: mit der nächsten weiter
        } finally { document.removeEventListener('visibilitychange', merke); x.arbeitet = false; if (!$('ebooks').hidden) zeigeEbooks(); }
      }
    } finally { stapel = null; Wach.aus(); if (!$('ebooks').hidden) zeigeEbooks(); }
  }
  function warteMinute(signal) { return new Promise(function (ja) { var u = setTimeout(ja, 60000); signal.addEventListener('abort', function () { clearTimeout(u); ja(); }); }); }
  // Nur Bücher ohne jeden Hinweis; der Bestand wird vorher frisch geladen und noch einmal auf Doppeltes geprüft
  async function stapelSpeichern() {
    if (stapel) return;
    var ab = stapel = new AbortController(), l = stapelGruen(), n = 0, x, i; stapelMeldung = 'Wird gespeichert …'; zeigeEbooks();
    try {
      await Bestand.lade();
      for (i = 0; i < l.length && !ab.signal.aborted; i++) {
        x = l[i]; var alt = ebookBuch(x), b = alt || stapelBuch(x), ivz = x.erg.gruppen.reduce(function (a, g) { return a.concat(g.eintraege); }, []);
        if (alt ? (alt.ivz || []).length : findeDubletten(b, Bestand.buecher()).length || (!x.neu && Ebook.dubletten(x.datei.name, x.e, Bestand.buecher()).length)) { x.erg.gelb.push('Vielleicht schon im Register'); await ebookSichern(x); continue; }
        var g = await Bestand.speichere(Object.assign({}, b, { ivz: ivz, ivz_vollstaendig: true }));
        x.buchId = g.id; x.neu = false; ebookErgWeg(x); x.meldung = 'Gespeichert'; n++; stapelMeldung = n + ' von ' + l.length + ' gespeichert …'; zeigeEbooks();
      }
      stapelMeldung = mehrzahl(n, 'Buch', 'Bücher') + ' gespeichert.';
    } catch (f) { stapelMeldung = (n ? mehrzahl(n, 'Buch', 'Bücher') + ' gespeichert, dann a' : 'A') + 'ngehalten: ' + f.message + ' Noch einmal speichern ist gefahrlos.'; }
    finally { stapel = null; zeigeBestand(); if (!$('ebooks').hidden) zeigeEbooks(); }
  }
  // Ein Ergebnis in den gewohnten Ansichten prüfen: zuerst die Angaben, nach dem Speichern das Verzeichnis
  function ebookPruefen(x) {
    var b = ebookBuch(x), g = x.erg; if (stapel) return;
    if (b) { if (!g.gruppen.length) { ebookErgWeg(x); return zeigeEbooks(); } x.buchId = b.id; ebookVor = { ort: 'ivz/' + b.id, gruppen: g.gruppen, bilder: g.bilder }; location.hash = 'ivz/' + b.id; return; }
    if (entwurf || buchFotos.fotos.length || buchFotos.abbruch) { x.meldung = 'Unter „Neues Buch“ ist noch ein Buch angefangen. Bitte zuerst speichern oder verwerfen.'; return zeigeEbooks(); }
    fuelle(g.meta, ebookName(x)); buchFotos.zeige(); location.hash = 'erfassen';
  }
  $('ebookAlle').addEventListener('click', stapelLies);
  $('ebookHalt').addEventListener('click', function () { if (stapel) stapel.abort(); });
  $('ebookGruen').addEventListener('click', stapelSpeichern);
  function ebookTitel(x) {
    function belegt() { if (!entwurf && !buchFotos.fotos.length && !buchFotos.abbruch) return false; x.meldung = 'Unter „Neues Buch“ ist noch ein Buch angefangen. Bitte zuerst speichern oder verwerfen.'; zeigeEbooks(); return true; }
    if (belegt()) return;
    if (ebookArt(x) === 'scan' && !x.e.gesucht) return ebookSuche(x, function () { ebookTitel(x); });
    ebookArbeite(x, 'titel', function (l) { if (belegt()) return; buchFotos.fotos = alsFotos(l); buchFotos.ebook = ebookName(x); location.hash = 'erfassen'; buchFotos.lies(); });
  }
  // art: 'ivz' | 'register' | 'verzeichnis'; eintraege: fertig aus der Datei, dann ohne Gemini
  function ebookEinlesen(x, art, was, eintraege, hinweis) {
    var b = ebookBuch(x), ort = b && art + '/' + b.id; if (!b) return;
    x.buchId = b.id;
    function los(l) { ebookVor = { ort: ort, seiten: l, eintraege: eintraege, hinweis: hinweis }; location.hash = ort; }
    if (eintraege) los([]); else ebookArbeite(x, was, los);
  }
  function nimmEbook() {
    var v = ebookVor; ebookVor = null; if (!v || v.ort !== ivOrt()) return;
    if (v.gruppen) { iv.gruppen = iv.gruppen.concat(JSON.parse(JSON.stringify(v.gruppen))); iv.seiten = v.gruppen.length; iv.neu = true; ivBehalten = v.bilder.slice(); ivzFotos.ebook = '1'; ablegen('ivz'); return; }
    if (v.eintraege) { iv.gruppen.push({ name: 'Aus der Datei', eintraege: JSON.parse(JSON.stringify(v.eintraege)), warnung: v.hinweis || '' }); iv.neu = true; ablegen('ivz'); return; }
    ivzFotos.fotos = alsFotos(v.seiten); ivzFotos.ebook = '1'; setTimeout(function () { ivzFotos.lies(); }, 0);
  }
  // Wege zum Inhaltsverzeichnis: gedruckte Seiten (über Gemini) und Überschriften oder Lesezeichen der Datei
  function ebookWege(x) {
    var n = x.e.ivz.length || (x.e.bloecke || []).length, l = [];
    if (n) l.push({ text: 'Inhaltsverzeichnis einlesen (' + mehrzahl(n, 'Anfrage', 'Anfragen') + ')', tun: function () { ebookEinlesen(x, 'ivz', 'ivz'); } });
    if ((x.e.eintraege || []).length) l.push({ text: (x.e.typ === 'pdf' ? 'Lesezeichen' : 'Überschriften') + ' übernehmen (' + mehrzahl(x.e.eintraege.length, 'Eintrag', 'Einträge') + ', ohne Gemini)', tun: function () { ebookEinlesen(x, 'ivz', '', x.e.eintraege); } });
    if (!n && x.e.typ === 'pdf') {
      if (ebookArt(x) === 'text') {
        l.push({ text: 'Überschriften im Buch suchen (meist 1 Anfrage)', tun: function () { ebookUeberschriften(x, true); } });
        l.push({ text: 'Überschriften ohne Gemini suchen', tun: function () { ebookUeberschriften(x, false); } });
      } else {
        var rest = Math.ceil((x.e.seiten - (x.scan ? x.scan.ab - 1 : 0)) / Ebook.GRUPPE);
        l.push({ text: 'Alle Seiten nach Überschriften durchsehen (' + (x.scan ? 'noch ' : '') + mehrzahl(rest, 'Anfrage', 'Anfragen') + ')', fragen: true, tun: function () { ebookScanAlles(x); } });
      }
    }
    return l;
  }
  // nach dem Speichern des Buches von selbst weiter, wenn es nur einen Weg gibt
  function ebookNaechstes(x) {
    if (x.erg && x.erg.fertig) { if (x.erg.gruppen.length) return ebookPruefen(x); ebookErgWeg(x); return zeigeEbooks(); }
    var l = ebookWege(x); if (l.length && !l[0].fragen && (x.e.typ === 'pdf' || l.length === 1)) l[0].tun(); else zeigeEbooks();
  }
  function ebookKnoepfe(li, x) {
    var b = ebookBuch(x), k = neu('div', '', 'knoepfe'), l;
    function dazu(t, tun, klasse) { var n = knopf(t, t + ': ' + x.datei.name, tun, klasse); n.disabled = !!x.arbeitet || !!stapel || (!!x.ohne && !/^(Buch ansehen|Prüfen|Doch)/.test(t)); k.appendChild(n); }
    if (x.erg && x.erg.fertig) {
      dazu(x.erg.gelb.length ? 'Prüfen und speichern' : 'Ansehen und speichern', function () { ebookPruefen(x); }, x.erg.gelb.length ? 'haupt' : '');
      if (b) dazu('Buch ansehen', function () { location.hash = 'buch/' + b.id; });
    } else if (!b) dazu('Einlesen', function () { ebookTitel(x); }, 'haupt');
    else {
      li.appendChild(neu('p', 'Im Register' + ((b.ivz || []).length ? ' mit ' + mehrzahl(b.ivz.length, 'Eintrag', 'Einträgen') + (b.ivz_vollstaendig ? '.' : ', noch unvollständig.') : ', noch ohne Inhaltsverzeichnis.')));
      if (!(b.ivz || []).length) {
        if (ebookArt(x) === 'scan' && !x.e.gesucht) l = [{ text: 'Verzeichnis suchen und einlesen', tun: function () { ebookSuche(x, function () { x.buchId = b.id; ebookNaechstes(x); }); } }];
        else l = ebookWege(x); l.forEach(function (w, i) { dazu(w.text, w.tun, i ? '' : 'haupt'); });
        if (!l.length) li.appendChild(neu('p', 'In der Datei ist kein Inhaltsverzeichnis zu finden. Bitte selbst eintragen oder fotografieren.', 'klein'));
      }
      (x.e.verz || []).forEach(function (v, i) {
        var bibel = /bibel|schriftst/i.test(v.name), da = bibel ? Register.von(b.id) : Verz.zu(b.id).some(function (g) { return angleichen(g.name) === angleichen(v.name); });
        if (Register.buecher() && Verz.buecher() && !da) dazu(v.name + ' einlesen (' + mehrzahl(v.seiten.length, 'Seite', 'Seiten') + ')', function () { ebookEinlesen(x, bibel ? 'register' : 'verzeichnis', i); });
      });
      dazu('Buch ansehen', function () { location.hash = 'buch/' + b.id; });
      if (!x.buchId) dazu('Doch ein anderes Buch', function () { x.neu = true; zeigeEbooks(); });
    }
    li.appendChild(k);
  }
  function ebookArt(x) { return x.e.art === 'fraktur' && x.latein ? 'scan' : x.e.art; }
  function ebookAnfragen(x) { // noch nötige; ohne Verzeichnis im Text kommt meist eine für die Überschriften dazu
    if (x.erg && x.erg.fertig) return 0;
    var n = Ebook.anfragen(Object.assign({}, x.e, { art: ebookArt(x) })) + (x.e.typ === 'pdf' && ebookArt(x) === 'text' && !x.e.ivz.length && !(x.e.eintraege || []).length ? 1 : 0);
    return Math.max(0, n - (x.erg ? x.erg.n + (x.erg.meta ? 1 : 0) : ebookBuch(x) ? 1 : 0));
  }
  function groesse(n) { return n >= 1048576 ? Math.round(n / 1048576) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
  function ebookKarte(x) {
    var li = neu('li', '', 'ebook'), e = x.e, art = e && ebookArt(x), k;
    li.appendChild(neu('strong', x.datei.name));
    li.appendChild(neu('p', [groesse(x.datei.size), e && e.seiten ? mehrzahl(e.seiten, 'Seite', 'Seiten') : ''].filter(Boolean).join(' · '), 'klein'));
    if (x.fehler) li.appendChild(neu('p', x.fehler, 'fehlt'));
    else if (!e) li.appendChild(neu('p', x === ebooks.find(function (y) { return !y.e && !y.fehler; }) ? 'Wird angesehen …' : 'Wartet.', 'klein'));
    else {
      li.classList.add(art === 'fraktur' ? 'gelb' : 'gut');
      if (e.ueberschrift) li.appendChild(neu('p', 'Erste Hauptüberschrift: ' + rundesS(e.ueberschrift), 'klein')); // „gesamt.md“ heißen alle Dateien des Konverters
      if (art === 'fraktur') {
        li.appendChild(neu('p', 'Sieht nach Fraktur aus' + (e.gesucht ? '.' : ': Der Text in der Datei ist nicht lesbar.') + ' Bitte zuerst mit dem Fraktur-Konverter umwandeln und dann gesamt.md wählen.', 'fehlt'));
        k = neu('a', 'Fraktur-Konverter auf GitHub'); k.href = $('frakturHinweis').querySelector('a').href; k.target = '_blank'; k.rel = 'noopener noreferrer'; li.appendChild(k);
        k = neu('button', 'Ist lateinische Schrift'); k.type = 'button'; k.addEventListener('click', function () { x.latein = true; zeigeEbooks(); }); li.appendChild(k);
      } else {
        li.appendChild(neu('p', art === 'scan' ? 'Scan: Die Seiten sind Bilder. Bei Fraktur bitte zuerst den Konverter benutzen.' : 'Text lesbar.'));
        if (art === 'text' || e.gesucht) li.appendChild(neu('p', e.ivz.length ? 'Inhaltsverzeichnis gefunden (' + (e.ivz.length === 1 ? 'PDF-Seite ' : 'PDF-Seiten ') + e.ivz.join(', ') + ').'
          : e.kapitel ? mehrzahl(e.kapitel, 'Überschrift', 'Überschriften') + ' in der Datei.' : 'Kein gedrucktes Inhaltsverzeichnis gefunden.', 'klein'));
        if ((e.verz || []).length) li.appendChild(neu('p', 'Dazu: ' + e.verz.map(function (v) { return v.name; }).join(', ') + '.', 'klein'));
        if (!ebookBuch(x) && ebookAnfragen(x)) li.appendChild(neu('p', (art === 'scan' && !e.gesucht ? 'Mindestens ' : 'Etwa ') + mehrzahl(ebookAnfragen(x), 'Gemini-Anfrage', 'Gemini-Anfragen') + ' zum Einlesen.', 'klein'));
      }
      if (!x.buchId) Ebook.dubletten(x.datei.name, e, Bestand.buecher() || []).slice(0, 3).forEach(function (d) {
        li.classList.replace('gut', 'gelb');
        li.appendChild(neu('p', 'Vielleicht schon da (' + d.grund + '): ' + rundesS([d.buch.titel, d.buch.autor, d.buch.jahr].filter(Boolean).join(' · ')), 'fehlt'));
      });
    }
    if (x.erg && x.erg.fertig) {
      var anz = x.erg.gruppen.reduce(function (s, g) { return s + g.eintraege.length; }, 0), gb = x.erg.gelb;
      li.classList.remove('gut', 'gelb'); li.classList.add(gb.length ? 'gelb' : 'gut');
      li.appendChild(neu('p', 'Eingelesen: ' + (x.erg.meta ? rundesS([x.erg.meta.titel, x.erg.meta.autor, x.erg.meta.jahr].filter(Boolean).join(' · ')) + ', ' : '') + mehrzahl(anz, 'Eintrag', 'Einträge') + '. Noch nicht gespeichert.'));
      li.appendChild(neu('p', gb.length ? 'Gelb: ' + gb.join('; ') + '.' : 'Grün: keine Auffälligkeit gefunden.', gb.length ? 'fehlt' : 'klein'));
    }
    if (x.meldung) li.appendChild(neu('p', x.meldung));
    if (x.abbruch) li.appendChild(knopf('Abbrechen', 'Suche abbrechen: ' + x.datei.name, function () { x.abbruch.abort(); }));
    if ((art === 'text' || art === 'scan') && Bestand.buecher()) ebookKnoepfe(li, x);
    k = neu('button', 'Entfernen', 'neben'); k.disabled = !!x.arbeitet || !!stapel; k.type = 'button'; k.setAttribute('aria-label', x.datei.name + ' aus der Liste entfernen');
    k.addEventListener('click', function () { if (x.erg && !confirm('Das Eingelesene zu „' + x.datei.name + '“ ist noch nicht gespeichert. Entfernen?')) return; ebookErgWeg(x); ebooks = ebooks.filter(function (y) { return y !== x; }); zeigeEbooks(); }); li.appendChild(k);
    return li;
  }
  function zeigeEbooks() {
    var fertig = ebooks.filter(function (x) { return x.e || x.fehler; }).length, n = ebooks.reduce(function (s, x) { return s + (stapelOffen(x) ? ebookAnfragen(x) : 0); }, 0);
    var offen = stapelBereit().length, gruen = stapelGruen().length, ohne = ebooks.filter(function (x) { return x.ohne && stapelOffen(x); }).length;
    $('ebookListe').textContent = ''; ebooks.forEach(function (x) { $('ebookListe').appendChild(ebookKarte(x)); });
    $('ebookLeeren').hidden = !ebooks.length; $('ebookLeeren').disabled = !!stapel;
    $('ebookAlle').hidden = !!stapel || fertig < ebooks.length || !offen || !Bestand.buecher(); $('ebookHalt').hidden = !stapel;
    $('ebookAlle').textContent = (ebooks.some(function (x) { return x.erg && !x.erg.fertig; }) ? 'Weiter einlesen (' : 'Alle einlesen (') + mehrzahl(offen, 'Datei', 'Dateien') + ')';
    $('ebookGruen').hidden = !!stapel || !gruen; $('ebookGruen').textContent = 'Alle grünen speichern (' + gruen + ')';
    $('stapelStand').textContent = [stapelMeldung, ohne ? mehrzahl(ohne, 'Datei', 'Dateien') + ' vom letzten Mal noch nicht fertig: bitte noch einmal wählen, dann geht es dort weiter.' : ''].filter(Boolean).join(' ');
    $('ebookStand').textContent = !ebooks.length ? '' : fertig < ebooks.length ? fertig + ' von ' + mehrzahl(ebooks.length, 'Datei', 'Dateien') + ' angesehen …'
      : mehrzahl(ebooks.length, 'Datei', 'Dateien') + ' angesehen. ' + (n ? 'Zum Einlesen zusammen etwa ' + mehrzahl(n, 'Gemini-Anfrage', 'Gemini-Anfragen') + ' (kostenlos sind 20 am Tag).' : '');
  }
  function ebookWeiter() {
    var x = ebooks.find(function (y) { return !y.e && !y.fehler; });
    zeigeEbooks();
    if (!x || ebookLaeuft) return;
    ebookLaeuft = true;
    Ebook.pruefe(x.datei).then(function (e) { x.e = e; }, function (f) { x.fehler = f && f.message || 'Die Datei lässt sich nicht lesen.'; })
      .finally(function () { ebookLaeuft = false; ebookWeiter(); });
  }
  $('zuEbooks').addEventListener('click', function () { location.hash = 'ebooks'; });
  $('ebookWaehlen').addEventListener('click', function () { $('ebookDatei').click(); });
  $('ebookLeeren').addEventListener('click', function () { if (ebooks.some(function (x) { return x.erg; }) && !confirm('Eingelesenes ist noch nicht gespeichert. Trotzdem die Liste leeren?')) return; ebooks.forEach(ebookErgWeg); ebooks = []; stapelMeldung = ''; zeigeEbooks(); });
  $('ebookDatei').addEventListener('change', function () {
    Array.from(this.files).forEach(function (d) {
      var alt = ebooks.find(function (x) { return x.ohne && x.datei.name === d.name && x.datei.size === d.size; }); if (alt) { alt.datei = d; alt.ohne = false; return; }
      if (!ebooks.some(function (x) { return x.datei.name === d.name && x.datei.size === d.size && x.datei.lastModified === d.lastModified; })) ebooks.push({ datei: d });
    });
    this.value = ''; ebookWeiter();
  });

  // ---------- Suchfeld, Filter, Treffer ----------
  var ZEIGE_FUNDE = 5, sucheUhr = 0;
  function autoren(b) { return String(b.autor || '').split(/\s*[,;]\s*|\s+und\s+/).map(function (a) { return a.replace(/\s*\(Hrsg\.\)/, '').trim(); }).filter(Boolean); }
  function fuelleFilter(l) {
    function setze(id, alle, werte) {
      var x = $(id), war = x.value; x.textContent = '';
      [''].concat(Array.from(new Set(werte)).sort(function (a, b) { return a.localeCompare(b, 'de', { numeric: true }); })).forEach(function (w) { var o = neu('option', rundesS(w) || alle); o.value = w; x.appendChild(o); });
      x.value = war; if (x.selectedIndex < 0) x.value = '';
    }
    var orte = l.map(function (b) { return (b.standort || '').trim(); }).filter(Boolean);
    setze('fAutor', 'Alle Autoren', l.reduce(function (a, b) { return a.concat(autoren(b)); }, []));
    setze('fOrt', 'Alle Standorte', orte);
    $('fOrtTeil').hidden = !orte.length;
  }
  // Suchwörter im Text hervorheben (ganze Wörter, weil die angeglichene Form andere Längen hat)
  function mitMarke(ziel, text, s) {
    rundesS(text).split(/([\p{L}\p{N}]+)/u).forEach(function (t, i) {
      var w = i % 2 ? textWoerter(t) : [];
      ziel.appendChild(w.length && s.some(function (x) { return wortPasst(x, w[0]); }) ? neu('mark', t) : document.createTextNode(t));
    });
    return ziel;
  }
  function jahrVon(id) { return /^\d{4}$/.test($(id).value) ? +$(id).value : 0; }
  function gefiltert() {
    var a = $('fAutor').value, ort = $('fOrt').value, von = jahrVon('fVon'), bis = jahrVon('fBis');
    return sortiert(Bestand.buecher() || []).filter(function (b) {
      return (!a || autoren(b).indexOf(a) >= 0) && (!ort || (b.standort || '').trim() === ort) && (!von || (b.jahr && b.jahr >= von)) && (!bis || (b.jahr && b.jahr <= bis));
    });
  }
  // Sinnsuche: läuft nur auf Knopfdruck; das Ergebnis bleibt stehen, bis neu gefragt oder geleert wird
  var sinnAn = false, sinnAb = null, sinn = null, sinnMeldung = ''; // sinn: { frage, funde, buecher (Zahl der durchsuchten) }
  var zumKopieren = null; // { frage, funde } der gezeigten Treffer
  function kopierbar(frage, funde) { zumKopieren = { frage: frage, funde: funde }; $('trefferKnoepfe').hidden = !funde.length; maleMerk(); }
  function zeigeSuche() {
    zumKopieren = null; $('trefferKnoepfe').hidden = true; $('kopiert').textContent = '';
    var frage = $('suchText').value.trim(), s = suchWoerter(frage), sucht = s.join('').length > 1 || /^\d+$/.test(s[0] || '');
    var l = gefiltert(), filter = [$('fAutor').value, $('fOrt').value, jahrVon('fVon') || jahrVon('fBis')].filter(Boolean).length;
    $('filterKopf').textContent = filter ? 'Filter (' + filter + ' aktiv)' : 'Filter';
    $('artWort').setAttribute('aria-pressed', String(!sinnAn)); $('artSinn').setAttribute('aria-pressed', String(sinnAn));
    $('wortTeil').hidden = sinnAn; $('sinnTeil').hidden = !sinnAn;
    $('sucheLeeren').hidden = (sinnAn ? !!sinnAb || (!$('sinnText').value && !sinn) : !frage) && !filter;
    $('treffer').textContent = '';
    if (!Bestand.buecher()) { $('suchStand').textContent = 'Die Bücher sind noch nicht geladen.'; return; }
    if (sinnAn) return zeigeSinn(l);
    if (!sucht && !filter) { $('suchStand').textContent = ''; return; }
    var q = sucht && frageStellen(frage), funde = sucht ? sucheStellen(l, frage) : l.map(function (b) { return { buch: b, eintraege: [] }; });
    var n = funde.reduce(function (x, f) { return x + f.eintraege.length; }, 0), k = funde.length === 1 ? '1 Buch' : funde.length + ' Bücher';
    if (q) s = q.woerter; // sonst wäre in jedem Titel die Ziffer 3 markiert
    $('suchStand').textContent = (q ? 'Bibelstelle ' + q.stellen.map(function (x) { return stelleText(x); }).join(', ') + ': ' : '') + (!funde.length ? 'Nichts gefunden' + (sucht && !q ? ' zu „' + frage + '“' : '') + (filter && sucht ? ' (Filter aktiv)' : '') + '.'
      : sucht && n ? (n === 1 ? '1 Fundstelle in ' : n + ' Fundstellen in ') + (funde.length === 1 ? '1 Buch' : funde.length + ' Büchern') : k)
      + (q && !Register.buecher() ? (regFehler ? ' (Bibelstellenregister nicht geladen: ' + regFehler + ')' : ' (Bibelstellenregister wird noch geladen …)') : '')
      + (sucht && !Verz.buecher() ? (verzFehler ? ' (Weitere Verzeichnisse nicht geladen: ' + verzFehler + ')' : ' (Weitere Verzeichnisse werden noch geladen …)') : '');
    funde.forEach(function (f) { $('treffer').appendChild(fundBuch(f, s, frage)); });
    if (sucht) kopierbar(frage, funde);
  }
  function mehrzahl(n, eins, viele) { return n === 1 ? '1 ' + eins : n + ' ' + viele; }
  function zeigeSinn(l) {
    $('sinnFragen').hidden = !!sinnAb; $('sinnAbbrechen').hidden = !sinnAb; $('sinnText').disabled = !!sinnAb;
    $('sinnFragen').disabled = !$('sinnText').value.trim() || !l.length || !lies('gemini');
    if (sinnAb) return; // Zwischenstand schreibt frageSinn
    if (!lies('gemini')) { $('suchStand').textContent = 'Für die Sinnsuche fehlt der Gemini-Schlüssel (Einstellungen).'; return; }
    if (sinnMeldung || !sinn) { $('suchStand').textContent = sinnMeldung || (l.length ? 'Durchsucht ' + mehrzahl(l.length, 'Buch', 'Bücher') + '.' : 'Kein Buch' + (l.length < Bestand.buecher().length ? ' (Filter aktiv)' : '') + '.'); return; }
    // gelöschte Bücher und Einträge geänderter Verzeichnisse weglassen: Die Nummern der Einträge könnten nicht mehr stimmen
    var funde = sinn.funde.map(function (f) {
      var b = Bestand.buecher().find(function (x) { return x.id === f.buch.id; });
      var gleich = b && JSON.stringify(b.ivz) === JSON.stringify(f.buch.ivz);
      return b && (gleich || f.ganz) ? { buch: b, ganz: f.ganz, grund: f.grund, eintraege: gleich ? f.eintraege : [], gruende: f.gruende } : null;
    }).filter(Boolean);
    var n = funde.reduce(function (x, f) { return x + f.eintraege.length + (f.ganz ? 1 : 0); }, 0);
    $('suchStand').textContent = (n ? mehrzahl(n, 'Fundstelle', 'Fundstellen') + ' in ' + mehrzahl(funde.length, 'Buch', 'Büchern') : 'Nichts Passendes gefunden') + ' zu „' + sinn.frage + '“ (' + mehrzahl(sinn.buecher, 'Buch', 'Bücher') + ' durchsucht).';
    funde.forEach(function (f) { $('treffer').appendChild(fundBuch(f, [], sinn.frage)); });
    kopierbar(sinn.frage, funde);
  }
  function frageSinn() {
    var was = $('sinnText').value.replace(/\s+/g, ' ').trim(), l = gefiltert();
    if (sinnAb || !was || !l.length) return;
    var ab = sinnAb = new AbortController(), start = Date.now(), text = 'Gemini sucht';
    function stand() { if (sinnAn) $('suchStand').textContent = text + ' … (' + Math.round((Date.now() - start) / 1000) + ' s)'; }
    var uhr = setInterval(stand, 1000);
    sinn = null; sinnMeldung = ''; Wach.an(); $('sinnText').blur(); zeigeSuche(); stand();
    Gemini.sinn(was, l, ab.signal, function (t) { text = t === 'Gemini liest' ? 'Gemini sucht' : t; stand(); }).then(function (funde) {
      sinn = { frage: was, funde: funde, buecher: l.length };
    }, function (e) { sinnMeldung = e.message || 'Unerwarteter Fehler.'; }).finally(function () {
      clearInterval(uhr); Wach.aus(); sinnAb = null; zeigeSuche();
    });
  }
  function fundBuch(f, s, frage) {
    var li = neu('li'), b = f.buch;
    li.appendChild(buchKnopf(b).firstChild);
    function fund(i) {
      var r = i.register, e = r ? i : b.ivz[i], k = neu('button', '', 'fund'), t = neu('span', '', 'text'), oben = r ? [] : suchVon(b).ivz[i].oben; k.type = 'button';
      if (e.nr) t.appendChild(document.createTextNode(rundesS(e.nr) + ' '));
      mitMarke(t, e.titel, s);
      if (oben.length) t.appendChild(mitMarke(neu('small'), oben.map(function (o) { return b.ivz[o].titel; }).join(' › '), s));
      if (r) t.appendChild(neu('small', [rundesS(seiteVon(b, i)) || 'ohne Seite', rundesS(wegText(b, i))].join(' · ')));
      if (!r && f.gruende && f.gruende[i]) t.appendChild(neu('span', f.gruende[i], 'grund'));
      k.appendChild(t); if (!r) k.appendChild(neu('span', seiteVon(b, i), 'seite'));
      k.addEventListener('click', function () { merkeStelle(); ansicht = { id: null, zu: {}, ziel: r ? -1 : i, vziel: i.verz ? { verz: i.verz, platz: i.platz } : null, zielBuch: b.id }; location.hash = 'buch/' + b.id; });
      var z = neu('div', '', 'fundZeile'); z.appendChild(k); z.appendChild(merkKnopf(lesEintrag(frage, b, i, f.gruende && f.gruende[i])));
      return z;
    }
    if (f.ganz) { // das Buch selbst passt (Sinnsuche)
      var z = neu('div', '', 'fundZeile'), k = neu('button', '', 'fund'), t = neu('span', 'Ganzes Buch', 'text'); k.type = 'button';
      if (f.grund) t.appendChild(neu('span', f.grund, 'grund'));
      k.appendChild(t); k.addEventListener('click', function () { li.querySelector('.buch').click(); });
      z.appendChild(k); z.appendChild(merkKnopf(lesEintrag(frage, b, null, f.grund))); li.appendChild(z);
    }
    f.eintraege.slice(0, ZEIGE_FUNDE).forEach(function (i) { li.appendChild(fund(i)); });
    if (f.eintraege.length > ZEIGE_FUNDE) {
      var m = neu('button', 'Alle ' + f.eintraege.length + ' Fundstellen zeigen', 'mehr'); m.type = 'button';
      m.addEventListener('click', function () { f.eintraege.slice(ZEIGE_FUNDE).forEach(function (i, n) { var x = fund(i); li.insertBefore(x, m); if (!n) x.firstChild.focus({ preventScroll: true }); }); m.remove(); });
      li.appendChild(m);
    }
    return li;
  }
  // ---------- Leseliste ----------
  function lesEintrag(frage, b, i, grund) {
    var e = i === null ? null : i.register ? i : b.ivz[i];
    return { frage: frage, buch_id: b.id, buch: b.titel, eintrag: e && { nr: e.nr || null, titel: e.titel, seite: seiteVon(b, i), weg: wegVon(b, i), verz: i.verz }, grund: grund || '' };
  }
  function wegVon(b, i) { return wegText(b, i); }
  function lesName(x) { return x.eintrag ? [x.eintrag.nr, x.eintrag.titel].filter(Boolean).join(' ') : x.buch; }
  function lesDa() { var da = {}; Listen.liste().forEach(function (x) { da[Listen.schluessel(x)] = true; }); return da; }
  // Knopf + / ✓ an einem Treffer oder Kapitel
  function merkKnopf(x) {
    var k = neu('button', '+', 'merk'); k.type = 'button'; k.merk = x;
    k.addEventListener('click', function () { merke(x); });
    return k;
  }
  function merke(x) { if (lesDa()[Listen.schluessel(x)]) Listen.weg([x], lesName(x)); else Listen.dazu([x], lesName(x)); }
  function trefferAlle() {
    var z = zumKopieren, l = [];
    if (z) z.funde.forEach(function (f) { if (f.ganz || !f.eintraege.length) l.push(lesEintrag(z.frage, f.buch, null, f.grund)); f.eintraege.forEach(function (i) { l.push(lesEintrag(z.frage, f.buch, i, f.gruende && f.gruende[i])); }); });
    return l;
  }
  function maleMerk() {
    var da = lesDa();
    document.querySelectorAll('.merk').forEach(function (k) {
      var an = !!da[Listen.schluessel(k.merk)]; k.textContent = an ? '✓' : '+'; k.setAttribute('aria-pressed', String(an));
      k.setAttribute('aria-label', 'Auf die Leseliste: ' + rundesS(lesName(k.merk)));
    });
    var alle = trefferAlle(), fehlt = alle.filter(function (x) { return !da[Listen.schluessel(x)]; }).length;
    $('alleMerken').textContent = fehlt ? (fehlt === alle.length ? (fehlt === 1 ? 'Auf die Leseliste' : 'Alle ' + fehlt + ' auf die Leseliste') : 'Restliche ' + fehlt + ' auf die Leseliste') : 'Leseliste öffnen';
    var u = /^#buch\/(.+)$/.exec(location.hash), b = u && (Bestand.buecher() || []).find(function (x) { return x.id === u[1]; });
    if (b) $('buchMerken').textContent = da[Listen.schluessel(lesEintrag('', b, null))] ? '✓ Buch auf der Leseliste' : 'Buch auf die Leseliste';
  }
  $('alleMerken').addEventListener('click', function () {
    var da = lesDa(), l = trefferAlle().filter(function (x) { return !da[Listen.schluessel(x)]; });
    if (!l.length) { merkeStelle(); lesY = 0; location.hash = 'leseliste'; return; }
    if (l.length > 40 && !confirm(l.length + ' Fundstellen auf die Leseliste setzen?')) return;
    Listen.dazu(l, l.length + ' zu „' + zumKopieren.frage + '“');
  });
  $('buchMerken').addEventListener('click', function () {
    var id = ansicht.id, b = (Bestand.buecher() || []).find(function (x) { return x.id === id; }); if (b) merke(lesEintrag('', b, null));
  });
  // Wo steht das Kapitel heute? Erst genau, sonst (nach Korrekturen) gleicher Titel; -1 = nicht mehr zu finden
  // Ist es ein Stichwort, kommt seine Zeile im Verzeichnis zurück
  function lesStelle(b, e) {
    if (e.verz) {
      var z = [].concat.apply([], verzTeile(b).map(function (t) { return t.g.id === e.verz ? t.zeilen : []; })).filter(function (x) { return !x.nurKopf && x.titel === e.titel; });
      return z.find(function (x) { return seiteVon(b, x) === e.seite; }) || z[0] || -1;
    }
    if (/^Bibelstellenregister( in .+)?$/.test(e.weg)) return -1; // steht im Register, nicht im Inhaltsverzeichnis
    var gleich = b.ivz.map(function (x, i) { return i; }).filter(function (i) { return b.ivz[i].titel === e.titel; });
    var genau = gleich.filter(function (i) { return wegVon(b, i) === (e.weg || '') && seiteVon(b, i) === (e.seite || ''); });
    var weg = gleich.filter(function (i) { return wegVon(b, i) === (e.weg || ''); });
    return genau.length ? genau[0] : weg.length ? weg[0] : gleich.length === 1 ? gleich[0] : -1;
  }
  var lesAuf = {}; // aufgeklappte Listen; ganz gelesene beginnen zugeklappt
  function zeigeLeseliste() {
    var ziel = $('lesListen'), l = Listen.liste(), gruppen = {}, reihe = [], alle = Bestand.buecher();
    var aktiv = document.activeElement && document.activeElement.dataset.lies; ziel.textContent = '';
    $('lesStand').textContent = !Listen.geladen() && !l.length ? ($('lesFehler').textContent ? '' : 'Leseliste wird geladen …')
      : !l.length ? 'Noch nichts vorgemerkt. In der Suche auf + tippen oder „Alle auf die Leseliste“; in einem Buch auf „Kapitel vormerken“.'
        : l.filter(function (x) { return x.gelesen_am; }).length + ' von ' + l.length + ' gelesen';
    l.forEach(function (x) {
      var k = '_' + x.frage.toLowerCase(); if (!gruppen[k]) { gruppen[k] = { k: k, name: x.frage, l: [], neu: '' }; reihe.push(gruppen[k]); }
      gruppen[k].l.push(x); if (x.erstellt_am > gruppen[k].neu) gruppen[k].neu = x.erstellt_am;
    });
    reihe.sort(function (a, b) { return a.neu < b.neu ? 1 : a.neu > b.neu ? -1 : 0; }).forEach(function (g) {
      var d = neu('details'), kopf = neu('summary', g.name ? rundesS(g.name) : 'Ohne Frage vorgemerkt'), n = g.l.filter(function (x) { return x.gelesen_am; }).length, ul = neu('ul', '', 'liste'), weg = neu('button', 'Diese Liste löschen', 'neben');
      if (lesAuf[g.k] === undefined) lesAuf[g.k] = n < g.l.length;
      d.open = lesAuf[g.k]; d.addEventListener('toggle', function () { if (d.isConnected) lesAuf[g.k] = d.open; });
      kopf.appendChild(neu('small', n === g.l.length ? 'alles gelesen (' + n + ')' : n + ' von ' + g.l.length + ' gelesen'));
      g.l.forEach(function (x) { ul.appendChild(lesZeile(x, alle)); });
      weg.type = 'button'; weg.addEventListener('click', function () { if (confirm('Die Liste „' + (g.name || 'Ohne Frage vorgemerkt') + '“ (' + mehrzahl(g.l.length, 'Eintrag', 'Einträge') + ') löschen? Die Bücher bleiben.')) Listen.weg(g.l, 'Liste „' + g.name + '“'); });
      d.appendChild(kopf); d.appendChild(ul); d.appendChild(weg); ziel.appendChild(d);
    });
    if (aktiv) ziel.querySelectorAll('[data-lies]').forEach(function (x) { if (x.dataset.lies === aktiv) x.focus({ preventScroll: true }); });
  }
  function lesZeile(x, alle) {
    var b = (alle || []).find(function (y) { return y.id === x.buch_id; }), i = b && x.eintrag ? lesStelle(b, x.eintrag) : -1, name = rundesS(lesName(x));
    var li = neu('li', '', 'lesZeile' + (x.gelesen_am ? ' gelesen' : '')), h = neu('label', '', 'lesHaken'), c = neu('input'), t = neu('button', '', 'lesText'), w = neu('button', '×', 'lesWeg');
    c.type = 'checkbox'; c.checked = !!x.gelesen_am; c.dataset.lies = x.id; c.setAttribute('aria-label', 'Gelesen: ' + name);
    c.addEventListener('change', function () { Listen.gelesen(x.id, c.checked, lesName(x)); });
    var seite = x.eintrag ? (i.verz || i >= 0 ? seiteVon(b, i) : x.eintrag.seite) : 'ganzes Buch';
    t.type = 'button'; t.appendChild(neu('span', name));
    t.appendChild(neu('small', rundesS([x.eintrag ? (b ? b.titel : x.buch) : '', seite, b && b.standort ? 'Standort: ' + b.standort : ''].filter(Boolean).join(' · '))));
    if (alle && !b) t.appendChild(neu('small', 'Buch nicht mehr im Bestand'));
    if (x.grund) t.appendChild(neu('span', rundesS(x.grund), 'grund'));
    if (x.gelesen_am) t.appendChild(neu('small', 'gelesen am ' + new Date(x.gelesen_am).toLocaleDateString('de-DE')));
    t.disabled = !b;
    t.addEventListener('click', function () { merkeStelle(); ansicht = { id: null, zu: {}, ziel: i.verz ? -1 : i, vziel: i.verz ? { verz: i.verz, platz: i.platz } : null, zielBuch: b.id }; location.hash = 'buch/' + b.id; });
    w.type = 'button'; w.setAttribute('aria-label', 'Von der Leseliste nehmen: ' + name);
    w.addEventListener('click', function () { if (confirm('„' + name + '“ von der Leseliste nehmen?')) Listen.weg([x], lesName(x)); });
    h.appendChild(c); li.appendChild(h); li.appendChild(t); li.appendChild(w);
    return li;
  }
  Listen.beiAenderung(function (t, ueberall) {
    if (t !== null) { $('lesFehler').textContent = t; if (ueberall) $('kopiert').textContent = $('buchHinweis').textContent = t; }
    maleMerk(); if (!$('leseliste').hidden) zeigeLeseliste();
  });
  $('kopieren').addEventListener('click', function () {
    var z = zumKopieren; if (!z) return;
    function melde(t) { if (zumKopieren === z) $('kopiert').textContent = t; }
    new Promise(function (ok) { ok(navigator.clipboard.writeText(alsMarkdown(z.frage, z.funde))); }).then(function () { melde('Kopiert. Jetzt in Notizen, Mail oder Chat einfügen.'); },
      function () { melde('Kopieren hat nicht geklappt. Bitte noch einmal tippen.'); });
  });
  $('tabelle').addEventListener('click', function () {
    var l = sortiert(Bestand.buecher() || []), d = new Date(), a = neu('a'), url; if (!l.length) return;
    url = URL.createObjectURL(new Blob([alsCsv(l)], { type: 'text/csv;charset=utf-8' }));
    a.href = url; a.download = 'buecher-' + [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(function (n) { return String(n).padStart(2, '0'); }).join('-') + '.csv';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    $('tabelleStand').textContent = 'Gespeichert als ' + a.download + ', meist im Ordner „Downloads“ (' + mehrzahl(l.length, 'Buch', 'Bücher') + ').';
  });
  // Beim Tippen rückt das Feld nach oben, sonst verdeckt die Tastatur des Handys die Treffer
  $('buchSuche').addEventListener('input', function () { zeigeBuecher(); if (this.value) $('buchSucheTeil').scrollIntoView({ block: 'start' }); });
  $('buchSuche').addEventListener('keydown', function (e) { if (e.key === 'Enter') this.blur(); });
  $('suchText').addEventListener('input', function () { clearTimeout(sucheUhr); sucheUhr = setTimeout(zeigeSuche, 150); });
  $('suchText').addEventListener('keydown', function (e) { if (e.key === 'Enter') this.blur(); }); // Tastatur zu, Treffer sichtbar
  ['fAutor', 'fOrt', 'fVon', 'fBis', 'sinnText'].forEach(function (n) { $(n).addEventListener('input', zeigeSuche); });
  [['artWort', false], ['artSinn', true]].forEach(function (a) { $(a[0]).addEventListener('click', function () { sinnAn = a[1]; zeigeSuche(); }); });
  $('sinnFragen').addEventListener('click', frageSinn);
  $('sinnAbbrechen').addEventListener('click', function () { if (sinnAb) sinnAb.abort(); });
  $('sinnText').addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); frageSinn(); } });
  $('sucheLeeren').addEventListener('click', function () { [sinnAn ? 'sinnText' : 'suchText', 'fAutor', 'fOrt', 'fVon', 'fBis'].forEach(function (n) { $(n).value = ''; }); if (sinnAn) { sinn = null; sinnMeldung = ''; } clearTimeout(sucheUhr); zeigeSuche(); });

  // ---------- Buchansicht ----------
  var waehlt = null; // Buch, in dem gerade Kapitel vorgemerkt werden
  var ansicht = { id: null, zu: {} }; // zu: Nummern der zugeklappten Einträge
  function hatUnterpunkte(l, i) { return !!l[i + 1] && l[i + 1].ebene > l[i].ebene; }
  function klappeAlle(l, zu) { ansicht.zu = {}; if (zu) l.forEach(function (x, i) { if (hatUnterpunkte(l, i)) ansicht.zu[i] = true; }); }
  // Verzeichnis ein- oder ausgeklappt zeigen, anfangs zu; ansicht.falten merkt sich je Buch, was der Nutzer geöffnet hat. name '' = immer offen
  function falte(d, name) {
    ansicht.falten = ansicht.falten || {}; d.falte = name; d.open = !name || !!ansicht.falten[name];
    if (!d.ontoggle) d.ontoggle = function () { if (d.isConnected && d.falte && ansicht.falten) ansicht.falten[d.falte] = d.open; };
  }
  function zeigeBuch(id) {
    var alle = Bestand.buecher(), b = (alle || []).find(function (x) { return x.id === id; });
    $('buchTeil').hidden = !b; $('buchFehlt').hidden = !!b;
    if (!b) { $('buchFehlt').textContent = alle ? 'Dieses Buch gibt es nicht mehr.' : 'Bücher werden geladen …'; return; }
    var l = b.ivz || [], d = $('buchAngaben'), n = l.length;
    if (ansicht.id !== id || ansicht.stand !== b.geaendert_am) {
      var ziel = ansicht.zielBuch === id ? ansicht.ziel : -1, falten = ansicht.id === id && ansicht.falten || {};
      ansicht = { id: id, stand: b.geaendert_am, zu: {}, ziel: ziel, vziel: ansicht.zielBuch === id ? ansicht.vziel : null, falten: falten }; if (n > 60) klappeAlle(l, true);
      if (l[ziel]) falten.ivz = true;
      if (ansicht.vziel) falten[ansicht.vziel.verz] = true;
      if (l[ziel]) suchVon(b).ivz[ziel].oben.forEach(function (o) { delete ansicht.zu[o]; }); // Weg zur Fundstelle aufklappen
    }
    $('buchTitel').textContent = rundesS(b.titel); $('buchUntertitel').textContent = rundesS(b.untertitel);
    d.textContent = '';
    [['Autor', b.autor], ['Band', bandNr(b) ? bandNr(b) + (b.band_von ? ' (S. ' + b.band_von + '–' + b.band_bis + ')' : '') : ''], ['Auflage', auflage(b)], ['Jahr', b.jahr], ['Verlag', b.verlag], ['ISBN', b.isbn], ['Sprache', b.sprache], ['Schrift', b.fraktur ? 'Fraktur' : ''],
      ['Standort', b.standort || 'noch nicht eingetragen'], ['Exemplare', b.exemplare > 1 ? b.exemplare : ''], ['Notiz', b.notiz]].forEach(function (z) {
      if (z[1]) { d.appendChild(neu('dt', z[0])); d.appendChild(neu('dd', rundesS(z[1]))); }
    });
    $('buchAendern').textContent = aend && aend.neu && aend.buch.id === id ? 'Ungespeicherte Änderungen fortsetzen' : 'Angaben ändern';
    $('buchAendern').onclick = function () { location.hash = 'aendern/' + id; };
    var andere = alle.filter(function (x) { return x.id !== id && x.werk_id && x.werk_id === b.werk_id; });
    $('buchAuflagen').hidden = !andere.length; $('buchAuflagenListe').textContent = '';
    sortiert(andere).forEach(function (x) { $('buchAuflagenListe').appendChild(buchKnopf(x)); });
    var baende = baendeVon(b), ohneNr = baende.filter(function (x) { return !bandNr(x); });
    $('buchBaende').hidden = baende.length < 2; $('buchBaendeListe').textContent = '';
    $('buchBaendeStand').textContent = ohneNr.length ? 'Bandnummer fehlt noch bei: ' + ohneNr.map(function (x) { return '„' + rundesS(x.titel) + '“'; }).join(', ') + '. Dort unter „Angaben ändern“ eintragen.' : '';
    baende.forEach(function (x) { if (x.id !== id) $('buchBaendeListe').appendChild(buchKnopf(x)); });
    $('buchIvzStand').textContent = !n ? 'Noch nicht aufgenommen.' : (n === 1 ? '1 Eintrag' : n + ' Einträge') + (b.ivz_vollstaendig ? '' : ', noch unvollständig');
    falte($('buchIvzTeil'), n ? 'ivz' : ''); // ohne Einträge offen, damit der Knopf zum Aufnehmen zu sehen ist
    $('buchIvz').textContent = !n ? 'Inhaltsverzeichnis aufnehmen' : b.ivz_vollstaendig ? 'Korrigieren' : 'Seiten ergänzen';
    $('buchIvz').hidden = !lies('gemini'); $('buchIvz').className = b.ivz_vollstaendig ? '' : 'haupt';
    $('buchIvz').onclick = function () { location.hash = 'ivz/' + id; };
    var offen = l.some(function (x, i) { return hatUnterpunkte(l, i) && !ansicht.zu[i]; });
    $('buchKlappen').hidden = !l.some(function (x, i) { return hatUnterpunkte(l, i); });
    $('buchKlappen').textContent = offen ? 'Alles zuklappen' : 'Alles aufklappen';
    $('buchKlappen').onclick = function () { klappeAlle(l, offen); zeigeBuch(id); };
    $('buchWaehlen').hidden = !n; $('buchWaehlen').textContent = waehlt === id ? 'Vormerken beenden' : 'Kapitel vormerken'; $('buchWaehlen').setAttribute('aria-pressed', String(waehlt === id));
    $('buchWaehlen').onclick = function () { waehlt = waehlt === id ? null : id; zeigeBuch(id); };
    var ul = $('buchEintraege'), tiefe = 99; ul.textContent = '';
    l.forEach(function (x, i) {
      if (x.ebene > tiefe) return; // liegt unter einem zugeklappten Eintrag
      tiefe = ansicht.zu[i] ? x.ebene : 99;
      var li = neu('li', '', 'eintrag e' + x.ebene + (i === ansicht.ziel ? ' ziel' : '')), mit = hatUnterpunkte(l, i), z = neu(mit ? 'button' : 'div', '', 'zeile');
      z.appendChild(neu('span', mit ? (ansicht.zu[i] ? '▸' : '▾') : '', 'klapp'));
      z.appendChild(neu('span', rundesS(x.nr), 'nr')); z.appendChild(neu('span', rundesS(x.titel), 'text')); z.appendChild(neu('span', x.seite || '', 'seite'));
      if (mit) {
        z.type = 'button'; z.setAttribute('aria-expanded', ansicht.zu[i] ? 'false' : 'true'); z.dataset.i = i;
        z.addEventListener('click', function () {
          if (ansicht.zu[i]) delete ansicht.zu[i]; else ansicht.zu[i] = true;
          zeigeBuch(id); ul.querySelector('[data-i="' + i + '"]').focus({ preventScroll: true });
        });
      }
      li.appendChild(z); if (waehlt === id) { li.classList.add('wahl'); li.appendChild(merkKnopf(lesEintrag('', b, i))); }
      ul.appendChild(li);
    });
    zeigeStellen(b); zeigeVerz(b); maleMerk();
  }
  // Weitere Verzeichnisse: je Verzeichnis ein Abschnitt, je Buchstabe zum Aufklappen (Zeilen entstehen erst dann)
  function zeigeVerz(b) {
    var ziel = $('buchVerz'); ziel.textContent = '';
    $('buchVerzStand').hidden = !!Verz.buecher(); $('buchVerzStand').textContent = verzFehler ? 'Weitere Verzeichnisse nicht geladen: ' + verzFehler + '.' : 'Weitere Verzeichnisse werden geladen …';
    ansicht.auf = ansicht.auf || {};
    verzTeile(b).forEach(function (t) {
      var g = t.g, eigen = g.buch_id === b.id, zahl = new Set(t.zeilen.filter(function (z) { return !z.nurKopf; }).map(function (z) { return z.platz; })).size, d = neu('details', '', 'verz falte'), kopfZeile = neu('summary'), kn = neu('div', '', 'knoepfe'), k = neu('button', g.vollstaendig ? 'Korrigieren' : 'Seiten ergänzen'), gruppen = [], je = {}, da = {};
      d.dataset.verz = g.id; falte(d, g.id); d.appendChild(kopfZeile); kopfZeile.appendChild(neu('h3', rundesS(g.name + t.quelle)));
      kopfZeile.appendChild(neu('span', (!eigen ? mehrzahl(zahl, 'Eintrag', 'Einträge') + ' für diesen Band' : mehrzahl(g.eintraege.length, 'Eintrag', 'Einträge') + (g.baende ? ' für alle Bände, davon ' + zahl + ' hier' : g.teil ? ', Seitenzahlen gelten für „' + rundesS(g.teil) + '“' : '')) + (g.vollstaendig ? '' : ', noch unvollständig'), 'stand'));
      if (eigen && lies('gemini')) { k.type = 'button'; k.addEventListener('click', function () { location.hash = 'verzeichnis/' + g.buch_id + '/' + g.id; }); kn.appendChild(k); d.appendChild(kn); }
      // Unterstichwörter bleiben beim Buchstaben ihres Hauptworts
      var bu = ''; t.zeilen.forEach(function (z) {
        da[z.platz] = true; if (z.ebene === 1 || !bu) bu = verzBuchstabe(z.wort);
        if (!je[bu]) { je[bu] = []; gruppen.push(bu); } je[bu].push(z);
      });
      gruppen.sort(function (x, y) { return x === '#' ? -1 : y === '#' ? 1 : x.localeCompare(y, 'de'); }).forEach(function (bu) {
        var x = neu('details'), kopf = neu('summary', bu + ' '), voll = false, merk = g.id + '|' + bu; x.dataset.b = bu;
        function fuelle() { if (!voll) { voll = true; je[bu].forEach(function (z) { x.appendChild(verzZeile(b, z, g, da)); }); } }
        kopf.appendChild(neu('small', '(' + je[bu].filter(function (z) { return !z.nurKopf; }).length + ')')); x.appendChild(kopf);
        if (ansicht.vziel && ansicht.vziel.verz === g.id && je[bu].some(function (z) { return z.platz === ansicht.vziel.platz; })) ansicht.auf[merk] = true;
        if (ansicht.auf[merk]) { x.open = true; fuelle(); }
        x.addEventListener('toggle', function () { if (!x.isConnected) return; if (x.open) { ansicht.auf[merk] = true; fuelle(); } else delete ansicht.auf[merk]; });
        d.appendChild(x);
      });
      ziel.appendChild(d);
    });
  }
  function verzZeile(b, z, g, da) {
    var an = ansicht.vziel && ansicht.vziel.verz === g.id && ansicht.vziel.platz === z.platz, k = neu('div', '', 'stelle e' + z.ebene + (an ? ' ziel' : '')), t = neu('span', rundesS(z.wort), 'text'), rest = z.verweis;
    if (rest) { // Wörter des Verweises, die es hier gibt, werden Knöpfe
      var v = neu('small');
      verweisZiele(rest, verzBasis(g).namen).forEach(function (x) {
        var i = rest.indexOf(x.text); if (x.i < 0 || !da[x.i] || x.i === z.platz || i < 0) return;
        var w = neu('button', rundesS(x.text), 'verweis'); w.type = 'button';
        w.addEventListener('click', function () { ansicht.vziel = { verz: g.id, platz: x.i }; zeigeVerz(b); $('buchVerz').querySelector('.ziel').scrollIntoView({ block: 'center' }); });
        v.appendChild(document.createTextNode(rundesS(rest.slice(0, i)))); v.appendChild(w); rest = rest.slice(i + x.text.length);
      });
      v.appendChild(document.createTextNode(rundesS(rest))); t.appendChild(v);
    }
    k.appendChild(t); if (z.seite) k.appendChild(neu('span', rundesS(z.seite.replace(/^S\. /, '')), 'seite'));
    return k;
  }
  // Bibelstellenregister des Buches, je Bibelbuch zum Aufklappen (Zeilen entstehen erst dann)
  function zeigeStellen(b) {
    var ziel = $('buchStellen'), je = {}, zeilen = stellenZeilen(b); ziel.textContent = '';
    var g = Register.von(b.id), aus = ivzStellen(b).reduce(function (n, e) { return n + e.stellen.length; }, 0), da = !!Register.buecher();
    falte($('buchStellenTeil'), 'stellen'); $('buchStellenTeil').hidden = !zeilen.length && !g && !regFehler;
    $('buchVerzNeuTeil').hidden = !lies('gemini'); $('buchVerzNeu').onclick = function () { location.hash = 'verzeichnis/' + b.id; };
    // Register anderer Bände, die auch für diesen gelten
    var fremd = baendeVon(b).filter(function (x) { var r = Register.von(x.id); return x.id !== b.id && r && r.baende; });
    function hier(q) { return new Set(zeilen.filter(function (z) { return z.i.register && z.i.quelle === q; }).map(function (z) { return z.i; })).size; }
    $('buchStellenStand').textContent = [g ? (g.baende ? mehrzahl(g.eintraege.length, 'Stelle', 'Stellen') + ' im Register für alle Bände, davon ' + hier('') + ' hier' : mehrzahl(g.eintraege.length, 'Stelle', 'Stellen') + ' aus dem Register') + (g.vollstaendig ? '' : ' (noch unvollständig)') : '',
      fremd.map(function (x) { var q = ' in ' + (bandName(x) || '„' + x.titel + '“'); return mehrzahl(hier(q), 'Stelle', 'Stellen') + ' aus dem Register' + rundesS(q) + (Register.von(x.id).vollstaendig ? '' : ' (noch unvollständig)'); }).join(', '),
      aus ? mehrzahl(aus, 'Stelle', 'Stellen') + ' aus dem Inhaltsverzeichnis' : ''].filter(Boolean).join(', ');
    if (!da) $('buchStellenStand').textContent += regFehler ? ' Register nicht geladen: ' + regFehler + '.' : ' Register wird geladen …';
    $('buchReg').hidden = !lies('gemini') || !g; $('buchReg').textContent = !g ? '' : g.vollstaendig ? 'Register korrigieren' : 'Registerseiten ergänzen';
    $('buchReg').onclick = function () { location.hash = 'register/' + b.id; };
    zeilen.forEach(function (z) { (je[z.x.b] = je[z.x.b] || []).push(z); });
    ansicht.auf = ansicht.auf || {};
    Object.keys(je).map(Number).sort(function (x, y) { return x - y; }).forEach(function (nr) {
      var d = neu('details'), kopf = neu('summary', BIBEL[nr].name + ' '), voll = false; d.dataset.b = nr;
      function fuelleAuf() { if (!voll) { voll = true; je[nr].forEach(function (z) { d.appendChild(stelleZeile(b, z)); }); } }
      kopf.appendChild(neu('small', '(' + je[nr].length + ')')); d.appendChild(kopf);
      if (ansicht.auf[nr]) { d.open = true; fuelleAuf(); }
      d.addEventListener('toggle', function () { if (!d.isConnected) return; if (d.open) { ansicht.auf[nr] = true; fuelleAuf(); } else delete ansicht.auf[nr]; });
      ziel.appendChild(d);
    });
  }
  function stelleZeile(b, z) {
    var r = z.i.register, k = neu(r ? 'div' : 'button', '', 'stelle'), t = neu('span', stelleText(z.x, true), 'text');
    k.appendChild(t);
    if (r) { t.appendChild(neu('small', rundesS(z.i.seite) || 'ohne Seite')); return k; }
    k.type = 'button';
    t.appendChild(neu('small', rundesS(b.ivz[z.i].titel) + ' (aus dem Inhaltsverzeichnis)'));
    k.appendChild(neu('span', seiteVon(b, z.i), 'seite'));
    k.addEventListener('click', function () { // zum Eintrag im Inhaltsverzeichnis springen
      ansicht.ziel = z.i; ansicht.falten.ivz = true; suchVon(b).ivz[z.i].oben.forEach(function (o) { delete ansicht.zu[o]; });
      zeigeBuch(b.id); $('buchEintraege').querySelector('.ziel').scrollIntoView({ block: 'center' });
    });
    return k;
  }
  function bestaetige(text, id) {
    $('gespeichert').textContent = rundesS(text); $('gespeichert').hidden = false;
    $('gespeichertIvz').hidden = !id; $('gespeichertIvz').onclick = function () { location.hash = 'ivz/' + id; };
  }
  function anzahl(l) { return l.length === 1 ? '1 Buch geladen.' : l.length ? l.length + ' Bücher geladen.' : 'Noch keine Bücher erfasst.'; }
  function ladeBestand(neu) {
    if (!lies('pat') || !navigator.onLine || (Bestand.buecher() && !neu)) return;
    var nr = ++ladeNr, s = $('bestandStand');
    s.textContent = 'Bücher werden geladen …'; $('neuLaden').hidden = true;
    Bestand.lade().then(function () { return null; },
      function (e) { return 'Laden fehlgeschlagen: ' + e.message; }).then(function (t) {
      if (nr !== ladeNr) return;
      if (t === null) zeigeBestand(); else { s.textContent = t; $('neuLaden').hidden = false; $('buecher').textContent = ''; $('buchSucheTeil').hidden = true; zeigeSuche(); }
      var v = ivAdresse(); if (v) oeffneIvz(v.id, v.art, v.vid);
      var u = /^#buch\/(.+)$/.exec(location.hash); if (u) zeigeBuch(u[1]);
      var a = /^#aendern\/(.+)$/.exec(location.hash); if (a) oeffneAendern(a[1]);
    });
  }
  // Register nur laden, wo es gebraucht wird: Suche, Buchansicht, Ändern und Erfassen (Löschen, Überschreiben)
  var regLaedt = false, regFehler = '';
  function ladeRegister(neu) {
    ladeVerz(neu);
    if (!lies('pat') || !navigator.onLine || regLaedt || (Register.buecher() && !neu)) return;
    regLaedt = true; regFehler = '';
    Register.lade().catch(function (e) { regFehler = e.message; }).then(function () {
      regLaedt = false;
      if (!$('suche').hidden && !sinnAn && frageStellen($('suchText').value)) zeigeSuche();
      var u = /^#buch\/(.+)$/.exec(location.hash), b = u && (Bestand.buecher() || []).find(function (x) { return x.id === u[1]; }); if (b) zeigeStellen(b);
      if (!$('ebooks').hidden) zeigeEbooks();
      var v = ivAdresse(); if (v && v.art !== 'ivz') oeffneIvz(v.id, v.art, v.vid);
    });
  }
  var verzLaedt = false, verzFehler = '';
  function ladeVerz(neu) {
    if (!lies('pat') || !navigator.onLine || verzLaedt || (Verz.buecher() && !neu)) return;
    verzLaedt = true; verzFehler = '';
    Verz.lade().catch(function (e) { verzFehler = e.message; }).then(function () {
      verzLaedt = false;
      var u = /^#buch\/(.+)$/.exec(location.hash), b = u && (Bestand.buecher() || []).find(function (x) { return x.id === u[1]; }); if (b && ansicht.id === b.id) zeigeVerz(b);
      if (!$('suche').hidden && !sinnAn && $('suchText').value.trim()) { var y = window.scrollY; zeigeSuche(); window.scrollTo(0, y); }
      if (!$('leseliste').hidden) zeigeLeseliste();
      var v = ivAdresse(); if (v && v.art === 'verz') oeffneIvz(v.id, v.art, v.vid);
    });
  }
  function netz() {
    var da = navigator.onLine;
    $('offline').hidden = da; $('inhalt').hidden = !da; ['zuBuecher', 'zuErfassen', 'zuEinstellungen', 'zuSuche', 'zuLeseliste', 'zurueckOben'].forEach(function (n) { $(n).disabled = !da; });
    if (da && location.hash !== '#einstellungen') ladeBestand();
  }

  var lauf = 0; // nur das Ergebnis des letzten Tests anzeigen
  function teste() {
    var nr = ++lauf;
    $('testErgebnis').textContent = '';
    return Promise.all([['GitHub', Bestand.test], ['Gemini', testeGemini]].map(function (t) {
      var li = document.createElement('li');
      li.textContent = t[0] + ': wird geprüft …';
      $('testErgebnis').appendChild(li);
      return t[1]().then(function (text) { return ['gut', text]; }, function (e) { return ['schlecht', e.message]; })
        .then(function (x) { if (nr === lauf) { li.className = x[0]; li.textContent = t[0] + ': ' + x[1]; } });
    }));
  }
  function speichere() {
    var pat = $('pat').value.trim(), gemini = $('gemini').value.trim(), m = $('meldung');
    $('testErgebnis').textContent = '';
    if (pat && !/^github_pat_\w+$/.test(pat)) { m.textContent = 'Das ist kein Fine-grained PAT (beginnt mit github_pat_). Nichts gespeichert.'; return; }
    if (gemini && !/^[\w.\-]+$/.test(gemini)) { m.textContent = 'Der Gemini-Schlüssel enthält unerlaubte Zeichen. Nichts gespeichert.'; return; }
    if (pat && $('patAblauf').value === lies('patAblauf') && lies('pat') && lies('pat') !== pat && lies('patAblauf')) {
      m.textContent = 'Neuer PAT: Bitte auch das neue Ablaufdatum eintragen. Nichts gespeichert.'; return;
    }
    try {
      if (pat) { schreib('pat', pat); Bestand.vergiss(); Register.vergiss(); Verz.vergiss(); Listen.vergiss(); }
      if (gemini) schreib('gemini', gemini);
      schreib('patAblauf', $('patAblauf').value); schreib('modell', $('modell').value);
    } catch (e) { m.textContent = 'Der Browser erlaubt das Speichern nicht (privater Modus?).'; return; }
    leereFelder(); zeigeStand();
    m.textContent = 'Gespeichert.' + (lies('pat') && !lies('patAblauf') ? ' Ohne Ablaufdatum kann die App nicht vor dem Ablauf des PAT warnen.' : '');
    $('speichern').disabled = true;
    teste().finally(function () { $('speichern').disabled = false; });
  }
  function loesche(name, frage) {
    if (!confirm(frage)) return;
    lauf++; schreib(name, ''); if (name === 'pat') { schreib('patAblauf', ''); Bestand.vergiss(); Register.vergiss(); Verz.vergiss(); Listen.vergiss(); }
    leereFelder(); zeigeStand(); $('meldung').textContent = 'Gelöscht.';
  }

  // ---------- Neues Buch: Fotos → Gemini → prüfen → speichern ----------
  // Fotos und Entwurf bleiben beim Wechsel der Ansicht stehen; beim Schließen der App holt sie die Zwischenablage zurück.
  var entwurf = null, speichert = false;
  var TEXTE = ['titel', 'untertitel', 'autor', 'auflage', 'verlag', 'isbn', 'sprache', 'standort', 'notiz'], ZAHLEN = ['auflage_nr', 'jahr', 'exemplare'];

  // wartet, bis die App sichtbar und online ist
  function bereit(signal) {
    return new Promise(function (ja, nein) {
      function sieh() {
        if (signal.aborted) { weg(); nein(fehler('abbruch', 'Abgebrochen.')); }
        else if (document.visibilityState === 'visible' && navigator.onLine) { weg(); ja(); }
      }
      function weg() { document.removeEventListener('visibilitychange', sieh); window.removeEventListener('online', sieh); signal.removeEventListener('abort', sieh); }
      document.addEventListener('visibilitychange', sieh); window.addEventListener('online', sieh); signal.addEventListener('abort', sieh);
      sieh();
    });
  }

  // ---------- Angefangenes zwischenlagern und fortsetzen ----------
  var ablegeUhr = {};
  function zustand(art) {
    var t = art === 'buch' ? buchFotos : ivzFotos, z = { laeuft: !!t.abbruch, anlaeufe: t.anlaeufe, ebook: t.ebook || null, offen: t.fotos.map(function (f) { return f.id; }) };
    if (art === 'buch') {
      if (!entwurf && !t.fotos.length) return null;
      if (entwurf) { z.entwurf = entwurf; z.felder = {}; TEXTE.concat(ZAHLEN).forEach(function (n) { z.felder[n] = $('f_' + n).value; }); z.fraktur = $('f_fraktur').checked; }
    } else {
      if (!iv || (!iv.neu && !t.fotos.length)) return null;
      z.iv = iv;
    }
    return z;
  }
  // spaeter: beim Tippen erst nach einer kurzen Pause schreiben
  function ablegen(art, spaeter) {
    clearTimeout(ablegeUhr[art]); ablegeUhr[art] = 0;
    if (!buchFotos || !ivzFotos) return;
    if (spaeter) { ablegeUhr[art] = setTimeout(function () { ablegen(art); }, 400); return; }
    var z = zustand(art);
    ivBehalten = ivBehalten.filter(function (f) { return iv && iv.gruppen.some(function (g) { return g.foto === f.id || g.bild === f.id; }); });
    Ablage.schreibe(art, z, art === 'buch' ? buchFotos.fotos : ivzFotos.fotos.concat(ivBehalten.filter(function (f) { return !ivzFotos.fotos.some(function (x) { return x.id === f.id; }); })));
    if (art === 'buch') $('neuesBuch').textContent = z ? 'Angefangenes Buch fortsetzen' : 'Neues Buch erfassen';
    else {
      $('weiterIvz').hidden = !z; $('ivzVerwerfen').hidden = !z || ivSpeichert || !!ivzFotos.abbruch;
      if (z) $('weiterIvz').textContent = ivName() + ' fortsetzen: ' + rundesS(iv.buch.titel);
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') ['buch', 'ivz'].forEach(function (a) { if (ablegeUhr[a]) ablegen(a); });
  });
  function setzeFort(alt) {
    var mit = function (f) { return { id: f.id, blob: f.blob, url: URL.createObjectURL(f.blob) }; }, b = alt.buch, v = alt.ivz, ziel = '';
    (alt.dateien || []).sort(function (x, y) { return x.nr - y.nr; }).forEach(ebookZurueck);
    if (b) {
      buchFotos.fotos = b.fotos.map(mit); buchFotos.anlaeufe = b.zustand.anlaeufe || 0; buchFotos.ebook = b.zustand.ebook || null;
      if (b.zustand.entwurf) {
        entwurf = b.zustand.entwurf;
        TEXTE.concat(ZAHLEN).forEach(function (n) { $('f_' + n).value = b.zustand.felder[n] || ''; });
        $('f_fraktur').checked = !!b.zustand.fraktur; hinweise();
      }
      if (b.zustand.laeuft && buchFotos.fotos.length) ziel = 'erfassen';
    }
    if (v) {
      iv = v.zustand.iv;
      var behalten = function (f) { return iv && iv.gruppen.some(function (g) { return g.foto === f.id || g.bild === f.id; }); }, offen = v.zustand.offen;
      ivBehalten = v.fotos.filter(behalten); ivzFotos.ebook = v.zustand.ebook || null;
      ivzFotos.fotos = v.fotos.filter(function (f) { return offen ? offen.indexOf(f.id) >= 0 : !behalten(f); }).map(mit); ivzFotos.anlaeufe = v.zustand.anlaeufe || 0;
      if (v.zustand.laeuft && ivzFotos.fotos.length) ziel = ivOrt();
      zeigeIvz();
    }
    // erst anzeigen und neu ablegen, wenn alles übernommen ist
    if (b && b.zustand.laeuft) buchFotos.lies(true);
    if (v && v.zustand.laeuft) ivzFotos.lies(true);
    buchFotos.zeige(); ivzFotos.zeige();
    if (ziel && location.hash !== '#' + ziel) location.hash = ziel;
  }

  // Kamera, Galerie, Vorschau und Auslesen; id(name) liefert die Kennung des Elements. lesen(teil, signal, melde) → Promise
  // art: Name in der Zwischenablage
  function fotoTeil(art, id, hoechstens, lesen, danach) {
    var teil = { fotos: [], abbruch: null, anlaeufe: 0, zeige: zeige, lies: lies, leere: function () { while (teil.fotos.length) teil.entferne(teil.fotos[0]); },
      entferne: function (f) { var i = teil.fotos.indexOf(f); if (i >= 0) { URL.revokeObjectURL(f.url); teil.fotos.splice(i, 1); } } };
    var arbeit = 0, e = function (n) { return $(id(n)); }, m = e('fotoMeldung');
    function zeige() {
      var l = e('fotos'), zu = !!teil.abbruch || arbeit > 0; l.textContent = '';
      teil.fotos.forEach(function (f, i) {
        var li = document.createElement('li'), img = document.createElement('img'), k = document.createElement('button');
        if (f.blob.type === 'text/plain') img = neu('p', (SeitenText.get(f.blob) || '').slice(0, 160), 'textseite'); else { img.src = f.url; img.alt = 'Foto ' + (i + 1); }
        k.type = 'button'; k.textContent = 'Entfernen'; k.setAttribute('aria-label', 'Foto ' + (i + 1) + ' entfernen'); k.disabled = !!teil.abbruch;
        k.addEventListener('click', function () { teil.entferne(f); zeige(); });
        li.appendChild(img); li.appendChild(k); l.appendChild(li);
      });
      e('kamera').disabled = e('galerie').disabled = zu || teil.fotos.length >= hoechstens;
      e('auslesen').hidden = !teil.fotos.length || !!teil.abbruch; e('auslesen').disabled = zu; e('abbrechen').hidden = !teil.abbruch;
      danach(teil);
      ablegen(art);
    }
    function nimm(ev) {
      var alle = Array.from(ev.target.files), platz = hoechstens - teil.fotos.length;
      ev.target.value = ''; if (!alle.length) return;
      m.textContent = alle.length > platz ? 'Höchstens ' + hoechstens + ' Fotos, der Rest wurde weggelassen.' : '';
      arbeit++; zeige();
      // nacheinander, damit große Fotos nicht gleichzeitig im Speicher liegen
      alle.slice(0, platz).reduce(function (p, d) {
        return p.then(function () { return verkleinere(d); }).then(function (b) { teil.fotos.push({ id: crypto.randomUUID(), blob: b, url: URL.createObjectURL(b) }); zeige(); }, function (x) { m.textContent = x.message; });
      }, Promise.resolve()).then(function () { arbeit--; zeige(); });
    }
    // Reißt die Verbindung ab, weil die App im Hintergrund war oder das Netz weg ist, geht es von selbst weiter.
    // wieder = nach dem Schließen der App fortgesetzt; höchstens 3-mal je Seite, damit eine Störung kein Kontingent verbraucht.
    function lies(wieder) {
      if (teil.abbruch || !teil.fotos.length) return;
      teil.anlaeufe = wieder === true ? teil.anlaeufe + 1 : 0;
      if (teil.anlaeufe > 3) { teil.anlaeufe = 0; m.textContent = 'Das Auslesen wurde mehrmals unterbrochen. Die Fotos sind noch da, bitte selbst neu starten.'; zeige(); return; }
      var start = Date.now(), text = 'Gemini liest', ab = teil.abbruch = new AbortController(), weg = false, pausen = 0;
      var stand = function () {
        m.textContent = text + ' … (' + Math.round((Date.now() - start) / 1000) + ' s, manchmal dauert es über eine Minute)' +
          (Date.now() - start > 3000 && !Wach.haelt() ? ' Bitte den Bildschirm anlassen.' : '');
      };
      var uhr = setInterval(stand, 1000), merke = function () { if (document.visibilityState !== 'visible') weg = true; };
      document.addEventListener('visibilitychange', merke); Wach.an();
      zeige(); stand();
      function runde() {
        weg = document.visibilityState !== 'visible';
        return lesen(teil, ab.signal, function (t, neu) { if (neu) start = Date.now(); text = t; stand(); }).catch(function (x) {
          if (x.art !== 'netz' || ab.signal.aborted || !(weg || !navigator.onLine) || ++pausen > 5) throw x;
          text = 'Unterbrochen, geht gleich weiter'; stand();
          return bereit(ab.signal).then(function () { start = Date.now(); return runde(); });
        });
      }
      bereit(ab.signal).then(runde).then(function () { m.textContent = ''; }, function (x) {
        m.textContent = (x.message || 'Unerwarteter Fehler.') + (x.art === 'abbruch' ? '' : ' Die Fotos sind noch da.');
      }).finally(function () {
        clearInterval(uhr); document.removeEventListener('visibilitychange', merke); Wach.aus();
        teil.abbruch = null; teil.anlaeufe = 0;
        zeige();
      });
    }
    e('kamera').addEventListener('click', function () { e('kameraDatei').click(); });
    e('galerie').addEventListener('click', function () { e('galerieDatei').click(); });
    e('kameraDatei').addEventListener('change', nimm);
    e('galerieDatei').addEventListener('change', nimm);
    e('auslesen').addEventListener('click', lies);
    e('abbrechen').addEventListener('click', function () { if (teil.abbruch) teil.abbruch.abort(); });
    return teil;
  }
  var buchFotos = fotoTeil('buch', function (n) { return n; }, FOTO_HOECHSTENS, function (teil, signal, melde) {
    return Gemini.metadaten(teil.fotos.map(function (f) { return f.blob; }), signal, melde, teil.ebook).then(function (j) { teil.leere(); fuelle(j, teil.ebook); });
  }, function (teil) { if (!teil.fotos.length && !teil.abbruch) teil.ebook = null; $('fotoTeil').hidden = !!entwurf; $('pruefTeil').hidden = !entwurf; });
  // ebook: Dateiname, wenn die Angaben aus einer eBook-Datei kommen
  function fuelle(j, ebook) {
    entwurf = { id: crypto.randomUUID(), werk_id: crypto.randomUUID() }; if (ebook) entwurf.ebook = ebook;
    TEXTE.concat(ZAHLEN).forEach(function (n) { var w = j[n]; $('f_' + n).value = typeof w === 'string' || typeof w === 'number' ? String(w).trim() : ''; });
    $('f_fraktur').checked = j.fraktur === true; $('f_standort').value = ebook ? 'E-Book' : ''; $('f_exemplare').value = '1';
    if (ebook) $('f_notiz').value = ['E-Book: ' + ebook, $('f_notiz').value].filter(Boolean).join('. ');
    $('buchMeldung').textContent = ''; hinweise();
  }
  function jahrFalsch(j) { return !!j && (!/^\d{4}$/.test(j) || +j < 1450 || +j > new Date().getFullYear() + 1); }
  // auffällige Angaben: nur Hinweis, Speichern bleibt möglich
  function hinweise() {
    var l = [], isbn = $('f_isbn').value.trim(), jahr = $('f_jahr').value.trim();
    if (!$('f_titel').value.trim()) l.push('Titel fehlt.');
    if (!$('f_autor').value.trim()) l.push('Kein Autor gefunden.');
    if (isbn && !isbnNorm(isbn)) l.push('ISBN: Prüfziffer stimmt nicht, bitte vergleichen.');
    if (!jahr) l.push('Kein Jahr gefunden.');
    else if (jahrFalsch(jahr)) l.push('Jahr ' + jahr + ' ist ungewöhnlich, bitte vergleichen.');
    $('hinweise').textContent = '';
    $('buchMeldung').textContent = '';
    zeigeDubletten(null, []);
    if (entwurf) findeDubletten({ id: entwurf.id, titel: $('f_titel').value, autor: $('f_autor').value, isbn: isbn }, Bestand.buecher() || []).forEach(function (d) {
      l.push((d.art === 'isbn' ? 'Gleiche ISBN im Bestand: ' : 'Schon im Bestand: ') + kurz(d.buch));
    });
    l.forEach(function (t) { var li = document.createElement('li'); li.textContent = t; $('hinweise').appendChild(li); });
  }
  // Angaben aus dem Formular (vor: Vorsilbe der Felder); null und Meldung in m, wenn etwas nicht geht
  function leseFelder(vor, m) {
    var b = {}, falsch = null;
    ['titel', 'untertitel', 'autor', 'auflage', 'auflage_nr', 'isbn', 'jahr', 'verlag', 'sprache', 'fraktur', 'standort', 'exemplare', 'notiz'].forEach(function (n) {
      if (n === 'fraktur') { b[n] = $(vor + 'fraktur').checked; return; }
      var w = $(vor + n).value.trim();
      if (ZAHLEN.indexOf(n) >= 0) { if (w && !/^\d{1,4}$/.test(w)) falsch = falsch || n; b[n] = w ? +w : null; }
      else b[n] = w || (n === 'standort' || n === 'notiz' ? '' : null);
    });
    if (!b.titel) { m.textContent = 'Bitte einen Titel eintragen.'; $(vor + 'titel').focus(); return null; }
    if (falsch) { m.textContent = 'Hier ist nur eine Zahl erlaubt.'; $(vor + falsch).focus(); return null; }
    if (!b.exemplare) b.exemplare = 1;
    return b;
  }
  function speichereBuch() {
    var m = $('buchMeldung'), b = leseFelder('f_', m); if (!b) return;
    b = Object.assign({ id: entwurf.id, werk_id: entwurf.werk_id }, b);
    b.ivz_vollstaendig = false; b.quelle_metadaten = 'gemini'; b.ivz = [];
    sperre(true); m.textContent = 'Bestand wird geprüft …';
    // frisch laden, damit auch Bücher von anderen Geräten verglichen werden
    Bestand.lade().then(function (l) {
      var d = findeDubletten(b, l);
      if (!d.length) return sichere(b);
      m.textContent = ''; sperre(false); zeigeDubletten(b, d);
    }, function (e) { m.textContent = 'Nicht gespeichert: ' + e.message + '. Die Angaben stehen noch hier.'; sperre(false); });
  }
  function sichere(b, ersetzt) {
    var m = $('buchMeldung'), rest = '', x = entwurf && ebooks.find(function (y) { return ebookName(y) === entwurf.ebook; });
    zeigeDubletten(null, []); sperre(true); m.textContent = 'Wird gespeichert …';
    return Bestand.speichere(b).then(function (g) { return ersetzt ? ohneRegister(g.id).then(function (t) { rest = t; return g; }) : g; }).then(function (g) {
      entwurf = null; m.textContent = '';
      zeigeBestand();
      buchFotos.zeige();
      if (x) { x.buchId = g.id; x.neu = false; x.meldung = 'Buch gespeichert' + rest; if (location.hash === '#erfassen') location.hash = 'ebooks'; ebookNaechstes(x); return; }
      if (location.hash === '#erfassen') location.hash = '';
      bestaetige('Gespeichert: ' + b.titel + rest, g.id);
    }, function (e) { m.textContent = 'Nicht bestätigt: ' + e.message + ' Die Angaben stehen noch hier; noch einmal speichern ist gefahrlos.'; })
      .finally(function () { sperre(false); });
  }

  // ---------- Buch ändern und löschen ----------
  // Dieselben Felder wie beim Erfassen, Standort zuerst. aend: { buch (Fassung beim Öffnen), neu: ungespeicherte Änderungen }
  var aend = null, aendSpeichert = false, buchHinweis = '';
  (function () {
    var k = $('felder').cloneNode(true), z = $('aendernFelder');
    k.querySelectorAll('[id]').forEach(function (x) { x.id = x.id.replace('f_', 'a_'); });
    k.querySelectorAll('[for]').forEach(function (x) { x.htmlFor = x.htmlFor.replace('f_', 'a_'); });
    var ort = k.querySelector('#a_standort'), schild = k.querySelector('[for=a_standort]');
    ort.setAttribute('list', 'orte'); z.appendChild(schild); z.appendChild(ort);
    while (k.firstChild) z.appendChild(k.firstChild);
  })();
  function oeffneAendern(id) {
    var alle = Bestand.buecher(), b = (alle || []).find(function (x) { return x.id === id; });
    $('aendernTeil').hidden = !b;
    if (!b) { $('aendernBuch').textContent = alle ? 'Dieses Buch gibt es nicht mehr.' : 'Bücher werden geladen …'; return; }
    if (aend && aend.buch.id === id && (aend.neu || aendSpeichert)) return;
    if (aend && (aend.neu || aendSpeichert)) {
      if (aendSpeichert || !confirm('Die Änderungen an „' + aend.buch.titel + '“ sind noch nicht gespeichert. Verwerfen?')) { location.replace('#aendern/' + aend.buch.id); return; }
    }
    fuelleAendern(b);
  }
  function fuelleAendern(b) {
    aend = { buch: b, neu: false };
    $('aendernBuch').textContent = rundesS([b.titel, b.autor].filter(Boolean).join(' · ')); $('aendernMeldung').textContent = '';
    TEXTE.concat(ZAHLEN).forEach(function (n) { $('a_' + n).value = b[n] === null || b[n] === undefined ? '' : b[n]; });
    $('a_fraktur').checked = b.fraktur === true;
    fuelleBand(b);
    $('orte').textContent = '';
    Array.from(new Set((Bestand.buecher() || []).map(function (x) { return (x.standort || '').trim(); }).filter(Boolean))).sort().forEach(function (o) { var x = neu('option'); x.value = o; $('orte').appendChild(x); });
    aendernGetippt(false);
  }
  // Bände: '' = einzelnes Buch, '=' = verbunden lassen, sonst id des Buches, mit dem es verbunden wird
  function fuelleBand(b) {
    var x = $('b_mit'), andere = baendeVon(b).filter(function (y) { return y.id !== b.id; }); x.textContent = '';
    x.add(new Option(andere.length ? 'Verbindung lösen' : 'Einzelnes Buch, nicht verbunden', ''));
    if (andere.length) x.add(new Option('Verbunden mit ' + andere.map(function (y) { return rundesS(y.titel) + (bandNr(y) ? ' (' + bandName(y) + ')' : ''); }).join(', '), '='));
    else sortiert(Bestand.buecher() || []).forEach(function (y) { if (y.id !== b.id) x.add(new Option(rundesS(kurz(y)), y.id)); });
    x.value = andere.length ? '=' : '';
    ['band', 'band_von', 'band_bis'].forEach(function (n) { $('b_' + n).value = (n === 'band' ? bandNr(b) : b[n]) || ''; });
    $('bandMehr').hidden = !andere.length; $('b_seiten').hidden = !x.value;
  }
  // Angaben zum Band; null und Meldung in m, wenn etwas nicht geht
  function leseBand(b, m) {
    function nein(t, n) { m.textContent = t; $(n).focus(); return null; }
    var mit = $('b_mit').value, w = { reihe_id: b.reihe_id || null }, wahl = mit && mit !== '=' && Bestand.buecher().find(function (x) { return x.id === mit; }), falsch = '';
    ['band', 'band_von', 'band_bis'].forEach(function (n) { var t = $('b_' + n).value.trim(); if (t && !/^[1-9]\d{0,4}$/.test(t)) falsch = falsch || 'b_' + n; w[n] = t ? +t : null; });
    if (falsch) return nein('Hier ist nur eine Zahl erlaubt.', falsch);
    if (!mit) {
      w.band_von = w.band_bis = null;
      // Die anderen Bände können an der id dieses Buches hängen: dann braucht es selbst eine neue Kennung
      if (baendeVon(b).length > 1) w.reihe_id = reiheVon(b) === b.id ? crypto.randomUUID() : null;
      return w;
    }
    if (wahl) w.reihe_id = reiheVon(wahl);
    if (!w.band) return nein('Bitte die Bandnummer eintragen.', 'b_band');
    if (!w.band_von !== !w.band_bis || w.band_von > w.band_bis) return nein('Bitte die erste und die letzte Seite des Bandes eintragen, oder beide leer lassen.', 'b_band_von');
    var andere = baendeVon(wahl || b).filter(function (x) { return x.id !== b.id; }), doppelt = andere.find(function (x) { return bandNr(x) === w.band; });
    if (doppelt) return nein('Band ' + w.band + ' ist schon „' + rundesS(doppelt.titel) + '“.', 'b_band');
    var quer = w.band_von && andere.find(function (x) { return x.band_von && x.band_von <= w.band_bis && w.band_von <= x.band_bis; });
    if (quer) return nein('Diese Seiten überschneiden sich mit „' + rundesS(quer.titel) + '“ (S. ' + quer.band_von + '–' + quer.band_bis + ').', 'b_band_von');
    return w;
  }
  function aendernGetippt(an) {
    if (an) aend.neu = true;
    $('aendernSpeichern').disabled = !aend.neu; $('aendernVerwerfen').hidden = !aend.neu;
    var l = [], isbn = $('a_isbn').value.trim(), jahr = $('a_jahr').value.trim();
    if (isbn && !isbnNorm(isbn)) l.push('ISBN: Prüfziffer stimmt nicht, bitte vergleichen.');
    if (jahrFalsch(jahr)) l.push('Jahr ' + jahr + ' ist ungewöhnlich, bitte vergleichen.');
    $('aendernHinweise').textContent = ''; l.forEach(function (t) { $('aendernHinweise').appendChild(neu('li', t)); });
  }
  function aendernSperre(an) {
    aendSpeichert = an;
    document.querySelectorAll('#aendernTeil input, #aendernTeil select, #aendernTeil textarea, #aendernTeil button').forEach(function (x) { x.disabled = an; });
    if (!an && aend) aendernGetippt(false);
  }
  function gleichWert(a, b) { return (a === null || a === undefined ? '' : a) === (b === null || b === undefined ? '' : b); }
  function speichereAendern() {
    var m = $('aendernMeldung'), alt = aend.buch, w = leseFelder('a_', m), nur = {}, bd = w && leseBand(alt, m); if (!bd) return;
    Object.assign(w, bd);
    // nur wirklich geänderte Angaben anfassen
    Object.keys(w).forEach(function (n) { if (!gleichWert(w[n], n === 'fraktur' ? alt.fraktur === true : n === 'exemplare' ? alt.exemplare || 1 : alt[n])) nur[n] = w[n]; });
    if (!Object.keys(nur).length) { aend = null; location.replace('#buch/' + alt.id); return; }
    aendernSperre(true); m.textContent = 'Wird gespeichert …';
    Bestand.speichere(Object.assign({}, alt, nur)).catch(function (e) {
      if (e.art !== 'konflikt') throw e;
      // inzwischen anderswo geändert (z. B. das Inhaltsverzeichnis): dort Geändertes behalten, nur bei derselben Angabe fragen
      return Bestand.lade().then(function (alle) {
        var b = alle.find(function (x) { return x.id === alt.id; }); if (!b) throw e;
        var streit = Object.keys(nur).filter(function (n) { return !gleichWert(b[n], alt[n]) && !gleichWert(b[n], nur[n]); });
        if (streit.length && !confirm('Inzwischen auf einem anderen Gerät geändert:\n' + streit.map(function (n) { return n === 'reihe_id' ? NAMEN[n] : NAMEN[n] + ': „' + (b[n] === true ? 'ja' : b[n] === false ? 'nein' : b[n] || 'leer') + '“'; }).join('\n') + '\nDurch deine Angaben ersetzen?')) throw fehler('konflikt', 'Nichts gespeichert.');
        return Bestand.speichere(Object.assign({}, b, nur));
      });
    }).then(function (g) {
      aend = null; m.textContent = ''; zeigeBestand();
      if (location.hash === '#aendern/' + g.id) { buchHinweis = 'Änderungen gespeichert.'; location.replace('#buch/' + g.id); }
    }, function (e) { m.textContent = 'Nicht bestätigt: ' + e.message + ' Die Angaben stehen noch hier; noch einmal speichern ist gefahrlos.'; })
      .finally(function () { aendernSperre(false); });
  }
  var NAMEN = { titel: 'Titel', untertitel: 'Untertitel', autor: 'Autor', auflage: 'Auflage', auflage_nr: 'Auflage Nr.', jahr: 'Jahr', verlag: 'Verlag', isbn: 'ISBN', sprache: 'Sprache', fraktur: 'Fraktur', standort: 'Standort', exemplare: 'Exemplare', notiz: 'Notiz', reihe_id: 'Verbundene Bände', band: 'Band', band_von: 'Erste Seite des Bandes', band_bis: 'Letzte Seite des Bandes' };
  // Register, das auch für andere Bände gilt: Sie verlieren ihre Stellen mit
  // nur: Kennung des einen Registers, um das es geht; sonst alle des Buches
  function baendeWort(b, nur) {
    var n = baendeVon(b).length - 1, l = [Register.von(b.id)].concat(Verz.zu(b.id)).filter(function (g) { return g && g.baende && (!nur || g.id === nur); });
    return l.length && n ? ' Achtung: ' + (l.length > 1 ? 'Diese Register gelten' : l[0].name ? '„' + rundesS(l[0].name) + '“ gilt' : 'Dieses Register gilt') + ' auch für ' + (n === 1 ? 'einen anderen Band, der seine' : n + ' andere Bände, die ihre')
      + (l.some(function (g) { return g.name; }) ? ' Einträge' : ' Bibelstellen') + ' daraus dann ' + (n === 1 ? 'verliert.' : 'verlieren.') : '';
  }
  // „ mit Inhaltsverzeichnis (3 Einträge), Bibelstellenregister (2 Stellen) und Personenregister (5 Einträge)“
  function mitWort(b, ohneIvz) {
    var n = ohneIvz ? 0 : (b.ivz || []).length, g = Register.von(b.id), l = (n ? ['Inhaltsverzeichnis (' + mehrzahl(n, 'Eintrag', 'Einträge') + ')'] : []).concat(g ? ['Bibelstellenregister (' + mehrzahl(g.eintraege.length, 'Stelle', 'Stellen') + ')'] : [],
      Verz.zu(b.id).map(function (v) { return rundesS(v.name) + ' (' + mehrzahl(v.eintraege.length, 'Eintrag', 'Einträge') + ')'; }));
    return l.length > 1 ? l.slice(0, -1).join(', ') + ' und ' + l[l.length - 1] : l.join('');
  }
  // Bleibt ein Register übrig, stört es nicht: Es gehört zu keinem Buch mehr und wird nirgends gezeigt
  function ohneRegister(id) {
    function rest(S, was) { return S.entferne(id).then(function () { return ''; }, function (e) { return '. ' + was + ' nicht gelöscht werden: ' + e.message; }); }
    return rest(Register, 'Sein Bibelstellenregister konnte').then(function (t) { return rest(Verz, 'Seine weiteren Verzeichnisse konnten').then(function (u) { return t + u; }); });
  }
  function loescheBuch() {
    var m = $('aendernMeldung'), id = aend.buch.id, b = Bestand.buecher().find(function (x) { return x.id === id; }), mit = b && mitWort(b);
    if (!b) { m.textContent = 'Dieses Buch gibt es nicht mehr.'; return; }
    var offen = iv && iv.buch.id === id;
    if (offen && (ivzFotos.abbruch || ivSpeichert)) { m.textContent = 'Dieses Buch wird gerade ausgelesen oder gespeichert. Bitte erst abwarten.'; return; }
    if (!confirm('„' + rundesS(b.titel) + '“' + (mit ? ' mit ' + mit : '') + ' wirklich löschen?' + baendeWort(b) + ' Das lässt sich in der App nicht rückgängig machen.')) return;
    aendernSperre(true); m.textContent = 'Wird gelöscht …';
    Bestand.loesche(b).then(function () { return ohneRegister(id); }).then(function (rest) {
      aend = null; m.textContent = '';
      if (offen) { iv = null; ivOffen = null; ivzFotos.leere(); ivzFotos.zeige(); } // angefangenes Verzeichnis gehört zu keinem Buch mehr
      zeigeBestand();
      if (location.hash === '#aendern/' + id) location.replace('#');
      bestaetige('Gelöscht: ' + b.titel + rest);
    }, function (e) {
      if (e.art !== 'konflikt') { m.textContent = 'Nicht bestätigt: ' + e.message; return; }
      return Bestand.lade().then(function () { zeigeBestand(); m.textContent = 'Das Buch wurde inzwischen auf einem anderen Gerät geändert und ist nicht gelöscht. Bitte nachsehen und dann noch einmal löschen.'; }, function () { m.textContent = 'Nicht gelöscht: ' + e.message; });
    }).finally(function () { aendernSperre(false); });
  }
  $('aendernFelder').addEventListener('input', function () { $('aendernMeldung').textContent = ''; aendernGetippt(true); });
  $('bandTeil').addEventListener('input', function (ev) {
    $('aendernMeldung').textContent = ''; $('b_seiten').hidden = !$('b_mit').value;
    if (ev.target === $('b_mit') && $('b_mit').value && !$('b_band').value) $('b_band').value = bandAusTitel({ titel: $('a_titel').value, untertitel: $('a_untertitel').value }) || '';
    aendernGetippt(true);
  });
  $('aendernSpeichern').addEventListener('click', speichereAendern);
  $('aendernVerwerfen').addEventListener('click', function () { var id = aend.buch.id; aend = null; location.replace('#buch/' + id); });
  $('buchLoeschen').addEventListener('click', loescheBuch);
  function kurz(b) {
    return [b.titel, b.autor, b.auflage || (b.auflage_nr ? b.auflage_nr + '. Auflage' : ''), b.jahr, b.standort].filter(Boolean).join(' · ');
  }
  // Rückfrage vor dem Speichern; b = geprüftes neues Buch, d = Ergebnis von findeDubletten
  var frageBuch = null, frageTreffer = [];
  function zeigeDubletten(b, d) {
    frageBuch = b; frageTreffer = d;
    $('dublette').hidden = !d.length; $('speicherKnoepfe').hidden = !!d.length;
    $('dubListe').textContent = '';
    if (!d.length) return;
    var art = d[0].art, gleich = art === 'gleich';
    $('dubTitel').textContent = gleich ? 'Dieses Buch ist schon erfasst' : art === 'auflage' ? 'Andere Auflage?' : 'Gleiche ISBN, anderer Titel';
    $('dubText').textContent = gleich ? 'Titel, Auflage und Jahr stimmen überein. Es wird nicht noch einmal gespeichert. Ist es ein anderer Band, ergänze das im Titel (z. B. „Band 2“).'
      : art === 'auflage' ? 'Im Bestand gibt es dieses Werk schon, aber in einer anderen oder nicht sicher gleichen Ausgabe.'
        : 'Das kann ein Teil desselben Bandes sein (dann „eigenes Buch“) oder eine Auflage mit geändertem Titel.';
    $('dubAuflage').hidden = $('dubEigen').hidden = gleich;
    d.forEach(function (t) {
      var li = document.createElement('li'), p = document.createElement('p'), k;
      p.textContent = kurz(t.buch); li.appendChild(p);
      if (!gleich) {
        k = document.createElement('button'); k.type = 'button'; k.className = 'neben'; k.textContent = 'Dieses überschreiben';
        k.addEventListener('click', function () { ueberschreibe(t.buch); });
        li.appendChild(k);
      }
      $('dubListe').appendChild(li);
    });
    $('dubTitel').focus();
  }
  function ueberschreibe(alt) {
    var n = (alt.ivz || []).length;
    if (!frageBuch || !confirm('„' + alt.titel + '“ durch die neuen Angaben ersetzen?' + (n ? ' Das Inhaltsverzeichnis (' + n + ' Einträge) wird dabei gelöscht, weil die Seitenzahlen zur alten Ausgabe gehören.' : '') + (mitWort(alt, true) ? ' Auch gelöscht: ' + mitWort(alt, true) + '.' + baendeWort(alt) : ''))) return;
    sichere(Object.assign({}, frageBuch, { id: alt.id, werk_id: alt.werk_id || frageBuch.werk_id, erstellt_am: alt.erstellt_am, geaendert_am: alt.geaendert_am, standort: frageBuch.standort || alt.standort || '' }, alt.reihe_id ? { reihe_id: alt.reihe_id } : {}, alt.band ? { band: alt.band } : {}), true);
  }
  $('dubAuflage').addEventListener('click', function () {
    var b = frageBuch, w = frageTreffer[0] && frageTreffer[0].buch.werk_id; if (!b) return;
    // eigene werk_id merken: nach einem Fehler gilt die Zuordnung auch beim nächsten Versuch
    if (w) b.werk_id = entwurf.werk_id = w;
    ablegen('buch');
    sichere(b);
  });
  $('dubEigen').addEventListener('click', function () { if (frageBuch) sichere(frageBuch); });
  $('dubZurueck').addEventListener('click', function () { zeigeDubletten(null, []); $('f_titel').focus(); });
  function sperre(an) {
    speichert = an;
    document.querySelectorAll('#pruefTeil input, #pruefTeil textarea, #pruefTeil button').forEach(function (x) { x.disabled = an; });
  }
  // ---------- Inhaltsverzeichnis: Seiten → Gemini → korrigieren → speichern ----------
  // iv: { buch (Fassung beim Öffnen), gruppen: [{ name, eintraege, letzter, abbruch, untertitel, foto }], neu: ungespeicherte Änderungen,
  // lese: { Foto-Kennung: angefangene Seite, siehe liesSeite } }. Eine Gruppe je Verzeichnisseite.
  // ivBehalten: Fotos unvollständiger Seiten (gruppe.foto), bis die Seite vollständig, angenommen oder gespeichert ist.
  var ivBehalten = [], ivEinzeln = null, ANFRAGEN = 3; // je Seite: einmal lesen, höchstens zweimal nachlesen
  var ivThemaJe = new Map(), ivBild = null, ivGleich = new Set(); // Gruppe, deren Seitenbild offen ist; Einträge, die zweimal gleich gelesen wurden
  var iv = null, ivSpeichert = false, ivOffen = null, ivWarn = new Map(), ivSpringe = -1;
  // Dieselbe Maske nimmt auch das Bibelstellenregister auf (iv.art 'reg'): Ein Eintrag ist dann { titel: „Johannes 3,1-10“, seite: „45, 67f“ }.
  // iv.basis: Zeitangaben des gespeicherten Registers oder null; iv.teil: Teil des Buches, '' = ganzes Buch, '*' = alle Bände, '?' = noch nicht gewählt
  // Weitere Verzeichnisse (iv.art 'verz'): iv.vid = Kennung des gespeicherten oder null, iv.typ = stichwort | person | ort | sonst oder '?' = noch
  // nicht erkannt, iv.name = Überschrift. Ein Eintrag ist { titel, seite, ebene, verweis }.
  var VERZ_ARTEN = { stichwort: 'Stichwortverzeichnis', person: 'Personenverzeichnis', ort: 'Ortsverzeichnis', sonst: 'Verzeichnis' };
  function istReg() { return !!iv && iv.art === 'reg'; }
  function istVerz() { return !!iv && iv.art === 'verz'; }
  function ivName() { return istReg() ? 'Bibelstellenregister' : istVerz() ? iv.name || VERZ_ARTEN[iv.typ] || 'Verzeichnis' : 'Inhaltsverzeichnis'; }
  function ivOrt() { return (istReg() ? 'register/' : istVerz() ? 'verzeichnis/' : 'ivz/') + iv.buch.id + (iv.vid ? '/' + iv.vid : ''); }
  function ivLuecke(s, ziel) { var art = (ziel || iv || {}).art; return art === 'reg' ? registerLuecke(s) : art === 'verz' ? verzLuecke(s) : seitenLuecke(s); }
  function teile(b) { var l = b.ivz || [], ab = teilAnfaenge(l); return ab.length > 1 ? ab.map(function (i) { return l[i].titel; }) : []; }
  function alleEintraege() { return iv.gruppen.reduce(function (a, g) { return a.concat(g.eintraege); }, []); }
  function oeffneIvz(id, art, vid) {
    var vor = ebookVor; ebookVor = null; // Seiten aus einer eBook-Datei, siehe ebookEinlesen
    if (iv && iv.buch.id === id && (iv.art || 'ivz') === art && (iv.vid || null) === (vid || null) && (iv.neu || ivzFotos.fotos.length || ivzFotos.abbruch || ivSpeichert)) return zeigeIvz();
    if (iv && (iv.neu || ivzFotos.fotos.length)) {
      if (ivzFotos.abbruch || ivSpeichert || !confirm('Das ' + ivName() + ' von „' + iv.buch.titel + '“ ist noch nicht gespeichert. Verwerfen?')) { location.replace('#' + ivOrt()); return; }
    }
    iv = null; ivOffen = null; ivzFotos.leere(); ebookVor = vor;
    var b = (Bestand.buecher() || []).find(function (x) { return x.id === id; });
    $('ivzTeil').hidden = !b; $('ivzMeldung').textContent = $('ivzFotoMeldung').textContent = '';
    if (!b) { $('ivzBuch').textContent = Bestand.buecher() ? 'Dieses Buch gibt es nicht mehr.' : 'Bücher werden geladen …'; return; }
    if (art === 'reg') {
      if (!Register.buecher()) { $('ivzTeil').hidden = true; $('ivzBuch').textContent = regFehler ? 'Bibelstellenregister nicht geladen: ' + regFehler + '.' : 'Bibelstellenregister wird geladen …'; return; }
      ladeIvReg(b); nimmEbook(); ivzFotos.zeige(); zeigeIvz(); return;
    }
    if (art === 'verz') {
      if (!Register.buecher() || !Verz.buecher()) { $('ivzTeil').hidden = true; $('ivzBuch').textContent = regFehler || verzFehler ? 'Verzeichnisse nicht geladen: ' + (regFehler || verzFehler) + '.' : 'Verzeichnisse werden geladen …'; return; }
      if (vid && !Verz.von(vid)) { $('ivzTeil').hidden = true; $('ivzBuch').textContent = 'Dieses Verzeichnis gibt es nicht mehr.'; return; }
      ladeIvVerz(b, vid); nimmEbook(); ivzFotos.zeige(); zeigeIvz(); return;
    }
    ladeIvIvz(b); nimmEbook(); ivzFotos.zeige(); zeigeIvz();
  }
  function ladeIvIvz(b) { iv = { buch: b, neu: false, gruppen: (b.ivz || []).length ? [{ name: 'Schon gespeichert', eintraege: JSON.parse(JSON.stringify(b.ivz)) }] : [] }; }
  // neu: Kennung für ein neues Verzeichnis, damit noch einmal Speichern nach einem Abbruch keines doppelt anlegt
  function ladeIvVerz(b, vid) {
    var g = vid && Verz.von(vid);
    iv = { art: 'verz', buch: b, vid: g ? vid : null, id: g ? vid : crypto.randomUUID(), typ: g ? g.art : '?', name: g ? g.name : '', neu: false, basis: g ? { erstellt_am: g.erstellt_am, geaendert_am: g.geaendert_am } : null, teil: g ? (g.baende ? '*' : g.teil || '') : teile(b).length || istBand(b) ? '?' : '',
      gruppen: g ? [{ name: 'Schon gespeichert', eintraege: g.eintraege.map(verzEintrag) }] : [] };
  }
  // Es ist doch das Inhaltsverzeichnis oder ein Bibelstellenregister: dort weitermachen, die Fotos kommen mit
  function wechsle(art) {
    var teil = iv.teil;
    if (art === 'reg') { ladeIvReg(iv.buch); if (iv.teil === '?') iv.teil = teil; } else ladeIvIvz(iv.buch);
    ivOffen = null; location.replace('#' + ivOrt()); ivzFotos.zeige(); zeigeIvz();
  }
  // Ergebnis von Gemini.verzArt übernehmen; im Zweifel entscheidet der Nutzer oben in der Auswahl
  function uebernimmArt(a) {
    var b = iv.buch, da = Register.von(b.id);
    function frag(t) { iv.name = iv.name || (a.art === 'unklar' ? a.name : ''); zeigeIvz(); $('verzTeil').scrollIntoView({ block: 'center' }); throw fehler('wahl', t); }
    if (a.art === 'unklar') frag('Nicht sicher erkannt, was für ein Verzeichnis das ist' + (a.name ? ' („' + a.name + '“)' : '') + '. Bitte oben wählen und dann noch einmal auslesen.');
    if (a.art === 'inhalt') frag('Das sieht nach dem Inhaltsverzeichnis aus. Bitte oben wählen, ob das stimmt.');
    if (a.art === 'bibel' && da) frag('Das sieht nach einem Bibelstellenregister aus, und dieses Buch hat schon eines (' + mehrzahl(da.eintraege.length, 'Stelle', 'Stellen') + '). Zum Ergänzen oben „Bibelstellenregister“ wählen.');
    if (a.art === 'bibel') return wechsle('reg');
    var name = a.name || VERZ_ARTEN[a.art], gleich = Verz.zu(b.id).find(function (g) { return angleichen(g.name) === angleichen(name); });
    if (gleich && !confirm('„' + gleich.name + '“ gibt es bei diesem Buch schon (' + mehrzahl(gleich.eintraege.length, 'Eintrag', 'Einträge') + '). Trotzdem noch eines aufnehmen? Fehlende Seiten bitte in der Buchansicht beim vorhandenen ergänzen.')) frag('Nichts ausgelesen.');
    iv.typ = a.art; iv.name = name; geaendert();
  }
  $('verzArt').addEventListener('change', function () {
    var t = this.value; $('ivzFotoMeldung').textContent = '';
    if (t === 'bibel') return wechsle('reg');
    if (t === 'inhalt') return wechsle('ivz');
    if (!iv.name || iv.name === VERZ_ARTEN[iv.typ]) iv.name = VERZ_ARTEN[t] || '';
    iv.typ = t; geaendert();
  });
  $('verzName').addEventListener('input', function () { iv.name = this.value.replace(/\s+/g, ' ').trim(); iv.neu = true; ablegen('ivz', true); });
  function ladeIvReg(b) {
    var g = Register.von(b.id);
    iv = { art: 'reg', buch: b, neu: false, basis: g ? { erstellt_am: g.erstellt_am, geaendert_am: g.geaendert_am } : null, teil: g ? (g.baende ? '*' : g.teil || '') : teile(b).length || istBand(b) ? '?' : '',
      gruppen: g ? [{ name: 'Schon gespeichert', eintraege: g.eintraege.map(function (e) { return { nr: null, titel: e[0], seite: e[1] || null, ebene: 1 }; }) }] : [] };
  }
  $('regTeilWahl').addEventListener('change', function () { iv.teil = this.value; $('ivzFotoMeldung').textContent = ''; geaendert(); });
  var ivzFotos = fotoTeil('ivz', function (n) { return 'ivz' + n[0].toUpperCase() + n.slice(1); }, 20, function (teil, signal, melde) {
    if (!istVerz() || bandOffen()) return liesSeiten(teil, signal, melde);
    return (iv.typ !== '?' ? Promise.resolve() : Gemini.verzArt(teil.fotos[0].blob, signal, function (t) { melde('Art des Verzeichnisses: ' + t); }).then(uebernimmArt)).then(function () { return liesSeiten(teil, signal, melde); });
  }, function (teil) {
    if (!teil.fotos.length && !teil.abbruch) teil.ebook = null;
    var n = teil.fotos.length;
    $('ivzAuslesen').textContent = n === 1 ? '1 Seite auslesen' : n + ' Seiten auslesen';
    $('ivzFertig').disabled = $('ivzZwischen').disabled = $('verzArt').disabled = !!teil.abbruch || ivSpeichert;
    document.querySelectorAll('#ivzListe .nochmal').forEach(function (k) { k.disabled = !!teil.abbruch; });
  });
  function bandOffen() { return (istReg() || istVerz()) && iv.teil === '?' && istBand(iv.buch); }
  function liesSeiten(teil, signal, melde) {
    var ziel = iv, gesamt = teil.fotos.length;
    // Gemini muss wissen, ob es auf Bandangaben achten soll
    if (bandOffen()) return Promise.reject(fehler('wahl', 'Bitte zuerst oben wählen, wofür die Seitenzahlen gelten.'));
    function weiter(n) {
      if (!teil.fotos.length) return Promise.resolve();
      var f = teil.fotos[0], vorher = alleEintraege(), wo = ivEinzeln === f.id ? '' : 'Seite ' + n + ' von ' + gesamt + ': ';
      return liesSeite(ziel, f, signal, function (t, neu) { melde(wo + t, neu); }).then(function (seite) {
        if (seite.zwei) { // Gegenlesen: nur zum Vergleich merken
          seite.kontrolle.zwei = seite.zwei; ziel.neu = true; teil.entferne(f); teil.anlaeufe = 0; teil.zeige(); zeigeIvz(); ivEinzeln = null; zeigeKopf(seite.kontrolle); return;
        }
        if (seite.gruppe) { // nachgelesener Rest einer schon gezeigten Seite
          if (luecke(seite.gruppe)) behalte(seite.gruppe, f);
          ziel.neu = true; teil.entferne(f); teil.anlaeufe = 0; teil.zeige(); zeigeIvz();
          if (ivEinzeln === f.id) { ivEinzeln = null; return; }
          return weiter(n + 1);
        }
        var l = seite.eintraege, schon = {}; vorher.forEach(function (e) { schon[e.titel + '|' + e.seite] = true; });
        var doppelt = l.filter(function (e) { return schon[e.titel + '|' + e.seite]; }).length;
        ziel.seiten = (ziel.seiten || 0) + 1; ziel.neu = true;
        ziel.gruppen.push({ name: 'Aufnahme ' + ziel.seiten, eintraege: l, letzter: seite.letzter, abbruch: seite.abbruch, untertitel: seite.untertitel, text: SeitenText.get(f.blob) || '', warnung: [doppelt > l.length / 2 ? 'Diese Seite scheint schon da zu sein. Doppelt fotografiert?' : '',
          seite.neues ? 'Auf dieser Seite beginnt danach „' + seite.neues + '“. Das ist hier nicht dabei; bitte als eigenes Verzeichnis aufnehmen, mit dieser Seite als erster.' : ''].filter(Boolean).join(' ') });
        var g = ziel.gruppen[ziel.gruppen.length - 1];
        if (f.geteilt) g.warnung = (g.warnung + ' Diese Seite wurde in zwei Hälften gelesen. Bei mehreren Spalten bitte die Reihenfolge prüfen.').trim();
        if (teil.ebook && f.blob.type !== 'text/plain') { g.bild = f.id; merkeBild(f); } // zum Vergleichen beim Prüfen
        if (luecke(seite)) behalte(g, f);
        teil.entferne(f); teil.anlaeufe = 0; teil.zeige(); zeigeIvz();
        if (seite.neues && teil.fotos.length) throw fehler('wahl', 'Auf der letzten Seite beginnt „' + seite.neues + '“, deshalb hier angehalten. Gehören die übrigen Fotos noch zu „' + ivName() + '“, noch einmal auslesen; sonst entfernen.');
        return weiter(n + 1);
      }, function (x) {
        if (x.art !== 'teilen' || f.geteilt || ivEinzeln === f.id) throw x;
        melde(wo + 'Die Seite wird geteilt', true);
        return halbiere(f).then(function (l) { delete ziel.lese[f.id]; var i = teil.fotos.indexOf(f); teil.entferne(f); teil.fotos.splice.apply(teil.fotos, [i, 0].concat(l)); gesamt++; teil.zeige(); return weiter(n); });
      });
    }
    return weiter(1);
  }
  $('ivzAuslesen').addEventListener('click', function () { ivEinzeln = null; });
  function luecke(s) { return !!ivLuecke(s); }
  function merkeBild(f) { if (!ivBehalten.some(function (x) { return x.id === f.id; })) ivBehalten.push({ id: f.id, blob: f.blob }); }
  function behalte(g, f) { g.foto = f.id; merkeBild(f); }
  // Seite in zwei Hälften teilen, möglichst in einer leeren Zeile nahe der Mitte
  function halbiere(f) {
    function foto(b, t) { if (t) SeitenText.set(b, t); return { id: crypto.randomUUID(), blob: b, url: URL.createObjectURL(b), geteilt: true }; }
    if (f.blob.type === 'text/plain') {
      var z = (SeitenText.get(f.blob) || '').split('\n'), m = Math.ceil(z.length / 2);
      return Promise.resolve([z.slice(0, m), z.slice(m)].map(function (l) { return foto(new Blob([l.join('\n')], { type: 'text/plain' }), l.join('\n')); }));
    }
    return createImageBitmap(f.blob).then(function (b) {
      var c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true }), von = Math.round(b.height * .4), h = Math.round(b.height * .2), beste = -1, y = 0, i, k, s, d;
      c.width = b.width; c.height = h; x.drawImage(b, 0, -von); d = x.getImageData(0, 0, b.width, h).data;
      for (i = 0; i < h; i++) { for (s = 0, k = 0; k < b.width; k += 3) s += d[(i * b.width + k) * 4 + 1]; s -= Math.abs(i - h / 2) * .01; if (s > beste) { beste = s; y = i; } }
      y += von;
      return Promise.all([[0, y], [y, b.height - y]].map(function (t) {
        var e = document.createElement('canvas'); e.width = b.width; e.height = t[1]; e.getContext('2d').drawImage(b, 0, -t[0]);
        return new Promise(function (ja) { e.toBlob(function (n) { ja(foto(n)); }, 'image/jpeg', .9); });
      }));
    });
  }
  // Eine Seite lesen und bei Lücken nachlesen: erst noch einmal ganz, dann nur den fehlenden Rest. Der Zwischenstand liegt in
  // ziel.lese, damit nach einer Unterbrechung nichts doppelt gefragt wird. Ergebnis: { eintraege, letzter, abbruch } oder
  // { gruppe }, wenn der Nutzer eine schon gezeigte Seite nachlesen lässt.
  function liesSeite(ziel, f, signal, melde) {
    ziel.lese = ziel.lese || {};
    var z = ziel.lese[f.id] = ziel.lese[f.id] || { anfragen: 0, beste: null };
    var ko = z.kontrolle && ziel.gruppen.find(function (x) { return x.name === z.kontrolle; });
    var g = z.gruppe && ziel.gruppen.find(function (x) { return x.name === z.gruppe; });
    if (z.gruppe && !g) z = ziel.lese[f.id] = { anfragen: 0, beste: null }; // Gruppe inzwischen gelöscht: neue Seite
    var davor = (g || ko ? ziel.gruppen.slice(0, ziel.gruppen.indexOf(g || ko)) : ziel.gruppen).reduce(function (a, x) { return a.concat(x.eintraege); }, []);
    function luecke(s) { return !!ivLuecke(s, ziel); }
    function nummerFehlt(s) { return pruefeNummern(s.eintraege).some(function (t) { return /^Nach /.test(t); }); }
    function zeileFehlt(s) { return ziel.art !== 'reg' && !!textFehlt(SeitenText.get(f.blob), s.eintraege, [ziel.buch.titel, ziel.name || '']).length; }
    function guete(s) { return (luecke(s) ? 0 : 8) + (zeileFehlt(s) ? 0 : 4) + (untertitelFehlen(s) ? 0 : 2) + (nummerFehlt(s) ? 0 : 1); }
    function fertig() { delete ziel.lese[f.id]; if (ko) return { kontrolle: ko, zwei: z.beste.eintraege }; return g ? { gruppe: g } : z.beste; }
    function schritt() {
      var s = g || z.beste, rest = false, wo = '';
      if (s) {
        if (ko || z.anfragen >= ANFRAGEN || guete(s) === 15) return fertig();
        rest = !!g || z.anfragen > 1;
        if (rest && !luecke(s)) return fertig(); // nur eine Nummer oder Untertitel fehlen, auch beim zweiten Lesen: nur noch warnen
        wo = rest ? 'Es fehlt noch etwas, der Rest wird nachgelesen. ' : 'Unvollständig, wird noch einmal gelesen. ';
      }
      melde(wo + 'Gemini liest', true);
      var bekannt = rest ? davor.concat(s.abbruch && s.eintraege.length > 1 ? s.eintraege.slice(0, -1) : s.eintraege) : davor;
      return Gemini[ziel.art === 'reg' ? 'regSeite' : ziel.art === 'verz' ? 'verzSeite' : 'ivzSeite'](f.blob, bekannt, signal, function (t) { melde(wo + t); }, rest, ziel.art === 'verz' ? ziel.name || VERZ_ARTEN[ziel.typ] : ziel.teil === '*', ziel.teil === '*').then(function (neu) {
        z.anfragen++;
        if (z.beste && !z.beste.neues && neu.neues) z.beste.neues = neu.neues; else if (z.beste && z.beste.neues) neu.neues = z.beste.neues; // einmal gesehen genügt
        // weniger Untertitel als beim ersten Lesen: dann zählt auch die höhere Zahl von dort
        if (!rest && z.beste && mitUntertiteln(neu.eintraege) < mitUntertiteln(z.beste.eintraege)) neu.untertitel = Math.max(neu.untertitel || 0, z.beste.untertitel || 0);
        if (!rest) { if (!z.beste || guete(neu) > guete(z.beste) || (guete(neu) === guete(z.beste) && neu.eintraege.length > z.beste.eintraege.length)) z.beste = neu; }
        else {
          var l = restAnhaengen(s.eintraege, s.abbruch, neu.eintraege, ziel.art === 'reg' ? gleicheStelle : ziel.art === 'verz' ? function (a, b) { return angleichen(a) === angleichen(b); } : null);
          if (l === s.eintraege) z.anfragen = ANFRAGEN; // nichts Neues, weiter fragen bringt nichts
          else { s.eintraege = l; s.letzter = neu.letzter || s.letzter; s.abbruch = neu.abbruch; }
        }
      }, function (x) {
        if (x.art === 'leer' && s) z.anfragen = rest ? ANFRAGEN : z.anfragen + 1;
        else if (x.art === 'kaputt' && ++z.anfragen < ANFRAGEN) return;
        else if (x.art !== 'kaputt' || !s) { if (x.art === 'kaputt') z.anfragen = 0; throw x; }
      }).then(function () { ziel.neu = ziel.neu || !!z.beste; if (ziel.ablegen) ziel.ablegen(); else ablegen('ivz'); return schritt(); });
    }
    return Promise.resolve().then(schritt);
  }
  // Knopf an einer unvollständigen Seite: nur diese, höchstens zwei Anfragen
  function liesNoch(g) {
    var f = ivBehalten.find(function (x) { return x.id === g.foto; });
    if (!f || ivzFotos.abbruch) return;
    g.foto = null; iv.lese = iv.lese || {}; iv.lese[f.id] = { anfragen: 1, beste: null, gruppe: g.name }; ivEinzeln = f.id;
    ivzFotos.fotos.unshift({ id: f.id, blob: f.blob, url: URL.createObjectURL(f.blob) });
    zeigeIvz(); ivzFotos.lies();
  }

  // Knopf an einer Seite mit Bild: unabhängig noch einmal lesen und vergleichen (eine Anfrage)
  function liesGegen(g) {
    var f = ivBehalten.find(function (x) { return x.id === g.bild; });
    if (!f || ivzFotos.abbruch) return;
    iv.lese = iv.lese || {}; iv.lese[f.id] = { anfragen: 0, beste: null, kontrolle: g.name }; ivEinzeln = f.id;
    ivzFotos.fotos.unshift({ id: f.id, blob: f.blob, url: URL.createObjectURL(f.blob) }); ivzFotos.ebook = ivzFotos.ebook || '1';
    zeigeIvz(); ivzFotos.lies();
  }
  // g.eintraege mit g.zwei vergleichen: { gleich: Set, anders: Map Eintrag → Warntext }
  function vergleiche(g) {
    var r = { gleich: new Set(), anders: new Map() }, b = g.zwei.slice(), ab = 0;
    function k(e) { return dichtText((e.nr || '') + ' ' + e.titel); }
    function dazu(e, t) { r.gleich.delete(e); r.anders.set(e, (r.anders.has(e) ? r.anders.get(e) + '. ' : '') + t); }
    function zeig(x) { return '„' + ((x.nr ? x.nr + ' ' : '') + x.titel).slice(0, 90) + '“' + (x.seite ? ' S. ' + x.seite : ''); }
    var paar = g.eintraege.map(function (e) { // erst gleiche Titel der Reihe nach, dann ähnliche an der Stelle
      for (var i = ab; i < b.length; i++) if (k(b[i]) === k(e)) { ab = i + 1; return i; }
      return -1;
    });
    g.eintraege.forEach(function (e, i) {
      if (paar[i] < 0) { var v = i ? paar[i - 1] : -1; if (b[v + 1] && paar.indexOf(v + 1) < 0 && aehnlich(angleichen(e.titel), angleichen(b[v + 1].titel))) paar[i] = v + 1; }
      var x = paar[i] >= 0 && b[paar[i]];
      if (!x) dazu(e, 'Beim zweiten Lesen nicht gefunden');
      else if (k(x) !== k(e) || (x.seite || '') !== (e.seite || '') || (x.verweis || '') !== (e.verweis || '')) dazu(e, 'Beim zweiten Lesen: ' + zeig(x));
      else r.gleich.add(e);
    });
    b.forEach(function (x, i) { if (paar.indexOf(i) >= 0) return; for (var j = i - 1; j >= 0 && paar.indexOf(j) < 0; j--); dazu(g.eintraege[j >= 0 ? paar.indexOf(j) : 0], 'Beim zweiten Lesen steht ' + (j >= 0 ? 'danach' : 'davor') + ' noch: ' + zeig(x)); });
    return r;
  }
  var bildUrl = { id: null, url: '' }; // nur das gerade gezeigte Seitenbild
  // Seitenbild, bei einem Eintrag ungefähr an seiner Stelle
  function seitenBild(g, anteil) {
    var f = g.bild && ivBehalten.find(function (x) { return x.id === g.bild; }); if (!f) return null;
    if (bildUrl.id !== f.id) { if (bildUrl.url) URL.revokeObjectURL(bildUrl.url); bildUrl = { id: f.id, url: URL.createObjectURL(f.blob) }; }
    var d = neu('div', '', 'seitenbild'), i = neu('img'); i.alt = 'Bild der Seite'; d.tabIndex = 0; d.appendChild(i);
    i.addEventListener('load', function () { d.scrollTop = i.height * anteil - d.clientHeight / 2; }); i.src = bildUrl.url; return d;
  }
  function knopf(text, name, tun, klasse) {
    var k = document.createElement('button'); k.type = 'button'; k.textContent = text; if (name) k.setAttribute('aria-label', name);
    if (klasse) k.className = klasse; k.addEventListener('click', tun); return k;
  }
  // Vorschläge für nichtssagende Titel: iv.themen = [{ t: Titel, thema }] in der Reihenfolge der Einträge
  var themenAb = null;
  function themenDatei() { return !!iv && !iv.art && ebooks.find(function (x) { return x.buchId === iv.buch.id && x.e && ebookArt(x) === 'text' && x.datei.slice; }); }
  function themenJe() { // Eintrag → Vorschlag
    var m = new Map(), l = alleEintraege(), ab = 0;
    (iv.themen || []).forEach(function (v) { for (var i = ab; i < l.length; i++) if (l[i].titel === v.t) { m.set(l[i], v); ab = i + 1; return; } });
    return m;
  }
  function holeThemen() {
    var x = themenDatei(), ziel = iv, m = $('ivzMeldung'); if (themenAb) return themenAb.abort(); if (!x) return;
    var l = alleEintraege().filter(function (e) { return e.titel && !/\]\s*$/.test(e.titel); }), ab = themenAb = new AbortController(); m.textContent = 'Textanfänge werden gelesen …'; Wach.an(); zeigeIvz();
    Ebook.proben(x.datei, x.e, l).then(function (t) {
      if (ab.signal.aborted) throw fehler('abbruch', 'Abgebrochen.');
      var mit = l.map(function (e, i) { return { titel: (e.nr ? e.nr + ' ' : '') + e.titel, text: t[i], e: e, t: e.titel }; }).filter(function (y) { return y.text.length > 60; });
      if (!mit.length) throw fehler('leer', 'Zu diesen Einträgen ist in der Datei kein Text zu finden.');
      return Gemini.themen(ziel.buch.titel, mit, ab.signal, function (s) { m.textContent = 'Themen: ' + s + ' …'; }).then(function (v) {
        v.sort(function (a, b) { return a.i - b.i; }); ziel.themen = v.map(function (y) { return { t: mit[y.i].t, thema: y.thema }; }); ziel.neu = true;
        m.textContent = v.length ? '' : 'Kein Vorschlag: Die Titel sagen schon genug, oder der Text gibt nichts Sicheres her.';
      });
    }).catch(function (f) { m.textContent = f && f.message || 'Die Datei lässt sich nicht lesen.'; }).finally(function () { themenAb = null; Wach.aus(); if (iv) { zeigeIvz(); ablegen('ivz'); } });
  }
  function nimmThema(e, v) { e.titel = e.titel + ' [' + v.thema + ']'; }
  $('ivzThemen').addEventListener('click', holeThemen);
  $('themenAlle').addEventListener('click', function () { themenJe().forEach(function (v, e) { nimmThema(e, v); }); iv.themen = null; geaendert(); });
  $('themenKeine').addEventListener('click', function () { iv.themen = null; geaendert(); });
  function geaendert() { iv.neu = true; zeigeIvz(); ablegen('ivz'); }
  // Hinweise je Seite in w ergänzen (Lücken, fehlende Untertitel, Gegenlesen, Vergleich mit dem Dateitext); Ergebnis: zweimal gleich gelesene Einträge
  function seitenWarnungen(ziel, alle, w) {
    ziel.gruppen.forEach(function (g) { var t = ivLuecke(g, ziel), i = alle.indexOf(g.eintraege[g.eintraege.length - 1]); if (t) w[i] = (w[i] ? w[i] + '. ' : '') + t; });
    // Untertitel fehlen: an der ersten Überschrift ohne Unterpunkte zeigen
    ziel.gruppen.forEach(function (g) {
      var t = untertitelFehlen(g), a = g.eintraege, i; if (!t || !a.length) return;
      i = alle.indexOf(a.find(function (e, k) { return e.seite && !(a[k + 1] && a[k + 1].ebene > e.ebene); }) || a[0]);
      w[i] = (w[i] ? w[i] + '. ' : '') + t;
    });
    var gleich = new Set();
    ziel.gruppen.forEach(function (g) {
      if (!g.zwei || !g.eintraege.length) return;
      var v = vergleiche(g); v.gleich.forEach(function (e) { gleich.add(e); });
      v.anders.forEach(function (t, e) { var i = alle.indexOf(e); w[i] = (w[i] ? w[i] + '. ' : '') + t; });
    });
    // Seiten aus einer Datei: Zeile für Zeile mit dem Text vergleichen
    if (ziel.art !== 'reg') ziel.gruppen.forEach(function (g) {
      if (!g.text || !g.eintraege.length) return;
      function dazu(e, t) { var i = alle.indexOf(e); w[i] = (w[i] ? w[i] + '. ' : '') + t; }
      g.eintraege.forEach(function (e) { var t = textFremd(g.text, e); if (t) dazu(e, t); });
      var f = textFehlt(g.text, g.eintraege, [ziel.buch.titel, ziel.name || '']);
      if (f.length) dazu(g.eintraege[g.eintraege.length - 1], 'Im Text dieser Seite steht noch, was hier fehlt: ' + f.slice(0, 5).map(function (z) { return '„' + z.slice(0, 90) + '“'; }).join(', ') + (f.length > 5 ? ' und ' + (f.length - 5) + ' weitere' : ''));
    });
    return gleich;
  }
  function zeigeIvz() {
    if (!iv) return;
    $('ivzTeil').hidden = false; $('ivzBuch').textContent = kurz(iv.buch);
    iv.gruppen.forEach(function (g) { if (g.foto && !luecke(g)) g.foto = null; }); // ergänzt: Foto wird nicht mehr gebraucht
    var reg = istReg(), verz = istVerz(), alle = alleEintraege(), band = (reg || verz) && istBand(iv.buch), w = reg ? pruefeRegister(alle, iv.teil === '*' ? baendeVon(iv.buch) : null) : istVerz() ? pruefeVerz(alle, iv.typ, iv.teil === '*' ? baendeVon(iv.buch) : null) : pruefeIvz(alle), l = $('ivzListe'), n = 0, namen = reg || verz ? teile(iv.buch) : [];
    $('regHinweis').hidden = $('regKorrektur').hidden = !reg; $('ivzHinweis').hidden = reg || verz; $('ivzKorrektur').hidden = reg; $('verzHinweis').hidden = $('verzTeil').hidden = !verz;
    if (verz) {
      $('verzArt').textContent = '';
      (iv.typ === '?' ? [['?', 'Von der ersten Seite erkennen']] : []).concat([['stichwort', 'Stichwörter, Sachen'], ['person', 'Personen, Autoren'], ['ort', 'Orte']], iv.gruppen.length || iv.vid ? [] : [['bibel', 'Bibelstellenregister'], ['inhalt', 'Inhaltsverzeichnis']], [['sonst', 'Anderes Verzeichnis']])
        .forEach(function (o) { $('verzArt').add(new Option(o[1], o[0])); });
      $('verzArt').value = iv.typ; $('verzNameTeil').hidden = iv.typ === '?'; if ($('verzName').value.replace(/\s+/g, ' ').trim() !== iv.name) $('verzName').value = iv.name;
    }
    $('regTeil').hidden = !namen.length && !band && !((reg || verz) && iv.teil); $('regBaende').hidden = !(reg || verz) || iv.teil !== '*';
    if (reg || verz) {
      $('regTeilWahl').textContent = '';
      (iv.teil === '?' ? [['?', 'Bitte wählen …']] : []).concat(band || iv.teil === '*' ? [['*', 'Für alle Bände'], ['', 'Nur für diesen Band']] : [['', 'Für das ganze Buch']], namen.map(function (t) { return [t, rundesS(t)]; }), iv.teil && iv.teil !== '?' && iv.teil !== '*' && namen.indexOf(iv.teil) < 0 ? [[iv.teil, iv.teil]] : []).forEach(function (o) { $('regTeilWahl').add(new Option(o[1], o[0])); });
      $('regTeilWahl').value = iv.teil;
    }
    // Cursor behalten, wenn während des Korrigierens die nächste Seite fertig wird
    var feld = document.activeElement, felder = function () { return Array.from(l.querySelectorAll('input, textarea')); }, nr = felder().indexOf(feld), von = nr >= 0 ? feld.selectionStart : 0, war = l.__offen;
    ivGleich = seitenWarnungen(iv, alle, w);
    ivWarn = new Map(); alle.forEach(function (e, i) { if (w[i]) { ivWarn.set(e, w[i]); n++; } });
    var leer = (reg || verz) && !!iv.basis && !alle.length; // alles gelöscht: nur noch das Register selbst löschen
    $('ivzPruef').hidden = !iv.gruppen.length && !leer; $('ivzFertig').textContent = leer ? (verz ? 'Verzeichnis löschen' : 'Register löschen') : 'Speichern, vollständig'; $('ivzZwischen').hidden = leer;
    $('ivzWarnung').hidden = !n; $('ivzWarnText').textContent = n === 1 ? '1 Stelle bitte prüfen.' : n + ' Stellen bitte prüfen.';
    var tj = ivThemaJe = themenJe(), td = themenDatei(), tn = td ? alle.filter(function (e) { return !/\]\s*$/.test(e.titel); }).length : 0;
    $('ivzThemen').hidden = !themenAb && (!tn || tj.size > 0); $('ivzThemen').textContent = themenAb ? 'Abbrechen' : 'Themen vorschlagen (' + mehrzahl(Math.ceil(tn / Gemini.THEMEN), 'Anfrage', 'Anfragen') + ')';
    $('themenTeil').hidden = !tj.size; $('themenText').textContent = mehrzahl(tj.size, 'Vorschlag', 'Vorschläge') + ' für Titel, die ihr Thema nicht nennen. Sie kommen in [Klammern] dazu, damit die Suche sie findet.';
    l.textContent = '';
    iv.gruppen.forEach(function (g, gi) {
      var kopf = document.createElement('li'), t = document.createElement('strong');
      kopf.className = 'gruppe'; t.textContent = g.name + ' (' + g.eintraege.length + ' Einträge)'; kopf.appendChild(t);
      var kn = document.createElement('span'); kn.className = 'werkzeug';
      if (!reg) kn.appendChild(knopf('◀', g.name + ': alle eine Ebene höher', function () { schiebe(g.eintraege, -1); }));
      if (!reg) kn.appendChild(knopf('▶', g.name + ': alle eine Ebene tiefer', function () { schiebe(g.eintraege, 1); }));
      if (iv.gruppen.length > 1) [['▲', -1, ' nach oben'], ['▼', 1, ' nach unten']].forEach(function (p) {
        var k = knopf(p[0], g.name + p[2], function () { tauscheSeite(g, p[1]); }, 'platz'); k.disabled = !iv.gruppen[gi + p[1]]; kn.appendChild(k);
      });
      kn.appendChild(knopf('Löschen', g.name + ' löschen', function () {
        if (confirm(g.name + ' mit ' + g.eintraege.length + ' Einträgen löschen?')) { iv.gruppen.splice(iv.gruppen.indexOf(g), 1); ivOffen = null; geaendert(); }
      }, 'neben'));
      kopf.appendChild(kn);
      if (g.warnung) { var p = document.createElement('p'); p.className = 'warnung'; p.textContent = g.warnung; kopf.appendChild(p); }
      if (g.bild) {
        var bk = neu('div', '', 'knoepfe'), gk;
        bk.appendChild(knopf(ivBild === g.bild ? 'Seite verbergen' : 'Seite ansehen', g.name + ': Seitenbild', function () { ivBild = ivBild === g.bild ? null : g.bild; zeigeIvz(); }));
        if (!g.zwei) { gk = knopf('Gegenlesen (1 Anfrage)', g.name + ': gegenlesen, eine Anfrage', function () { liesGegen(g); }, 'nochmal'); gk.disabled = !!ivzFotos.abbruch; bk.appendChild(gk); }
        else if (g.eintraege.some(function (e) { return ivWarn.has(e) && /zweiten Lesen/.test(ivWarn.get(e)); })) bk.appendChild(knopf('Unterschiede geprüft', g.name + ': Unterschiede geprüft', function () { g.zwei = null; geaendert(); }));
        kopf.appendChild(bk);
        if (g.zwei) kopf.appendChild(neu('p', 'Gegengelesen: ' + g.eintraege.filter(function (e) { return ivGleich.has(e); }).length + ' von ' + mehrzahl(g.eintraege.length, 'Eintrag', 'Einträgen') + ' zweimal gleich gelesen (grün).', 'klein'));
        if (ivBild === g.bild) { var sb = seitenBild(g, 0); if (sb) kopf.appendChild(sb); }
      }
      if (g.foto) {
        var u = neu('div', '', 'warnung'), uk = neu('div', '', 'knoepfe'), noch = knopf('Rest noch einmal lesen', g.name + ': Rest noch einmal lesen', function () { liesNoch(g); }, 'nochmal');
        u.appendChild(neu('span', 'Diese Seite ist trotz Nachlesen vermutlich unvollständig. Das Foto bleibt solange auf dem Gerät.'));
        noch.disabled = !!ivzFotos.abbruch; uk.appendChild(noch);
        uk.appendChild(knopf('So annehmen', g.name + ' so annehmen', function () { g.foto = null; g.letzter = g.abbruch = ''; g.untertitel = 0; geaendert(); }));
        u.appendChild(uk); kopf.appendChild(u);
      }
      l.appendChild(kopf);
      g.eintraege.forEach(function (e) { l.appendChild(zeile(g, e)); });
    });
    l.__offen = ivOffen;
    if (nr >= 0 && ivOffen && war === ivOffen) { feld = felder()[nr]; feld.focus({ preventScroll: true }); feld.setSelectionRange(von, von); }
  }
  function zeile(g, e) {
    var li = document.createElement('li'), warn = ivWarn.get(e);
    li.className = 'eintrag' + (istReg() ? '' : ' e' + e.ebene) + (warn ? ' pruefen' : ivGleich.has(e) ? ' gleich' : '');
    if (e === ivOffen) { li.appendChild(bearbeiter(g, e)); return li; }
    var k = knopf('', '', function () { ivOffen = e; zeigeIvz(); var x = $('ivzListe').querySelector('textarea'); if (x) x.scrollIntoView({ block: 'center' }); }, 'zeile');
    [['nr', e.nr || ''], ['text', (e.titel || (istReg() ? '(ohne Stelle)' : istVerz() ? '(ohne Stichwort)' : '(ohne Titel)')) + (e.verweis ? ' – ' + e.verweis : '')], ['seite', e.seite || '']].forEach(function (x) { var s = document.createElement('span'); s.className = x[0]; s.textContent = x[1]; k.appendChild(s); });
    li.appendChild(k);
    if (warn) { var p = document.createElement('p'); p.className = 'hinweis'; p.textContent = warn; li.appendChild(p); }
    var v = ivThemaJe.get(e);
    if (v) {
      var vt = neu('p', 'Vorschlag: [' + v.thema + ']', 'klein'), vk = neu('div', '', 'knoepfe vorschlag');
      vk.appendChild(knopf('Übernehmen', 'Vorschlag übernehmen: ' + e.titel, function () { iv.themen.splice(iv.themen.indexOf(v), 1); nimmThema(e, v); geaendert(); }));
      vk.appendChild(knopf('Weglassen', 'Vorschlag weglassen: ' + e.titel, function () { iv.themen.splice(iv.themen.indexOf(v), 1); geaendert(); }));
      li.appendChild(vt); li.appendChild(vk);
    }
    return li;
  }
  function bearbeiter(g, e) {
    var d = document.createElement('div'), i = g.eintraege.indexOf(e); d.className = 'bearbeiten';
    var sb = seitenBild(g, (i + .5) / g.eintraege.length); if (sb) d.appendChild(sb);
    (istReg() ? [['titel', 'Bibelstelle'], ['seite', 'Seiten']] : istVerz() ? [['titel', 'Stichwort'], ['seite', 'Seiten'], ['verweis', 'Verweis (z. B. „siehe Gnade“)']] : [['nr', 'Nr.'], ['titel', 'Titel'], ['seite', 'Seite']]).forEach(function (f) {
      var lab = document.createElement('label'), x = document.createElement(f[0] === 'titel' ? 'textarea' : 'input');
      lab.textContent = f[1]; x.value = e[f[0]] || ''; x.setAttribute('autocomplete', 'off'); if (f[0] === 'titel') x.rows = istReg() ? 1 : istVerz() ? 2 : 3; else x.type = 'text';
      x.addEventListener('input', function () { var t = x.value.replace(/\s+/g, ' ').trim(); e[f[0]] = t || (f[0] === 'titel' ? '' : null); iv.neu = true; ablegen('ivz', true); });
      lab.appendChild(x); d.appendChild(lab);
    });
    if (ivWarn.get(e)) { var p = document.createElement('p'); p.className = 'hinweis'; p.textContent = ivWarn.get(e); d.appendChild(p); }
    var w = document.createElement('div'); w.className = 'knoepfe';
    w.appendChild(knopf('Fertig', '', function () { ivOffen = null; zeigeIvz(); }, 'haupt'));
    if (!istReg()) w.appendChild(knopf('◀', 'Eine Ebene höher', function () { schiebe(mitUnterpunkten(e), -1); }));
    if (!istReg()) w.appendChild(knopf('▶', 'Eine Ebene tiefer', function () { schiebe(mitUnterpunkten(e), 1); }));
    if (i > 0 && !istReg()) w.appendChild(knopf('An vorigen anhängen', '', function () {
      var v = g.eintraege[i - 1]; v.titel = (v.titel + ' ' + (e.nr ? e.nr + ' ' : '') + e.titel).trim(); v.seite = v.seite || e.seite; if (istVerz()) v.verweis = v.verweis || e.verweis;
      g.eintraege.splice(i, 1); ivOffen = v; geaendert();
    }));
    w.appendChild(knopf('Eintrag darunter', '', function () {
      ivOffen = { nr: null, titel: '', seite: null, ebene: e.ebene, ki_schlagworte: [] }; g.eintraege.splice(i + 1, 0, ivOffen); geaendert();
    }));
    if (i > 0) w.appendChild(knopf('Neue Seite ab hier', '', function () { teileSeite(g, e); }));
    w.appendChild(knopf('Löschen', '', function () { if (confirm('Eintrag „' + e.titel + '“ löschen?')) { g.eintraege.splice(i, 1); ivOffen = null; geaendert(); } }, 'neben'));
    d.appendChild(w); return d;
  }
  // Kopf der Seite nach dem Neuzeichnen wieder ins Bild holen, sonst springt eine lange Seite weg
  function zeigeKopf(g) { $('ivzListe').querySelectorAll('.gruppe')[iv.gruppen.indexOf(g)].scrollIntoView({ block: 'center' }); }
  // ganze Seite mit der davor (-1) oder danach (1) tauschen
  function tauscheSeite(g, um) {
    var a = iv.gruppen, i = a.indexOf(g), j = i + um; if (i < 0 || !a[j]) return;
    a[i] = a[j]; a[j] = g; geaendert(); zeigeKopf(g);
  }
  // Seite vor dem Eintrag teilen, damit eine andere dazwischen passt. g bleibt der hintere Teil: Foto, letzte Zeile und ein laufendes
  // Nachlesen gehören zum Ende der Seite. Die Seiten gibt es nur bis zum Speichern.
  function teileSeite(g, e) {
    var i = g.eintraege.indexOf(e), alt = g.name, stamm = alt.replace(/, Teil \d+$/, ''), n = 2; if (i < 1) return;
    while (iv.gruppen.some(function (x) { return x.name === stamm + ', Teil ' + n; })) n++;
    var vorn = { name: alt, eintraege: g.eintraege.slice(0, i), warnung: g.warnung };
    g.eintraege = g.eintraege.slice(i); g.name = stamm + ', Teil ' + n; g.warnung = g.text = ''; vorn.bild = g.bild; g.zwei = null;
    if (g.untertitel) g.untertitel = Math.max(0, g.untertitel - mitUntertiteln(vorn.eintraege));
    Object.keys(iv.lese || {}).forEach(function (k) { if (iv.lese[k].gruppe === alt) iv.lese[k].gruppe = g.name; });
    iv.gruppen.splice(iv.gruppen.indexOf(g), 0, vorn); ivOffen = null; geaendert(); zeigeKopf(g);
  }
  function mitUnterpunkten(e) {
    var a = alleEintraege(), i = a.indexOf(e), j = i + 1;
    while (j < a.length && a[j].ebene > e.ebene) j++;
    return a.slice(i, j);
  }
  // alle zusammen verschieben; geht einer nicht (Ebene 1 bis 7), bleibt alles stehen
  function schiebe(l, um) {
    if (!l.length || l.some(function (e) { return e.ebene + um < 1 || e.ebene + um > 7; })) return;
    l.forEach(function (e) { e.ebene += um; }); geaendert();
  }
  // Bibelstellenregister und weitere Verzeichnisse
  function speichereReg(fertig) {
    var verz = istVerz(), S = verz ? Verz : Register, id = verz ? iv.id : iv.buch.id, name = ivName(), typ = iv.typ, ort = ivOrt(), wort = function (n) { return verz ? mehrzahl(n, 'Eintrag', 'Einträge') : mehrzahl(n, 'Stelle', 'Stellen'); };
    var m = $('ivzMeldung'), l = alleEintraege(), buch = iv.buch, basis = iv.basis, alleBaende = iv.teil === '*', teil = alleBaende ? null : iv.teil || null;
    if (!l.length && !basis) { m.textContent = 'Das ' + (verz ? 'Verzeichnis' : 'Register') + ' ist leer.'; return; }
    if (verz && !iv.name) { m.textContent = 'Bitte oben die Überschrift eintragen.'; $('verzName').focus(); return; }
    if (l.some(function (e) { return !e.titel.trim(); })) { m.textContent = 'Ein Eintrag hat ' + (verz ? 'kein Stichwort' : 'keine Bibelstelle') + '. Bitte ergänzen oder löschen.'; return; }
    if (l.length && teil === '?') { m.textContent = 'Bitte oben wählen, wofür die Seitenzahlen gelten.'; $('regTeilWahl').scrollIntoView({ block: 'center' }); return; }
    if (!l.length && !confirm((verz ? 'Alle Einträge sind gelöscht. „' + name + '“' : 'Alle Stellen sind gelöscht. Das Bibelstellenregister') + ' dieses Buches ganz löschen?' + baendeWort(buch, id))) return;
    if (l.length && fertig && ivzFotos.fotos.length && !confirm('Es sind noch Fotos nicht ausgelesen. Trotzdem als vollständig speichern?')) return;
    var luecken = iv.gruppen.filter(function (g) { return g.foto; }).length, unklar = verz ? 0 : l.filter(function (e) { return !registerStelle(e.titel); }).length;
    if (luecken && !confirm((luecken === 1 ? 'Eine Seite ist' : luecken + ' Seiten sind') + ' vermutlich unvollständig. Trotzdem speichern? Nachlesen geht danach nur mit einem neuen Foto.')) return;
    var ohneBand = alleBaende ? l.filter(function (e) { return e.seite && verteileSeiten(e.seite, baendeVon(buch)).some(function (x) { return !x.buch && !x.band; }); }).length : 0;
    if (ohneBand && !confirm('Bei ' + (verz ? mehrzahl(ohneBand, 'Eintrag', 'Einträgen') : mehrzahl(ohneBand, 'Stelle', 'Stellen')) + ' ist unklar, zu welchem Band die Seiten gehören. Trotzdem speichern?')) return;
    if (unklar && !confirm(mehrzahl(unklar, 'Bibelstelle ist', 'Bibelstellen sind') + ' nicht erkannt. Die Suche findet sie so nicht. Trotzdem speichern?')) return;
    var paare = l.map(verz ? verzPaar : function (e) { return [e.titel, e.seite || null]; });
    function gleich(g) { return g ? JSON.stringify(g.eintraege) === JSON.stringify(paare) && g.vollstaendig === fertig && (g.teil || null) === teil && !!g.baende === alleBaende && (!verz || (g.name === name && g.art === typ)) : !paare.length; }
    function schreibe(b) {
      var x = Object.assign({ id: id }, verz ? { buch_id: buch.id, art: typ, name: name } : {}, b || {}, { teil: teil }, alleBaende ? { baende: true } : {}, { vollstaendig: fertig, eintraege: paare });
      return paare.length ? S.speichere(x) : b ? S.loesche(x) : Promise.resolve();
    }
    ivSpeichert = true; $('ivzTeil').inert = true; ivzFotos.zeige(); m.textContent = 'Wird gespeichert …';
    schreibe(basis).catch(function (e) {
      if (e.art !== 'konflikt') throw e;
      return S.lade().then(function () {
        var g = S.von(id), dies = verz ? '„' + name + '“' : 'Das Bibelstellenregister';
        if (gleich(g)) return;
        if (!confirm(g ? dies + ' wurde inzwischen auf einem anderen Gerät gespeichert (' + wort(g.eintraege.length) + '). Durch dieses hier ersetzen (' + wort(paare.length) + ')?'
          : dies + ' wurde inzwischen auf einem anderen Gerät gelöscht. Dieses hier trotzdem speichern?')) throw fehler('konflikt', 'Auf einem anderen Gerät geändert.');
        return schreibe(g && { erstellt_am: g.erstellt_am, geaendert_am: g.geaendert_am });
      });
    }).then(function () {
      m.textContent = ''; iv = null; ivOffen = null; ivSpringe = -1; if (fertig || !paare.length) ivzFotos.leere();
      if (ivzFotos.fotos.length) { (verz ? ladeIvVerz : ladeIvReg)(Bestand.buecher().find(function (x) { return x.id === buch.id; }) || buch, id); if (location.hash === '#' + ort) location.replace('#' + ivOrt()); zeigeIvz(); m.textContent = 'Zwischengespeichert.'; return; }
      var t = name + (paare.length ? ' gespeichert (' + wort(paare.length) + (fertig ? ').' : ', noch unvollständig).') : ' gelöscht.');
      if (location.hash === '#' + ort) { buchHinweis = t; location.replace('#buch/' + buch.id); } else bestaetige(buch.titel + ': ' + t);
    }, function (e) { m.textContent = 'Nicht bestätigt: ' + e.message + ' Das ' + (verz ? 'Verzeichnis' : 'Register') + ' steht noch hier; noch einmal speichern ist gefahrlos.'; })
      .finally(function () { ivSpeichert = false; $('ivzTeil').inert = false; ivzFotos.zeige(); });
  }
  function speichereIvz(fertig) {
    if (istReg() || istVerz()) return speichereReg(fertig);
    var m = $('ivzMeldung'), l = alleEintraege(), buch = iv.buch;
    if (l.some(function (e) { return !e.titel.trim(); })) { m.textContent = 'Ein Eintrag hat keinen Titel. Bitte ergänzen oder löschen.'; return; }
    if (fertig && !l.length) { m.textContent = 'Das Verzeichnis ist leer.'; return; }
    if (fertig && ivzFotos.fotos.length && !confirm('Es sind noch Fotos nicht ausgelesen. Trotzdem als vollständig speichern?')) return;
    var luecken = iv.gruppen.filter(function (g) { return g.foto; }).length;
    if (luecken && !confirm((luecken === 1 ? 'Eine Seite ist' : luecken + ' Seiten sind') + ' vermutlich unvollständig. Trotzdem speichern? Nachlesen geht danach nur mit einem neuen Foto.')) return;
    var sp = function (an) { ivSpeichert = an; $('ivzTeil').inert = an; ivzFotos.zeige(); };
    var schreibe = function (b) { return Bestand.speichere(Object.assign({}, b, { ivz: l, ivz_vollstaendig: fertig })); };
    sp(true); m.textContent = 'Wird gespeichert …';
    schreibe(buch).catch(function (e) {
      if (e.art !== 'konflikt') throw e;
      // Buch inzwischen geändert: andere Angaben (z. B. Standort) übernehmen, nur bei geändertem Verzeichnis fragen
      return Bestand.lade().then(function (alle) {
        var b = alle.find(function (x) { return x.id === buch.id; });
        if (!b) throw e;
        // App beim Speichern geschlossen, die Änderung kam aber schon an
        if (JSON.stringify(b.ivz) === JSON.stringify(l) && b.ivz_vollstaendig === fertig) return b;
        if (JSON.stringify(b.ivz) !== JSON.stringify(buch.ivz) && !confirm('Das Inhaltsverzeichnis wurde inzwischen auf einem anderen Gerät gespeichert (' + (b.ivz || []).length + ' Einträge). Durch dieses hier ersetzen (' + l.length + ' Einträge)?')) throw fehler('konflikt', 'Nichts gespeichert.');
        return schreibe(b);
      });
    }).then(function () {
      m.textContent = ''; iv = null; ivOffen = null; ivSpringe = -1; if (fertig) ivzFotos.leere();
      var rest = ivzFotos.fotos.length;
      zeigeBestand();
      if (rest) { ivzNachSpeichern(buch.id); m.textContent = 'Zwischengespeichert.'; return; }
      var x = ebooks.find(function (y) { return y.buchId === buch.id; });
      if (x) { ebookErgWeg(x); x.meldung = 'Inhaltsverzeichnis gespeichert (' + l.length + ' Einträge)'; }
      if (location.hash === '#ivz/' + buch.id) location.hash = x ? 'ebooks' : '';
      bestaetige('Inhaltsverzeichnis gespeichert: ' + buch.titel + ' (' + l.length + ' Einträge' + (fertig ? ')' : ', noch unvollständig)'));
    }, function (e) { m.textContent = 'Nicht bestätigt: ' + e.message + ' Das Verzeichnis steht noch hier; noch einmal speichern ist gefahrlos.'; })
      .finally(function () { sp(false); });
  }
  // nach dem Zwischenspeichern mit übrigen Fotos weiterarbeiten
  function ivzNachSpeichern(id) {
    var b = Bestand.buecher().find(function (x) { return x.id === id; });
    iv = { buch: b, neu: false, gruppen: [{ name: 'Schon gespeichert', eintraege: JSON.parse(JSON.stringify(b.ivz)) }] };
    zeigeIvz();
  }
  $('ivzNaechste').addEventListener('click', function () {
    var a = alleEintraege(), n = a.length, i, k;
    for (i = 1; i <= n; i++) { k = (ivSpringe + i) % n; if (k >= 0 && ivWarn.get(a[k])) { ivSpringe = k; ivOffen = a[k]; zeigeIvz(); $('ivzListe').querySelector('.bearbeiten').scrollIntoView({ block: 'center' }); return; } }
  });
  $('ivzFertig').addEventListener('click', function () { speichereIvz(true); });
  $('ivzZwischen').addEventListener('click', function () { speichereIvz(false); });
  $('ivzVerwerfen').addEventListener('click', function () {
    if (!iv || !confirm('Nicht gespeicherte Fotos und Einträge verwerfen?')) return;
    var id = iv.buch.id, art = iv.art || 'ivz', vid = iv.vid; iv.neu = false; ivzFotos.leere(); iv = null; oeffneIvz(id, art, vid); ivzFotos.zeige();
  });
  $('weiterIvz').addEventListener('click', function () { if (iv) location.hash = ivOrt(); });
  $('neuesBuch').addEventListener('click', function () { location.hash = 'erfassen'; });
  $('buchSpeichern').addEventListener('click', speichereBuch);
  $('verwerfen').addEventListener('click', function () { if (confirm('Dieses Buch verwerfen? Die Angaben gehen verloren.')) { entwurf = null; buchFotos.zeige(); } });
  $('felder').addEventListener('input', function () { hinweise(); ablegen('buch', true); });
  window.addEventListener('beforeunload', function (e) { if (speichert || ivSpeichert || aendSpeichert || Listen.offen() || (aend && aend.neu) || (!Ablage.aktiv() && (buchFotos.fotos.length || entwurf || ivzFotos.fotos.length || (iv && iv.neu)))) { e.preventDefault(); e.returnValue = ''; } });
  buchFotos.zeige();

  var zurEinstellung = function () { location.hash = 'einstellungen'; };
  $('zuEinstellungen').addEventListener('click', zurEinstellung);
  $('zuErfassen').addEventListener('click', function () { location.hash = 'erfassen'; });
  // vom Verzeichnis zurück zum Buch, sonst zur Liste
  function zurueck() { var v = /^#(?:ivz|register|verzeichnis|aendern)\/([^\/]+)/.exec(location.hash); location.hash = location.hash === '#ebooks' ? 'erfassen' : v ? 'buch/' + v[1] : herkunft; }
  $('zuSuche').addEventListener('click', function () { sucheY = 0; if (location.hash !== '#suche') location.hash = 'suche'; else window.scrollTo(0, 0); });
  $('zuLeseliste').addEventListener('click', function () { lesY = 0; if (location.hash !== '#leseliste') location.hash = 'leseliste'; else window.scrollTo(0, 0); });
  $('zuBuecher').addEventListener('click', function () { listeY = 0; if (location.hash) location.hash = ''; else window.scrollTo(0, 0); });
  $('zurueckOben').addEventListener('click', zurueck);
  $('jetztEinrichten').addEventListener('click', zurEinstellung);
  $('neuLaden').addEventListener('click', function () { if (Register.buecher() || Verz.buecher()) ladeRegister(true); ladeBestand(true); });
  $('speichern').addEventListener('click', speichere);
  $('patLoeschen').addEventListener('click', function () { loesche('pat', 'PAT aus diesem Browser löschen?'); });
  $('geminiLoeschen').addEventListener('click', function () { loesche('gemini', 'Gemini-Schlüssel aus diesem Browser löschen?'); });
  window.addEventListener('hashchange', zeigeAnsicht);
  window.addEventListener('online', netz);
  window.addEventListener('offline', netz);
  // Nur die Bücherliste ganz oben, nichts eingegeben, angefangen, gefunden oder noch zu speichern. Angefangenes liegt zwar in der
  // Ablage, gewählte eBook-Dateien aber nicht; im Zweifel zeigt erst das nächste Öffnen die neue Version.
  unberuehrt = function () {
    return !$('start').hidden && !$('inhalt').inert && navigator.onLine && window.scrollY <= 0 && $('gespeichert').hidden && $('instAnleitung').hidden
      && !['buchSuche', 'suchText', 'sinnText', 'fAutor', 'fOrt', 'fVon', 'fBis'].some(function (n) { return $(n).value; }) && !sinn && !sinnAb
      && !zustand('buch') && !zustand('ivz') && !ebooks.length && !(aend && aend.neu) && !speichert && !aendSpeichert && !ivSpeichert && !Listen.offen();
  };
  netz(); zeigeAnsicht();
  // bis das Angefangene geladen ist (meist sofort), nichts bedienen, damit nichts überschrieben wird
  $('inhalt').inert = true;
  Ablage.start(function (t) { $('ablageWarnung').textContent = t; $('ablageWarnung').hidden = false; }).then(setzeFort).finally(function () { $('inhalt').inert = false; });
})();

// ---------- Blaue Zeile „Web-App installieren“ ----------
// Wie im Bibelausleger: Bietet der Browser das Installieren an, geht gleich sein Fenster auf, sonst klappt die Anleitung auf. Nur am Handy im Browser.
// Sicher erkennbar ist nur, ob die Seite gerade als App läuft. Android teilt den Speicher mit dem Browser und merkt sich die Installation, das iPhone nicht (dort bleibt die Zeile bis zum ×).
(function () {
  var $ = function (id) { return document.getElementById(id); }, ua = navigator.userAgent, frage = null;
  var ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1), android = /Android/.test(ua);
  function merke(name, wert) { try { schreib(name, wert); } catch (e) { /* Speicher gesperrt */ } }
  if (matchMedia('(display-mode: standalone), (display-mode: minimal-ui)').matches || navigator.standalone === true) { merke('installiert', '1'); return; }
  if (!ios && !android) return;
  function klappe(auf) { $('instAnleitung').hidden = !auf; $('instZu').setAttribute('aria-expanded', String(auf)); }
  function zeige() { $('instZeile').hidden = !!lies('installiert') || !!lies('instAus'); }
  $('instIos').hidden = !ios; $('instAndroid').hidden = ios; zeige();
  // kommt nur, solange nichts installiert ist: nach dem Entfernen der App erscheint die Zeile wieder
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); frage = e; merke('installiert', ''); zeige(); });
  window.addEventListener('appinstalled', function () { frage = null; merke('installiert', '1'); klappe(false); zeige(); });
  $('instZu').addEventListener('click', function () {
    var f = frage; frage = null; // das Fenster des Browsers geht je Ereignis nur einmal auf
    if (!f) { klappe($('instAnleitung').hidden); return; }
    klappe(false);
    try { Promise.resolve(f.prompt()).catch(function () { klappe(true); }); } catch (e) { klappe(true); }
  });
  $('instWeg').addEventListener('click', function () { merke('instAus', '1'); $('instZeile').hidden = true; });
})();

// ---------- Service Worker und neue Version ----------
// Wie in der Rezepte-App ohne Hinweis und Antippen: Der Service Worker übernimmt eine neue Version selbst, spätestens das nächste Öffnen
// zeigt sie. Eine offene Seite lädt sich nur neu, wenn nichts verloren geht (unberuehrt) und seit RUHE nichts getippt oder übertragen wurde.
(function () {
  if (!('serviceWorker' in navigator) || !/^https?:$/.test(location.protocol)) return;
  var sw = navigator.serviceWorker, RUHE = 10000, zuletzt = Date.now(), faellig = false;
  var gesteuert = !!sw.controller; // die allererste Übernahme ist keine neue Version
  ['pointerdown', 'keydown', 'input', 'wheel', 'touchmove', 'scroll'].forEach(function (n) { document.addEventListener(n, function () { zuletzt = Date.now(); }, { passive: true, capture: true }); });
  function frei() { return !Netz.offen && Date.now() - Math.max(zuletzt, Netz.zuletzt) >= RUHE && unberuehrt(); }
  sw.addEventListener('controllerchange', function () {
    if (!gesteuert) { gesteuert = true; return; }
    if (!faellig) { faellig = true; setInterval(function () { if (frei()) location.reload(); }, 2000); }
  });
  sw.register('sw.js').then(function (reg) {
    if (!reg) return; // Service Worker gesperrt
    window.__swReg = reg;
    // lange offene Seite: beim Zurückkehren und jede Stunde nach einer neuen Version sehen
    function suche() { if (!faellig) reg.update().catch(function () {}); }
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') suche(); });
    setInterval(suche, 3600000);
  }).catch(function (e) { console.warn('Service Worker nicht registriert:', e); });
})();
