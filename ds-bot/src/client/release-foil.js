import { createElement as h } from 'react'
import { MAIN_LOOK } from '../shared/characters.js'
import { BotMark } from './mark.js'
import { memo } from './memo.js'

const pad = value => String(value).padStart(2, '0')
const rosette = Array.from({ length: 1153 }, (_, i) => {
  const angle = i * Math.PI / 576
  const radius = 40 + 8 * Math.sin(36 * angle)
  return (i ? 'L' : 'M') + (50 + radius * Math.cos(angle)).toFixed(2) + ' ' + (50 + radius * Math.sin(angle)).toFixed(2)
}).join('')

export const ReleaseFoil = memo(function ReleaseFoil({ number, total, version }) {
  const bars = []
  for (let n = 0, y = 0; y < 154; n += 1) {
    const width = [1, 2, 1, 3, 1, 1, 4, 1, 2][(n * 5 + number + Math.floor(n / 6)) % 9]
    bars.push(`M0 ${y}h67v${width}H0Z`)
    y += width + 1 + (n * n + number) % 3
  }
  return h('div', { className: 'bt-rn-stub', 'aria-hidden': true },
    h('span', { className: 'bt-rn-number' }, h('b', null, pad(number)), ' / ', pad(total)),
    h('span', { className: 'bt-rn-seal' },
      h('svg', { viewBox: '0 0 100 100', fill: 'none', stroke: 'currentColor', strokeWidth: .52 },
        [0, 3, 6].map(angle => h('path', { key: angle, d: rosette, transform: `rotate(${angle} 50 50)` }))),
      h(BotMark, { look: MAIN_LOOK, size: 18 })),
    h('span', { className: 'bt-rn-serial' },
      h('svg', { viewBox: '0 0 67 155', preserveAspectRatio: 'none', fill: 'currentColor' }, h('path', { d: bars.join('') })),
      'DS–', version.split('-')[0].replaceAll('.', ''), '–', pad(number)))
})
