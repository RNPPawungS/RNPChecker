package com.rnpexpress.checker;

import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.drawable.Drawable;

/** A printer, drawn on a 24 x 24 grid (the printer emoji is missing or in colour on some phones). */
final class PrinterIcon extends Drawable {
    private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final int size;

    PrinterIcon(int size, int color) {
        this.size = size;
        p.setColor(color);
        p.setStyle(Paint.Style.STROKE);
        p.setStrokeWidth(2);
        p.setStrokeJoin(Paint.Join.ROUND);
        p.setStrokeCap(Paint.Cap.ROUND);
    }

    @Override public void draw(Canvas c) {
        c.save();
        c.translate(getBounds().left, getBounds().top);
        c.scale(getBounds().width() / 24f, getBounds().height() / 24f);
        c.drawLines(new float[] { 6, 9, 6, 3, 6, 3, 18, 3, 18, 3, 18, 9 }, p);            // paper going in
        c.drawLines(new float[] { 6, 18, 3, 18, 3, 18, 3, 9, 3, 9, 21, 9, 21, 9, 21, 18, 21, 18, 18, 18 }, p); // body
        c.drawRect(6, 14, 18, 21, p);                                                     // label coming out
        c.restore();
    }

    @Override public int getIntrinsicWidth() { return size; }
    @Override public int getIntrinsicHeight() { return size; }
    @Override public void setAlpha(int alpha) { p.setAlpha(alpha); }
    @Override public void setColorFilter(ColorFilter f) { p.setColorFilter(f); }
    @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
}
