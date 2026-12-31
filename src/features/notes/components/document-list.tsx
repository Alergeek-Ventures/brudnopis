import { LegendList } from '@legendapp/list/react-native';
import { MaterialIcons } from '@react-native-vector-icons/material-icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { penBackend } from 'drawing-canvas';
import { Redirect, router, useIsFocused } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';

import type { DocumentInfo } from '@/features/storage/types';
import { formatDisplayName } from '@/features/storage/utilities/naming';
import {
  clearSavedFolderUri,
  getSavedFolderUri,
  listDocuments,
} from '@/features/storage/utilities/storage';
import { purgeExpiredTrash, trashDocument } from '@/features/storage/utilities/trash';
import { CANVAS_HEIGHT, CANVAS_WIDTH } from '@/types/canvas';

import { forgetDocuments, knownDocumentsQuery } from '../utilities/known-documents';
import { NoteThumbnail } from './note-thumbnail';

const isWave = penBackend === 'wave';

/**
 * On Wave the list follows its query only while it is on screen. A note that is open is then not
 * slowed down by the list, and coming back shows what is known at once and reads the folder again.
 * On Onyx the note machine reads the folder before it leaves the note.
 */
const useListOnScreen = isWave ? useIsFocused : () => true;

function useDocumentList() {
  // Purge expired trash items on first mount (fire-and-forget).
  useEffect(() => {
    purgeExpiredTrash();
  }, []);

  const folderQuery = useQuery({
    queryKey: ['folderUri'],
    queryFn: getSavedFolderUri,
  });

  const folderUri = folderQuery.data ?? null;

  const documentsQuery = useQuery({
    queryKey: ['documents', folderUri],
    // biome-ignore lint/style/noNonNullAssertion: guarded by enabled — queryFn only runs when folderUri is non-null
    queryFn: isWave ? knownDocumentsQuery(folderUri!) : () => listDocuments(folderUri!),
    enabled: !!folderUri,
    subscribed: useListOnScreen(),
    // Unsubscribed, it would be forgotten after five minutes in a note.
    ...(isWave && { gcTime: Number.POSITIVE_INFINITY }),
  });

  // Redirect flags — consumed by DocumentList to render <Redirect>.
  // Avoids calling router.replace() during render (side effect).
  const shouldRedirectNoFolder = folderQuery.isSuccess && !folderUri;
  const shouldRedirectError = documentsQuery.isError;
  const documents = documentsQuery.data ?? [];

  const trashMutation = useMutation({
    mutationFn: async (docs: { uri: string; filename: string }[]) => {
      for (const d of docs) {
        await trashDocument(d.uri, d.filename);
      }
    },
  });

  const handleNewDocument = () => {
    if (!folderUri) return;
    router.push({ pathname: '/canvas', params: { folderUri } });
  };

  const handleOpenDocument = (doc: DocumentInfo) => {
    // The folder too: a new note started from this one is created there.
    router.push({ pathname: '/canvas', params: { fileUri: doc.uri, folderUri } });
  };

  const handleTrashDocuments = (docs: DocumentInfo[], onComplete?: () => void) => {
    if (docs.length === 0) return;
    trashMutation.mutate(
      docs.map((d) => ({ uri: d.uri, filename: d.filename })),
      { onSuccess: onComplete },
    );
  };

  return {
    documents,
    isLoading: folderQuery.isLoading || documentsQuery.isLoading,
    shouldRedirectNoFolder,
    shouldRedirectError,
    handleNewDocument,
    handleOpenDocument,
    handleTrashDocuments,
  };
}

const THUMBNAIL_ASPECT_RATIO = CANVAS_WIDTH / CANVAS_HEIGHT;

function NoteCard({
  item,
  selected,
  onPress,
  onLongPress,
}: {
  item: DocumentInfo;
  selected?: boolean;
  onPress: () => void;
  onLongPress: () => void;
}) {
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} className="flex-1">
      <View
        className={`overflow-hidden rounded-lg border ${
          selected ? 'border-sky-700 bg-sky-50' : 'border-gray-300 bg-white'
        }`}
      >
        <View style={{ aspectRatio: THUMBNAIL_ASPECT_RATIO }}>
          {item.svgContent ? (
            <NoteThumbnail svgContent={item.svgContent} />
          ) : item.thumbnail ? (
            <Image
              source={{ uri: item.thumbnail }}
              style={StyleSheet.absoluteFill}
              fadeDuration={0}
            />
          ) : item.contentPending ? null : (
            <View className="flex-1 items-center justify-center bg-gray-100">
              <Text className="text-sm text-gray-600">Empty</Text>
            </View>
          )}
          {/* Selection checkbox overlay */}
          {selected != null ? (
            <View className="absolute left-1.5 top-1.5">
              <View
                className={`h-6 w-6 items-center justify-center rounded-full border-2 ${
                  selected ? 'border-sky-700 bg-sky-700' : 'border-gray-400 bg-white'
                }`}
              >
                {selected ? <MaterialIcons name="check" size={18} color="white" /> : null}
              </View>
            </View>
          ) : null}
        </View>
      </View>
      <View className="px-0.5 pt-1 pb-0.5">
        <Text className="text-xs text-gray-600" numberOfLines={1}>
          {item.createdAt ? formatDisplayName(item.createdAt) : item.filename}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * Clears stale folder URI before redirecting to folder picker.
 * Violation: useEffect for AsyncStorage cleanup before redirect.
 * Rationale: clearSavedFolderUri is an async side effect that must not
 * run during render. The redirect itself is handled declaratively via <Redirect>.
 */
function RedirectAfterClear() {
  const queryClient = useQueryClient();
  useEffect(() => {
    clearSavedFolderUri();
    if (isWave) forgetDocuments(queryClient);
  }, [queryClient]);
  return <Redirect href="/folder-picker" />;
}

export function DocumentList() {
  const {
    documents,
    isLoading,
    shouldRedirectNoFolder,
    shouldRedirectError,
    handleNewDocument,
    handleOpenDocument,
    handleTrashDocuments,
  } = useDocumentList();

  // Violation: useEffect to end the splash screen, which React does not own. The list is then the
  // first thing on the panel. On Onyx the root layout ends it sooner.
  useEffect(() => {
    if (!isLoading) SplashScreen.hide();
  }, [isLoading]);

  // ── Selection state ──────────────────────────────────────────
  const [selectedUris, setSelectedUris] = useState<Set<string>>(new Set());
  const isSelecting = selectedUris.size > 0;

  const toggleSelection = (uri: string) => {
    setSelectedUris((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) {
        next.delete(uri);
      } else {
        next.add(uri);
      }
      return next;
    });
  };

  const clearSelection = () => {
    setSelectedUris(new Set());
  };

  const handleDeleteSelected = () => {
    const selected = documents.filter((d) => selectedUris.has(d.uri));
    handleTrashDocuments(selected, clearSelection);
  };

  // ── Redirects ────────────────────────────────────────────────

  if (shouldRedirectNoFolder) {
    return <Redirect href="/folder-picker" />;
  }

  if (shouldRedirectError) {
    return <RedirectAfterClear />;
  }

  // ── Card interaction ─────────────────────────────────────────

  const handleCardPress = (doc: DocumentInfo) => {
    if (isSelecting) {
      toggleSelection(doc.uri);
    } else {
      handleOpenDocument(doc);
    }
  };

  const handleCardLongPress = (doc: DocumentInfo) => {
    toggleSelection(doc.uri);
  };

  const renderItem = ({ item }: { item: DocumentInfo }) => {
    return (
      <NoteCard
        item={item}
        selected={isSelecting ? selectedUris.has(item.uri) : undefined}
        onPress={() => handleCardPress(item)}
        onLongPress={() => handleCardLongPress(item)}
      />
    );
  };

  // ── Loading ──────────────────────────────────────────────────

  if (isLoading) {
    return (
      <View className="flex-1 items-center justify-center pt-safe px-safe">
        <Text className="text-base text-gray-600">Loading...</Text>
      </View>
    );
  }

  // ── Render ───────────────────────────────────────────────────

  return (
    <View className="flex-1 p-safe">
      {/* Header: selection action bar when selecting, normal header otherwise */}
      {isSelecting ? (
        <View className="border-b border-gray-300 px-5 pb-4 pt-4">
          <View className="flex-row items-center justify-between">
            <Pressable
              onPress={clearSelection}
              className="rounded-lg border border-gray-400 bg-gray-200 px-4 py-2.5 active:bg-gray-300"
            >
              <Text className="text-sm font-medium text-black">Cancel</Text>
            </Pressable>
            <Text className="text-base font-medium text-black">{selectedUris.size} selected</Text>
            <Pressable
              onPress={handleDeleteSelected}
              className="rounded-lg border border-red-800 bg-red-700 px-4 py-2.5 active:bg-red-900"
            >
              <MaterialIcons name="delete" size={26} color="white" />
            </Pressable>
          </View>
        </View>
      ) : (
        <View className="border-b border-gray-300 px-5 pb-4 pt-4">
          <View className="flex-row items-center justify-between">
            <Text className="text-base font-bold text-black">Brudnopis</Text>
            <View className="flex-row items-center gap-4">
              <Pressable
                onPress={() => router.push('/settings')}
                className="rounded-lg border border-gray-400 bg-gray-200 px-4 py-2.5 active:bg-gray-300"
              >
                <MaterialIcons name="settings" size={26} color="black" />
              </Pressable>
              <Pressable
                onPress={() => router.push('/trash')}
                className="rounded-lg border border-gray-400 bg-gray-200 px-4 py-2.5 active:bg-gray-300"
              >
                <MaterialIcons name="delete" size={26} color="black" />
              </Pressable>
              <Pressable
                onPress={handleNewDocument}
                className="rounded-lg border border-sky-800 bg-sky-700 px-4 py-2.5 active:bg-sky-900"
              >
                <MaterialIcons name="add" size={28} color="white" />
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {documents.length === 0 ? (
        <View className="flex-1 items-center justify-center px-8">
          <Text className="mb-6 text-center text-base leading-6 text-gray-600">
            No notes yet.{'\n'}Tap "New Note" to get started.
          </Text>
        </View>
      ) : (
        <LegendList
          data={documents}
          keyExtractor={(item) => item.uri}
          renderItem={renderItem}
          recycleItems
          extraData={selectedUris}
          numColumns={4}
          columnWrapperStyle={{ gap: 8 }}
          contentContainerStyle={{ padding: 12 }}
          estimatedItemSize={200}
          // A bar that fades out makes the panel refresh for another second after the list is there.
          persistentScrollbar
        />
      )}
    </View>
  );
}
