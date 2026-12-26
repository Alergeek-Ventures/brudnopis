import { requireNativeModule } from 'expo-modules-core';

export type {
  DrawingCanvasProps,
  DrawingCanvasRef,
  EraseEndEvent,
  ExcludeRect,
  NativeStrokeData,
  PenBackend,
  ReadyEvent,
  StrokeEndEvent,
} from './DrawingCanvas.types';

import type { PenBackend } from './DrawingCanvas.types';

export { DrawingCanvasView } from './DrawingCanvasView';

const DrawingCanvasModule = requireNativeModule('DrawingCanvas');

/** The pen backend the native canvas uses on this device. */
export const penBackend: PenBackend = DrawingCanvasModule.penBackend;

/**
 * Trigger a full e-ink display refresh (GC waveform).
 * Drives every pixel black → white, eliminating all ghosting.
 * Decoupled from the canvas view — safe to call from anywhere.
 */
export async function refreshScreen(): Promise<void> {
  return DrawingCanvasModule.refreshScreen();
}
