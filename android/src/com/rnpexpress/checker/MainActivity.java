package com.rnpexpress.checker;

import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.graphics.Bitmap;
import android.provider.MediaStore;
import android.widget.ImageView;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Vibrator;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.lang.reflect.Method;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Single-screen Checker for handheld scanners: Ref Check and Cross Ref Check against the packing server.
 * Input comes from a keyboard-wedge scanner (keystrokes + Enter/Tab), scanner broadcast intents
 * (Zebra DataWedge, Honeywell, Urovo, iData, Chainway, Newland, Sunmi, ...), or typing.
 */
public class MainActivity extends Activity {
    static final int PRI = 0xFFD71920, PRI2 = 0xFFB0141A, OK = 0xFF16A34A, BAD = 0xFFDC2626, NF = 0xFFD97706,
            WAIT = 0xFF475569, INK = 0xFF1D2230, MUTED = 0xFF6B7280, LINE = 0xFFE5E7EB, BG = 0xFFF3F4F6;
    static final int R_OK = 1, R_BAD = 2, R_NF = 3, R_WAIT = 4;

    private SharedPreferences prefs;
    private Api api;
    private final ExecutorService net = Executors.newSingleThreadExecutor();
    private final Handler ui = new Handler(Looper.getMainLooper());
    private Beeper beeper;
    private Vibrator vibrator;

    private FrameLayout root;
    private View alertFrame;
    private ObjectAnimator alertAnim;
    private boolean checkerShown;

    // login screen
    private EditText loginInput;
    private TextView loginStatus;

    // checker screen
    private String tab;
    private EditText refQ, c1;
    private LinearLayout slots;
    private TextView slotHint, counts, listTitle, soundBtn, kbBtn;
    private FrameLayout resultBox;
    private ScrollView resultScroll;
    private ListView list;
    private final RowAdapter adapter = new RowAdapter();
    private boolean listIsBox;
    private PrintBar printBar;
    private int refNo; // the last Ref Check: a late answer must not ask about an earlier scan
    private int scanNo;
    private String lastScan = "";
    private long lastScanAt;
    private String lastSummary = "";
    // Cross Ref Check: one scan field, the set being filled (Box No. -> Waybill No. -> Label TW). Changed on the network
    // thread (each scan is sent with the set the previous answer left) and drawn on the UI thread.
    private final Object setLock = new Object();
    private String sBox, sWb, sLabel, sBoxInfo = "", sWbInfo = "", sResult;
    private boolean sDone;
    private final List<String[]> sMism = new ArrayList<>(); // {field, expected}

    // 3. บันทึก Dimension: 1 photo -> 2 Box No -> Weight -> Length -> Width -> Height (Enter moves on) -> 7 save; uploads run in DimQueue
    static final int REQ_PHOTO = 41;
    private DimQueue dimQ;
    private EditText dBox, dW, dL, dWd, dH;
    private EditText[] dF;
    private ImageView dPv;
    private TextView dPvHint, dFn, dMsg, dDup, dTitle;
    private LinearLayout dList, toastBox;
    private File dPhoto;
    private JSONArray dToday = new JSONArray();

    private final BroadcastReceiver scanReceiver = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            String v = Scan.fromIntent(i);
            if (v != null) onScan(v);
        }
    };

    // ------------------------------------------------------------------ lifecycle

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        prefs = getSharedPreferences("rnp", MODE_PRIVATE);
        api = new Api(prefs);
        beeper = new Beeper();
        vibrator = (Vibrator) getSystemService(VIBRATOR_SERVICE);
        scanNo = prefs.getInt("scanNo", 0);
        tab = prefs.getString("tab", "cross");
        dimQ = new DimQueue(getFilesDir(), api);
        dimQ.setListener(dimListener);
        printBar = new PrintBar(this, prefs, new Printer(this, prefs, api));

        root = new FrameLayout(this);
        setContentView(root);
        alertFrame = new View(this);
        alertFrame.setAlpha(0f);
        alertFrame.setClickable(false);

        if (Scan.isZebra() && !prefs.getBoolean("dwDone", false)) {
            Scan.configureDataWedge(this);
            prefs.edit().putBoolean("dwDone", true).apply();
        }
        if (prefs.getString("token", "").isEmpty()) showLogin(null); else showChecker();
        handleLink(getIntent());
    }

    @Override protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        setIntent(i);
        handleLink(i);
    }

    @Override protected void onResume() {
        super.onResume();
        registerScanReceiver();
        if (Scan.isHoneywell()) Scan.claimHoneywell(this, true);
        if (prefs.getBoolean("keepOn", true)) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (checkerShown) { refocus(); refreshLogs(0); if (isDim()) refreshDimToday(); }
        dimQ.kick(); // boxes saved earlier that are not in Google Drive yet go on uploading
    }

    @Override protected void onPause() {
        super.onPause();
        try { unregisterReceiver(scanReceiver); } catch (Exception ignored) {}
        if (Scan.isHoneywell()) Scan.claimHoneywell(this, false);
    }

    @Override protected void onDestroy() {
        super.onDestroy();
        net.shutdownNow();
        printBar.destroy();
        beeper.release();
    }

    private void registerScanReceiver() { registerScan(scanReceiver, Scan.filter()); }

    void registerScan(BroadcastReceiver scanReceiver, IntentFilter f) {
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                // Android 13+ requires RECEIVER_EXPORTED (0x2) for broadcasts from the scanner service
                Method m = Context.class.getMethod("registerReceiver", BroadcastReceiver.class, IntentFilter.class, int.class);
                m.invoke(this, scanReceiver, f, 2);
                return;
            }
        } catch (Exception ignored) {}
        registerReceiver(scanReceiver, f);
    }

    @Override public void onRequestPermissionsResult(int req, String[] names, int[] grants) {
        if (req == PrintBar.REQ_PERMISSION) printBar.onPermission(grants);
    }

    private void handleLink(Intent i) {
        Uri u = i != null ? i.getData() : null;
        if (u == null || !"rnpchecker".equals(u.getScheme())) return;
        String code = Scan.pairCode(u.getQueryParameter("code"));
        i.setData(null);
        if (code != null) pair(code);
    }

    // Scanner keystrokes that land while no text field has focus (e.g. after tapping a button) go to the active field.
    @Override public boolean dispatchKeyEvent(KeyEvent e) {
        View f = getWindow().getDecorView().findFocus();
        if (!(f instanceof EditText) && (e.isPrintingKey() || isEnter(e.getKeyCode()))) {
            EditText t = checkerShown ? activeField() : loginInput;
            if (t != null) {
                t.requestFocus();
                return t.dispatchKeyEvent(e);
            }
        }
        return super.dispatchKeyEvent(e);
    }

    private static boolean isEnter(int k) {
        return k == KeyEvent.KEYCODE_ENTER || k == KeyEvent.KEYCODE_NUMPAD_ENTER || k == KeyEvent.KEYCODE_TAB;
    }

    /** A scan delivered by broadcast intent. */
    private void onScan(String raw) {
        long now = System.currentTimeMillis();
        if (raw.equals(lastScan) && now - lastScanAt < 400) return; // same scan via wedge + intent
        lastScan = raw; lastScanAt = now;
        String code = checkerShown ? Scan.switchCode(raw) : Scan.loginCode(raw);
        if (code != null) { askSwitchUser(code); return; }
        if (!checkerShown) {
            if (loginStatus != null) status(loginStatus, "นี่ไม่ใช่ QR สำหรับเข้าสู่ระบบ กรุณายิง QR จากหน้าเว็บ", BAD);
            buzz(R_BAD);
            return;
        }
        if (isDim() && dimAsking()) { buzz(R_BAD); return; } // answer "บันทึก?" first
        EditText t = isDim() ? dBox : activeField();
        t.setText(raw.replaceAll("[\\r\\n\\t]", "")); // a CR/LF suffix would make the field's text watcher submit a second time
        submit(t);
    }

    // ------------------------------------------------------------------ login

    private void showLogin(String msg) {
        checkerShown = false;
        root.removeAllViews();
        LinearLayout page = vbox();
        page.setBackgroundColor(BG);
        page.addView(topBar("RNP Checker", "เข้าสู่ระบบ", false));

        ScrollView sv = new ScrollView(this);
        LinearLayout body = vbox();
        body.setPadding(dp(16), dp(16), dp(16), dp(16));
        sv.addView(body);
        page.addView(sv, new LinearLayout.LayoutParams(-1, 0, 1));

        LinearLayout card = card();
        card.addView(text("ยิง QR เพื่อเข้าสู่ระบบ", 22, INK, true));
        TextView how = text("1. บนคอมพิวเตอร์ เข้าเว็บ Packing แล้วเลือกเมนู \"แอป Android (Checker)\"\n" +
                "2. ยิงบาร์โค้ด QR ที่แสดงบนหน้าจอด้วยเครื่องนี้ หรือพิมพ์รหัส 6 หลักแล้วกด Enter", 16, INK, false);
        how.setPadding(0, dp(8), 0, dp(12));
        how.setLineSpacing(dp(3), 1);
        card.addView(how);
        loginInput = scanField("ยิง QR / รหัส 6 หลัก");
        loginInput.setShowSoftInputOnFocus(true); // the code can be typed too
        card.addView(loginInput, new LinearLayout.LayoutParams(-1, dp(56)));
        loginStatus = text(msg != null ? msg : "", 15, msg != null ? BAD : MUTED, true);
        loginStatus.setPadding(0, dp(10), 0, 0);
        card.addView(loginStatus);
        body.addView(card);

        LinearLayout alt = card();
        alt.addView(text("หรือ", 14, MUTED, false));
        Button g = button("เข้าสู่ระบบด้วย Google ผ่านเบราว์เซอร์", Color.WHITE, INK, true);
        g.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(api.server() + "/app/login")));
                } catch (Exception e) {
                    toast("ไม่พบเบราว์เซอร์ในเครื่อง");
                }
            }
        });
        alt.addView(g, new LinearLayout.LayoutParams(-1, dp(52)));
        TextView gNote = text("ใช้ได้เฉพาะเครื่องที่เข้า packing.rnpexpress.co.th ได้ ถ้าไม่ได้ให้ใช้วิธียิง QR ด้านบน", 12, MUTED, false);
        gNote.setPadding(0, dp(4), 0, 0);
        alt.addView(gNote);
        TextView srv = text("เซิร์ฟเวอร์: " + api.server(), 14, MUTED, false);
        srv.setPadding(0, dp(12), 0, 0);
        alt.addView(srv);
        Button chg = button("ตั้งค่า", Color.WHITE, INK, true);
        chg.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showSettings(); }
        });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-2, dp(44));
        lp.topMargin = dp(8);
        alt.addView(chg, lp);
        body.addView(alt);
        TextView ver = text("RNP Checker v" + BuildInfo.VERSION + " · " + Build.MANUFACTURER + " " + Build.MODEL, 12, MUTED, false);
        ver.setGravity(Gravity.CENTER);
        body.addView(ver);

        root.addView(page);
        root.addView(alertFrame, new FrameLayout.LayoutParams(-1, -1));
        loginInput.requestFocus();
    }

    private void askSwitchUser(final String code) {
        if (!checkerShown) { pair(code); return; }
        new AlertDialog.Builder(this)
                .setTitle("เปลี่ยนผู้ใช้")
                .setMessage("ยิง QR เข้าสู่ระบบ ต้องการเปลี่ยนผู้ใช้จาก " + prefs.getString("email", "") + " หรือไม่?")
                .setPositiveButton("เปลี่ยนผู้ใช้", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int w) { pair(code); }
                })
                .setNegativeButton("ยกเลิก", null)
                .show();
    }

    private void pair(final String code) {
        if (loginStatus != null && !checkerShown) status(loginStatus, "กำลังเข้าสู่ระบบ...", MUTED);
        net.execute(new Runnable() {
            @Override public void run() {
                try {
                    JSONObject body = new JSONObject();
                    body.put("code", code);
                    final JSONObject d = api.postNoAuth("/api/app/token", body);
                    ui.post(new Runnable() {
                        @Override public void run() {
                            prefs.edit().putString("token", d.optString("token"))
                                    .putString("email", d.optString("email"))
                                    .putString("name", d.optString("name")).apply();
                            buzz(R_OK);
                            toast("เข้าสู่ระบบเป็น " + d.optString("email"));
                            showChecker();
                        }
                    });
                } catch (final Exception e) {
                    ui.post(new Runnable() {
                        @Override public void run() {
                            if (e instanceof Api.HttpError) { // never log the current user out because a QR was bad
                                buzz(R_BAD);
                                if (checkerShown) toast(e.getMessage()); else status(loginStatus, e.getMessage(), BAD);
                                return;
                            }
                            onError(e, new Runnable() { @Override public void run() { pair(code); } }, null);
                        }
                    });
                }
            }
        });
    }

    private void logout(String msg) {
        prefs.edit().remove("token").remove("email").remove("name").apply();
        showLogin(msg);
    }

    // ------------------------------------------------------------------ checker screen

    private void showChecker() {
        checkerShown = true;
        root.removeAllViews();
        LinearLayout page = vbox();
        page.setBackgroundColor(BG);
        String who = prefs.getString("name", "");
        String email = prefs.getString("email", "");
        page.addView(topBar("Checker", TextUtils.isEmpty(who) ? email : who + " · " + email, true));

        // tabs
        LinearLayout tabs = hbox();
        tabs.setPadding(dp(8), dp(8), dp(8), 0);
        // Both buttons MATCH_PARENT and no other child: LinearLayout then makes them as tall as the taller one (a label may wrap
        // to 2 lines with a large font). A child of another height (the old 1px gap View) made the row 1px tall in 1.3.1-1.3.4.
        tabs.setBaselineAligned(false);
        tabs.addView(tabButton("1. Ref Check", "ref"), new LinearLayout.LayoutParams(0, -1, 1));
        LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(0, -1, 1);
        cp.leftMargin = dp(8);
        tabs.addView(tabButton("2. Cross Ref Check", "cross"), cp);
        LinearLayout.LayoutParams dp3 = new LinearLayout.LayoutParams(0, -1, 1.15f);
        dp3.leftMargin = dp(8);
        tabs.addView(tabButton("3. บันทึก Dimension", "dim"), dp3);
        page.addView(tabs);
        toastBox = vbox();
        refQ = c1 = null; slots = null; dF = null; resultBox = null; counts = null;
        if (isDim()) {
            buildDim(page);
            root.addView(page);
            root.addView(alertFrame, new FrameLayout.LayoutParams(-1, -1));
            addToastBox();
            refocus();
            return;
        }

        LinearLayout input = card();
        LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(-1, -2);
        ip.setMargins(dp(8), dp(8), dp(8), 0);
        input.setLayoutParams(ip);
        input.setPadding(dp(10), dp(8), dp(10), dp(10));
        refQ = c1 = null; slots = null;
        if (tab.equals("ref")) buildRef(input); else buildCross(input);
        page.addView(input);
        final LinearLayout ask = printBar.askView(); // empty on Cross Ref Check
        if (tab.equals("ref")) {
            LinearLayout.LayoutParams pp = new LinearLayout.LayoutParams(-1, -2);
            pp.setMargins(dp(8), dp(6), dp(8), 0);
            page.addView(printBar.line(), pp);
        }

        // the result panel scrolls inside the space left on screen (large font / long message must not be cut off at the bottom);
        // keeps room for the history title below it
        resultScroll = new ScrollView(this) {
            @Override protected void onMeasure(int w, int h) {
                int mode = MeasureSpec.getMode(h), size = MeasureSpec.getSize(h);
                int below = dp(36);
                if (ask.getVisibility() == VISIBLE) { // "พิมพ์ waybill label?" under the result must stay on the screen
                    ask.measure(MeasureSpec.makeMeasureSpec(MeasureSpec.getSize(w), MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED));
                    below = ask.getMeasuredHeight() + dp(10);
                }
                if (mode != MeasureSpec.UNSPECIFIED) h = MeasureSpec.makeMeasureSpec(Math.max(dp(80), size - below), MeasureSpec.AT_MOST);
                super.onMeasure(w, h);
            }
        };
        resultScroll.setFillViewport(false);
        resultScroll.setVerticalScrollBarEnabled(true);
        resultScroll.setScrollbarFadingEnabled(false);
        resultScroll.setFocusable(false);
        resultBox = new FrameLayout(this);
        resultScroll.addView(resultBox, new FrameLayout.LayoutParams(-1, -2));
        LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(-1, -2);
        rp.setMargins(dp(8), dp(8), dp(8), 0);
        page.addView(resultScroll, rp);
        LinearLayout.LayoutParams kp = new LinearLayout.LayoutParams(-1, -2);
        kp.setMargins(dp(8), dp(8), dp(8), 0);
        page.addView(ask, kp);
        renderIdle();

        counts = text("", 14, INK, true);
        counts.setPadding(dp(12), dp(6), dp(12), 0);
        counts.setVisibility(tab.equals("cross") ? View.VISIBLE : View.GONE);
        page.addView(counts);

        listTitle = text("ประวัติการตรวจวันนี้", 13, MUTED, true);
        listTitle.setPadding(dp(12), dp(8), dp(12), dp(4));
        LinearLayout lt = hbox();
        lt.setGravity(Gravity.CENTER_VERTICAL);
        lt.addView(listTitle, new LinearLayout.LayoutParams(0, -2, 1));
        final Button all = chip("ของทุกคน", prefs.getBoolean("allUsers", false));
        all.setTextSize(12);
        all.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                boolean on = !prefs.getBoolean("allUsers", false);
                prefs.edit().putBoolean("allUsers", on).apply();
                styleChip(all, on);
                listIsBox = false;
                refreshLogs(0);
                refocus();
            }
        });
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(dp(84), dp(28));
        alp.rightMargin = dp(8);
        lt.addView(all, alp);
        page.addView(lt);
        list = new ListView(this);
        list.setAdapter(adapter);
        list.setDivider(new android.graphics.drawable.ColorDrawable(LINE));
        list.setDividerHeight(1);
        list.setBackgroundColor(Color.WHITE);
        list.setFocusable(false);
        list.setItemsCanFocus(false);
        list.setOnItemClickListener(null);
        listIsBox = false;
        adapter.set(new ArrayList<Row>());
        page.addView(list, new LinearLayout.LayoutParams(-1, 0, 1));

        root.addView(page);
        root.addView(alertFrame, new FrameLayout.LayoutParams(-1, -1));
        addToastBox();
        refocus();
        refreshLogs(0);
    }

    private View tabButton(String label, final String key) {
        boolean on = tab.equals(key);
        Button b = button(label, on ? PRI : Color.WHITE, on ? Color.WHITE : INK, !on);
        b.setTextSize(14); // 3 tabs: a label may wrap to 2 lines
        b.setMinHeight(dp(48));
        b.setMinimumHeight(dp(48));
        b.setPadding(dp(6), dp(4), dp(6), dp(4));
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (tab.equals(key)) { refocus(); return; }
                tab = key;
                prefs.edit().putString("tab", key).apply();
                showChecker();
            }
        });
        return b;
    }

    private void buildRef(LinearLayout box) {
        final String[][] types = {{"auto", "อัตโนมัติ"}, {"waybill", "Waybill No."}, {"box", "Box No."}};
        final LinearLayout row = hbox();
        final String cur = prefs.getString("refType", "auto");
        for (final String[] t : types) {
            boolean on = t[0].equals(cur);
            Button b = chip(t[1], on);
            b.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    prefs.edit().putString("refType", t[0]).apply();
                    for (int i = 0; i < types.length; i++) styleChip((Button) row.getChildAt(i), types[i][0].equals(t[0]));
                    refocus();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(40), 1);
            lp.rightMargin = dp(6);
            row.addView(b, lp);
        }
        box.addView(row);
        refQ = scanField("ยิง Waybill / Box No.");
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, dp(60));
        lp.topMargin = dp(8);
        box.addView(refQ, lp);
    }

    private int points() { return prefs.getInt("points", 2) == 3 ? 3 : 2; }

    private void buildCross(LinearLayout box) {
        final LinearLayout row = hbox();
        final int[] modes = {2, 3};
        for (final int m : modes) {
            Button b = chip(m == 2 ? "เช็ค 2 จุด" : "เช็ค 3 จุด", m == points());
            b.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    prefs.edit().putInt("points", m).apply();
                    for (int i = 0; i < modes.length; i++) styleChip((Button) row.getChildAt(i), modes[i] == m);
                    resetSet();
                    drawSlots();
                    c1.setText("");
                    c1.requestFocus();
                }
            });
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(40), 1);
            lp.rightMargin = dp(6);
            row.addView(b, lp);
        }
        Button clear = chip("ล้าง", false);
        clear.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                resetSet();
                drawSlots();
                c1.setText("");
                c1.requestFocus();
                lastSummary = "";
                stopAlert();
                renderIdle();
            }
        });
        row.addView(clear, new LinearLayout.LayoutParams(dp(64), dp(40)));
        box.addView(row);

        c1 = scanField("ยิง Box No. / Waybill No. / Label TW");
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, dp(56));
        lp.topMargin = dp(8);
        box.addView(c1, lp);
        slots = hbox();
        slots.setBaselineAligned(false);
        LinearLayout.LayoutParams sp = new LinearLayout.LayoutParams(-1, -2);
        sp.topMargin = dp(8);
        box.addView(slots, sp);
        slotHint = text("", 12, MUTED, false);
        slotHint.setPadding(dp(2), dp(4), 0, 0);
        box.addView(slotHint);
        drawSlots();
    }

    private void resetSet() {
        synchronized (setLock) {
            sBox = sWb = sLabel = sResult = null;
            sBoxInfo = sWbInfo = "";
            sDone = false;
            sMism.clear();
        }
    }

    /** Status panel: red = not entered yet, green = entered and found, solid red = does not match. */
    private void drawSlots() {
        if (slots == null) return;
        slots.removeAllViews();
        String[] names = {"Box No.", "Waybill No.", "Label TW"};
        String[] vals, infos;
        String result; boolean done; List<String[]> mism;
        synchronized (setLock) {
            vals = new String[]{sBox, sWb, sLabel};
            infos = new String[]{sBoxInfo, sWbInfo, ""};
            result = sResult; done = sDone; mism = new ArrayList<>(sMism);
        }
        String[] keys = {"box", "waybill", "label"};
        int n = points();
        String next = null;
        for (int i = 0; i < n; i++) {
            String v = vals[i], info = infos[i], state = v != null ? "กรอกแล้ว" : "ยังไม่ได้กรอก";
            int bg = v != null ? 0xFFF0FDF4 : 0xFFFEF2F2, border = v != null ? 0xFF4ADE80 : 0xFFFCA5A5,
                    fg = v != null ? 0xFF14532D : 0xFF991B1B, pill = v != null ? OK : 0xFFEF4444, pillFg = Color.WHITE;
            for (String[] m : mism) if (m[0].equals(keys[i])) {
                state = "ไม่ตรง"; info = (i == 0 ? "ที่ถูกต้อง: " : "ควรเป็น: ") + m[1];
                bg = BAD; border = 0xFF991B1B; fg = Color.WHITE; pill = Color.WHITE; pillFg = BAD;
            }
            if (done && "not_found".equals(result) && i == 1) { state = "ไม่พบ"; bg = BAD; border = 0xFF991B1B; fg = Color.WHITE; pill = Color.WHITE; pillFg = BAD; }
            if (v == null && next == null) next = names[i];
            LinearLayout c = vbox();
            c.setBackground(round(bg, dp(10), border));
            c.setPadding(dp(8), dp(6), dp(8), dp(7));
            TextView h = text((i + 1) + ". " + names[i], 12, fg, true);
            h.setSingleLine(true);
            c.addView(h);
            TextView st = text(state, 11, pillFg, true);
            st.setPadding(dp(6), 0, dp(6), dp(1));
            st.setBackground(round(pill, dp(8), 0));
            LinearLayout.LayoutParams stp = new LinearLayout.LayoutParams(-2, -2);
            stp.topMargin = dp(2);
            c.addView(st, stp);
            TextView val = fit(v != null ? v : "—", 17, 10, fg);
            val.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
            val.setAlpha(v != null ? 1f : .5f);
            c.addView(val);
            if (info != null && !info.isEmpty()) c.addView(text(info, 11, fg, false));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -1, 1);
            if (i > 0) lp.leftMargin = dp(6);
            slots.addView(c, lp);
        }
        slotHint.setText(done ? "ยิงเลขถัดไปเพื่อเริ่มชุดใหม่" : "รอยิง: " + (next == null ? "-" : next));
    }

    private EditText activeField() {
        if (dF != null) { for (EditText f : dF) if (f.hasFocus()) return f; return dBox; }
        if (refQ != null) return refQ;
        return c1;
    }

    void refocus() {
        EditText t = checkerShown ? activeField() : loginInput;
        if (t != null) t.requestFocus();
    }

    /** Enter/Tab (or a broadcast scan) on a field. */
    private void submit(EditText e) {
        String raw = e.getText().toString();
        String code = e == loginInput ? Scan.loginCode(raw) : Scan.switchCode(raw);
        if (code != null) { e.setText(""); askSwitchUser(code); return; }
        if (e == loginInput) {
            e.setText("");
            if (Scan.clean(raw).isEmpty()) return;
            status(loginStatus, "นี่ไม่ใช่ QR สำหรับเข้าสู่ระบบ กรุณายิง QR จากหน้าเว็บ", BAD);
            buzz(R_BAD);
            return;
        }
        if (dF != null) { for (int i = 0; i < dF.length; i++) if (e == dF[i]) { dimEnter(i); return; } }
        String v = Scan.clean(raw);
        if (e == refQ) {
            e.setText("");
            if (!v.isEmpty()) doRef(v); else printBar.enter();
        } else if (e == c1) {
            e.setText("");
            if (!v.isEmpty()) doScan(v);
        }
    }

    // ------------------------------------------------------------------ checks

    /**
     * Time of this handheld as YYYYMMDD_HHMMSS, sent as check_time with every check: the server writes it to
     * check_datetime in the Google Sheet when the check is OK (it uses its own clock when this one is off by over a day).
     */
    private static String checkTime() {
        return new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(new Date());
    }

    private void doRef(final String q) {
        final String type = prefs.getString("refType", "auto");
        final String at = checkTime(); // the moment of the scan (the request may wait in the queue)
        final int no = ++refNo;
        printBar.close(); // a scan is the next check, never an answer to "print?"
        startWait(pairs("เลขที่ยิง", Scan.show(q), "hl"));
        if (listIsBox) { listIsBox = false; refreshLogs(0); }
        net.execute(new Runnable() {
            @Override public void run() {
                try {
                    JSONObject body = new JSONObject();
                    body.put("q", q);
                    body.put("type", type);
                    body.put("check_time", at);
                    final JSONObject d = api.post("/api/checker/ref", body);
                    ui.post(new Runnable() { @Override public void run() { showRef(q, d, no == refNo); } });
                } catch (final Exception e) {
                    ui.post(new Runnable() { @Override public void run() { onError(e, null, Scan.show(q)); } });
                }
            }
        });
    }

    /** latest: no other number was scanned since; only then the page asks whether to print the label. */
    private void showRef(String q, JSONObject d, boolean latest) {
        if (!checkerShown || !tab.equals("ref")) return;
        if ("not_found".equals(d.optString("result"))) {
            String shown = d.optString("input", Scan.show(q));
            panel(R_NF, "ไม่พบ", pairs("เลขที่ยิง", shown, "hl"), d.optString("message"), shown + " → ไม่พบ");
        } else if ("waybill".equals(d.optString("kind"))) {
            List<String[]> p = pairs("Waybill No. (ที่ยิง)", d.optString("waybill_no"), "hl");
            p.add(new String[]{"ในกล่องนี้", d.optInt("box_count") + " รายการ", ""});
            p.add(new String[]{"Operation Date", d.optString("operation_date"), ""});
            panel(R_OK, "พบ Box No.", p, null, d.optString("waybill_no") + " → Box " + d.optString("box_no"),
                    "Box No.", new String[]{d.optString("box_no")});
        } else {
            List<String[]> p = pairs("Box No. (ที่ยิง)", d.optString("box_no"), "hl");
            JSONArray dates = d.optJSONArray("dates");
            StringBuilder ds = new StringBuilder();
            for (int i = 0; dates != null && i < dates.length(); i++) ds.append(i > 0 ? ", " : "").append(dates.optString(i));
            p.add(new String[]{"Operation Date", ds.toString(), ""});
            int n = d.optInt("count");
            JSONArray w0 = d.optJSONArray("waybills");
            String[] hero;
            if (n <= 3 && w0 != null) {
                hero = new String[w0.length()];
                for (int i = 0; i < hero.length; i++) hero[i] = w0.optJSONObject(i).optString("waybill_no");
            } else hero = new String[]{n + " รายการ ↓"};
            panel(R_OK, "พบ " + n + " Waybill", p, null, "Box " + d.optString("box_no") + " → " + n + " Waybill",
                    "Waybill No. ในกล่องนี้", hero);
            JSONArray wbs = d.optJSONArray("waybills");
            List<Row> rows = new ArrayList<>();
            for (int i = 0; wbs != null && i < wbs.length(); i++) {
                JSONObject w = wbs.optJSONObject(i);
                rows.add(new Row(String.valueOf(i + 1), w.optString("waybill_no"), w.optString("operation_date"), 0, null).big());
            }
            listIsBox = true;
            listTitle.setText("Waybill No. ในกล่อง " + d.optString("box_no") + " (" + rows.size() + ")");
            adapter.set(rows);
            list.setSelection(0);
        }
        if (latest) {
            printBar.ask(d.optJSONArray("labels"), wrongLabels(d.optJSONArray("wrong_labels")));
            showHero();
        }
        refreshLogs(1500);
    }

    /** The question under the result leaves less room for it: on a small screen scroll to the answer (Box No.), not the title. */
    private void showHero() {
        resultScroll.post(new Runnable() {
            @Override public void run() {
                View hero = resultBox == null ? null : resultBox.findViewWithTag("hero");
                if (hero == null) return;
                int bottom = hero.getBottom() + dp(6);
                if (bottom > resultScroll.getHeight()) resultScroll.scrollTo(0, Math.min(hero.getTop() - dp(4), bottom - resultScroll.getHeight()));
            }
        });
    }

    /** Labels of an imported PDF that say something else than the data: never offered for printing, only told. */
    private static String wrongLabels(JSONArray w) {
        if (w == null || w.length() == 0) return null;
        StringBuilder b = new StringBuilder("⚠ ใบปะหน้าใน pdf ไม่ตรงกับข้อมูลในระบบ จึงไม่ให้พิมพ์:");
        for (int i = 0; i < w.length(); i++) b.append("\nBox No. ").append(w.optJSONObject(i).optString("box_no")).append(" / Waybill No. ").append(w.optJSONObject(i).optString("waybill_no"));
        return b.toString();
    }

    /** Cross Ref Check: the server says which field the scan is and checks the set once every field is in. */
    private void doScan(final String q) {
        final int pts = points();
        final String at = checkTime();
        net.execute(new Runnable() {
            @Override public void run() {
                try {
                    JSONObject body = new JSONObject();
                    synchronized (setLock) {
                        if (sDone) { sBox = sWb = sLabel = sResult = null; sBoxInfo = sWbInfo = ""; sDone = false; sMism.clear(); }
                        body.put("box", sBox == null ? JSONObject.NULL : sBox);
                        body.put("waybill", sWb == null ? JSONObject.NULL : sWb);
                        body.put("label", sLabel == null ? JSONObject.NULL : sLabel);
                    }
                    body.put("points", pts);
                    body.put("q", q);
                    body.put("check_time", at);
                    final JSONObject d = api.post("/api/checker/scan", body);
                    JSONObject set = d.optJSONObject("set");
                    String field = d.isNull("field") ? null : d.optString("field");
                    if (field != null && set != null) {
                        synchronized (setLock) {
                            sBox = set.isNull("box") ? null : set.optString("box");
                            sWb = set.isNull("waybill") ? null : set.optString("waybill");
                            sLabel = set.isNull("label") ? null : set.optString("label");
                            JSONObject info = d.optJSONObject("info");
                            if (sBox == null) sBoxInfo = "";
                            if (sWb == null) sWbInfo = "";
                            if ("box".equals(field) && info != null) sBoxInfo = info.optInt("count") + " รายการ";
                            if ("waybill".equals(field) && info != null) sWbInfo = "Box " + info.optString("box_no");
                            if (d.optBoolean("complete")) {
                                sDone = true;
                                sResult = d.optString("result");
                                sMism.clear();
                                JSONArray ms = d.optJSONArray("mismatches");
                                for (int i = 0; ms != null && i < ms.length(); i++)
                                    sMism.add(new String[]{ms.optJSONObject(i).optString("field"), ms.optJSONObject(i).optString("expected")});
                            }
                        }
                    }
                    ui.post(new Runnable() { @Override public void run() { showScan(d); } });
                } catch (final Exception e) {
                    ui.post(new Runnable() { @Override public void run() { onError(e, null, Scan.show(q)); } });
                }
            }
        });
    }

    private void showScan(JSONObject d) {
        if (!checkerShown) return;
        drawSlots();
        if (d.isNull("field")) { // neither a Box No. nor a Waybill No.
            scanNo++;
            prefs.edit().putInt("scanNo", scanNo).apply();
            String v = d.optString("value");
            panel(R_NF, "ไม่พบในระบบ", pairs("เลขที่ยิง", v, "hl big"), d.optString("message"), v + " → ไม่พบ");
            refreshLogs(1200);
            return;
        }
        if (!d.optBoolean("complete")) { buzzScan(); return; }
        scanNo++;
        prefs.edit().putInt("scanNo", scanNo).apply();
        JSONObject set = d.optJSONObject("set");
        String r = d.optString("result");
        List<String[]> p = pairs("Box No.", set.optString("box"), "hl big");
        p.add(new String[]{"Waybill No.", set.optString("waybill"), "hl big"});
        if (d.optInt("points") == 3) p.add(new String[]{"Label TW", set.optString("label"), "hl big"});
        JSONArray ms = d.optJSONArray("mismatches");
        for (int i = 0; ms != null && i < ms.length(); i++) {
            JSONObject m = ms.optJSONObject(i);
            p.add(new String[]{"box".equals(m.optString("field")) ? "กล่องที่ถูกต้อง" : "Label TW ที่ถูกต้อง", m.optString("expected"), "big"});
        }
        if (!d.isNull("operation_date") && !d.optString("operation_date").isEmpty()) p.add(new String[]{"Operation Date", d.optString("operation_date"), ""});
        String title = "match".equals(r) ? "ตรง ถูกต้อง" : "mismatch".equals(r) ? "ไม่ตรง!" : "ไม่พบในระบบ";
        panel("match".equals(r) ? R_OK : "mismatch".equals(r) ? R_BAD : R_NF, title, p, d.optString("message"),
                set.optString("box") + " / " + set.optString("waybill") + (d.optInt("points") == 3 ? " / " + set.optString("label") : "") + " → " + title);
        refreshLogs(1200);
    }

    private void onError(Exception e, final Runnable retry, String input) {
        if (e instanceof Api.UntrustedCert) {
            final String fp = ((Api.UntrustedCert) e).fingerprint;
            new AlertDialog.Builder(this)
                    .setTitle("ยืนยันใบรับรองของเซิร์ฟเวอร์")
                    .setMessage("เซิร์ฟเวอร์ " + Uri.parse(api.server()).getHost() + " ใช้ใบรับรองที่ออกเอง (self-signed)\n\nSHA-256:\n" + fp +
                            "\n\nถ้าเป็นเซิร์ฟเวอร์ของบริษัท ให้กด \"เชื่อถือ\" (ถามครั้งเดียว)")
                    .setPositiveButton("เชื่อถือ", new DialogInterface.OnClickListener() {
                        @Override public void onClick(DialogInterface d, int which) {
                            prefs.edit().putString("pin", fp).apply();
                            if (retry != null) retry.run();
                            else if (checkerShown) { renderIdle(); refreshLogs(0); toast("เชื่อถือแล้ว กรุณายิงใหม่อีกครั้ง"); }
                        }
                    })
                    .setNegativeButton("ยกเลิก", null)
                    .show();
            if (checkerShown && input != null) panel(R_BAD, "ยังไม่ได้ยืนยันใบรับรอง", pairs("เลขที่ยิง", input, "hl"), "กด \"เชื่อถือ\" แล้วยิงใหม่", null);
            return;
        }
        if (e instanceof Api.HttpError) {
            Api.HttpError h = (Api.HttpError) e;
            if (h.status == 401 || "auth".equals(h.code) || "status".equals(h.code)) {
                buzz(R_BAD);
                logout(h.getMessage());
                return;
            }
            if (!checkerShown) { status(loginStatus, h.getMessage(), BAD); buzz(R_BAD); return; }
            panel(R_BAD, h.getMessage(), input != null ? pairs("เลขที่ยิง", input, "hl") : null, null, input != null ? input + " ✖" : null);
            return;
        }
        String msg = "เชื่อมต่อเซิร์ฟเวอร์ไม่ได้";
        String detail = "ตรวจสอบ Wi-Fi แล้วยิงใหม่อีกครั้ง (" + e.getClass().getSimpleName() + ")";
        if (!checkerShown) { status(loginStatus, msg + "\n" + detail, BAD); buzz(R_BAD); return; }
        panel(R_BAD, msg, input != null ? pairs("เลขที่ยิง", input, "hl") : null, detail, null);
    }

    private final Runnable logsTask = new Runnable() {
        @Override public void run() {
            net.execute(new Runnable() {
                @Override public void run() {
                    try {
                        final JSONObject d = api.get("/api/checker/logs" + (prefs.getBoolean("allUsers", false) ? "?all=1" : ""));
                        ui.post(new Runnable() { @Override public void run() { showLogs(d); } });
                    } catch (final Exception e) {
                        ui.post(new Runnable() {
                            @Override public void run() {
                                if (e instanceof Api.HttpError && ((Api.HttpError) e).status == 401) logout(e.getMessage());
                                else if (e instanceof Api.UntrustedCert) onError(e, null, null);
                            }
                        });
                    }
                }
            });
        }
    };

    private CharSequence countsText(int ok, int bad, int nf) {
        android.text.SpannableStringBuilder b = new android.text.SpannableStringBuilder("วันนี้   ");
        Object[][] parts = {{"ตรง " + ok, OK}, {"ไม่ตรง " + bad, BAD}, {"ไม่พบ " + nf, NF}};
        for (Object[] x : parts) {
            int st = b.length();
            b.append((String) x[0]);
            b.setSpan(new android.text.style.ForegroundColorSpan((Integer) x[1]), st, b.length(), 0);
            b.append("    ");
        }
        return b;
    }

    private void refreshLogs(long delay) {
        ui.removeCallbacks(logsTask);
        ui.postDelayed(logsTask, delay);
    }

    private void showLogs(JSONObject d) {
        if (!checkerShown || counts == null) return;
        JSONObject s = d.optJSONObject("summary");
        if (s != null) counts.setText(countsText(s.optInt("match"), s.optInt("mismatch"), s.optInt("not_found")));
        if (listIsBox) return;
        JSONArray rows = d.optJSONArray("rows");
        List<Row> out = new ArrayList<>();
        for (int i = 0; rows != null && i < rows.length(); i++) {
            JSONObject r = rows.optJSONObject(i);
            String res = r.optString("result");
            int color = "found".equals(res) || "match".equals(res) ? OK : "mismatch".equals(res) ? BAD : NF;
            String tag = "found".equals(res) ? "พบ" : "match".equals(res) ? "ตรง" : "mismatch".equals(res) ? "ไม่ตรง" : "ไม่พบ";
            String at = r.optString("created_at");
            int sp = at.indexOf(' ');
            String time = sp > 0 ? at.substring(sp + 1) : at;
            String co = r.optString("check_order");
            boolean pts = "p2".equals(co) || "p3".equals(co);
            String type = "ref".equals(r.optString("mode")) ? "Ref" : pts ? ("p3".equals(co) ? "3 จุด" : "2 จุด") : ("bw".equals(co) ? "Box→Waybill" : "Waybill→Box");
            boolean has2 = !(r.isNull("input2") || r.optString("input2").isEmpty());
            String in = pts && has2 ? r.optString("input2") + " / " + r.optString("input1") + (r.isNull("input3") || r.optString("input3").isEmpty() ? "" : " / " + r.optString("input3"))
                    : r.optString("input1") + (has2 ? " → " + r.optString("input2") : "");
            String by = prefs.getBoolean("allUsers", false) && !r.isNull("email") ? r.optString("email").replaceAll("@.*", "") + " · " : "";
            out.add(new Row(time, in, by + type + " · " + (r.isNull("detail") ? "" : r.optString("detail")), color, tag));
        }
        listTitle.setText("ประวัติการตรวจวันนี้ (" + out.size() + ")");
        adapter.set(out);
    }

    // ------------------------------------------------------------------ result panel

    private static List<String[]> pairs(String label, String value, String cls) {
        List<String[]> p = new ArrayList<>();
        p.add(new String[]{label, value, cls});
        return p;
    }

    private void renderIdle() {
        if (resultBox == null) return;
        resultBox.removeAllViews();
        TextView t = text(tab.equals("ref") ? "ยิงบาร์โค้ด Waybill No. หรือ Box No." : (points() == 3 ? "ยิงตามลำดับ: Box No. → Waybill No. → Label TW" : "ยิงตามลำดับ: Box No. → Waybill No."), 16, MUTED, true);
        t.setGravity(Gravity.CENTER);
        t.setPadding(dp(12), dp(22), dp(12), dp(22));
        t.setBackground(round(Color.WHITE, dp(14), LINE));
        resultBox.addView(t);
    }

    private void startWait(List<String[]> p) {
        scanNo++;
        prefs.edit().putInt("scanNo", scanNo).apply();
        panel(R_WAIT, "กำลังตรวจ...", p, null, null);
    }

    private final Runnable staleTask = new Runnable() {
        @Override public void run() {
            if (resultBox == null || resultBox.getChildCount() == 0) return;
            View v = resultBox.getChildAt(0);
            v.animate().alpha(.45f).setDuration(400).start();
            View tag = v.findViewWithTag("new");
            if (tag instanceof TextView) ((TextView) tag).setText("ผลก่อนหน้า");
        }
    };

    private void panel(int cls, String title, List<String[]> p, String msg, String summary) {
        panel(cls, title, p, msg, summary, null, null);
    }

    /** heroLabel/heroValues: the answer of a Ref Check shown in very large type (Box No. for a waybill, Waybill No. for a box). */
    private void panel(int cls, String title, List<String[]> p, String msg, String summary, String heroLabel, String[] heroValues) {
        ui.removeCallbacks(staleTask);
        if (resultBox == null) return; // บันทึก Dimension tab: no result panel
        int bg = cls == R_OK ? OK : cls == R_BAD ? BAD : cls == R_NF ? NF : WAIT;
        LinearLayout v = vbox();
        v.setBackground(round(bg, dp(14), 0));
        v.setPadding(dp(14), dp(10), dp(14), dp(12));

        LinearLayout head = hbox();
        head.setGravity(Gravity.CENTER_VERTICAL);
        IconView icon = new IconView(this, cls == R_OK ? IconView.CHECK : cls == R_BAD ? IconView.CROSS : cls == R_NF ? IconView.QUESTION : IconView.WAIT, bg);
        head.addView(icon, new LinearLayout.LayoutParams(dp(58), dp(58)));
        LinearLayout ht = vbox();
        ht.setPadding(dp(12), 0, 0, 0);
        LinearLayout meta = hbox();
        TextView num = text("#" + scanNo + "  " + new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date()), 13, Color.WHITE, true);
        meta.addView(num, new LinearLayout.LayoutParams(0, -2, 1));
        if (cls != R_WAIT) {
            TextView nw = text("● ผลล่าสุด", 12, INK, true);
            nw.setTag("new");
            nw.setPadding(dp(8), dp(1), dp(8), dp(1));
            nw.setBackground(round(Color.WHITE, dp(10), 0));
            meta.addView(nw);
        }
        ht.addView(meta);
        TextView tt = text(title, title.length() > 14 ? 28 : 38, Color.WHITE, true);
        tt.setLineSpacing(0, .95f);
        ht.addView(tt);
        head.addView(ht, new LinearLayout.LayoutParams(0, -2, 1));
        v.addView(head);

        if (heroValues != null && heroValues.length > 0) {
            LinearLayout hero = vbox();
            hero.setTag("hero");
            hero.setBackground(round(Color.WHITE, dp(12), 0));
            hero.setPadding(dp(12), dp(6), dp(12), dp(8));
            hero.addView(text(heroLabel, 14, MUTED, true));
            for (String hv : heroValues) {
                int len = hv.length();
                TextView hvt = fit(hv, len <= 10 ? 46 : len <= 13 ? 38 : len <= 17 ? 30 : 24, 14, INK);
                hvt.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                hvt.setLineSpacing(0, .9f);
                hero.addView(hvt);
            }
            LinearLayout.LayoutParams hp = new LinearLayout.LayoutParams(-1, -2);
            hp.topMargin = dp(8);
            v.addView(hero, hp);
        }

        if (p != null && !p.isEmpty()) {
            LinearLayout grid = vbox();
            grid.setPadding(0, dp(8), 0, 0);
            LinearLayout row = null;
            for (int i = 0; i < p.size(); i++) {
                String[] x = p.get(i);
                boolean hl = x[2].contains("hl"), big = x[2].contains("big");
                if (i % 2 == 0) {
                    row = hbox();
                    row.setBaselineAligned(false);
                    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
                    lp.topMargin = i > 0 ? dp(6) : 0;
                    grid.addView(row, lp);
                }
                LinearLayout cell = vbox();
                cell.setPadding(dp(8), dp(4), dp(8), dp(5));
                cell.setBackground(round(hl ? Color.WHITE : 0x29FFFFFF, dp(8), 0));
                cell.addView(text(x[0], 11, hl ? MUTED : 0xE6FFFFFF, false));
                TextView val = fit(x[1], big ? 20 : 16, 10, hl ? INK : Color.WHITE);
                val.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                cell.addView(val);
                cell.setMinimumHeight(dp(big ? 56 : 48));
                LinearLayout.LayoutParams cp = new LinearLayout.LayoutParams(0, -2, 1);
                if (i % 2 == 0) cp.rightMargin = dp(6);
                row.addView(cell, cp);
            }
            if (p.size() % 2 == 1) row.addView(new View(this), new LinearLayout.LayoutParams(0, 0, 1));
            v.addView(grid);
        }
        if (msg != null && !msg.isEmpty()) {
            TextView m = text(msg, 15, Color.WHITE, true);
            m.setPadding(0, dp(8), 0, 0);
            v.addView(m);
        }
        if (cls == R_WAIT && !lastSummary.isEmpty()) {
            TextView pv = text("ก่อนหน้า: " + lastSummary, 13, 0xE6FFFFFF, false);
            pv.setPadding(0, dp(6), 0, 0);
            v.addView(pv);
        }

        resultBox.removeAllViews();
        resultBox.addView(v);
        resultScroll.scrollTo(0, 0);
        if (cls == R_WAIT) { stopAlert(); return; }
        if (summary != null) lastSummary = summary;
        v.setScaleX(.96f); v.setScaleY(.96f);
        v.animate().scaleX(1).scaleY(1).setDuration(180).start();
        alert(cls);
        buzz(cls);
        ui.postDelayed(staleTask, 10000);
    }

    /** Coloured frame around the screen: one flash for OK, keeps pulsing on mismatch / not found until the next scan. */
    private void alert(int cls) {
        stopAlert();
        int color = cls == R_OK ? OK : cls == R_BAD ? BAD : NF;
        GradientDrawable g = new GradientDrawable();
        g.setColor(Color.TRANSPARENT);
        g.setStroke(dp(cls == R_OK ? 12 : 14), color);
        alertFrame.setBackground(g);
        alertFrame.bringToFront();
        if (cls == R_OK) {
            alertFrame.setAlpha(1f);
            alertFrame.animate().alpha(0f).setDuration(900).start();
        } else {
            alertAnim = ObjectAnimator.ofFloat(alertFrame, "alpha", 1f, .25f);
            alertAnim.setDuration(500);
            alertAnim.setRepeatMode(ValueAnimator.REVERSE);
            alertAnim.setRepeatCount(ValueAnimator.INFINITE);
            alertAnim.start();
        }
    }

    private void stopAlert() {
        if (alertAnim != null) { alertAnim.cancel(); alertAnim = null; }
        alertFrame.animate().cancel();
        alertFrame.setAlpha(0f);
    }

    /** a field of the set was filled: a short tick only (the full sound / vibration is for the result) */
    private void buzzScan() {
        if (prefs.getBoolean("vibrate", true) && vibrator != null) try { vibrator.vibrate(25); } catch (Exception ignored) {}
    }

    void buzz(int cls) {
        if (prefs.getBoolean("sound", true)) beeper.play(cls == R_OK);
        if (prefs.getBoolean("vibrate", true) && vibrator != null) {
            try {
                if (cls == R_OK) vibrator.vibrate(40);
                else if (cls == R_BAD) vibrator.vibrate(new long[]{0, 250, 120, 250}, -1);
                else vibrator.vibrate(new long[]{0, 400}, -1);
            } catch (Exception ignored) {}
        }
    }

    // ------------------------------------------------------------------ settings

    private void showSettings() {
        LinearLayout box = vbox();
        box.setPadding(dp(20), dp(8), dp(20), 0);
        box.addView(text("เซิร์ฟเวอร์", 13, MUTED, true));
        final EditText server = new EditText(this);
        server.setSingleLine(true);
        server.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(api.server());
        box.addView(server);
        TextView hint = text("ค่าเริ่มต้น " + BuildInfo.DEFAULT_SERVER, 12, MUTED, false);
        box.addView(hint);
        final CheckBox sound = check("เสียงแจ้งผล", prefs.getBoolean("sound", true));
        final CheckBox vib = check("สั่นแจ้งผล", prefs.getBoolean("vibrate", true));
        final CheckBox kb = check("แสดงคีย์บอร์ดบนจอเมื่อแตะช่องกรอก", prefs.getBoolean("keyboard", false));
        final CheckBox keep = check("เปิดหน้าจอค้างไว้ขณะใช้งาน", prefs.getBoolean("keepOn", true));
        box.addView(sound); box.addView(vib); box.addView(kb); box.addView(keep);

        Button dw = button("ตั้งค่า Zebra DataWedge อัตโนมัติ", Color.WHITE, INK, true);
        dw.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                Scan.configureDataWedge(MainActivity.this);
                toast("ส่งค่าตั้ง DataWedge แล้ว (โปรไฟล์ RNPChecker)");
            }
        });
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(-1, dp(46));
        bp.topMargin = dp(10);
        box.addView(dw, bp);
        final AlertDialog[] dlg = new AlertDialog[1];
        if (checkerShown) {
            Button out = button("ออกจากระบบ (" + prefs.getString("email", "") + ")", Color.WHITE, BAD, true);
            out.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { dlg[0].dismiss(); logout(null); }
            });
            box.addView(out, bp);
        }
        TextView ver = text("RNP Checker v" + BuildInfo.VERSION + " · " + Build.MANUFACTURER + " " + Build.MODEL + " · Android " + Build.VERSION.RELEASE, 12, MUTED, false);
        ver.setPadding(0, dp(10), 0, dp(4));
        box.addView(ver);
        ScrollView sv = new ScrollView(this);
        sv.addView(box);

        dlg[0] = new AlertDialog.Builder(this)
                .setTitle("ตั้งค่า")
                .setView(sv)
                .setPositiveButton("บันทึก", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int which) {
                        String s = server.getText().toString().trim();
                        if (!s.isEmpty() && !s.startsWith("http")) s = "https://" + s;
                        SharedPreferences.Editor ed = prefs.edit();
                        if (!s.isEmpty() && !s.equals(api.server())) ed.putString("server", s).remove("pin");
                        ed.putBoolean("sound", sound.isChecked()).putBoolean("vibrate", vib.isChecked())
                                .putBoolean("keyboard", kb.isChecked()).putBoolean("keepOn", keep.isChecked()).apply();
                        if (keep.isChecked()) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        if (checkerShown) showChecker(); else showLogin(null);
                    }
                })
                .setNegativeButton("ปิด", null)
                .create();
        dlg[0].setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override public void onDismiss(DialogInterface d) { refocus(); }
        });
        dlg[0].show();
    }


    // ------------------------------------------------------------------ 3. บันทึก Dimension

    private boolean isDim() { return checkerShown && "dim".equals(tab); }

    private static final String[] D_NAMES = {"Box No", "Weight", "Length", "Width", "Height"};

    private void buildDim(LinearLayout page) {
        ScrollView sv = new ScrollView(this);
        sv.setFillViewport(true);
        LinearLayout body = vbox();
        body.setPadding(dp(8), dp(8), dp(8), dp(12));
        sv.addView(body);
        page.addView(sv, new LinearLayout.LayoutParams(-1, 0, 1));

        LinearLayout c = card();
        c.setPadding(dp(10), dp(8), dp(10), dp(10));
        // 1. photo (taken first, before the box is scanned)
        LinearLayout pr = hbox();
        pr.setGravity(Gravity.CENTER_VERTICAL);
        FrameLayout pv = new FrameLayout(this);
        pv.setBackground(round(0xFFE5E7EB, dp(10), 0));
        dPv = new ImageView(this);
        dPv.setScaleType(ImageView.ScaleType.CENTER_CROP);
        pv.addView(dPv, new FrameLayout.LayoutParams(-1, -1));
        dPvHint = text("ยังไม่มีรูป", 12, MUTED, false);
        dPvHint.setGravity(Gravity.CENTER);
        pv.addView(dPvHint, new FrameLayout.LayoutParams(-1, -1));
        pr.addView(pv, new LinearLayout.LayoutParams(dp(120), dp(96)));
        LinearLayout pc = vbox();
        pc.setPadding(dp(10), 0, 0, 0);
        Button cam = button("1. ถ่ายรูป", INK, Color.WHITE, false);
        cam.setTextSize(18);
        cam.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { openCamera(); } });
        pc.addView(cam, new LinearLayout.LayoutParams(-1, dp(52)));
        dFn = text("", 12, INK, false);
        dFn.setTypeface(Typeface.MONOSPACE);
        dFn.setPadding(0, dp(4), 0, 0);
        pc.addView(dFn);
        pr.addView(pc, new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams prp = new LinearLayout.LayoutParams(-1, -2);
        prp.bottomMargin = dp(8);
        c.addView(pr, prp);

        dBox = scanField("ยิง Box No.");
        dW = numField(); dL = numField(); dWd = numField(); dH = numField();
        dF = new EditText[]{dBox, dW, dL, dWd, dH};
        String[][] labels = {{"2. Box No", "เลขกล่อง"}, {"3. Weight", "กก."}, {"4. Length", "ซม."}, {"5. Width", "ซม."}, {"6. Height", "ซม."}};
        for (int i = 0; i < dF.length; i++) {
            LinearLayout row = hbox();
            row.setGravity(Gravity.CENTER_VERTICAL);
            LinearLayout lb = vbox();
            lb.addView(text(labels[i][0], 15, INK, true));
            lb.addView(text(labels[i][1], 11, MUTED, false));
            row.addView(lb, new LinearLayout.LayoutParams(dp(96), -2));
            row.addView(dF[i], new LinearLayout.LayoutParams(0, dp(52), 1));
            LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(-1, -2);
            rp.bottomMargin = dp(6);
            c.addView(row, rp);
        }
        dDup = text("", 13, NF, true);
        dDup.setVisibility(View.GONE);
        c.addView(dDup);

        // 7. save
        LinearLayout sr = hbox();
        Button save = button("7. บันทึก", PRI, Color.WHITE, false);
        save.setTextSize(19);
        save.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { dimSave(); } });
        sr.addView(save, new LinearLayout.LayoutParams(0, dp(56), 1));
        Button clear = button("ล้าง", Color.WHITE, INK, true);
        clear.setOnClickListener(new View.OnClickListener() { @Override public void onClick(View v) { dimReset(); } });
        LinearLayout.LayoutParams cl = new LinearLayout.LayoutParams(dp(84), dp(56));
        cl.leftMargin = dp(8);
        sr.addView(clear, cl);
        LinearLayout.LayoutParams srp = new LinearLayout.LayoutParams(-1, -2);
        srp.topMargin = dp(10);
        c.addView(sr, srp);
        dMsg = text("", 14, BAD, true);
        dMsg.setPadding(0, dp(6), 0, 0);
        dMsg.setVisibility(View.GONE);
        c.addView(dMsg);
        body.addView(c);

        dTitle = text("บันทึกวันนี้", 13, MUTED, true);
        dTitle.setPadding(dp(4), dp(2), dp(4), dp(4));
        body.addView(dTitle);
        dList = vbox();
        dList.setBackground(round(Color.WHITE, dp(10), LINE));
        body.addView(dList);

        // a draft left when the camera was open (the system may close the app meanwhile)
        String[] draft = prefs.getString("dimDraft", "").split("\t", -1);
        if (draft.length == 5) for (int i = 0; i < 5; i++) dF[i].setText(draft[i]);
        String ph = prefs.getString("dimPhoto", "");
        File pf = ph.isEmpty() ? null : new File(dimQ.dir(), ph);
        if (pf != null && pf.exists()) {
            dPhoto = pf;
            Bitmap b = android.graphics.BitmapFactory.decodeFile(pf.getPath());
            if (b != null) { dPv.setImageBitmap(b); dPvHint.setVisibility(View.GONE); }
            dFn.setText(pf.getName());
        } else dPhoto = null;
        renderDimList();
        refreshDimToday();
    }

    private EditText numField() {
        final EditText e = scanField("0.00");
        e.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL);
        e.setShowSoftInputOnFocus(true); // weights are typed, also on a handheld without keys
        return e;
    }

    private void dimMsg(String m) {
        if (dMsg == null) return;
        dMsg.setText(m == null ? "" : m);
        dMsg.setVisibility(m == null || m.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private static double parseNum(String s) {
        try { return Double.parseDouble(s.trim().replace(',', '.')); } catch (Exception e) { return -1; }
    }

    private void focusField(EditText e) {
        e.requestFocus();
        e.setSelection(e.getText().length());
        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (e != dBox || prefs.getBoolean("keyboard", false)) imm.showSoftInput(e, InputMethodManager.SHOW_IMPLICIT);
        else imm.hideSoftInputFromWindow(e.getWindowToken(), 0);
    }

    /** Enter (or a scan) on field i: check it, then the next field. The photo is step 1: without it the camera opens first. */
    private void dimEnter(int i) {
        EditText e = dF[i];
        if (i == 0) {
            String v = Scan.clean(e.getText().toString());
            e.setText(v);
            if (v.isEmpty()) { dimMsg("กรุณายิง Box No"); buzz(R_BAD); return; }
            dimMsg(null);
            buzzScan();
            checkDup(v);
            if (dPhoto == null) { dimMsg("กรุณาถ่ายรูปกล่องก่อน (ขั้นตอนที่ 1)"); openCamera(); return; } // the box stays filled in
            dFn.setText(photoFile(v).getName());
            focusField(dW);
            return;
        }
        double n = parseNum(e.getText().toString());
        if (!(n > 0) || n >= 100000) { dimMsg("กรุณากรอก " + D_NAMES[i] + " เป็นตัวเลขมากกว่า 0"); e.selectAll(); buzz(R_BAD); return; }
        e.setText(DimQueue.num(n));
        dimMsg(null);
        if (dPhoto == null) { dimMsg("กรุณาถ่ายรูปกล่องก่อน (ขั้นตอนที่ 1)"); buzz(R_BAD); openCamera(); return; }
        if (i < 4) { focusField(dF[i + 1]); return; }
        dimAsk(); // step 6 done: ask "บันทึก?" (Enter = ตกลง)
    }

    private void checkDup(final String box) {
        dDup.setVisibility(View.GONE);
        net.execute(new Runnable() {
            @Override public void run() {
                try {
                    final JSONObject d = api.get("/api/dimension/check?box=" + Uri.encode(box));
                    ui.post(new Runnable() {
                        @Override public void run() {
                            if (!isDim() || dBox == null || !box.equals(dBox.getText().toString()) || !d.optBoolean("exists")) return;
                            JSONObject r = d.optJSONObject("row");
                            dDup.setText("กล่อง " + box + " มีข้อมูลแล้ว" + (r == null ? "" : " (" + DimQueue.num(r.optDouble("weight")) + " kg · "
                                    + DimQueue.num(r.optDouble("length")) + "×" + DimQueue.num(r.optDouble("width")) + "×" + DimQueue.num(r.optDouble("height")) + " cm)")
                                    + "\nกดบันทึกจะทับข้อมูลและรูปเดิม");
                            dDup.setVisibility(View.VISIBLE);
                        }
                    });
                } catch (Exception ignored) {}
            }
        });
    }

    private String dimDraft() {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < 5; i++) b.append(i > 0 ? "\t" : "").append(dF[i].getText().toString().replace('\t', ' '));
        return b.toString();
    }

    private void openCamera() {
        File raw = new File(dimQ.dir(), "camera.jpg");
        raw.delete();
        Uri u = PhotoProvider.uri("camera.jpg");
        Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        i.putExtra(MediaStore.EXTRA_OUTPUT, u);
        i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        i.setClipData(ClipData.newRawUri("photo", u));
        prefs.edit().putString("dimDraft", dimDraft()).apply();
        try { startActivityForResult(i, REQ_PHOTO); }
        catch (ActivityNotFoundException e) { dimMsg("ไม่พบแอปกล้องในเครื่องนี้"); buzz(R_BAD); }
    }

    @Override protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req != REQ_PHOTO) return;
        final File raw = new File(dimQ.dir(), "camera.jpg");
        if (res != RESULT_OK || !raw.exists() || raw.length() == 0) { raw.delete(); if (isDim()) refocus(); return; }
        String box = Scan.clean(dBox != null ? dBox.getText().toString() : prefs.getString("dimDraft", "").split("\t", -1)[0]);
        // the photo comes before the box is scanned: named BOX for now, renamed to YYYYMMDD_<box>.jpg on save
        final File dst = photoFile(box);
        if (dPvHint != null) dPvHint.setText("กำลังเตรียมรูป...");
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    final Bitmap small = DimQueue.prepare(raw, dst);
                    ui.post(new Runnable() {
                        @Override public void run() {
                            if (dPhoto != null && !dPhoto.equals(dst) && !inQueue(dPhoto.getName())) dPhoto.delete(); // a photo taken again
                            dPhoto = dst;
                            prefs.edit().putString("dimPhoto", dst.getName()).apply();
                            if (!isDim()) return;
                            dPv.setImageBitmap(small);
                            dPvHint.setVisibility(View.GONE);
                            dFn.setText(dst.getName());
                            dimMsg(null);
                            buzzScan();
                            // step 2 onwards: the first field still empty (Box No for a new box)
                            for (EditText f : dF) if (f.getText().toString().trim().isEmpty()) { focusField(f); return; }
                            InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                            imm.hideSoftInputFromWindow(dBox.getWindowToken(), 0);
                        }
                    });
                } catch (final Exception e) {
                    ui.post(new Runnable() { @Override public void run() { dimMsg("บันทึกรูปไม่ได้: " + e.getMessage()); buzz(R_BAD); } });
                }
            }
        }).start();
    }

    /** files/dim/YYYYMMDD_<box>.jpg (BOX before the box is known); a name already used by the queue or the current photo gets a suffix. */
    private File photoFile(String box) {
        String b = box.replaceAll("[^A-Za-z0-9._-]", "");
        String base = new SimpleDateFormat("yyyyMMdd", Locale.US).format(new Date()) + "_" + (b.isEmpty() ? "BOX" : b);
        File out = new File(dimQ.dir(), base + ".jpg");
        for (int n = 2; inQueue(out.getName()) || (out.exists() && !out.equals(dPhoto)); n++) out = new File(dimQ.dir(), base + "-" + n + ".jpg");
        return out;
    }

    private boolean inQueue(String name) {
        for (DimQueue.Item it : dimQ.snapshot()) if (it.file.equals(name)) return true;
        return false;
    }

    /** Photo, Box No and the 4 numbers are there: null when something is missing (the message says what, and focus goes there). */
    private double[] dimValues() {
        if (dPhoto == null || !dPhoto.exists()) { dimMsg("กรุณาถ่ายรูปกล่อง"); buzz(R_BAD); openCamera(); return null; }
        if (Scan.clean(dBox.getText().toString()).isEmpty()) { dimMsg("กรุณายิง Box No"); focusField(dBox); buzz(R_BAD); return null; }
        double[] v = new double[4];
        for (int i = 0; i < 4; i++) {
            v[i] = parseNum(dF[i + 1].getText().toString());
            if (!(v[i] > 0) || v[i] >= 100000) { dimMsg("กรุณากรอก " + D_NAMES[i + 1]); focusField(dF[i + 1]); buzz(R_BAD); return null; }
        }
        return v;
    }

    private AlertDialog dAsk;

    private boolean dimAsking() { return dAsk != null && dAsk.isShowing(); }

    /**
     * Enter or Tab on step 6 (Height): "บันทึก?" with ตกลง selected, so a second Enter saves at once; ยกเลิก goes back to Height.
     * The Enter that opened the dialog sends its key-up to the dialog too: only a key that went down in the dialog confirms.
     */
    private void dimAsk() {
        if (dimAsking()) return;
        double[] v = dimValues();
        if (v == null) return;
        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        imm.hideSoftInputFromWindow(dH.getWindowToken(), 0);
        final boolean[] down = {false};
        dAsk = new AlertDialog.Builder(this)
                .setTitle("บันทึก?")
                .setMessage("Box No " + Scan.clean(dBox.getText().toString()) + "\n" + DimQueue.num(v[0]) + " kg · "
                        + DimQueue.num(v[1]) + " × " + DimQueue.num(v[2]) + " × " + DimQueue.num(v[3]) + " cm\n\nกด Enter = ตกลง")
                .setPositiveButton("ตกลง", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int which) { dimSave(); }
                })
                .setNegativeButton("ยกเลิก", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int which) { focusField(dH); }
                })
                .setOnCancelListener(new DialogInterface.OnCancelListener() {
                    @Override public void onCancel(DialogInterface d) { focusField(dH); }
                })
                .setOnKeyListener(new DialogInterface.OnKeyListener() {
                    @Override public boolean onKey(DialogInterface d, int code, KeyEvent ev) {
                        if (!isEnter(code)) return false;
                        if (ev.getAction() == KeyEvent.ACTION_DOWN) { if (ev.getRepeatCount() == 0) down[0] = true; return true; }
                        if (ev.getAction() == KeyEvent.ACTION_UP && down[0]) { down[0] = false; d.dismiss(); dimSave(); }
                        return true;
                    }
                })
                .create();
        dAsk.show();
        Button ok = dAsk.getButton(AlertDialog.BUTTON_POSITIVE);
        if (ok != null) { ok.setFocusableInTouchMode(true); ok.requestFocus(); ok.setTypeface(Typeface.DEFAULT_BOLD); }
    }

    private void dimSave() {
        double[] v = dimValues();
        if (v == null) return;
        String box = Scan.clean(dBox.getText().toString());
        File named = photoFile(box);
        if (!named.equals(dPhoto) && dPhoto.renameTo(named)) dPhoto = named;
        DimQueue.Item it = new DimQueue.Item();
        it.key = Long.toString(System.currentTimeMillis(), 36);
        it.box = box; it.w = v[0]; it.l = v[1]; it.wd = v[2]; it.h = v[3];
        it.file = dPhoto.getName(); it.at = System.currentTimeMillis();
        dPhoto = null; // the queue owns the file now
        dimQ.add(it);
        topToast("บันทึกกล่อง " + box + " แล้ว", "กำลัง upload รูปเบื้องหลัง พร้อมยิงกล่องถัดไป", 0xFF1D4ED8);
        buzz(R_OK);
        dimReset();
    }

    private void dimReset() {
        if (dPhoto != null && !inQueue(dPhoto.getName())) dPhoto.delete();
        dPhoto = null;
        prefs.edit().remove("dimDraft").remove("dimPhoto").apply();
        if (dF == null) return;
        for (EditText f : dF) f.setText("");
        dPv.setImageDrawable(null);
        dPvHint.setText("ยังไม่มีรูป");
        dPvHint.setVisibility(View.VISIBLE);
        dFn.setText("");
        dDup.setVisibility(View.GONE);
        dimMsg(null);
        focusField(dBox);
    }

    private void refreshDimToday() {
        net.execute(new Runnable() {
            @Override public void run() {
                try {
                    final JSONObject d = api.get("/api/dimension/today");
                    ui.post(new Runnable() {
                        @Override public void run() {
                            JSONArray r = d.optJSONArray("rows");
                            dToday = r != null ? r : new JSONArray();
                            renderDimList();
                        }
                    });
                } catch (Exception ignored) {}
            }
        });
    }

    /** The boxes still on this handheld (queue) on top, then today's saves from the server. */
    private void renderDimList() {
        if (!isDim() || dList == null) return;
        dList.removeAllViews();
        List<DimQueue.Item> q = dimQ.snapshot();
        java.util.Set<Long> inQ = new java.util.HashSet<>();
        int n = 0;
        for (int i = q.size() - 1; i >= 0; i--) {
            DimQueue.Item it = q.get(i);
            if (it.id > 0) inQ.add(it.id);
            boolean bad = "error".equals(it.state) || (!it.msg.isEmpty() && "send".equals(it.state));
            String tag = "send".equals(it.state) ? "กำลังส่ง" : "error".equals(it.state) ? "ไม่สำเร็จ" : "รอ upload";
            String time = new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date(it.at));
            dimRow(time, it.box, DimQueue.num(it.w) + " kg · " + DimQueue.num(it.l) + "×" + DimQueue.num(it.wd) + "×" + DimQueue.num(it.h) + " cm"
                    + (it.msg.isEmpty() ? "" : "\n" + it.msg), tag, bad ? NF : 0xFF2563EB);
            n++;
        }
        for (int i = 0; i < dToday.length(); i++) {
            JSONObject r = dToday.optJSONObject(i);
            if (r == null || inQ.contains(r.optLong("id"))) continue;
            String at = r.optString("updated_at"); int sp = at.indexOf(' ');
            String st = r.optString("upload_status");
            String tag = "done".equals(st) ? "แล้ว" : "error".equals(st) ? "ไม่สำเร็จ" : "รอ upload";
            dimRow(sp > 0 ? at.substring(sp + 1) : at, r.optString("box_no"), DimQueue.num(r.optDouble("weight")) + " kg · " + DimQueue.num(r.optDouble("length")) + "×"
                    + DimQueue.num(r.optDouble("width")) + "×" + DimQueue.num(r.optDouble("height")) + " cm", tag, "done".equals(st) ? OK : "error".equals(st) ? NF : 0xFF2563EB);
            n++;
        }
        if (n == 0) {
            TextView t = text("ยังไม่มีรายการวันนี้", 14, MUTED, false);
            t.setPadding(dp(12), dp(14), dp(12), dp(14));
            dList.addView(t);
        }
        int p = q.size();
        dTitle.setText("บันทึกวันนี้ (" + (n - p + countToday(inQ)) + ")" + (p > 0 ? " · รอ upload " + p : ""));
    }

    private int countToday(java.util.Set<Long> inQ) {
        int c = 0;
        for (int i = 0; i < dToday.length(); i++) { JSONObject r = dToday.optJSONObject(i); if (r != null && inQ.contains(r.optLong("id"))) c++; }
        return c;
    }

    private void dimRow(String left, String main, String sub, String tag, int color) {
        LinearLayout r = hbox();
        r.setGravity(Gravity.CENTER_VERTICAL);
        r.setPadding(dp(12), dp(7), dp(12), dp(7));
        r.addView(text(left, 12, MUTED, false), new LinearLayout.LayoutParams(dp(62), -2));
        LinearLayout mid = vbox();
        TextView m = text(main, 15, INK, true);
        m.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        mid.addView(m);
        mid.addView(text(sub, 12, MUTED, false));
        r.addView(mid, new LinearLayout.LayoutParams(0, -2, 1));
        TextView t = text(tag, 12, Color.WHITE, true);
        t.setPadding(dp(8), dp(2), dp(8), dp(2));
        t.setBackground(round(color, dp(10), 0));
        r.addView(t);
        if (dList.getChildCount() > 0) {
            View line = new View(this);
            line.setBackgroundColor(LINE);
            dList.addView(line, new LinearLayout.LayoutParams(-1, 1));
        }
        dList.addView(r);
    }

    private void addToastBox() {
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(dp(270), -2, Gravity.TOP | Gravity.END);
        lp.topMargin = dp(60);
        lp.rightMargin = dp(8);
        root.addView(toastBox, lp);
    }

    /** A notice at the top right of the screen (upload done, saved...), gone after a few seconds. */
    private void topToast(String title, String sub, int color) {
        if (toastBox == null) { toast(title); return; }
        LinearLayout c = vbox();
        GradientDrawable g = round(Color.WHITE, dp(10), color);
        c.setBackground(g);
        c.setElevation(dp(6));
        c.setPadding(dp(12), dp(8), dp(12), dp(8));
        c.addView(text(title, 14, color, true));
        if (sub != null && !sub.isEmpty()) c.addView(text(sub, 12, INK, false));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = dp(6);
        toastBox.addView(c, 0, lp);
        toastBox.bringToFront();
        final View v = c;
        final LinearLayout box = toastBox;
        ui.postDelayed(new Runnable() { @Override public void run() { box.removeView(v); } }, 4500);
    }

    private final DimQueue.Listener dimListener = new DimQueue.Listener() {
        @Override public void onQueueChanged() { renderDimList(); }
        @Override public void onSent(DimQueue.Item it) { if (isDim()) refreshDimToday(); }
        @Override public void onUploaded(DimQueue.Item it) {
            if (!checkerShown) return;
            topToast("Upload กล่อง " + it.box + " เสร็จแล้ว", it.imgName, OK);
            if (isDim()) refreshDimToday();
        }
        @Override public void onRejected(DimQueue.Item it, String msg) {
            if (!checkerShown) return;
            topToast("บันทึกกล่อง " + it.box + " ไม่ได้", msg + " กรุณาบันทึกใหม่", BAD);
            buzz(R_BAD);
        }
        @Override public void onAuthLost(String msg) { if (checkerShown) logout(msg); }
        @Override public void onCert(Exception e) {
            if (checkerShown) onError(e, new Runnable() { @Override public void run() { dimQ.kick(); } }, null);
        }
    };

    // ------------------------------------------------------------------ view helpers

    private View topBar(String title, String sub, boolean tools) {
        LinearLayout bar = hbox();
        bar.setBackgroundColor(PRI);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(14), dp(6), dp(4), dp(6));
        LinearLayout t = vbox();
        t.addView(text(title, 19, Color.WHITE, true));
        if (sub != null && !sub.isEmpty()) {
            TextView s = text(sub, 12, 0xE6FFFFFF, false);
            s.setSingleLine(true);
            s.setEllipsize(TextUtils.TruncateAt.END);
            t.addView(s);
        }
        bar.addView(t, new LinearLayout.LayoutParams(0, -2, 1));
        if (tools) {
            kbBtn = barButton("Aa");
            kbBtn.setAlpha(prefs.getBoolean("keyboard", false) ? 1f : .55f);
            kbBtn.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { toggleKeyboard(); }
            });
            bar.addView(kbBtn);
            soundBtn = barButton("♪");
            soundBtn.setAlpha(prefs.getBoolean("sound", true) ? 1f : .4f);
            soundBtn.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    boolean on = !prefs.getBoolean("sound", true);
                    prefs.edit().putBoolean("sound", on).apply();
                    soundBtn.setAlpha(on ? 1f : .4f);
                    toast(on ? "เปิดเสียงแจ้งผล" : "ปิดเสียงแจ้งผล");
                    refocus();
                }
            });
            bar.addView(soundBtn);
        }
        TextView gear = barButton("⋮");
        gear.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { showSettings(); }
        });
        bar.addView(gear);
        return bar;
    }

    private TextView barButton(String s) {
        TextView b = text(s, 22, Color.WHITE, false);
        b.setGravity(Gravity.CENTER);
        b.setBackground(pressable(Color.TRANSPARENT, PRI2, 0, dp(8)));
        b.setFocusable(false);
        b.setLayoutParams(new LinearLayout.LayoutParams(dp(48), dp(44)));
        return b;
    }

    private void toggleKeyboard() {
        boolean on = !prefs.getBoolean("keyboard", false);
        prefs.edit().putBoolean("keyboard", on).apply();
        kbBtn.setAlpha(on ? 1f : .55f);
        EditText[] fs = {refQ, c1, dBox};
        for (EditText f : fs) if (f != null) f.setShowSoftInputOnFocus(on);
        EditText t = activeField();
        t.requestFocus();
        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (on) imm.showSoftInput(t, InputMethodManager.SHOW_IMPLICIT);
        else imm.hideSoftInputFromWindow(t.getWindowToken(), 0);
        toast(on ? "แสดงคีย์บอร์ด (พิมพ์เอง)" : "ซ่อนคีย์บอร์ด (โหมดเครื่องยิง)");
    }

    private EditText scanField(String hint) {
        final EditText e = new EditText(this);
        e.setSingleLine(true);
        e.setHint(hint);
        e.setTextSize(TypedValue.COMPLEX_UNIT_SP, 21);
        e.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        e.setTextColor(INK);
        e.setHintTextColor(0xFF9CA3AF);
        e.setPadding(dp(12), 0, dp(12), 0);
        e.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        e.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_EXTRACT_UI | EditorInfo.IME_FLAG_NO_FULLSCREEN);
        e.setShowSoftInputOnFocus(prefs.getBoolean("keyboard", false));
        e.setSelectAllOnFocus(false);
        styleField(e, false);
        e.setOnFocusChangeListener(new View.OnFocusChangeListener() {
            @Override public void onFocusChange(View v, boolean has) { styleField(e, has); }
        });
        e.setOnKeyListener(new View.OnKeyListener() {
            @Override public boolean onKey(View v, int code, KeyEvent ev) {
                if (!isEnter(code)) return false;
                if (ev.getAction() == KeyEvent.ACTION_DOWN && ev.getRepeatCount() == 0) submit(e);
                return true;
            }
        });
        e.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override public boolean onEditorAction(TextView v, int id, KeyEvent ev) {
                if (ev != null && isEnter(ev.getKeyCode())) return true; // handled by the key listener
                submit(e);
                return true;
            }
        });
        // some scanners "type" the suffix as a character instead of an Enter key event
        e.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
            @Override public void onTextChanged(CharSequence s, int a, int b, int c) {}
            @Override public void afterTextChanged(Editable s) {
                String t = s.toString();
                if (t.indexOf('\n') < 0 && t.indexOf('\r') < 0 && t.indexOf('\t') < 0) return;
                final String v = t.replaceAll("[\\r\\n\\t]", "");
                e.post(new Runnable() {
                    @Override public void run() { e.setText(v); submit(e); }
                });
            }
        });
        return e;
    }

    private void styleField(EditText e, boolean focused) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(focused ? 0xFFFFF7F7 : Color.WHITE);
        g.setCornerRadius(dp(10));
        g.setStroke(dp(focused ? 3 : 1), focused ? PRI : 0xFFD1D5DB);
        e.setBackground(g);
    }

    Button chip(String label, boolean on) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(14);
        b.setPadding(dp(4), 0, dp(4), 0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setFocusable(false);
        b.setStateListAnimator(null);
        styleChip(b, on);
        return b;
    }

    void styleChip(Button b, boolean on) {
        b.setTextColor(on ? Color.WHITE : INK);
        b.setTypeface(Typeface.DEFAULT, on ? Typeface.BOLD : Typeface.NORMAL);
        b.setBackground(pressable(on ? INK : Color.WHITE, on ? 0xFF000000 : 0xFFE5E7EB, on ? 0 : 0xFFD1D5DB, dp(8)));
    }

    Button button(String label, int bg, int fg, boolean border) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(fg);
        b.setTextSize(15);
        b.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        b.setFocusable(false);
        b.setStateListAnimator(null);
        b.setBackground(pressable(bg, bg == Color.WHITE ? 0xFFF3F4F6 : PRI2, border ? 0xFFD1D5DB : 0, dp(10)));
        return b;
    }

    CheckBox check(String label, boolean on) {
        CheckBox c = new CheckBox(this);
        c.setText(label);
        c.setTextSize(15);
        c.setChecked(on);
        c.setPadding(dp(4), dp(10), 0, dp(10));
        return c;
    }

    private StateListDrawable pressable(int bg, int pressed, int stroke, int radius) {
        StateListDrawable s = new StateListDrawable();
        s.addState(new int[]{android.R.attr.state_pressed}, round(pressed, radius, stroke));
        s.addState(new int[]{}, round(bg, radius, stroke));
        return s;
    }

    GradientDrawable round(int color, int radius, int stroke) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(radius);
        if (stroke != 0) g.setStroke(dp(1), stroke);
        return g;
    }

    private LinearLayout card() {
        LinearLayout c = vbox();
        c.setBackground(round(Color.WHITE, dp(14), LINE));
        c.setPadding(dp(16), dp(14), dp(16), dp(16));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.bottomMargin = dp(12);
        c.setLayoutParams(lp);
        return c;
    }

    LinearLayout vbox() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        return l;
    }

    LinearLayout hbox() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.HORIZONTAL);
        return l;
    }

    /** A number on one line, shrunk to fit the width (FitText). */
    private TextView fit(String s, int maxSp, int minSp, int color) {
        FitText t = new FitText(this, maxSp, minSp);
        t.setText(s);
        t.setTextColor(color);
        t.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return t;
    }

    TextView text(String s, int sp, int color, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return t;
    }

    private void status(TextView t, String msg, int color) {
        if (t == null) return;
        t.setText(msg);
        t.setTextColor(color);
    }

    void toast(String s) { Toast.makeText(this, s, Toast.LENGTH_SHORT).show(); }

    int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    // ------------------------------------------------------------------ list

    static final class Row {
        final String left, main, sub, tag; final int color; boolean big;
        Row big() { big = true; return this; }
        Row(String left, String main, String sub, int color, String tag) {
            this.left = left; this.main = main; this.sub = sub; this.color = color; this.tag = tag;
        }
    }

    private final class RowAdapter extends BaseAdapter {
        private List<Row> rows = new ArrayList<>();

        void set(List<Row> r) { rows = r; notifyDataSetChanged(); }

        @Override public int getCount() { return rows.size(); }
        @Override public Object getItem(int i) { return rows.get(i); }
        @Override public long getItemId(int i) { return i; }
        @Override public boolean isEnabled(int i) { return false; }

        @Override public View getView(int i, View v, ViewGroup parent) {
            Holder h;
            if (v == null) {
                LinearLayout r = hbox();
                r.setGravity(Gravity.CENTER_VERTICAL);
                r.setPadding(dp(12), dp(7), dp(12), dp(7));
                h = new Holder();
                h.left = text("", 12, MUTED, false);
                r.addView(h.left, new LinearLayout.LayoutParams(dp(62), -2));
                LinearLayout mid = vbox();
                h.main = text("", 15, INK, true);
                h.main.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
                h.sub = text("", 12, MUTED, false);
                h.sub.setMaxLines(2);
                h.sub.setEllipsize(TextUtils.TruncateAt.END);
                mid.addView(h.main);
                mid.addView(h.sub);
                r.addView(mid, new LinearLayout.LayoutParams(0, -2, 1));
                h.tag = text("", 12, Color.WHITE, true);
                h.tag.setPadding(dp(8), dp(2), dp(8), dp(2));
                r.addView(h.tag);
                r.setTag(h);
                v = r;
            } else h = (Holder) v.getTag();
            Row row = rows.get(i);
            h.left.setText(row.left);
            h.main.setText(row.main);
            h.main.setTextSize(TypedValue.COMPLEX_UNIT_SP, row.big ? 24 : 15);
            h.sub.setText(row.sub);
            h.sub.setVisibility(TextUtils.isEmpty(row.sub) ? View.GONE : View.VISIBLE);
            if (row.tag != null) {
                h.tag.setVisibility(View.VISIBLE);
                h.tag.setText(row.tag);
                h.tag.setBackground(round(row.color, dp(10), 0));
            } else h.tag.setVisibility(View.GONE);
            return v;
        }
    }

    private static final class Holder { TextView left, main, sub, tag; }
}
