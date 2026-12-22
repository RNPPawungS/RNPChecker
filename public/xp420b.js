// Sends label jobs to an Xprinter XP-420B from the browser, in the same way as the xp420b project: Bluetooth SPP through Web Serial
// (9600, 2048 bytes at a time) or Bluetooth LE. The server makes the job (src/tspl.js). Markup and texts: views/_printer.ejs.
// Chrome / Edge only, and only on https.
var XP420B = (function () {
  'use strict';
  var L = window.XPL, $ = function (id) { return document.getElementById(id); };
  var SV = ['49535343-fe7d-4ae5-8fa9-9fafd205e455', 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', '6e400001-b5a3-f393-e0a9-e50e24dcca9e', 0xff00, 0x18f0, 0xfff0, 0xffe0, 0xffe5, 0xae30, 0xfee7];
  var CH = '49535343-8841-43f4-a8d4-ecbe34729bb3';
  var FIELDS = ['w', 'h', 'gap', 'den', 'spd', 'ox', 'oy', 'ble'];
  var link = null, queue = Promise.resolve(), waiting = 0;
  var store = {
    get: function (k) { try { return JSON.parse(localStorage.getItem('xp_' + k)); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem('xp_' + k, JSON.stringify(v)); } catch (e) {} },
  };

  // ---- status line ----
  function say(text, cls, retry) {
    $('xpMsg').className = 'xpmsg ' + (cls || ''); $('xpMsg').textContent = text;
    if (!retry) return;
    var b = document.createElement('button'); b.type = 'button'; b.className = 'btn sm'; b.textContent = L.again;
    b.onclick = function () { print(retry); }; $('xpMsg').append(' ', b);
    retry.forEach(function (l) { var a = document.createElement('a'); a.href = '/waybill/label/' + l.id + '.pdf'; a.target = '_blank'; a.textContent = 'PDF ' + l.waybill_no; $('xpMsg').append(' ', a); });
  }
  function drawLink() { $('xpDot').className = 'xpdot' + (link ? ' on' : ''); $('xpName').textContent = link ? L.connected + ' ' + link.name : L.none; }

  // ---- connection ----
  async function drop() { var l = link; link = null; drawLink(); if (l) { try { await l.close(); } catch (e) {} } }
  function lost(l) { if (link === l) { link = null; drawLink(); } }
  async function serial(choose) {
    if (!navigator.serial) throw Error(L.browser);
    var known = await navigator.serial.getPorts();
    var port = !choose && known.length === 1 ? known[0] : await navigator.serial.requestPort();
    await drop();
    await port.open({ baudRate: 9600, bufferSize: 4096 });
    for (var i = 0; i < known.length; i++) if (known[i] !== port && known[i].forget) await known[i].forget(); // one printer is remembered
    var l = {
      name: 'Bluetooth SPP', size: 2048,
      write: async function (b) { var w = port.writable.getWriter(); try { await w.write(b); } finally { w.releaseLock(); } },
      close: function () { return port.close(); },
    };
    port.addEventListener('disconnect', function () { lost(l); });
    return l;
  }
  async function ble() {
    if (!navigator.bluetooth) throw Error(L.browser);
    var dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SV });
    await drop();
    var gatt = await dev.gatt.connect(), found = [];
    try {
      for (var s of await gatt.getPrimaryServices()) for (var c of await s.getCharacteristics()) if (c.properties.write || c.properties.writeWithoutResponse) found.push(c);
    } catch (e) {}
    var ch = found.find(function (c) { return c.uuid === CH; }) || found[0];
    if (!ch) { gatt.disconnect(); throw Error(L.noChannel); }
    var l = {
      name: dev.name || 'BLE', size: 180, paced: true,
      write: function (b) { return ch.properties.write ? ch.writeValueWithResponse(b) : ch.writeValueWithoutResponse(b); },
      close: async function () { gatt.disconnect(); },
    };
    dev.addEventListener('gattserverdisconnected', function () { lost(l); }, { once: true });
    return l;
  }
  async function connect(kind, choose) {
    link = kind === 'ble' ? await ble() : await serial(choose);
    store.set('kind', kind); drawLink();
  }

  // ---- print ----
  function settings() { return new URLSearchParams(FIELDS.map(function (k) { return [k, $('xp_' + k).value]; })); }
  async function job(name) {
    var r = await fetch('/waybill/label/' + name + '.tspl?' + settings(), { credentials: 'same-origin' });
    if (!r.ok || !/octet-stream/.test(r.headers.get('content-type'))) { var e = await r.json().catch(function () { return {}; }); throw Error(e.error || L.offline); }
    return new Uint8Array(await r.arrayBuffer());
  }
  // Bluetooth LE has no flow control up to the printer: data sent faster than it can take is lost without an error, and a label with
  // missing bytes never prints. So BLE sends at most xp_ble KB a second (SPP waits for the printer by itself).
  async function write(bytes) {
    var l = link, gap = l && l.paced ? l.size / Math.min(20, Math.max(1, parseFloat($('xp_ble').value) || 4)) : 0; // ms for one piece
    try {
      for (var i = 0; i < bytes.length; i += l.size) {
        if (link !== l) throw Error(L.none);
        var next = Date.now() + gap;
        await l.write(bytes.slice(i, i + l.size)); say(L.sending + ' ' + Math.min(100, Math.round((i + l.size) / bytes.length * 100)) + '%', 'wait');
        if (gap) await new Promise(function (ok) { setTimeout(ok, Math.max(0, next - Date.now())); });
      }
    } catch (e) { await drop(); throw e; } // a job cut in the middle: connect again before the next one
  }
  /** jobs one after another; a label is named in every message, so that a failed one can be printed again. */
  function run(names, done, retry) {
    // asked for right away: the browser only shows its list of printers just after a key or click
    var ready = link || waiting ? Promise.resolve() : connect(store.get('kind') || 'spp', false);
    ready.catch(function () {});
    waiting++;
    queue = queue.then(async function () {
      var left = names.slice();
      try {
        say(L.sending, 'wait'); await ready;
        if (!link) throw Error(L.none);
        while (left.length) { await write(await job(left[0])); left.shift(); }
        say(done, 'ok');
      } catch (e) {
        console.error(e);
        say(L.failed + ' ' + (e.name === 'NotFoundError' ? L.noChoice : e.message), 'bad', retry && retry.filter(function (l) { return left.indexOf(l.id) >= 0; }));
      } finally { waiting--; }
    });
    return queue;
  }
  function print(labels) {
    return run(labels.map(function (l) { return l.id; }), L.done + ' ' + labels.map(function (l) { return l.box_no + ' / ' + l.waybill_no; }).join(', '), labels);
  }

  // leaving the page cuts the job, and the printer then waits for the rest of the picture
  window.addEventListener('beforeunload', function (e) { if (waiting) { e.preventDefault(); e.returnValue = ''; } });

  // ---- "print the label?" ----
  var open = null;
  /**
   * labels = [{ id, box_no, waybill_no }]; after(scan): the question was answered, or scan was scanned while it was open.
   * typed: what is in the scan field already (a scan that had begun when the question opened).
   */
  function ask(labels, after, typed) {
    if (open) open();
    var dlg = $('xpAsk'), buf = typed || '', at = Date.now(), last = at;
    $('xpList').replaceChildren.apply($('xpList'), labels.map(function (l) {
      var row = document.createElement('label'), c = document.createElement('input'), s = document.createElement('span');
      c.type = 'checkbox'; c.checked = true; c.value = l.id; c.hidden = labels.length === 1;
      s.textContent = 'Box No. ' + l.box_no + ' · Waybill No. ' + l.waybill_no; row.append(c, s); return row;
    }));
    function end(scan, yes) {
      var picked = labels.filter(function (l) { return $('xpList').querySelector('input[value="' + l.id + '"]').checked; });
      off(); if (yes && picked.length) print(picked); after(scan);
    }
    function off() { open = null; dlg.removeEventListener('keydown', key, true); dlg.oncancel = $('xpYes').onclick = $('xpNo').onclick = null; if (dlg.open) dlg.close(); }
    // a barcode scanner types the number and Enter: that is a new check, never a "yes"
    function key(e) {
      var now = Date.now();
      if (e.key === 'Enter') {
        if (buf.length > 2 && now - last < 1000) { e.preventDefault(); end(buf, false); } else if (now - at < 300 || e.repeat) e.preventDefault();
        else if (e.target.type === 'checkbox') { e.preventDefault(); end('', true); }
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); $(document.activeElement === $('xpYes') ? 'xpNo' : 'xpYes').focus(); return; }
      if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
      if (now - last > 1000) buf = '';
      if (e.key === ' ' && !buf) return; // the space bar presses the button
      e.preventDefault(); buf += e.key; last = now;
    }
    open = off;
    $('xpYes').onclick = function () { end('', true); };
    $('xpNo').onclick = function () { end('', false); };
    dlg.oncancel = function (e) { e.preventDefault(); end('', false); };
    dlg.addEventListener('keydown', key, true);
    dlg.showModal(); $('xpYes').focus();
  }

  // ---- printer bar ----
  var saved = store.get('set') || {};
  FIELDS.forEach(function (k) { if (saved[k] != null) $('xp_' + k).value = saved[k]; });
  $('xpSet').addEventListener('change', function () { var o = {}; FIELDS.forEach(function (k) { o[k] = $('xp_' + k).value; }); store.set('set', o); });
  function button(kind) { return function () { say(''); connect(kind, true).catch(function (e) { if (e.name !== 'NotFoundError') say(L.failed + ' ' + e.message, 'bad'); }); }; }
  $('xpSpp').onclick = button('spp'); $('xpBle').onclick = button('ble');
  $('xpTest').onclick = function () { run(['test'], L.done); };
  if (!navigator.serial) $('xpSpp').disabled = true;
  if (!navigator.bluetooth) $('xpBle').disabled = true;
  if (!navigator.serial && !navigator.bluetooth) say(L.browser, 'bad');
  drawLink();
  return { ask: ask, print: print };
})();
