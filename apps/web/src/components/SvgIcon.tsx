import type { ReactNode, SVGProps } from "react";

export type IconSize = 16 | 20;

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: IconSize;
}

/** 所有图标共用的外壳；stroke-width 随尺寸走，小图标稍粗才不显虚 */
export function Svg({ size = 16, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={size === 16 ? 2 : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}
