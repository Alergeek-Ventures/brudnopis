import { penBackend } from 'drawing-canvas';
import { router } from 'expo-router';
import type { Getter } from 'jotai';
import { queryClientAtom } from 'jotai-tanstack-query';
import { atomWithMachine } from 'jotai-xstate';
import { fromPromise } from 'xstate';

import { drawLeftNote, rememberSavedDocument } from '@/features/notes/utilities/known-documents';

import { noteMachine, saveNote } from '../machines/note';
import { eventSummary } from '../utilities/event-summary';

// ── Debug inspector ────────────────────────────────────────────
// DO NOT REMOVE — used to debug XState machines at runtime.
// Uncomment `inspect: _debugInspector` in atomWithMachine below to enable.

// biome-ignore lint/suspicious/noExplicitAny: debug-only inspector
function _debugInspector(event: any) {
  // biome-ignore lint/suspicious/noExplicitAny: debug-only
  const id = (ref: any) => ref?.id ?? '?';

  switch (event.type) {
    case '@xstate.actor':
      console.debug(`[xstate:actor] id=${id(event.actorRef)}`);
      break;
    case '@xstate.event': {
      const src = event.sourceRef ? id(event.sourceRef) : 'external';
      const ev = event.event;
      if (ev?.error instanceof Error) {
        console.debug(
          `[xstate:event] ${src} → ${id(event.actorRef)}: ${ev.type} ERROR: ${ev.error.message}\n${ev.error.stack}`,
        );
      } else {
        console.debug(`[xstate:event] ${src} → ${id(event.actorRef)}: ${eventSummary(ev)}`);
      }
      break;
    }
    case '@xstate.snapshot': {
      const snap = event.snapshot;
      const value = snap?.value ?? snap?.status;
      const err = snap?.error;
      let line = `[xstate:snapshot] ${id(event.actorRef)}: state=${JSON.stringify(value)}`;
      if (err instanceof Error) line += ` error="${err.message}"`;
      else if (err) line += ` error=${typeof err}`;
      console.debug(line);
      break;
    }
  }
}

// ── Note machine (XState, backed by Jotai) ─────────────────────

/**
 * The note state machine atom.
 *
 * Manages the full note editing lifecycle: idle → loading → editing →
 * saving → closing → navigating → idle.
 *
 * Components interact by reading snapshot state and sending events:
 *
 *   const [snapshot, send] = useAtom(noteMachineAtom);
 *   send({ type: 'OPEN_NOTE', fileUri, ... });
 *
 * Provided at init time via get(queryClientAtom):
 * - refetchAndNavigate actor: awaits document list refetch, then navigates back
 *   (on Wave it only navigates back)
 * - saveSnapshot actor: on Wave also puts the saved note into the document list
 */
export const noteMachineAtom = atomWithMachine(
  () => noteMachine,
  (get: Getter) => {
    const queryClient = get(queryClientAtom);
    return {
      inspect: _debugInspector,
      actions: {
        noteLeft: ({ context }: { context: { fileUri: string | null } }) => {
          if (penBackend === 'wave' && context.fileUri) void drawLeftNote(context.fileUri);
        },
      },
      actors: {
        /**
         * Refetch the document list (reads all SVGs from disk) and navigate
         * back only after fresh data is in the cache. This eliminates the
         * stale-thumbnail flash that occurred when invalidateQueries and
         * router.back() fired simultaneously.
         *
         * On Wave the list already has every saved note (see saveSnapshot) and
         * reads the folder again once it is on screen.
         */
        refetchAndNavigate: fromPromise(async () => {
          if (penBackend !== 'wave') await queryClient.refetchQueries({ queryKey: ['documents'] });
          router.back();
        }),
        saveSnapshot: fromPromise(async ({ input }: { input: Parameters<typeof saveNote>[0] }) => {
          const saved = await saveNote(input);
          if (penBackend === 'wave') {
            rememberSavedDocument(queryClient, saved.fileUri);
          }
          return saved;
        }),
      },
    };
  },
);
