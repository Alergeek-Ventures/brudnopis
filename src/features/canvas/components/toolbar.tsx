import { penBackend } from 'drawing-canvas';
import { useAtom } from 'jotai';
import type { IconProps } from 'phosphor-react-native';
// One by one: the index of the package has 3000 modules, which every start of the app would run.
import { CaretRight } from 'phosphor-react-native/src/icons/CaretRight';
import { Eraser } from 'phosphor-react-native/src/icons/Eraser';
import { FilePlus } from 'phosphor-react-native/src/icons/FilePlus';
import { Highlighter } from 'phosphor-react-native/src/icons/Highlighter';
import { Pen } from 'phosphor-react-native/src/icons/Pen';
import { PenNib } from 'phosphor-react-native/src/icons/PenNib';
import { X } from 'phosphor-react-native/src/icons/X';
import type { ComponentType } from 'react';
import { type LayoutChangeEvent, Pressable, View } from 'react-native';

import { DEFAULT_PEN_SETTINGS, penSettingsAtom } from '@/features/canvas/atoms/pen-settings';
import type { StrokeStyle } from '@/features/svg/types';

import { HaloIcon } from './halo-icon';

/** Phosphor icon component type — all toolbar icons share this shape. */
type IconComponent = ComponentType<IconProps>;

// ── Types ──────────────────────────────────────────────────────

type Tool = StrokeStyle | 'eraser';

/**
 * "pill": the collapsed toolbar. "corner": only one button of it, out of the way of handwriting
 * (Wave only).
 */
export type ToolbarSize = 'expanded' | 'pill' | 'corner';

type ToolbarProps = {
  /** Controlled by the parent. */
  size: ToolbarSize;
  onClose: () => void;
  onNewNote: () => void;
  newNoteDisabled: boolean;
  /** Toggle between collapsed and expanded. */
  onToggleExpand: () => void;
  /** Bring the pill back from the corner button. */
  onRestore: () => void;
  /** Reports the toolbar's on-screen bounds (always the expanded size). */
  onLayout: (event: LayoutChangeEvent) => void;
  /** Reports the bounds of the pill or the corner button, relative to the toolbar. */
  onPillLayout: (event: LayoutChangeEvent) => void;
  /** Any touch on the visible toolbar, before the control under it reacts. */
  onTouchStart: () => void;
};

// ── Constants ──────────────────────────────────────────────────

/** Color palette — following Notable's color mode for color e-ink screens. */
const COLORS = [
  '#000000', // Black
  '#444444', // Dark Gray
  '#888888', // Gray
  '#FF0000', // Red
  '#00FF00', // Green
  '#0000FF', // Blue
  '#00FFFF', // Cyan
  '#FF00FF', // Magenta
  '#FFFF00', // Yellow
] as const;

/** Width presets for pens. */
const PEN_WIDTHS = [
  { label: 'S', value: 3 },
  { label: 'M', value: 5 },
  { label: 'L', value: 10 },
  { label: 'XL', value: 20 },
] as const;

/** Width presets for marker/highlighter. */
const MARKER_WIDTHS = [
  { label: 'M', value: 25 },
  { label: 'L', value: 40 },
  { label: 'XL', value: 60 },
  { label: 'XXL', value: 80 },
] as const;

const TOOLS: { tool: Tool; Icon: IconComponent; label: string }[] = [
  { tool: 'pencil', Icon: Pen, label: 'Ballpoint' },
  { tool: 'fountain', Icon: PenNib, label: 'Fountain' },
  { tool: 'marker', Icon: Highlighter, label: 'Marker' },
  { tool: 'eraser', Icon: Eraser, label: 'Eraser' },
];

/** Icon component for each tool — derived from TOOLS to avoid duplicate mapping. */
const TOOL_ICONS: Record<Tool, IconComponent> = Object.fromEntries(
  TOOLS.map(({ tool, Icon }) => [tool, Icon]),
) as Record<Tool, IconComponent>;

/**
 * On Wave the page shows through the pill, so that writing under it stays visible. Icons need a
 * white edge there.
 */
const IS_PILL_CLEAR = penBackend === 'wave';
const COLLAPSED_BOX = `absolute right-0 top-0 mr-safe-offset-2 mt-safe-offset-2 rounded-lg border ${
  IS_PILL_CLEAR ? 'border-black' : 'border-gray-300 bg-white'
}`;
const PILL_DIVIDER = IS_PILL_CLEAR ? '' : 'border-r border-gray-300';
const PillIcon = IS_PILL_CLEAR ? HaloIcon : PlainIcon;

// ── Helpers ────────────────────────────────────────────────────

function getWidthPresets(style: StrokeStyle) {
  return style === 'marker' ? MARKER_WIDTHS : PEN_WIDTHS;
}

function PlainIcon({ Icon, size, color }: { Icon: IconComponent; size: number; color: string }) {
  return <Icon size={size} color={color} />;
}

/**
 * The selected tool on a collapsed toolbar. Lines are always black on Wave and only filled shapes
 * have a color, as a thin line in a light color is hard to see on the panel.
 */
function ActiveToolIcon({ Icon, color }: { Icon: IconComponent; color: string | null }) {
  if (!IS_PILL_CLEAR) return <Icon size={26} color={color ?? '#888'} />;
  return (
    <View>
      <HaloIcon Icon={Icon} size={26} color="black" />
      {color ? (
        <View className="absolute -bottom-2 -right-2 rounded-full bg-white p-0.5">
          <View
            className="h-3 w-3 rounded-full border border-black"
            style={{ backgroundColor: color }}
          />
        </View>
      ) : null}
    </View>
  );
}

// ── Component ──────────────────────────────────────────────────

/**
 * Canvas toolbar — tool selection, color picker, width picker.
 *
 * FABRIC WORKAROUND: React Native's Fabric renderer on Android never updates
 * a native view's bounds after first mount when the view grows. The toolbar
 * always renders the full expanded layout so Fabric allocates maximum bounds
 * on first mount. When "collapsed", the collapsed pill is absolutely
 * positioned at top-right inside the same fixed-size container, and the
 * expanded rows become invisible (opacity 0, pointerEvents none). The native
 * view bounds never change.
 */
export function Toolbar({
  size,
  onClose,
  onNewNote,
  newNoteDisabled,
  onToggleExpand,
  onRestore,
  onLayout,
  onPillLayout,
  onTouchStart,
}: ToolbarProps) {
  const [persisted, setPersisted] = useAtom(penSettingsAtom);
  const {
    activeTool = DEFAULT_PEN_SETTINGS.activeTool,
    lastPenStyle = DEFAULT_PEN_SETTINGS.lastPenStyle,
    penSettings = DEFAULT_PEN_SETTINGS.penSettings,
  } = persisted ?? DEFAULT_PEN_SETTINGS;

  // ── Tool selection ─────────────────────────────────────────

  const handleToolSelect = (tool: Tool) => {
    setPersisted({
      activeTool: tool,
      lastPenStyle: tool !== 'eraser' ? tool : lastPenStyle,
      penSettings,
    });
  };

  const handleColorSelect = (color: string) => {
    const style = activeTool === 'eraser' ? lastPenStyle : activeTool;
    setPersisted({
      activeTool,
      lastPenStyle,
      penSettings: { ...penSettings, [style]: { ...penSettings[style], color } },
    });
  };

  const handleWidthSelect = (width: number) => {
    const style = activeTool === 'eraser' ? lastPenStyle : activeTool;
    setPersisted({
      activeTool,
      lastPenStyle,
      penSettings: { ...penSettings, [style]: { ...penSettings[style], width } },
    });
  };

  // ── Derived values ─────────────────────────────────────────

  const currentStyle = activeTool === 'eraser' ? lastPenStyle : activeTool;
  const currentSettings = penSettings[currentStyle];
  const widthPresets = getWidthPresets(currentStyle);
  const ActiveIcon = TOOL_ICONS[activeTool];
  const activeColor = activeTool === 'eraser' ? null : currentSettings.color;
  const expanded = size === 'expanded';

  // ── Render ─────────────────────────────────────────────────
  // The expanded layout is ALWAYS rendered to keep native bounds constant.
  // When collapsed, the expanded content becomes invisible and a pill overlay
  // appears at the top-right.

  return (
    <View className="absolute right-0 top-0 z-20 mr-2 mt-2 pt-safe pr-safe" onLayout={onLayout}>
      {/* Expanded content — always in tree for constant native bounds.
          Invisible + non-interactive when collapsed. onTouchStart is not on the
          container: that covers canvas next to the collapsed pill. */}
      <View
        onTouchStart={onTouchStart}
        style={expanded ? undefined : { opacity: 0 }}
        pointerEvents={expanded ? 'auto' : 'none'}
      >
        <View className="rounded-lg border border-gray-300 bg-white">
          {/* Row 1: Tool buttons + collapse toggle */}
          <View className="flex-row items-center border-b border-gray-300 px-2 py-1.5">
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close note"
              className="rounded-md p-2.5 active:bg-gray-200"
            >
              <X size={24} color="black" />
            </Pressable>
            <Pressable
              onPress={onNewNote}
              disabled={newNoteDisabled}
              accessibilityRole="button"
              accessibilityLabel="New note"
              accessibilityState={{ disabled: newNoteDisabled }}
              className="rounded-md p-2.5 active:bg-gray-200 disabled:opacity-40"
            >
              <FilePlus size={24} color="black" />
            </Pressable>
            <View className="flex-1 flex-row items-center gap-1">
              {TOOLS.map(({ tool, Icon }) => (
                <Pressable
                  key={tool}
                  onPress={() => handleToolSelect(tool)}
                  className={`rounded-md p-2.5 ${
                    activeTool === tool ? 'bg-black' : 'bg-gray-200 active:bg-gray-300'
                  }`}
                >
                  <Icon size={24} color={activeTool === tool ? 'white' : 'black'} />
                </Pressable>
              ))}
            </View>
            <Pressable
              onPress={onToggleExpand}
              className="ml-2 rounded-md p-2.5 active:bg-gray-200"
            >
              <CaretRight size={24} color="black" />
            </Pressable>
          </View>

          {/* Row 2: Color swatches */}
          <View className="flex-row flex-wrap items-center gap-1 border-b border-gray-300 px-2 py-1.5">
            {COLORS.map((color) => (
              <Pressable
                key={color}
                onPress={() => handleColorSelect(color)}
                className="rounded-full p-0.5"
                style={
                  currentSettings.color === color
                    ? { borderWidth: 2, borderColor: '#000' }
                    : undefined
                }
              >
                <View
                  className="h-6 w-6 rounded-full"
                  style={{
                    backgroundColor: color,
                    borderWidth: color === '#000000' ? 0 : 1,
                    borderColor: '#ccc',
                  }}
                />
              </Pressable>
            ))}
          </View>

          {/* Row 3: Width presets */}
          <View className="flex-row items-center gap-1 px-2 py-1.5">
            {widthPresets.map((preset) => (
              <Pressable
                key={preset.label}
                onPress={() => handleWidthSelect(preset.value)}
                className={`items-center justify-center rounded-md px-2.5 py-1.5 ${
                  currentSettings.width === preset.value
                    ? 'bg-black'
                    : 'bg-gray-200 active:bg-gray-300'
                }`}
              >
                <View
                  className="rounded-full"
                  style={{
                    width: Math.min(preset.value, 16),
                    height: Math.min(preset.value, 16),
                    backgroundColor: currentSettings.width === preset.value ? '#fff' : '#000',
                  }}
                />
              </Pressable>
            ))}
          </View>
        </View>
      </View>

      {/* Collapsed pill — absolutely positioned over the invisible expanded
          layout. Only visible when collapsed. */}
      {size === 'pill' ? (
        <View
          key="pill"
          className={`${COLLAPSED_BOX} flex-row items-center`}
          onLayout={onPillLayout}
          onTouchStart={onTouchStart}
        >
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close note"
            className={`rounded-l-lg p-3 active:bg-gray-200 ${PILL_DIVIDER}`}
          >
            <PillIcon Icon={X} size={26} color="black" />
          </Pressable>
          <Pressable
            onPress={onNewNote}
            disabled={newNoteDisabled}
            accessibilityRole="button"
            accessibilityLabel="New note"
            accessibilityState={{ disabled: newNoteDisabled }}
            className={`p-3 active:bg-gray-200 disabled:opacity-40 ${PILL_DIVIDER}`}
          >
            <PillIcon Icon={FilePlus} size={26} color="black" />
          </Pressable>
          <Pressable
            onPress={onToggleExpand}
            accessibilityRole="button"
            accessibilityLabel="Expand toolbar"
            className="rounded-r-lg p-3 active:bg-gray-200"
          >
            <ActiveToolIcon Icon={ActiveIcon} color={activeColor} />
          </Pressable>
        </View>
      ) : null}

      {/* A view of its own (see the Fabric note above), where the pill has its last button. */}
      {size === 'corner' ? (
        <View
          key="corner"
          className={COLLAPSED_BOX}
          onLayout={onPillLayout}
          onTouchStart={onTouchStart}
        >
          <Pressable
            onPress={onRestore}
            accessibilityRole="button"
            accessibilityLabel="Show toolbar"
            className="rounded-lg p-3 active:bg-gray-200"
          >
            <ActiveToolIcon Icon={ActiveIcon} color={activeColor} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
