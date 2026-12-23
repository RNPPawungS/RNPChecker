package com.rnpexpress.checker;

import android.Manifest;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbManager;
import android.location.LocationManager;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.InputType;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Ref Check: the printer line under the scan field, the question "พิมพ์ waybill label?" under the result, and the printer settings.
 * The question is part of the page and not a dialog, so the scan field keeps the focus: a scan is always the next check and
 * never an answer; Enter on the empty field is "ใช่".
 */
final class PrintBar implements Printer.Listener {
    static final int REQ_PERMISSION = 42;
    private static final String USB_ACTION = "com.rnpexpress.checker.USB_PERMISSION";
    private static final int BLUE = 0xFF1D4ED8;

    private final MainActivity a;
    private final SharedPreferences prefs;
    private final Printer printer;

    // on the page
    private TextView dot, status, mac;
    private Button again;
    private LinearLayout askBox;
    private long askedAt;
    private int lastState = Printer.NONE;

    // while a printer is being chosen
    private String wantKind;
    private AlertDialog settings;
    private TextView setName;
    private BroadcastReceiver usbReceiver;

    PrintBar(MainActivity a, SharedPreferences prefs, Printer printer) {
        this.a = a; this.prefs = prefs; this.printer = printer;
        printer.setListener(this);
    }

    void destroy() {
        if (usbReceiver != null) try { a.unregisterReceiver(usbReceiver); } catch (Exception ignored) {}
        if (settings != null) settings.dismiss();
        printer.shutdown();
    }

    // ------------------------------------------------------------------ printer line

    View line() {
        LinearLayout r = a.hbox();
        r.setGravity(Gravity.CENTER_VERTICAL);
        r.setPadding(a.dp(10), a.dp(3), a.dp(4), a.dp(3));
        r.setBackground(a.round(Color.WHITE, a.dp(10), MainActivity.LINE));
        dot = a.text("●", 14, MainActivity.MUTED, true);
        r.addView(dot);
        status = a.text("", 13, MainActivity.INK, false);
        status.setPadding(a.dp(6), a.dp(3), a.dp(4), a.dp(3));
        status.setEllipsize(TextUtils.TruncateAt.END);
        r.addView(status, new LinearLayout.LayoutParams(0, -2, 1));
        mac = a.text("", 13, MainActivity.INK, false);
        mac.setSingleLine(true);
        mac.setPadding(0, a.dp(3), a.dp(8), a.dp(3));
        r.addView(mac);
        again = a.chip("พิมพ์อีกครั้ง", true);
        again.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { printer.print(printer.retry()); a.refocus(); }
        });
        again.setSingleLine(true); // wider than 92dp when the text size of the phone needs it
        again.setMinWidth(a.dp(92));
        again.setMinimumWidth(a.dp(92));
        LinearLayout.LayoutParams ap = new LinearLayout.LayoutParams(-2, a.dp(36));
        ap.rightMargin = a.dp(4);
        r.addView(again, ap);
        ImageView set = new ImageView(a);
        set.setImageDrawable(new PrinterIcon(a.dp(22), MainActivity.INK));
        set.setScaleType(ImageView.ScaleType.CENTER);
        set.setBackground(a.pressable(Color.WHITE, 0xFFE5E7EB, 0xFFD1D5DB, a.dp(8)));
        set.setContentDescription("เครื่องพิมพ์");
        set.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { showSettings(); } });
        r.addView(set, new LinearLayout.LayoutParams(a.dp(48), a.dp(36)));
        draw();
        return r;
    }

    /** The dot says the state: grey = no printer chosen, green = ready, blue = working, red = failed. */
    private void draw() {
        if (status != null) {
            int st = printer.state();
            String name = printer.chosen() ? printer.name(printer.kind()) : "";
            String s = st != Printer.NONE ? printer.message() : name.isEmpty() ? "ยังไม่ได้เลือกเครื่องพิมพ์" : name;
            boolean ready = st == Printer.NONE && !name.isEmpty();
            status.setMaxLines(ready ? 1 : 4); // a long printer name is cut, the MAC address never
            status.setText(s);
            mac.setText(ready ? printer.mac().replace("MAC address: ", "") : "");
            mac.setVisibility(mac.length() == 0 ? View.GONE : View.VISIBLE);
            status.setTextColor(st == Printer.FAILED ? MainActivity.BAD : st == Printer.DONE ? MainActivity.OK : st == Printer.WAIT ? BLUE : MainActivity.INK);
            dot.setTextColor(st == Printer.FAILED ? MainActivity.BAD : st == Printer.WAIT ? BLUE : name.isEmpty() ? 0xFF9CA3AF : MainActivity.OK);
            dot.setContentDescription(ready ? "พร้อมพิมพ์" : "");
            again.setVisibility(st == Printer.FAILED && !printer.retry().isEmpty() ? View.VISIBLE : View.GONE);
        }
        if (setName != null) {
            String k = wantKind != null ? wantKind : printer.kind();
            String now = printer.address(k).isEmpty() ? "ยังไม่ได้เลือกเครื่องพิมพ์" : printer.name(k)
                    + (printer.message().contains(printer.address(k)) ? "" : "\n" + ("usb".equals(k) ? "" : "MAC address: ") + printer.address(k));
            setName.setText(now + (printer.message().isEmpty() || printer.address(k).isEmpty() ? "" : "\n" + printer.message()));
            setName.setTextColor(printer.state() == Printer.FAILED ? MainActivity.BAD : MainActivity.INK);
        }
    }

    @Override public void onPrinterChanged() {
        draw();
        if (printer.state() == Printer.FAILED && lastState != Printer.FAILED) a.buzz(MainActivity.R_BAD);
        lastState = printer.state();
    }

    // ------------------------------------------------------------------ "print the label?"

    /** The (empty) place of the question; it is filled by ask(). */
    LinearLayout askView() {
        askBox = a.vbox();
        askBox.setVisibility(View.GONE);
        return askBox;
    }

    boolean asking() { return askBox != null && askBox.getTag() != null; }

    void close() {
        if (askBox == null) return;
        askBox.removeAllViews();
        askBox.setTag(null);
        askBox.setVisibility(View.GONE);
    }

    /** labels = [{ id, box_no, waybill_no }] of the answer of a Ref Check; warn: labels that must not be printed, or null. */
    void ask(JSONArray labels, String warn) {
        close();
        boolean none = labels == null || labels.length() == 0;
        if (askBox == null || (none && warn == null)) return;
        askBox.setBackground(a.round(none ? 0xFFFEF2F2 : 0xFFEFF6FF, a.dp(12), none ? 0xFFF87171 : 0xFF60A5FA));
        askBox.setPadding(a.dp(12), a.dp(8), a.dp(12), a.dp(10));
        askBox.setVisibility(View.VISIBLE);
        if (warn != null) {
            TextView w = a.text(warn, 14, 0xFF991B1B, true);
            w.setMaxLines(6);
            askBox.addView(w);
        }
        if (none) return;
        askBox.addView(a.text("พิมพ์ waybill label?" + (labels.length() > 1 ? " (" + labels.length() + " ใบ)" : ""), 17, MainActivity.INK, true));
        LinearLayout rows = a.vbox();
        for (int i = 0; i < labels.length(); i++) {
            JSONObject l = labels.optJSONObject(i);
            Printer.Label lb = new Printer.Label(l.optLong("id"), l.optString("box_no"), l.optString("waybill_no"));
            View row;
            if (labels.length() == 1) row = a.text("Box No. " + lb.box + " · Waybill No. " + lb.waybill, 13, MainActivity.INK, false);
            else {
                CheckBox c = a.check(lb.waybill, true);
                c.setPadding(a.dp(4), a.dp(5), 0, a.dp(5));
                c.setFocusable(false); // the focus stays in the scan field
                row = c;
            }
            row.setTag(lb);
            rows.addView(row);
        }
        if (labels.length() == 1) askBox.addView(rows);
        final LinearLayout list = rows;
        LinearLayout btns = a.hbox();
        Button yes = a.button("ใช่ (Enter)", BLUE, Color.WHITE, false), no = a.button("ไม่ใช่", Color.WHITE, MainActivity.INK, true);
        yes.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { answer(list); } });
        no.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { close(); a.refocus(); } });
        btns.addView(yes, new LinearLayout.LayoutParams(0, a.dp(48), 1.6f));
        LinearLayout.LayoutParams np = new LinearLayout.LayoutParams(0, a.dp(48), 1);
        np.leftMargin = a.dp(8);
        btns.addView(no, np);
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(-1, -2);
        bp.topMargin = a.dp(6);
        askBox.addView(btns, bp);
        if (labels.length() > 1) { // under the buttons: on a small screen the list is cut off and not the answer
            ScrollView sv = new ScrollView(a);
            sv.setFocusable(false);
            sv.addView(rows);
            askBox.addView(sv, new LinearLayout.LayoutParams(-1, labels.length() > 3 ? a.dp(112) : -2));
        }
        askBox.setTag(rows);
        askedAt = SystemClock.uptimeMillis();
    }

    /** Enter on the empty scan field. The second Enter some scanners send after a number must not print: it comes at once. */
    void enter() {
        if (asking() && SystemClock.uptimeMillis() - askedAt > 500) answer((LinearLayout) askBox.getTag());
    }

    private void answer(LinearLayout rows) {
        List<Printer.Label> picked = new ArrayList<>();
        for (int i = 0; i < rows.getChildCount(); i++) {
            View v = rows.getChildAt(i);
            if (!(v instanceof CheckBox) || ((CheckBox) v).isChecked()) picked.add((Printer.Label) v.getTag());
        }
        close();
        a.refocus();
        if (picked.isEmpty()) return;
        printer.print(picked);
        if (!printer.chosen()) showSettings();
    }

    // ------------------------------------------------------------------ settings

    private void showSettings() {
        if (settings != null && settings.isShowing()) return;
        wantKind = printer.kind();
        LinearLayout box = a.vbox();
        box.setPadding(a.dp(18), a.dp(6), a.dp(18), 0);
        box.addView(a.text("เชื่อมต่อผ่าน", 13, MainActivity.MUTED, true));
        final LinearLayout kinds = a.hbox();
        final String[] names = {"SPP", "BLE", "USB"};
        for (int i = 0; i < names.length; i++) {
            final int at = i;
            Button b = a.chip(names[i], Printer.KINDS[i].equals(wantKind));
            b.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    wantKind = Printer.KINDS[at];
                    for (int k = 0; k < names.length; k++) a.styleChip((Button) kinds.getChildAt(k), k == at);
                    // a printer chosen before for this way of connecting is used again at once
                    if (!printer.address(wantKind).isEmpty()) printer.choose(wantKind, printer.address(wantKind), printer.name(wantKind));
                    draw();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, a.dp(42), 1);
            if (i > 0) lp.leftMargin = a.dp(6);
            kinds.addView(b, lp);
        }
        box.addView(kinds, gap(4));
        setName = a.text("", 14, MainActivity.INK, true);
        box.addView(setName, gap(8));
        box.addView(action("เลือกเครื่องพิมพ์", new Runnable() { @Override public void run() { pick(); } }), gap(8));
        final List<EditText> fields = new ArrayList<>();
        final CheckBox fast = a.check("ส่งเฉพาะส่วนที่มีหมึก (เร็ว)", prefs.getBoolean("xp_fast", true));
        final Runnable save = new Runnable() {
            @Override public void run() {
                SharedPreferences.Editor ed = prefs.edit().putBoolean("xp_fast", fast.isChecked());
                for (int i = 0; i < Printer.FIELDS.length; i++) {
                    String v = Printer.limit(Printer.FIELDS[i], fields.get(i).getText().toString());
                    ed.putString("xp_" + Printer.FIELDS[i][0], v);
                    fields.get(i).setText(v);
                }
                ed.apply();
            }
        };
        LinearLayout two = a.hbox();
        LinearLayout.LayoutParams half = new LinearLayout.LayoutParams(0, a.dp(44), 1), half2 = new LinearLayout.LayoutParams(0, a.dp(44), 1);
        half2.leftMargin = a.dp(6);
        two.addView(action("พิมพ์ทดสอบ", new Runnable() { @Override public void run() { save.run(); printer.test(); } }), half);
        two.addView(action("ตัดการเชื่อมต่อ", new Runnable() { @Override public void run() { printer.disconnect(); } }), half2);
        box.addView(two, gap(6));

        box.addView(a.text("ตั้งค่าการพิมพ์", 13, MainActivity.MUTED, true), gap(14));
        for (String[] f : Printer.FIELDS) {
            LinearLayout r = a.hbox();
            r.setGravity(Gravity.CENTER_VERTICAL);
            r.addView(a.text(f[1], 14, MainActivity.INK, false), new LinearLayout.LayoutParams(0, -2, 1));
            EditText e = new EditText(a);
            e.setSingleLine(true);
            e.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL | InputType.TYPE_NUMBER_FLAG_SIGNED);
            e.setText(printer.field(f[0]));
            e.setGravity(Gravity.CENTER);
            fields.add(e);
            r.addView(e, new LinearLayout.LayoutParams(a.dp(76), -2));
            box.addView(r);
        }
        box.addView(fast);
        TextView note = a.text("ค่าเหล่านี้เก็บไว้ในเครื่องนี้ แยกจากที่บันทึกไว้กับบัญชีบนเว็บ", 12, MainActivity.MUTED, false);
        note.setPadding(0, a.dp(4), 0, a.dp(8));
        box.addView(note);
        ScrollView sv = new ScrollView(a);
        sv.addView(box);
        settings = new AlertDialog.Builder(a).setTitle("เครื่องพิมพ์ XP-420B").setView(sv)
                .setPositiveButton("บันทึก", new DialogInterface.OnClickListener() { @Override public void onClick(DialogInterface d, int w) { save.run(); } })
                .setNegativeButton("ปิด", null).create();
        settings.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override public void onDismiss(DialogInterface d) { settings = null; setName = null; draw(); a.refocus(); }
        });
        settings.show();
        settings.getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        draw();
    }

    private LinearLayout.LayoutParams gap(int top) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = a.dp(top);
        return lp;
    }

    private Button action(String label, final Runnable r) {
        Button b = a.button(label, Color.WHITE, MainActivity.INK, true);
        b.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { r.run(); } });
        return b;
    }

    // ------------------------------------------------------------------ choosing the printer

    private void pick() {
        List<String> need = new ArrayList<>();
        if (!"usb".equals(wantKind)) {
            if (Build.VERSION.SDK_INT >= 31) need.add("android.permission.BLUETOOTH_CONNECT");
            if ("ble".equals(wantKind)) {
                if (Build.VERSION.SDK_INT >= 31) need.add("android.permission.BLUETOOTH_SCAN");
                // Android shows nearby Bluetooth devices only to apps with the location permission (12+: both must be asked for)
                need.add(Manifest.permission.ACCESS_FINE_LOCATION);
                if (Build.VERSION.SDK_INT >= 31) need.add(Manifest.permission.ACCESS_COARSE_LOCATION);
            }
        }
        if (Build.VERSION.SDK_INT >= 23) {
            List<String> ask = new ArrayList<>();
            for (String p : need) if (a.checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) ask.add(p);
            if (!ask.isEmpty()) { a.requestPermissions(ask.toArray(new String[0]), REQ_PERMISSION); return; }
        }
        if ("usb".equals(wantKind)) { pickUsb(); return; }
        BluetoothAdapter bt = BluetoothAdapter.getDefaultAdapter();
        if (bt == null) { a.toast("เครื่องนี้ไม่มี Bluetooth"); return; }
        if (!bt.isEnabled()) { open(Settings.ACTION_BLUETOOTH_SETTINGS, "Bluetooth ปิดอยู่ ให้เปิดก่อน"); return; }
        if ("ble".equals(wantKind)) pickBle(bt); else pickSpp(bt);
    }

    /** The answer of the system's permission question. */
    void onPermission(int[] grants) {
        boolean ok = grants.length > 0;
        for (int g : grants) ok &= g == PackageManager.PERMISSION_GRANTED;
        if (ok) { pick(); return; }
        a.toast("ble".equals(wantKind) ? "ต้องอนุญาต Bluetooth และตำแหน่งแบบแม่นยำ (Android ใช้สิทธิ์นี้ในการค้นหา Bluetooth)" : "ต้องอนุญาตให้ใช้ Bluetooth ก่อน");
    }

    private void open(String action, String why) {
        a.toast(why);
        try { a.startActivity(new Intent(action)); } catch (Exception ignored) {}
    }

    private void chose(String kind, String address, String name) {
        printer.choose(kind, address, name);
        draw();
        printer.check();
    }

    private static boolean looksLikePrinter(String name) { return name != null && name.toLowerCase().matches(".*(xp-?\\d|printer|xprinter).*"); }

    /** SPP: a printer paired in the settings of Android. */
    private void pickSpp(BluetoothAdapter bt) {
        final List<String[]> found = new ArrayList<>();
        for (BluetoothDevice d : bt.getBondedDevices()) {
            String[] x = {d.getAddress(), d.getName() == null ? d.getAddress() : d.getName()};
            if (looksLikePrinter(x[1])) found.add(0, x); else found.add(x);
        }
        String[] items = new String[found.size()];
        for (int i = 0; i < items.length; i++) items[i] = found.get(i)[1] + "\n" + found.get(i)[0];
        AlertDialog.Builder b = new AlertDialog.Builder(a).setTitle(items.length > 0 ? "เครื่องที่จับคู่ (pair) ไว้แล้ว" : "ยังไม่มีเครื่องที่จับคู่ (pair) ไว้")
                .setNeutralButton("จับคู่เครื่องใหม่", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int w) { open(Settings.ACTION_BLUETOOTH_SETTINGS, "จับคู่กับ XP-420B แล้วกลับมาเลือกในแอป"); }
                }).setNegativeButton("ปิด", null);
        if (items.length > 0) b.setItems(items, new DialogInterface.OnClickListener() {
            @Override public void onClick(DialogInterface d, int i) { chose("spp", found.get(i)[0], found.get(i)[1]); }
        });
        b.show();
    }

    /** BLE: no pairing; the printers found nearby. The address is kept, so the printer is chosen only once. */
    private void pickBle(BluetoothAdapter bt) {
        LocationManager lm = (LocationManager) a.getSystemService(Context.LOCATION_SERVICE);
        if (lm != null && !lm.isProviderEnabled(LocationManager.GPS_PROVIDER) && !lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
            open(Settings.ACTION_LOCATION_SOURCE_SETTINGS, "เปิด \"ตำแหน่ง\" (Location) ก่อน Android จึงจะค้นหา Bluetooth ได้");
            return;
        }
        final BluetoothLeScanner scanner = bt.getBluetoothLeScanner();
        if (scanner == null) { a.toast("เครื่องนี้ค้นหา BLE ไม่ได้"); return; }
        final LinearLayout rows = a.vbox();
        rows.setPadding(a.dp(14), a.dp(6), a.dp(14), a.dp(6));
        final TextView hint = a.text("กำลังค้นหา... ให้เครื่องพิมพ์เปิดอยู่ และไม่มีเครื่องอื่นเชื่อมต่ออยู่", 13, MainActivity.MUTED, false);
        rows.addView(hint);
        ScrollView sv = new ScrollView(a);
        sv.addView(rows);
        final AlertDialog dlg = new AlertDialog.Builder(a).setTitle("เลือกเครื่องพิมพ์ BLE").setView(sv).setNegativeButton("ปิด", null).create();
        final ScanCallback cb = new ScanCallback() {
            private final List<String> seen = new ArrayList<>();
            @Override public void onScanResult(int type, ScanResult r) {
                final String mac = r.getDevice().getAddress();
                String n = r.getScanRecord() != null ? r.getScanRecord().getDeviceName() : null;
                final String name = n != null ? n : r.getDevice().getName();
                if (name == null || name.isEmpty() || seen.contains(mac)) return; // devices without a name are never the printer
                seen.add(mac);
                boolean first = looksLikePrinter(name);
                Button b = action(name + "\n" + mac, new Runnable() { @Override public void run() { dlg.dismiss(); chose("ble", mac, name); } });
                if (first) b.setTextColor(BLUE);
                LinearLayout.LayoutParams lp = gap(6);
                lp.height = ViewGroup.LayoutParams.WRAP_CONTENT;
                rows.addView(b, first ? 1 : rows.getChildCount(), lp);
            }
            @Override public void onScanFailed(int code) { hint.setText("ค้นหาไม่ได้ (" + code + ") ปิดแล้วเปิด Bluetooth ของเครื่องนี้ใหม่"); }
        };
        dlg.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override public void onDismiss(DialogInterface d) { try { scanner.stopScan(cb); } catch (Exception ignored) {} }
        });
        dlg.show();
        printer.disconnect(); // a printer in use does not show itself
        scanner.startScan(null, new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build(), cb);
    }

    private void pickUsb() {
        final List<UsbDevice> found = Printer.usbPrinters(a);
        if (found.isEmpty()) { a.toast("ไม่พบเครื่องพิมพ์ USB ให้ตรวจสาย OTG และเปิดเครื่องพิมพ์"); return; }
        if (found.size() == 1) { allowUsb(found.get(0)); return; }
        String[] items = new String[found.size()];
        for (int i = 0; i < items.length; i++) items[i] = usbName(found.get(i));
        new AlertDialog.Builder(a).setTitle("เลือกเครื่องพิมพ์ USB").setNegativeButton("ปิด", null)
                .setItems(items, new DialogInterface.OnClickListener() { @Override public void onClick(DialogInterface d, int i) { allowUsb(found.get(i)); } }).show();
    }

    private static String usbName(UsbDevice d) { return "USB " + (d.getProductName() != null ? d.getProductName() : Printer.usbId(d)); }

    /** Android asks once whether the app may use the printer. */
    private void allowUsb(final UsbDevice d) {
        final UsbManager m = (UsbManager) a.getSystemService(Context.USB_SERVICE);
        if (m.hasPermission(d)) { chose("usb", Printer.usbId(d), usbName(d)); return; }
        if (usbReceiver != null) try { a.unregisterReceiver(usbReceiver); } catch (Exception ignored) {}
        usbReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context c, Intent i) {
                try { a.unregisterReceiver(this); } catch (Exception ignored) {}
                usbReceiver = null;
                if (m.hasPermission(d)) chose("usb", Printer.usbId(d), usbName(d)); else a.toast("ยังไม่ได้อนุญาตให้ใช้เครื่องพิมพ์ USB");
            }
        };
        a.registerScan(usbReceiver, new IntentFilter(USB_ACTION));
        // the answer is read from hasPermission(), so the intent needs no extras and can be immutable (needed from Android 12)
        m.requestPermission(d, PendingIntent.getBroadcast(a, 0, new Intent(USB_ACTION).setPackage(a.getPackageName()), Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0));
    }
}
