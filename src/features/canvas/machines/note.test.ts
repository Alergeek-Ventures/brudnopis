import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActor, fromPromise } from 'xstate';
import type { Stroke } from '@/features/svg/types';

const storage = vi.hoisted(() => ({
  createDocument: vi.fn(),
  loadDocument: vi.fn(),
  saveDocument: vi.fn(),
}));

const mockVirtual = (path: string, factory: () => unknown) =>
  (vi.doMock as unknown as (...args: [string, () => unknown, { virtual: true }]) => void)(
    path,
    factory,
    { virtual: true },
  );

mockVirtual('@/features/storage/utilities/storage', () => storage);
mockVirtual('@/features/svg/utilities/points', () => ({
  decodePoints: () => [{ x: 0, y: 0, pressure: 1, t: 0 }],
  encodePoints: (points: unknown) => points,
}));
mockVirtual('@/features/svg/utilities/svg-parser', () => ({
  readPackedDocument: (svg: string) => ({
    strokes: svg ? [{ points: '0,0,1,0', color: '#000', width: 1 }] : [],
  }),
  unpackStrokes: (packed: object[]) =>
    packed.map((stroke) => ({ ...stroke, points: [{ x: 0, y: 0, pressure: 1, t: 0 }] })),
}));
mockVirtual('@/features/svg/utilities/svg-serializer', () => ({
  serializeSvgDocument: (strokes: unknown[]) => `<svg strokes="${strokes.length}"></svg>`,
}));
const drawingCanvas = vi.hoisted(() => ({
  penBackend: 'onyx' as 'onyx' | 'wave',
  refreshScreen: vi.fn(() => Promise.resolve()),
}));
vi.mock('drawing-canvas', () => ({
  get penBackend() {
    return drawingCanvas.penBackend;
  },
  refreshScreen: drawingCanvas.refreshScreen,
}));
vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}));

const { noteMachine } = await import('./note');
const { showsSaving } = await import('../utilities/shows-saving');

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const canvas = {
  loadStrokes: vi.fn(() => Promise.resolve()),
  // -1: a view that lacks strokes, so that a restore has to load them.
  getStrokeCount: vi.fn(() => Promise.resolve(-1)),
  startDrawing: vi.fn(() => Promise.resolve()),
  // false: the Onyx backend never promises that no late stroke will come.
  pauseDrawing: vi.fn(() => Promise.resolve(false)),
  resumeDrawing: vi.fn(() => Promise.resolve()),
  yieldScreen: vi.fn(() => Promise.resolve()),
  stopDrawing: vi.fn(() => Promise.resolve()),
  clear: vi.fn(() => Promise.resolve()),
};
const noteLeft = vi.fn();
const actors: Array<ReturnType<typeof createActor>> = [];
const BACKENDS = ['wave', 'onyx'] as const;

afterEach(() => {
  vi.useRealTimers();
  for (const actor of actors.splice(0)) actor.stop();
});

const flush = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

const startNote = async (fileUri: string | null = null, navigate = vi.fn()) => {
  const strokesRef = { current: [] as Stroke[] };
  const actor = createActor(
    noteMachine.provide({
      actions: { noteLeft },
      actors: {
        refetchAndNavigate: fromPromise(async () => {
          navigate();
        }),
      },
    }),
  ).start();
  actors.push(actor);
  actor.send({
    type: 'OPEN_NOTE',
    fileUri,
    folderUri: 'folder',
    width: 100,
    height: 100,
    backgroundPattern: 'blank',
    strokesRef,
    canvasRef: { current: canvas },
  });
  actor.send({ type: 'CANVAS_READY' });
  await flush();
  return { actor, strokesRef };
};

const stroke = (actor: ReturnType<typeof createActor>) =>
  actor.send({
    type: 'STROKE_END',
    points: '0,0,1,1',
    color: '#000',
    width: 2,
  });

describe('note persistence lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.loadDocument.mockImplementation(async (uri: string | null) =>
      uri ? '<svg>existing</svg>' : '',
    );
    storage.createDocument.mockResolvedValue({ uri: 'saf://one' });
    storage.saveDocument.mockResolvedValue(undefined);
    canvas.loadStrokes.mockResolvedValue(undefined);
    canvas.startDrawing.mockResolvedValue(undefined);
    canvas.pauseDrawing.mockResolvedValue(false);
    drawingCanvas.penBackend = 'onyx';
    canvas.clear.mockResolvedValue(undefined);
  });

  it('allocates a new note exactly once', async () => {
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument).toHaveBeenCalledWith('saf://one', expect.any(String));
    vi.useRealTimers();
  });

  it('keeps saving active and uses one URI for edits during allocation and write', async () => {
    const allocation = deferred<{ uri: string }>();
    const firstWrite = deferred<void>();
    storage.createDocument.mockReturnValue(allocation.promise);
    storage.saveDocument.mockReturnValueOnce(firstWrite.promise).mockResolvedValue(undefined);
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    stroke(actor);
    await flush();
    allocation.resolve({ uri: 'saf://same' });
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument.mock.calls[0][1]).toContain('strokes="2"');
    stroke(actor);
    await flush();
    firstWrite.resolve();
    await flush();
    expect(storage.createDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument).toHaveBeenCalledTimes(2);
    expect(storage.saveDocument.mock.calls.every(([uri]) => uri === 'saf://same')).toBe(true);
    expect(storage.saveDocument.mock.calls[1][1]).toContain('strokes="3"');
    vi.useRealTimers();
  });

  it('retains an allocated URI after failure and retries without allocation', async () => {
    storage.saveDocument.mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).toHaveBeenCalledTimes(1);
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('waits for the latest write before navigating on close', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const navigate = vi.fn(() => Promise.resolve());
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'STROKE_END', points: '2,2,3,3', color: '#000', width: 2 });
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    first.resolve();
    await flush();
    expect(navigate).not.toHaveBeenCalled();
    second.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toBe('idle');
    expect(navigate).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('does not navigate after a close write failure and remains dirty', async () => {
    const failed = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(failed.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    failed.reject(new Error('no space'));
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
    expect(canvas.resumeDrawing).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('closes a blank unsaved note without allocating', async () => {
    const { actor } = await startNote();
    vi.useFakeTimers();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).not.toHaveBeenCalled();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    expect(actor.getSnapshot().value).toBe('idle');
    vi.useRealTimers();
  });

  it('writes empty content when a persisted note is erased completely', async () => {
    storage.loadDocument.mockResolvedValue('<svg></svg>');
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'ERASE_END', indices: [0] });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledWith(
      'saf://existing',
      expect.stringContaining('strokes="0"'),
    );
    vi.useRealTimers();
  });

  it('resets a clean existing note in place without writing', async () => {
    const { actor, strokesRef } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    expect(canvas.pauseDrawing).toHaveBeenCalled();
    expect(canvas.clear).toHaveBeenCalled();
    expect(strokesRef.current).toEqual([]);
    expect(actor.getSnapshot().context.fileUri).toBeNull();
    expect(actor.getSnapshot().context.folderUri).toBe('folder');
    expect(storage.saveDocument).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('blank New is an idempotent no-op without allocation or save', async () => {
    const { actor, strokesRef } = await startNote();
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).not.toHaveBeenCalled();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    expect(strokesRef.current).toEqual([]);
    expect(actor.getSnapshot().context.fileUri).toBeNull();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    vi.useRealTimers();
  });

  it('saves a dirty note before resetting it', async () => {
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(canvas.clear).toHaveBeenCalled();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    vi.useRealTimers();
  });

  it('awaits intent pause and quiet settling, including a late stroke', async () => {
    const pause = deferred<boolean>();
    canvas.pauseDrawing.mockReturnValueOnce(pause.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    pause.resolve(false);
    await flush();
    vi.advanceTimersByTime(999);
    await flush();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument.mock.calls[0][1]).toContain('strokes="3"');
  });

  it('saves a dirty new note once, then resets it', async () => {
    const { actor, strokesRef } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(canvas.clear).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().context.fileUri).toBeNull();
    expect(strokesRef.current).toEqual([]);
  });

  it('ignores repeated New while the dirty-new save is unresolved', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(canvas.clear).not.toHaveBeenCalled();
    write.resolve();
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(canvas.clear).toHaveBeenCalledTimes(1);
  });

  it.each([
    { file: 'an existing note', uri: 'saf://existing' },
    { file: 'a note without a file', uri: null },
  ])('takes New during an autosave of $file, and resets once it is saved', async ({ uri }) => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const { actor, strokesRef } = await startNote(uri);
    vi.useFakeTimers();
    stroke(actor);
    // The button is enabled by this, and stays so: a change of it would redraw the window.
    expect(actor.getSnapshot().can({ type: 'NEW_NOTE' })).toBe(true);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ saving: 'writing' });
    expect(actor.getSnapshot().can({ type: 'NEW_NOTE' })).toBe(true);

    actor.send({ type: 'NEW_NOTE' });
    write.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(canvas.clear).toHaveBeenCalledTimes(1);
    expect(strokesRef.current).toEqual([]);
    expect(actor.getSnapshot().context.fileUri).toBeNull();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
  });

  it('retains the current note when reset fails', async () => {
    const { actor, strokesRef } = await startNote('saf://existing');
    const original = strokesRef.current;
    canvas.clear.mockRejectedValueOnce(new Error('native clear failed'));
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    expect(actor.getSnapshot().context.fileUri).toBe('saf://existing');
    expect(strokesRef.current).toBe(original);
    expect(canvas.resumeDrawing).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('does not clear the current note after a New save failure', async () => {
    const { actor, strokesRef } = await startNote('saf://existing');
    const original = strokesRef.current;
    vi.useFakeTimers();
    storage.saveDocument.mockRejectedValueOnce(new Error('disk full'));
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(canvas.clear).not.toHaveBeenCalled();
    expect(actor.getSnapshot().context.fileUri).toBe('saf://existing');
    expect(strokesRef.current).toBe(original);
  });

  it('clears failed dirty-new intent so a later edit does not reset', async () => {
    storage.saveDocument.mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().context.pendingIntent).toBeNull();
    expect(canvas.clear).not.toHaveBeenCalled();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument).toHaveBeenCalledTimes(2);
    expect(canvas.clear).not.toHaveBeenCalled();
  });

  it('runs reset in pause, clear, resume order and preserves the folder', async () => {
    const calls: string[] = [];
    canvas.pauseDrawing.mockImplementationOnce(() => {
      calls.push('pause');
      return Promise.resolve(false);
    });
    canvas.clear.mockImplementationOnce(() => {
      calls.push('clear');
      return Promise.resolve();
    });
    canvas.resumeDrawing.mockImplementationOnce(() => {
      calls.push('resume');
      return Promise.resolve();
    });
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(calls).toEqual(['pause', 'clear', 'resume']);
    expect(actor.getSnapshot().context.folderUri).toBe('folder');
    expect(actor.getSnapshot().context.fileUri).toBeNull();
    vi.useRealTimers();
  });

  it('allocates the next document in the preserved folder after reset', async () => {
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).toHaveBeenCalledWith('folder');
    vi.useRealTimers();
  });

  it('from the home screen, clears the page of a saved note before the app is back', async () => {
    const { actor, strokesRef } = await startNote('saf://existing');
    stroke(actor);
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });

    actor.send({ type: 'NEW_NOTE' });
    await flush();
    expect(canvas.clear).toHaveBeenCalledTimes(1);
    expect(strokesRef.current).toEqual([]);

    canvas.startDrawing.mockClear();
    canvas.loadStrokes.mockClear();
    actor.send({ type: 'CANVAS_READY' });
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
    expect(canvas.loadStrokes).not.toHaveBeenCalled();
    expect(actor.getSnapshot().context.fileUri).toBeNull();

    // Without a stroke no file is made, however often it is asked for.
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    actor.send({ type: 'NEW_NOTE' });
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    await flush();
    expect(storage.createDocument).not.toHaveBeenCalled();
  });

  it('from the home screen, saves first when the save on leaving failed, and keeps the note if it fails again', async () => {
    storage.saveDocument.mockRejectedValue(new Error('disk full'));
    const { actor, strokesRef } = await startNote('saf://existing');
    stroke(actor);
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    const drawn = strokesRef.current.length;

    actor.send({ type: 'NEW_NOTE' });
    await flush();
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(2);
    expect(canvas.clear).not.toHaveBeenCalled();
    expect(strokesRef.current).toHaveLength(drawn);

    storage.saveDocument.mockResolvedValue(undefined);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(3);
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    await flush();
    expect(canvas.clear).toHaveBeenCalledTimes(1);
    expect(strokesRef.current).toEqual([]);
  });

  it('tells that the note was left only once it is saved', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const { actor } = await startNote('saf://existing');
    noteLeft.mockClear();
    stroke(actor);
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(noteLeft).not.toHaveBeenCalled();
    write.resolve();
    await flush();
    expect(noteLeft).toHaveBeenCalledTimes(1);
  });
  it('gives the file to the canvas as it is, and has its strokes before the pen is on', async () => {
    const drawn = deferred<void>();
    canvas.loadStrokes.mockReturnValueOnce(drawn.promise);
    canvas.startDrawing.mockClear();
    const { actor, strokesRef } = await startNote('saf://existing');
    expect(actor.getSnapshot().value).toBe('restoring');
    expect(canvas.loadStrokes).toHaveBeenLastCalledWith([
      { points: '0,0,1,0', color: '#000', width: 1 },
    ]);
    expect(strokesRef.current).toHaveLength(1);
    expect(canvas.startDrawing).not.toHaveBeenCalled();
    drawn.resolve();
    await flush();
    expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
  });

  it('keeps a stroke that comes before the end of the restore, and saves it with the note', async () => {
    const started = deferred<void>();
    canvas.startDrawing.mockReturnValueOnce(started.promise);
    const { actor, strokesRef } = await startNote('saf://existing');
    vi.useFakeTimers();
    expect(actor.getSnapshot().value).toBe('restoring');
    stroke(actor);
    expect(strokesRef.current).toHaveLength(2);
    started.resolve();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledWith('saf://existing', '<svg strokes="2"></svg>');
  });

  it('keeps such a stroke when the pen then fails to start', async () => {
    const started = deferred<void>();
    canvas.startDrawing.mockReturnValueOnce(started.promise);
    const { actor, strokesRef } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    canvas.loadStrokes.mockClear();
    started.reject(new Error('no view'));
    await flush();
    expect(strokesRef.current).toHaveLength(2);
    expect(canvas.loadStrokes.mock.lastCall as unknown as [unknown[]]).toEqual([
      [expect.anything(), expect.anything()],
    ]);
    expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledWith('saf://existing', '<svg strokes="2"></svg>');
  });
  it('saves such a stroke with the note when the app is left before the end of the restore', async () => {
    const started = deferred<void>();
    canvas.startDrawing.mockReturnValueOnce(started.promise);
    const { actor } = await startNote('saf://existing');
    stroke(actor);
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledWith('saf://existing', '<svg strokes="2"></svg>');
    started.resolve();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
  });

  it('has the strokes of a note that finished loading in the background', async () => {
    const file = deferred<string>();
    storage.loadDocument.mockReturnValueOnce(file.promise);
    const { actor, strokesRef } = await startNote('saf://existing');
    actor.send({ type: 'APP_BACKGROUND' });
    file.resolve('<svg>existing</svg>');
    await flush();
    expect(strokesRef.current).toHaveLength(1);
    actor.send({ type: 'STROKE_END', points: '0,0,1,1', color: '#000', width: 2 });
    await flush();
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledWith('saf://existing', '<svg strokes="2"></svg>');
  });

  it('starts a new note from one that could not be opened', async () => {
    storage.loadDocument.mockRejectedValueOnce(new Error('gone'));
    const { actor } = await startNote('saf://gone');
    expect(actor.getSnapshot().value).toBe('error');
    canvas.startDrawing.mockClear();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledWith('saf://one', expect.any(String));
  });
  it.each(['resumingFresh', 'resumingPaused'])(
    'does not lose a request for a new note in %s',
    async (state) => {
      vi.useFakeTimers();
      const { actor } = await startNote('saf://existing');
      const back = deferred<void>();
      const pen = state === 'resumingFresh' ? canvas.startDrawing : canvas.resumeDrawing;
      pen.mockReturnValueOnce(back.promise);
      actor.send({ type: 'APP_BACKGROUND' });
      await flush();
      if (state === 'resumingFresh') actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      expect(actor.getSnapshot().value).toEqual({ editing: state });
      actor.send({ type: 'NEW_NOTE' });
      back.resolve();
      await flush();
      vi.advanceTimersByTime(1000);
      await flush();
      await flush();
      expect(canvas.clear).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    },
  );
  it('starts reset on the first foreground after a backgrounded New save', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    write.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(canvas.clear).toHaveBeenCalled();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
  });

  it('increments revision once, and only for an actual erase', async () => {
    const { actor } = await startNote('saf://existing');
    stroke(actor);
    stroke(actor);
    await flush();
    expect(actor.getSnapshot().context.revision).toBe(2);

    actor.send({ type: 'ERASE_END', indices: [99] });
    await flush();
    expect(actor.getSnapshot().context.revision).toBe(2);

    actor.send({ type: 'ERASE_END', indices: [0] });
    await flush();
    expect(actor.getSnapshot().context.revision).toBe(3);
  });

  it('does not save or reset after a no-op erase', async () => {
    const { actor, strokesRef } = await startNote('saf://existing');
    const originalStrokes = strokesRef.current;
    vi.useFakeTimers();
    actor.send({ type: 'ERASE_END', indices: [99] });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();

    expect(storage.createDocument).not.toHaveBeenCalled();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    expect(canvas.clear).not.toHaveBeenCalled();
    expect(actor.getSnapshot().context.fileUri).toBe('saf://existing');
    expect(strokesRef.current).toBe(originalStrokes);
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    vi.useRealTimers();
  });

  it('clean existing CLOSE waits for pause and settle, capturing a late stroke', async () => {
    const pause = deferred<boolean>();
    canvas.pauseDrawing.mockReturnValueOnce(pause.promise);
    const navigate = vi.fn(() => Promise.resolve());
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    pause.resolve(false);
    await flush();
    vi.advanceTimersByTime(999);
    actor.send({ type: 'STROKE_END', points: '0,0,1,1', color: '#000', width: 2 });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalled();
    expect(storage.saveDocument.mock.calls.at(-1)?.[1]).toContain('strokes="2"');
    expect(navigate).not.toHaveBeenCalled();
    expect(actor.getSnapshot().value).not.toBe('idle');
    vi.advanceTimersByTime(1000);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().value).toBe('idle');
    vi.useRealTimers();
  });

  it('closes a saved note on Wave at once, without the settle wait or a refresh', async () => {
    drawingCanvas.penBackend = 'wave';
    canvas.pauseDrawing.mockResolvedValueOnce(true);
    const navigate = vi.fn();
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    drawingCanvas.refreshScreen.mockClear();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    await flush();
    expect(canvas.stopDrawing).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
    // stopDrawing covers the canvas; leaving first would show a black hole.
    expect(canvas.stopDrawing.mock.invocationCallOrder[0]).toBeLessThan(
      navigate.mock.invocationCallOrder[0],
    );
    expect(drawingCanvas.refreshScreen).not.toHaveBeenCalled();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    expect(actor.getSnapshot().value).toBe('idle');
  });

  it('pauses the pen again and closes at once after a trip to the background on Wave', async () => {
    drawingCanvas.penBackend = 'wave';
    canvas.pauseDrawing.mockResolvedValue(true);
    const navigate = vi.fn();
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    // 'change' and 'blur' both report one switch to the background.
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    await vi.advanceTimersByTimeAsync(1000);
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    canvas.pauseDrawing.mockClear();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    await flush();
    expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('pauses the pen again for a close after a trip to the background on Onyx', async () => {
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    actor.send({ type: 'APP_BACKGROUND' }); // reported twice, and nothing reads the second pause
    await vi.advanceTimersByTimeAsync(1000);
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    canvas.pauseDrawing.mockClear();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);
  });

  it.each(BACKENDS)(
    'leaves the pen on when a note is saved after a trip to the background on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await flush();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      await flush();
      canvas.pauseDrawing.mockClear();
      stroke(actor);
      await vi.advanceTimersByTimeAsync(3000);
      expect(storage.saveDocument).toHaveBeenCalledTimes(1);
      expect(canvas.pauseDrawing).not.toHaveBeenCalled();
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    },
  );

  it('still settles on close when a stroke may be on its way', async () => {
    drawingCanvas.penBackend = 'wave';
    canvas.pauseDrawing.mockResolvedValueOnce(false);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ saving: 'settling' });
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument.mock.calls.at(-1)?.[1]).toContain('strokes="2"');
  });

  it('still settles on close with unsaved strokes, and saves them', async () => {
    drawingCanvas.penBackend = 'wave';
    canvas.pauseDrawing.mockResolvedValueOnce(true);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ saving: 'settling' });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
  });

  it('refreshes the screen before leaving on Onyx', async () => {
    const navigate = vi.fn();
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    drawingCanvas.refreshScreen.mockClear();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ saving: 'settling' });
    vi.advanceTimersByTime(1000);
    await flush();
    await flush();
    expect(drawingCanvas.refreshScreen).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it.each(BACKENDS)(
    'saves once the pause is done, and again for a late stroke, on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const pause = deferred<boolean>();
      canvas.pauseDrawing.mockReturnValueOnce(pause.promise);
      const { actor } = await startNote();
      vi.useFakeTimers();
      stroke(actor);
      actor.send({ type: 'APP_BACKGROUND' });
      await flush();

      expect(actor.getSnapshot().value).toEqual({ saving: 'pausing' });
      expect(storage.createDocument).not.toHaveBeenCalled();
      expect(storage.saveDocument).not.toHaveBeenCalled();

      pause.resolve(false);
      await flush();
      expect(storage.saveDocument).toHaveBeenCalledTimes(1);
      expect(storage.saveDocument.mock.calls[0][1]).toContain('strokes="1"');

      stroke(actor);
      await flush();
      expect(storage.createDocument).toHaveBeenCalledTimes(1);
      expect(storage.saveDocument).toHaveBeenCalledTimes(2);
      expect(storage.saveDocument.mock.calls[1][1]).toContain('strokes="2"');
      expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
      vi.useRealTimers();
    },
  );

  it('starts pause immediately during an unresolved autosave and awaits that pause once', async () => {
    const write = deferred<void>();
    const pause = deferred<boolean>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    canvas.pauseDrawing.mockReturnValueOnce(pause.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();

    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().value).toEqual({ saving: 'writing' });

    write.resolve();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ saving: 'pausing' });
    expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);

    pause.resolve(false);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('settles clean background before pausing, retaining a late stroke', async () => {
    const pause = deferred<boolean>();
    canvas.pauseDrawing.mockReturnValueOnce(pause.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ saving: 'pausing' });
    expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);

    pause.resolve(false);
    await flush();
    vi.advanceTimersByTime(999);
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(storage.saveDocument.mock.calls[0][1]).toContain('strokes="2"');
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it.each(BACKENDS)(
    'saves a stroke that going to the background cut off on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const { actor, strokesRef } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await flush();
      vi.advanceTimersByTime(1000);
      await flush();
      expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
      const before = strokesRef.current.length;
      stroke(actor);
      await flush();
      expect(strokesRef.current).toHaveLength(before + 1);
      expect(storage.saveDocument).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    },
  );

  it.each(BACKENDS)(
    'saves and redraws a stroke cut off while a new note waits in the background on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const clear = deferred<void>();
      canvas.clear.mockReturnValueOnce(clear.promise);
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'NEW_NOTE' });
      await flush();
      vi.advanceTimersByTime(1000);
      await flush();
      actor.send({ type: 'APP_BACKGROUND' });
      clear.resolve();
      await flush();
      expect(actor.getSnapshot().value).toEqual({ reset: 'waitingToRestore' });
      stroke(actor);
      await flush();
      expect(storage.createDocument).toHaveBeenCalledTimes(1);
      expect(storage.saveDocument).toHaveBeenCalledWith('saf://one', expect.any(String));
      canvas.loadStrokes.mockClear();
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      await flush();
      expect(canvas.loadStrokes).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    },
  );

  // The pen goes on writing while something takes the focus for a moment, as the notification
  // shade does. Documents which strokes are lost and why; the pen itself notices nothing.
  it.each(BACKENDS)('loses only the strokes begun while the app is away on %s', async (backend) => {
    drawingCanvas.penBackend = backend;
    const { actor, strokesRef } = await startNote('saf://one');
    let penOn = true;
    let writing = false;
    const endStroke = () => {
      if (writing) stroke(actor);
      writing = false;
    };
    // As the native side does: the stroke in progress ends with the pause and is still sent.
    canvas.pauseDrawing.mockImplementation(async () => {
      penOn = false;
      queueMicrotask(endStroke);
      return false;
    });
    canvas.resumeDrawing.mockImplementation(async () => {
      penOn = true;
    });
    storage.saveDocument.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 150)),
    );
    vi.useFakeTimers();

    const lost: number[] = [];
    for (let ms = 0; ms < 3000; ms += 100) {
      if (ms === 500) actor.send({ type: 'APP_BACKGROUND' });
      if (ms === 1200) actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      endStroke();
      if (penOn) writing = true;
      else lost.push(ms);
      await vi.advanceTimersByTimeAsync(100);
    }
    endStroke();
    await vi.advanceTimersByTimeAsync(1500);

    // The save starts with the pause, so it is over when the app is back at 1200.
    expect(lost).toEqual([500, 600, 700, 800, 900, 1000, 1100]);
    const kept = 1 + 30 - lost.length; // one was in the note before
    expect(strokesRef.current).toHaveLength(kept);
    expect(storage.saveDocument).toHaveBeenLastCalledWith(
      'saf://one',
      `<svg strokes="${kept}"></svg>`,
    );
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
  });

  // In the background React Native runs no timers, so nothing here may wait for one. The stroke
  // that the pause cuts reaches JS on its own, after the result of the pause.
  describe('leaving the app during a stroke, with timers standing still', () => {
    const leave = async (actor: Awaited<ReturnType<typeof startNote>>['actor']) => {
      canvas.pauseDrawing.mockImplementationOnce(async () => {
        setImmediate(() => stroke(actor));
        return false;
      });
      actor.send({ type: 'APP_BACKGROUND' });
      actor.send({ type: 'APP_BACKGROUND' }); // 'change' and 'blur' both report it
      await flush();
      await new Promise<void>((resolve) => setImmediate(() => resolve()));
      await flush();
      await flush();
    };
    const savedStrokes = () => storage.saveDocument.mock.lastCall?.[1];

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    it.each(
      BACKENDS.flatMap((backend) => [
        { backend, before: 'nothing unsaved', drawn: 0 },
        { backend, before: 'a stroke not saved yet', drawn: 1 },
      ]),
    )('saves the cut stroke at once on $backend: $before', async ({ backend, drawn }) => {
      drawingCanvas.penBackend = backend;
      const { actor } = await startNote('saf://one');
      for (let index = 0; index < drawn; index += 1) stroke(actor);
      await leave(actor);
      expect(savedStrokes()).toBe(`<svg strokes="${1 + drawn + 1}"></svg>`);
      expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    });

    it.each(BACKENDS)('creates the file of a new note on %s', async (backend) => {
      drawingCanvas.penBackend = backend;
      const { actor } = await startNote();
      await leave(actor);
      expect(storage.createDocument).toHaveBeenCalledTimes(1);
      expect(savedStrokes()).toBe('<svg strokes="1"></svg>');
    });

    it.each(BACKENDS)(
      'does not wait for a close that was still waiting for late strokes on %s',
      async (backend) => {
        drawingCanvas.penBackend = backend;
        const { actor } = await startNote('saf://one');
        stroke(actor);
        actor.send({ type: 'CLOSE_NOTE' });
        await flush();
        expect(actor.getSnapshot().value).toEqual({ saving: 'settling' });
        await leave(actor);
        expect(savedStrokes()).toBe('<svg strokes="3"></svg>');
        actor.send({ type: 'APP_FOREGROUND' });
        await flush();
        await flush();
        expect(actor.getSnapshot().value).toBe('idle');
      },
    );
  });

  describe('"Saving…" on Wave', () => {
    /** Every change of the overlay from here on, first as it is now. */
    const watchOverlay = (actor: Awaited<ReturnType<typeof startNote>>['actor']) => {
      let visible = showsSaving(actor.getSnapshot(), false);
      const changes = [visible];
      actor.subscribe((snapshot) => {
        const next = showsSaving(snapshot, visible);
        if (next !== visible) changes.push(next);
        visible = next;
      });
      return changes;
    };

    it('stays when the note is closed while it is being saved', async () => {
      drawingCanvas.penBackend = 'wave';
      const write = deferred<void>();
      storage.saveDocument.mockReturnValueOnce(write.promise);
      const { actor } = await startNote('saf://one');
      vi.useFakeTimers();
      stroke(actor);
      await vi.advanceTimersByTimeAsync(1000);
      expect(actor.getSnapshot().value).toEqual({ saving: 'writing' });

      const changes = watchOverlay(actor);
      actor.send({ type: 'CLOSE_NOTE' });
      write.resolve();
      await vi.advanceTimersByTimeAsync(1500);
      expect(actor.getSnapshot().value).toBe('idle');
      expect(changes).toEqual([false, true, false]);
    });

    it('does not appear when there is nothing to save', async () => {
      drawingCanvas.penBackend = 'wave';
      canvas.pauseDrawing.mockResolvedValue(true);
      const { actor } = await startNote('saf://one');
      const changes = watchOverlay(actor);
      actor.send({ type: 'CLOSE_NOTE' });
      await flush();
      await flush();
      expect(actor.getSnapshot().value).toBe('idle');
      expect(changes).toEqual([false]);
    });
  });

  describe('the toolbar while the note is being saved', () => {
    /** A note with the toolbar open and its autosave under way. */
    const startSaving = async () => {
      const write = deferred<void>();
      storage.saveDocument.mockReturnValueOnce(write.promise);
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      stroke(actor);
      actor.send({ type: 'TOOLBAR_EXPANDED' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(actor.getSnapshot().value).toEqual({ saving: 'writing' });
      canvas.pauseDrawing.mockClear();
      canvas.resumeDrawing.mockClear();
      return { actor, write };
    };

    it('turns the pen on when the toolbar closes, and saves the next stroke', async () => {
      const { actor, write } = await startSaving();
      actor.send({ type: 'TOOLBAR_COLLAPSED' });
      expect(canvas.resumeDrawing).toHaveBeenCalledTimes(1);
      stroke(actor);
      write.resolve();
      await flush();
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
      expect(storage.saveDocument).toHaveBeenLastCalledWith(
        'saf://existing',
        '<svg strokes="3"></svg>',
      );
    });

    it('pauses the pen when the toolbar opens', async () => {
      const { actor, write } = await startSaving();
      actor.send({ type: 'TOOLBAR_COLLAPSED' });
      actor.send({ type: 'TOOLBAR_EXPANDED' });
      expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);
      write.resolve();
      await flush();
      expect(canvas.resumeDrawing).toHaveBeenCalledTimes(1);
      actor.send({ type: 'TOOLBAR_COLLAPSED' });
      expect(canvas.resumeDrawing).toHaveBeenCalledTimes(2);
    });

    it('leaves the pen off for a toolbar that closes after New', async () => {
      const { actor } = await startSaving();
      actor.send({ type: 'NEW_NOTE' });
      actor.send({ type: 'TOOLBAR_COLLAPSED' });
      expect(canvas.resumeDrawing).not.toHaveBeenCalled();
    });

    it('leaves the pen off in the background, and turns it on after the return', async () => {
      const { actor, write } = await startSaving();
      actor.send({ type: 'APP_BACKGROUND' });
      actor.send({ type: 'TOOLBAR_COLLAPSED' });
      expect(canvas.resumeDrawing).not.toHaveBeenCalled();
      actor.send({ type: 'APP_FOREGROUND' });
      actor.send({ type: 'TOOLBAR_COLLAPSED' });
      expect(canvas.resumeDrawing).not.toHaveBeenCalled();
      write.resolve();
      await flush();
      await flush();
      expect(canvas.resumeDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    });
  });
  it('does not create a document for blank clean background', async () => {
    const { actor } = await startNote();
    vi.useFakeTimers();
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).not.toHaveBeenCalled();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    vi.useRealTimers();
  });

  it('restores after foreground arrives during an unresolved autosave', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'APP_FOREGROUND' });
    write.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    expect(actor.getSnapshot().context.foregroundRestoreNeeded).toBe(false);
    expect(actor.getSnapshot().context.surfaceRecreated).toBe(false);
    vi.useRealTimers();
  });

  it('uses fresh restoration after CANVAS_READY during save only once', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise).mockResolvedValue(undefined);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'CANVAS_READY' });
    actor.send({ type: 'APP_FOREGROUND' });
    write.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    const loads = canvas.loadStrokes.mock.calls.length;
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(canvas.loadStrokes.mock.calls.length).toBe(loads);
    expect(actor.getSnapshot().context.surfaceRecreated).toBe(false);
    vi.useRealTimers();
  });

  it('retries reset after background and uses startDrawing for a recreated surface', async () => {
    const firstPause = deferred<boolean>();
    canvas.pauseDrawing.mockReturnValueOnce(firstPause.promise);
    const { actor } = await startNote('saf://existing');
    const startupStart = canvas.startDrawing.mock.calls.length;
    const startupLoad = canvas.loadStrokes.mock.calls.length;
    const startupResume = canvas.resumeDrawing.mock.calls.length;
    const restore = deferred<void>();
    canvas.startDrawing.mockReturnValueOnce(restore.promise);
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ saving: 'pausing' });
    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'CANVAS_READY' });
    actor.send({ type: 'APP_FOREGROUND' });
    firstPause.resolve(false);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ reset: 'restoring' });
    restore.resolve();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    expect(canvas.startDrawing.mock.calls.length).toBeGreaterThan(startupStart);
    expect(canvas.loadStrokes.mock.calls.length).toBe(startupLoad);
    expect(canvas.resumeDrawing.mock.calls.length).toBe(startupResume);
    vi.useRealTimers();
  });

  it('does not require a second foreground when reset restore is deferred', async () => {
    const restore = deferred<void>();
    canvas.resumeDrawing.mockReturnValueOnce(restore.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ reset: 'restoring' });

    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'APP_FOREGROUND' });
    restore.resolve();
    await flush();

    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    expect(actor.getSnapshot().context.currentBackgrounded).toBe(false);
    vi.useRealTimers();
  });

  it('pauses a deferred fresh restore that completes in the background', async () => {
    const restore = deferred<void>();
    const { actor } = await startNote('saf://existing');
    canvas.startDrawing.mockReturnValueOnce(restore.promise);
    vi.useFakeTimers();
    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'CANVAS_READY' });
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'resumingFresh' });

    actor.send({ type: 'APP_BACKGROUND' });
    restore.resolve();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    expect(actor.getSnapshot().context.surfaceRecreated).toBe(true);
    expect(canvas.pauseDrawing).toHaveBeenCalled();

    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    vi.useRealTimers();
  });

  it('pauses a deferred paused restore that completes in the background', async () => {
    const restore = deferred<void>();
    canvas.resumeDrawing.mockReturnValueOnce(restore.promise);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'resumingPaused' });

    actor.send({ type: 'APP_BACKGROUND' });
    restore.resolve();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    expect(canvas.pauseDrawing).toHaveBeenCalled();

    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    vi.useRealTimers();
  });

  it('preserves fresh restoration after a save-selected restore is backgrounded', async () => {
    const write = deferred<void>();
    const restore = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const { actor } = await startNote('saf://existing');
    const startupLoad = canvas.loadStrokes.mock.calls.length;
    const startupStart = canvas.startDrawing.mock.calls.length;
    const startupResume = canvas.resumeDrawing.mock.calls.length;
    canvas.startDrawing.mockReturnValueOnce(restore.promise);

    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'CANVAS_READY' });
    actor.send({ type: 'APP_FOREGROUND' });
    write.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'resumingFresh' });

    actor.send({ type: 'APP_BACKGROUND' });
    restore.resolve();
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    expect(actor.getSnapshot().context.surfaceRecreated).toBe(true);

    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(canvas.loadStrokes.mock.calls.length).toBeGreaterThan(startupLoad);
    expect(canvas.startDrawing.mock.calls.length).toBeGreaterThan(startupStart);
    expect(canvas.resumeDrawing.mock.calls.length).toBe(startupResume);
    vi.useRealTimers();
  });

  it('retries a failed close save on the same URI and navigates after success', async () => {
    storage.saveDocument.mockRejectedValueOnce(new Error('disk')).mockResolvedValue(undefined);
    const navigate = vi.fn(() => Promise.resolve());
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument.mock.calls.every(([uri]) => uri === 'saf://existing')).toBe(true);
    expect(navigate).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('lets CLOSE override New during an active write without clearing', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const navigate = vi.fn(() => Promise.resolve());
    const { actor, strokesRef } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'NEW_NOTE' });
    actor.send({ type: 'CLOSE_NOTE' });
    write.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(canvas.clear).not.toHaveBeenCalled();
    expect(strokesRef.current.length).toBeGreaterThan(0);
    expect(actor.getSnapshot().value).toBe('idle');
    vi.useRealTimers();
  });

  it('clears failed dirty-new intent when native reset fails', async () => {
    storage.saveDocument.mockResolvedValue(undefined);
    canvas.clear.mockRejectedValueOnce(new Error('clear'));
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().context.pendingIntent).toBeNull();
    stroke(actor);
    vi.advanceTimersByTime(1000);
    await flush();
    expect(canvas.clear).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('does not persist an empty new note after draw and erase before Close', async () => {
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'ERASE_END', indices: [0] });
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).not.toHaveBeenCalled();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('does not persist an empty new note after draw and erase before New', async () => {
    const { actor } = await startNote();
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'ERASE_END', indices: [0] });
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.createDocument).not.toHaveBeenCalled();
    expect(storage.saveDocument).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('resumes when an intent write fails after its pause succeeds', async () => {
    storage.saveDocument.mockRejectedValueOnce(new Error('disk'));
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(canvas.resumeDrawing).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('restores fresh after a backgrounded save completes with CANVAS_READY', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const { actor } = await startNote('saf://existing');
    const startupStart = canvas.startDrawing.mock.calls.length;
    const startupLoad = canvas.loadStrokes.mock.calls.length;
    vi.useFakeTimers();
    stroke(actor);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    actor.send({ type: 'CANVAS_READY' });
    write.resolve();
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(canvas.startDrawing.mock.calls.length).toBeGreaterThan(startupStart);
    expect(canvas.loadStrokes.mock.calls.length).toBeGreaterThan(startupLoad);
    expect(actor.getSnapshot().context.surfaceRecreated).toBe(false);
    vi.useRealTimers();
  });

  it('returns dirty after a background save failure and retries it in foreground', async () => {
    const failedWrite = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(failedWrite.promise).mockResolvedValue(undefined);
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    stroke(actor);
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    failedWrite.reject(new Error('disk'));
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(2);
    expect(storage.saveDocument.mock.calls[1][1]).toBe(storage.saveDocument.mock.calls[0][1]);
    vi.useRealTimers();
  });

  it.each(BACKENDS)(
    'brings the pen back when a save fails after a short trip to the background on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const failedWrite = deferred<void>();
      storage.saveDocument.mockReturnValueOnce(failedWrite.promise).mockResolvedValue(undefined);
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      stroke(actor);
      await vi.advanceTimersByTimeAsync(1000);
      actor.send({ type: 'APP_BACKGROUND' });
      actor.send({ type: 'APP_FOREGROUND' });
      expect(canvas.resumeDrawing).not.toHaveBeenCalled();
      failedWrite.reject(new Error('disk'));
      await flush();
      expect(canvas.resumeDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(storage.saveDocument).toHaveBeenCalledTimes(2);
    },
  );

  it.each(BACKENDS)(
    'redraws and restarts the pen when a save fails after the surface was replaced on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const failedAllocation = deferred<{ uri: string }>();
      storage.createDocument.mockReturnValueOnce(failedAllocation.promise);
      const { actor } = await startNote();
      vi.useFakeTimers();
      stroke(actor);
      await vi.advanceTimersByTimeAsync(1000);
      actor.send({ type: 'APP_BACKGROUND' });
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      canvas.startDrawing.mockClear();
      failedAllocation.reject(new Error('disk'));
      await flush();
      expect(canvas.loadStrokes).toHaveBeenCalledTimes(1);
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
    },
  );
  it.each(BACKENDS)(
    'restarts the pen when the surface comes back after the app did on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
      canvas.loadStrokes.mockClear();
      canvas.startDrawing.mockClear();
      actor.send({ type: 'CANVAS_READY' });
      await flush();
      expect(canvas.loadStrokes).toHaveBeenCalledTimes(1);
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    },
  );

  it.each(BACKENDS)(
    'keeps a stroke that arrives while the pen is being restored on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const resumed = deferred<void>();
      canvas.resumeDrawing.mockReturnValueOnce(resumed.promise);
      const { actor, strokesRef } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      expect(actor.getSnapshot().value).toEqual({ editing: 'resumingPaused' });
      stroke(actor);
      resumed.resolve();
      await flush();
      expect(strokesRef.current).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    },
  );

  it.each(BACKENDS)(
    'starts the pen without a load when the view kept its strokes on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const { actor, strokesRef } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      canvas.loadStrokes.mockClear();
      canvas.startDrawing.mockClear();
      canvas.getStrokeCount.mockResolvedValueOnce(strokesRef.current.length);
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      expect(canvas.loadStrokes).not.toHaveBeenCalled();
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    },
  );

  it.each(BACKENDS)(
    'keeps a stroke that arrives while the view is asked for its strokes on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const count = deferred<number>();
      const { actor, strokesRef } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      canvas.loadStrokes.mockClear();
      canvas.startDrawing.mockClear();
      // The view already holds the stroke that is still on its way here.
      canvas.getStrokeCount.mockReturnValueOnce(count.promise).mockResolvedValueOnce(2);
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      stroke(actor);
      count.resolve(2);
      await flush();
      expect(strokesRef.current).toHaveLength(2);
      expect(canvas.loadStrokes).not.toHaveBeenCalled();
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
    },
  );

  it.each(BACKENDS)(
    'redraws with a stroke that arrives while a new surface is being restored on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const loaded = deferred<void>();
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      canvas.loadStrokes.mockClear();
      canvas.loadStrokes.mockReturnValueOnce(loaded.promise);
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      stroke(actor);
      loaded.resolve();
      await flush();
      const loads = canvas.loadStrokes.mock.calls as unknown as [unknown[]][];
      expect(loads.map(([strokes]) => strokes.length)).toEqual([1, 2]);
      expect(actor.getSnapshot().value).toEqual({ editing: 'dirty' });
    },
  );

  it.each(BACKENDS)(
    'leaves the pen off when a second surface arrives in the background on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      canvas.startDrawing.mockClear();
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'CANVAS_READY' });
      await flush();
      expect(canvas.startDrawing).not.toHaveBeenCalled();
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
    },
  );

  it.each(BACKENDS)(
    'clears the canvas when the last stroke is erased while a new surface is restored on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const loaded = deferred<void>();
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      canvas.loadStrokes.mockClear();
      canvas.loadStrokes.mockReturnValueOnce(loaded.promise);
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      actor.send({ type: 'ERASE_END', indices: [0] });
      loaded.resolve();
      await flush();
      const loads = canvas.loadStrokes.mock.calls as unknown as [unknown[]][];
      expect(loads.map(([strokes]) => strokes.length)).toEqual([1, 0]);
    },
  );

  it.each(BACKENDS)(
    'saves a late stroke when the app leaves again before the pen is restored on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const resumed = deferred<void>();
      canvas.resumeDrawing.mockReturnValueOnce(resumed.promise);
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      stroke(actor);
      actor.send({ type: 'APP_BACKGROUND' });
      canvas.pauseDrawing.mockClear();
      resumed.resolve();
      await vi.advanceTimersByTimeAsync(1000);
      expect(canvas.pauseDrawing).toHaveBeenCalled();
      expect(storage.saveDocument).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    },
  );

  it.each(BACKENDS)(
    'leaves the pen off when a restore that was replaced ends in the background on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const replaced = deferred<void>();
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      actor.send({ type: 'APP_BACKGROUND' });
      await vi.advanceTimersByTimeAsync(1000);
      canvas.loadStrokes.mockReturnValueOnce(replaced.promise);
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      stroke(actor); // starts the restore over
      await flush();
      actor.send({ type: 'APP_BACKGROUND' });
      await flush();
      canvas.startDrawing.mockClear();
      replaced.resolve();
      await flush();
      expect(canvas.startDrawing).not.toHaveBeenCalled();
    },
  );

  it.each(BACKENDS)(
    'still waits for late strokes when the return is reported again during a close on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const navigate = vi.fn();
      const { actor } = await startNote('saf://existing', navigate);
      vi.useFakeTimers();
      actor.send({ type: 'CLOSE_NOTE' });
      await flush();
      actor.send({ type: 'APP_FOREGROUND' }); // 'focus' after 'active'
      await flush();
      stroke(actor);
      await vi.advanceTimersByTimeAsync(3000);
      await flush();
      expect(storage.saveDocument).toHaveBeenLastCalledWith(
        'saf://existing',
        '<svg strokes="2"></svg>',
      );
      expect(navigate).toHaveBeenCalledTimes(1);
    },
  );

  it.each(BACKENDS)(
    'restarts the pen once, after the redraw, when a save for a close fails on %s',
    async (backend) => {
      drawingCanvas.penBackend = backend;
      const failedWrite = deferred<void>();
      storage.saveDocument.mockReturnValueOnce(failedWrite.promise);
      const { actor } = await startNote('saf://existing');
      vi.useFakeTimers();
      stroke(actor);
      actor.send({ type: 'CLOSE_NOTE' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(actor.getSnapshot().value).toEqual({ saving: 'writing' });
      actor.send({ type: 'APP_BACKGROUND' });
      actor.send({ type: 'CANVAS_READY' });
      actor.send({ type: 'APP_FOREGROUND' });
      canvas.startDrawing.mockClear();
      failedWrite.reject(new Error('disk'));
      await flush();
      expect(canvas.resumeDrawing).not.toHaveBeenCalled();
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps reset restore failures in retry flow until CANVAS_READY succeeds', async () => {
    canvas.resumeDrawing.mockRejectedValueOnce(new Error('restore'));
    const { actor } = await startNote('saf://existing');
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ reset: 'restoreFailed' });
    actor.send({ type: 'CANVAS_READY' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    vi.useRealTimers();
  });

  it('allows CLOSE to escape a failed reset and navigate', async () => {
    const navigate = vi.fn(() => Promise.resolve());
    canvas.resumeDrawing.mockRejectedValueOnce(new Error('restore'));
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    actor.send({ type: 'NEW_NOTE' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(actor.getSnapshot().value).toEqual({ reset: 'restoreFailed' });

    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    expect(actor.getSnapshot().value).toBe('idle');
    expect(navigate).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('saves a dirty intent that backgrounds during quiet settling before closing', async () => {
    const write = deferred<void>();
    storage.saveDocument.mockReturnValueOnce(write.promise);
    const navigate = vi.fn(() => Promise.resolve());
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    stroke(actor);
    actor.send({ type: 'CLOSE_NOTE' });
    await flush();
    actor.send({ type: 'APP_BACKGROUND' });
    vi.advanceTimersByTime(1000);
    await flush();
    expect(storage.saveDocument).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    write.resolve();
    await flush();
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    vi.advanceTimersByTime(1000);
    await flush();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().value).toBe('idle');
    expect(canvas.clear).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it.each(
    BACKENDS.flatMap((backend) => [
      { backend, state: 'resumingPaused' as const },
      { backend, state: 'resumingFresh' as const },
    ]),
  )('closes the note while the pen is being restored: $state on $backend', async (row) => {
    drawingCanvas.penBackend = row.backend;
    const navigate = vi.fn();
    const { actor } = await startNote('saf://existing', navigate);
    vi.useFakeTimers();
    actor.send({ type: 'APP_BACKGROUND' });
    await flush();
    const restore = deferred<void>();
    if (row.state === 'resumingFresh') {
      canvas.loadStrokes.mockReturnValueOnce(restore.promise);
      actor.send({ type: 'CANVAS_READY' });
    } else {
      canvas.resumeDrawing.mockReturnValueOnce(restore.promise);
    }
    actor.send({ type: 'APP_FOREGROUND' });
    await flush();
    expect(actor.getSnapshot().value).toEqual({ editing: row.state });
    stroke(actor);
    actor.send({ type: 'CLOSE_NOTE' });
    restore.resolve();
    await vi.advanceTimersByTimeAsync(3000);
    expect(storage.saveDocument).toHaveBeenLastCalledWith(
      'saf://existing',
      '<svg strokes="2"></svg>',
    );
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(actor.getSnapshot().value).toBe('idle');
  });

  describe('leaving the app while a note is being opened', () => {
    it.each(['fails', 'works'] as const)(
      'leaves the pen off until the return when the start %s',
      async (outcome) => {
        const started = deferred<void>();
        canvas.startDrawing.mockReturnValueOnce(started.promise);
        const { actor } = await startNote('saf://existing');
        vi.useFakeTimers();
        expect(actor.getSnapshot().value).toBe('restoring');
        canvas.startDrawing.mockClear();
        canvas.pauseDrawing.mockClear();
        actor.send({ type: 'APP_BACKGROUND' });
        if (outcome === 'fails') started.reject(new Error('native'));
        else started.resolve();
        await flush();
        await vi.advanceTimersByTimeAsync(1000);
        expect(canvas.startDrawing).not.toHaveBeenCalled();
        expect(canvas.pauseDrawing).toHaveBeenCalledTimes(1);
        expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
        canvas.loadStrokes.mockClear();
        actor.send({ type: 'APP_FOREGROUND' });
        await flush();
        expect(canvas.loadStrokes).toHaveBeenCalledTimes(1);
        expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
        expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
      },
    );

    it('does not start the pen when the strokes are still being drawn', async () => {
      const loaded = deferred<void>();
      canvas.loadStrokes.mockReturnValueOnce(loaded.promise);
      const { actor } = await startNote('saf://existing');
      expect(actor.getSnapshot().value).toBe('restoring');
      actor.send({ type: 'APP_BACKGROUND' });
      loaded.resolve();
      await flush();
      expect(canvas.startDrawing).not.toHaveBeenCalled();
      expect(actor.getSnapshot().value).toEqual({ editing: { backgrounded: 'surfaceAlive' } });
    });

    it('does not start the pen when the file is still being read', async () => {
      const file = deferred<string>();
      storage.loadDocument.mockReturnValueOnce(file.promise);
      const { actor } = await startNote('saf://existing');
      actor.send({ type: 'APP_BACKGROUND' });
      file.resolve('<svg>existing</svg>');
      await flush();
      await flush();
      expect(canvas.startDrawing).not.toHaveBeenCalled();
      actor.send({ type: 'APP_FOREGROUND' });
      await flush();
      expect(canvas.loadStrokes.mock.lastCall as unknown as [unknown[]]).toEqual([
        [expect.anything()],
      ]);
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
    });

    it('starts the pen once when the app is back before the file is read', async () => {
      const file = deferred<string>();
      storage.loadDocument.mockReturnValueOnce(file.promise);
      const { actor } = await startNote('saf://existing');
      actor.send({ type: 'APP_BACKGROUND' });
      actor.send({ type: 'APP_FOREGROUND' });
      file.resolve('<svg>existing</svg>');
      await flush();
      await flush();
      expect(canvas.startDrawing).toHaveBeenCalledTimes(1);
      expect(actor.getSnapshot().value).toEqual({ editing: 'clean' });
      expect(actor.getSnapshot().context.foregroundRestoreNeeded).toBe(false);
    });
  });
});
