/** 内联 SVG 图标：CSP 只允许同源脚本与样式，图标一律用 DOM 构造。 */
const NS = 'http://www.w3.org/2000/svg'

const PATHS = {
  search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z', 'm16.6 16.6 3.4 3.4'],
  panel: ['M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z', 'M9 4v16'],
  menu: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
  plus: ['M12 5v14', 'M5 12h14'],
  squarePlus: [
    'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z',
    'M12 9v6',
    'M9 12h6',
  ],
  cap: ['M12 4 3 8.5l9 4.5 9-4.5L12 4Z', 'M6.5 10.8V15c0 1.6 2.5 2.9 5.5 2.9s5.5-1.3 5.5-2.9v-4.2'],
  sparkles: [
    'M12 3.6 13.7 8.3 18.4 10 13.7 11.7 12 16.4 10.3 11.7 5.6 10 10.3 8.3 12 3.6Z',
    'M18.6 15.4l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2Z',
  ],
  plug: ['M9 3v5', 'M15 3v5', 'M7.5 8h9v3.6a4.5 4.5 0 0 1-9 0Z', 'M12 16.1V21'],
  grid: [
    'M4.5 4.5h6v6h-6Z',
    'M13.5 4.5h6v6h-6Z',
    'M4.5 13.5h6v6h-6Z',
    'M13.5 13.5h6v6h-6Z',
  ],
  folder: ['M4 7.5A2.5 2.5 0 0 1 6.5 5h3l2 2h6A2.5 2.5 0 0 1 20 9.5v7A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5Z'],
  chevronDown: ['m6 9 6 6 6-6'],
  chevronRight: ['m9 6 6 6-6 6'],
  more: ['M12 6h.01', 'M12 12h.01', 'M12 18h.01'],
  paperclip: ['M20 11.5 12 19.5a5 5 0 0 1-7.1-7.1l7.6-7.6a3.4 3.4 0 0 1 4.8 4.8l-7.6 7.6a1.8 1.8 0 0 1-2.5-2.5l6.9-6.9'],
  mic: ['M12 4a2.5 2.5 0 0 0-2.5 2.5v5a2.5 2.5 0 0 0 5 0v-5A2.5 2.5 0 0 0 12 4Z', 'M5.5 11.5a6.5 6.5 0 0 0 13 0', 'M12 18v3', 'M9.5 21h5'],
  shield: ['M12 3.5 19 6v5.5c0 4.2-3 7.2-7 9-4-1.8-7-4.8-7-9V6Z'],
  arrowUp: ['M12 19V5', 'm6 11 6-6 6 6'],
  arrowLeft: ['M19 12H5', 'm11 6-6 6 6 6'],
  copy: ['M9.5 9.5h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z', 'M6.5 15h-1a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  gear: [
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
    'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z',
  ],
  info: ['M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z', 'M12 11v5', 'M12 8h.01'],
  alert: ['M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z', 'M12 8v5', 'M12 16h.01'],
  refresh: ['M20 12a8 8 0 1 1-2.4-5.7', 'M20 4.5V10h-5.5'],
  lock: ['M6.5 11h11a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2Z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3'],
  sliders: ['M4 7h9', 'M17 7h3', 'M4 17h3', 'M11 17h9', 'M15 4.5v5', 'M9 14.5v5'],
  logout: ['M15 5h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-3', 'M10 8l-4 4 4 4', 'M6 12h9'],
  volume: ['M11 5 6.5 9H4v6h2.5L11 19Z', 'M15 9a4 4 0 0 1 0 6', 'M17.6 6.4a7.6 7.6 0 0 1 0 11.2'],
  stop: ['M7.5 7.5h9v9h-9Z'],
  building: ['M5 20V5.5A1.5 1.5 0 0 1 6.5 4h7A1.5 1.5 0 0 1 15 5.5V20', 'M15 9h3.5A1.5 1.5 0 0 1 20 10.5V20', 'M3 20h18', 'M8 8h4', 'M8 12h4', 'M8 16h4'],
  chart: ['M4 20V6', 'M4 20h16', 'M8 16v-4', 'M12 16V8', 'M16 16v-6'],
}

let brandId = 0

function createSvg(size) {
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.7')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  return svg
}

export function icon(name, size = 16) {
  const svg = createSvg(size)
  svg.classList.add('icon')
  for (const d of PATHS[name] ?? PATHS.info) {
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

/** 警伴标识：深蓝底、警帽与机器人面部，全部矢量绘制。 */
export function brandMark(size = 28) {
  const svg = createSvg(size)
  svg.classList.add('brand-svg')
  const id = `pb-brand-${++brandId}`
  const defs = document.createElementNS(NS, 'defs')
  const gradient = document.createElementNS(NS, 'linearGradient')
  gradient.setAttribute('id', id)
  gradient.setAttribute('x1', '0')
  gradient.setAttribute('y1', '0')
  gradient.setAttribute('x2', '1')
  gradient.setAttribute('y2', '1')
  for (const [offset, color] of [['0', '#2f6fc4'], ['1', '#0f2c5c']]) {
    const stop = document.createElementNS(NS, 'stop')
    stop.setAttribute('offset', offset)
    stop.setAttribute('stop-color', color)
    gradient.append(stop)
  }
  defs.append(gradient)
  svg.append(defs)

  const shape = (tag, attrs) => {
    const node = document.createElementNS(NS, tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
    return node
  }

  svg.append(
    shape('rect', { x: 1, y: 1, width: 22, height: 22, rx: 6.5, fill: `url(#${id})`, stroke: 'none' }),
    shape('path', {
      d: 'M5.6 9.1c0-.5.4-.9.9-1l5.5-1.3 5.5 1.3c.5.1.9.5.9 1v.9c0 .4-.3.7-.7.7H6.3a.7.7 0 0 1-.7-.7Z',
      fill: '#dbe8f8',
      stroke: 'none',
    }),
    shape('path', {
      d: 'M12 7.1l.6 1.3 1.4.2-1 .9.3 1.4-1.3-.7-1.3.7.3-1.4-1-.9 1.4-.2Z',
      fill: '#f2b81b',
      stroke: 'none',
    }),
    shape('rect', { x: 6.4, y: 11.6, width: 11.2, height: 7.6, rx: 3.6, fill: '#f4f8ff', stroke: 'none' }),
    shape('circle', { cx: 9.9, cy: 15, r: 1.05, fill: '#153a72', stroke: 'none' }),
    shape('circle', { cx: 14.1, cy: 15, r: 1.05, fill: '#153a72', stroke: 'none' }),
    shape('path', { d: 'M11 17.3h2', stroke: '#153a72', 'stroke-width': 0.9, 'stroke-linecap': 'round' }),
  )
  return svg
}
