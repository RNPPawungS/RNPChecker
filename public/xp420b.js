// Sends label jobs to an Xprinter XP-420B from the browser, in the same way as the xp420b project: Bluetooth SPP through Web Serial
// (9600, 2048 bytes at a time) or Bluetooth LE. The server makes the job (src/tspl.js). Markup and texts: views/_printer.ejs.
// Chrome / Edge only, and only on https.
var XP420B = (function () {
  'use strict';
  var L = window.XPL, $ = function (id) { return document.getElementById(id); };
  var SV = ['49535343-fe7d-4ae5-8fa9-9fafd205e455', 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', '6e400001-b5a3-f393-e0a9-e50e24dcca9e', 0xff00, 0x18f0, 0xfff0, 0xffe0, 0xffe5, 0xae30, 0xfee7];
  var CH = '49535343-8841-43f4-a8d4-ecbe34729bb3';
  var FIELDS = ['w', 'h', 'gap', 'den', 'spd', 'ox', 'oy', 'fast', 'ble', 'spp', 'off'];
  var target = null, picking = null, link = null, queue = Promise.resolve(), waiting = 0, printingUntil = 0, idle = null;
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
      // kept reading while connected: the only sign that a Bluetooth link was lost. The printer itself never says anything over Bluetooth
      // (~!T and <ESC>!? tried on the real one)
      var reader = null;
      var l = {
        size: 512, rate: 'spp',
        write: async function (b) { var w = port.writable.getWriter(); try { await within(60000, w.write(b)); } finally { w.releaseLock(); } },
        close: async function () { l.closed = true; if (reader) reader.cancel().catch(function () {}); await within(10000, port.close()); }, // only after the label is out: throws away what is still waiting
      };
      l.cut = l.close;
      port.addEventListener('disconnect', function () { l.lost = true; }, { once: true });
      (async function () {
        try {
          reader = port.readable.getReader();
          while (!(await reader.read()).done);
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

  // USB: the printer takes the data at its own speed, so nothing is lost. Chrome on Linux and Android takes the printer over from the
  // system; on Windows only a printer with the WinUSB driver can be opened.
  function usbPort(dev) {
    var conf = dev.configuration || dev.configurations[0], found = null;
    (conf ? conf.interfaces : []).forEach(function (i) {
      i.alternates.forEach(function (a) {
        var out = a.endpoints.find(function (e) { return e.direction === 'out' && e.type === 'bulk'; });
        if (out && a.interfaceClass === 7 && !found) found = { conf: conf.configurationValue, no: i.interfaceNumber, alt: a.alternateSetting, out: out.endpointNumber };
      });
    });
    return found;
  }
  function usbTarget(dev) {
    return { kind: 'usb', name: 'USB ' + (dev.productName || ''), open: async function () {
      var p = usbPort(dev);
      if (!p) throw Error(L.noChannel);
      try {
        await within(10000, dev.open());
        if (!dev.configuration) await dev.selectConfiguration(p.conf);
        await within(10000, dev.claimInterface(p.no));
        if (p.alt) await dev.selectAlternateInterface(p.no, p.alt);
      } catch (e) { await dev.close().catch(function () {}); if (e.name === 'SecurityError') e.stop = L.usbDriver; throw e; }
      var l = {
        size: 4096,
        write: async function (b) { var r = await within(60000, dev.transferOut(p.out, b)); if (r.status !== 'ok') throw Error('USB ' + r.status); },
        close: async function () { navigator.usb.removeEventListener('disconnect', gone); await within(10000, dev.close()); },
      };
      function gone(e) { if (e.device === dev) l.lost = true; }
      navigator.usb.addEventListener('disconnect', gone);
      l.cut = l.close;
      return l;
    } };
  }

  // Windows: the helper program (src/packing-print.cmd) gives the job to an installed printer unchanged, so that the label size in the
  // job counts and not the paper set in the driver
  var HELPER = 'http://127.0.0.1:19420';
  async function helper(path, body) {
    var r;
    // the first time the browser may ask whether this site may reach programs on this computer
    try { r = await within(60000, fetch(HELPER + path, body ? { method: 'POST', body: body, headers: { 'Content-Type': 'application/octet-stream' } } : {})); } catch (e) { console.error(e); e.stop = L.helperOff; throw e; }
    var a = await r.json();
    if (!r.ok) { var bad = Error(a.error); bad.stop = a.error; throw bad; }
    return a;
  }
  function helperTarget(name) {
    return { kind: 'sys', name: name, open: async function () {
      if ((await helper('/printers')).printers.indexOf(name) < 0) { var e = Error(name); e.stop = L.helperGone + ' ' + name; throw e; }
      var none = async function () {};
      return { size: 1e8, write: function (b) { return helper('/print?printer=' + encodeURIComponent(name), b); }, close: none, cut: none };
    } };
  }
  /** Fills the list of printers of this computer; the first time an Xprinter is chosen by itself (any other would print the job as text). */
  async function findHelper() {
    var list = (await helper('/printers')).printers, was = store.get('helper');
    var name = list.indexOf(was) >= 0 ? was : was === '' ? '' : list.find(function (n) { return /xprinter|xp-?\d{3}/i.test(n); }) || '';
    drawHelper(list, name); store.set('helper', name);
    return name;
  }
  function drawHelper(list, name) {
    var s = $('xpHelp'); while (s.options.length > 1) s.remove(1);
    list.forEach(function (n) { s.add(new Option(n, n)); }); s.value = name || '';
  }

  /** The printer used before, without asking; null when the browser does not remember it (BLE: only with a Chrome flag). */
  async function remembered(kind) {
    if (kind === 'sys') return store.get('helper') ? helperTarget(store.get('helper')) : null;
    if (kind === 'ble') {
      if (!navigator.bluetooth || !navigator.bluetooth.getDevices) return null;
      var dev = (await navigator.bluetooth.getDevices()).find(function (d) { return d.id === store.get('ble') || (bleName() && d.name === bleName()); });
      return dev ? bleTarget(dev) : null;
    }
    if (kind === 'usb') {
      var devs = navigator.usb ? (await navigator.usb.getDevices()).filter(usbPort) : [];
      return devs.length === 1 ? usbTarget(devs[0]) : null;
    }
    var ports = navigator.serial ? await navigator.serial.getPorts() : [];
    return ports.length === 1 ? serialTarget(ports[0]) : null;
  }
  function bleName() { return $('xp_name').value.trim(); }
  /** The browser's own list of printers: only just after a key or click. all: every BLE device, else only the one with the saved name. */
  async function choose(kind, all) {
    if (kind === 'ble') {
      if (!navigator.bluetooth) throw Error(L.browser);
      var dev = await navigator.bluetooth.requestDevice(!all && bleName() ? { filters: [{ name: bleName() }], optionalServices: SV } : { acceptAllDevices: true, optionalServices: SV });
      store.set('ble', dev.id);
      if (dev.name) { $('xp_name').value = dev.name; keep(); }
      return bleTarget(dev);
    }
    if (kind === 'usb') {
      if (!navigator.usb) throw Error(L.browser);
      var printer = await navigator.usb.requestDevice({ filters: [{ classCode: 7 }] });
      for (var other of await navigator.usb.getDevices()) if (other !== printer && other.forget) await other.forget(); // one printer is remembered
      return usbTarget(printer);
    }
    if (!navigator.serial) throw Error(L.browser);
    var port = await navigator.serial.requestPort();
    for (var old of await navigator.serial.getPorts()) if (old !== port && old.forget) await old.forget(); // one printer is remembered
    return serialTarget(port);
  }
  function use(t) { target = t; store.set('kind', t.kind); $('xpKind').value = t.kind; drawLink(); }

  async function join() {
    if (link && !link.lost) return;
    if (link) await release(true);
    // another computer may be printing: try again for a while
    for (var until = Date.now() + 30000; ;) {
      try { link = await target.open(); drawLink(); await wait(500); step(L.stepOpen); break; } catch (e) {
        console.error(e); step(L.stepOpen + ' ✖ ' + e.name + ': ' + e.message);
        if (e.stop) throw Error(e.stop);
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
  /** How much of a label job's picture is black (%), read from the very bytes that are sent; null = no picture. */
  function inkOf(bytes) {
    var text = function (a, b) { return new TextDecoder('latin1').decode(bytes.subarray(a, b)); };
    var size = /SIZE ([\d.]+) mm,([\d.]+) mm/.exec(text(0, 100)), W = Math.ceil(Number(size[1])) * 8, H = Math.round(Number(size[2]) * 8), black = 0, found = false;
    var on = new Uint8Array(W * H);
    for (var i = 0, m; i < bytes.length; i++) {
      if (bytes[i] !== 66) continue; // B: BITMAP x,y,width in bytes,height,0,<data> or BAR x,y,width,height
      if ((m = /^BITMAP (\d+),(\d+),(\d+),(\d+),0,/.exec(text(i, i + 40)))) {
        var x = Number(m[1]), y = Number(m[2]), w = Number(m[3]), h = Number(m[4]); i += m[0].length;
        for (var n = 0; n < w * h * 8; n++) on[(y + Math.floor(n / (w * 8))) * W + x + n % (w * 8)] = bytes[i + (n >> 3)] & (128 >> (n & 7)) ? 0 : 1;
        i += w * h; found = true;
      } else if ((m = /^BAR (\d+),(\d+),(\d+),(\d+)\r/.exec(text(i, i + 40)))) {
        for (var r = Number(m[2]); r < Number(m[2]) + Number(m[4]); r++) on.fill(1, r * W + Number(m[1]), r * W + Number(m[1]) + Number(m[3]));
        i += m[0].length; found = true;
      }
    }
    if (!found) return null;
    for (var k = 0; k < W * H; k++) black += on[k];
    return black / (W * H) * 100;
  }
  // Data sent faster than the printer can take is lost without an error, and a label with missing bytes never prints (the small test
  // label does). So at most xp_ble / xp_spp KB are sent a second.
  async function write(bytes) {
    var l = link, f = l.rate && $('xp_' + l.rate); // USB has no limit
    var gap = f ? l.size / Math.min(Number(f.max), Math.max(1, parseFloat(f.value) || Number(f.defaultValue))) : 0; // ms for one piece
    for (var i = 0; i < bytes.length; i += l.size) {
      if (l.lost) throw Error(L.cut);
      var next = Date.now() + gap;
      try { await l.write(bytes.slice(i, i + l.size)); } catch (e) { console.error(e); step(L.stepSend + ' ' + i + '/' + bytes.length + ' ✖ ' + e.name + ': ' + e.message); throw Error(e.stop || L.cut); }
      say(L.sending + ' ' + Math.min(100, Math.round((i + l.size) / bytes.length * 100)) + '%', 'wait');
      if (gap) await wait(Math.max(0, next - Date.now()));
    }
    step(L.stepSend + ' ' + bytes.length);
  }
  // ---- through a printer installed on the computer (its driver, any cable): the browser prints the PNG of each label ----
  var sysTarget = { kind: 'sys', name: L.sysName };
  function sysPage(names) {
    var w = Number($('xp_w').value), h = Number($('xp_h').value), q = settings();
    // a hair shorter than the label, or rounding feeds an empty one after it
    return '<!DOCTYPE html><style>@page{size:' + w + 'mm ' + h + 'mm;margin:0}html,body{margin:0}div{position:relative;overflow:hidden;width:' + w + 'mm;height:' + (h - 0.3) + 'mm}' +
      'div+div{break-before:page}img{position:absolute;left:0;top:0;width:' + w + 'mm;height:' + h + 'mm;image-rendering:pixelated}p{margin:8mm;padding:5mm;border:1mm solid;font:7mm sans-serif}</style>' +
      names.map(function (n) { return '<div>' + (n === 'test' ? '<p>XP-420B OK<br>' + w + ' x ' + h + ' mm</p>' : '<img src="/waybill/label/' + Number(n) + '.png?print=1&amp;' + q.toString().replace(/&/g, '&amp;') + '">') + '</div>'; }).join('');
  }
  // Chrome shrinks the label when the paper set in the driver is smaller, and tells nobody. When it starts to print, a page can ask
  // for the size between the default margins (0.4 inch), so the paper is about 20.8 mm larger. Other browsers: not known.
  function onPaper(win, seen) {
    if (!window.chrome) return;
    win.matchMedia('print').addEventListener('change', function (e) {
      if (!e.matches) return;
      var mm = ['min-width', 'min-height'].map(function (k) { for (var n = 10; n < 500 && win.matchMedia('(' + k + ':' + (n + 1) + 'mm)').matches;) n++; return Math.round(n + 20.8); });
      seen(mm);
    });
  }
  function tooSmall(mm) {
    var up = function (a, b) { return a - b; }, label = [Number($('xp_w').value), Number($('xp_h').value)], p = mm.slice().sort(up), l = label.slice().sort(up);
    if (p[0] > l[0] - 4 && p[1] > l[1] - 4) return '';
    return L.paper.replace('{paper}', mm.join(' x ')).replace(/\{label\}/g, label.join(' x '));
  }
  function runSys(names, done, retry) {
    waiting++; clearTimeout(idle);
    queue = queue.then(async function () {
      try {
        await release(); target = sysTarget; drawLink(); $('xpInfo').textContent = '';
        if (!names.length) { say(''); return; }
        say(L.sending, 'wait');
        var old = $('xpFrame'); if (old) old.remove();
        var f = document.createElement('iframe'); f.id = 'xpFrame'; f.className = 'xpframe'; f.srcdoc = sysPage(names);
        await within(30000, new Promise(function (ok) { f.onload = ok; document.body.append(f); }));
        for (var img of f.contentDocument.images) if (!img.naturalWidth) throw Error(L.offline);
        var small = '', sent = false;
        onPaper(f.contentWindow, function (mm) { small = tooSmall(mm); if (small && sent) say(small, 'bad'); });
        f.contentWindow.print(); // the frame stays until the next print: the browser may still be reading it
        sent = true; say(small || done, small ? 'bad' : 'ok');
      } catch (e) { console.error(e); say(L.failed + ' ' + e.message, 'bad', retry); } finally { waiting--; }
    });
    return queue;
  }

  /** Jobs one after another, then the connection is closed. picked: a printer being chosen; else the one in use, remembered or asked for. */
  function run(names, done, retry, picked) {
    if ($('xpKind').value === 'sys' && !picked && !store.get('helper')) return runSys(names, done, retry);
    if (target === sysTarget) target = null;
    // asked for right away: the browser only shows its list of printers just after a key or click
    if (picked || !(target || picking)) {
      var kind = $('xpKind').value;
      picking = (picked || remembered(kind).then(function (t) { return t || choose(kind); })).then(use).finally(function () { picking = null; });
      picking.catch(function () {});
    }
    var ready = picking;
    waiting++; clearTimeout(idle);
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
            var ink = inkOf(bytes); step(L.stepJob + (ink === null ? '' : ' ' + L.ink + ' ' + ink.toFixed(1) + '%'));
            if (ink !== null && ink < 0.2) throw Error(L.blank); // never feed an empty sheet
          }
          await join();
          if (!bytes) break;
          if (Date.now() < printingUntil) { say(L.printing, 'wait'); await wait(printingUntil - Date.now()); }
          await write(bytes); printingUntil = Date.now() + printMs();
          left.shift();
          if (!left.length) break;
        }
        say(done, 'ok');
        if (waiting === 1) releaseLater();
      } catch (e) {
        console.error(e);
        if (target && target.kind !== $('xpKind').value) target = null; // another default was picked and its printer was not: never print to the old one
        await release(true); // a job cut in the middle: connect again before the next one
        say((names.length ? L.failed + ' ' : '') + (e.name === 'NotFoundError' ? L.noChoice : e.message), 'bad', retry && retry.filter(function (l) { return left.indexOf(l.id) >= 0; }));
      } finally { waiting--; }
    });
    return queue;
  }
  function print(labels) {
    return run(labels.map(function (l) { return l.id; }), ($('xpKind').value === 'sys' && !store.get('helper') ? L.sysSent : L.done) + ' ' + labels.map(function (l) { return l.box_no + ' / ' + l.waybill_no; }).join(', '), labels);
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
  function fields() { var o = {}; FIELDS.forEach(function (k) { o[k] = $('xp_' + k).value; }); return o; }
  function keep() { var o = fields(); o.name = bleName(); store.set('set', o); }
  var saved = store.get('set') || {};
  if (saved.fast == null && saved.ble === '4') delete saved.ble; // the old default: the printer takes about 7 KB/s, tried on the real one
  FIELDS.forEach(function (k) { if (saved[k] == null) return; $('xp_' + k).value = saved[k]; });
  // what was saved to the account wins once in every browser; after that, changes made here stay until the account is saved again
  var user = window.XPU, mine = user.printer;
  function applied(p) { store.set('of', user.id + ':' + p.at); }
  if (mine && store.get('of') !== user.id + ':' + mine.at) {
    FIELDS.forEach(function (k) { if (mine.set[k] != null) $('xp_' + k).value = mine.set[k]; });
    $('xp_name').value = mine.name; store.set('kind', mine.kind); keep(); applied(mine);
  } else $('xp_name').value = saved.name || '';
  $('xpSet').addEventListener('change', keep);
  $('xpSave').onclick = async function () {
    var b = this; b.disabled = true;
    try {
      var r = await fetch('/printer/profile', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: $('xpKind').value, name: bleName(), set: fields() }) });
      if (!/json/.test(r.headers.get('content-type'))) throw Error(L.offline);
      var p = await r.json(); if (!r.ok) throw Error(p.error);
      applied(p); say(L.savedTo, 'ok');
    } catch (e) { say(L.saveFailed + ' ' + e.message, 'bad'); }
    b.disabled = false;
  };
  // choosing also connects, to see that the printer answers
  $('xpOff').onclick = function () {
    clearTimeout(idle); waiting++;
    queue = queue.then(async function () { await wait(Math.max(0, printingUntil - Date.now())); await release(); say(''); waiting--; });
  };
  // the printers known to the helper; without it the browser prints
  function pickSys() {
    say(L.connecting, 'wait');
    return findHelper().then(function (name) { return name ? run([], L.chosen, null, Promise.resolve(helperTarget(name))) : run([], ''); }, function (e) {
      store.set('helper', null); drawHelper([], ''); return run([], '').then(function () { say(e.stop || e.message, 'wait'); });
    });
  }
  $('xpHelp').onchange = function () { store.set('helper', this.value); run([], this.value ? L.chosen : '', null, this.value ? Promise.resolve(helperTarget(this.value)) : null); };
  $('xpPick').onclick = function () { if ($('xpKind').value === 'sys') return pickSys(); run([], L.chosen, null, choose($('xpKind').value, true)); };
  $('xpTest').onclick = function () { run(['test'], L.done); };
  // the default printer of this browser; "save to my account" makes it the default everywhere
  var can = { spp: navigator.serial, ble: navigator.bluetooth, usb: navigator.usb, sys: true }, kinds = Object.keys(can).filter(function (k) { return can[k]; });
  Array.prototype.forEach.call($('xpKind').options, function (o) { o.disabled = !can[o.value]; });
  $('xpKind').value = can[store.get('kind')] ? store.get('kind') : kinds[0] || 'spp';
  function drawKind() { var sys = $('xpKind').value === 'sys'; $('xpSys').hidden = !sys; }
  var start = ' --kiosk-printing --user-data-dir=C:\\PackingPrint ' + location.origin + '/checker?tab=ref';
  $('xpChrome').textContent = '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"' + start;
  $('xpEdge').textContent = '"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"' + start;
  $('xpKind').onchange = function () {
    var kind = this.value; store.set('kind', kind); drawKind();
    if (kind === 'sys') return /Windows/.test(navigator.userAgent) ? pickSys() : run([], '');
    run([], L.chosen, null, remembered(kind).then(function (t) { return t || choose(kind); }));
  };
  if (store.get('helper')) drawHelper([store.get('helper')], store.get('helper'));
  drawKind(); if ($('xpKind').value === 'sys') target = store.get('helper') ? helperTarget(store.get('helper')) : sysTarget;
  drawLink();
  if (!target) remembered($('xpKind').value).then(function (t) { if (t && !target && !picking) use(t); }).catch(console.error);
  return { ask: ask, print: print };
})();
