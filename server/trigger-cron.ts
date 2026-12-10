import { ServiceError } from './service-error.ts'

const months = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ')
const weekdays = 'mon tue wed thu fri sat sun'.split(' ')
const minute = 60_000
const day = 1440 * minute

function invalid(): never {
  throw new ServiceError(422, '无效的 Cron 或时区')
}

function field(text: string, min: number, max: number, names?: string[]) {
  const values = new Set<number>()
  function value(input: string) {
    const index = names?.indexOf(input)
    if (index !== undefined && index >= 0) return index + min
    if (!/^\d+$/.test(input)) return invalid()
    return Number(input)
  }
  for (const group of text.split(',')) {
    const match = /^(\*|[a-z]+|\d+)(?:-([a-z]+|\d+))?(?:\/(\d+))?$/.exec(group)
    if (!match) invalid()
    const [, start, end, stepText] = match
    if (start === '*' && end) invalid()
    const first = start === '*' ? min : value(start!)
    const last = end ? value(end) : start === '*' || stepText ? max : first
    const step = stepText ? Number(stepText) : 1
    if (first < min || last > max || first > last || step < 1 || (stepText && step > last - first)) invalid()
    for (let current = first; current <= last; current += step) values.add(current)
  }
  return values
}

export function parseCron(expression: string, timezone: string) {
  const parts = expression.trim().toLowerCase().split(/\s+/)
  if (parts.length !== 5 || /\d/.test(parts[4]!) ||
      !/^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)*$/.test(timezone)) invalid()
  const [minutes, hours, dates, month, week] = parts as [string, string, string, string, string]
  const minuteValues = [...field(minutes, 0, 59)]
  const times = [...field(hours, 0, 23)].flatMap(hour => minuteValues.map(value => 60 * hour + value))
    .sort((left, right) => left - right)
  const selectedDates = dates.split(',')
  const lastDate = selectedDates.includes('last')
  const numericDates = selectedDates.filter(value => value !== 'last')
  const calendarDates = numericDates.length ? field(numericDates.join(','), 1, 31) : new Set<number>()
  const calendarMonths = field(month, 1, 12, months)
  const calendarWeek = field(week, 0, 6, weekdays)
  let clock: Intl.DateTimeFormat
  try {
    clock = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
    })
  } catch { return invalid() }
  return { times, lastDate, calendarDates, calendarMonths, calendarWeek, clock }
}

function civilTime(clock: Intl.DateTimeFormat, timestamp: number) {
  const parts = Object.fromEntries(clock.formatToParts(timestamp).map(part => [part.type, Number(part.value)]))
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!)
}

export function nextCron(expression: string, timezone: string, now: number) {
  const { times, lastDate, calendarDates, calendarMonths, calendarWeek, clock } = parseCron(expression, timezone)
  const threshold = Math.floor(now * 1000)
  const start = Math.floor(civilTime(clock, threshold) / day) * day
  const cursor = civilTime(clock, (Math.floor(now) + 1) * 1000)
  // Gregorian dates and weekdays repeat every 400 years.
  for (let midnight = start; midnight <= start + 146097 * day; midnight += day) {
    const date = new Date(midnight)
    if (date.getUTCFullYear() > 9999) break
    if (!calendarMonths.has(date.getUTCMonth() + 1) || !calendarWeek.has((date.getUTCDay() + 6) % 7)) continue
    if (!calendarDates.has(date.getUTCDate()) && !(lastDate && new Date(midnight + day).getUTCDate() === 1)) continue
    const offsets = [...new Set([-day, 0, day, day * 2].map(delta => civilTime(clock, midnight + delta) - midnight - delta))]
    let next = Infinity
    for (const time of times) {
      const slot = midnight + time * minute
      const candidates = offsets.map(offset => slot - offset)
      if (offsets.length > 1) {
        const matches = candidates.filter(candidate => civilTime(clock, candidate) === slot)
        // A skipped wall time advances by the size of the timezone gap.
        candidates.splice(0, candidates.length, ...(matches.length ? matches : slot >= cursor ? [Math.max(...candidates)] : []))
      }
      for (const candidate of candidates) if (candidate > threshold) next = Math.min(next, candidate)
    }
    if (Number.isFinite(next)) return next / 1000
  }
  throw new ServiceError(422, 'Cron 没有未来的触发时刻')
}
