import {
  type QueryClient,
  experimental_streamedQuery as streamedQuery,
} from '@tanstack/react-query';

import type { DocumentInfo } from '@/features/storage/types';
import { parseFilenameToDate } from '@/features/storage/utilities/naming';
import {
  drawThumbnail,
  extractFilename,
  finishInterruptedSaves,
  type ListedNote,
  listNotes,
} from '@/features/storage/utilities/storage';

import { thumbnailTile } from './thumbnail-tile';

/**
 * The note list on the Wave ROM. The native side lists the folder together with the stored picture
 * of each note, so the list comes whole. Then the missing pictures are drawn, one by one.
 * Notes are matched by filename. It is unique in the folder, while the URI of one note comes in
 * several spellings (see ensureSafUriEncoded).
 */

type ReadStep =
  | { type: 'listed'; notes: ListedNote[] }
  | { type: 'drawn'; filename: string; thumbnail: string };

const byNewestFirst = (a: { filename: string }, b: { filename: string }) =>
  b.filename.localeCompare(a.filename);

async function* readFolder(folderUri: string, signal: AbortSignal): AsyncGenerator<ReadStep> {
  const startedAt = performance.now();
  await finishInterruptedSaves();
  const notes = (await listNotes(folderUri, thumbnailTile())).sort(byNewestFirst);
  yield { type: 'listed', notes };
  const listed = Math.round(performance.now() - startedAt);

  const missing = notes.filter(({ thumbnail }) => thumbnail === null);
  for (const { uri, filename } of missing) {
    if (signal.aborted) return;
    try {
      const thumbnail = await drawThumbnail(uri, thumbnailTile());
      if (signal.aborted) return;
      yield { type: 'drawn', filename, thumbnail };
    } catch (err) {
      // The next visit tries again.
      console.error('Failed to draw a thumbnail:', uri, err);
    }
  }
  const drawn = Math.round(performance.now() - startedAt);
  console.info(
    `[notes:list] notes=${notes.length} missing=${missing.length} listed=${listed}ms drawn=${drawn}ms`,
  );
}

function applyStep(known: DocumentInfo[], step: ReadStep): DocumentInfo[] {
  if (step.type === 'drawn') {
    return known.map((doc) =>
      doc.filename === step.filename
        ? { ...doc, thumbnail: step.thumbnail, contentPending: false }
        : doc,
    );
  }
  const knownByName = new Map(known.map((doc) => [doc.filename, doc]));
  return step.notes.map(({ uri, filename, thumbnail }) => ({
    uri,
    filename,
    createdAt: knownByName.get(filename)?.createdAt ?? parseFilenameToDate(filename),
    // Not what was known: the note may have changed since.
    ...(thumbnail === null ? { contentPending: true } : { thumbnail, contentPending: false }),
  }));
}

/** Query function for the list. The query has data from the moment the folder is listed. */
export const knownDocumentsQuery = (folderUri: string) =>
  streamedQuery<ReadStep, DocumentInfo[]>({
    streamFn: ({ signal }) => readFolder(folderUri, signal),
    reducer: applyStep,
    initialValue: [],
    refetchMode: 'append', // onto what is known, instead of starting from an empty list
  });

/** The list with a note that was just saved. What it looks like now is not drawn yet. */
export function withSavedDocument(known: DocumentInfo[], uri: string): DocumentInfo[] {
  const filename = extractFilename(uri);
  const before = known.find((doc) => doc.filename === filename);
  const saved: DocumentInfo = {
    uri: before?.uri ?? uri,
    filename,
    createdAt: before?.createdAt ?? parseFilenameToDate(filename),
    contentPending: true,
  };
  if (before) return known.map((doc) => (doc === before ? saved : doc));
  return [...known, saved].sort(byNewestFirst);
}

/**
 * Puts a saved note into the list of its folder. Only a shortcut: the list reads the folder again
 * anyway, so a URI that cannot be matched must not fail the save.
 */
export function rememberSavedDocument(client: QueryClient, uri: string): void {
  try {
    const note = decodeURIComponent(uri);
    client.setQueriesData<DocumentInfo[]>(
      {
        queryKey: ['documents'],
        predicate: ({ queryKey: [, folderUri] }) =>
          typeof folderUri === 'string' &&
          note.startsWith(`${decodeURIComponent(folderUri)}/document/`),
      },
      (known) => known && withSavedDocument(known, uri),
    );
  } catch (err) {
    console.warn('[notes:list] saved note not shown before the next read:', err);
  }
}

/**
 * For the moment the app is left with a note open and saved. The system may end the app before the
 * list is seen again, and the next start should find the picture. Nobody waits for it.
 */
export async function drawLeftNote(uri: string): Promise<void> {
  try {
    await drawThumbnail(uri, thumbnailTile());
  } catch (err) {
    console.warn('[notes:list] note not drawn on leaving:', err);
  }
}

/**
 * For a folder that could not be listed. A query with data stays in the error state while it is
 * fetched again, so the list would send the user back to the picker as soon as they chose the
 * folder again.
 */
export function forgetDocuments(client: QueryClient): void {
  client.removeQueries({ queryKey: ['documents'] });
}
