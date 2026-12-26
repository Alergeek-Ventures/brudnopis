import {
  type QueryClient,
  experimental_streamedQuery as streamedQuery,
} from '@tanstack/react-query';
import { StorageAccessFramework } from 'expo-file-system/legacy';

import type { DocumentInfo } from '@/features/storage/types';
import { parseFilenameToDate } from '@/features/storage/utilities/naming';
import { extractFilename, loadDocument } from '@/features/storage/utilities/storage';

/**
 * The note list on the Wave ROM: shown from what is known, then read again note by note.
 * Notes are matched by filename. It is unique in the folder, while the URI of one note comes in
 * several spellings (see ensureSafUriEncoded).
 */

type ReadStep =
  | { type: 'listed'; files: { uri: string; filename: string }[] }
  | { type: 'read'; filename: string; svgContent: string | undefined };

const byNewestFirst = (a: { filename: string }, b: { filename: string }) =>
  b.filename.localeCompare(a.filename);

/** The names first, then one note at a time, so that opening a note never waits for all of them. */
async function* readFolder(folderUri: string, signal: AbortSignal): AsyncGenerator<ReadStep> {
  const startedAt = performance.now();
  const uris = await StorageAccessFramework.readDirectoryAsync(folderUri);
  const files = uris
    .map((uri) => ({ uri, filename: extractFilename(uri) }))
    .filter(({ filename }) => filename.endsWith('.svg'))
    .sort(byNewestFirst);
  yield { type: 'listed', files };
  const listed = Math.round(performance.now() - startedAt);

  let chars = 0;
  for (const { uri, filename } of files) {
    if (signal.aborted) return;
    let svgContent: string | undefined;
    try {
      svgContent = await loadDocument(uri);
    } catch (err) {
      console.error('Failed to read document:', uri, err);
    }
    chars += svgContent?.length ?? 0;
    yield { type: 'read', filename, svgContent };
  }
  const read = Math.round(performance.now() - startedAt);
  console.info(
    `[notes:list] notes=${files.length} chars=${chars} listed=${listed}ms read=${read}ms`,
  );
}

function applyStep(known: DocumentInfo[], step: ReadStep): DocumentInfo[] {
  if (step.type === 'read') {
    return known.map((doc) =>
      doc.filename === step.filename
        ? { ...doc, svgContent: step.svgContent, contentPending: false }
        : doc,
    );
  }
  const knownByName = new Map(known.map((doc) => [doc.filename, doc]));
  return step.files.map(({ uri, filename }) => {
    const doc = knownByName.get(filename);
    if (doc) return { ...doc, uri };
    return { uri, filename, createdAt: parseFilenameToDate(filename), contentPending: true };
  });
}

/** Query function for the list. The query has data from the moment the names are known. */
export const knownDocumentsQuery = (folderUri: string) =>
  streamedQuery<ReadStep, DocumentInfo[]>({
    streamFn: ({ signal }) => readFolder(folderUri, signal),
    reducer: applyStep,
    initialValue: [],
    refetchMode: 'append', // onto what is known, instead of starting from an empty list
  });

/** The list with a note as it was just saved, so that it does not have to be read back. */
export function withSavedDocument(
  known: DocumentInfo[],
  { uri, svgContent }: { uri: string; svgContent: string },
): DocumentInfo[] {
  const filename = extractFilename(uri);
  if (known.some((doc) => doc.filename === filename)) {
    return applyStep(known, { type: 'read', filename, svgContent });
  }
  const createdAt = parseFilenameToDate(filename);
  const added = { uri, filename, createdAt, svgContent, contentPending: false };
  return [...known, added].sort(byNewestFirst);
}

/**
 * Puts a saved note into the list of its folder. Only a shortcut: the list reads the folder again
 * anyway, so a URI that cannot be matched must not fail the save.
 */
export function rememberSavedDocument(
  client: QueryClient,
  saved: { uri: string; svgContent: string },
): void {
  try {
    const note = decodeURIComponent(saved.uri);
    client.setQueriesData<DocumentInfo[]>(
      {
        queryKey: ['documents'],
        predicate: ({ queryKey: [, folderUri] }) =>
          typeof folderUri === 'string' &&
          note.startsWith(`${decodeURIComponent(folderUri)}/document/`),
      },
      (known) => known && withSavedDocument(known, saved),
    );
  } catch (err) {
    console.warn('[notes:list] saved note not shown before the next read:', err);
  }
}
