/**
 * Unified 1.5px stroke linear SVG icons for `@dsh-sora/dsh-privacy-mask`.
 * Zero emoji across all client surfaces.
 *
 * @module @dsh-sora/dsh-privacy-mask/client/icons
 */

export interface IconReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
}

function svg(
  React: IconReactLike,
  size: number,
  children: unknown[],
  extraProps?: Record<string, unknown>,
): unknown {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { flexShrink: 0, display: 'inline-block' },
      ...(extraProps ?? {}),
    },
    ...children,
  )
}

export function ShieldIcon(React: IconReactLike, size: number = 16): unknown {
  return svg(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: 'M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z',
    }),
  ])
}

export function ShieldCheckIcon(React: IconReactLike, size: number = 16): unknown {
  return svg(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: 'M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z',
    }),
    React.createElement('path', {
      key: 'p2',
      d: 'M9 12l2 2 4-4',
    }),
  ])
}

export function ShieldOffIcon(React: IconReactLike, size: number = 16): unknown {
  return svg(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: 'M12 3l7 3v6c0 1.4-.3 2.8-.8 4',
    }),
    React.createElement('path', {
      key: 'p2',
      d: 'M5.6 9.2V12c0 4.5 3 7.8 6.4 9 1.6-.5 3.1-1.4 4.2-2.6',
    }),
    React.createElement('path', {
      key: 'p3',
      d: 'M3 3l18 18',
    }),
  ])
}

export function EyeIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: 'M2 12s3.8-6 10-6 10 6 10 6-3.8 6-10 6-10-6-10-6z',
    }),
    React.createElement('circle', { key: 'c1', cx: 12, cy: 12, r: 3 }),
  ])
}

export function EyeOffIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: 'M3 3l18 18',
    }),
    React.createElement('path', {
      key: 'p2',
      d: 'M10.6 10.6a2 2 0 0 0 2.8 2.8',
    }),
    React.createElement('path', {
      key: 'p3',
      d: 'M9.9 5.2A10.7 10.7 0 0 1 12 5c6.2 0 10 7 10 7a17.5 17.5 0 0 1-3.4 4.3',
    }),
    React.createElement('path', {
      key: 'p4',
      d: 'M6.6 6.6C4 8.3 2 12 2 12s3.8 7 10 7c1.4 0 2.7-.3 3.9-.8',
    }),
  ])
}

export function CopyIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('rect', { key: 'r1', x: 9, y: 9, width: 11, height: 11, rx: 2 }),
    React.createElement('path', { key: 'p1', d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }),
  ])
}

export function UploadIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M12 15V4' }),
    React.createElement('path', { key: 'p2', d: 'M7 9l5-5 5 5' }),
    React.createElement('path', { key: 'p3', d: 'M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2' }),
  ])
}

export function FlaskIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M9 3h6' }),
    React.createElement('path', { key: 'p2', d: 'M10 3v5.5L5.2 17a2 2 0 0 0 1.7 3h10.2a2 2 0 0 0 1.7-3L14 8.5V3' }),
    React.createElement('path', { key: 'p3', d: 'M7.5 14h9' }),
  ])
}

export function AuditIcon(React: IconReactLike, size: number = 16): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M12 3l7 3v5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z' }),
    React.createElement('path', { key: 'p2', d: 'M9 11h6' }),
    React.createElement('path', { key: 'p3', d: 'M9 14h4' }),
  ])
}

export function CloseIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M6 6l12 12' }),
    React.createElement('path', { key: 'p2', d: 'M18 6l-12 12' }),
  ])
}

export function TrashIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M4 7h16' }),
    React.createElement('path', { key: 'p2', d: 'M9 7V4h6v3' }),
    React.createElement('path', { key: 'p3', d: 'M6 7l1 13h10l1-13' }),
  ])
}

export function ArrowLeftIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M15 6l-6 6 6 6' }),
  ])
}

export function SlidersIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M4 7h16' }),
    React.createElement('circle', { key: 'c1', cx: 9, cy: 7, r: 2 }),
    React.createElement('path', { key: 'p2', d: 'M4 17h16' }),
    React.createElement('circle', { key: 'c2', cx: 15, cy: 17, r: 2 }),
  ])
}

export function FolderIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', {
      key: 'p1',
      d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z',
    }),
  ])
}

export function DownloadIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('path', { key: 'p1', d: 'M12 4v11' }),
    React.createElement('path', { key: 'p2', d: 'M7 10l5 5 5-5' }),
    React.createElement('path', { key: 'p3', d: 'M4 18v1a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-1' }),
  ])
}

export function CpuIcon(React: IconReactLike, size: number = 14): unknown {
  return svg(React, size, [
    React.createElement('rect', { key: 'r1', x: 7, y: 7, width: 10, height: 10, rx: 1.5 }),
    React.createElement('path', { key: 'p1', d: 'M9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4' }),
  ])
}
