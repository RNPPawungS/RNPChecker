// Sends label jobs to an Xprinter XP-420B from the browser, in the same way as the xp420b project: Bluetooth SPP through Web Serial
// (9600, 2048 bytes at a time) or Bluetooth LE. The server makes the job (src/tspl.js). Markup and texts: views/_printer.ejs.
// Chrome / Edge only, and only on https.
var XP420B = (function () {
  'use strict';
  var L = window.XPL, $ = function (id) { return document.getElementById(id); };
  var SV = ['49535343-fe7d-4ae5-8fa9-9fafd205e455', 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', '6e400001-b5a3-f393-e0a9-e50e24dcca9e', 0xff00, 0x18f0, 0xfff0, 0xffe0, 0xffe5, 0xae30, 0xfee7];
  var CH = '49535343-8841-43f4-a8d4-ecbe34729bb3';
  var FIELDS = ['w', 'h', 'gap', 'den', 'spd', 'ox', 'oy', 'ble', 'spp', 'off'];
  var target = null, picking = null, link = null, queue = Promise.resolve(), waiting = 0, printingUntil = 0, idle = null, asking = null;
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
  function drawLink() {
    $('xpDot').className = 'xpdot' + (link ? ' on' : target ? ' ready' : '');
    $('xpOff').hidden = !link;
    $('xpName').textContent = link ? L.connected + ' ' + target.name : target ? L.ready + ' ' + target.name : L.none;
  }

  // ---- what was done and how long it took, to find out where a print stops ----
  var stepAt = 0;
  function step(text) {
    var now = Date.now(), i = $('xpInfo');
    i.textContent += (i.textContent ? ' · ' : target.kind.toUpperCase() + ' · ') + text + ' (' + ((now - stepAt) / 1000).toFixed(1) + 's)'; stepAt = now;
  }

  // ---- printer: chosen once; stays connected, or disconnects xp_off seconds after a print so that other computers can use it ----
  // target = { kind, name, open() } the chosen printer; link = { size, rate, write(), close(), lost } the open connection
  function wait(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }
  function within(ms, p) { return Promise.race([p, wait(ms).then(function () { throw Error(L.noAnswer); })]); }

  // Any serial port can be in the browser's list, not only the printer: say what was chosen
  function portName(port) {
    var i = port.getInfo ? port.getInfo() : {};
    if (i.bluetoothServiceClassId) return 'Bluetooth SPP';
    if (i.usbVendorId) return 'USB ' + i.usbVendorId.toString(16).padStart(4, '0') + ':' + (i.usbProductId || 0).toString(16).padStart(4, '0');
    return L.otherPort;
  }
  function serialTarget(port) {
    return { kind: 'spp', name: portName(port), open: async function () {
      // connecting can hang without an answer, so every step has a time limit
      try { await within(15000, port.open({ baudRate: 9600, bufferSize: 4096 })); } catch (e) { if (!port.writable) throw e; } // open already: use it
      // kept reading while connected: the answers to status(), and the only sign that a Bluetooth link was lost
      var reader = null, heard = null;
      var l = {
        size: 512, rate: 'spp',
        // TSPL <ESC>!? : the printer answers with one byte, also without paper; null = no answer
        status: async function (ms) {
          var got = new Promise(function (ok) { heard = ok; });
          await l.write(new Uint8Array([27, 33, 63]));
          return Promise.race([got, wait(ms || 3000).then(function () { return null; })]);
        },
        write: async function (b) { var w = port.writable.getWriter(); try { await within(60000, w.write(b)); } finally { w.releaseLock(); } },
        close: async function () { l.closed = true; if (reader) reader.cancel().catch(function () {}); await within(10000, port.close()); }, // only after the label is out: throws away what is still waiting
      };
      l.cut = l.close;
      port.addEventListener('disconnect', function () { l.lost = true; }, { once: true });
      (async function () {
        try {
          reader = port.readable.getReader();
          for (var r; !(r = await reader.read()).done;) if (heard && r.value.length) heard(r.value[r.value.length - 1]);
        } catch (e) { if (!l.closed) { console.error(e); l.lost = true; } } finally { if (reader) reader.releaseLock(); }
      })();
      return l;
    } };
  }
  function bleTarget(dev) {
    async function connect() {
      try { return await within(10000, dev.gatt.connect()); } catch (e) {
        dev.gatt.disconnect();
        if (!dev.watchAdvertisements) throw e;
        // remembered from an earlier visit: the browser must see the printer once before it can connect
        var stop = new AbortController();
        try {
          await within(8000, new Promise(function (ok, no) { dev.addEventListener('advertisementreceived', ok, { once: true }); dev.watchAdvertisements({ signal: stop.signal }).catch(no); }));
        } finally { stop.abort(); }
        return within(10000, dev.gatt.connect());
      }
    }
    return { kind: 'ble', name: dev.name || 'BLE', id: dev.id, open: async function () {
      var gatt = await connect(), found = [];
      try {
        for (var s of await gatt.getPrimaryServices()) for (var c of await s.getCharacteristics()) if (c.properties.write || c.properties.writeWithoutResponse) found.push(c);
      } catch (e) {}
      var ch = found.find(function (c) { return c.uuid === CH; }) || found[0];
      if (!ch) { gatt.disconnect(); throw Error(L.noChannel); }
      var l = {
        size: 180, rate: 'ble',
        write: function (b) { return ch.properties.write ? ch.writeValueWithResponse(b) : ch.writeValueWithoutResponse(b); },
        close: async function () { gatt.disconnect(); },
        cut: async function () { gatt.disconnect(); },
      };
      dev.addEventListener('gattserverdisconnected', function () { l.lost = true; }, { once: true });
      return l;
    } };
  }

  /** The printer used before, without asking; null when the browser does not remember it (BLE: only with a Chrome flag). */
  async function remembered(kind) {
    if (kind === 'ble') {
      if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return null;
      var dev = (await navigator.bluetooth.getDevices()).find(function (d) { return d.id === store.get('ble'); });
      return dev ? bleTarget(dev) : null;
    }
    var ports = navigator.serial ? await navigator.serial.getPorts() : [];
    return ports.length === 1 ? serialTarget(ports[0]) : null;
  }
  /** The browser's own list of printers: only just after a key or click. */
  async function choose(kind) {
    if (kind === 'ble') {
      if (!navigator.bluetooth) throw Error(L.browser);
      var dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SV });
      store.set('ble', dev.id);
      return bleTarget(dev);
    }
    if (!navigator.serial) throw Error(L.browser);
    var port = await navigator.serial.requestPort();
    for (var old of await navigator.serial.getPorts()) if (old !== port && old.forget) await old.forget(); // one printer is remembered
    return serialTarget(port);
  }
  function use(t) { target = t; store.set('kind', t.kind); drawLink(); }

  async function join() {
    if (link && !link.lost) return;
    if (link) await release(true);
    // another computer may be printing: try again for a while
    for (var until = Date.now() + 30000; ;) {
      try { link = await target.open(); drawLink(); await wait(500); step(L.stepOpen); return; } catch (e) {
        console.error(e); step(L.stepOpen + ' ✖ ' + e.name + ': ' + e.message);
        if (Date.now() > until) throw Error(L.busy + ' (' + e.message + ')');
        say(L.trying, 'wait'); await wait(1500);
      }
    }
  }
  async function release(cut) {
    var l = link; link = null;
    if (l) { try { await (cut || l.lost ? l.cut() : l.close()); } catch (e) { console.error(e); } }
    drawLink();
  }

  // ---- print ----
  // The printer does not say when a label is out. The xp420b project saw it stop when data came while it was printing, and
  // disconnecting early may lose what it has not read yet, so both wait for the time a label takes.
  function printMs() { return (Number($('xp_h').value) + Number($('xp_gap').value)) / (Math.max(2, Number($('xp_spd').value)) * 25.4) * 1000 + 2000; }
  var STATUS = [[1, 'stOpen'], [2, 'stJam'], [4, 'stPaper'], [8, 'stRibbon'], [16, 'stPause'], [32, 'stPrinting'], [128, 'stError']];
  /** Asks the printer how it is, so that "sent" is not taken for "printed". */
  async function check() {
    if (!link || !link.status) return;
    var s = null; try { s = await link.status(); } catch (e) { console.error(e); }
    if (s === null) { step(L.silent); if (link.answered) await fill(); return; }
    link.answered = true;
    var bad = STATUS.filter(function (x) { return s & x[0]; }).map(function (x) { return L[x[1]]; });
    step(L.answers + ' ' + (bad.join(', ') || L.stReady) + ' [' + s + ']');
  }
  // It answered before and not after the label: bytes were lost and it still waits for the rest of the picture. White dots fill it up
  // until it answers again; how many it took is how many were lost. Saves turning the printer off and on.
  async function fill() {
    say(L.filling, 'wait');
    try {
      for (var n = 0, white = new Uint8Array(512).fill(255); n < 122880;) {
        for (var i = 0; i < 8; i++, n += 512) { await link.write(white); await wait(50); }
        if (await link.status(500) === null) continue;
        await link.write(new TextEncoder().encode('\r\nCLS\r\n'));
        step(L.lost + ' ≤ ' + n); say(L.unstuck, 'bad'); return;
      }
    } catch (e) { console.error(e); }
    say(L.stuck, 'bad');
  }
  /** After the label is out, unless the next one is waiting. */
  function checkLater() {
    clearTimeout(asking);
    asking = setTimeout(function () { queue = queue.then(function () { if (!waiting) return check(); }); }, Math.max(0, printingUntil - Date.now()));
  }
  function releaseLater() {
    clearTimeout(idle);
    var off = Number($('xp_off').value) * 1000; if (!(off > 0)) return;
    idle = setTimeout(function () { queue = queue.then(function () { if (!waiting) return release(); }); }, Math.max(off, printingUntil - Date.now() + 1000));
  }
  function settings() { return new URLSearchParams(FIELDS.map(function (k) { return [k, $('xp_' + k).value]; })); }
  async function job(name) {
    var r = await fetch('/waybill/label/' + name + '.tspl?' + settings(), { credentials: 'same-origin' });
    if (!r.ok || !/octet-stream/.test(r.headers.get('content-type'))) { var e = await r.json().catch(function () { return {}; }); throw Error(e.error || L.offline); }
    return new Uint8Array(await r.arrayBuffer());
  }
  /** Shows the picture of a label job, made from the very bytes that are sent, and returns how much of it is black (%). */
  function picture(bytes) {
    var c = $('xpPic'), m = /BITMAP 0,0,(\d+),(\d+),0,/.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 300)));
    c.hidden = !m; if (!m) return null;
    var wb = Number(m[1]), h = Number(m[2]), at = m.index + m[0].length, black = 0;
    c.width = wb * 8; c.height = h;
    var g = c.getContext('2d'), im = g.createImageData(c.width, h);
    for (var i = 0; i < c.width * h; i++) {
      var on = !(bytes[at + (i >> 3)] & (128 >> (i & 7))); if (on) black++;
      im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = on ? 0 : 255; im.data[i * 4 + 3] = 255;
    }
    g.putImageData(im, 0, 0);
    return black / (c.width * h) * 100;
  }
  // Data sent faster than the printer can take is lost without an error, and a label with missing bytes never prints (the small test
  // label does). So at most xp_ble / xp_spp KB are sent a second.
  async function write(bytes) {
    var l = link, f = $('xp_' + l.rate), gap = l.size / Math.min(Number(f.max), Math.max(1, parseFloat(f.value) || Number(f.defaultValue))); // ms for one piece
    for (var i = 0; i < bytes.length; i += l.size) {
      if (l.lost) throw Error(L.cut);
      var next = Date.now() + gap;
      try { await l.write(bytes.slice(i, i + l.size)); } catch (e) { console.error(e); step(L.stepSend + ' ' + i + '/' + bytes.length + ' ✖ ' + e.name + ': ' + e.message); throw Error(L.cut); }
      say(L.sending + ' ' + Math.min(100, Math.round((i + l.size) / bytes.length * 100)) + '%', 'wait');
      await wait(Math.max(0, next - Date.now()));
    }
    step(L.stepSend + ' ' + bytes.length);
  }
  /** Jobs one after another, then the connection is closed. picked: a printer being chosen; else the one in use, remembered or asked for. */
  function run(names, done, retry, picked) {
    // asked for right away: the browser only shows its list of printers just after a key or click
    if (picked || !(target || picking)) {
      var kind = store.get('kind') || 'spp';
      picking = (picked || remembered(kind).then(function (t) { return t || choose(kind); })).then(use).finally(function () { picking = null; });
      picking.catch(function () {});
    }
    var ready = picking;
    waiting++; clearTimeout(idle); clearTimeout(asking);
    queue = queue.then(async function () {
      var left = names.slice();
      stepAt = Date.now(); $('xpInfo').textContent = '';
      try {
        if (picked) await release();
        await ready;
        if (!target) throw Error(L.none);
        say(L.connecting, 'wait');
        for (var next = left[0]; ; next = left[0]) {
          var bytes = left.length ? await job(next) : null; // made before connecting: the printer is taken for as short as possible
          if (bytes) {
            var ink = picture(bytes); step(L.stepJob + (ink === null ? '' : ' ' + L.ink + ' ' + ink.toFixed(1) + '%'));
            if (ink !== null && ink < 0.2) throw Error(L.blank); // never feed an empty sheet
          }
          await join();
          if (!bytes) break;
          if (Date.now() < printingUntil) { say(L.printing, 'wait'); await wait(printingUntil - Date.now()); }
          await write(bytes); printingUntil = Date.now() + printMs(); left.shift();
          if (!left.length) break;
        }
        if (!names.length) await check();
        say(done, 'ok');
        if (waiting === 1) { if (names.length) checkLater(); releaseLater(); }
      } catch (e) {
        console.error(e);
        await release(true); // a job cut in the middle: connect again before the next one
        say((names.length ? L.failed + ' ' : '') + (e.name === 'NotFoundError' ? L.noChoice : e.message), 'bad', retry && retry.filter(function (l) { return left.indexOf(l.id) >= 0; }));
      } finally { waiting--; }
    });
    return queue;
  }
  function print(labels) {
    return run(labels.map(function (l) { return l.id; }), L.done + ' ' + labels.map(function (l) { return l.box_no + ' / ' + l.waybill_no; }).join(', '), labels);
  }

  // leaving the page cuts the job, and the printer then waits for the rest of the picture
  window.addEventListener('beforeunload', function (e) { if (waiting || Date.now() < printingUntil) { e.preventDefault(); e.returnValue = ''; } });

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
  FIELDS.forEach(function (k) { if (saved[k] == null) return; $('xp_' + k).value = saved[k]; });
  $('xpSet').addEventListener('change', function () { var o = {}; FIELDS.forEach(function (k) { o[k] = $('xp_' + k).value; }); store.set('set', o); });
  // choosing also connects, to see that the printer answers
  $('xpOff').onclick = function () {
    clearTimeout(idle); clearTimeout(asking); waiting++;
    queue = queue.then(async function () { await wait(Math.max(0, printingUntil - Date.now())); await release(); say(''); waiting--; });
  };
  $('xpSpp').onclick = function () { run([], L.chosen, null, choose('spp')); };
  $('xpBle').onclick = function () { run([], L.chosen, null, choose('ble')); };
  $('xpTest').onclick = function () { run(['test'], L.done); };
  if (!navigator.serial) $('xpSpp').disabled = true;
  if (!navigator.bluetooth) $('xpBle').disabled = true;
  if (!navigator.serial && !navigator.bluetooth) say(L.browser, 'bad');
  drawLink();
  if (store.get('kind')) remembered(store.get('kind')).then(function (t) { if (t && !target && !picking) use(t); }).catch(console.error);
  return { ask: ask, print: print };
})();
