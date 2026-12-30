import { clearInitialURL, getLinkingURL } from 'expo-linking';

import { getSavedFolderUri } from '../../storage/utilities/storage';

/**
 * The link of the "New note" shortcut and of a button on the home screen. Start it with
 * ACTION_VIEW and FLAG_ACTIVITY_NEW_TASK on MainActivity.
 */
const NEW_NOTE_LINK = 'notes://new-note';

let startNewNote: (() => void) | null = null;

/** While a note is open, the link is for it: the note has to be saved before the page is cleared. */
export function setNewNoteHandler(handler: (() => void) | null): void {
  startNewNote = handler;
}

/**
 * Turns a link into the path that the router opens. Null: stay on the open note, which has the
 * link already. It has it before this returns, so before the app is back on the screen.
 */
export async function redirectSystemPath({
  path,
  initial,
}: {
  path: string;
  initial: boolean;
}): Promise<string | null> {
  // The router waits only 150 ms for the link that the app was started with, and then opens the list.
  const link = initial ? (getLinkingURL() ?? path) : path;
  clearInitialURL();
  if (link !== NEW_NOTE_LINK) return path;

  if (startNewNote) {
    startNewNote();
    return null;
  }
  try {
    const folderUri = await getSavedFolderUri();
    if (folderUri) return `/canvas?folderUri=${encodeURIComponent(folderUri)}`;
  } catch (err) {
    console.error('Failed to read the note folder:', err);
  }
  return '/'; // asks for a folder
}
