import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentInfo } from '@/features/storage/types';

const files = vi.hoisted(() => ({
  finishInterruptedWrites: vi.fn(async () => {}),
  listNotes: vi.fn(),
  drawThumbnail: vi.fn(),
}));
vi.mock('note-files', () => ({ ...files, writeNote: vi.fn() }));
vi.mock('expo-file-system/legacy', () => ({}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {} }));
vi.mock('./thumbnail-tile', () => ({ thumbnailTile: () => ({ width: 4, height: 5, scale: 0.1 }) }));

const mockVirtual = (path: string, factory: () => unknown) =>
  (vi.doMock as unknown as (...args: [string, () => unknown, { virtual: true }]) => void)(
    path,
    factory,
    { virtual: true },
  );
mockVirtual('@/features/storage/utilities/naming', () => import('../../storage/utilities/naming'));
mockVirtual(
  '@/features/storage/utilities/storage',
  () => import('../../storage/utilities/storage'),
);

const { forgetDocuments, knownDocumentsQuery, rememberSavedDocument, withSavedDocument } =
  await import('./known-documents');

const FOLDER = 'content://docs/tree/primary%3ANotes';
const OLD = '2026-01-01T10-00-00.svg';
const NEW = '2026-01-02T10-00-00.svg';
const uriOf = (filename: string) => `${FOLDER}/document/primary%3ANotes%2F${filename}`;
const note = (filename: string, thumbnail: string | null) => ({
  uri: uriOf(filename),
  filename,
  thumbnail,
});
const queryKey = ['documents', FOLDER];

/** Pictures wait for the test, in the order they were asked for. */
let drawings: { uri: string; finish: (thumbnail: string) => void }[] = [];
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const openList = (client: QueryClient) =>
  new QueryObserver<DocumentInfo[]>(client, {
    queryKey,
    queryFn: knownDocumentsQuery(FOLDER),
    gcTime: Number.POSITIVE_INFINITY,
  }).subscribe(() => {});
const shown = (client: QueryClient) =>
  client
    .getQueryData<DocumentInfo[]>(queryKey)
    ?.map((doc) => (doc.contentPending ? 'not drawn' : doc.thumbnail));

describe('note list on Wave', () => {
  let client: QueryClient;
  beforeEach(() => {
    vi.clearAllMocks();
    drawings = [];
    client = new QueryClient();
    files.listNotes.mockResolvedValue([note(OLD, null), note(NEW, null)]);
    files.drawThumbnail.mockImplementation(
      (uri: string) => new Promise((finish) => drawings.push({ uri, finish })),
    );
  });

  it('lists nothing before the saves that a power loss cut off are finished', async () => {
    let finish = () => {};
    files.finishInterruptedWrites.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    openList(client);
    await settle();
    expect(files.listNotes).not.toHaveBeenCalled();

    finish();
    await settle();
    expect(files.listNotes).toHaveBeenCalledTimes(1);
  });

  it('shows the stored pictures in one step, and draws nothing', async () => {
    files.listNotes.mockResolvedValue([note(OLD, 'old.png'), note(NEW, 'new.png')]);
    const steps: unknown[] = [];
    client.getQueryCache().subscribe(() => {
      const now = shown(client);
      if (now && JSON.stringify(now) !== JSON.stringify(steps.at(-1))) steps.push(now);
    });
    openList(client);
    await settle();
    expect(steps).toEqual([['new.png', 'old.png']]);
    expect(files.drawThumbnail).not.toHaveBeenCalled();
    expect(client.isFetching()).toBe(0);
  });

  it('draws the pictures that are missing one by one, newest first', async () => {
    openList(client);
    await settle();
    expect(shown(client)).toEqual(['not drawn', 'not drawn']);
    expect(drawings.map(({ uri }) => uri)).toEqual([uriOf(NEW)]);

    drawings[0].finish('new.png');
    await settle();
    expect(shown(client)).toEqual(['new.png', 'not drawn']);
    drawings[1].finish('');
    await settle();
    expect(shown(client)).toEqual(['new.png', '']);
    expect(client.isFetching()).toBe(0);
  });

  it('keeps the array when nothing changed, and never shows a picture of an older version', async () => {
    files.listNotes.mockResolvedValue([note(OLD, 'old.png'), note(NEW, 'new.png')]);
    const leave = openList(client);
    await settle();
    leave();
    const before = client.getQueryData(queryKey);
    const leaveAgain = openList(client);
    await settle();
    expect(client.getQueryData(queryKey)).toBe(before);
    leaveAgain();

    files.listNotes.mockResolvedValue([note(OLD, null), note(NEW, 'new.png')]);
    openList(client);
    await settle();
    expect(shown(client)).toEqual(['new.png', 'not drawn']);
    drawings[0].finish('old-2.png');
    await settle();
    expect(shown(client)).toEqual(['new.png', 'old-2.png']);
  });

  it('stops drawing when a note is opened and does not undo what was saved meanwhile', async () => {
    const leave = openList(client);
    await settle();
    drawings[0].finish('new.png');
    await settle();
    leave();
    rememberSavedDocument(client, uriOf(NEW));
    drawings[1].finish('from before the save');
    await settle();
    expect(shown(client)).toEqual(['not drawn', 'not drawn']);
    expect(drawings).toHaveLength(2);
  });

  it('drops a note that is gone', async () => {
    client.setQueryData(queryKey, withSavedDocument([], uriOf(NEW)));
    files.listNotes.mockResolvedValue([note(OLD, 'old.png')]);
    openList(client);
    await settle();
    expect(shown(client)).toEqual(['old.png']);
  });

  it('goes on when one note cannot be drawn', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    files.drawThumbnail.mockRejectedValueOnce(new Error('unreadable'));
    openList(client);
    await settle();
    drawings[0].finish('old.png');
    await settle();
    expect(shown(client)).toEqual(['not drawn', 'old.png']);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('starts afresh when the folder is chosen again after it could not be listed', async () => {
    const options = { queryKey, queryFn: knownDocumentsQuery(FOLDER), retry: false };
    client.setQueryData(queryKey, []);
    files.listNotes.mockRejectedValueOnce(new Error('no permission'));
    const leave = new QueryObserver<DocumentInfo[]>(client, options).subscribe(() => {});
    await settle();
    leave();
    expect(client.getQueryState(queryKey)?.status).toBe('error');

    forgetDocuments(client);

    // What useQuery returns in the first render of the list. An error there leads to the picker.
    const firstRender = new QueryObserver<DocumentInfo[]>(client, options).getOptimisticResult({
      ...client.defaultQueryOptions(options),
      _optimisticResults: 'optimistic',
    });
    expect(firstRender.status).toBe('pending');
  });

  it('puts a saved note in its place, whichever way its URI is spelled', () => {
    const one = withSavedDocument([], uriOf(OLD));
    const two = withSavedDocument(one, uriOf(NEW));
    expect(two.map((doc) => doc.filename)).toEqual([NEW, OLD]);

    const again = withSavedDocument(
      two.map((doc) => ({ ...doc, thumbnail: 'before.png', contentPending: false })),
      decodeURIComponent(uriOf(OLD)),
    );
    expect(again.map((doc) => [doc.uri, doc.thumbnail])).toEqual([
      [uriOf(NEW), 'before.png'],
      [uriOf(OLD), undefined],
    ]);
  });

  it('remembers a saved note only in the list of its own folder, and never throws', () => {
    const other = ['documents', 'content://docs/tree/primary%3ANotes2'];
    client.setQueryData(queryKey, []);
    client.setQueryData(other, []);
    rememberSavedDocument(client, decodeURIComponent(uriOf(NEW)));
    expect(shown(client)).toEqual(['not drawn']);
    expect(client.getQueryData(other)).toEqual([]);

    const warn = vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    rememberSavedDocument(client, 'content://docs/tree/50% off');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
