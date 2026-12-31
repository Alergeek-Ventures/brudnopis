import { requireNativeModule } from 'expo-modules-core';

/** A note in the folder. `thumbnail` is the address of its picture, '' for a note without strokes, null if not drawn. */
export type ListedNote = { uri: string; filename: string; thumbnail: string | null };

type NoteFilesModule = {
  writeNote: (uri: string, content: string) => Promise<void>;
  finishInterruptedWrites: () => Promise<void>;
  listNotes: (
    folderUri: string,
    width: number,
    height: number,
    scale: number,
  ) => Promise<ListedNote[]>;
  drawThumbnail: (uri: string, width: number, height: number, scale: number) => Promise<string>;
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

/**
 * The notes of a folder. A picture is listed only if it shows the note as it is in the file now, and
 * has the given size in pixels.
 */
export const listNotes = NoteFiles.listNotes;

/** Draw and store the picture of a note. `scale` is the size of a canvas pixel on it. */
export const drawThumbnail = NoteFiles.drawThumbnail;
