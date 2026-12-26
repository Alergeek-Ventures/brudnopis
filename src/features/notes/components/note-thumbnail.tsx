import { useMemo } from 'react';
import { Text, View } from 'react-native';
import { Path, Svg } from 'react-native-svg';

import { parseSvgDocument } from '@/features/svg/utilities/svg-parser';
import { CANVAS_HEIGHT, CANVAS_WIDTH } from '@/types/canvas';

import { thumbnailPaths } from '../utilities/thumbnail-paths';

export function NoteThumbnail({ svgContent }: { svgContent: string }) {
  const paths = useMemo(() => thumbnailPaths(parseSvgDocument(svgContent).strokes), [svgContent]);

  if (paths.length === 0) {
    return (
      <View className="flex-1 items-center justify-center bg-gray-100">
        <Text className="text-sm text-gray-600">Empty</Text>
      </View>
    );
  }

  return (
    <Svg viewBox={`0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}`} width="100%" height="100%">
      {paths.map((path, i) => (
        <Path
          // biome-ignore lint/suspicious/noArrayIndexKey: static array from parsed SVG, never reordered
          key={i}
          d={path.d}
          stroke={path.color}
          strokeWidth={path.width}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
          opacity={path.opacity}
        />
      ))}
    </Svg>
  );
}
