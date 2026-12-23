// eBook-Dateien ansehen und zum Einlesen vorbereiten (Stufe 12): Art, Titel- und Verzeichnisseiten, Überschriften, mögliche Dubletten.
// Die Datei bleibt auf dem Gerät und wird stückweise gelesen; an Gemini gehen später nur einzelne Seiten (siehe SeitenText in app.js).
'use strict';
var Ebook = (function () {
  var HAEUFIG = {}; 'der die und das ist zu in den nicht des mit von ein er sich the and of to is'.split(' ').forEach(function (w) { HAEUFIG[w] = 1; });
  var PROBEN = 12, VORN = 30, HINTEN = 15, REGISTER = 60, TITEL = 4, BLOCK = 3500;
  var pdfjs = null; // erst laden, wenn das erste PDF kommt (1,8 MB)
  function ladePdfjs() {
    if (!pdfjs) pdfjs = import('./pdf.js').then(function (m) { m.GlobalWorkerOptions.workerSrc = './pdf.worker.js'; return m; }, function () { pdfjs = null; throw new Error('Der PDF-Leser konnte nicht geladen werden (Verbindung?).'); });
    return pdfjs;
  }
  function anteil(t) { // Anteil häufiger Wörter: verlesene Fraktur liegt unter 0,05, lesbarer Text über 0,1
    var w = t.toLowerCase().match(/\p{L}+/gu) || [];
    return w.length ? w.filter(function (x) { return HAEUFIG[x] === 1; }).length / w.length : 0;
  }
  function isbns(t) {
    var l = [], re = /ISBN(?:-1[03])?[^\d]{0,12}(\d[\d\s\u00ad\u2010-\u2015-]{8,18}[\dXx])/g, m, x;
    while ((m = re.exec(t))) { x = isbn13(m[1]); if (x && l.indexOf(x) < 0) l.push(x); }
    return l;
  }
  // Zeilen einer Seite: Textstücke gleicher Höhe zusammenfassen
  function zeilen(stuecke) {
    var l = [];
    stuecke.forEach(function (x) {
      if (!x.str) return;
      var y = x.transform[5], h = Math.abs(x.transform[3]) || x.height || 1, z = l.find(function (k) { return Math.abs(k.y - y) < Math.max(2, h * .4); });
      if (!z) l.push(z = { y: y, h: h, t: [] });
      z.t.push({ x: x.transform[4], s: x.str, b: x.width });
    });
    return l.sort(function (a, b) { return b.y - a.y; }).map(function (z) {
      var ende = null, r = '';
      z.t.sort(function (a, b) { return a.x - b.x; }).forEach(function (s) { if (ende !== null && s.x - ende > z.h * .15 && !/\s$/.test(r)) r += ' '; r += s.s; ende = s.x + s.b; });
      return r.trim();
    }).filter(Boolean);
  }
  var KOPF = /^(inhalt(s?(verzeichni(s|ß|ss)|übersicht|angabe))?|contents|tableofcontents)\W*\d*$/i;
  // seiten: { Nummer: [Zeilen] }; Seiten mit Überschrift „Inhalt“, ihre Fortsetzung oder viele Zeilen mit Seitenzahl am Ende
  function verzeichnisSeiten(seiten) {
    var l = [], vor = 0;
    Object.keys(seiten).map(Number).sort(function (a, b) { return a - b; }).forEach(function (i) {
      var z = seiten[i], ende = z.filter(function (x) { return /\p{L}.*?[\s.…]\s*\d{1,4}$/u.test(x); }).length, q = z.length ? ende / z.length : 0;
      var kopf = z.slice(0, 5).some(function (x) { return KOPF.test(x.replace(/\s+/g, '')); }); // auch gesperrt: „Inhaltsver zeichnis“
      if (kopf || (vor === i - 1 && ende >= 3 && q > .2) || (ende >= 6 && q > .5)) { l.push(i); vor = i; }
    });
    return l;
  }

  // Register am Ende des Buches: Seite mit passender Überschrift und die Seiten danach, solange viele Zeilen mit einer Zahl enden
  var REGKOPF = /^(((stichwort|sach|personen|namen|orts|bibelstellen|schriftstellen|wort)[\p{L}\-, ]{0,30})?(verzeichni(s|ß|ss)|register)|index)$/iu;
  function registerSeiten(seiten, ab) {
    var l = [], g = null;
    Object.keys(seiten).map(Number).filter(function (i) { return i >= ab; }).sort(function (a, b) { return a - b; }).forEach(function (i) {
      var z = seiten[i], kopf = z.slice(0, 5).map(function (x) { return x.replace(/^\d+\s+|\s+\d+$/g, '').trim(); }).find(function (x) { return REGKOPF.test(x); });
      var zahl = z.filter(function (x) { return /\d\s*(ff?)?[.*]?\s*$/.test(x); }).length;
      if (kopf && zahl >= 3 && !(g && g.name === kopf)) l.push(g = { name: kopf, seiten: [i] });
      else if (g && g.seiten[g.seiten.length - 1] === i - 1 && zahl >= 3 && zahl > z.length * .4) g.seiten.push(i);
      else g = null;
    });
    return l;
  }
  function eintrag(titel, ebene) { return { nr: null, titel: titel.replace(/\s+/g, ' ').trim(), seite: null, ebene: Math.min(7, ebene), ki_schlagworte: [] }; }

  // ---------- PDF ----------
  function mitPdf(datei, tu) {
    return ladePdfjs().then(function (P) {
      var bereich = new P.PDFDataRangeTransport(datei.size, null), lauf;
      bereich.requestDataRange = function (a, b) {
        datei.slice(a, b).arrayBuffer().then(function (x) { bereich.onDataRange(a, new Uint8Array(x)); }, function () { lauf.destroy(); });
      };
      lauf = P.getDocument({ range: bereich, rangeChunkSize: 262144, disableAutoFetch: true, disableStream: true, useWasm: false, wasmUrl: './', isEvalSupported: false, verbosity: 0 });
      return lauf.promise.then(tu, function (x) { throw new Error(x && x.name === 'PasswordException' ? 'Die Datei ist mit einem Passwort geschützt.' : 'Das PDF lässt sich nicht öffnen (beschädigt?).'); })
        .finally(function () { return lauf.destroy(); });
    });
  }
  function pdf(datei) {
    return mitPdf(datei, async function (d) {
        var n = d.numPages, vorrat = {}, i, k, proben = [], voll = 0, text = '', e;
        async function seite(i) {
          if (!vorrat[i]) { var s = await d.getPage(i); vorrat[i] = zeilen((await s.getTextContent()).items); s.cleanup(); }
          return vorrat[i];
        }
        for (k = 0; k < PROBEN; k++) { i = 1 + Math.floor(n * k / PROBEN); if (proben.indexOf(i) < 0) proben.push(i); }
        for (k = 0; k < proben.length; k++) { i = (await seite(proben[k])).join(' '); if (i.length > 100) voll++; text += ' ' + i; }
        // Google-Scans haben nur eine Vorseite mit Text, deshalb muss mindestens ein Drittel der Proben Text haben
        e = { seiten: n, ivz: [], art: text.length < 400 && n > 3 || voll < proben.length / 3 ? 'scan' : anteil(text) < .1 ? 'fraktur' : 'text' };
        if (e.art !== 'text') return e;
        var teil = {};
        for (i = 1; i <= n; i++) if (i <= VORN || i > n - HINTEN) teil[i] = await seite(i);
        // Lesezeichen des PDFs: Ersatz, wenn kein Verzeichnis gedruckt ist
        var ziele = await d.getOutline().catch(function () { return null; }); e.eintraege = [];
        (function geh(l, tiefe) { (l || []).forEach(function (o) { if (o.title && o.title.trim()) e.eintraege.push(eintrag(o.title, tiefe)); geh(o.items, tiefe + 1); }); })(ziele, 1);
        if (e.eintraege.length < 3) e.eintraege = [];
        var ende = {}; for (i = Math.max(1, n - REGISTER + 1); i <= n; i++) ende[i] = await seite(i);
        e.verz = registerSeiten(ende, Math.max(VORN, Math.floor(n / 2)));
        var inReg = [].concat.apply([], e.verz.map(function (v) { return v.seiten; })), alle = verzeichnisSeiten(teil).filter(function (i) { return inReg.indexOf(i) < 0; });
        e.ivz = alle.filter(function (i) { return i <= VORN; }); if (!e.ivz.length) e.ivz = alle; // hinten nur, wenn vorn keines steht
        // Titelblatt und Seiten mit den Angaben zur Ausgabe
        e.titel_seiten = [1].concat([2, 3, 4, 5, 6, 7, 8, n - 1, n].filter(function (i, k, l) { return i > 1 && teil[i] && l.indexOf(i) === k && e.ivz.indexOf(i) < 0 && /ISBN|Impressum|Copyright|©|\bAuflage\b|\bVerlag\b/i.test(teil[i].join(' ')); }).slice(0, TITEL - 1));
        for (i = 2; i <= Math.min(3, n) && e.titel_seiten.length < 3; i++) if (e.titel_seiten.indexOf(i) < 0 && e.ivz.indexOf(i) < 0) e.titel_seiten.push(i);
        e.titel_seiten.sort(function (a, b) { return a - b; });
        e.isbns = isbns(Object.keys(teil).map(function (i) { return teil[i].join('\n'); }).join('\n'));
        e.anfang = [1, 2, 3, 4, 5].map(function (i) { return (teil[i] || []).join(' '); }).join(' ').slice(0, 3000);
        return e;
    });
  }
  // Seiten als JPEG samt Text; ergebnis: [{ blob, text }]. Lässt sich eine Seite nicht zeichnen, geht nur ihr Text mit.
  // opt: { kante (Pixel, lange Seite), zeit (ms, danach mit den fertigen Seiten aufhören), signal, melde(fertig) }
  function pdfSeiten(datei, nummern, opt) {
    opt = opt || {}; var beginn = Date.now();
    return mitPdf(datei, async function (d) {
      var aus = [], k, s, v, c, text, blob;
      for (k = 0; k < nummern.length; k++) {
        if (opt.signal && opt.signal.aborted) throw fehler('abbruch', 'Abgebrochen.');
        if (k && opt.zeit && Date.now() - beginn > opt.zeit) break;
        if (opt.melde) opt.melde(k);
        s = await d.getPage(nummern[k]); text = zeilen((await s.getTextContent()).items).join('\n'); v = s.getViewport({ scale: 1 }); v = s.getViewport({ scale: (opt.kante || 1600) / Math.max(v.width, v.height) });
        c = document.createElement('canvas'); c.width = Math.round(v.width); c.height = Math.round(v.height);
        try { await s.render({ canvas: c, viewport: v }).promise; blob = await new Promise(function (ja) { c.toBlob(ja, 'image/jpeg', .85); }); } catch (x) { blob = null; }
        c.width = c.height = 0; s.cleanup();
        aus.push(Object.assign({ nr: nummern[k] }, blob ? { blob: blob, text: text } : textSeite(text)));
      }
      return aus;
    });
  }
  function textSeite(t) { return { blob: new Blob([t], { type: 'text/plain' }), text: t }; }

  // ---------- EPUB (ZIP) ----------
  async function zip(datei) {
    function sicht(a, b) { return datei.slice(a, b).arrayBuffer().then(function (x) { return new DataView(x); }); }
    var ende = Math.max(0, datei.size - 65557), v = await sicht(ende, datei.size), i = v.byteLength - 22, l = {}, n, p, name;
    while (i >= 0 && v.getUint32(i, true) !== 0x06054b50) i--;
    if (i < 0) throw new Error('kein ZIP');
    n = v.getUint16(i + 10, true); p = v.getUint32(i + 16, true); v = await sicht(p, p + v.getUint32(i + 12, true)); p = 0;
    while (n-- > 0) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new Error('kein ZIP');
      name = new TextDecoder().decode(new Uint8Array(v.buffer, p + 46, v.getUint16(p + 28, true)));
      l[name] = { art: v.getUint16(p + 10, true), laenge: v.getUint32(p + 20, true), ort: v.getUint32(p + 42, true) };
      p += 46 + v.getUint16(p + 28, true) + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    }
    return { namen: Object.keys(l), text: async function (name) {
      var x = l[name]; if (!x) return '';
      var k = await sicht(x.ort, x.ort + 30), a = x.ort + 30 + k.getUint16(26, true) + k.getUint16(28, true), b = datei.slice(a, a + x.laenge);
      if (x.art === 8) b = new Response(b.stream().pipeThrough(new DecompressionStream('deflate-raw')));
      else if (x.art !== 0) throw new Error('unbekannte Packart');
      return new TextDecoder().decode(await b.arrayBuffer());
    } };
  }
  function xml(t) { return new DOMParser().parseFromString(t, 'application/xml'); }
  function alle(d, name) { return Array.from(d.getElementsByTagNameNS('*', name)); }
  async function epub(datei) {
    var z, e = { art: 'text', ivz: [], isbns: [] }, opf, d;
    try { z = await zip(datei); opf = z.namen.find(function (n) { return /\.opf$/i.test(n); }); d = opf && xml(await z.text(opf)); } catch (x) { d = null; }
    if (!d || !alle(d, 'metadata').length) throw new Error('Das EPUB lässt sich nicht öffnen (beschädigt?).');
    // Verschleierte Schriften sind kein Kopierschutz
    var schutz = alle(xml(await z.text('META-INF/encryption.xml') || '<x/>'), 'EncryptionMethod').some(function (m) { return !/idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/.test(m.getAttribute('Algorithm') || ''); });
    if (schutz) throw new Error('Das EPUB hat einen Kopierschutz und lässt sich nicht lesen.');
    function wert(n) { return alle(d, n).map(function (x) { return x.textContent.trim(); }).filter(Boolean); }
    e.titel = wert('title')[0] || ''; e.autor = wert('creator').join(', ');
    e.isbns = wert('identifier').map(function (t) { return isbn13(t); }).filter(Boolean);
    var ordner = opf.replace(/[^\/]*$/, ''), ncx = z.namen.find(function (n) { return /\.ncx$/i.test(n); }), nav = alle(d, 'item').find(function (x) { return /\bnav\b/.test(x.getAttribute('properties') || ''); });
    function pfad(basis, href) { var l = []; (basis.replace(/[^\/]*$/, '') + decodeURIComponent(href.split('#')[0])).split('/').forEach(function (t) { if (t === '..') l.pop(); else if (t && t !== '.') l.push(t); }); return l.join('/'); }
    function kind(x, n) { return Array.from(x.children).find(function (k) { return k.localName === n; }); }
    var punkte = [], navDatei = ncx || nav && pfad(ordner, nav.getAttribute('href')), t = navDatei ? await z.text(navDatei) : '';
    if (ncx) alle(xml(t), 'navPoint').forEach(function (p) {
      var tiefe = 1, o = p, l = kind(p, 'navLabel'), c = kind(p, 'content'); while ((o = o.parentElement) && o.localName === 'navPoint') tiefe++;
      if (l && l.textContent.trim()) punkte.push({ datei: pfad(ncx, c && c.getAttribute('src') || ''), e: eintrag(l.textContent, tiefe) });
    });
    else if (nav) { // EPUB 3: verschachtelte Listen; daneben kann es eine Seitenliste geben
      var v = new DOMParser().parseFromString(t, 'text/html'); v = Array.from(v.querySelectorAll('nav')).find(function (n) { return /\btoc\b/.test(n.getAttribute('epub:type') || ''); }) || v;
      v.querySelectorAll('li').forEach(function (li) {
        var a = Array.from(li.children).find(function (k) { return /^(a|span)$/.test(k.localName); }), tiefe = 0, o = li; for (; o && o !== v; o = o.parentElement) if (o.localName === 'li') tiefe++;
        if (a && a.textContent.trim()) punkte.push({ datei: pfad(navDatei, a.getAttribute('href') || ''), e: eintrag(a.textContent, tiefe) });
      });
    }
    // Überschriften im Text, die im Verzeichnis der Datei fehlen (Untertitel), eine Ebene tiefer ergänzen. Nur in Dateien, deren
    // Verzeichnistitel wirklich als Überschrift dasteht, in der Reihenfolge des Textes; sonst ist es ein Titelblatt.
    var gelesen = {}, vorn = '', volltext = '', namen = alle(d, 'itemref').map(function (r) { var i = alle(d, 'item').find(function (x) { return x.getAttribute('id') === r.getAttribute('idref'); }); return i ? pfad(opf, i.getAttribute('href')) : ''; }).filter(Boolean), k, h;
    for (k = 0; k < namen.length; k++) {
      h = new DOMParser().parseFromString(await z.text(namen[k]), 'text/html');
      if (vorn.length < 5000) vorn += '\n' + (h.body ? h.body.textContent : '').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').slice(0, 2500);
      volltext += '\n' + Array.from(h.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,blockquote')).map(function (x) { return (/^h/.test(x.localName) ? '# ' : '') + x.textContent.replace(/\s+/g, ' ').trim(); }).join('\n');
      gelesen[namen[k]] = Array.from(h.querySelectorAll('h1,h2,h3,h4,h5,h6,p')).map(function (x) { return { titel: x.textContent.replace(/\s+/g, ' ').trim(), rang: +x.localName[1] || 7 }; }).filter(function (x) { return x.titel && (x.rang < 7 || (x.titel.length < 120 && /^(predigt)?text(stelle)?\s*:/i.test(x.titel))); }); // „Text: Joh. 1, 19-28“ unter der Überschrift
    }
    e.eintraege = []; e.volltext = volltext;
    function dazu(x) { e.eintraege.push(x); }
    if (punkte.length) while (punkte.length) {
      var q = [punkte.shift()], u = gelesen[q[0].datei] || [], h0 = null; while (punkte.length && punkte[0].datei === q[0].datei) q.push(punkte.shift());
      if (u.some(function (x) { return q.some(function (p) { return angleichen(p.e.titel) === angleichen(x.titel); }); })) u.forEach(function (x) {
        var i = q.findIndex(function (p) { return angleichen(p.e.titel) === angleichen(x.titel); }), tief;
        if (i >= 0) { q.splice(0, i + 1).forEach(function (p) { dazu(p.e); h0 = { ebene: p.e.ebene, rang: x.rang, letzte: p.e.ebene }; }); return; }
        if (!h0) { dazu(eintrag(x.titel, q[0].e.ebene)); return; }
        tief = x.rang === 7 ? h0.letzte + 1 : h0.ebene + Math.max(0, x.rang - h0.rang); if (x.rang < 7) h0.letzte = tief;
        dazu(eintrag(x.titel, tief));
      });
      q.forEach(function (p) { dazu(p.e); });
    }
    else namen.forEach(function (n) { gelesen[n].forEach(function (x) { e.eintraege.push(eintrag(x.titel, x.rang)); }); });
    e.kapitel = e.eintraege.length;
    e.anfang = (e.titel + ' ' + e.autor).trim();
    e.titel_text = ['title', 'creator', 'contributor', 'publisher', 'date', 'language', 'identifier', 'description'].map(function (n) { var w = wert(n).join('; '); return w && n + ': ' + w.slice(0, 500); }).filter(Boolean).join('\n') + '\n\nAnfang des Buches:\n' + vorn.slice(0, 5000);
    return e;
  }

  // ---------- Markdown und Text (auch vom Fraktur-Konverter) ----------
  function sauber(t) { return t.replace(/\[\^[^\]]*\]/g, '').replace(/\\([\\`*_{}\[\]()#+\-.!>])/g, '$1').replace(/(\*\*|__|\*)(\S.*?)\1/g, '$2').trim(); }
  // Anfang ohne Zeichenreste (Stempel, Zierrahmen)
  function vorn(t) { return t.slice(0, 20000).split('\n').map(sauber).filter(function (z) { var b = (z.match(/\p{L}/gu) || []).length; return b > 3 && b > z.replace(/\s/g, '').length * .6; }).join('\n').slice(0, 5000); }
  // Gedrucktes Inhaltsverzeichnis im Text: die dichteste Folge von Absätzen mit Seitenangaben am Anfang, sonst am Ende der Datei
  function textVerzeichnis(t) {
    var ab = t.split(/\n\s*\n/), summe = 0, orte = ab.map(function (a) { var o = summe; summe += a.length + 2; return o; });
    function angaben(a) {
      // „S. 5“ zählt nur, wenn es dicht steht (Verzeichnis, nicht Fließtext) und keine Druckfehlerangabe ist („S. 5, Z. 3“)
      return a.split('\n').reduce(function (n, z) { var s = (z.match(/\bS\. ?\d{1,4}(?!\d)(?!,? ?(Z|Sp)\b)/g) || []).length; return n + (s && s >= z.length / 200 ? s : 0 || (z.length < 200 && /\p{L}.*?([.…]{2,}|[\s.…—])\s*\d{1,4}\.?\s*$/u.test(z) && !/[,:]\s*\d{1,4}\.?\s*$/.test(z) ? 1 : 0)); }, 0);
    }
    function dichteste(von, bis) {
      var beste = null, g = null;
      ab.forEach(function (a, i) {
        if (orte[i] < von || orte[i] > bis) return;
        var n = angaben(a); if (!n) return;
        if (!g || i - g.bis > 6) g = { von: i, bis: i, n: 0, absaetze: 0 };
        g.bis = i; g.n += n; g.absaetze++;
        if (g.n >= 6 && g.absaetze >= (g.bis - g.von + 1) * .3 && (!beste || g.n > beste.n)) beste = g;
      });
      return beste;
    }
    var g = dichteste(0, Math.min(80000, t.length * .4)) || dichteste(Math.max(t.length * .6, t.length - 60000), t.length), l = [], i, von;
    // Ohne eine Überschrift wie „Inhalt“ in der Nähe sind es eher Register oder Quellenangaben
    if (!g || !ab.slice(Math.max(0, g.von - 6), g.bis + 3).some(function (a) { return a.split('\n').some(function (z) { z = z.replace(/[^\p{L}]+/gu, '').replace(/[IVXLC]+$/, ''); return KOPF.test(z); }); })) return [];
    for (von = g.von; von > 0 && g.von - von < 4 && ab[von - 1].length < 120; von--); // Überschriften davor
    for (i = von; i <= g.bis; i++) {
      if (!l.length || l[l.length - 1].length + ab[i].length > BLOCK) l.push('');
      l[l.length - 1] += (l[l.length - 1] ? '\n' : '') + sauber(ab[i]);
    }
    return l;
  }
  function entziffere(b) { try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (x) { return new TextDecoder('windows-1252').decode(b); } }
  async function rein(datei) {
    var t = entziffere(await datei.arrayBuffer());
    if (!t.trim()) throw new Error('Die Datei ist leer.');
    // Anfang und Ende einer umgewandelten Datei können Zeichenreste sein, deshalb Proben aus der ganzen Datei
    var probe = '', k; for (k = 0; k < PROBEN; k++) probe += ' ' + t.substr(Math.floor(t.length * k / PROBEN), 1500);
    if (anteil(probe) < .1) throw new Error('Der Text ist nicht lesbar.');
    var kopf = /^# +(\S.*)$/m.exec(t) || /^#{2,6} +(\S.*)$/m.exec(t);
    var rang = {}, k2 = (t.match(/^#{1,6} +\S.*$/gm) || []).map(function (z) { var m = /^(#+) +(.*)$/.exec(z); return { rang: m[1].length, titel: sauber(m[2]) }; }).filter(function (x) { return /\p{L}/u.test(x.titel) && !KOPF.test(x.titel.replace(/\s+/g, '')); });
    k2.forEach(function (x) { rang[x.rang] = 1; }); rang = Object.keys(rang).map(Number).sort();
    return { art: 'text', ivz: [], bloecke: textVerzeichnis(t), eintraege: k2.map(function (x) { return eintrag(x.titel, rang.indexOf(x.rang) + 1); }), titel_text: vorn(t) + (k2.length ? '\n\nErste Überschriften der Datei:\n' + k2.slice(0, 15).map(function (x) { return x.titel; }).join('\n') : '') + (/ISBN/.test(t.slice(-3000)) ? '\n\nEnde der Datei:\n' + t.slice(-3000) : ''), ueberschrift: kopf ? kopf[1].trim().slice(0, 100) : '', kapitel: (t.match(/^#{1,6} \S/gm) || []).length, isbns: isbns(t.slice(0, 20000) + '\n' + t.slice(-20000)), anfang: t.slice(0, 3000) };
  }

  // Scan: Gemini sieht kleine Bilder der ersten und letzten Seiten durch und sagt, wo Titelblatt, Angaben und Verzeichnisse stehen. Höchstens
  // zwei Anfragen: Die zweite nur, wenn vorn noch kein Verzeichnis kam oder eines am Rand des Angesehenen weitergeht.
  // frage(bilder, nummern) → { fraktur, seiten: [{ seite, art, name }] }. Ergänzt e und setzt e.gesucht.
  async function sucheSeiten(datei, e, frage, signal, melde) {
    var n = e.seiten, V = 14, H = 8, art = {}, fraktur = false;
    function reihe(von, bis) { var l = []; for (; von <= bis; von++) if (von > 0 && von <= n) l.push(von); return l; }
    async function sieh(nummern) {
      nummern = nummern.filter(function (i) { return !art[i]; }); if (!nummern.length) return;
      var l = await pdfSeiten(datei, nummern, { kante: 900, zeit: 60000, signal: signal, melde: function (k) { melde('Seite ' + (k + 1) + ' von ' + nummern.length + ' wird vorbereitet'); } });
      l = l.filter(function (s) { return s.blob.type !== 'text/plain'; }); if (!l.length) throw new Error('Die Seiten dieser Datei lassen sich nicht als Bild zeigen.');
      var a = await frage(l.map(function (s) { return s.blob; }), l.map(function (s) { return s.nr; }));
      l.forEach(function (s) { art[s.nr] = { art: 'sonst', name: '' }; });
      a.seiten.forEach(function (s) { if (art[s.seite] && nummern.indexOf(s.seite) >= 0) art[s.seite] = s; });
      fraktur = fraktur || a.fraktur;
    }
    function mit(x) { return Object.keys(art).map(Number).sort(function (a, b) { return a - b; }).filter(function (i) { return art[i].art === x; }); }
    await sieh(reihe(1, V).concat(reihe(Math.max(V + 1, n - H + 1), n)));
    if (!fraktur) {
      var ivz = mit('inhalt'), mehr = [];
      if (!ivz.length) mehr = reihe(V + 1, V + 16);
      else if (ivz.indexOf(V) >= 0) mehr = reihe(V + 1, V + 8);
      if (art[n - H + 1] && /^(register|inhalt)$/.test(art[n - H + 1].art)) mehr = mehr.concat(reihe(Math.max(V + 1, n - H - 11), n - H));
      if (mehr.length) await sieh(mehr);
    }
    e.gesucht = true; if (fraktur) { e.art = 'fraktur'; return e; }
    e.ivz = mit('inhalt');
    e.titel_seiten = mit('titel').slice(0, 2).concat(mit('impressum').slice(0, 2)).sort(function (a, b) { return a - b; });
    if (!e.titel_seiten.length) e.titel_seiten = reihe(1, 3);
    e.verz = []; // zusammenhängende Seiten; eine neue Überschrift beginnt ein neues Register
    mit('register').forEach(function (i) {
      var g = e.verz[e.verz.length - 1], name = art[i].name;
      if (g && g.seiten[g.seiten.length - 1] === i - 1 && (!name || angleichen(name) === angleichen(g.name))) g.seiten.push(i);
      else e.verz.push({ name: name || 'Verzeichnis', seiten: [i] });
    });
    return e;
  }
  // ---------- Bücher ohne gedrucktes Verzeichnis: Überschriften im Text ----------
  // Gedruckte Seitenzahl = PDF-Seite - versatz; null, wenn die Seiten keine erkennbare Zahl tragen
  function versatz(zeilenJe) {
    var n = {}, alle = 0, beste = null;
    Object.keys(zeilenJe).forEach(function (i) {
      var z = zeilenJe[i]; if (!z.length) return; alle++;
      [z[0], z[z.length - 1]].forEach(function (t) { var m = /^[-–—\s]*(\d{1,4})[-–—\s]*$/.exec(t) || /^(\d{1,4})\s+\S/.exec(t) || /\S\s+(\d{1,4})$/.exec(t); if (m) { var d = i - m[1]; n[d] = (n[d] || 0) + 1; } });
    });
    Object.keys(n).forEach(function (d) { if (beste === null || n[d] > n[beste]) beste = d; });
    return beste !== null && n[beste] >= Math.max(3, alle * .3) ? +beste : null;
  }
  // Zeilen, die Überschriften sein können: größer oder anders gesetzt als der Fließtext, in Großbuchstaben oder mit „Kapitel“ und
  // Ähnlichem. Ergebnis: { eintraege, kandidaten: [{ titel, seite, groesse (zum Fließtext), sicher }], gedruckt (Seitenzahlen aus dem Buch) }
  var KAPITEL = /^(\d{1,3}\.?\s+)?(kapitel|teil|abschnitt|psalm|vorwort|vorrede|einleitung|nachwort|schluss|schluß|anhang|einführung|das \S+ kapitel|(the )?(preface|introduction|conclusion)|\S+ (vorlesung|abendvorlesung|predigt|brief|artikel|lektion|gebot)|(artikel|these|thesis|lektion|brief|vorlesung) [\divxl]+|\d{1,2}\. (januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember)|\d{1,2} jahre)\b/iu;
  function ueberschriften(datei, melde) {
    return mitPdf(datei, async function (d) {
      var n = d.numPages, i, l = [], je = {}, hoehen = {}, schriften = {}, s, t;
      for (i = 1; i <= n; i++) {
        if (melde && i % 10 === 0) melde(i, n);
        s = await d.getPage(i); t = (await s.getTextContent()).items; s.cleanup();
        var z = []; // wie zeilen(), aber mit Höhe und Schrift
        t.forEach(function (x) {
          if (!x.str || !x.str.trim()) return;
          var y = x.transform[5], h = Math.abs(x.transform[3]) || x.height || 1, k = z.find(function (q) { return Math.abs(q.y - y) < Math.max(2, Math.min(h, q.h) * .4); });
          if (!k) z.push(k = { y: y, h: h, t: [], seite: i }); k.t.push({ x: x.transform[4], s: x.str, b: x.width, f: x.fontName, h: h });
        });
        z.sort(function (a, b) { return b.y - a.y; }).forEach(function (k, nr) {
          var ende = null, r = ''; k.t.sort(function (a, b) { return a.x - b.x; }).forEach(function (q) { if (ende !== null && q.x - ende > k.h * .15 && !/\s$/.test(r)) r += ' '; r += q.s; ende = q.x + q.b; });
          k.s = r.replace(/\s+/g, ' ').trim(); k.x = k.t[0].x; k.nr = nr; k.letzte = nr === z.length - 1; k.f = k.t.every(function (q) { return q.f === k.t[0].f; }) ? k.t[0].f : '';
          k.t.forEach(function (q) { var g = Math.round(q.h * 2) / 2; hoehen[g] = (hoehen[g] || 0) + q.s.length; schriften[q.f] = (schriften[q.f] || 0) + q.s.length; });
          // Größte Höhe mit mehr als einem Zeichen: Ein großer Anfangsbuchstabe macht noch keine Überschrift, Kapitälchen schon
          var je1 = {}; k.t.forEach(function (q) { je1[q.h] = (je1[q.h] || 0) + q.s.length; }); k.h = Math.max.apply(null, Object.keys(je1).filter(function (h, i, a) { return a.length === 1 || je1[h] > 1; }).map(Number).concat(Math.min.apply(null, Object.keys(je1).map(Number))));
          delete k.t; l.push(k);
        });
        je[i] = z.map(function (k) { return k.s; });
      }
      function meiste(o) { return Object.keys(o).sort(function (a, b) { return o[b] - o[a]; })[0]; }
      var text = +meiste(hoehen) || 10, schrift = Object.keys(schriften), summe = schrift.reduce(function (s, f) { return s + schriften[f]; }, 0), oft = {}, ver = versatz(je), k = [], vor = null, gesehen = {};
      schrift = schrift.filter(function (f) { return schriften[f] > summe * .15; }); // Schriften des Fließtextes
      function form(t) { return angleichen(t.replace(/\d+/g, '')); }
      l.forEach(function (z) { if (z.nr < 2 || z.letzte) { var f = form(z.s); if (f) oft[f] = (oft[f] || 0) + 1; } }); // Kopf- und Fußzeilen
      l.forEach(function (z) {
        var b = (z.s.match(/\p{L}/gu) || []).length, gross = z.h >= text * 1.12, anders = z.f && schrift.indexOf(z.f) < 0, versal = b > 5 && z.s === z.s.toUpperCase(), wort = KAPITEL.test(z.s);
        // Kopfzeile: gleicher Text auf vielen Seiten. „Artikel 4“ zählt trotzdem, aber nur beim ersten Mal
        var kopf = (z.nr < 2 || z.letzte) && oft[form(z.s)] > Math.max(3, n * .03); if (kopf && wort && !gesehen[z.s]) kopf = false; gesehen[z.s] = true;
        if (b < 2 || z.s.length > 140 || kopf || z.h < text * .85 || !(gross || anders || versal || wort)) { vor = null; return; }
        // mehrzeilige Überschrift: gleiche Größe und Schrift direkt darunter
        if (vor && vor.seite === z.seite && Math.abs(vor.h - z.h) < .6 && vor.f === z.f && vor.y - z.y < z.h * 1.9 && vor.s.length + z.s.length < 200 && !/^(\d+\.|[IVX]+\.)\s/.test(z.s) && (gross || anders)) { vor.s = vor.s.replace(/(\p{Ll})-$/u, '$1') + (/\p{Ll}-$/u.test(vor.s) && /^\p{Ll}/u.test(z.s) ? '' : ' ') + z.s; vor.y = z.y; return; }
        k.push(vor = { s: z.s, seite: z.seite, h: z.h, f: z.f, y: z.y, sicher: gross || versal, wort: wort });
      });
      // Wechselt die Schrift ständig (nachträglich erkannter Text), sagt sie nichts über Überschriften
      if (k.filter(function (z) { return !z.sicher && !z.wort; }).length > n * 5) k = k.filter(function (z) { return z.sicher || z.wort; });
      var stufen = []; k.filter(function (z) { return z.sicher; }).map(function (z) { return z.h; }).sort(function (a, b) { return b - a; }).forEach(function (h) { if (!stufen.length || stufen[stufen.length - 1] - h > text * .08) stufen.push(h); });
      function stufe(h) { return Math.min(4, 1 + Math.max(0, stufen.findIndex(function (x) { return x - h <= text * .08; }))); }
      function nr(i) { return ver === null ? String(i) : i - ver > 0 ? String(i - ver) : null; }
      return { gedruckt: ver !== null, kandidaten: k.map(function (z) { return { titel: z.s, seite: nr(z.seite), groesse: Math.round(z.h / text * 100) / 100, anders: !!z.f && schrift.indexOf(z.f) < 0, sicher: z.sicher }; }),
        eintraege: k.filter(function (z) { return z.sicher; }).map(function (z) { return Object.assign(eintrag(z.s, stufe(z.h)), { seite: nr(z.seite) }); }) };
    });
  }
  // Anfang des Textes unter jedem Eintrag, '' wenn der Titel dort nicht zu finden ist. Damit kann Gemini ein Thema vorschlagen.
  async function proben(datei, e, l) {
    var L = 500;
    function suche(t, titel, worte, ab) { // ab: nur als Zeilenanfang ab dieser Stelle
      var w = String(titel).replace(/\s*\[[^\]]*\]\s*$/, '').match(/[\p{L}\p{N}]+/gu); if (!w || (worte && (w.length <= worte || (worte === 2 && !/^\d|.{6}/.test(w[0] + ' ' + (w[1].length > 5 ? w[1] : '')))))) return -1;
      var re = new RegExp((ab >= 0 ? '^' : '(?<![\\p{L}\\p{N}])') + w.slice(0, worte || 10).join('[^\\p{L}\\p{N}]+') + '(?![\\p{L}\\p{N}])', 'gimu'); re.lastIndex = ab || 0;
      return re.exec(t) ? re.lastIndex : -1;
    }
    function rest(t, i) { return t.slice(i, i + L).replace(/\s+/g, ' ').replace(/^[\s.:,;–—-]+/, '').trim(); }
    if (e.typ === 'pdf') return mitPdf(datei, async function (d) {
      var vorrat = {}, je = {}, aus = [], k, i, p = 0, n = d.numPages;
      async function seite(i) { if (i < 1 || i > n) return []; if (!vorrat[i]) { var s = await d.getPage(i); vorrat[i] = zeilen((await s.getTextContent()).items); s.cleanup(); } return vorrat[i]; }
      for (k = 0; k < 30; k++) { i = 1 + Math.floor(n * k / 30); je[i] = await seite(i); }
      var ver = versatz(je), wahl = {}, je2 = l.filter(function (x) { return parseInt(x.seite, 10) && x.titel.length > 8; }), d2;
      function wo(t, x, ab) { var o = suche(t, (x.nr || '') + ' ' + x.titel, 0, ab), i; for (i = 0; i < 3 && o < 0; i++) o = suche(t, x.titel, [0, 3, 2][i], ab); return o; } // zuletzt nur der Anfang des Titels
      if (ver === null) { // keine Seitenzahlen im Text: Abstand an einigen Titeln ablesen (nicht im Verzeichnis selbst)
        var teil = je2.filter(function (x, i) { return i % Math.max(1, Math.floor(je2.length / 6)) === 0; }).slice(0, 7);
        for (k = 0; k < teil.length; k++) for (d2 = -3; d2 <= 40; d2++) { i = parseInt(teil[k].seite, 10) + d2; if ((e.ivz || []).indexOf(i) < 0 && wo((await seite(i)).join('\n'), teil[k]) >= 0) wahl[d2] = (wahl[d2] || 0) + 1; }
        ver = +(Object.keys(wahl).sort(function (a, b) { return wahl[b] - wahl[a] || Math.abs(a) - Math.abs(b); })[0] || 0);
      }
      for (k = 0; k < l.length; k++) {
        var z = parseInt(l[k].seite, 10); if (z) p = z + ver;
        var t = p ? (await seite(p)).concat(await seite(p + 1)).join('\n') : '', ort = p ? wo(t, l[k]) : -1;
        aus.push(ort < 0 ? '' : rest(t, ort));
      }
      if (aus.filter(Boolean).length < l.length / 2) { // Seitenzahlen passen nicht (neu umbrochen): der Reihe nach im ganzen Text
        var ganz = '', ab = 0, neu; for (i = 1; i <= n; i++) if ((e.ivz || []).indexOf(i) < 0) ganz += (await seite(i)).join('\n') + '\n';
        neu = l.map(function (x) { var o = wo(ganz, x, ab); if (o < 0) return ''; ab = o; return rest(ganz, o); });
        if (neu.filter(Boolean).length > aus.filter(Boolean).length) aus = neu;
      }
      return aus;
    });
    // Überschriften stehen im Text als eigene Zeile mit #
    var text = e.typ === 'epub' ? e.volltext || (await pruefe(datei)).volltext : entziffere(await datei.arrayBuffer()), ab = 0;
    return l.map(function (x) {
      var re = /^#{1,6} +(.*)$/gm, m, ziel = angleichen((x.nr || '') + ' ' + x.titel.replace(/\s*\[[^\]]*\]\s*$/, '')); re.lastIndex = ab;
      while ((m = re.exec(text))) if (angleichen(sauber(m[1])) === ziel) { ab = re.lastIndex; return rest(sauber(text.slice(ab, ab + L * 2).replace(/^#+ +/gm, '')), 0); }
      return '';
    });
  }
  // Ganze Seiten eines Scans in Gruppen von GRUPPE; tu(blobs, nummern) → Promise
  var GRUPPE = 24;
  async function scanGruppe(datei, e, ab, signal, melde) {
    var l = [], i; for (i = ab; i <= e.seiten && l.length < GRUPPE; i++) l.push(i);
    var s = await pdfSeiten(datei, l, { kante: 1000, signal: signal, melde: function (k) { melde('Seite ' + (ab + k) + ' von ' + e.seiten + ' wird vorbereitet'); } });
    return s.filter(function (x) { return x.blob.type !== 'text/plain'; });
  }
  // Seiten zum Einlesen: was = 'titel' | 'ivz' | Nummer in e.verz
  function seiten(datei, e, was) {
    if (e.typ === 'pdf') return pdfSeiten(datei, was === 'titel' ? e.titel_seiten : was === 'ivz' ? e.ivz : e.verz[was].seiten);
    return Promise.resolve(was === 'titel' ? [textSeite(e.titel_text)] : (e.bloecke || []).map(textSeite));
  }
  // Ergebnis: { typ, art (text | scan | fraktur), seiten, ivz: [Seiten], kapitel, isbns, titel, autor, anfang }
  function pruefe(datei) {
    var m = /\.(pdf|epub|md|txt)$/i.exec(datei.name), typ = m ? m[1].toLowerCase() : '';
    if (!typ) return Promise.reject(new Error('Nur PDF, EPUB, Markdown und TXT.'));
    return (typ === 'pdf' ? pdf : typ === 'epub' ? epub : rein)(datei).then(function (e) { e.typ = typ; return e; });
  }
  // Schätzung: Titelblatt und Impressum eine Anfrage, dazu eine je Verzeichnisseite; Überschriften aus der Datei kosten nichts
  function anfragen(e) { return e.art === 'fraktur' ? 0 : e.art === 'scan' && !e.gesucht ? 3 : 1 + (e.ivz.length || (e.bloecke || []).length); }
  // Schon im Bestand? Nur Hinweise, entschieden wird nach dem Lesen. Sicherstes zuerst: Dateiname, ISBN, Titel
  function dubletten(name, e, buecher) {
    var anfang = ' ' + angleichen(e.anfang) + ' ', datei = /^gesamt\.(md|txt)$/i.test(name) ? '' : name.normalize('NFC');
    return buecher.map(function (b) {
      var t = angleichen(b.titel), a = angleichen(b.autor).split(' ').pop(), n = String(b.notiz || '').normalize('NFC'), i = isbn13(b.isbn), p = datei ? n.indexOf(datei) : -1;
      var grund = p >= 0 && /(^|\/|: )$/.test(n.slice(0, p)) && !/^[\p{L}\p{N}]/u.test(n.slice(p + datei.length)) ? 'gleiche Datei' : i && (e.isbns || []).indexOf(i) >= 0 ? 'gleiche ISBN'
        : t.length > 7 && anfang.indexOf(' ' + t + ' ') >= 0 && (t.split(' ').length > 2 || (a && anfang.indexOf(' ' + a + ' ') >= 0)) ? 'gleicher Titel' : '';
      return grund && { buch: b, grund: grund };
    }).filter(Boolean).sort(function (x, y) { var o = ['gleiche Datei', 'gleiche ISBN', 'gleicher Titel']; return o.indexOf(x.grund) - o.indexOf(y.grund); });
  }
  return { pruefe: pruefe, seiten: seiten, suche: sucheSeiten, ueberschriften: ueberschriften, proben: proben, scanGruppe: scanGruppe, GRUPPE: GRUPPE, anfragen: anfragen, dubletten: dubletten };
})();
window.__ebook = Ebook; // für die Browser-Tests
