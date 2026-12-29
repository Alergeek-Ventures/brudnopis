import { requireNativeModule } from 'expo-modules-core';

type NoteFilesModule = {
  writeNote: (uri: string, content: string) => Promise<void>;
  finishInterruptedWrites: () => Promise<void>;
};

const NoteFiles = requireNativeModule<NoteFilesModule>('NoteFiles');

/**
 * Write a note to an existing file, given by its encoded SAF URI. Resolves when it is on the disk.
 * After a sudden power loss the note is the old or the new version once finishInterruptedWrites()
 * has run.
 */
export const writeNote = NoteFiles.writeNote;

/**
 * Finish the writes that a power loss, a crash or an error cut off. Call it before reading a note.
 * What cannot be written now waits for the next call. Costs next to nothing when there is none.
 */
export const finishInterruptedWrites = NoteFiles.finishInterruptedWrites;
