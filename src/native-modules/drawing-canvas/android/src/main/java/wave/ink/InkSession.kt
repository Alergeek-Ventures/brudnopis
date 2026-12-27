package wave.ink

import android.graphics.Rect
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.view.View
import java.io.BufferedReader
import java.io.DataInputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Wave Ink client: low-latency pen drawing done by the system (inkd) with the app receiving the
 * exact points that were rasterised. Open protocol, see PROTOCOL.md. One instance per drawing view.
 */
class InkSession(private val hostView: View, private val listener: Listener) {
    interface Listener {
        /** Pen touched the panel. Coordinates are view-local pixels. */
        fun onPenDown(x: Float, y: Float, pressure: Float, tMs: Long)
        /** Batch of points of the current stroke, flat [x, y, pressure, tMs] view-local. */
        fun onPoints(points: FloatArray, count: Int)
        fun onPenUp(x: Float, y: Float, pressure: Float, tMs: Long)
        /** Eraser (stylus back end or side button) events, same conventions. */
        fun onEraserDown(x: Float, y: Float, pressure: Float, tMs: Long) {}
        fun onEraserPoints(points: FloatArray, count: Int) {}
        fun onEraserUp(x: Float, y: Float, pressure: Float, tMs: Long) {}
        fun onError(message: String)
    }

    data class Style(val style: Int, val width: Float, val argbColor: Int, val antialias: Boolean = false)

    companion object {
        const val STYLE_PENCIL = 0
        const val STYLE_FOUNTAIN = 1
        const val STYLE_MARKER = 2
        const val STYLE_BALLPOINT = 3
        const val SOCKET_PATH = "/dev/wave_ink"

        /** True when the Wave Ink daemon is available (use instead of brand checks). */
        fun isAvailable(): Boolean = java.io.File(SOCKET_PATH).exists()
    }

    /** Counts the commands of one connection that the daemon has still to answer: one line each, in order. */
    private class Unanswered {
        private val lock = ReentrantLock()
        private val changed = lock.newCondition()
        private var count = 0
        private var connected = true

        fun commandSent() = lock.withLock { count++ }
        fun answerCame() = lock.withLock { count--; changed.signalAll() }
        fun connectionEnded() = lock.withLock { connected = false; changed.signalAll() }

        fun awaitNone(timeoutMs: Long) = lock.withLock {
            var left = TimeUnit.MILLISECONDS.toNanos(timeoutMs)
            while (count > 0 && connected && left > 0) left = changed.awaitNanos(left)
        }
    }

    private var socket: LocalSocket? = null
    private var out: OutputStream? = null
    private var reader: Thread? = null
    private var unanswered = Unanswered()
    @Volatile private var running = false
    private val viewLoc = IntArray(2)

    @Synchronized
    fun open(style: Style, limit: List<Rect> = emptyList(), exclude: List<Rect> = emptyList()) {
        if (socket != null) return
        val s = LocalSocket()
        s.connect(LocalSocketAddress(SOCKET_PATH, LocalSocketAddress.Namespace.FILESYSTEM))
        socket = s
        out = s.outputStream
        running = true
        val answers = Unanswered().also { unanswered = it }
        reader = Thread({ readLoop(DataInputStream(s.inputStream), answers); answers.connectionEnded() }, "wave-ink").also { it.isDaemon = true; it.start() }
        // Revision 1: touches that start in an excluded area are not reported, and points come about
        // every 16 ms. A daemon that does not know it ignores the second number.
        send("HELLO 1 1")
        setStyle(style)
        setRegions(limit, exclude)
        send("START")
    }

    fun setStyle(style: Style) = send("STYLE ${style.style} ${style.width} ${style.argbColor} ${if (style.antialias) 1 else 0}")

    fun setRegions(limit: List<Rect>, exclude: List<Rect>) {
        hostView.getLocationOnScreen(viewLoc)
        fun enc(rs: List<Rect>) = rs.joinToString(";") { "${it.left + viewLoc[0]},${it.top + viewLoc[1]},${it.right + viewLoc[0]},${it.bottom + viewLoc[1]}" }
        send("LIMIT ${enc(limit)}")
        send("EXCLUDE ${enc(exclude)}")
    }

    fun setEnabled(enabled: Boolean) = send("ENABLE ${if (enabled) 1 else 0}")

    /**
     * Waits until the daemon has answered every command sent so far, which also means that the
     * listener has had all that the daemon sent before. Returns early when the connection is lost.
     * Not for the listener: it runs on the thread that this waits for.
     */
    fun awaitAnswers(timeoutMs: Long) = unanswered.awaitNone(timeoutMs)

    /**
     * Give the panel back to the system now instead of about a second after the last stroke, so that
     * a change made by the app is visible at once. The session goes on.
     */
    fun yieldScreen() = send("YIELD")

    @Synchronized
    fun close() {
        try { send("STOP") } catch (_: Exception) {}
        running = false
        // The reader thread is blocked in read(), and a blocked read keeps the connection alive after
        // close(): inkd would hold the client slot until the process dies. shutdown wakes the reader.
        try { socket?.shutdownInput(); socket?.shutdownOutput() } catch (_: Exception) {}
        try { socket?.close() } catch (_: Exception) {}
        socket = null; out = null; reader = null
    }

    private fun send(line: String) {
        val o = out ?: return
        try { o.write((line + "\n").toByteArray()); o.flush(); unanswered.commandSent() } catch (e: Exception) { listener.onError("send failed: ${e.message}") }
    }

    private fun readLoop(input: DataInputStream, answers: Unanswered) {
        val textBuf = StringBuilder()
        try {
            while (running) {
                val b = input.read()
                if (b < 0) break
                when (b.toChar()) {
                    'D', 'P', 'U', 'd', 'e', 'u' -> {
                        val count = input.readUnsignedByte() or (input.readUnsignedByte() shl 8)
                        val bytes = ByteArray(count * 16); input.readFully(bytes)
                        val bb = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
                        hostView.getLocationOnScreen(viewLoc)
                        val pts = FloatArray(count * 4)
                        for (i in 0 until count) {
                            pts[i * 4] = bb.float - viewLoc[0]; pts[i * 4 + 1] = bb.float - viewLoc[1]
                            pts[i * 4 + 2] = bb.float; pts[i * 4 + 3] = bb.float
                        }
                        when (b.toChar()) {
                            'D' -> listener.onPenDown(pts[0], pts[1], pts[2], pts[3].toLong())
                            'U' -> listener.onPenUp(pts[0], pts[1], pts[2], pts[3].toLong())
                            'P' -> listener.onPoints(pts, count)
                            'd' -> listener.onEraserDown(pts[0], pts[1], pts[2], pts[3].toLong())
                            'u' -> listener.onEraserUp(pts[0], pts[1], pts[2], pts[3].toLong())
                            else -> listener.onEraserPoints(pts, count)
                        }
                    }
                    else -> { // text reply line
                        textBuf.setLength(0); textBuf.append(b.toChar())
                        while (true) { val c = input.read(); if (c < 0 || c == '\n'.code) break; textBuf.append(c.toChar()) }
                        // "ERR unknown": an older daemon without YIELD. It gives the panel back later.
                        if (textBuf.startsWith("ERR") && textBuf.toString() != "ERR unknown") listener.onError(textBuf.toString())
                        answers.answerCame()
                    }
                }
            }
        } catch (e: Exception) {
            if (running) listener.onError("connection lost: ${e.message}")
        }
    }
}
