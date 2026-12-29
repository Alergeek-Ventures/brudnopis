package expo.modules.notefiles

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.DocumentsContract
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import java.io.File
import java.io.FileDescriptor
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest

/**
 * Writes notes so that a sudden power loss leaves the old or the new version, never half of one.
 *
 * The note folder is only reachable through the Storage Access Framework, which cannot replace a
 * file: a rename to a name in use makes "name (1).svg". Writing in place empties the file first. So
 * the new version is put on the disk in the app's own storage before that, and is taken away once
 * the note is on the disk as well. What is still there later belongs to a write that was cut off or
 * failed, and is written again.
 *
 * Not thread-safe. Blocks for as long as the disk takes.
 */
internal class NoteJournal(private val context: Context) {
    private val resolver = context.contentResolver

    /**
     * One file per unfinished write: the URI of the note, the digest of what the note held before,
     * the new content, separated by line breaks.
     */
    private val directory = File(context.noBackupFilesDir, "unfinished-notes")

    /**
     * Ends the entry names of this run of the app. A write replaces the entry of an earlier write of
     * the same note only within one run, where the new version was made from the earlier one.
     */
    private val run = System.currentTimeMillis()

    fun write(uri: Uri, content: String) {
        val startedAt = SystemClock.elapsedRealtime()
        val entry = File(directory, "${digest("$uri")}-$run")
        putEntry(entry, uri, digest(read(uri).orEmpty()), content)
        val keptAt = SystemClock.elapsedRealtime()
        writeInPlace(uri, content)
        entry.delete()
        val doneAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "saved ${content.length} chars: journal ${keptAt - startedAt} ms, note ${doneAt - keptAt} ms")
    }

    /**
     * Call it before reading notes. An entry that cannot be written now, for example because the
     * folder is not available, stays for the next call.
     */
    fun finishInterruptedWrites() {
        // The newest first: it is the one that mends a broken note, and an older one goes next to it.
        for (entry in directory.listFiles().orEmpty().sortedByDescending { it.lastModified() }) {
            if (entry.name.endsWith(TEMPORARY)) {
                entry.delete() // cut off before the note was touched
                continue
            }
            try {
                finish(entry)
            } catch (e: Exception) {
                Log.w(TAG, "interrupted write not finished: ${e.javaClass.simpleName}: ${e.message}")
            }
        }
    }

    /** Can be cut off anywhere and done again: the entry goes only when its content is on the disk. */
    private fun finish(entry: File) {
        val (uriText, before, content) = entry.readText().split('\n', limit = 3)
        val uri = Uri.parse(uriText)
        val present = read(uri)
        val changedSince = isWhole(present) && present != content && digest(present) != before
        val target = if (changedSince) recoveredUri(uri, content) else uri
        writeInPlace(if (read(target) == null) create(target) else target, content)
        entry.delete()
        Log.i(TAG, "interrupted write finished in ${nameOf(target)}, the note had ${present?.length} chars")
    }

    /** For a note that something else, such as a sync app, changed after the write was cut off. */
    private fun recoveredUri(uri: Uri, content: String): Uri {
        val stem = nameOf(uri).removeSuffix(".svg")
        return generateSequence(1) { it + 1 }
            .map { sibling(uri, if (it == 1) "$stem (recovered).svg" else "$stem (recovered $it).svg") }
            // Free, or left by an earlier attempt that was cut off.
            .first { candidate -> read(candidate).let { !isWhole(it) || it == content } }
    }

    private fun putEntry(entry: File, uri: Uri, before: String, content: String) {
        directory.mkdirs()
        val temporary = File(directory, entry.name + TEMPORARY)
        FileOutputStream(temporary).use {
            it.write("$uri\n$before\n$content".toByteArray())
            Os.fsync(it.fd)
        }
        Os.rename(temporary.path, entry.path)
        val opened = Os.open(directory.path, OsConstants.O_RDONLY, 0)
        try {
            Os.fsync(opened)
        } finally {
            Os.close(opened)
        }
    }

    private fun writeInPlace(uri: Uri, content: String) {
        val opened = resolver.openFileDescriptor(uri, "wt") ?: throw FileNotFoundException("$uri")
        ParcelFileDescriptor.AutoCloseOutputStream(opened).use {
            it.write(content.toByteArray())
            syncNote(it.fd)
        }
    }

    private fun syncNote(opened: FileDescriptor) {
        try {
            Os.fsync(opened)
        } catch (e: ErrnoException) {
            // A folder of an app that takes the content through a pipe. The rest is up to that app.
            if (e.errno != OsConstants.EINVAL) throw e
        }
    }

    /** Null when the note is not there. */
    private fun read(uri: Uri): String? = try {
        val opened = resolver.openInputStream(uri) ?: throw IOException("Not readable: $uri")
        opened.use { it.reader().readText() }
    } catch (_: FileNotFoundException) {
        null
    } catch (_: IllegalArgumentException) {
        null // what the system's storage provider answers for a missing file in a chosen folder
    }

    /** After a power loss a file can be empty, cut, or have zeros where the content did not arrive. */
    private fun isWhole(note: String?): Boolean =
        note != null && note.trimEnd().endsWith("</svg>") && '\u0000' !in note

    /** The file of the note in its folder, which has to be there. */
    private fun create(uri: Uri): Uri =
        DocumentsContract.createDocument(resolver, sibling(uri, null), "image/svg+xml", nameOf(uri))
            ?: throw FileNotFoundException("$uri")

    /** Another file in the folder of the note, or the folder itself. */
    private fun sibling(uri: Uri, name: String?): Uri {
        val prefix = DocumentsContract.getDocumentId(uri).removeSuffix(nameOf(uri))
        return DocumentsContract.buildDocumentUriUsingTree(uri, if (name == null) prefix.removeSuffix("/") else prefix + name)
    }

    /** From "primary:Notes/name.svg", or from "primary:name.svg" when the folder is the whole storage. */
    private fun nameOf(uri: Uri): String {
        val id = DocumentsContract.getDocumentId(uri)
        return id.substringAfterLast('/', missingDelimiterValue = id.substringAfter(':'))
    }

    private fun digest(text: String?): String =
        MessageDigest.getInstance("SHA-256").digest(text.orEmpty().toByteArray()).joinToString("") { "%02x".format(it) }

    private companion object {
        const val TAG = "NoteFiles"
        const val TEMPORARY = ".tmp"
    }
}
