package com.rnpexpress.checker;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.SharedPreferences;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Prints waybill labels on an Xprinter XP-420B over Bluetooth SPP, Bluetooth LE or USB: the same jobs, limits and waiting times
 * as the web page (public/xp420b.js). The server makes the job (src/tspl.js), this class only passes the bytes on.
 * Everything runs on one thread of its own, so a check never waits for a print.
 */
final class Printer {
    static final int NONE = 0, WAIT = 1, DONE = 2, FAILED = 3;
    static final String[] KINDS = {"spp", "ble", "usb"};

    /** setting, name, default, min, max (the web page has the same ones) */
    static final String[][] FIELDS = {
            {"w", "กว้าง (mm)", "100", "20", "108"},
            {"h", "สูง (mm)", "150", "10", "300"},
            {"gap", "ช่องว่างระหว่างดวง (mm)", "2", "0", "10"},
            {"den", "ความเข้ม (0-15)", "15", "0", "15"},
            {"spd", "ความเร็ว (2-6)", "2", "2", "6"},
            {"ox", "เลื่อนขวา (mm)", "0", "-20", "20"},
            {"oy", "เลื่อนลง (mm)", "0", "-20", "20"},
            {"ble", "ความเร็วส่งแบบ BLE (KB/วินาที)", "8", "1", "20"},
            {"spp", "ความเร็วส่งแบบ SPP (KB/วินาที)", "10", "1", "100"},
            {"off", "ตัดการเชื่อมต่อหลังพิมพ์ (วินาที, 0 = ไม่ตัด)", "0", "0", "600"},
    };
    private static final String[] JOB_FIELDS = {"w", "h", "gap", "den", "spd", "ox", "oy"};

    private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805f9b34fb");
    private static final UUID BLE_WRITE = UUID.fromString("49535343-8841-43f4-a8d4-ecbe34729bb3");
    private static final int CONNECT_FOR = 30000;

    static final class Label {
        final long id; final String box, waybill;
        Label(long id, String box, String waybill) { this.id = id; this.box = box; this.waybill = waybill; }
    }

    interface Listener { void onPrinterChanged(); }

    /** An error whose text is for the user; final = trying again will not help. */
    private static final class Stop extends Exception { Stop(String m) { super(m); } }

    /** An open connection. */
    private abstract static class Link {
        int size = 512;
        String rate; // the setting with the most KB a second; null = no limit
        volatile boolean lost;
        abstract void write(byte[] b, int off, int len) throws Exception;
        abstract void close();
    }

    private final Context ctx;
    private final SharedPreferences prefs;
    private final Api api;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ScheduledExecutorService exec = Executors.newSingleThreadScheduledExecutor();
    private final AtomicInteger waiting = new AtomicInteger();
    private Listener listener;

    // used on the printer thread only
    private Link link;
    private String linkTo;
    private long printingUntil;
    private Future<?> idle;
    private String note = ""; // added to every message of a test print: the MAC address of the printer

    // shown by the page (UI thread)
    private int state = NONE;
    private String message = "";
    private List<Label> retry = new ArrayList<>();
    private volatile boolean connected;

    Printer(Context c, SharedPreferences prefs, Api api) { ctx = c.getApplicationContext(); this.prefs = prefs; this.api = api; }

    void setListener(Listener l) { listener = l; }
    int state() { return state; }
    String message() { return message; }
    boolean connected() { return connected; }
    List<Label> retry() { return retry; }

    // ------------------------------------------------------------------ the chosen printer and the settings

    String kind() { String k = prefs.getString("xpKind", "spp"); return Arrays.asList(KINDS).contains(k) ? k : "spp"; }
    static String kindName(String k) { return "ble".equals(k) ? "Bluetooth (BLE)" : "usb".equals(k) ? "USB" : "Bluetooth (SPP)"; }
    /** MAC address, or vendor:product for USB; "" = none chosen yet for this way of connecting. */
    String address(String kind) { return prefs.getString("xpAddr_" + kind, ""); }
    String name(String kind) { return prefs.getString("xpName_" + kind, ""); }
    boolean chosen() { return !address(kind()).isEmpty(); }

    void choose(String kind, String address, String name) {
        prefs.edit().putString("xpKind", kind).putString("xpAddr_" + kind, address)
                .putString("xpName_" + kind, name == null || name.isEmpty() ? address : name).apply();
    }

    String field(String key) {
        for (String[] f : FIELDS) if (f[0].equals(key)) return prefs.getString("xp_" + key, f[2]);
        return "";
    }

    double num(String key) { return Double.parseDouble(field(key)); }

    /** Keeps a setting inside its limits; what is not a number becomes the default. */
    static String limit(String[] f, String value) {
        double v;
        try { v = Double.parseDouble(value.trim().replace(',', '.')); } catch (Exception e) { return f[2]; }
        if (Double.isNaN(v)) return f[2];
        v = Math.min(Double.parseDouble(f[4]), Math.max(Double.parseDouble(f[3]), v));
        return v == Math.rint(v) ? String.valueOf((long) v) : String.valueOf(v);
    }

    private String query() {
        StringBuilder b = new StringBuilder("fast=" + (prefs.getBoolean("xp_fast", true) ? 1 : 0));
        for (String k : JOB_FIELDS) b.append('&').append(k).append('=').append(field(k));
        return b.toString();
    }

    // ------------------------------------------------------------------ print

    void print(List<Label> labels) {
        List<String> names = new ArrayList<>();
        StringBuilder what = new StringBuilder();
        for (Label l : labels) { names.add(String.valueOf(l.id)); what.append(what.length() > 0 ? ", " : "").append(l.box).append(" / ").append(l.waybill); }
        run(names, "ส่งไปเครื่องพิมพ์แล้ว " + what, labels);
    }

    /** "MAC address: ..." of the printer in use; "" for USB or when none is chosen. */
    String mac() { return "usb".equals(kind()) || !chosen() ? "" : "MAC address: " + address(kind()); }

    /** The test label with the MAC address next to its QR code. */
    static byte[] withMac(byte[] job, String mac) throws Exception {
        String s = new String(job, "ISO-8859-1");
        int at = s.lastIndexOf("PRINT ");
        if (at < 0 || mac.isEmpty()) return job;
        return (s.substring(0, at) + "TEXT 250,200,\"3\",0,1,1,\"" + mac.replace(": ", ":\"\r\nTEXT 250,236,\"3\",0,1,1,\"") + "\"\r\n" + s.substring(at)).getBytes("ISO-8859-1");
    }

    void test() { run(Arrays.asList("test"), "ส่งไปเครื่องพิมพ์แล้ว (ทดสอบ)", null); }

    /** Connects, to see that the printer just chosen answers. */
    void check() { run(new ArrayList<String>(), "เลือกเครื่องพิมพ์แล้ว และเชื่อมต่อได้", null); }

    /** Frees the printer for another handheld, once the label is out. */
    void disconnect() {
        waiting.incrementAndGet();
        exec.execute(new Runnable() {
            @Override public void run() {
                try { sleepUntil(printingUntil); release(); say(NONE, "", null); } catch (InterruptedException ignored) {} finally { waiting.decrementAndGet(); }
            }
        });
    }

    /** The app is closing: what is already asked for still prints. */
    void shutdown() {
        listener = null;
        try { disconnect(); } catch (Exception ignored) {}
        exec.shutdown();
    }

    private void run(final List<String> names, final String done, final List<Label> labels) {
        waiting.incrementAndGet();
        exec.execute(new Runnable() {
            @Override public void run() {
                if (idle != null) idle.cancel(false);
                List<String> left = new ArrayList<>(names);
                boolean test = left.contains("test");
                note = test && !mac().isEmpty() ? "\n" + mac() : "";
                try {
                    if (!chosen()) throw new Stop("ยังไม่ได้เลือกเครื่องพิมพ์");
                    say(WAIT, "กำลังเชื่อมต่อเครื่องพิมพ์...", null);
                    do {
                        byte[] job = null;
                        if (!left.isEmpty()) { // made before connecting: the printer is taken for as short as possible
                            job = api.getBytes("/waybill/label/" + left.get(0) + ".tspl?" + query());
                            if (test) job = withMac(job, mac());
                            double ink = inkOf(job);
                            if (ink >= 0 && ink < 0.2) throw new Stop("ภาพใบปะหน้าว่างเปล่า ตรวจ PDF ที่หน้าเว็บ"); // never feed an empty sheet
                        }
                        join();
                        if (job == null) break;
                        if (System.currentTimeMillis() < printingUntil) { say(WAIT, "รอเครื่องพิมพ์พิมพ์ใบก่อนหน้าให้เสร็จ...", null); sleepUntil(printingUntil); }
                        send(job);
                        printingUntil = System.currentTimeMillis() + printMs();
                        left.remove(0);
                    } while (!left.isEmpty());
                    say(DONE, done, null);
                    releaseLater();
                } catch (InterruptedException e) {
                    release();
                } catch (Exception e) {
                    release(); // a job cut in the middle: connect again before the next one
                    List<Label> again = new ArrayList<>();
                    if (labels != null) for (Label l : labels) if (left.contains(String.valueOf(l.id))) again.add(l);
                    say(FAILED, (names.isEmpty() ? "" : "พิมพ์ไม่สำเร็จ: ") + text(e), again);
                } finally { waiting.decrementAndGet(); }
            }
        });
    }

    private static String text(Exception e) {
        if (e instanceof Stop || e instanceof Api.HttpError) return e.getMessage();
        if (e instanceof Api.UntrustedCert) return "ยังไม่ได้ยืนยันใบรับรองของเซิร์ฟเวอร์ ให้ยิงเลขใหม่แล้วกด \"เชื่อถือ\"";
        if (e instanceof SecurityException) return "แอปยังไม่ได้รับอนุญาตให้ใช้เครื่องพิมพ์ ให้กด \"เลือกเครื่องพิมพ์\" ใหม่";
        return "เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ (" + e.getClass().getSimpleName() + ")";
    }

    private void say(final int st, String text, final List<Label> again) {
        final String msg = text.isEmpty() ? "" : text + note;
        ui.post(new Runnable() {
            @Override public void run() {
                state = st; message = msg; retry = again != null ? again : new ArrayList<Label>();
                if (listener != null) listener.onPrinterChanged();
            }
        });
    }

    private static void sleepUntil(long t) throws InterruptedException { long ms = t - System.currentTimeMillis(); if (ms > 0) Thread.sleep(ms); }

    // The printer does not say when a label is out, and disconnecting early may lose what it has not read yet: both wait for the time
    // a label takes (same as the web page).
    private long printMs() { return (long) ((num("h") + num("gap")) / (Math.max(2, num("spd")) * 25.4) * 1000) + 2000; }

    private void releaseLater() {
        long off = (long) (num("off") * 1000);
        if (off <= 0) return;
        idle = exec.schedule(new Runnable() {
            @Override public void run() { if (waiting.get() == 0) { release(); say(NONE, "", null); } }
        }, Math.max(off, printingUntil - System.currentTimeMillis() + 1000), TimeUnit.MILLISECONDS);
    }

    // Data sent faster than the printer can take is lost without an error, and a label with missing bytes never prints: at most
    // "ble" / "spp" KB are sent a second.
    private void send(byte[] job) throws Exception {
        Link l = link;
        long gap = l.rate == null ? 0 : Math.round(l.size / Math.max(1, num(l.rate)));
        int shown = -1;
        for (int i = 0; i < job.length; i += l.size) {
            long next = System.currentTimeMillis() + gap;
            try {
                if (l.lost) throw new IOException("lost");
                l.write(job, i, Math.min(l.size, job.length - i));
            } catch (InterruptedException e) { throw e; } catch (Exception e) {
                throw new Stop("การเชื่อมต่อหลุดระหว่างส่ง ปิดแล้วเปิดเครื่องพิมพ์ก่อนพิมพ์ใหม่");
            }
            int pct = (int) Math.min(100, (i + (long) l.size) * 100 / job.length);
            if (pct / 5 != shown) { shown = pct / 5; say(WAIT, "กำลังส่งไปเครื่องพิมพ์... " + pct + "%", null); }
            if (gap > 0) sleepUntil(next);
        }
    }

    private static final Pattern SIZE = Pattern.compile("SIZE ([\\d.]+) mm,([\\d.]+) mm");
    private static final Pattern BITMAP = Pattern.compile("^BITMAP (\\d+),(\\d+),(\\d+),(\\d+),0,");
    private static final Pattern BAR = Pattern.compile("^BAR (\\d+),(\\d+),(\\d+),(\\d+)\\r");

    /** How much of the label is black (%), read from the very bytes that are sent; -1 = the job has no picture (test label). */
    static double inkOf(byte[] b) throws Exception {
        Matcher m = SIZE.matcher(new String(b, 0, Math.min(100, b.length), "ISO-8859-1"));
        if (!m.find()) return -1;
        double dots = Math.ceil(Double.parseDouble(m.group(1))) * 8 * Math.round(Double.parseDouble(m.group(2)) * 8);
        double black = 0; boolean found = false;
        for (int i = 0; i < b.length; i++) {
            if (b[i] != 'B') continue;
            String s = new String(b, i, Math.min(40, b.length - i), "ISO-8859-1");
            if ((m = BITMAP.matcher(s)).find()) {
                int n = Integer.parseInt(m.group(3)) * Integer.parseInt(m.group(4)), from = i + m.end();
                for (int k = from; k < from + n && k < b.length; k++) black += 8 - Integer.bitCount(b[k] & 255);
                i = from + n; found = true;
            } else if ((m = BAR.matcher(s)).find()) {
                black += (double) Integer.parseInt(m.group(3)) * Integer.parseInt(m.group(4));
                i += m.end(); found = true;
            }
        }
        return found ? black / dots * 100 : -1;
    }

    // ------------------------------------------------------------------ connection

    private void join() throws Exception {
        String to = kind() + " " + address(kind());
        if (link != null && !link.lost && to.equals(linkTo)) return;
        if (link != null) { if (!link.lost) sleepUntil(printingUntil); release(); }
        // another handheld or computer may be printing: try again for a while
        for (long until = System.currentTimeMillis() + CONNECT_FOR; ; ) {
            try {
                String k = kind(), a = address(k);
                link = "usb".equals(k) ? openUsb(a) : "ble".equals(k) ? openBle(a) : openSpp(a);
                linkTo = to; connected = true;
                Thread.sleep(500);
                return;
            } catch (Stop e) { throw e; } catch (InterruptedException e) { throw e; } catch (SecurityException e) { throw e; } catch (Exception e) {
                if (System.currentTimeMillis() > until)
                    throw new Stop("เชื่อมต่อเครื่องพิมพ์ไม่ได้ เครื่องอาจปิดอยู่หรือมีเครื่องอื่นใช้อยู่ (" + e.getMessage() + ")");
                say(WAIT, "เครื่องพิมพ์ยังไม่ว่างหรือปิดอยู่ กำลังลองใหม่...", null);
                Thread.sleep(1500);
            }
        }
    }

    private void release() {
        Link l = link; link = null; linkTo = null; connected = false;
        if (l != null) try { l.close(); } catch (Exception ignored) {}
    }

    private static BluetoothDevice bluetooth(String mac) throws Stop {
        BluetoothAdapter a = BluetoothAdapter.getDefaultAdapter();
        if (a == null) throw new Stop("เครื่องนี้ไม่มี Bluetooth");
        if (!a.isEnabled()) throw new Stop("Bluetooth ปิดอยู่ ให้เปิด Bluetooth ของเครื่องนี้ก่อน");
        return a.getRemoteDevice(mac);
    }

    private Link openSpp(String mac) throws Exception {
        final BluetoothDevice dev = bluetooth(mac);
        BluetoothSocket s = dev.createRfcommSocketToServiceRecord(SPP);
        try { s.connect(); } catch (IOException e) {
            try { s.close(); } catch (IOException ignored) {}
            s = dev.createInsecureRfcommSocketToServiceRecord(SPP); // some printers refuse the secure one
            try { s.connect(); } catch (IOException e2) { try { s.close(); } catch (IOException ignored) {} throw e2; }
        }
        final BluetoothSocket sock = s;
        final OutputStream out = s.getOutputStream();
        final InputStream in = s.getInputStream();
        final Link l = new Link() {
            @Override void write(byte[] b, int off, int len) throws Exception { out.write(b, off, len); }
            @Override void close() { try { sock.close(); } catch (IOException ignored) {} }
        };
        l.rate = "spp";
        // kept reading while connected: the only sign that the link was lost (the printer never says anything over Bluetooth)
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                byte[] buf = new byte[256];
                try { while (in.read(buf) >= 0) { /* nothing to read */ } } catch (IOException ignored) {}
                gone(l);
            }
        }, "printer-link");
        t.setDaemon(true);
        t.start();
        return l;
    }

    private void gone(final Link l) {
        l.lost = true;
        try {
            exec.execute(new Runnable() {
                @Override public void run() { if (link == l) { release(); refresh(); } }
            });
        } catch (Exception ignored) {} // closing
    }

    private void refresh() {
        ui.post(new Runnable() { @Override public void run() { if (listener != null) listener.onPrinterChanged(); } });
    }

    private Link openBle(String mac) throws Exception {
        final BluetoothDevice dev = bluetooth(mac);
        final BlockingQueue<int[]> ev = new LinkedBlockingQueue<>(); // {what, status, value}: 1 connection, 2 services, 3 MTU, 4 written
        final Link[] holder = new Link[1];
        BluetoothGattCallback cb = new BluetoothGattCallback() {
            @Override public void onConnectionStateChange(BluetoothGatt g, int status, int st) {
                if (st == BluetoothProfile.STATE_DISCONNECTED && holder[0] != null) gone(holder[0]);
                ev.add(new int[]{1, status, st});
            }
            @Override public void onServicesDiscovered(BluetoothGatt g, int status) { ev.add(new int[]{2, status, 0}); }
            @Override public void onMtuChanged(BluetoothGatt g, int mtu, int status) { ev.add(new int[]{3, status, mtu}); }
            @Override public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int status) { ev.add(new int[]{4, status, 0}); }
        };
        final BluetoothGatt gatt = Build.VERSION.SDK_INT >= 23 ? dev.connectGatt(ctx, false, cb, BluetoothDevice.TRANSPORT_LE) : dev.connectGatt(ctx, false, cb);
        if (gatt == null) throw new IOException("BLE");
        boolean ok = false;
        try {
            await(ev, 1, 12000);
            if (!gatt.discoverServices()) throw new IOException("BLE services");
            await(ev, 2, 12000);
            int mtu = 23;
            if (gatt.requestMtu(247)) try { mtu = await(ev, 3, 5000)[2]; } catch (IOException e) { if ("BLE lost".equals(e.getMessage())) throw e; } // the printer keeps 23
            gatt.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH);
            BluetoothGattCharacteristic found = null;
            for (BluetoothGattService s : gatt.getServices()) for (BluetoothGattCharacteristic c : s.getCharacteristics()) {
                if ((c.getProperties() & (BluetoothGattCharacteristic.PROPERTY_WRITE | BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE)) == 0) continue;
                if (found == null || BLE_WRITE.equals(c.getUuid())) found = c;
            }
            if (found == null) throw new Stop("เชื่อมต่อได้ แต่ไม่พบช่องส่งข้อมูลพิมพ์ของเครื่องนี้");
            final BluetoothGattCharacteristic ch = found;
            ch.setWriteType((ch.getProperties() & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0
                    ? BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT : BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE);
            Link l = new Link() {
                @Override void write(byte[] b, int off, int len) throws Exception {
                    ch.setValue(Arrays.copyOfRange(b, off, off + len));
                    if (!gatt.writeCharacteristic(ch)) throw new IOException("BLE write");
                    await(ev, 4, 20000);
                }
                @Override void close() { gatt.disconnect(); gatt.close(); }
            };
            l.rate = "ble";
            l.size = Math.max(20, Math.min(180, mtu - 3));
            holder[0] = l;
            ok = true;
            return l;
        } finally { if (!ok) { gatt.disconnect(); gatt.close(); } }
    }

    /** The answer to one BLE step; a lost connection ends the wait at once. */
    private static int[] await(BlockingQueue<int[]> ev, int what, int ms) throws Exception {
        for (long until = System.currentTimeMillis() + ms; ; ) {
            int[] e = ev.poll(Math.max(0, until - System.currentTimeMillis()), TimeUnit.MILLISECONDS);
            if (e == null) throw new IOException("เครื่องพิมพ์ไม่ตอบ");
            if (e[0] == 1 && e[2] == BluetoothProfile.STATE_DISCONNECTED) throw new IOException("BLE lost");
            if (e[0] != what || (what == 1 && e[2] != BluetoothProfile.STATE_CONNECTED)) continue;
            if (e[1] != BluetoothGatt.GATT_SUCCESS) throw new IOException("BLE " + e[1]);
            return e;
        }
    }

    // USB: the printer takes the data at its own speed, so nothing is lost and there is no limit
    static String usbId(UsbDevice d) { return String.format(java.util.Locale.US, "%04x:%04x", d.getVendorId(), d.getProductId()); }

    /** The printer interface of a USB device and its way out, or null when it is not a printer. */
    static Object[] usbPort(UsbDevice d) {
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface f = d.getInterface(i);
            if (f.getInterfaceClass() != UsbConstants.USB_CLASS_PRINTER) continue;
            for (int k = 0; k < f.getEndpointCount(); k++) {
                UsbEndpoint e = f.getEndpoint(k);
                if (e.getDirection() == UsbConstants.USB_DIR_OUT && e.getType() == UsbConstants.USB_ENDPOINT_XFER_BULK) return new Object[]{f, e};
            }
        }
        return null;
    }

    static List<UsbDevice> usbPrinters(Context c) {
        List<UsbDevice> out = new ArrayList<>();
        UsbManager m = (UsbManager) c.getSystemService(Context.USB_SERVICE);
        if (m != null) for (UsbDevice d : m.getDeviceList().values()) if (usbPort(d) != null) out.add(d);
        return out;
    }

    private Link openUsb(String id) throws Exception {
        UsbManager m = (UsbManager) ctx.getSystemService(Context.USB_SERVICE);
        UsbDevice dev = null;
        for (UsbDevice d : usbPrinters(ctx)) if (usbId(d).equals(id)) dev = d;
        if (dev == null) throw new Stop("ไม่พบเครื่องพิมพ์ USB ให้ตรวจสาย OTG และเปิดเครื่องพิมพ์");
        // asked for again after the cable was taken out, unless "always" was ticked
        if (!m.hasPermission(dev)) throw new Stop("ยังไม่ได้อนุญาตให้ใช้เครื่องพิมพ์ USB ให้กด \"เลือกเครื่องพิมพ์\" ใหม่");
        Object[] port = usbPort(dev);
        final UsbInterface face = (UsbInterface) port[0];
        final UsbEndpoint out = (UsbEndpoint) port[1];
        final UsbDeviceConnection c = m.openDevice(dev);
        if (c == null) throw new IOException("USB");
        if (!c.claimInterface(face, true)) { c.close(); throw new IOException("USB claim"); }
        Link l = new Link() {
            @Override void write(byte[] b, int off, int len) throws Exception {
                for (int at = 0; at < len; ) {
                    int n = c.bulkTransfer(out, b, off + at, len - at, 60000);
                    if (n <= 0) throw new IOException("USB write");
                    at += n;
                }
            }
            @Override void close() { c.releaseInterface(face); c.close(); }
        };
        l.size = 4096;
        return l;
    }
}
