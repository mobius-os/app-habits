import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  VALUE, frequencyToFloat, isSuccess, dayCompletion,
  computeScores, strength, currentStreak, bestStreaks,
  timerLiveElapsedMs, timerTargetReachedMs,
} from './domain.js';

// --- tiny date helper (mirrors domain's UTC string math) ---
const DAY = 86400000;
function d(base, offset) {
  const [y, m, dd] = base.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, dd) + offset * DAY);
  return dt.toISOString().slice(0, 10);
}
const TODAY = '2024-03-31';

const dailyBool = { type: 'YES_NO', freqNum: 1, freqDen: 1 };
const weekly3 = { type: 'YES_NO', freqNum: 3, freqDen: 7 };
const numAtLeast = { type: 'NUMERICAL', targetType: 'AT_LEAST', targetValue: 2, freqNum: 1, freqDen: 1, unit: 'mi' };
const numAtMost = { type: 'NUMERICAL', targetType: 'AT_MOST', targetValue: 2, freqNum: 1, freqDen: 1, unit: 'cig' };

function perfect(base, days) {
  const e = {};
  for (let i = 0; i < days; i++) e[d(base, -i)] = VALUE.YES_MANUAL;
  return e;
}

test('frequencyToFloat', () => {
  assert.equal(frequencyToFloat(dailyBool), 1);
  assert.ok(Math.abs(frequencyToFloat(weekly3) - 3 / 7) < 1e-12);
});

test('EMA numeric anchors (daily boolean)', () => {
  // one perfect day from zero -> S = 1 - alpha, alpha = 0.5^(1/13)
  const one = strength(dailyBool, perfect(TODAY, 1), TODAY);
  assert.ok(Math.abs(one - 0.0519182) < 1e-3, `first perfect day ${one}`);
  // ~80% at 30 days, ~99% at 90 days
  const s30 = strength(dailyBool, perfect(TODAY, 30), TODAY);
  assert.ok(s30 > 0.78 && s30 < 0.82, `30-day ${s30}`);
  const s90 = strength(dailyBool, perfect(TODAY, 90), TODAY);
  assert.ok(s90 >= 0.99, `90-day ${s90}`);
});

test('SKIP is excluded from the EMA (score carries forward) and does not break the streak', () => {
  const base = { [d(TODAY, -1)]: VALUE.YES_MANUAL, [TODAY]: VALUE.SKIP };
  const sPrev = strength(dailyBool, { [d(TODAY, -1)]: VALUE.YES_MANUAL }, d(TODAY, -1));
  const sNow = strength(dailyBool, base, TODAY);
  assert.ok(Math.abs(sNow - sPrev) < 1e-12, `SKIP changed score ${sPrev} -> ${sNow}`);
  // SKIP counts as a success day for the streak
  assert.equal(currentStreak(dailyBool, base, TODAY), 2);
});

test('a single miss lowers the score gradually, not to zero', () => {
  const e = { [d(TODAY, -2)]: VALUE.YES_MANUAL, [d(TODAY, -1)]: VALUE.YES_MANUAL, [TODAY]: VALUE.NO };
  const sBeforeMiss = strength(dailyBool, e, d(TODAY, -1));
  const sAfterMiss = strength(dailyBool, e, TODAY);
  assert.ok(sAfterMiss > 0, 'not zeroed');
  assert.ok(sAfterMiss < sBeforeMiss, 'lowered');
});

test('non-daily boolean: 3 checks in a 3x/week period read as satisfied (YES_AUTO fill)', () => {
  const three = { [TODAY]: VALUE.YES_MANUAL, [d(TODAY, -3)]: VALUE.YES_MANUAL, [d(TODAY, -6)]: VALUE.YES_MANUAL };
  const c = dayCompletion(weekly3, three, TODAY);
  assert.ok(c >= 0.9, `3 checks completion ${c}`);
  const oneOnly = { [TODAY]: VALUE.YES_MANUAL };
  const c1 = dayCompletion(weekly3, oneOnly, TODAY);
  assert.ok(c1 < 0.5 && c1 > 0, `1 check completion ${c1}`);
});

test('non-daily boolean streaks use YES_AUTO fill for current and best streaks', () => {
  const friday = '2024-03-29';
  const three = {
    [d(friday, -4)]: VALUE.YES_MANUAL, // Monday
    [d(friday, -2)]: VALUE.YES_MANUAL, // Wednesday
    [friday]: VALUE.YES_MANUAL,
  };
  assert.equal(currentStreak(weekly3, three, friday), 5);
  assert.deepEqual(bestStreaks(weekly3, three, 1), [{ start: d(friday, -4), end: friday, length: 5 }]);
});

test('numerical AT_LEAST completion fraction', () => {
  assert.ok(Math.abs(dayCompletion(numAtLeast, { [TODAY]: 1000 }, TODAY) - 0.5) < 1e-9); // 1.0 of target 2
  assert.equal(dayCompletion(numAtLeast, { [TODAY]: 2000 }, TODAY), 1);                  // hit target
  assert.equal(dayCompletion(numAtLeast, { [TODAY]: 5000 }, TODAY), 1);                  // capped at 1
});

test('numerical AT_MOST: seeds at 1.0, under cap stays satisfied, over cap drops', () => {
  // no entries at all -> fully satisfied (S_0 = 1.0)
  assert.equal(strength(numAtMost, {}, TODAY), 1);
  // under the cap -> completion 1.0
  assert.equal(dayCompletion(numAtMost, { [TODAY]: 1000 }, TODAY), 1); // 1.0 <= 2
  // over the cap -> completion 0.5, strength drops below 1
  assert.ok(Math.abs(dayCompletion(numAtMost, { [TODAY]: 3000 }, TODAY) - 0.5) < 1e-9); // 3.0 vs cap 2
  const over = strength(numAtMost, { [TODAY]: 3000 }, TODAY);
  assert.ok(over < 1 && over > 0.9, `AT_MOST over-cap strength ${over}`);
});

test('numerical SKIP is excluded from the EMA too', () => {
  assert.equal(dayCompletion(numAtLeast, { [TODAY]: VALUE.SKIP }, TODAY), null);
  assert.equal(isSuccess(numAtLeast, VALUE.SKIP), true);
  assert.equal(currentStreak(numAtLeast, { [d(TODAY, -1)]: 2000, [TODAY]: VALUE.SKIP }, TODAY), 2);
});

test('numerical AT_MOST target 0 ("none is success"): 0 scores 1, any amount scores 0 (no NaN)', () => {
  const abstain = { type: 'NUMERICAL', targetType: 'AT_MOST', targetValue: 0, freqNum: 1, freqDen: 1, unit: 'cig' };
  assert.equal(dayCompletion(abstain, { [TODAY]: 0 }, TODAY), 1);     // logged exactly 0 -> success
  assert.equal(dayCompletion(abstain, { [TODAY]: 3000 }, TODAY), 0);  // any positive amount -> miss
  const s = strength(abstain, { [TODAY]: 0 }, TODAY);
  assert.ok(Number.isFinite(s), `strength must not be NaN, got ${s}`);
  assert.equal(s, 1);
});

test('currentStreak returns an integer length', () => {
  const e = perfect(TODAY, 5);
  const cs = currentStreak(dailyBool, e, TODAY);
  assert.ok(Number.isInteger(cs));
  assert.equal(cs, 5);
  // a NO today breaks it
  assert.equal(currentStreak(dailyBool, { ...e, [TODAY]: VALUE.NO }, TODAY), 0);
});

test('currentStreak lapses to 0 once the last success is older than yesterday', () => {
  // a single success 11 days ago, nothing since -> not a current streak
  assert.equal(currentStreak(dailyBool, { [d(TODAY, -11)]: VALUE.YES_MANUAL }, TODAY), 0);
  // a run through yesterday with today still unlogged is in progress
  const throughYesterday = { [d(TODAY, -2)]: VALUE.YES_MANUAL, [d(TODAY, -1)]: VALUE.YES_MANUAL };
  assert.equal(currentStreak(dailyBool, throughYesterday, TODAY), 2);
});

test('currentStreak ignores stray future-dated entries', () => {
  const e = {};
  for (let i = 0; i < 7; i++) e[d(TODAY, -i)] = VALUE.YES_MANUAL; // 7-day run ending today
  e[d(TODAY, 5)] = VALUE.YES_MANUAL;                              // a stray future log
  assert.equal(currentStreak(dailyBool, e, TODAY), 7);
});

test('bestStreaks: longest n, most-recent-end tiebreak', () => {
  // streak A (len 5) ends 2024-01-05; streak B (len 3) ends 2024-02-12
  const e = {};
  for (let i = 0; i < 5; i++) e[d('2024-01-05', -i)] = VALUE.YES_MANUAL;
  for (let i = 0; i < 3; i++) e[d('2024-02-12', -i)] = VALUE.YES_MANUAL;
  const top = bestStreaks(dailyBool, e, 2);
  assert.equal(top.length, 2);
  assert.equal(top[0].length, 5);
  assert.equal(top[1].length, 3);
  // tiebreak: two equal-length streaks -> most recent end first
  const t = {};
  for (let i = 0; i < 2; i++) t[d('2024-01-02', -i)] = VALUE.YES_MANUAL; // ends 01-02
  for (let i = 0; i < 2; i++) t[d('2024-03-02', -i)] = VALUE.YES_MANUAL; // ends 03-02
  const tied = bestStreaks(dailyBool, t, 2);
  assert.equal(tied[0].end, '2024-03-02');
});

// --- in-app timer (Today's stopwatch) ---

test('timerLiveElapsedMs: no record, or a record for a different day, reads as zero', () => {
  assert.equal(timerLiveElapsedMs(null, TODAY, Date.now()), 0);
  assert.equal(timerLiveElapsedMs(undefined, TODAY, Date.now()), 0);
  // A day rollover: yesterday's record — running or not — never bleeds into
  // today's stopwatch, even if it was left running overnight.
  const yesterday = d(TODAY, -1);
  assert.equal(timerLiveElapsedMs({ date: yesterday, elapsedMs: 90_000, runningSince: null }, TODAY, Date.now()), 0);
  assert.equal(timerLiveElapsedMs({ date: yesterday, elapsedMs: 0, runningSince: Date.now() - 5000 }, TODAY, Date.now()), 0);
});

test('timerLiveElapsedMs: paused reads the committed elapsedMs; running adds the wall-clock delta', () => {
  const now = Date.now();
  assert.equal(timerLiveElapsedMs({ date: TODAY, elapsedMs: 42_000, runningSince: null }, TODAY, now), 42_000);
  assert.equal(
    timerLiveElapsedMs({ date: TODAY, elapsedMs: 10_000, runningSince: now - 30_000 }, TODAY, now),
    40_000,
  );
});

test('timerTargetReachedMs: only true once elapsed reaches a positive target', () => {
  const timerHabit = { type: 'NUMERICAL', useTimer: true, targetType: 'AT_LEAST', targetValue: 15, unit: 'min' };
  assert.equal(timerTargetReachedMs(timerHabit, 14 * 60_000), false);
  assert.equal(timerTargetReachedMs(timerHabit, 15 * 60_000), true);
  assert.equal(timerTargetReachedMs(timerHabit, 20 * 60_000), true);
  // No target (0/undefined) can never auto-complete from the timer alone.
  assert.equal(timerTargetReachedMs({ ...timerHabit, targetValue: 0 }, 999_999), false);
  assert.equal(timerTargetReachedMs({ ...timerHabit, targetValue: undefined }, 999_999), false);
});

test('a zero minimum needs a logged day, never a division by zero in the score', () => {
  const habit = { ...numAtLeast, targetValue: 0 };
  assert.equal(dayCompletion(habit, {}, TODAY), 0);
  assert.equal(dayCompletion(habit, { [TODAY]: 0 }, TODAY), 1);
  assert.equal(dayCompletion(habit, { [TODAY]: VALUE.SKIP }, TODAY), null);
  const scores = computeScores(habit, { [TODAY]: 1000 }, d(TODAY, -2), TODAY);
  assert.ok(scores.every(({ score }) => score >= 0 && score <= 1));
  assert.ok(scores.at(-1).score > 0);
});

test('a backwards clock cannot undo elapsed time or postpone a reached target', () => {
  const timer = { date: TODAY, elapsedMs: 60000, runningSince: 5000 };
  const elapsed = timerLiveElapsedMs(timer, TODAY, 4000);
  assert.equal(elapsed, 60000);
  assert.equal(timerTargetReachedMs({ targetValue: 1 }, elapsed), true);
  assert.equal(timerLiveElapsedMs({ ...timer, runningSince: 0 }, TODAY, 500), 60500);
});
