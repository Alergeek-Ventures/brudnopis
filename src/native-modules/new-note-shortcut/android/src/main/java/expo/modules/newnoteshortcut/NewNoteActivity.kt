package expo.modules.newnoteshortcut

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle

/**
 * What the static shortcut starts. The system adds FLAG_ACTIVITY_CLEAR_TASK to such a shortcut, which
 * would destroy MainActivity with the note that is open in it. This activity has a task of its own,
 * so nothing is lost.
 */
class NewNoteActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // The link is known in new-note-link.ts.
        startActivity(
            Intent(Intent.ACTION_VIEW, Uri.parse("notes://new-note"))
                .setPackage(packageName)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        finish()
    }
}
