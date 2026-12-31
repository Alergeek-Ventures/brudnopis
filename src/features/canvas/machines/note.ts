import type { DrawingCanvasRef, NativeStrokeData } from 'drawing-canvas';
import { penBackend, refreshScreen } from 'drawing-canvas';
import type { MutableRefObject } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { type ActorRefFrom, and, assign, fromCallback, fromPromise, not, setup } from 'xstate';
import { createDocument, loadDocument, saveDocument } from '@/features/storage/utilities/storage';
import type { BackgroundPattern, Stroke, StrokeStyle } from '@/features/svg/types';
import { decodePoints, encodePoints } from '@/features/svg/utilities/points';
import {
  type PackedStroke,
  readPackedDocument,
  unpackStrokes,
} from '@/features/svg/utilities/svg-parser';
import { serializeSvgDocument } from '@/features/svg/utilities/svg-serializer';

// ── Constants ──────────────────────────────────────────────────

const SAVE_DEBOUNCE_MS = 1000;

// ── Types ──────────────────────────────────────────────────────

type NoteMachineContext = {
  /** SAF URI of the document. Null until the first save for new notes. */
  fileUri: string | null;
  /** SAF URI of the folder (used to create the file on first save). */
  folderUri: string | null;
  width: number;
  height: number;
  backgroundPattern: BackgroundPattern;
  strokesRef: MutableRefObject<Stroke[]>;
  canvasRef: MutableRefObject<DrawingCanvasRef | null>;
  /** Strokes from the SVG, held between loading and restoring states. */
  loadedStrokes: PackedStroke[];
  /** Monotonically increasing generation of accepted edits. */
  revision: number;
  /** Snapshot and generation currently being written. */
  writeStrokes: Stroke[];
  writeRevision: number;
  savedRevision: number;
  pendingIntent: 'close' | 'new-note' | null;
  intentPauseNeeded: boolean;
  /** The one pause started for the current background/intent transition. */
  pausePromise: Promise<boolean> | null;
  currentBackgrounded: boolean;
  foregroundRestoreNeeded: boolean;
  surfaceRecreated: boolean;
};

// ── Actors (async operations) ──────────────────────────────────

const loadDoc = fromPromise(async ({ input }: { input: { fileUri: string | null } }) => {
  if (!input.fileUri) return readPackedDocument('');
  return readPackedDocument(await loadDocument(input.fileUri));
});

/**
 * Show the strokes of the file on the native canvas and start raw drawing.
 *
 * Guaranteed sequence:
 * 1. loadStrokes — renders saved strokes to the offscreen bitmap and blits
 *    to the SurfaceView. Screen is NOT frozen yet, so the e-ink panel
 *    physically displays the strokes.
 * 2. startDrawing — opens Onyx SDK raw drawing mode, freezing the screen
 *    for normal Android rendering but enabling low-latency stylus input.
 *
 * strokesRef gets the strokes at once, before anything is awaited, so nothing can save the note
 * without them. Decoding them takes long for a large note, and the native side draws meanwhile.
 */
const restoreAndStart = fromPromise(
  async ({
    input,
    signal,
  }: {
    input: {
      canvasRef: MutableRefObject<DrawingCanvasRef | null>;
      strokesRef: MutableRefObject<Stroke[]>;
      strokes: PackedStroke[];
    };
    signal: AbortSignal;
  }) => {
    const canvas = input.canvasRef.current;
    const shown = input.strokes.length > 0 ? canvas?.loadStrokes(input.strokes) : undefined;
    input.strokesRef.current = unpackStrokes(input.strokes);
    if (!canvas) throw new Error('Canvas ref is null during restore');
    await shown;

    // The app was left meanwhile.
    if (signal.aborted) return;
    await canvas.startDrawing();
  },
);

const allocateDocument = fromPromise(
  async ({ input }: { input: { folderUri: string | null } }): Promise<{ fileUri: string }> => {
    if (!input.folderUri) throw new Error('folderUri is required to create a new document');
    console.debug('[note:allocateDocument] allocating document');
    const { uri } = await createDocument(input.folderUri);
    return { fileUri: uri };
  },
);

type SaveInput = {
  fileUri: string;
  strokes: Stroke[];
  width: number;
  height: number;
  backgroundPattern: BackgroundPattern;
};

/** Writes the note and resolves with what is now in the file. */
export async function saveNote(input: SaveInput): Promise<{ fileUri: string; svg: string }> {
  console.debug(`[note:saveSnapshot] strokes=${input.strokes.length}`);
  const svg = serializeSvgDocument(
    input.strokes,
    input.width,
    input.height,
    input.backgroundPattern,
  );
  await saveDocument(input.fileUri, svg);
  return { fileUri: input.fileUri, svg };
}

const saveSnapshot = fromPromise(({ input }: { input: SaveInput }) => saveNote(input));

const resetCanvas = fromPromise(
  async ({
    input,
    signal,
  }: {
    input: { canvasRef: MutableRefObject<DrawingCanvasRef | null> };
    signal: AbortSignal;
  }) => {
    const canvas = input.canvasRef.current;
    if (!canvas) throw new Error('Canvas ref is null during reset');
    if (signal.aborted) throw new Error('Reset canceled');
    await canvas.pauseDrawing();
    if (signal.aborted) throw new Error('Reset canceled');
    const currentCanvas = input.canvasRef.current;
    if (!currentCanvas) throw new Error('Canvas ref is null during reset clear');
    await currentCanvas.clear();
  },
);

/** Resolves to true when no stroke or erase can still arrive (see pauseDrawing). */
const pauseForIntent = fromPromise(
  async ({
    input,
  }: {
    input: {
      canvasRef: MutableRefObject<DrawingCanvasRef | null>;
      pausePromise: Promise<boolean> | null;
    };
  }) => {
    if (input.pausePromise) return input.pausePromise;
    const canvas = input.canvasRef.current;
    if (!canvas) throw new Error('Canvas ref is null while pausing for intent');
    return canvas.pauseDrawing();
  },
);

const resumeAfterReset = fromPromise(
  async ({
    input,
    signal,
  }: {
    input: { canvasRef: MutableRefObject<DrawingCanvasRef | null>; surfaceRecreated: boolean };
    signal: AbortSignal;
  }) => {
    const canvas = input.canvasRef.current;
    if (!canvas) throw new Error('Canvas ref is null while restoring reset');
    if (signal.aborted) throw new Error('Restore canceled');
    const currentCanvas = input.canvasRef.current;
    if (!currentCanvas) throw new Error('Canvas ref is null while restoring reset');
    if (input.surfaceRecreated) await currentCanvas.startDrawing();
    else await currentCanvas.resumeDrawing();
  },
);

/**
 * Trigger a full e-ink refresh to clear ghosting from the drawing session.
 *
 * Raw drawing is already stopped by the `stopDrawing` entry action on
 * `stopping`, so we only need the GC waveform refresh here.
 *
 * Not on the Wave ROM: it refreshes the panel itself when the window changes
 * to the document list, so this would be a second flash.
 */
const einkRefresh = fromPromise(async () => {
  if (penBackend === 'wave') return;
  console.debug('[note:einkRefresh] refreshing screen');
  await refreshScreen();
  console.debug('[note:einkRefresh] refreshScreen complete');
});

/**
 * Restore canvas after returning from background.
 *
 * Two paths based on whether the SurfaceView surface was destroyed:
 * - Surface survived (e.g. notification shade): bitmap is intact, so we
 *   skip the expensive loadStrokes redraw. A pauseDrawing + resumeDrawing
 *   toggle kicks the Onyx SDK back to life (same mechanism as toolbar
 *   expand/collapse). This eliminates the visible flash.
 * - Surface recreated (e.g. full app switch): the view draws the strokes it
 *   kept, and we open raw drawing from scratch with startDrawing (fresh
 *   OnyxHelper). We load strokesRef first only if the view lacks strokes.
 */
const restoreCanvas = fromPromise(
  async ({
    input,
    signal,
  }: {
    input: {
      canvasRef: MutableRefObject<DrawingCanvasRef | null>;
      strokes: Stroke[];
      surfaceRecreated: boolean;
    };
    signal: AbortSignal;
  }) => {
    const canvas = input.canvasRef.current;
    if (!canvas) throw new Error('Canvas ref null during restore');

    console.debug(
      `[note:restoreCanvas] strokes=${input.strokes.length} surfaceRecreated=${input.surfaceRecreated}`,
    );

    if (input.surfaceRecreated) {
      // The surface was destroyed and recreated. The view has already drawn the
      // strokes it kept, so the pen can start at once. Only a view that does not
      // hold the same strokes (such as a new one) needs a load, which is slow.
      const keptCount = await canvas.getStrokeCount();
      if (signal.aborted) return;
      if (keptCount !== input.strokes.length) {
        const nativeStrokes: NativeStrokeData[] = input.strokes.map((s) => ({
          points: encodePoints(s.points),
          color: s.color,
          width: s.width,
          ...(s.style && { style: s.style }),
        }));
        await canvas.loadStrokes(nativeStrokes);
        // Replaced meanwhile: the pen now belongs to what came after.
        if (signal.aborted) return;
      }
      await canvas.startDrawing();
    } else {
      // Surface survived (e.g. notification shade) — the bitmap is intact.
      // Toggle raw drawing off/on to restore the Onyx SDK input pipeline.
      // Same mechanism as toolbar expand/collapse, which is known to work.
      await canvas.pauseDrawing();
      if (signal.aborted) return;
      await canvas.resumeDrawing();
    }
  },
);

/**
 * Subscribe to React Native AppState changes and forward them as machine events.
 *
 * On Android, pulling down the notification shade triggers 'inactive' (not
 * 'background'), so both are treated as interruptions that require a
 * pause + restore cycle.
 *
 * Invoked at the root level — the subscription is active for the machine's
 * entire lifetime. States that don't handle APP_BACKGROUND / APP_FOREGROUND
 * silently ignore them.
 */
const appStateListener = fromCallback(({ sendBack }) => {
  // 'change' fires for full app switches (background/active) and on iOS for
  // inactive transitions. On Boox Android devices the notification shade does
  // NOT trigger 'change' — only 'blur'/'focus' fire.
  const changeSub = AppState.addEventListener('change', (state: AppStateStatus) => {
    if (state === 'background' || state === 'inactive') {
      sendBack({ type: 'APP_BACKGROUND' });
    } else if (state === 'active') {
      sendBack({ type: 'APP_FOREGROUND' });
    }
  });

  // Android-only: 'blur'/'focus' fire when the window loses/gains focus,
  // which includes the notification shade, permission dialogs, and split-
  // screen. These complement 'change' for cases it misses. Duplicate events
  // are harmless — the XState machine silently drops events that have no
  // transition in the current state.
  const blurSub = AppState.addEventListener('blur', () => {
    sendBack({ type: 'APP_BACKGROUND' });
  });
  const focusSub = AppState.addEventListener('focus', () => {
    sendBack({ type: 'APP_FOREGROUND' });
  });

  return () => {
    changeSub.remove();
    blurSub.remove();
    focusSub.remove();
  };
});

// ── Machine ────────────────────────────────────────────────────

export const noteMachine = setup({
  types: {
    context: {} as NoteMachineContext,
    events: {} as
      | {
          type: 'OPEN_NOTE';
          fileUri: string | null;
          folderUri: string | null;
          width: number;
          height: number;
          backgroundPattern: BackgroundPattern;
          strokesRef: MutableRefObject<Stroke[]>;
          canvasRef: MutableRefObject<DrawingCanvasRef | null>;
        }
      | { type: 'STROKE_END'; points: string; color: string; width: number; style?: StrokeStyle }
      | { type: 'ERASE_END'; indices: number[] }
      | { type: 'CANVAS_READY' }
      | { type: 'CLOSE_NOTE' }
      | { type: 'NEW_NOTE' }
      | { type: 'TOOLBAR_EXPANDED' }
      | { type: 'TOOLBAR_COLLAPSED' }
      | { type: 'APP_BACKGROUND' }
      | { type: 'APP_FOREGROUND' },
  },
  actors: {
    appStateListener,
    loadDoc,
    restoreAndStart,
    restoreCanvas,
    allocateDocument,
    saveSnapshot,
    resetCanvas,
    pauseForIntent,
    resumeAfterReset,
    einkRefresh,
    /** Provided at runtime: refetch document list then navigate back. */
    refetchAndNavigate: fromPromise(async () => {}),
  },
  guards: {
    isCurrentlyBackgrounded: ({ context }) => context.currentBackgrounded,
    needsForegroundRestore: ({ context }) => context.foregroundRestoreNeeded,
    isSurfaceRecreated: ({ context }) => context.surfaceRecreated,
    hasNewerRevision: ({ context }) => context.revision > context.writeRevision,
    hasUnsavedChanges: ({ context }) =>
      context.revision > context.savedRevision &&
      (context.fileUri !== null || context.strokesRef.current.length > 0),
    isPendingClose: ({ context }) => context.pendingIntent === 'close',
    /** An autosave leaves the pen as it is. Any other save has paused it, or is followed by a restore. */
    isAutosave: ({ context }) =>
      context.pendingIntent === null &&
      !context.currentBackgrounded &&
      !context.foregroundRestoreNeeded &&
      !context.surfaceRecreated,
    isBlankUnsaved: ({ context }) =>
      context.fileUri === null && context.strokesRef.current.length === 0,
  },
  actions: {
    assignOpenNote: assign({
      fileUri: ({ event }) => (event.type === 'OPEN_NOTE' ? event.fileUri : null),
      folderUri: ({ event }) => (event.type === 'OPEN_NOTE' ? event.folderUri : null),
      width: ({ event }) => (event.type === 'OPEN_NOTE' ? event.width : 0),
      height: ({ event }) => (event.type === 'OPEN_NOTE' ? event.height : 0),
      backgroundPattern: ({ event }) =>
        event.type === 'OPEN_NOTE' ? event.backgroundPattern : ('dotted' as BackgroundPattern),
      strokesRef: ({ context, event }) =>
        event.type === 'OPEN_NOTE' ? event.strokesRef : context.strokesRef,
      canvasRef: ({ context, event }) =>
        event.type === 'OPEN_NOTE' ? event.canvasRef : context.canvasRef,
      loadedStrokes: () => [],
      revision: () => 0,
      writeStrokes: () => [],
      writeRevision: () => 0,
      savedRevision: () => 0,
      pendingIntent: () => null,
      intentPauseNeeded: () => false,
      pausePromise: () => null,
      currentBackgrounded: () => false,
      foregroundRestoreNeeded: () => false,
      surfaceRecreated: () => false,
    }),
    /** Provided at runtime: the app was left, and the note is saved unless its save failed. */
    noteLeft: () => {},
    takeLoadedStrokes: ({ context }) => {
      context.strokesRef.current = unpackStrokes(context.loadedStrokes);
    },
    recordStroke: assign(({ context, event }) => {
      if (event.type !== 'STROKE_END') return {};
      const points = decodePoints(event.points);
      if (points.length === 0) return {};
      context.strokesRef.current.push({
        points,
        color: event.color,
        width: event.width,
        ...(event.style && event.style !== 'pencil' && { style: event.style }),
      });
      return {
        revision: context.revision + 1,
        ...(context.pendingIntent !== null && { intentPauseNeeded: true }),
      };
    }),
    recordErase: assign(({ context, event }) => {
      if (event.type !== 'ERASE_END') return {};
      const indices = new Set(event.indices);
      const before = context.strokesRef.current.length;
      const next = context.strokesRef.current.filter((_, index) => !indices.has(index));
      const removed = before !== next.length;
      if (removed) context.strokesRef.current = next;
      return {
        ...(removed && { revision: context.revision + 1 }),
        ...(removed && context.pendingIntent !== null && { intentPauseNeeded: true }),
      };
    }),
    pauseDrawing: ({ context }) => {
      context.canvasRef.current?.pauseDrawing();
    },
    resumeDrawing: ({ context }) => {
      context.canvasRef.current?.resumeDrawing();
    },
    // Permanently close raw drawing and unfreeze the e-ink screen so
    // React Native UI updates (e.g. "Saving…" overlay) become visible.
    stopDrawing: ({ context }) => {
      console.debug('[note:stopDrawing] unfreezing screen for close overlay');
      context.canvasRef.current?.stopDrawing();
    },
    assignSnapshot: assign({
      writeStrokes: ({ context }) =>
        context.strokesRef.current.map((stroke) => ({
          ...stroke,
          points: stroke.points.map((point) => ({ ...point })),
        })),
      writeRevision: ({ context }) => context.revision,
    }),
    markSaved: assign({ savedRevision: ({ context }) => context.writeRevision }),
    requestClose: assign({
      pendingIntent: () => 'close' as const,
      intentPauseNeeded: () => true,
    }),
    requestNewNote: assign({
      pendingIntent: ({ context }) => context.pendingIntent ?? ('new-note' as const),
      intentPauseNeeded: () => true,
    }),
    clearPendingIntent: assign({ pendingIntent: () => null, intentPauseNeeded: () => false }),
    clearIntentPause: assign({ intentPauseNeeded: () => false }),
    startPause: assign(({ context }) => {
      if (context.pausePromise) return {};
      const canvas = context.canvasRef.current;
      if (!canvas) return {};
      const pausePromise = canvas.pauseDrawing();
      // The actor awaits this exact promise later. Consume rejection here too,
      // so a long-running write cannot turn a failed native pause into an
      // unhandled rejection before the actor reaches `pausing`.
      void pausePromise.catch(() => undefined);
      return { pausePromise };
    }),
    clearPausePromise: assign({ pausePromise: () => null }),
    saveFailure: ({ context, event }) => {
      console.error('[note:persistence] save failed; retaining allocated URI', event);
      // After a trip to the background the next state restores the pen, and a new surface must
      // be redrawn before that.
      const isRestored = context.foregroundRestoreNeeded || context.surfaceRecreated;
      if (!context.currentBackgrounded && !isRestored && context.pendingIntent !== null) {
        context.canvasRef.current?.resumeDrawing();
      }
    },
    clearResetStrokes: ({ context }) => {
      context.strokesRef.current = [];
    },
    resetContext: assign({
      fileUri: () => null,
      loadedStrokes: () => [],
      revision: () => 0,
      writeStrokes: () => [],
      writeRevision: () => 0,
      savedRevision: () => 0,
      pendingIntent: () => null,
      intentPauseNeeded: () => false,
      pausePromise: () => null,
    }),
    markBackground: assign({ currentBackgrounded: () => true }),
    markBackgroundAndNeedPause: assign({
      currentBackgrounded: () => true,
      intentPauseNeeded: () => true,
    }),
    markForeground: assign({
      currentBackgrounded: () => false,
      foregroundRestoreNeeded: () => true,
    }),
    markSurfaceRecreated: assign({ surfaceRecreated: () => true }),
    clearRestoreFlags: assign(() => ({
      foregroundRestoreNeeded: false,
      surfaceRecreated: false,
      // The pen is on again, so a pause left from the background is over. Kept,
      // it would stand in for the pause of the next close.
      pausePromise: null,
      intentPauseNeeded: false,
    })),
    resetFailure: ({ context, event }) => {
      console.error('[note:reset] reset failed; retaining current note', event);
      if (!context.currentBackgrounded) {
        context.canvasRef.current?.resumeDrawing();
      }
    },
  },
}).createMachine({
  id: 'note',

  invoke: {
    src: 'appStateListener',
  },

  // Placeholder context — overwritten by OPEN_NOTE's assignOpenNote action
  // before the machine leaves idle. Refs are initialized lazily; the idle
  // state never reads them.
  context: () => ({
    fileUri: null,
    folderUri: null,
    width: 0,
    height: 0,
    backgroundPattern: 'dotted' as BackgroundPattern,
    // biome-ignore lint/suspicious/noExplicitAny: placeholder ref, never read in idle state
    strokesRef: { current: [] } as any,
    // biome-ignore lint/suspicious/noExplicitAny: placeholder ref, never read in idle state
    canvasRef: { current: null } as any,
    loadedStrokes: [],
    revision: 0,
    writeStrokes: [],
    writeRevision: 0,
    savedRevision: 0,
    pendingIntent: null,
    intentPauseNeeded: false,
    pausePromise: null,
    currentBackgrounded: false,
    foregroundRestoreNeeded: false,
    surfaceRecreated: false,
  }),

  initial: 'idle',

  states: {
    idle: {
      on: {
        OPEN_NOTE: {
          target: 'loading',
          actions: 'assignOpenNote',
        },
      },
    },

    // Phase 1: Load the SVG file and wait for the native canvas surface.
    // Parallel state — both regions must reach their final states before
    // the machine proceeds to `restoring`. This eliminates the `canvasReady`
    // context flag: the state graph itself encodes readiness.
    loading: {
      type: 'parallel',
      states: {
        svg: {
          initial: 'parsing',
          states: {
            parsing: {
              invoke: {
                src: 'loadDoc',
                input: ({ context }) => ({ fileUri: context.fileUri }),
                onDone: {
                  target: 'done',
                  actions: assign({ loadedStrokes: ({ event }) => event.output.strokes }),
                },
                onError: {
                  target: '#note.error',
                },
              },
            },
            done: {
              type: 'final',
            },
          },
        },
        canvas: {
          initial: 'waiting',
          states: {
            waiting: {
              on: {
                CANVAS_READY: {
                  target: 'ready',
                },
              },
            },
            ready: {
              type: 'final',
            },
          },
        },
      },
      onDone: [
        {
          // Draw the note and start the pen on the return.
          guard: 'isCurrentlyBackgrounded',
          target: '#note.editing.backgrounded',
          actions: ['takeLoadedStrokes', 'markSurfaceRecreated'],
        },
        { target: 'restoring' },
      ],
      on: {
        APP_BACKGROUND: { actions: 'markBackground' },
        APP_FOREGROUND: { actions: 'markForeground' },
      },
    },

    // Phase 2: Render loaded strokes to the native bitmap (visible on
    // e-ink because raw drawing is not active yet), then open raw drawing.
    // Full e-ink refresh on entry clears ghosting from the document list.
    restoring: {
      entry: () => {
        refreshScreen();
      },
      invoke: {
        src: 'restoreAndStart',
        input: ({ context }) => ({
          canvasRef: context.canvasRef,
          strokesRef: context.strokesRef,
          strokes: context.loadedStrokes,
        }),
        onDone: [
          { guard: 'hasUnsavedChanges', target: 'editing.dirty', actions: 'clearRestoreFlags' },
          { target: 'editing', actions: 'clearRestoreFlags' },
        ],
        onError: [
          {
            // The pen was on after all. A retry would start from the file again, without the stroke.
            guard: 'hasUnsavedChanges',
            target: 'editing.resumingFresh',
            actions: 'markSurfaceRecreated',
          },
          {
            // Canvas ref was null despite CANVAS_READY having fired — the
            // surface may have been transiently destroyed. Wait for a new
            // CANVAS_READY and retry instead of dead-ending in error.
            target: 'waitingForCanvasRetry',
          },
        ],
      },
      on: {
        // The pen may be on already while the end of the restore is on its way here.
        STROKE_END: { actions: 'recordStroke' },
        ERASE_END: { actions: 'recordErase' },
        // The pen has not been started, or is paused here. The return starts it.
        APP_BACKGROUND: {
          target: '#note.saving.pausing',
          actions: ['markSurfaceRecreated', 'markBackgroundAndNeedPause', 'startPause'],
        },
      },
    },

    // Recovery state: restoring failed (canvas ref null). Wait for the
    // native surface to signal readiness again, then retry restoring.
    waitingForCanvasRetry: {
      on: {
        CANVAS_READY: {
          target: 'restoring',
        },
      },
    },

    editing: {
      initial: 'clean',

      // Toolbar expand/collapse pauses/resumes raw drawing so that
      // overlay views (color pickers, width selectors) receive touch
      // events while the toolbar is open. Handled at the editing level
      // so both clean and dirty sub-states respond.
      on: {
        TOOLBAR_EXPANDED: {
          actions: 'pauseDrawing',
        },
        TOOLBAR_COLLAPSED: {
          actions: 'resumeDrawing',
        },
        // Allow re-opening a different note (stops current drawing session,
        // starts fresh). Same UX as the old lifecycle machine's OPEN_NOTE
        // re-entry while in editing.
        OPEN_NOTE: {
          target: 'loading',
          actions: 'assignOpenNote',
        },
        // The surface can come back after the app did. It is blank then, and
        // its pen helper has not been started.
        CANVAS_READY: {
          guard: not('isCurrentlyBackgrounded'),
          target: '.resumingFresh',
          actions: 'markSurfaceRecreated',
        },
      },

      states: {
        clean: {
          on: {
            STROKE_END: {
              target: 'dirty',
              actions: 'recordStroke',
            },
            ERASE_END: {
              target: 'dirty',
              actions: 'recordErase',
            },
            CLOSE_NOTE: {
              target: '#note.saving',
              actions: 'requestClose',
            },
            NEW_NOTE: { target: '#note.saving', actions: 'requestNewNote' },
            APP_BACKGROUND: {
              target: '#note.saving.pausing',
              actions: ['markBackgroundAndNeedPause', 'startPause'],
            },
          },
        },

        dirty: {
          on: {
            STROKE_END: {
              target: 'dirty',
              reenter: true,
              actions: 'recordStroke',
            },
            ERASE_END: {
              target: 'dirty',
              reenter: true,
              actions: 'recordErase',
            },
            CLOSE_NOTE: {
              target: '#note.saving',
              actions: ['requestClose'],
            },
            NEW_NOTE: {
              target: '#note.saving',
              actions: ['requestNewNote'],
            },
            APP_BACKGROUND: {
              target: '#note.saving.pausing',
              actions: ['markBackgroundAndNeedPause', 'startPause'],
            },
          },
          after: {
            [SAVE_DEBOUNCE_MS]: {
              target: '#note.saving',
            },
          },
          always: {
            guard: 'isBlankUnsaved',
            target: 'clean',
          },
        },

        // App went to background. Raw drawing is paused — OnyxHelper
        // stays alive but the SDK no longer captures stylus input.
        // Compound state tracks whether the SurfaceView surface was
        // destroyed and recreated (CANVAS_READY while backgrounded).
        backgrounded: {
          entry: 'noteLeft',
          initial: 'surfaceAlive',
          states: {
            surfaceAlive: {
              on: {
                CANVAS_READY: {
                  target: 'surfaceRecreated',
                  actions: 'markSurfaceRecreated',
                },
              },
            },
            surfaceRecreated: {},
          },
          on: {
            STROKE_END: {
              target: '#note.saving.deciding',
              actions: 'recordStroke',
            },
            ERASE_END: {
              target: '#note.saving.deciding',
              actions: 'recordErase',
            },
            // From the home screen, before the app is back. The page is cleared before it shows again.
            NEW_NOTE: [
              {
                // An earlier save failed. If this one does too, the note stays.
                guard: 'hasUnsavedChanges',
                target: '#note.saving',
                actions: 'requestNewNote',
              },
              { target: '#note.reset.running' },
            ],
            APP_FOREGROUND: [
              {
                guard: ({ context }) => context.pendingIntent !== null && context.intentPauseNeeded,
                target: '#note.saving.pausing',
                actions: 'markForeground',
              },
              {
                guard: 'isPendingClose',
                target: '#note.stopping',
                actions: 'markForeground',
              },
              {
                // Surface was destroyed and recreated — need startDrawing
                // (fresh OnyxHelper) instead of resumeDrawing.
                guard: ({ context }) => context.pendingIntent === 'new-note',
                target: '#note.reset.running',
                actions: 'markForeground',
              },
              {
                guard: 'isSurfaceRecreated',
                target: 'resumingFresh',
                actions: 'markForeground',
              },
              {
                target: 'resumingPaused',
                actions: 'markForeground',
              },
            ],
          },
        },

        // Redraw bitmap from strokesRef and open raw drawing from scratch.
        // Used when the SurfaceView surface was destroyed and recreated
        // while backgrounded (fresh OnyxHelper, needs startDrawing).
        resumingFresh: {
          invoke: {
            src: 'restoreCanvas',
            input: ({ context }) => ({
              canvasRef: context.canvasRef,
              strokes: context.strokesRef.current,
              surfaceRecreated: true,
            }),
            onDone: [
              {
                // Nothing saves in `backgrounded`, and a late stroke may be new.
                guard: and(['isCurrentlyBackgrounded', 'hasUnsavedChanges']),
                target: '#note.saving.pausing',
              },
              {
                guard: 'isCurrentlyBackgrounded',
                target: 'backgrounded',
                actions: ['pauseDrawing'],
              },
              { guard: 'hasUnsavedChanges', target: 'dirty', actions: 'clearRestoreFlags' },
              { target: 'clean', actions: 'clearRestoreFlags' },
            ],
            onError: [
              {
                // Nothing saves in `backgrounded`, and a late stroke may be new.
                guard: and(['isCurrentlyBackgrounded', 'hasUnsavedChanges']),
                target: '#note.saving.pausing',
              },
              {
                guard: 'isCurrentlyBackgrounded',
                target: 'backgrounded',
                actions: ['pauseDrawing'],
              },
              { guard: 'hasUnsavedChanges', target: 'dirty', actions: 'clearRestoreFlags' },
              { target: 'clean', actions: 'clearRestoreFlags' },
            ],
          },
          on: {
            APP_BACKGROUND: { actions: 'markBackground' },
            APP_FOREGROUND: { actions: 'markForeground' },
            CLOSE_NOTE: { target: '#note.saving', actions: 'requestClose' },
            NEW_NOTE: { target: '#note.saving', actions: 'requestNewNote' },
            // Cut off by the pause and late. The redraw may have started
            // without it, so start over.
            STROKE_END: {
              target: 'resumingFresh',
              reenter: true,
              actions: 'recordStroke',
            },
            ERASE_END: {
              target: 'resumingFresh',
              reenter: true,
              actions: 'recordErase',
            },
            // Surface destroyed again during restore — restart with the
            // fresh surface (re-enter restarts the invoke).
            CANVAS_READY: {
              target: 'resumingFresh',
              reenter: true,
              actions: 'markSurfaceRecreated',
            },
          },
        },

        // Redraw bitmap from strokesRef and resume paused raw drawing.
        // Used when the SurfaceView surface survived backgrounding
        // (OnyxHelper still alive, needs resumeDrawing).
        resumingPaused: {
          invoke: {
            src: 'restoreCanvas',
            input: ({ context }) => ({
              canvasRef: context.canvasRef,
              strokes: context.strokesRef.current,
              surfaceRecreated: false,
            }),
            onDone: [
              {
                // Nothing saves in `backgrounded`, and a late stroke may be new.
                guard: and(['isCurrentlyBackgrounded', 'hasUnsavedChanges']),
                target: '#note.saving.pausing',
              },
              {
                guard: 'isCurrentlyBackgrounded',
                target: 'backgrounded',
                actions: ['pauseDrawing'],
              },
              { guard: 'hasUnsavedChanges', target: 'dirty', actions: 'clearRestoreFlags' },
              { target: 'clean', actions: 'clearRestoreFlags' },
            ],
            onError: [
              {
                // Nothing saves in `backgrounded`, and a late stroke may be new.
                guard: and(['isCurrentlyBackgrounded', 'hasUnsavedChanges']),
                target: '#note.saving.pausing',
              },
              {
                guard: 'isCurrentlyBackgrounded',
                target: 'backgrounded',
                actions: ['pauseDrawing'],
              },
              { guard: 'hasUnsavedChanges', target: 'dirty', actions: 'clearRestoreFlags' },
              { target: 'clean', actions: 'clearRestoreFlags' },
            ],
          },
          on: {
            APP_BACKGROUND: { actions: 'markBackground' },
            APP_FOREGROUND: { actions: 'markForeground' },
            CLOSE_NOTE: { target: '#note.saving', actions: 'requestClose' },
            NEW_NOTE: { target: '#note.saving', actions: 'requestNewNote' },
            STROKE_END: { actions: 'recordStroke' },
            ERASE_END: { actions: 'recordErase' },
            // Surface was destroyed during resume — the paused OnyxHelper
            // is stale. Transition to resumingFresh (restarts the invoke
            // with startDrawing path).
            CANVAS_READY: {
              target: 'resumingFresh',
              actions: 'markSurfaceRecreated',
            },
          },
        },
      },
    },

    // Compound state: tracks whether APP_BACKGROUND arrived during save.
    // The invoke lives on the parent so it runs regardless of child state.
    // Child state determines the onDone/onError target via stateIn guard.
    saving: {
      initial: 'preparing',
      states: {
        preparing: {
          always: [
            { guard: ({ context }) => context.pendingIntent !== null, target: 'pausing' },
            { guard: 'hasUnsavedChanges', target: 'allocatingOrWriting' },
            { target: '#note.editing.clean' },
          ],
        },
        pausing: {
          invoke: {
            src: 'pauseForIntent',
            input: ({ context }) => ({
              canvasRef: context.canvasRef,
              pausePromise: context.pausePromise,
            }),
            onDone: [
              {
                guard: ({ context }) =>
                  !context.currentBackgrounded && context.pendingIntent === null,
                target: 'deciding',
                actions: ['clearIntentPause', 'clearPausePromise'],
              },
              {
                // Timers stand still in the background, so do not settle. The stroke that the
                // pause cut may come after this: `backgrounded` and `writing` both save it.
                guard: 'isCurrentlyBackgrounded',
                target: 'deciding',
                actions: ['clearIntentPause', 'clearPausePromise'],
              },
              {
                // Nothing to save and nothing left to arrive: close at once.
                // A pause started for the background may be long over.
                guard: and([
                  ({ context }) => context.pausePromise === null,
                  ({ event }) => event.output,
                  'isPendingClose',
                  not('hasUnsavedChanges'),
                  not('isCurrentlyBackgrounded'),
                ]),
                target: 'deciding',
                actions: ['clearIntentPause', 'clearPausePromise'],
              },
              {
                target: 'settling',
                actions: ['clearIntentPause', 'clearPausePromise'],
              },
            ],
            onError: {
              target: '#note.editing.dirty',
              actions: ['clearPendingIntent', 'clearPausePromise'],
            },
          },
        },
        settling: {
          after: { [SAVE_DEBOUNCE_MS]: 'deciding' },
          on: {
            APP_BACKGROUND: {
              target: 'pausing',
              actions: ['markBackgroundAndNeedPause', 'startPause'],
            },
            STROKE_END: {
              target: 'settling',
              reenter: true,
              actions: 'recordStroke',
            },
            ERASE_END: {
              target: 'settling',
              reenter: true,
              actions: 'recordErase',
            },
          },
        },
        deciding: {
          always: [
            { guard: 'hasUnsavedChanges', target: 'allocatingOrWriting' },
            { guard: 'isCurrentlyBackgrounded', target: '#note.editing.backgrounded' },
            { guard: 'isPendingClose', target: '#note.stopping' },
            {
              guard: ({ context }) => context.pendingIntent === 'new-note',
              target: '#note.reset.running',
            },
            {
              guard: 'isSurfaceRecreated',
              target: '#note.editing.resumingFresh',
            },
            {
              guard: 'needsForegroundRestore',
              target: '#note.editing.resumingPaused',
            },
            { target: '#note.editing.clean' },
          ],
        },
        allocatingOrWriting: {
          always: [
            {
              guard: ({ context }) => context.fileUri !== null,
              target: 'writing',
              actions: 'assignSnapshot',
            },
            { target: 'allocating' },
          ],
        },
        allocating: {
          invoke: {
            src: 'allocateDocument',
            input: ({ context }) => ({ folderUri: context.folderUri }),
            onDone: {
              target: 'writing',
              actions: [assign({ fileUri: ({ event }) => event.output.fileUri }), 'assignSnapshot'],
            },
            onError: [
              {
                guard: 'isCurrentlyBackgrounded',
                target: '#note.editing.backgrounded',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
              {
                guard: 'isSurfaceRecreated',
                target: '#note.editing.resumingFresh',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
              {
                // Back in the foreground before the save failed: the pen is still paused.
                guard: 'needsForegroundRestore',
                target: '#note.editing.resumingPaused',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
              {
                target: '#note.editing.dirty',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
            ],
          },
        },
        writing: {
          invoke: {
            src: 'saveSnapshot',
            input: ({ context }) => ({
              fileUri: context.fileUri as string,
              strokes: context.writeStrokes,
              width: context.width,
              height: context.height,
              backgroundPattern: context.backgroundPattern,
            }),
            onDone: [
              {
                guard: 'hasNewerRevision',
                target: 'writing',
                reenter: true,
                actions: ['markSaved', 'assignSnapshot'],
              },
              {
                guard: ({ context }) => context.intentPauseNeeded,
                target: 'pausing',
                actions: 'markSaved',
              },
              {
                guard: 'isCurrentlyBackgrounded',
                target: '#note.editing.backgrounded',
                actions: 'markSaved',
              },
              { guard: 'isPendingClose', target: '#note.stopping' },
              {
                guard: ({ context }) => context.pendingIntent === 'new-note',
                target: '#note.reset.running',
                actions: 'markSaved',
              },
              {
                guard: ({ context }) => context.surfaceRecreated,
                target: '#note.editing.resumingFresh',
                actions: 'markSaved',
              },
              {
                guard: 'needsForegroundRestore',
                target: '#note.editing.resumingPaused',
                actions: 'markSaved',
              },
              { target: '#note.editing.clean', actions: 'markSaved' },
            ],
            onError: [
              {
                guard: 'isCurrentlyBackgrounded',
                target: '#note.editing.backgrounded',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
              {
                guard: 'isSurfaceRecreated',
                target: '#note.editing.resumingFresh',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
              {
                // Back in the foreground before the save failed: the pen is still paused.
                guard: 'needsForegroundRestore',
                target: '#note.editing.resumingPaused',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
              {
                target: '#note.editing.dirty',
                actions: ['saveFailure', 'clearPendingIntent', 'clearPausePromise'],
              },
            ],
          },
        },
      },
      on: {
        STROKE_END: { actions: 'recordStroke' },
        ERASE_END: { actions: 'recordErase' },
        CLOSE_NOTE: { actions: ['requestClose'] },
        NEW_NOTE: { actions: ['requestNewNote'] },
        // As in `editing`: dropped, a close would leave the pen off after the save.
        TOOLBAR_EXPANDED: { guard: 'isAutosave', actions: 'pauseDrawing' },
        TOOLBAR_COLLAPSED: { guard: 'isAutosave', actions: 'resumeDrawing' },
        APP_BACKGROUND: { actions: ['markBackgroundAndNeedPause', 'startPause'] },
        APP_FOREGROUND: { actions: 'markForeground' },
        CANVAS_READY: { actions: 'markSurfaceRecreated' },
      },
    },

    reset: {
      initial: 'running',
      states: {
        running: {
          invoke: {
            src: 'resetCanvas',
            input: ({ context }) => ({ canvasRef: context.canvasRef }),
            onDone: [
              {
                guard: 'isCurrentlyBackgrounded',
                target: 'waitingToRestore',
                actions: ['resetContext', 'clearResetStrokes'],
              },
              { target: 'restoring', actions: ['resetContext', 'clearResetStrokes'] },
            ],
            onError: [
              {
                guard: 'isCurrentlyBackgrounded',
                target: 'waitingToRetry',
                actions: ['clearPendingIntent', 'clearIntentPause', 'clearPausePromise'],
              },
              {
                target: '#note.editing.clean',
                actions: [
                  'resetFailure',
                  'clearPendingIntent',
                  'clearIntentPause',
                  'clearPausePromise',
                ],
              },
            ],
          },
          on: {
            APP_BACKGROUND: { actions: 'markBackground' },
            APP_FOREGROUND: { actions: 'markForeground' },
            CANVAS_READY: { actions: 'markSurfaceRecreated' },
          },
        },
        waitingToRestore: {
          on: {
            // No longer an empty note: save it and come back as any other note does.
            STROKE_END: {
              target: '#note.saving.deciding',
              actions: 'recordStroke',
            },
            APP_BACKGROUND: { target: 'waitingToRestore', actions: 'markBackground' },
            CANVAS_READY: { actions: 'markSurfaceRecreated' },
            APP_FOREGROUND: { target: 'restoring', actions: 'markForeground' },
          },
        },
        waitingToRetry: {
          on: {
            APP_BACKGROUND: { actions: 'markBackground' },
            CANVAS_READY: { actions: 'markSurfaceRecreated' },
            APP_FOREGROUND: { target: 'running', actions: 'markForeground' },
          },
        },
        restoring: {
          invoke: {
            src: 'resumeAfterReset',
            input: ({ context }) => ({
              canvasRef: context.canvasRef,
              surfaceRecreated: context.surfaceRecreated,
            }),
            onDone: [
              {
                guard: 'isCurrentlyBackgrounded',
                target: 'waitingToRestore',
                actions: 'pauseDrawing',
              },
              { target: '#note.editing.clean', actions: 'clearRestoreFlags' },
            ],
            onError: [
              { guard: 'isCurrentlyBackgrounded', target: 'waitingToRestore' },
              { target: 'restoreFailed', actions: 'clearPendingIntent' },
            ],
          },
          on: {
            APP_BACKGROUND: { actions: 'markBackground' },
            APP_FOREGROUND: { actions: 'markForeground' },
            CANVAS_READY: { target: 'restoring', reenter: true, actions: 'markSurfaceRecreated' },
          },
        },
        restoreFailed: {
          after: { [SAVE_DEBOUNCE_MS]: 'restoring' },
          on: {
            APP_BACKGROUND: { target: 'waitingToRestore', actions: 'markBackground' },
            APP_FOREGROUND: { target: 'restoring', actions: 'markForeground' },
            CANVAS_READY: { target: 'restoring', reenter: true, actions: 'markSurfaceRecreated' },
          },
        },
      },
      on: {
        CLOSE_NOTE: {
          target: '#note.stopping',
          actions: 'clearPendingIntent',
        },
      },
    },

    // Phase 3: Close raw drawing and refresh the e-ink display.
    // Runs AFTER saving so the SVG is on disk, and BEFORE navigation
    // so the screen has settled before the document list appears.
    // Entry stops raw drawing (idempotent) so the "Saving…" overlay
    // is visible on clean-close paths.
    stopping: {
      entry: 'stopDrawing',
      invoke: {
        src: 'einkRefresh',
        onDone: {
          target: 'navigating',
        },
        onError: {
          // Best-effort — don't block exit if refresh fails.
          target: 'navigating',
        },
      },
    },

    // Refetch the document list with fresh SVG content, then navigate
    // back. Runs as a proper state so the user stays on the canvas
    // (bitmap visible) until thumbnails are ready — no stale flash.
    navigating: {
      invoke: {
        src: 'refetchAndNavigate',
        onDone: {
          target: 'idle',
        },
        onError: {
          // Best-effort — return to idle even if refetch fails.
          target: 'idle',
        },
      },
    },

    error: {
      on: {
        // The pen has not been started.
        NEW_NOTE: { target: 'reset', actions: 'markSurfaceRecreated' },
        CLOSE_NOTE: {
          target: 'stopping',
        },
      },
    },
  },
});

export type NoteMachine = typeof noteMachine;
export type NoteMachineActorRef = ActorRefFrom<typeof noteMachine>;
