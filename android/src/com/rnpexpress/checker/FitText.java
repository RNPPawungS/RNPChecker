package com.rnpexpress.checker;

import android.content.Context;
import android.text.TextUtils;
import android.util.TypedValue;
import android.widget.TextView;

/**
 * A one-line TextView for a number (Waybill No., Box No.): the text gets smaller until it fits the width, so a long number
 * never wraps a digit to a second line (large font setting / narrow screen). Never smaller than minSp.
 * (TextView auto-size needs Android 8; the app runs from Android 5.)
 */
final class FitText extends TextView {
    private float maxPx;
    private final float minPx;

    FitText(Context c, float maxSp, float minSp) {
        super(c);
        maxPx = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, maxSp, c.getResources().getDisplayMetrics());
        minPx = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, minSp, c.getResources().getDisplayMetrics());
        setSingleLine(true);
        setMaxLines(1);
        setEllipsize(TextUtils.TruncateAt.END); // only if even minSp does not fit
        setIncludeFontPadding(false);
        setTextSize(TypedValue.COMPLEX_UNIT_PX, maxPx);
    }

    /** A new largest size (sp), e.g. after the text changed length. */
    void setMaxSp(float sp) {
        maxPx = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp, getResources().getDisplayMetrics());
        requestLayout();
    }

    @Override protected void onMeasure(int w, int h) {
        int mode = MeasureSpec.getMode(w);
        if (mode != MeasureSpec.UNSPECIFIED) fit(MeasureSpec.getSize(w) - getCompoundPaddingLeft() - getCompoundPaddingRight());
        super.onMeasure(w, h);
    }

    private void fit(int avail) {
        if (avail <= 0) return;
        CharSequence t = getText();
        float size = maxPx;
        getPaint().setTextSize(size);
        float need = getPaint().measureText(t, 0, t.length());
        if (need > avail) size = Math.max(minPx, size * avail / need * 0.98f);
        if (Math.abs(getTextSize() - size) > 0.5f) setTextSize(TypedValue.COMPLEX_UNIT_PX, size);
        else getPaint().setTextSize(getTextSize());
    }
}
