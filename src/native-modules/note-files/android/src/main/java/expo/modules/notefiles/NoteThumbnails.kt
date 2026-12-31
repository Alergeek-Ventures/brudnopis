package expo.modules.notefiles

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlin.math.abs

/** The size of a thumbnail in pixels, and the size of a canvas pixel on it. */
internal class Tile(val width: Int, val height: Int, val scale: Float)

/**
 * A picture of each note in the note folder, for the list. The name of a picture says which version
 * of the note it shows, and list() compares that with the folder each time. So a picture of an
 * older version is never shown, and one that is missing or lost is drawn again.
 *
 * Only reads the notes. Not thread-safe.
 */
internal class NoteThumbnails(private val context: Context) {
    private val resolver = context.contentResolver
    private val directory = File(context.cacheDir, "note-thumbnails")

    /** Size and time of the last write. Unknown is never the same as any other. */
    private fun version(size: Long?, modified: Long?) =
        if (size == null || modified == null) "${UUID.randomUUID()}" else "$size-$modified"

    private fun picture(name: String, version: String, tile: Tile) = File(directory, "${tile.width}-$version-$name.png")

    /**
     * The notes of the folder with the picture of each, null if it has to be drawn. Deletes the
     * pictures of notes and versions that are not there any more.
     */
    fun list(folder: Uri, tile: Tile): List<Map<String, String?>> {
        val pictures = directory.list().orEmpty().toMutableSet()
        val files = DocumentsContract.buildChildDocumentsUriUsingTree(folder, DocumentsContract.getTreeDocumentId(folder))
        val notes = mutableListOf<Map<String, String?>>()
        (resolver.query(files, COLUMNS, null, null, null) ?: throw IOException("Folder cannot be listed")).use { file ->
            while (file.moveToNext()) {
                val name = file.getString(1)
                if (!name.endsWith(".svg")) continue
                val picture = picture(name, version(file.longOrNull(2), file.longOrNull(3)), tile)
                notes += mapOf(
                    "uri" to "${DocumentsContract.buildDocumentUriUsingTree(folder, file.getString(0))}",
                    "filename" to name,
                    "thumbnail" to if (pictures.remove(picture.name)) address(picture) else null,
                )
            }
        }
        for (gone in pictures) File(directory, gone).delete()
        return notes
    }

    /** Draws the picture of a note as it is in the file now, unless there is one. The result is as in list(). */
    fun draw(note: Uri, tile: Tile): String {
        val (name, version) = describe(note)
        val picture = picture(name, version, tile)
        if (picture.exists()) return address(picture)

        val svg = resolver.openInputStream(note)?.use { it.readBytes().toString(Charsets.UTF_8) }
            ?: throw IOException("Note cannot be read")
        val bitmap = Bitmap.createBitmap(tile.width, tile.height, Bitmap.Config.ARGB_8888)
        val hasStrokes = drawStrokes(svg, bitmap, tile.scale)
        if (describe(note).second != version) throw IOException("Note was written while it was drawn")

        directory.mkdirs()
        val unfinished = File(directory, "unfinished")
        unfinished.outputStream().use { if (hasStrokes) bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
        if (!unfinished.renameTo(picture)) throw IOException("Picture cannot be stored")
        return address(picture)
    }

    /** An empty file stands for a note without strokes, and an empty string for that file. */
    private fun address(picture: File) = if (picture.length() == 0L) "" else "${Uri.fromFile(picture)}"

    private fun describe(note: Uri): Pair<String, String> =
        resolver.query(note, COLUMNS, null, null, null)?.use { file ->
            if (file.moveToFirst()) file.getString(1) to version(file.longOrNull(2), file.longOrNull(3)) else null
        } ?: throw IOException("Note is gone")

    /** Draws what NoteThumbnail in JS shows. Finds the strokes as readPackedDocument in svg-parser.ts does. */
    private fun drawStrokes(svg: String, bitmap: Bitmap, scale: Float): Boolean {
        val canvas = Canvas(bitmap)
        canvas.drawColor(Color.WHITE)
        canvas.scale(scale, scale)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        val path = Path()
        var hasStrokes = false
        var start = svg.indexOf("<path ")
        while (start >= 0) {
            val end = svg.indexOf('>', start).let { if (it < 0) svg.length else it }
            fun attribute(name: String): String? {
                val from = svg.indexOf(" $name=\"", start).let { if (it < 0 || it > end) return null else it + name.length + 3 }
                val to = svg.indexOf('"', from).let { if (it < 0 || it > end) return null else it }
                return svg.substring(from, to)
            }
            path.rewind()
            if (attribute("data-points")?.let { addPoints(it, path, 1 / scale) } == true) {
                paint.color = try { Color.parseColor(attribute("stroke")) } catch (_: Exception) { Color.BLACK }
                paint.strokeWidth = attribute("stroke-width")?.toFloatOrNull() ?: 3f
                paint.alpha = if (attribute("data-style") == "marker") MARKER_ALPHA else 255
                canvas.drawPath(path, paint)
                hasStrokes = true
            }
            start = svg.indexOf("<path ", end)
        }
        return hasStrokes
    }

    /** Adds "x,y,p,t;x,y,p,t;..." as a line. Leaves out points that lie on the same pixel of the picture. */
    private fun addPoints(points: String, path: Path, pixel: Float): Boolean {
        var lastX = 0f
        var lastY = 0f
        var start = 0
        while (start < points.length) {
            val end = points.indexOf(';', start).let { if (it < 0) points.length else it }
            val comma = points.indexOf(',', start)
            val second = points.indexOf(',', comma + 1)
            if (comma < 0 || second < 0 || second > end) return false
            val x = points.substring(start, comma).toFloatOrNull() ?: return false
            val y = points.substring(comma + 1, second).toFloatOrNull() ?: return false
            if (start == 0) {
                path.moveTo(x, y)
                path.lineTo(x, y) // a dot, if nothing follows
            } else if (abs(x - lastX) >= pixel || abs(y - lastY) >= pixel || end == points.length) {
                path.lineTo(x, y)
            } else {
                start = end + 1
                continue
            }
            lastX = x
            lastY = y
            start = end + 1
        }
        return points.isNotEmpty()
    }

    private fun android.database.Cursor.longOrNull(column: Int) = if (isNull(column)) null else getLong(column)

    private companion object {
        val COLUMNS = arrayOf(
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED)
        const val MARKER_ALPHA = 77 // 30 %
    }
}
