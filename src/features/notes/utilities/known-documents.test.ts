import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentInfo } from '@/features/storage/types';

const files = vi.hoisted(() => ({
  readDirectoryAsync: vi.fn(),
  readAsStringAsync: vi.fn(),
  finishInterruptedWrites: vi.fn(async () => {}),
}));
vi.mock('expo-file-system/legacy', () => ({
  StorageAccessFramework: { readDirectoryAsync: files.readDirectoryAsync },
  readAsStringAsync: files.readAsStringAsync,
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {} }));

vi.mock('note-files', () => ({
  finishInterruptedWrites: files.finishInterruptedWrites,
  writeNote: vi.fn(),
}));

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
const queryKey = ['documents', FOLDER];

/** Reads wait for the test, in the order they were asked for. */
let reads: { uri: string; finish: (content: string) => void }[] = [];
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
    ?.map((doc) => (doc.contentPending ? 'not read' : doc.svgContent));

describe('note list on Wave', () => {
  let client: QueryClient;
  beforeEach(() => {
    reads = [];
    client = new QueryClient();
    files.readDirectoryAsync.mockResolvedValue([uriOf(OLD), uriOf(NEW), uriOf('readme.txt')]);
    files.readAsStringAsync.mockImplementation(
      (uri: string) => new Promise((finish) => reads.push({ uri, finish })),
    );
  });

  it('reads nothing before the saves that a power loss cut off are finished', async () => {
    let finish = () => {};
    files.finishInterruptedWrites.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    files.readDirectoryAsync.mockClear();
    openList(client);
    await settle();
    expect(files.readDirectoryAsync).not.toHaveBeenCalled();

    finish();
    await settle();
    expect(reads).toHaveLength(1);
  });

  it('shows the names first and then the notes one by one, newest first', async () => {
    openList(client);
    await settle();
    expect(shown(client)).toEqual(['not read', 'not read']);
    expect(reads.map((read) => read.uri)).toEqual([uriOf(NEW)]);

    reads[0].finish('new');
    await settle();
    expect(shown(client)).toEqual(['new', 'not read']);
    reads[1].finish('old');
    await settle();
    expect(shown(client)).toEqual(['new', 'old']);
    expect(client.isFetching()).toBe(0);
  });

  it('keeps what is known while it reads again, and keeps the array when nothing changed', async () => {
    const leave = openList(client);
    await settle();
    reads[0].finish('new');
    await settle();
    reads[1].finish('old');
    await settle();
    leave();
    const before = client.getQueryData(queryKey);

    openList(client);
    await settle();
    expect(reads).toHaveLength(3);
    expect(client.getQueryData(queryKey)).toBe(before);
    reads[2].finish('new');
    await settle();
    reads[3].finish('changed elsewhere');
    await settle();
    expect(shown(client)).toEqual(['new', 'changed elsewhere']);
  });

  it('stops reading when a note is opened and does not undo what was saved meanwhile', async () => {
    const leave = openList(client);
    await settle();
    reads[0].finish('new');
    await settle();
    leave();
    expect(shown(client)).toEqual(['new', 'not read']);

    client.setQueryData<DocumentInfo[]>(
      queryKey,
      (known) => known && withSavedDocument(known, { uri: uriOf(OLD), svgContent: 'just saved' }),
    );
    reads[1].finish('from before the save');
    await settle();
    expect(shown(client)).toEqual(['new', 'just saved']);
    expect(reads).toHaveLength(2);
  });

  it('drops a note that is gone', async () => {
    client.setQueryData(queryKey, withSavedDocument([], { uri: uriOf(NEW), svgContent: 'new' }));
    files.readDirectoryAsync.mockResolvedValue([uriOf(OLD)]);
    openList(client);
    await settle();
    expect(shown(client)).toEqual(['not read']);
  });

  it('reads the notes it does not know first, and then goes on where it was stopped', async () => {
    // Names of its own: the reading order is remembered for as long as the app runs.
    const [OLDEST, MIDDLE, NEWEST] = ['01', '02', '03'].map((day) => `2025-12-${day}T10-00-00.svg`);
    files.readDirectoryAsync.mockResolvedValue([uriOf(OLDEST), uriOf(MIDDLE), uriOf(NEWEST)]);
    const visit = async (finished: number) => {
      const from = reads.length;
      const leave = openList(client);
      await settle();
      for (let index = from; index < from + finished; index += 1) {
        reads[index].finish('content');
        await settle();
      }
      leave();
      const visited = reads.slice(from).map((read) => read.uri);
      // The read that was going on when the list was left: its result is not used.
      reads.at(-1)?.finish('too late');
      await settle();
      return visited;
    };

    expect(await visit(1)).toEqual([uriOf(NEWEST), uriOf(MIDDLE)]);
    expect(await visit(1)).toEqual([uriOf(MIDDLE), uriOf(OLDEST)]);
    expect(await visit(1)).toEqual([uriOf(OLDEST), uriOf(NEWEST)]);
    // All are known now, and short visits still get to every one of them.
    expect(await visit(1)).toEqual([uriOf(NEWEST), uriOf(MIDDLE)]);
    expect(await visit(1)).toEqual([uriOf(MIDDLE), uriOf(OLDEST)]);
  });

  it('keeps what it knows of a note that cannot be read, and shows an emptied one as empty', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    client.setQueryData(queryKey, withSavedDocument([], { uri: uriOf(NEW), svgContent: 'new' }));
    files.readAsStringAsync.mockRejectedValue(new Error('unreadable'));
    const leave = openList(client);
    await settle();
    expect(shown(client)).toEqual(['new', 'not read']);
    leave();

    files.readAsStringAsync.mockResolvedValue('');
    openList(client);
    await settle();
    expect(shown(client)).toEqual(['', '']);
    vi.mocked(console.error).mockRestore();
  });

  it('starts afresh when the folder is chosen again after it could not be listed', async () => {
    const options = { queryKey, queryFn: knownDocumentsQuery(FOLDER), retry: false };
    client.setQueryData(queryKey, []);
    files.readDirectoryAsync.mockRejectedValueOnce(new Error('no permission'));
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
    const one = withSavedDocument([], { uri: uriOf(OLD), svgContent: 'old' });
    const two = withSavedDocument(one, { uri: uriOf(NEW), svgContent: 'new' });
    expect(two.map((doc) => doc.filename)).toEqual([NEW, OLD]);

    const again = withSavedDocument(two, {
      uri: decodeURIComponent(uriOf(OLD)),
      svgContent: 'edited',
    });
    expect(again.map((doc) => [doc.uri, doc.svgContent])).toEqual([
      [uriOf(NEW), 'new'],
      [uriOf(OLD), 'edited'],
    ]);
  });

  it('remembers a saved note only in the list of its own folder, and never throws', () => {
    const other = ['documents', 'content://docs/tree/primary%3ANotes2'];
    client.setQueryData(queryKey, []);
    client.setQueryData(other, []);
    rememberSavedDocument(client, { uri: decodeURIComponent(uriOf(NEW)), svgContent: 'new' });
    expect(shown(client)).toEqual(['new']);
    expect(client.getQueryData(other)).toEqual([]);

    const warn = vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    rememberSavedDocument(client, { uri: 'content://docs/tree/50% off', svgContent: '' });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
