/**
 * Pure unit tests for the scheduling engine (src/server/schedule.ts).
 * No database, no server — a hand-built calendar exercises the working-day
 * arithmetic that every Gantt date in the app is derived from.
 *
 * Run: npm test   (node --test with --experimental-strip-types)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  iso, parse, isWorking, nextWorking,
  addWorkingDays, subWorkingDays, wdDiff, workingDaysInclusive, durationDays,
} from '../src/server/schedule.ts'

// Mon–Fri working, no exceptions.
const CAL = { workingDays: new Set([1, 2, 3, 4, 5]), exceptions: new Map() }
// Same, but Thu 2026-01-08 is a holiday and Sat 2026-01-10 is a working day.
const CAL_EX = {
  workingDays: new Set([1, 2, 3, 4, 5]),
  exceptions: new Map([['2026-01-08', false], ['2026-01-10', true]]),
}

test('iso/parse round-trip', () => {
  assert.equal(iso(parse('2026-03-02')), '2026-03-02')
})

test('isWorking: weekdays yes, weekend no', () => {
  assert.equal(isWorking(parse('2026-01-05'), CAL), true)   // Mon
  assert.equal(isWorking(parse('2026-01-09'), CAL), true)   // Fri
  assert.equal(isWorking(parse('2026-01-10'), CAL), false)  // Sat
  assert.equal(isWorking(parse('2026-01-11'), CAL), false)  // Sun
})

test('isWorking: exceptions override both directions', () => {
  assert.equal(isWorking(parse('2026-01-08'), CAL_EX), false) // Thu holiday
  assert.equal(isWorking(parse('2026-01-10'), CAL_EX), true)  // working Sat
})

test('nextWorking rolls a weekend start to Monday', () => {
  assert.equal(iso(nextWorking(parse('2026-01-10'), CAL)), '2026-01-12')
  assert.equal(iso(nextWorking(parse('2026-01-05'), CAL)), '2026-01-05') // already working
})

test('addWorkingDays is inclusive: Mon + 5d = Fri', () => {
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 5, CAL)), '2026-01-09')
})

test('addWorkingDays: 1-day task starts and ends same day', () => {
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 1, CAL)), '2026-01-05')
})

test('addWorkingDays spans a weekend: Thu + 4d = Tue', () => {
  assert.equal(iso(addWorkingDays(parse('2026-01-08'), 4, CAL)), '2026-01-13')
})

test('addWorkingDays skips a holiday', () => {
  // Wed + 3d with Thu 01-08 off and Sat 01-10 on: Wed, Fri, Sat → Sat
  assert.equal(iso(addWorkingDays(parse('2026-01-07'), 3, CAL_EX)), '2026-01-10')
})

test('addWorkingDays elapsed-day unit ignores the calendar', () => {
  assert.equal(iso(addWorkingDays(parse('2026-01-09'), 3, CAL, 'ed')), '2026-01-11') // Fri+3ed → Sun
})

test('subWorkingDays is the inverse direction', () => {
  // 2 working days before Mon = Thu (skipping the weekend)
  assert.equal(iso(subWorkingDays(parse('2026-01-12'), 2, CAL)), '2026-01-08')
})

test('wdDiff counts working days between dates, signed', () => {
  assert.equal(wdDiff(parse('2026-01-05'), parse('2026-01-09'), CAL), 4)   // Mon→Fri
  assert.equal(wdDiff(parse('2026-01-09'), parse('2026-01-12'), CAL), 1)   // Fri→Mon, weekend free
  assert.equal(wdDiff(parse('2026-01-09'), parse('2026-01-05'), CAL), -4)  // reversed sign
  assert.equal(wdDiff(parse('2026-01-05'), parse('2026-01-05'), CAL), 0)
})

test('workingDaysInclusive is the inverse of addWorkingDays', () => {
  for (const [start, days] of [['2026-01-05', 1], ['2026-01-05', 5], ['2026-01-08', 4], ['2026-01-06', 10]]) {
    const end = addWorkingDays(parse(start), days, CAL)
    assert.equal(workingDaysInclusive(parse(start), end, CAL), days,
      `round-trip ${start} +${days}d`)
  }
})

test('workingDaysInclusive: weekend-only span counts zero', () => {
  assert.equal(workingDaysInclusive(parse('2026-01-10'), parse('2026-01-11'), CAL), 0)
})

/* ---------------- edge cases ---------------- */

test('addWorkingDays with 0 or negative days = next working day (milestone)', () => {
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 0, CAL)), '2026-01-05')  // Mon stays
  assert.equal(iso(addWorkingDays(parse('2026-01-10'), 0, CAL)), '2026-01-12')  // Sat → Mon
  assert.equal(iso(addWorkingDays(parse('2026-01-10'), -3, CAL)), '2026-01-12')
})

test('addWorkingDays starting on a weekend counts from the next working day', () => {
  // Sat + 2d → Mon, Tue... inclusive: Mon=1, Tue=2 → Tue
  assert.equal(iso(addWorkingDays(parse('2026-01-10'), 2, CAL)), '2026-01-13')
})

test('subWorkingDays steps over a holiday', () => {
  // 2 working days before Fri 01-09 with Thu 01-08 off: Wed(1), Tue(2) → Tue 01-06
  assert.equal(iso(subWorkingDays(parse('2026-01-09'), 2, CAL_EX)), '2026-01-06')
})

test('wdDiff respects a working-Saturday exception', () => {
  // Fri 01-09 → Mon 01-12 normally 1 working day between; with Sat 01-10 working it is 2
  assert.equal(wdDiff(parse('2026-01-09'), parse('2026-01-12'), CAL_EX), 2)
})

test('elapsed-day unit: inclusive count matches elapsed arithmetic', () => {
  const end = addWorkingDays(parse('2026-01-09'), 4, CAL, 'ed') // Fri + 4ed → Mon
  assert.equal(iso(end), '2026-01-12')
  assert.equal(workingDaysInclusive(parse('2026-01-09'), end, CAL, 'ed'), 4, 'ed round-trip')
})

test('a calendar with a Mon–Sat working week', () => {
  const SIX = { workingDays: new Set([1, 2, 3, 4, 5, 6]), exceptions: new Map() }
  assert.equal(isWorking(parse('2026-01-10'), SIX), true, 'Saturday works')
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 6, SIX)), '2026-01-10', 'Mon + 6d = Sat')
})

test('long span: 60 working days crosses 12 weekends exactly', () => {
  const end = addWorkingDays(parse('2026-01-05'), 60, CAL)
  assert.equal(workingDaysInclusive(parse('2026-01-05'), end, CAL), 60)
  // 60 working days from a Monday = 12 whole weeks − 1 day
  assert.equal(iso(end), '2026-03-27')
})

test('hour durations: convert against the working-day length, dates stay day-granular', () => {
  // 4h at 8h/day fits one day; 12h needs two; 12h at 12h/day fits one
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 4, CAL, 'h', 8)), '2026-01-05')
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 12, CAL, 'h', 8)), '2026-01-06')
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 12, CAL, 'h', 12)), '2026-01-05')
  // 40h at 8h/day = a full week: Mon → Fri
  assert.equal(iso(addWorkingDays(parse('2026-01-05'), 40, CAL, 'h', 8)), '2026-01-09')
  // hour spans skip weekends like any working-day span: Fri + 16h → Mon
  assert.equal(iso(addWorkingDays(parse('2026-01-09'), 16, CAL, 'h', 8)), '2026-01-12')
  assert.equal(durationDays(0, 'h', 8), 0, '0h milestone')
  assert.equal(durationDays(1, 'h', 8), 1, 'any positive hours span at least one day')
})
