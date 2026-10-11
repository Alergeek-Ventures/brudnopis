package ventures.alergeek.brudnopis.ink

import android.graphics.Bitmap

/**
 * Open ink rasteriser shared with the system pen daemon (libink). Rendering a stroke here
 * yields exactly the pixels the panel showed while writing, so the final/stored rendering
 * never differs from the instant one.
 *
 * points: flat FloatArray [x, y, pressure 0..1, timestampMs] in bitmap pixel coordinates.
 * style: 0 pencil, 1 fountain, 2 marker, 3 ballpoint (same values the system uses).
 */
object Ink {
    init { System.loadLibrary("ink_jni") }

    /** Returns the dirty rect [l, t, r, b] or null if the bitmap format is not ARGB_8888. */
    external fun renderStroke(bitmap: Bitmap, points: FloatArray, style: Int, baseWidth: Float,
                              argbColor: Int, antialias: Boolean): IntArray?

    external fun widthForPressure(style: Int, baseWidth: Float, pressure: Float): Float
}
