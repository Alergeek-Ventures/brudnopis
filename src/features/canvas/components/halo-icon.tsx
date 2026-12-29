import type { IconProps } from 'phosphor-react-native';
import type { ComponentType } from 'react';
import { View } from 'react-native';
import type { SvgProps } from 'react-native-svg';

const VIEW_BOX = 256; // of the icons
/** How far the white edge reaches, in the same units. Enough to fill the small icons inside. */
const HALO = 40;

type HaloIconProps = {
  // Phosphor passes unknown props on to its Svg, but its types do not say so.
  Icon: ComponentType<
    IconProps & Pick<SvgProps, 'stroke' | 'strokeWidth' | 'strokeLinejoin' | 'viewBox'>
  >;
  size: number;
  color: string;
};

/** An icon with a white edge around its lines, so that it stays readable on top of handwriting. */
export function HaloIcon({ Icon, size, color }: HaloIconProps) {
  // Larger than the icon, as some icons reach the end of their view box.
  const edge = (size * HALO) / VIEW_BOX;
  return (
    <View>
      <View className="absolute" style={{ top: -edge, left: -edge }}>
        <Icon
          size={size + 2 * edge}
          viewBox={`${-HALO} ${-HALO} ${VIEW_BOX + 2 * HALO} ${VIEW_BOX + 2 * HALO}`}
          color="white"
          stroke="white"
          strokeWidth={2 * HALO}
          strokeLinejoin="round"
        />
      </View>
      <Icon size={size} color={color} />
    </View>
  );
}
