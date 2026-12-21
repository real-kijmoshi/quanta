import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function load(file, names) {
  const source = readFileSync(new URL(`../packages/client/src/${file}`, import.meta.url), 'utf8')
    .replace(/^import\b[\s\S]*?from "[^"\n]+";\r?\n/gm, '')
    .replace(/^export /gm, '');
  const context = vm.createContext({ console });
  vm.runInContext(source, context, { filename: file });
  for (const name of names) context[name] = vm.runInContext(name, context);
  return context;
}

const timer = load('timer.js', ['TIMER_LIMIT', 'formatTime', 'remainingMs', 'startTimer', 'pauseTimer', 'resumeTimer', 'extendTimer']);
const voting = load('voting.js', ['VOTE_MAX_SEATS', 'ballotKey', 'tallyVotes', 'voteWinners', 'ballotCleanup', 'arrangePositions']);
const reactions = load('reactions.js', ['REACTIONS', 'validReaction', 'createLimiter']);
const laser = load('laser.js', ['validLaserData', 'laserPointBatch']);
const session = load('session.js', ['sessionSend', 'spotlightPayload', 'validSpotlight', 'spotlightTarget']);

assert.equal(timer.formatTime(0), '0:00');
assert.equal(timer.formatTime(61000), '1:01');
assert.equal(timer.formatTime(3600000), '60:00');
assert.equal(timer.formatTime(-500), '0:00');
assert.equal(timer.TIMER_LIMIT, 86400000);

const paused = { id: 'a', running: false, left: 5000 };
assert.equal(timer.remainingMs(paused, null, 1000), 5000);
const running = { id: 'a', running: true, endsAt: 11000, left: 10000 };
assert.equal(timer.remainingMs(running, null, 1000), 10000);
assert.equal(timer.remainingMs(running, { id: 'a', left: 5000, at: 1000 }, 2000), 4000);
assert.equal(timer.remainingMs(running, { id: 'b', left: 1, at: 1 }, 1000), 10000);

const started = timer.startTimer('t1', 60000, 1000);
assert.equal(started.id, 't1');
assert.equal(started.duration, 60000);
assert.equal(started.left, 60000);
assert.equal(started.endsAt, 61000);
assert.equal(started.running, true);
assert.equal(timer.startTimer('t1', 999999999).duration, timer.TIMER_LIMIT);

const stopped = timer.pauseTimer(started, null, 31000);
assert.equal(stopped.running, false);
assert.equal(stopped.left, 30000);
const resumed = timer.resumeTimer(stopped, 5000);
assert.equal(resumed.running, true);
assert.equal(resumed.endsAt, 35000);
assert.equal(timer.resumeTimer({ ...stopped, left: 0 }, 5000).running, false);
assert.equal(timer.extendTimer(started).endsAt, 121000);
assert.equal(timer.extendTimer(stopped).left, 90000);
assert.equal(timer.extendTimer(null), null);

assert.equal(voting.ballotKey('v1', 'p1'), 'ballot:v1:p1');
assert.equal(voting.VOTE_MAX_SEATS, 10);
const settings = {
  'ballot:v1:p1': { a: 2, b: 1 },
  'ballot:v1:p2': { a: 1 },
  'ballot:v2:p1': { a: 9 },
  'ballot:v1:p3': null,
  background: 'dots',
};
const tally = voting.tallyVotes(settings, { id: 'v1' });
assert.equal(tally.totals.get('a'), 3);
assert.equal(tally.totals.get('b'), 1);
assert.equal(tally.totals.size, 2);
assert.equal(tally.voters, 2);
assert.equal(tally.ballots, 4);
assert.equal(voting.tallyVotes(settings, null).voters, 0);
assert.equal(JSON.stringify(voting.voteWinners({ totals: new Map([['a', 3], ['b', 3], ['c', 1]]) })), '["a","b"]');
assert.equal(voting.voteWinners({ totals: new Map([['a', 0]]) }).length, 0);
const cleanup = voting.ballotCleanup({ id: 'v1' }, settings);
assert.equal(JSON.stringify(Object.keys(cleanup).sort()), '["ballot:v1:p1","ballot:v1:p2","ballot:v1:p3"]');
assert.equal(Object.values(cleanup).every((value) => value === null), true);

const cards = [
  { id: 'a', x: 0, y: 0, w: 100, h: 50 },
  { id: 'b', x: 300, y: 200, w: 100, h: 50 },
  { id: 'c', x: 20, y: 40, w: 80, h: 40 },
  { id: 'd', x: 40, y: 80, w: 60, h: 30 },
];
const arranged = voting.arrangePositions(cards);
assert.equal(arranged.get('a').x, 0);
assert.equal(arranged.get('a').y, 0);
assert.equal(arranged.get('b').x, 132);
assert.equal(arranged.get('b').y, 0);
assert.equal(arranged.get('c').x, 0);
assert.equal(arranged.get('c').y, 82);
assert.equal(arranged.get('d').x, 132);
assert.equal(arranged.get('d').y, 82);
assert.equal(voting.arrangePositions([]).size, 0);

assert.equal(reactions.REACTIONS.includes('🎉'), true);
assert.equal(JSON.stringify(reactions.validReaction({ emoji: '👍', x: 1, y: 2 })), '{"emoji":"👍","x":1,"y":2}');
assert.equal(reactions.validReaction({ emoji: '🍕', x: 1, y: 2 }), null);
assert.equal(reactions.validReaction({ emoji: '👍', x: NaN, y: 2 }), null);
assert.equal(reactions.validReaction({ emoji: '👍', x: 1e9, y: 2 }), null);
assert.equal(reactions.validReaction(null), null);
const limiter = reactions.createLimiter(2, 1000);
assert.equal(limiter(0), true);
assert.equal(limiter(1), true);
assert.equal(limiter(2), false);
assert.equal(limiter(1500), true);

assert.equal(JSON.stringify(laser.validLaserData({ points: [[0, 0], [1, 2]] })), '[[0,0],[1,2]]');
assert.equal(laser.validLaserData({ points: [] }), null);
assert.equal(laser.validLaserData({ points: Array.from({ length: 25 }, () => [0, 0]) }), null);
assert.equal(laser.validLaserData({ points: [[0, NaN]] }), null);
assert.equal(laser.validLaserData({ points: [[0]] }), null);
assert.equal(JSON.stringify(laser.laserPointBatch([[1.234, 2.345], [3.456, 4.567], [5, 6]], 2)), '[[1.2,2.3],[3.5,4.6]]');
assert.equal(laser.laserPointBatch([[1, 2]], 2).length, 1);
assert.equal(laser.laserPointBatch([['x', 2]]), null);
assert.equal(laser.laserPointBatch([]), null);

let sent = null;
assert.equal(session.sessionSend({ sendSignal: (kind, data) => { sent = { kind, data }; } }, 'reaction', { x: 1 }), true);
assert.equal(sent.kind, 'reaction');
assert.equal(sent.data.x, 1);
assert.equal(session.sessionSend({}, 'reaction', {}), false);
assert.equal(session.sessionSend(null, 'reaction', {}), false);
assert.equal(session.sessionSend({ sendSignal: () => { throw new Error('offline'); } }, 'reaction', {}), false);

const payload = session.spotlightPayload({ width: 800, height: 600 }, { x: 0, y: 0, zoom: 1 });
assert.equal(payload.cx, 400);
assert.equal(payload.cy, 300);
assert.equal(payload.w, 800);
assert.equal(payload.h, 600);
const zoomed = session.spotlightPayload({ width: 800, height: 600 }, { x: -100, y: -50, zoom: 2 });
assert.equal(zoomed.cx, 250);
assert.equal(zoomed.cy, 175);
assert.equal(zoomed.w, 400);
assert.equal(zoomed.h, 300);
assert.equal(session.validSpotlight({ cx: 0, cy: 0, w: 100, h: 50 }).w, 100);
assert.equal(session.validSpotlight({ cx: 0, cy: 0, w: 0, h: 50 }), null);
assert.equal(session.validSpotlight({ cx: NaN, cy: 0, w: 100, h: 50 }), null);
const target = session.spotlightTarget({ width: 800, height: 600 }, { cx: 0, cy: 0, w: 1600, h: 1200 });
assert.equal(target.zoom, 0.5);
assert.equal(target.x, 400);
assert.equal(target.y, 300);
const clamped = session.spotlightTarget({ width: 800, height: 600 }, { cx: 0, cy: 0, w: 0.01, h: 0.01 });
assert.equal(clamped.zoom, 8);

console.log('session-test: timer, voting, reactions, laser, spotlight ok');
