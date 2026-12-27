import { penBackend } from 'drawing-canvas';
import type { SnapshotFrom } from 'xstate';

import type { NoteMachine } from '../machines/note';

/** The note is on its way out: closing, or making room for a new one. */
export function isNoteClosing(snapshot: SnapshotFrom<NoteMachine>): boolean {
  return (
    (snapshot.matches('saving') && snapshot.context.pendingIntent !== null) ||
    snapshot.matches('reset') ||
    snapshot.matches('stopping') ||
    snapshot.matches('navigating')
  );
}

/**
 * Whether the "Saving…" overlay covers the closing note.
 *
 * On Wave the list follows at once, so only a wait is worth a message: strokes that may still
 * arrive, the write itself, or the reset for a new note. Shown for a moment, it would end up on
 * the panel together with the list. Once shown it stays for the pause between two waits
 * (`wasShown`): the canvas is still on the panel then.
 */
export function showsSaving(snapshot: SnapshotFrom<NoteMachine>, wasShown: boolean): boolean {
  if (!isNoteClosing(snapshot)) return false;
  if (penBackend !== 'wave') return true;
  if (snapshot.matches({ saving: 'pausing' })) return wasShown;
  return snapshot.matches('saving') || snapshot.matches('reset');
}
