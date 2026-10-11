package expo.modules.drawingcanvas

import android.graphics.Rect
import android.view.SurfaceView
import wave.ink.InkSession

/**
 * Pen backend for the Wave system: the system daemon (inkd) draws the instant stroke with libink
 * and streams back the exact points it rasterised. Same callback contract as OnyxHelper
 * (points as [x, y, pressure, timestamp]; pressure in the SDK's 0..4095 scale so the rest of the
 * view is unchanged).
 */
class WaveInkHelper(
    private val surfaceView: SurfaceView,
    private val onStrokeDrawn: (List<FloatArray>) -> Unit,
    private val onStrokeFinished: () -> Unit,
    private val onEraserDrawn: (List<FloatArray>) -> Unit = {},
    private val onEraserFinished: () -> Unit = {},
) : PenHelper {
    companion object {
        const val PRESSURE_SCALE = 4095f
        fun isAvailable(): Boolean = InkSession.isAvailable()
        /** Wave Ink style ids share the Onyx TouchHelper numbering used by styleStringToInt. */
        fun styleStringToInt(style: String): Int = when (style) {
            "fountain" -> InkSession.STYLE_FOUNTAIN
            "marker" -> InkSession.STYLE_MARKER
            else -> InkSession.STYLE_PENCIL
        }
    }

    private var width = 3f
    private var color = android.graphics.Color.BLACK
    private var style = InkSession.STYLE_PENCIL
    private var excludeRects: List<Rect> = emptyList()
    private var limitRect: Rect? = null
    private var opened = false

    private val session = InkSession(surfaceView, object : InkSession.Listener {
        override fun onPenDown(x: Float, y: Float, pressure: Float, tMs: Long) {
            onStrokeDrawn(listOf(floatArrayOf(x, y, pressure * PRESSURE_SCALE, tMs.toFloat())))
        }
        override fun onPoints(points: FloatArray, count: Int) {
            val list = ArrayList<FloatArray>(count)
            for (i in 0 until count) {
                list.add(floatArrayOf(points[i * 4], points[i * 4 + 1], points[i * 4 + 2] * PRESSURE_SCALE, points[i * 4 + 3]))
            }
            onStrokeDrawn(list)
        }
        override fun onPenUp(x: Float, y: Float, pressure: Float, tMs: Long) {
            onStrokeDrawn(listOf(floatArrayOf(x, y, pressure * PRESSURE_SCALE, tMs.toFloat())))
            surfaceView.post { onStrokeFinished() }
        }
        override fun onEraserDown(x: Float, y: Float, pressure: Float, tMs: Long) {
            onEraserDrawn(listOf(floatArrayOf(x, y, pressure * PRESSURE_SCALE, tMs.toFloat())))
        }
        override fun onEraserPoints(points: FloatArray, count: Int) {
            val list = ArrayList<FloatArray>(count)
            for (i in 0 until count) list.add(floatArrayOf(points[i * 4], points[i * 4 + 1], points[i * 4 + 2] * PRESSURE_SCALE, points[i * 4 + 3]))
            onEraserDrawn(list)
        }
        override fun onEraserUp(x: Float, y: Float, pressure: Float, tMs: Long) {
            onEraserDrawn(listOf(floatArrayOf(x, y, pressure * PRESSURE_SCALE, tMs.toFloat())))
            surfaceView.post { onEraserFinished() }
        }
        override fun onError(message: String) {
            android.util.Log.w("DrawingCanvas", "WaveInk: $message")
        }
    })

    override fun configure(strokeWidth: Float, strokeColor: Int, strokeStyle: Int, viewWidth: Int, viewHeight: Int) {
        width = strokeWidth; color = strokeColor; style = strokeStyle
        limitRect = Rect(0, 0, viewWidth, viewHeight)
        if (opened) push()
    }
    override fun updateStrokeStyle(style: Int) { this.style = style; if (opened) session.setStyle(currentStyle()) }
    override fun updateStrokeColor(color: Int) { this.color = color; if (opened) session.setStyle(currentStyle()) }
    override fun updateStrokeWidth(width: Float) { this.width = width; if (opened) session.setStyle(currentStyle()) }
    override fun updateExcludeRects(rects: List<Rect>) { excludeRects = rects; if (opened) session.setRegions(limits(), excludeRects) }

    override fun openRawDrawing() {
        if (opened) return
        session.open(currentStyle(), limits(), excludeRects)
        opened = true
    }
    override fun setRawDrawingEnabled(enabled: Boolean) { if (opened) session.setEnabled(enabled) }
    override fun toggleRawDrawing() { if (opened) { session.setEnabled(false); session.setEnabled(true) } }
    override fun close() { if (opened) { session.close(); opened = false } }

    private fun currentStyle() = InkSession.Style(style, width, color, antialias = false)
    private fun limits(): List<Rect> = limitRect?.let { listOf(it) } ?: emptyList()
    private fun push() { session.setStyle(currentStyle()); session.setRegions(limits(), excludeRects) }
}
