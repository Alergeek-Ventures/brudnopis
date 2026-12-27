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
    private val onPathIgnored: () -> Unit = {},
) : PenHelper {
    companion object {
        const val PRESSURE_SCALE = 4095f
        /** inkd answers within a few ms, or after about 50 when it is just switching the panel. */
        const val PAUSE_TIMEOUT_MS = 100L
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
    private var limitRect: Rect? = null
    private var opened = false

    /** One stroke or one eraser path, as a list of [x, y, pressure, timestamp]. */
    private class PenPath(val erasing: Boolean, val points: MutableList<FloatArray>)

    // Frames arrive on the "wave-ink" reader thread, everything else runs on the UI thread.
    // This is the only state both touch; always under penLock.
    private val penLock = Any()
    private var current: PenPath? = null
    private val finished = ArrayDeque<PenPath>()
    private var accepting = false
    private var ignoring = false
    private var excludeRects: List<Rect> = emptyList()

    private val session = InkSession(surfaceView, object : InkSession.Listener {
        override fun onPenDown(x: Float, y: Float, pressure: Float, tMs: Long) =
            beginPath(erasing = false, x, y, pressure, tMs)

        override fun onPoints(points: FloatArray, count: Int) = extendPath(points, count)

        override fun onPenUp(x: Float, y: Float, pressure: Float, tMs: Long) = endPath(x, y, pressure, tMs)

        override fun onEraserDown(x: Float, y: Float, pressure: Float, tMs: Long) =
            beginPath(erasing = true, x, y, pressure, tMs)

        override fun onEraserPoints(points: FloatArray, count: Int) = extendPath(points, count)

        override fun onEraserUp(x: Float, y: Float, pressure: Float, tMs: Long) = endPath(x, y, pressure, tMs)

        override fun onError(message: String) {
            android.util.Log.w("DrawingCanvas", "WaveInk: $message")
        }
    })

    private fun beginPath(erasing: Boolean, x: Float, y: Float, pressure: Float, tMs: Long) {
        synchronized(penLock) {
            // inkd clips its live trace to the exclude rects but still reports the points.
            ignoring = excludeRects.any { it.contains(x.toInt(), y.toInt()) }
            current = if (accepting && !ignoring) {
                PenPath(erasing, mutableListOf(penPoint(x, y, pressure, tMs.toFloat())))
            } else {
                null
            }
        }
    }

    // Points without a pen-down are dropped: inkd may still send a few after its answer to the
    // pause, when stopPen() has already closed the stroke.
    private fun extendPath(points: FloatArray, count: Int) {
        synchronized(penLock) {
            val path = current ?: return
            for (i in 0 until count) {
                val o = i * 4
                path.points.add(penPoint(points[o], points[o + 1], points[o + 2], points[o + 3]))
            }
        }
    }

    private fun endPath(x: Float, y: Float, pressure: Float, tMs: Long) {
        synchronized(penLock) {
            if (ignoring) {
                ignoring = false
                // It may have left the excluded area, and then inkd drew the rest of it.
                surfaceView.post { onPathIgnored() }
                return
            }
            val path = current ?: return
            path.points.add(penPoint(x, y, pressure, tMs.toFloat()))
            finished.add(path)
            current = null
        }
        surfaceView.post { deliverFinishedPaths() }
    }

    private fun penPoint(x: Float, y: Float, pressure: Float, tMs: Float) =
        floatArrayOf(x, y, pressure * PRESSURE_SCALE, tMs)

    /** UI thread: pass finished paths on, oldest first. */
    private fun deliverFinishedPaths() {
        while (true) {
            val path = synchronized(penLock) { finished.removeFirstOrNull() } ?: return
            if (path.erasing) {
                onEraserDrawn(path.points)
                onEraserFinished()
            } else {
                onStrokeDrawn(path.points)
                onStrokeFinished()
            }
        }
    }

    /**
     * UI thread: stop taking pen input. inkd reports no pen-up for a path with the pen still down.
     * From protocol revision 1 on it sends the points it has read and then the answer, so the path
     * ends when the answer is here. An older inkd answers without them, and the path ends with the
     * points that came before.
     */
    private fun stopPen() {
        synchronized(penLock) {
            if (!accepting) return // paused already; inkd may be busy giving the panel back
            accepting = false
        }
        session.setEnabled(false)
        // Also with the pen up: a pen-down may be on its way, and the next command would end the pause.
        session.awaitAnswers(PAUSE_TIMEOUT_MS)
        synchronized(penLock) {
            current?.let { finished.add(it) }
            current = null
        }
        deliverFinishedPaths()
    }

    override fun configure(strokeWidth: Float, strokeColor: Int, strokeStyle: Int, viewWidth: Int, viewHeight: Int) {
        width = strokeWidth; color = strokeColor; style = strokeStyle
        limitRect = Rect(0, 0, viewWidth, viewHeight)
        if (opened) push()
    }
    override fun updateStrokeStyle(style: Int) { this.style = style; if (opened) session.setStyle(currentStyle()) }
    override fun updateStrokeColor(color: Int) { this.color = color; if (opened) session.setStyle(currentStyle()) }
    override fun updateStrokeWidth(width: Float) { this.width = width; if (opened) session.setStyle(currentStyle()) }
    override fun updateExcludeRects(rects: List<Rect>) {
        synchronized(penLock) { excludeRects = rects }
        if (opened) session.setRegions(limits(), excludeRects)
    }

    override fun openRawDrawing() {
        if (opened) { // start on a paused session ends the pause, as on Onyx
            setRawDrawingEnabled(true)
            return
        }
        synchronized(penLock) { accepting = true }
        session.open(currentStyle(), limits(), excludeRects)
        opened = true
    }
    override fun setRawDrawingEnabled(enabled: Boolean) {
        if (!opened) return
        if (!enabled) {
            stopPen()
            return
        }
        synchronized(penLock) { accepting = true }
        session.setEnabled(true)
    }

    /**
     * Nothing to do. The Onyx SDK needs the off/on pair to show a redraw. inkd gives the panel back
     * to the compositor by itself on eraser-up, and the pair would cut a stroke that has begun since.
     */
    override fun toggleRawDrawing() {}

    override fun yieldScreen() { if (opened) session.yieldScreen() }

    override fun close() {
        if (!opened) return
        try {
            stopPen() // STOP alone would drop the points inkd has not sent yet
        } finally {
            session.close() // or inkd keeps the pen for this session
            opened = false
        }
    }

    private fun currentStyle() = InkSession.Style(style, width, color, antialias = false)
    private fun limits(): List<Rect> = limitRect?.let { listOf(it) } ?: emptyList()
    private fun push() { session.setStyle(currentStyle()); session.setRegions(limits(), excludeRects) }
}
