/**
 * Crisp 16x16 / 18x18 stroke SVG icons for `@dsh-sora/dsh-workflow`.
 * Strictly zero `node:*` imports.
 *
 * @module @dsh-sora/dsh-workflow/client/icons
 */

export interface ReactCreateElLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
}

export function WorkflowPanelIconSvg(
  React: ReactCreateElLike,
  size: number = 16,
  statusDot?: 'running' | 'approval' | 'none',
): unknown {
  const h = React.createElement
  return h(
    'span',
    {
      className: 'dsh-wf-nav-icon-wrap',
      style: { position: 'relative', display: 'inline-flex', width: `${size}px`, height: `${size}px`, alignItems: 'center', justifyContent: 'center' },
    },
    h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('rect', { x: 1.75, y: 2.25, width: 4.5, height: 4.25, rx: 1 }),
      h('rect', { x: 9.75, y: 2.25, width: 4.5, height: 4.25, rx: 1 }),
      h('rect', { x: 9.75, y: 9.5, width: 4.5, height: 4.25, rx: 1 }),
      h('path', { d: 'M6.25 4.35 H9.75' }),
      h('path', { d: 'M4 6.5 V11.6 H9.75' }),
    ),
    statusDot && statusDot !== 'none'
      ? h('span', {
          className:
            statusDot === 'approval'
              ? 'dsh-wf-nav-dot dsh-wf-nav-dot--approval'
              : 'dsh-wf-nav-dot dsh-wf-nav-dot--running',
        })
      : null,
  )
}

export function GitBranchMiniIcon(React: ReactCreateElLike, size: number = 13): unknown {
  const h = React.createElement
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('circle', { cx: 4.5, cy: 3.5, r: 1.5 }),
    h('circle', { cx: 4.5, cy: 12.5, r: 1.5 }),
    h('circle', { cx: 11.5, cy: 5.5, r: 1.5 }),
    h('path', { d: 'M4.5 5 V11' }),
    h('path', { d: 'M11.5 7 C11.5 9.5 4.5 8.5 4.5 11' }),
  )
}

export function GateShieldIcon(React: ReactCreateElLike, size: number = 14): unknown {
  const h = React.createElement
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('path', { d: 'M8 1.8 L13.2 4 V7.8 C13.2 11 10.9 13.4 8 14.3 C5.1 13.4 2.8 11 2.8 7.8 V4 Z' }),
    h('path', { d: 'M5.8 8.1 L7.3 9.6 L10.3 6.5' }),
  )
}
