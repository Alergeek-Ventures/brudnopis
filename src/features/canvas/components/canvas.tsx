import type {
  DrawingCanvasRef,
  EraseEndEvent,
  ExcludeRect,
  ReadyEvent,
  StrokeEndEvent,
} from 'drawing-canvas';
import { DrawingCanvasView as NativeDrawingCanvasView, penBackend } from 'drawing-canvas';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useAtom, useAtomValue } from 'jotai';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  type LayoutChangeEvent,
  PixelRatio,
  Pressable,
  Text,
  View,
} from 'react-native';
import { withUniwind } from 'uniwind';

import { noteMachineAtom } from '@/features/canvas/atoms/note-machine';
import { DEFAULT_PEN_SETTINGS, penSettingsAtom } from '@/features/canvas/atoms/pen-settings';
import { setNewNoteHandler } from '@/features/canvas/utilities/new-note-link';
import { isNoteClosing, showsSaving } from '@/features/canvas/utilities/shows-saving';
import { isStrokeNearToolbar } from '@/features/canvas/utilities/stroke-near-toolbar';
import { toolbarExcludeRects } from '@/features/canvas/utilities/toolbar-exclude-rects';
import type { Stroke, StrokeStyle } from '@/features/svg/types';

import { CANVAS_HEIGHT, CANVAS_WIDTH } from '@/types/canvas';

import { Toolbar, type ToolbarSize } from './toolbar';

// withUniwind auto-mode intercepts any prop whose name ends with "Style" and
// wraps it in a style-merge array, which breaks native string props like
// penType. Manual mode only maps the props we explicitly list; everything
// else (penType, strokeColor, strokeWidth, event handlers, ref) passes through.
const DrawingCanvasView = withUniwind(NativeDrawingCanvasView, {
  style: { fromClassName: 'className' },
});

const BACKGROUND_PATTERN = 'dotted' as const;

export function Canvas() {
  const { fileUri, folderUri } = useLocalSearchParams<{ fileUri?: string; folderUri?: string }>();

  if (!fileUri && !folderUri) {
    return <Redirect href="/" />;
  }

  return <CanvasContent fileUri={fileUri ?? null} folderUri={folderUri ?? null} />;
}

function CanvasContent({
  fileUri,
  folderUri,
}: {
  fileUri: string | null;
  folderUri: string | null;
}) {
  const canvasRef = useRef<DrawingCanvasRef>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const [toolbarSize, setToolbarSize] = useState<ToolbarSize>('pill');
  const [snapshot, send] = useAtom(noteMachineAtom);

  const isClosing = isNoteClosing(snapshot);
  const [wasSavingShown, setWasSavingShown] = useState(false);
  const isSavingShown = showsSaving(snapshot, wasSavingShown);
  if (isSavingShown !== wasSavingShown) setWasSavingShown(isSavingShown);

  // Pen settings — the toolbar owns writes; canvas derives native props.
  const persisted = useAtomValue(penSettingsAtom);
  const {
    activeTool = DEFAULT_PEN_SETTINGS.activeTool,
    lastPenStyle = DEFAULT_PEN_SETTINGS.lastPenStyle,
    penSettings = DEFAULT_PEN_SETTINGS.penSettings,
  } = persisted ?? DEFAULT_PEN_SETTINGS;
  const currentStyle = activeTool === 'eraser' ? lastPenStyle : activeTool;
  const currentPen = penSettings[currentStyle];

  // Violation: useEffect for BackHandler subscription lifecycle.
  // Rationale: BackHandler requires addEventListener/remove pairing — no
  // declarative alternative exists in React Native.
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      setToolbarSize('pill');
      send({ type: 'CLOSE_NOTE' });
      return true;
    });
    return () => subscription.remove();
  }, [send]);

  // Violation: useEffect for the subscription to links, as for BackHandler above.
  useEffect(() => {
    setNewNoteHandler(() => {
      setToolbarSize('pill');
      send({ type: 'NEW_NOTE' });
    });
    return () => setNewNoteHandler(null);
  }, [send]);

  // Violation: Render-time side effect — sends OPEN_NOTE to XState during render.
  // Rationale: The machine is idempotent for same fileUri/folderUri. Sending during
  // render avoids a useEffect and ensures the machine is in the correct state before
  // the first paint. Acceptable because XState dispatch is synchronous and pure.
  const noteId = fileUri ?? folderUri;
  const openedRef = useRef<string | null>(null);
  if (openedRef.current !== noteId) {
    openedRef.current = noteId;
    send({
      type: 'OPEN_NOTE',
      fileUri,
      folderUri,
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      backgroundPattern: BACKGROUND_PATTERN,
      strokesRef,
      canvasRef,
    });
  }

  // ── Event handlers (sent to XState, no effects) ──────────────

  const handleReady = (_event: ReadyEvent) => {
    send({ type: 'CANVAS_READY' });
  };

  const handleStrokeEnd = (event: StrokeEndEvent) => {
    send({
      type: 'STROKE_END',
      points: event.nativeEvent.points,
      color: event.nativeEvent.color,
      width: event.nativeEvent.width,
      style: (event.nativeEvent.style || 'pencil') as StrokeStyle,
    });
    makeRoomForWriting(event.nativeEvent.points);
  };

  const handleEraseEnd = (event: EraseEndEvent) => {
    send({
      type: 'ERASE_END',
      indices: event.nativeEvent.indices,
    });
  };

  const handleClose = () => {
    // Closing pauses drawing itself when persistence is required. Avoid a
    // separate collapse event, which could resume drawing under the toolbar
    // if persistence fails.
    setToolbarSize('pill');
    send({ type: 'CLOSE_NOTE' });
  };

  const handleNewNote = () => {
    // Do not send TOOLBAR_COLLAPSED here: NEW_NOTE pauses drawing itself,
    // and a second resume event would race the reset actor.
    setToolbarSize('pill');
    send({ type: 'NEW_NOTE' });
  };

  // ── Toolbar bounds → excludeRects ──────────────────────────
  // Tracks the toolbar's on-screen bounds so the pen backend doesn't
  // capture stylus input over it. Updated via onLayout (no effects).

  const [toolbarRect, setToolbarRect] = useState<ExcludeRect | null>(null);

  const handleToolbarLayout = (event: LayoutChangeEvent) => {
    const { x, y, width, height } = event.nativeEvent.layout;
    setToolbarRect({ x, y, width, height });
  };

  const [pillRect, setPillRect] = useState<ExcludeRect | null>(null);

  const handlePillLayout = (event: LayoutChangeEvent) => {
    const { x, y, width, height } = event.nativeEvent.layout;
    setPillRect({ x, y, width, height });
  };

  const excludeRects = toolbarExcludeRects(penBackend, {
    toolbar: toolbarRect,
    pill: pillRect,
    expanded: toolbarSize === 'expanded',
  });

  /**
   * Shrinks the toolbar to its corner button after a stroke near it. Wave only: there the panel
   * shows the change together with the page, about a second after the last stroke. It stays small
   * until it is tapped, as a return by itself would cover the writing again.
   */
  const makeRoomForWriting = (points: string) => {
    if (penBackend !== 'wave' || toolbarSize !== 'pill') return;
    const isNear = excludeRects?.some((rect) =>
      isStrokeNearToolbar(points, rect, PixelRatio.get()),
    );
    // The toolbar may have been expanded since the stroke.
    if (isNear) setToolbarSize((size) => (size === 'pill' ? 'corner' : size));
  };

  // ── Toolbar expand / collapse → XState ─────────────────────
  // Pauses raw drawing when expanded (so color/width pickers get
  // touch events), resumes when collapsed.

  const handleToggleToolbar = () => {
    setToolbarSize((prev) => {
      const next = prev === 'expanded' ? 'pill' : 'expanded';
      send({ type: next === 'expanded' ? 'TOOLBAR_EXPANDED' : 'TOOLBAR_COLLAPSED' });
      return next;
    });
  };

  const handleDismissToolbar = () => {
    setToolbarSize('pill');
    send({ type: 'TOOLBAR_COLLAPSED' });
  };

  // Shows the pressed state of a button at once, even right after a stroke.
  const handleToolbarTouchStart = () => {
    void canvasRef.current?.yieldScreen();
  };

  const penType = activeTool === 'eraser' ? undefined : currentStyle;
  const strokeColor = activeTool === 'eraser' ? undefined : currentPen.color;
  const strokeWidth = activeTool === 'eraser' ? undefined : currentPen.width;

  return (
    <View className="flex-1 bg-white">
      <DrawingCanvasView
        ref={canvasRef}
        className="flex-1"
        backgroundPattern={BACKGROUND_PATTERN}
        penType={penType}
        strokeColor={strokeColor}
        strokeWidth={strokeWidth}
        excludeRects={excludeRects}
        onReady={handleReady}
        onStrokeEnd={handleStrokeEnd}
        onEraseEnd={handleEraseEnd}
      />
      {isSavingShown ? (
        <View className="absolute inset-0 items-center justify-center bg-white/80">
          <ActivityIndicator size="large" color="#333" />
          <Text className="mt-3 text-base text-gray-600">Saving…</Text>
        </View>
      ) : null}
      {isClosing ? null : (
        <>
          {toolbarSize === 'expanded' ? (
            <Pressable className="absolute inset-0 z-10" onPress={handleDismissToolbar} />
          ) : null}
          <Toolbar
            size={toolbarSize}
            onClose={handleClose}
            onNewNote={handleNewNote}
            newNoteDisabled={!snapshot.can({ type: 'NEW_NOTE' })}
            onToggleExpand={handleToggleToolbar}
            onRestore={() => setToolbarSize('pill')}
            onLayout={handleToolbarLayout}
            onPillLayout={handlePillLayout}
            onTouchStart={handleToolbarTouchStart}
          />
        </>
      )}
    </View>
  );
}
