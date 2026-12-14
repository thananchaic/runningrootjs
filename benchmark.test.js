const test = require('node:test');
const assert = require('node:assert/strict');
const { measure, summarize } = require('./benchmark');
const { intercept, myStrategy, parseRunArgs } = require('./my-strategy');

test('vision ignores a roof-colored distractor and catches using only pixels', async () => {
    const image = { width: 160, height: 100, data: new Uint8ClampedArray(160 * 100 * 4) };
    function rect(x, y, w, h, rgb) {
        for (let row = y; row < y + h; row++) {
            for (let col = x; col < x + w; col++) {
                image.data.set([...rgb, 255], (row * image.width + col) * 4);
            }
        }
    }
    rect(60, 40, 20, 10, [156, 114, 72]);
    rect(49, 45, 7, 7, [223, 112, 38]);
    rect(93, 45, 7, 7, [223, 112, 38]);
    rect(82, 45, 9, 9, [33, 31, 52]);
    rect(92, 52, 10, 9, [216, 160, 102]);
    const actions = [];
    await myStrategy({
        isActive: () => actions.length < 2,
        analyzeCanvas: analyze => analyze(image),
        action: async keys => { actions.push(keys); }
    });
    assert.deepEqual(actions, [['right'], ['catch']]);
});

function scene(chickens, score = []) {
    return {
        width: 300, height: 200, player: { x: 75, y: 101 }, chickens, eggs: [], score,
        terrain: Array(20).fill('.'.repeat(30))
    };
}

test('numeric delay keeps benchmark names separate and rejects invalid durations', () => {
    assert.deepEqual(parseRunArgs(['--delay', '2.5', '--spawn', 'vision'], true),
        { delay: 2.5, spawn: true, names: ['vision'] });
    assert.equal(parseRunArgs(['--delay', 'vision'], true).delay, 3);
    assert.equal(parseRunArgs(['--delay', '0']).delay, 0);
    assert.throws(() => parseRunArgs(['--delay', 'later']), /--delay/);
    assert.throws(() => parseRunArgs(['--delay=-1']), /--delay/);
});

test('vision waits for the entire opening batch, not later spawns', async () => {
    const first = { x: 95, y: 105 };
    const second = { x: 75, y: 25 };
    const third = { x: 150, y: 50 };
    const frames = [
        { ...scene([]), eggs: [first, second, third] },
        { ...scene([first, second]), eggs: [third] },
        scene([first, second]),
        { ...scene([first, second, third]), eggs: [{ x: 215, y: 35 }] }
    ];
    let elapsed = 0;
    let started = false;
    await myStrategy({
        isActive: () => !started,
        wait: async ms => { elapsed += ms; },
        analyzeCanvas: async () => frames.shift(),
        action: async () => {
            assert.equal(elapsed, 2660);
            assert.equal(frames.length, 0);
            started = true;
        }
    }, { delay: 2.5 });
    assert.ok(started);
});

test('vision retries an occluded miss but moves on when the counter changes', async () => {
    const close = { x: 95, y: 105 };
    const distant = { x: 75, y: 25 };
    const frames = [scene([close]), scene([distant]), scene([distant], [1, 2, 3, 4, 5, 6, 7, 8])];
    const actions = [];
    await myStrategy({
        isActive: () => actions.length < 3,
        analyzeCanvas: async () => frames.shift(),
        wait: async () => {},
        action: async keys => { actions.push(keys); }
    });
    assert.deepEqual(actions, [['right', 'catch'], ['catch'], ['up']]);
});

test('vision rounds a wall without reversing or walking through it', async () => {
    const frame = scene([{ x: 205, y: 105 }]);
    for (let y = 6; y < 20; y++) frame.terrain[y] = '.'.repeat(10) + '###' + '.'.repeat(17);
    const actions = [];
    await myStrategy({
        isActive: () => actions.length < 20 && !actions.at(-1)?.includes('catch'),
        analyzeCanvas: async () => frame,
        wait: async () => {},
        action: async (keys, duration) => {
            actions.push(keys);
            const steps = Math.round(duration / 32);
            for (let i = 0; i < steps; i++) {
                frame.player.x += keys.includes('right') ? 10 : keys.includes('left') ? -10 : 0;
                frame.player.y += keys.includes('down') ? 10 : keys.includes('up') ? -10 : 0;
                const row = frame.terrain[Math.floor((frame.player.y + 4) / 10)];
                assert.equal(row[Math.floor(frame.player.x / 10)], '.');
            }
        }
    });
    assert.ok(actions.some(keys => keys.includes('up')));
    assert.ok(!actions.some(keys => keys.includes('left')));
    assert.ok(actions.at(-1).includes('catch'));
});

test('vision stops retrying the same direction when an unseen wall blocks movement', async () => {
    const frame = scene([{ x: 215, y: 105 }]);
    const directions = [];
    await myStrategy({
        isActive: () => directions.length < 4,
        analyzeCanvas: async () => frame,
        wait: async () => {},
        action: async keys => { directions.push(keys.join('+')); }
    });
    assert.equal(new Set(directions).size, 4);
});

test('intercept steers relative to sight and catches at close range', async () => {
    const actions = [];
    const state = {
        entities: {},
        line_of_sight: { x: 0, y: -1 },
        targets: [{ name: 'Chicken', direction: 45, distance: 25 }]
    };
    await intercept({
        perceive: () => state,
        isActive: () => actions.length < 1,
        action: async keys => actions.push(keys)
    });
    assert.deepEqual(actions.at(-1), ['right', 'up', 'catch']);
});

test('tracks a moving chicken and stops catching when it disappears', async () => {
    const frames = [
        { direction: 180, distance: 200 },
        { direction: 90, distance: 20 },
        null
    ];
    const actions = [];
    await intercept({
        isActive: () => frames.length > 0,
        perceive: () => ({
            entities: {}, facing: 'right',
            targets: frames[0] ? [{ type: 'chicken', ...frames[0] }] : []
        }),
        action: async (keys, duration) => {
            actions.push({ keys, duration });
            frames.shift();
        }
    });
    assert.deepEqual(actions[0].keys, ['left']);
    assert.deepEqual(actions[1].keys, ['down', 'catch']);
    assert.ok(actions[1].duration < actions[0].duration);
    assert.ok(!actions[2].keys.includes('catch'));
});

test('records first catch and terminal completion during an action', async () => {
    let time = 500;
    let notify;
    const root = {
        perceive(callback) {
            if (!callback) return { entities: {} };
            notify = callback;
            return () => { notify = null; };
        }
    };
    const result = {};
    await measure(root, async () => {
        time += 200;
        notify({ entities: { chicken1: { caught: true } } });
        time += 350;
        notify({ completed: true, entities: {} });
        time += 100;
    }, result, () => time);
    assert.deepEqual(result, { firstMs: 200, bothMs: 550, outcome: 'caught' });
    assert.equal(notify, null);
});

test('clips final action and rejects late catches', async () => {
    let time = 0;
    const root = {
        perceive: callback => callback ? () => {} : { entities: {}, completed: time >= 10000 },
        action: async (_, duration) => { time += duration; }
    };
    const result = {};
    await measure(root, async controls => {
        time = 9990;
        await controls.action(['right'], 100);
    }, result, () => time);
    assert.equal(time, 10000);
    assert.equal(result.outcome, 'timeout');
});

test('a long opening delay cannot exceed the benchmark deadline', async () => {
    let time = 0;
    const root = {
        perceive: callback => callback ? () => {} : { entities: {} },
        isActive: () => true,
        analyzeCanvas: async () => scene([]),
        wait: async ms => { time += ms; }
    };
    const result = {};
    await measure(root, controls => myStrategy(controls, { delay: 15 }), result, () => time);
    assert.equal(time, 10000);
    assert.equal(result.outcome, 'timeout');
});

test('failures count toward attempts but not successful median', () => {
    const results = [{ outcome: 'timeout' }];
    assert.equal(summarize(results).medianMs, null);
    for (const bothMs of [30, 5, 10, 20]) results.push({ outcome: 'caught', bothMs });
    assert.deepEqual(summarize(results), { successes: 4, attempts: 5, medianMs: 15 });
});
