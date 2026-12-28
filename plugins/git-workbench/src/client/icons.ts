/**
 * Crisp monochrome SVG icons (14px / 16px, 1.4px stroke) for `@dsh-sora/dsh-git-workbench`.
 * Strictly zero external icon libraries or emoji.
 *
 * @module @dsh-sora/dsh-git-workbench/client/icons
 */

export interface ReactCreateElLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
}

function svgBox(
  React: ReactCreateElLike,
  size: number,
  paths: readonly unknown[],
): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.4,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { display: 'block', flexShrink: 0 },
    },
    ...paths,
  )
}

export function GitBranchIcon(React: ReactCreateElLike, size: number = 14): unknown {
  return svgBox(React, size, [
    React.createElement('circle', { key: 'c1', cx: 4.5, cy: 3.5, r: 1.5 }),
    React.createElement('circle', { key: 'c2', cx: 4.5, cy: 12.5, r: 1.5 }),
    React.createElement('circle', { key: 'c3', cx: 11.5, cy: 5.5, r: 1.5 }),
    React.createElement('path', { key: 'p1', d: 'M4.5 5V11' }),
    React.createElement('path', { key: 'p2', d: 'M11.5 7C11.5 9.5 9 10.5 6 11' }),
  ])
}

export function RefreshIcon(React: ReactCreateElLike, size: number = 13): unknown {
  return svgBox(React, size, [
    React.createElement('path', { key: 'p1', d: 'M13 8a5 5 0 1 1-1.35-3.4' }),
    React.createElement('path', { key: 'p2', d: 'M13 3v2.5h-2.5' }),
  ])
}

export function SparkleIcon(React: ReactCreateElLike, size: number = 13): unknown {
  return svgBox(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: 'M8 2.2 9.4 6.2 13.4 7.6 9.4 9 8 13 6.6 9 2.6 7.6 6.6 6.2Z',
    }),
  ])
}

export function AlertIcon(React: ReactCreateElLike, size: number = 14): unknown {
  return svgBox(React, size, [
    React.createElement('path', { key: 'p1', d: 'M8 2.2 14 13H2L8 2.2Z' }),
    React.createElement('path', { key: 'p2', d: 'M8 6.5v3' }),
    React.createElement('circle', { key: 'c1', cx: 8, cy: 11.2, r: 0.6, fill: 'currentColor', stroke: 'none' }),
  ])
}

export function ChevronIcon(React: ReactCreateElLike, expanded: boolean, size: number = 12): unknown {
  return svgBox(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: expanded ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4',
    }),
  ])
}
