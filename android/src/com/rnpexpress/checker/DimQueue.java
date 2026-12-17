package com.rnpexpress.checker;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.media.ExifInterface;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * บันทึก Dimension: the boxes saved on this handheld that are not in Google Drive yet. Runs on its own thread, so the next
 * box can be scanned while earlier ones upload. Each item: the photo (files/dim/YYYYMMDD_<box>.jpg) is sent with the numbers
 * to POST /api/dimension ("send"), then the server uploads it to Google Drive; GET /api/dimension/status tells when the link
 * is in img_url ("wait" -> done). Then the photo is deleted from the handheld and the listener shows "upload done".
 * The queue is kept in files/dim/queue.json: it goes on after the app is closed or the network is back.
 */
final class DimQueue {
    interface Listener {
        void onQueueChanged();
        void onSent(Item it);
        void onUploaded(Item it);
        void onRejected(Item it, String msg);
        void onAuthLost(String msg);
        void onCert(Exception e);
    }

    static final class Item {
        String key, box, file, state = "send", msg = "", imgName = "", imgUrl = "";
        double w, l, wd, h;
        long id, rev, at;
        boolean over;

        JSONObject json() throws Exception {
            return new JSONObject().put("key", key).put("box", box).put("file", file).put("state", state).put("msg", msg)
                    .put("w", w).put("l", l).put("wd", wd).put("h", h).put("id", id).put("rev", rev).put("at", at)
                    .put("imgName", imgName).put("over", over);
        }

        static Item of(JSONObject o) {
            Item i = new Item();
            i.key = o.optString("key"); i.box = o.optString("box"); i.file = o.optString("file"); i.state = o.optString("state", "send");
            i.msg = o.optString("msg"); i.w = o.optDouble("w"); i.l = o.optDouble("l"); i.wd = o.optDouble("wd"); i.h = o.optDouble("h");
            i.id = o.optLong("id"); i.rev = o.optLong("rev"); i.at = o.optLong("at"); i.imgName = o.optString("imgName"); i.over = o.optBoolean("over");
            return i;
        }
    }

    private final File dir, store;
    private final Api api;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final List<Item> items = new ArrayList<>();
    private volatile Listener listener;
    private Thread thread;
    private int fails;

    DimQueue(File filesDir, Api api) {
        this.dir = new File(filesDir, "dim");
        this.dir.mkdirs();
        this.store = new File(dir, "queue.json");
        this.api = api;
        load();
    }

    File dir() { return dir; }

    void setListener(Listener l) { listener = l; }

    synchronized List<Item> snapshot() { return new ArrayList<>(items); }

    synchronized int pending() { return items.size(); }

    /** A new box: photo already in files/dim/. */
    void add(Item it) {
        synchronized (this) {
            // the same box saved again before the first one reached the server: the newer one replaces it
            for (int i = items.size() - 1; i >= 0; i--) {
                Item o = items.get(i);
                if (o.box.equals(it.box) && "send".equals(o.state)) { items.remove(i); if (!o.file.equals(it.file)) new File(dir, o.file).delete(); }
            }
            items.add(it);
            save();
            notifyAll();
        }
        changed();
        start();
    }

    /** Wake the thread now (back to the screen, network back). */
    synchronized void kick() { fails = 0; notifyAll(); start(); }

    synchronized void start() {
        if (thread != null && thread.isAlive()) return;
        if (items.isEmpty()) return;
        thread = new Thread(new Runnable() { @Override public void run() { loop(); } }, "dim-upload");
        thread.setDaemon(true);
        thread.start();
    }

    private void loop() {
        while (true) {
            Item next = null; boolean waiting = false;
            synchronized (this) {
                if (items.isEmpty()) { thread = null; return; }
                for (Item i : items) {
                    if ("send".equals(i.state)) { if (next == null) next = i; }
                    else waiting = true;
                }
            }
            boolean ok = true;
            if (next != null) ok = send(next);
            if (next == null || !ok) {
                if (waiting) poll();
                synchronized (this) {
                    try { wait(next != null && !ok ? Math.min(60000, 5000L * (1 << Math.min(fails, 4))) : 3000); } catch (InterruptedException e) { thread = null; return; }
                }
            }
        }
    }

    /** POST the box to the server. false = try again later (network). */
    private boolean send(final Item it) {
        File f = new File(dir, it.file);
        try {
            byte[] jpeg = read(f);
            JSONObject d = api.postPhoto("/api/dimension", new String[][]{
                    {"box_no", it.box}, {"weight", num(it.w)}, {"length", num(it.l)}, {"width", num(it.wd)}, {"height", num(it.h)}, {"source", "android"},
            }, "photo", it.file, jpeg);
            synchronized (this) {
                it.id = d.optLong("id"); it.rev = d.optLong("rev"); it.box = d.optString("box_no", it.box);
                it.imgName = d.optString("img_name"); it.over = d.optBoolean("overwritten"); it.state = "wait"; it.msg = "";
                fails = 0;
                save();
            }
            ui.post(new Runnable() { @Override public void run() { Listener l = listener; if (l != null) { l.onSent(it); l.onQueueChanged(); } } });
            return true;
        } catch (final Api.HttpError e) {
            if (e.status == 401 || "auth".equals(e.code) || "status".equals(e.code)) {
                ui.post(new Runnable() { @Override public void run() { Listener l = listener; if (l != null) l.onAuthLost(e.getMessage()); } });
                synchronized (this) { fails++; it.msg = e.getMessage(); }
                return false;
            }
            if (e.status == 400) {
                // refused (a value is wrong): out of the queue, the user saves this box again
                synchronized (this) { items.remove(it); save(); }
                f.delete();
                ui.post(new Runnable() { @Override public void run() { Listener l = listener; if (l != null) { l.onRejected(it, e.getMessage()); l.onQueueChanged(); } } });
                return true;
            }
            synchronized (this) { fails++; it.msg = e.getMessage(); save(); }
            changed();
            return false;
        } catch (java.io.FileNotFoundException e) {
            synchronized (this) { items.remove(it); save(); }
            ui.post(new Runnable() { @Override public void run() { Listener l = listener; if (l != null) { l.onRejected(it, "ไม่พบไฟล์รูปในเครื่อง"); l.onQueueChanged(); } } });
            return true;
        } catch (final Api.UntrustedCert e) {
            synchronized (this) { fails++; it.msg = "ยังไม่ได้ยืนยันใบรับรองของเซิร์ฟเวอร์"; }
            ui.post(new Runnable() { @Override public void run() { Listener l = listener; if (l != null) { l.onCert(e); l.onQueueChanged(); } } });
            return false;
        } catch (Exception e) {
            synchronized (this) { fails++; it.msg = "ส่งไม่ได้ จะลองใหม่อัตโนมัติ (" + e.getClass().getSimpleName() + ")"; save(); }
            changed();
            return false;
        }
    }

    /** Ask the server which uploads to Google Drive are done. */
    private void poll() {
        StringBuilder q = new StringBuilder();
        synchronized (this) {
            for (Item i : items) if (!"send".equals(i.state)) q.append(q.length() > 0 ? "," : "").append(i.id).append(':').append(i.rev);
        }
        if (q.length() == 0) return;
        try {
            JSONObject d = api.get("/api/dimension/status?ids=" + q);
            JSONArray a = d.optJSONArray("items");
            final List<Item> done = new ArrayList<>();
            boolean any = false;
            synchronized (this) {
                for (int k = 0; a != null && k < a.length(); k++) {
                    JSONObject s = a.optJSONObject(k);
                    for (Item i : items) {
                        if (i.id != s.optLong("id") || i.rev != s.optLong("rev") || "send".equals(i.state)) continue;
                        String st = s.optString("status");
                        if ("done".equals(st) || "replaced".equals(st) || "gone".equals(st)) {
                            i.state = "done"; i.imgUrl = s.optString("img_url"); if (!s.isNull("img_name")) i.imgName = s.optString("img_name");
                            i.msg = "replaced".equals(st) ? "ถูกบันทึกทับแล้ว" : "";
                            done.add(i);
                        } else {
                            String m = "error".equals(st) ? s.optString("error") : (d.optBoolean("drive", true) ? "" : "server ยังไม่ได้ตั้งค่า Google Drive");
                            if (!m.equals(i.msg) || !st.equals(i.state)) any = true;
                            i.state = "error".equals(st) ? "error" : "wait"; i.msg = m;
                        }
                    }
                }
                for (Item i : done) { items.remove(i); new File(dir, i.file).delete(); } // in Google Drive now: free the space
                if (!done.isEmpty() || any) save();
            }
            if (!done.isEmpty() || any) ui.post(new Runnable() {
                @Override public void run() {
                    Listener l = listener; if (l == null) return;
                    for (Item i : done) if (i.msg.isEmpty()) l.onUploaded(i);
                    l.onQueueChanged();
                }
            });
        } catch (Exception ignored) {}
    }

    private void changed() { ui.post(new Runnable() { @Override public void run() { Listener l = listener; if (l != null) l.onQueueChanged(); } }); }

    private void load() {
        try {
            JSONArray a = new JSONArray(new String(read(store), "UTF-8"));
            for (int i = 0; i < a.length(); i++) {
                Item it = Item.of(a.getJSONObject(i));
                if (new File(dir, it.file).exists() || !"send".equals(it.state)) items.add(it);
            }
        } catch (Exception ignored) {}
    }

    private void save() {
        try {
            JSONArray a = new JSONArray();
            for (Item i : items) a.put(i.json());
            File tmp = new File(dir, "queue.json.tmp");
            FileOutputStream o = new FileOutputStream(tmp);
            o.write(a.toString().getBytes("UTF-8"));
            o.close();
            tmp.renameTo(store);
        } catch (Exception ignored) {}
    }

    static String num(double v) { return String.format(Locale.US, "%.2f", v); }

    static byte[] read(File f) throws Exception {
        FileInputStream in = new FileInputStream(f);
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream((int) Math.max(1024, f.length()));
            byte[] b = new byte[16384];
            for (int n; (n = in.read(b)) > 0; ) out.write(b, 0, n);
            return out.toByteArray();
        } finally { in.close(); }
    }

    /**
     * The camera's photo made smaller for the upload: longest side 1600 px, upright (EXIF), JPEG 85. Written to out;
     * the camera's file is deleted. Returns a small bitmap for the preview.
     */
    static Bitmap prepare(File raw, File out) throws Exception {
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(raw.getPath(), o);
        if (o.outWidth <= 0) throw new Exception("อ่านรูปไม่ได้");
        int sample = 1;
        while (Math.max(o.outWidth, o.outHeight) / (sample * 2) >= 1600) sample *= 2;
        BitmapFactory.Options d = new BitmapFactory.Options();
        d.inSampleSize = sample;
        Bitmap b = BitmapFactory.decodeFile(raw.getPath(), d);
        if (b == null) throw new Exception("อ่านรูปไม่ได้");
        int rot = 0;
        try {
            int ori = new ExifInterface(raw.getPath()).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            rot = ori == ExifInterface.ORIENTATION_ROTATE_90 ? 90 : ori == ExifInterface.ORIENTATION_ROTATE_180 ? 180 : ori == ExifInterface.ORIENTATION_ROTATE_270 ? 270 : 0;
        } catch (Exception ignored) {}
        float k = Math.min(1f, 1600f / Math.max(b.getWidth(), b.getHeight()));
        if (k < 1f || rot != 0) {
            Matrix m = new Matrix();
            m.postScale(k, k);
            m.postRotate(rot);
            Bitmap r = Bitmap.createBitmap(b, 0, 0, b.getWidth(), b.getHeight(), m, true);
            if (r != b) b.recycle();
            b = r;
        }
        FileOutputStream os = new FileOutputStream(out);
        try { b.compress(Bitmap.CompressFormat.JPEG, 85, os); } finally { os.close(); }
        raw.delete();
        float p = 360f / Math.max(b.getWidth(), b.getHeight());
        Bitmap small = Bitmap.createScaledBitmap(b, Math.max(1, Math.round(b.getWidth() * p)), Math.max(1, Math.round(b.getHeight() * p)), true);
        if (small != b) b.recycle();
        return small;
    }
}
