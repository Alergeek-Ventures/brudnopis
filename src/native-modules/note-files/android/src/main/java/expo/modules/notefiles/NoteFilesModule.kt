package expo.modules.notefiles

import android.net.Uri
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

class NoteFilesModule : Module() {
    private val journal by lazy {
        NoteJournal(appContext.reactContext ?: throw Exceptions.ReactContextLost())
    }

    private val thumbnails by lazy {
        NoteThumbnails(appContext.reactContext ?: throw Exceptions.ReactContextLost())
    }

    /** Not `lock`: a save never waits for a picture. */
    private val thumbnailsLock = Mutex()

    /**
     * One at a time, in the order of the calls. Taken before the thread changes: Expo starts the
     * functions in order, the threads of Dispatchers.IO do not.
     */
    private val lock = Mutex()

    // On a thread of their own: they wait for the disk, and the queue that Expo runs the functions
    // of all modules on would wait with them.
    override fun definition() = ModuleDefinition {
        Name("NoteFiles")

        AsyncFunction("writeNote") Coroutine { uri: String, content: String ->
            lock.withLock { withContext(Dispatchers.IO) { journal.write(Uri.parse(uri), content) } }
        }

        AsyncFunction("finishInterruptedWrites") Coroutine { ->
            lock.withLock { withContext(Dispatchers.IO) { journal.finishInterruptedWrites() } }
        }

        AsyncFunction("listNotes") Coroutine { folderUri: String, width: Int, height: Int, scale: Float ->
            thumbnailsLock.withLock {
                withContext(Dispatchers.IO) { thumbnails.list(Uri.parse(folderUri), Tile(width, height, scale)) }
            }
        }

        AsyncFunction("drawThumbnail") Coroutine { uri: String, width: Int, height: Int, scale: Float ->
            thumbnailsLock.withLock {
                withContext(Dispatchers.IO) { thumbnails.draw(Uri.parse(uri), Tile(width, height, scale)) }
            }
        }
    }
}
