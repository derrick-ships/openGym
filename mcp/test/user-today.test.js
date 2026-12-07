import { describe, it, expect } from 'vitest'
import { userToday } from '../src/tools.js'

describe('userToday', () => {
  // 2026-03-04 02:00 UTC is still the evening of Tuesday 2026-03-03 in Bogota (UTC-5).
  const now = new Date('2026-03-04T02:00:00Z')
  it('uses the user timezone, not the server clock', () => {
    expect(userToday({ tz: 'America/Bogota' }, now)).toEqual({ iso: '2026-03-03', weekday: 2 })
    expect(userToday({ reminder: { tz: 'America/Bogota' } }, now)).toEqual({ iso: '2026-03-03', weekday: 2 })
  })
  it('falls back to the server clock for a missing or bogus zone', () => {
    expect(userToday({ tz: 'Not/AZone' }, now).iso).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(userToday({}, now).iso).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
