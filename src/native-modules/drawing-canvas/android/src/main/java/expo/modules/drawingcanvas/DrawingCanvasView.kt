package expo.modules.drawingcanvas

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Region
import android.os.SystemClock
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * Retained stroke data for eraser hit-testing and bitmap redraw.
 * Mirrors the JS-side Stroke type — kept in sync via index.
 */
private data class StrokeData(
    val points: List<FloatArray>,
    val color: Int,
    val width: Float,
    /** Pen style — "pencil", "fountain", or "marker". */
    val style: String,
    /** Pre-computed bounding box for fast eraser pre-filtering. */
    val bounds: RectF,
)

/**
 * Native drawing canvas. Uses Onyx Boox SDK (via OnyxHelper) for
 * low-latency pen input when available. On non-Boox devices, shows
 * a static white surface.
 *
 * IMPORTANT: This class must NOT reference any Onyx SDK types directly.
 * All SDK access goes through OnyxHelper, which is loaded lazily.
 * This prevents NoClassDefFoundError on non-Boox devices.
 */
class DrawingCanvasView(
    context: Context,
    appContext: AppContext
) : ExpoView(context, appContext) {

    override val shouldUseAndroidLayout: Boolean = true

    val onReady by EventDispatcher()
    val onStrokeEnd by EventDispatcher()
    val onEraseEnd by EventDispatcher()

    private var bitmap: Bitmap? = null
    private var bitmapCanvas: Canvas? = null
    private var strokeCount: Int = 0

    // Accumulates points for the current stroke across multiple batches.
    // Each FloatArray is [x, y, pressure, timestamp]. Cleared on stroke end.
    private val currentStrokePoints = mutableListOf<FloatArray>()

    // Accumulates eraser path points across multiple batches.
    // Each FloatArray is [x, y, pressure, timestamp]. Cleared on erase end.
    private val currentEraserPoints = mutableListOf<FloatArray>()

    // Retained strokes for eraser hit-testing and bitmap redraw.
    // Kept in sync with JS strokesRef by index — eraseEnd reports
    // indices to splice, and new strokes are always appended.
    private val strokes = mutableListOf<StrokeData>()

    // Current pen settings — updated via props from React Native.
    private var currentStrokeStyle: String = "pencil"
    private var currentStrokeColor: Int = Color.BLACK
    private var currentStrokeWidth: Float = 5f

    private val strokePaint = Paint().apply {
        color = Color.BLACK
        strokeWidth = 5f
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        isAntiAlias = true
    }

    private val bitmapPaint = Paint()

    // ── Background pattern ─────────────────────────────────────────

    private var backgroundPattern: String = "blank"

    /** Dot spacing in pixels. ~80px ≈ 9mm at 226 DPI (Boox standard). */
    private val dotSpacing = 80f
    /** Dot radius in pixels. */
    private val dotRadius = 3f

    private val dotPaint = Paint().apply {
        color = Color.LTGRAY
        style = Paint.Style.FILL
        isAntiAlias = true
        strokeCap = Paint.Cap.ROUND
    }

    // ── Eraser hit-testing ─────────────────────────────────────────

    /** Paint used to expand the eraser path into a corridor via getFillPath. */
    private val eraserExpansionPaint = Paint().apply {
        style = Paint.Style.STROKE
        strokeWidth = 30f
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }

    // OnyxHelper is typed as Any? to avoid referencing SDK types.
    // Actual type is OnyxHelper, loaded lazily in initTouchHelper().
    private var onyxHelper: Any? = null
    // Wave system: strokes rasterised by libink on both sides (see WaveInkHelper)
    private var useWaveInk = false

    // The exclude rects prop usually arrives before the surface, and so before the pen backend.
    private var excludeRects: List<Rect> = emptyList()

    /** When the last stroke or erase was sent to JS (elapsedRealtime). */
    private var lastPenEventAt = 0L

    private val surfaceView = SurfaceView(context)

    /** Lies over the SurfaceView once drawing has stopped, see coverSurface(). */
    private var surfaceCover: View? = null

    private val surfaceCallback = object : SurfaceHolder.Callback {
        override fun surfaceCreated(holder: SurfaceHolder) {
            val w = surfaceView.width
            val h = surfaceView.height
            if (w <= 0 || h <= 0) return

            // The bitmap and the strokes outlive the surface. Keep them, so that the pen can start
            // at once: loading a large note again takes over a second, and strokes made meanwhile
            // are lost.
            val kept = bitmap
            if (kept == null || kept.width != w || kept.height != h || currentStrokePoints.isNotEmpty()) {
                // The Onyx SDK may leave a stroke unfinished when it closes. JS never hears of it,
                // so it must not stay on the bitmap.
                currentStrokePoints.clear()
                createBitmap(w, h)
            }
            drawBitmapToSurface()

            // Initialize the Onyx SDK but do NOT open raw drawing yet.
            // Raw drawing freezes the e-ink screen for normal Android rendering,
            // so we must finish loading + rendering existing strokes first.
            // The JS-side XState machine calls startDrawing() after loadStrokes.
            initTouchHelper()

            // Signal to JS that the canvas is ready to receive commands.
            onReady(emptyMap<String, Any>())
        }

        override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            val oldBitmap = bitmap
            if (oldBitmap != null && (oldBitmap.width != width || oldBitmap.height != height)) {
                // Not a copy of the old bitmap: after a rotation it lacks what lay outside it.
                createBitmap(width, height)
                oldBitmap.recycle()
                drawBitmapToSurface()
            }
        }

        override fun surfaceDestroyed(holder: SurfaceHolder) {
            closeTouchHelper()
        }
    }

    init {
        surfaceView.holder.addCallback(surfaceCallback)
        addView(surfaceView, ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT
        ))
    }

    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
        surfaceView.layout(0, 0, r - l, b - t)
    }

    /**
     * The window shows the SurfaceView through a hole that it updates only in a layout pass of the
     * whole window, and React Native removes this view without one. A hole that is still open when
     * the SurfaceView is gone is black. An opaque view on top closes it while the SurfaceView is
     * still there. Not left to the "Saving…" overlay, which may not be mounted yet. On Onyx
     * refreshScreen() asks for the layout pass before the note closes.
     *
     * The SurfaceView goes away in the same frame, not later with the note screen. The system holds
     * the panel from the moment that layer is gone until the window is quiet, and then flashes once.
     * Gone late, it leaves the note list on the panel for a moment before that flash. Gone now, the
     * list is drawn while the panel is held, and the flash is the first to show it.
     */
    private fun coverSurface() {
        if (surfaceCover != null) return
        val cover = View(context)
        cover.setBackgroundColor(Color.WHITE)
        addView(cover)
        cover.layout(0, 0, width, height) // React Native lays out only its own views
        surfaceCover = cover
        surfaceView.visibility = View.INVISIBLE
        rootView.requestLayout()
    }

    /**
     * For a note screen removed without stopDrawing(): closes the hole afterwards, see
     * coverSurface(). Posted, so that the view is really gone by then.
     */
    override fun onDetachedFromWindow() {
        val root = rootView
        super.onDetachedFromWindow()
        if (useWaveInk) root.post { root.requestLayout() }
    }

    // ── Background rendering ───────────────────────────────────────

    /**
     * Draw the canvas background (white fill + optional dot grid).
     * Called from surfaceCreated, surfaceChanged, loadStrokes, clear,
     * and after eraser redraw.
     */
    private fun drawBackground(canvas: Canvas, width: Int, height: Int) {
        canvas.drawColor(Color.WHITE)

        if (backgroundPattern == "dotted") {
            drawDottedBackground(canvas, width, height)
        }
    }

    /**
     * Draw a dot grid pattern using drawPoints for efficiency.
     * A single drawPoints call with Cap.ROUND renders all dots
     * as circles — much faster than individual drawCircle calls.
     */
    private fun drawDottedBackground(canvas: Canvas, width: Int, height: Int) {
        // Count dots to pre-allocate the float array
        val cols = ((width - dotSpacing) / dotSpacing).toInt() + 1
        val rows = ((height - dotSpacing) / dotSpacing).toInt() + 1
        if (cols <= 0 || rows <= 0) return

        // drawPoints takes pairs of (x, y) floats
        val points = FloatArray(cols * rows * 2)
        var idx = 0
        for (row in 0 until rows) {
            val y = dotSpacing + row * dotSpacing
            for (col in 0 until cols) {
                val x = dotSpacing + col * dotSpacing
                points[idx++] = x
                points[idx++] = y
            }
        }

        // strokeWidth controls the dot diameter with Cap.ROUND
        dotPaint.strokeWidth = dotRadius * 2
        canvas.drawPoints(points, 0, idx, dotPaint)
    }

    // ── Onyx integration (all SDK access via OnyxHelper) ───────────

    /**
     * Initialize the Onyx SDK TouchHelper and configure it, but do NOT open
     * raw drawing. Raw drawing freezes the e-ink screen for normal Android
     * rendering — opening it must be deferred until after existing strokes
     * are loaded and blitted to the SurfaceView.
     *
     * Call startDrawing() separately to open raw drawing mode.
     */
    private fun initTouchHelper() {
        try {
            if (WaveInkHelper.isAvailable()) {
                // Wave system: the open ink daemon draws, and we render final strokes with the
                // very same rasteriser (libink), so instant and stored strokes are identical.
                useWaveInk = true
                val helper = WaveInkHelper(
                    surfaceView = surfaceView,
                    onStrokeDrawn = { points -> handleStrokePoints(points) },
                    onStrokeFinished = { refreshAfterStroke() },
                    onEraserDrawn = { points -> handleEraserPoints(points) },
                    onEraserFinished = { handleEraseEnd() },
                    onPathIgnored = { drawBitmapToSurface() },
                )
                helper.updateExcludeRects(excludeRects)
                helper.configure(strokePaint.strokeWidth, strokePaint.color,
                    WaveInkHelper.styleStringToInt(currentStrokeStyle), surfaceView.width, surfaceView.height)
                onyxHelper = helper
                android.util.Log.i("DrawingCanvas", "WaveInkHelper initialized (raw drawing NOT started)")
                return
            }
            val helper = OnyxHelper(
                surfaceView = surfaceView,
                onStrokeDrawn = { points -> handleStrokePoints(points) },
                onStrokeFinished = { refreshAfterStroke() },
                onEraserDrawn = { points -> handleEraserPoints(points) },
                onEraserFinished = { handleEraseEnd() },
            )
            val sdkStyle = try { OnyxHelper.styleStringToInt(currentStrokeStyle) } catch (_: Throwable) { 0 }
            helper.configure(strokePaint.strokeWidth, strokePaint.color, sdkStyle, surfaceView.width, surfaceView.height)
            onyxHelper = helper
            android.util.Log.i("DrawingCanvas", "OnyxHelper initialized (raw drawing NOT started)")
        } catch (e: NoClassDefFoundError) {
            android.util.Log.w("DrawingCanvas", "Onyx SDK not available: ${e.message}")
            onyxHelper = null
        } catch (e: Throwable) {
            android.util.Log.e("DrawingCanvas", "OnyxHelper init failed: ${e.javaClass.name}: ${e.message}")
            e.printStackTrace()
            onyxHelper = null
        }
    }

    /**
     * Open raw drawing mode — freezes the e-ink screen for Android rendering
     * and starts capturing stylus input. Called by the JS-side XState machine
     * AFTER loadStrokes has completed and the bitmap is visible on screen.
     */
    fun startDrawing() {
        try {
            val helper = onyxHelper as? PenHelper ?: return
            helper.openRawDrawing()
            android.util.Log.i("DrawingCanvas", "Raw drawing started")
        } catch (e: Throwable) {
            android.util.Log.w("DrawingCanvas", "startDrawing failed: ${e.message}")
        }
    }

    /**
     * Close raw drawing mode permanently — disables SDK input capture and
     * releases resources. The SurfaceView surface stays alive so the bitmap
     * remains visible until the view unmounts. On Wave a white cover replaces it.
     *
     * Blits the current bitmap to the SurfaceView BEFORE closing raw drawing
     * so the e-ink panel shows up-to-date content (including new strokes drawn
     * during this session) when the screen unfreezes.
     *
     * Idempotent: safe to call when raw drawing is already closed.
     * Called by the JS-side XState machine before navigating away.
     */
    fun stopDrawing() {
        android.util.Log.i("DrawingCanvas", "stopDrawing: ENTERED")
        drawBitmapToSurface()
        closeTouchHelper()
        if (useWaveInk) coverSurface()
        android.util.Log.i("DrawingCanvas", "stopDrawing: DONE")
    }

    /**
     * Temporarily disable raw drawing — unfreezes the e-ink screen for normal
     * Android rendering so overlay views (toolbar) receive touch events.
     * Blits the current bitmap to the SurfaceView first so the user sees
     * up-to-date content while drawing is paused.
     *
     * Call resumeDrawing() to re-enable. Does NOT null the OnyxHelper.
     *
     * @return true when no stroke or erase can still be on its way to JS. Events and the result
     * of this call travel separately, so the last event must be PEN_EVENT_SETTLE_MS old. Wave Ink
     * only: it finishes a stroke in progress here. The Onyx SDK may report one later.
     */
    fun pauseDrawing(): Boolean {
        try {
            val helper = onyxHelper as? PenHelper ?: return false
            // Blit current bitmap to the SurfaceView BEFORE disabling raw drawing
            // so strokes remain visible when the e-ink screen unfreezes.
            drawBitmapToSurface()
            helper.setRawDrawingEnabled(false)
            android.util.Log.i("DrawingCanvas", "Raw drawing paused (with blit)")
            return useWaveInk && SystemClock.elapsedRealtime() - lastPenEventAt >= PEN_EVENT_SETTLE_MS
        } catch (e: Throwable) {
            android.util.Log.w("DrawingCanvas", "pauseDrawing failed: ${e.message}")
            return false
        }
    }

    /**
     * Re-enable raw drawing after a pause. Freezes the e-ink screen again
     * and resumes stylus input capture.
     */
    fun resumeDrawing() {
        try {
            val helper = onyxHelper as? PenHelper ?: return
            helper.setRawDrawingEnabled(true)
            android.util.Log.i("DrawingCanvas", "Raw drawing resumed")
        } catch (e: Throwable) {
            android.util.Log.w("DrawingCanvas", "resumeDrawing failed: ${e.message}")
        }
    }

    /** A control over the canvas was touched. Drawing stays on. */
    fun yieldScreen() {
        (onyxHelper as? PenHelper)?.yieldScreen()
    }

    private fun handleStrokePoints(points: List<FloatArray>) {
        if (points.isEmpty()) return

        // Accumulate points for serialization on stroke end
        currentStrokePoints.addAll(points)

        // For fountain pen: skip per-batch bitmap rendering. The SDK's
        // NeoFountainPenWrapper uses internal state (pressure smoothing,
        // width interpolation) that resets between calls, so rendering
        // partial batches produces a different result than a single full-
        // stroke call. We render the complete stroke once in
        // refreshAfterStroke() instead. The SDK's own e-ink layer handles
        // the live preview, so the user still sees the stroke while drawing.
        if (currentStrokeStyle != "fountain" && !useWaveInk) {
            renderPointsToBitmap(points, strokePaint, currentStrokeStyle)
        }
        strokeCount++
    }

    /**
     * Render a list of [x, y, pressure, timestamp] points to the bitmap canvas.
     * Pure rendering — no side effects on stroke state.
     *
     * For "fountain" style, varies stroke width per segment based on pressure
     * data (index 2 of each point). For "marker" style, renders at 30% opacity
     * so it highlights rather than covers underlying content. For all other
     * styles, draws a constant-width path using the paint's strokeWidth.
     */
    private fun renderPointsToBitmap(points: List<FloatArray>, paint: Paint, style: String = "pencil") {
        val canvas = bitmapCanvas ?: return
        if (points.isEmpty()) return
        if (useWaveInk) {
            renderWithInk(points, paint, style)
            return
        }

        if (style == "fountain") {
            renderFountainToBitmap(points, paint)
            return
        }

        // Marker strokes render at 30% opacity so they highlight content
        // rather than covering it. Save/restore alpha to avoid leaking.
        val savedAlpha = paint.alpha
        if (style == "marker") {
            paint.alpha = 77 // ~30% of 255
        }

        val path = Path()
        var prevX = points[0][0]
        var prevY = points[0][1]
        path.moveTo(prevX, prevY)

        for (i in 1 until points.size) {
            val x = points[i][0]
            val y = points[i][1]
            // Skip large vertical jumps (artifact filtering, from PngNote)
            if (abs(prevY - y) >= 30 && abs(prevX - x) < 2) continue
            path.quadTo(prevX, prevY, x, y)
            prevX = x
            prevY = y
        }

        canvas.drawPath(path, paint)

        if (style == "marker") {
            paint.alpha = savedAlpha
        }
    }

    /**
     * Render fountain pen strokes using the Onyx SDK's NeoFountainPenWrapper.
     * Delegates to OnyxHelper to keep SDK type references isolated.
     * Falls back to constant-width rendering if the SDK is unavailable.
     */
    /**
     * Wave system: render with libink (same code as the system's instant stroke). Points carry
     * pressure in the 0..4095 scale; libink takes 0..1.
     */
    private fun renderWithInk(points: List<FloatArray>, paint: Paint, style: String) {
        val bmp = bitmap ?: return
        val flat = FloatArray(points.size * 4)
        for ((i, p) in points.withIndex()) {
            flat[i * 4] = p[0]; flat[i * 4 + 1] = p[1]
            flat[i * 4 + 2] = (p[2] / WaveInkHelper.PRESSURE_SCALE).coerceIn(0f, 1f)
            flat[i * 4 + 3] = if (p.size > 3) p[3] else 0f
        }
        try {
            ventures.alergeek.brudnopis.ink.Ink.renderStroke(
                bmp, flat, WaveInkHelper.styleStringToInt(style), paint.strokeWidth, paint.color, false)
        } catch (e: Throwable) {
            android.util.Log.w("DrawingCanvas", "libink render failed: ${e.message}")
        }
    }

    private fun renderFountainToBitmap(points: List<FloatArray>, paint: Paint) {
        val canvas = bitmapCanvas ?: return
        try {
            OnyxHelper.renderFountainPen(canvas, paint, points, paint.strokeWidth)
        } catch (_: Throwable) {
            // SDK unavailable (non-Boox device) — fall back to constant-width path
            val path = Path()
            var prevX = points[0][0]
            var prevY = points[0][1]
            path.moveTo(prevX, prevY)
            for (i in 1 until points.size) {
                val x = points[i][0]
                val y = points[i][1]
                if (abs(prevY - y) >= 30 && abs(prevX - x) < 2) continue
                path.quadTo(prevX, prevY, x, y)
                prevX = x
                prevY = y
            }
            canvas.drawPath(path, paint)
        }
    }

    private fun refreshAfterStroke() {
        // The Onyx SDK may end a stroke that it never sent points of. JS drops it, so keeping it
        // here would shift the indices that an erase reports.
        if (currentStrokePoints.isEmpty()) return

        // Don't toggle raw drawing here — that causes a delay on the next
        // pen-down because the SDK needs to re-enter raw mode. Instead, stay
        // in raw drawing mode continuously. The SDK renders the live preview;
        // we just silently update our bitmap for persistence.
        //
        // The bitmap is NOT blitted to the SurfaceView here because the screen
        // is frozen in raw mode anyway. It will be shown when raw drawing is
        // explicitly disabled (e.g., navigating away, clear).

        // For fountain pen: render the complete stroke now that all points are
        // accumulated. Per-batch rendering was skipped in handleStrokePoints()
        // because NeoFountainPenWrapper's pressure smoothing algorithm produces
        // different results for partial vs complete point lists.
        if (currentStrokeStyle == "fountain" || useWaveInk) {
            renderPointsToBitmap(currentStrokePoints, strokePaint, currentStrokeStyle)
        }
        // Wave: the system shows the app surface again after an eraser pass or ~1 s of
        // idle, and it also copies the surface into the pen buffer on the next pen-down.
        // Keep the surface identical to the bitmap after every stroke or strokes vanish.
        if (useWaveInk) {
            drawBitmapToSurface()
        }

        // Serialize accumulated stroke points as "x,y,p;x,y,p;..." packed string
        val pointsString = serializePoints(currentStrokePoints)

        // Retain stroke data for eraser hit-testing
        val strokeData = StrokeData(
            points = currentStrokePoints.map { it.copyOf() },
            color = strokePaint.color,
            width = strokePaint.strokeWidth,
            style = currentStrokeStyle,
            bounds = computeBounds(currentStrokePoints),
        )
        strokes.add(strokeData)

        currentStrokePoints.clear()

        lastPenEventAt = SystemClock.elapsedRealtime()
        onStrokeEnd(mapOf(
            "pathCount" to strokeCount,
            "points" to pointsString,
            "color" to String.format("#%06X", 0xFFFFFF and strokePaint.color),
            "width" to strokePaint.strokeWidth,
            "style" to currentStrokeStyle,
        ))
    }

    // ── Eraser ─────────────────────────────────────────────────────

    private fun handleEraserPoints(points: List<FloatArray>) {
        if (points.isEmpty()) return
        currentEraserPoints.addAll(points)
    }

    /**
     * Called when the stylus eraser button is released.
     * Hit-tests the eraser path against stored strokes, removes matches,
     * redraws the bitmap (background + remaining strokes), and fires
     * onEraseEnd to JS with the indices of erased strokes.
     */
    private fun handleEraseEnd() {
        val eraserPath = currentEraserPoints.toList()
        currentEraserPoints.clear()

        if (eraserPath.isEmpty() || strokes.isEmpty()) return

        val erasedIndices = findErasedStrokeIndices(eraserPath)
        if (erasedIndices.isEmpty()) return

        // Remove erased strokes in reverse order to keep indices valid
        for (index in erasedIndices) {
            strokes.removeAt(index)
        }
        strokeCount = strokes.size

        // Redraw: background + remaining strokes
        redrawBitmap()
        forceScreenRefresh()

        // Report erased indices to JS (already sorted descending)
        lastPenEventAt = SystemClock.elapsedRealtime()
        onEraseEnd(mapOf(
            "indices" to erasedIndices,
        ))
    }

    /**
     * Hit-test eraser path against stored strokes.
     * Uses Notable's proven algorithm:
     * 1. Build a Path from eraser points
     * 2. Expand it by 30px using Paint.getFillPath (eraser corridor)
     * 3. Convert to Region for point-in-path testing
     * 4. Phase 1: bounding box prefilter
     * 5. Phase 2: check if any stroke point falls inside the eraser region
     *
     * @return indices of erased strokes, sorted descending for safe removal.
     */
    private fun findErasedStrokeIndices(eraserPoints: List<FloatArray>): List<Int> {
        // Build the eraser path
        val rawPath = Path()
        rawPath.moveTo(eraserPoints[0][0], eraserPoints[0][1])
        for (i in 1 until eraserPoints.size) {
            rawPath.lineTo(eraserPoints[i][0], eraserPoints[i][1])
        }

        // Expand into a 30px-wide corridor
        val expandedPath = Path()
        eraserExpansionPaint.getFillPath(rawPath, expandedPath)

        // Compute eraser bounds for prefiltering
        val eraserBounds = RectF()
        expandedPath.computeBounds(eraserBounds, true)
        if (eraserBounds.isEmpty) return emptyList()

        // Convert to Region for efficient point-in-path testing.
        // Region uses integer coordinates, so we work in the canvas
        // coordinate space directly (pixels).
        val clipRect = Rect(
            eraserBounds.left.toInt(),
            eraserBounds.top.toInt(),
            eraserBounds.right.toInt() + 1,
            eraserBounds.bottom.toInt() + 1,
        )
        val eraserRegion = Region()
        eraserRegion.setPath(expandedPath, Region(clipRect))

        val result = mutableListOf<Int>()
        for (i in strokes.indices) {
            val stroke = strokes[i]

            // Phase 1: bounding box prefilter
            if (!RectF.intersects(stroke.bounds, eraserBounds)) continue

            // Phase 2: check if any point falls inside the eraser region
            val hit = stroke.points.any { point ->
                eraserRegion.contains(point[0].toInt(), point[1].toInt())
            }
            if (hit) {
                result.add(i)
            }
        }

        // Sort descending for safe removal / splice
        result.sortDescending()
        return result
    }

    /** Replace the bitmap with one of this size that shows all retained strokes. */
    private fun createBitmap(width: Int, height: Int) {
        val newBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        bitmap = newBitmap
        bitmapCanvas = Canvas(newBitmap)
        redrawBitmap()
    }

    /**
     * Redraw the entire bitmap from scratch: background + all retained strokes.
     * Used after eraser removes strokes, and for a new bitmap.
     */
    private fun redrawBitmap() {
        val canvas = bitmapCanvas ?: return
        val bmp = bitmap ?: return
        drawBackground(canvas, bmp.width, bmp.height)

        val paint = Paint().apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
            isAntiAlias = true
        }

        for (stroke in strokes) {
            paint.color = stroke.color
            paint.strokeWidth = stroke.width
            renderPointsToBitmap(stroke.points, paint, stroke.style)
        }
    }

    // ── Helpers ─────────────────────────────────────────────────────

    /** Compute the bounding box of a list of [x, y, pressure] points. */
    private fun computeBounds(points: List<FloatArray>): RectF {
        if (points.isEmpty()) return RectF()
        var minX = Float.MAX_VALUE
        var minY = Float.MAX_VALUE
        var maxX = Float.MIN_VALUE
        var maxY = Float.MIN_VALUE
        for (p in points) {
            minX = min(minX, p[0])
            minY = min(minY, p[1])
            maxX = max(maxX, p[0])
            maxY = max(maxY, p[1])
        }
        return RectF(minX, minY, maxX, maxY)
    }

    /**
     * Serialize a list of [x, y, pressure, timestamp] points to a packed string.
     * Format: "x,y,p,t;x,y,p,t;..." — integers for x/y/t, 2 decimal places for pressure.
     *
     * The same format is implemented in TypeScript for the JS side:
     * @see features/notes/points.ts — encodePoints/decodePoints
     */
    private fun serializePoints(points: List<FloatArray>): String {
        val sb = StringBuilder(points.size * 16) // rough capacity estimate
        for (i in points.indices) {
            if (i > 0) sb.append(';')
            val p = points[i]
            sb.append(p[0].toInt())  // x
            sb.append(',')
            sb.append(p[1].toInt())  // y
            sb.append(',')
            sb.append(String.format("%.2f", p[2]))  // pressure
            sb.append(',')
            sb.append(p[3].toLong())  // timestamp
        }
        return sb.toString()
    }

    /**
     * Force a screen refresh by toggling raw drawing mode.
     * Used after clear() or when leaving the canvas.
     */
    private fun forceScreenRefresh() {
        drawBitmapToSurface()
        try {
            (onyxHelper as? PenHelper)?.toggleRawDrawing()
        } catch (e: Throwable) {
            android.util.Log.w("DrawingCanvas", "Error toggling raw drawing: ${e.message}")
        }
    }

    private fun drawBitmapToSurface() {
        val bmp = bitmap ?: return
        val holder = surfaceView.holder
        val canvas = holder.lockCanvas() ?: return
        try {
            canvas.drawBitmap(bmp, 0f, 0f, bitmapPaint)
        } finally {
            holder.unlockCanvasAndPost(canvas)
        }
    }

    private fun closeTouchHelper() {
        val helper = onyxHelper as? PenHelper
        android.util.Log.i("DrawingCanvas", "closeTouchHelper: helper=${if (helper != null) "present" else "NULL"}")
        try {
            helper?.close()
        } catch (_: Throwable) {}
        onyxHelper = null
    }

    /**
     * Deserialize a packed point string back to a list of [x, y, pressure, timestamp].
     * Inverse of serializePoints. Returns an empty list for empty input, and for any point with
     * fewer than four fields, exactly as decodePoints in JS does: the two sides count the strokes
     * of a note alike, and an erase reports their indices.
     *
     * Reads in place. A large note has 80,000 points, and split() made six objects of each.
     */
    private fun deserializePoints(packed: String): List<FloatArray> {
        if (packed.isEmpty()) return emptyList()
        val points = ArrayList<FloatArray>(packed.length / 14)
        var start = 0
        while (start <= packed.length) {
            val end = packed.indexOf(';', start).let { if (it < 0) packed.length else it }
            val point = FloatArray(4)
            var from = start
            for (field in 0..3) {
                val comma = packed.indexOf(',', from).let { if (it < 0 || it > end) end else it }
                if (field < 3 && comma == end) return emptyList()
                point[field] = parseNumber(packed, from, comma)
                from = comma + 1
            }
            points.add(point)
            start = end + 1
        }
        return points
    }

    /** The number at [from, to). Anything but plain digits with a sign and a point is left to Kotlin. */
    private fun parseNumber(text: String, from: Int, to: Int): Float {
        var index = from
        val negative = index < to && text[index] == '-'
        if (negative) index++
        val first = index
        var digits = 0L
        var scale = 1.0
        var hasPoint = false
        if (first == to && negative) return Float.NaN
        while (index < to) {
            val c = text[index]
            if (c in '0'..'9' && index - first < 17) {
                digits = digits * 10 + (c - '0')
                if (hasPoint) scale *= 10
            } else if (c == '.' && !hasPoint) {
                hasPoint = true
            } else {
                return text.substring(from, to).trim().toFloatOrNull() ?: Float.NaN
            }
            index++
        }
        val value = (digits / scale).toFloat()
        return if (negative) -value else value
    }

    // ── Public API ─────────────────────────────────────────────────

    /**
     * Set the background pattern. Called by the Expo Modules prop setter.
     * Supported values: "blank" (plain white), "dotted" (dot grid).
     */
    fun setBackgroundPattern(pattern: String) {
        if (backgroundPattern == pattern) return
        backgroundPattern = pattern

        // Redraw if bitmap already exists (prop change after surface created)
        if (bitmapCanvas != null) {
            redrawBitmap()
            forceScreenRefresh()
        }
    }

    /**
     * Set the stroke style. Called by the Expo Modules prop setter.
     * Supported values: "pencil", "fountain", "marker".
     */
    fun setStrokeStyleProp(style: String) {
        if (currentStrokeStyle == style) return
        currentStrokeStyle = style
        try {
            (onyxHelper as? PenHelper)?.updateStrokeStyle(if (useWaveInk) WaveInkHelper.styleStringToInt(style) else OnyxHelper.styleStringToInt(style))
        } catch (_: Throwable) {}
    }

    /**
     * Set the stroke color. Called by the Expo Modules prop setter.
     * @param colorStr hex color string like "#FF0000".
     */
    fun setStrokeColorProp(colorStr: String) {
        val parsedColor = try { Color.parseColor(colorStr) } catch (_: Throwable) { Color.BLACK }
        if (currentStrokeColor == parsedColor) return
        currentStrokeColor = parsedColor
        strokePaint.color = parsedColor
        try {
            (onyxHelper as? PenHelper)?.updateStrokeColor(parsedColor)
        } catch (_: Throwable) {}
    }

    /**
     * Set the stroke width. Called by the Expo Modules prop setter.
     */
    fun setStrokeWidthProp(width: Float) {
        if (currentStrokeWidth == width) return
        currentStrokeWidth = width
        strokePaint.strokeWidth = width
        try {
            (onyxHelper as? PenHelper)?.updateStrokeWidth(width)
        } catch (_: Throwable) {}
    }

    /**
     * Set the exclude rects — areas where the SDK should not capture pen input.
     * Called by the Expo Modules prop setter.
     *
     * Each rect is a map with "x", "y", "width", "height" as Numbers, in dp as React Native
     * reports layout. Wave Ink works in pixels. The Onyx path has always been given the dp
     * numbers unconverted, and is left as it is.
     */
    fun setExcludeRectsProp(rects: List<Map<String, Any>>) {
        val scale = if (WaveInkHelper.isAvailable()) resources.displayMetrics.density.toDouble() else 1.0
        fun px(value: Any?): Int? = (value as? Number)?.let { (it.toDouble() * scale).toInt() }
        val nativeRects = rects.mapNotNull { map ->
            val x = px(map["x"]) ?: return@mapNotNull null
            val y = px(map["y"]) ?: return@mapNotNull null
            val w = px(map["width"]) ?: return@mapNotNull null
            val h = px(map["height"]) ?: return@mapNotNull null
            Rect(x, y, x + w, y + h)
        }
        excludeRects = nativeRects
        try {
            (onyxHelper as? PenHelper)?.updateExcludeRects(nativeRects)
        } catch (_: Throwable) {}
    }

    /**
     * Load strokes from serialized data and render them to the bitmap.
     * Used for the resume flow: load SVG → parse data-points → loadStrokes.
     *
     * Each stroke is a map with:
     * - "points": packed point string ("x,y,p;x,y,p;...")
     * - "color": hex color string ("#000000")
     * - "width": stroke width as number
     *
     * Clears the canvas first, then renders all strokes, then refreshes the screen.
     */
    fun loadStrokes(strokeMaps: List<Map<String, Any>>) {
        val canvas = bitmapCanvas ?: return
        val bmp = bitmap ?: return
        val startedAt = SystemClock.elapsedRealtime()
        drawBackground(canvas, bmp.width, bmp.height)

        // Clear and rebuild the retained stroke list
        strokes.clear()

        val paint = Paint().apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
            isAntiAlias = true
        }

        for (strokeMap in strokeMaps) {
            val pointsStr = strokeMap["points"] as? String ?: continue
            val colorStr = strokeMap["color"] as? String ?: "#000000"
            val widthVal = strokeMap["width"]
            val styleStr = strokeMap["style"] as? String ?: "pencil"

            val parsedColor = try {
                Color.parseColor(colorStr)
            } catch (_: Throwable) {
                Color.BLACK
            }
            val parsedWidth = when (widthVal) {
                is Number -> widthVal.toFloat()
                else -> 3f
            }

            paint.color = parsedColor
            paint.strokeWidth = parsedWidth

            val points = deserializePoints(pointsStr)
            if (points.isNotEmpty()) {
                renderPointsToBitmap(points, paint, styleStr)

                // Retain for eraser hit-testing
                strokes.add(StrokeData(
                    points = points,
                    color = parsedColor,
                    width = parsedWidth,
                    style = styleStr,
                    bounds = computeBounds(points),
                ))
            }
        }

        strokeCount = strokes.size
        // Just blit to surface — raw drawing is not active yet at this point.
        // The JS-side machine calls startDrawing() after this completes.
        drawBitmapToSurface()
        android.util.Log.i("DrawingCanvas", "loadStrokes: ${strokes.size} strokes in ${SystemClock.elapsedRealtime() - startedAt} ms")
    }

    /** Strokes on the bitmap. They outlive the surface, but not this view. */
    fun getStrokeCount(): Int = strokes.size

    fun clear() {
        val canvas = bitmapCanvas ?: return
        val bmp = bitmap ?: return
        drawBackground(canvas, bmp.width, bmp.height)
        strokeCount = 0
        strokes.clear()
        currentStrokePoints.clear()
        currentEraserPoints.clear()
        forceScreenRefresh()
    }

    fun cleanup() {
        android.util.Log.i("DrawingCanvas", "cleanup: ENTERED")
        closeTouchHelper()
        strokes.clear()
        bitmap?.recycle()
        bitmap = null
        bitmapCanvas = null
        android.util.Log.i("DrawingCanvas", "cleanup: DONE")
    }

    private companion object {
        /** The time the note machine waits for late pen events (SAVE_DEBOUNCE_MS in note.ts). */
        const val PEN_EVENT_SETTLE_MS = 1000L
    }
}
