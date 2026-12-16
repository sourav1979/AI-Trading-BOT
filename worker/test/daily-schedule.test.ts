import { describe, expect, it } from 'vitest';
import { scheduleStep, type ScheduleInput } from '../src/lib/market';

const base: ScheduleInput = {
  trading: true, min: 9 * 60 + 15, autoSchedule: true, engineRunning: false, scheduleHeld: false,
  startedToday: false, allowed: true, limitHeld: false,
};
const at = (over: Partial<ScheduleInput>) => scheduleStep({ ...base, ...over });

describe('daily schedule (09:15–14:00 IST, trading days)', () => {
  it('does nothing when the schedule is switched off', () => {
    expect(at({ autoSchedule: false })).toBeNull();
    expect(at({ autoSchedule: false, engineRunning: true, min: 15 * 60 })).toBeNull();
  });
  it('starts the engine at 09:15 on the first tick of a trading day', () => {
    expect(at({})).toEqual({ started_today: true, engine_running: 1, schedule_held: 0 });
  });
  it('does not start before 09:15', () => {
    expect(at({ min: 9 * 60 + 14 })).toBeNull();
  });
  it('does not start again the same day after a manual stop', () => {
    expect(at({ startedToday: true, engineRunning: false, min: 10 * 60 })).toBeNull();
  });
  it('does not start without an active AI with a tested model', () => {
    expect(at({ allowed: false })).toBeNull();
  });
  it('stops the engine after 14:00 and on non-trading days', () => {
    expect(at({ engineRunning: true, startedToday: true, min: 14 * 60 + 1 })).toEqual({ engine_running: 0, schedule_held: 0 });
    expect(at({ engineRunning: true, trading: false })).toEqual({ engine_running: 0, schedule_held: 0 });
    expect(at({ engineRunning: false, startedToday: true, min: 15 * 60 })).toBeNull();
  });
  it('still runs at 14:00 exactly', () => {
    expect(at({ engineRunning: true, startedToday: true, min: 14 * 60 })).toBeNull();
  });
  it('pauses inside the window while a trade limit is reached, and remembers it', () => {
    expect(at({ engineRunning: true, startedToday: true, min: 11 * 60, limitHeld: true })).toEqual({ engine_running: 0, schedule_held: 1 });
  });
  it('starts on the first day tick even when a limit is already reached, paused', () => {
    expect(at({ limitHeld: true })).toEqual({ started_today: true, engine_running: 0, schedule_held: 1 });
  });
  it('restarts after the limit clears (a trade closed below the limit)', () => {
    expect(at({ startedToday: true, scheduleHeld: true, engineRunning: false, min: 11 * 60 })).toEqual({ engine_running: 1, schedule_held: 0 });
  });
  it('keeps the pause while the limit is still reached', () => {
    expect(at({ startedToday: true, scheduleHeld: true, engineRunning: false, min: 11 * 60, limitHeld: true })).toBeNull();
  });
  it('clears a stale pause when the window has ended', () => {
    expect(at({ startedToday: true, scheduleHeld: true, engineRunning: false, min: 14 * 60 + 5 })).toEqual({ engine_running: 0, schedule_held: 0 });
  });
});
