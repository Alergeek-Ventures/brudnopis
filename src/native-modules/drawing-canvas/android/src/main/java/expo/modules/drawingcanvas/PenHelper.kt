package expo.modules.drawingcanvas

import android.graphics.Rect

/**
 * What DrawingCanvasView needs from a pen backend. Implemented by OnyxHelper (Boox SDK, stock
 * firmware) and WaveInkHelper (Wave Ink daemon on the open Wave system).
 */
interface PenHelper {
    fun configure(strokeWidth: Float, strokeColor: Int, strokeStyle: Int, viewWidth: Int, viewHeight: Int)
    fun updateStrokeStyle(style: Int)
    fun updateStrokeColor(color: Int)
    fun updateStrokeWidth(width: Float)
    fun updateExcludeRects(rects: List<Rect>)
    fun openRawDrawing()
    fun setRawDrawingEnabled(enabled: Boolean)
    fun toggleRawDrawing()
    /** The app is about to change the screen: show it at once instead of when the pen has rested. */
    fun yieldScreen()
    fun close()
}
