import { beforeEach, describe, expect, it, vi } from 'vitest';

const linking = vi.hoisted(() => ({
  getLinkingURL: vi.fn((): string | null => null),
  clearInitialURL: vi.fn(),
}));
const getSavedFolderUri = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock('expo-linking', () => linking);
vi.mock('../../storage/utilities/storage', () => ({ getSavedFolderUri }));

const { redirectSystemPath, setNewNoteHandler } = await import('./new-note-link');

const LINK = 'notes://new-note';
const FOLDER = 'content://docs/tree/primary%3AMy%20notes';

describe('redirectSystemPath', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    linking.getLinkingURL.mockReturnValue(null);
    getSavedFolderUri.mockResolvedValue(FOLDER);
    setNewNoteHandler(null);
  });

  it('opens an empty note in the chosen folder', async () => {
    const path = await redirectSystemPath({ path: LINK, initial: false });
    expect(new URL(`x:${path}`).pathname).toBe('/canvas');
    expect(new URL(`x:${path}`).searchParams.get('folderUri')).toBe(FOLDER);
  });

  it('does so at the start of the app, also when the router did not get the link in time', async () => {
    linking.getLinkingURL.mockReturnValue(LINK);
    const path = await redirectSystemPath({ path: 'notes:///', initial: true });
    expect(path).toMatch(/^\/canvas\?/);
    expect(linking.clearInitialURL).toHaveBeenCalled();
  });

  it('goes to the choice of a folder when there is none', async () => {
    getSavedFolderUri.mockResolvedValueOnce(null);
    expect(await redirectSystemPath({ path: LINK, initial: true })).toBe('/');
    getSavedFolderUri.mockRejectedValueOnce(new Error('no storage'));
    expect(await redirectSystemPath({ path: LINK, initial: true })).toBe('/');
  });

  it('leaves it to a note that is open, before anything is awaited', async () => {
    const start = vi.fn();
    setNewNoteHandler(start);
    const path = redirectSystemPath({ path: LINK, initial: false });
    expect(start).toHaveBeenCalledTimes(1);
    expect(await path).toBeNull();
  });

  it('does not touch other links', async () => {
    const start = vi.fn();
    setNewNoteHandler(start);
    expect(await redirectSystemPath({ path: 'notes:///trash', initial: false })).toBe(
      'notes:///trash',
    );
    expect(await redirectSystemPath({ path: 'notes:///', initial: true })).toBe('notes:///');
    expect(start).not.toHaveBeenCalled();
  });
});
