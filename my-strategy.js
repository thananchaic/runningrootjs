const { parseArgs } = require('node:util');
const { run } = require('./runningroot');
const { detectFrame } = require('./vision');

const DEFAULT_DELAY_SECONDS = 3;
const STEP_MS = 100;
const CATCH_DISTANCE = 24;
const BUILDING_ALERT_DISTANCE = 120;
const STUCK_STEPS = 4;
const RECOVERY_STEPS = 3;
const PROGRESS_DISTANCE = 2;
const HEADINGS = [
    { angle: 0, actions: ['right'] },
    { angle: 45, actions: ['right', 'down'] },
    { angle: 90, actions: ['down'] },
    { angle: 135, actions: ['left', 'down'] },
    { angle: 180, actions: ['left'] },
    { angle: 225, actions: ['left', 'up'] },
    { angle: 270, actions: ['up'] },
    { angle: 315, actions: ['right', 'up'] }
];

function normalizeAngle(angle) {
    return ((angle % 360) + 360) % 360;
}

function angleDistance(a, b) {
    const difference = Math.abs(normalizeAngle(a) - normalizeAngle(b));
    return Math.min(difference, 360 - difference);
}

function scanHeading(bearing, attempt) {
    // Spread successive probes across the field rather than tracing a perimeter.
    return Math.round(normalizeAngle(bearing + attempt * 137.5) / 45) % HEADINGS.length;
}

function isChicken(target) {
    return target && (target.type === 'chicken' || /^chicken/i.test(target.name || ''));
}

function isBuilding(target) {
    return target?.type === 'building'
        && Number.isFinite(target.direction)
        && Number.isFinite(target.distance)
        && target.distance >= 0;
}

function findNearestChicken(state) {
    const targets = Array.isArray(state.targets) ? state.targets : [];
    return targets
        .filter(target => isChicken(target)
            && !target.caught && !target.isCaught && !target.captured
            && Number.isFinite(target.direction)
            && Number.isFinite(target.distance) && target.distance >= 0)
        .reduce((nearest, target) =>
            !nearest || target.distance < nearest.distance ? target : nearest, null);
}

function obstaclePenalty(angle, targets) {
    let penalty = 0;
    for (const target of targets || []) {
        if (!isBuilding(target) || target.distance >= BUILDING_ALERT_DISTANCE) continue;
        const alignment = 1 - angleDistance(angle, target.direction) / 55;
        if (alignment > 0) {
            const proximity = (BUILDING_ALERT_DISTANCE - target.distance)
                / BUILDING_ALERT_DISTANCE;
            penalty += proximity * alignment * 150;
        }
    }
    return penalty;
}

function chooseHeading(bearing, targets, previousHeading) {
    let bestIndex = 0;
    let bestScore = Infinity;
    for (let index = 0; index < HEADINGS.length; index += 1) {
        const heading = HEADINGS[index];
        const continuityBonus = index === previousHeading ? 5 : 0;
        const score = angleDistance(heading.angle, bearing)
            + obstaclePenalty(heading.angle, targets)
            - continuityBonus;
        if (score < bestScore) {
            bestScore = score;
            bestIndex = index;
        }
    }
    return bestIndex;
}

function buildingDistances(state) {
    return new Map((state.targets || [])
        .filter(isBuilding)
        .map(target => [target.name || target.id, target.distance])
        .filter(([name]) => name));
}

function movementProgress(before, after) {
    const current = buildingDistances(after);
    let comparableBuildings = 0;
    for (const [name, distance] of before) {
        if (!current.has(name)) continue;
        comparableBuildings += 1;
        if (Math.abs(current.get(name) - distance) >= PROGRESS_DISTANCE) return true;
    }
    return comparableBuildings ? false : null;
}

function chooseDetour(headingIndex, targets, previousDetour) {
    const candidates = [
        (headingIndex + 2) % HEADINGS.length,
        (headingIndex + 6) % HEADINGS.length,
        (headingIndex + 4) % HEADINGS.length
    ];
    return candidates.reduce((best, candidate) => {
        const score = obstaclePenalty(HEADINGS[candidate].angle, targets)
            + (candidate === previousDetour ? 30 : 0);
        return !best || score < best.score ? { index: candidate, score } : best;
    }, null).index;
}

const directions = HEADINGS.map(({ angle }) => ({
    x: Math.round(Math.cos(angle * Math.PI / 180)),
    y: Math.round(Math.sin(angle * Math.PI / 180))
}));

// Breadth-first search matches the game's equal-duration cardinal and diagonal steps.
// Follow only the first straight segment, then replan from the next rendered frame.
function route(terrain, player, target, blockedHeadings) {
    const width = terrain[0].length;
    const size = width * terrain.length;
    const start = Math.floor((player.y + 4) / 10) * width + Math.floor(player.x / 10);
    const queue = new Int32Array(size);
    const parent = new Int32Array(size).fill(-1);
    const heading = new Int8Array(size);
    const order = directions.map((_, index) => index);
    const bearing = Math.atan2(target.dy, target.dx) * 180 / Math.PI;
    order.sort((a, b) => angleDistance(HEADINGS[a].angle, bearing) - angleDistance(HEADINGS[b].angle, bearing));
    const clear = (x, y) => terrain[y]?.[x] === '.' && terrain[y]?.[x - 1] === '.'
        && terrain[y]?.[x + 1] === '.' && terrain[y - 1]?.[x] === '.' && terrain[y + 1]?.[x] === '.';
    let tail = 1;
    queue[0] = start;
    parent[start] = start;
    let best = start;
    let closest = Infinity;
    for (let head = 0; head < tail; head++) {
        const cell = queue[head];
        const x = cell % width;
        const y = Math.floor(cell / width);
        const distance = Math.hypot(x * 10 + 5 - player.x - target.dx, y * 10 + 5 - player.y - 4 - target.dy);
        if (distance < closest) {
            closest = distance;
            best = cell;
            if (distance <= 23) break;
        }
        for (const index of order) {
            if (cell === start && blockedHeadings.has(index)) continue;
            const nx = x + directions[index].x;
            const ny = y + directions[index].y;
            const next = ny * width + nx;
            if (parent[next] !== -1 || !clear(nx, ny)) continue;
            if (x !== nx && y !== ny && (terrain[y][nx] !== '.' || terrain[ny][x] !== '.')) continue;
            parent[next] = cell;
            heading[next] = index;
            queue[tail++] = next;
        }
    }
    if (best === start) return null;
    let steps = 1;
    while (parent[best] !== start) {
        steps = heading[best] === heading[parent[best]] ? steps + 1 : 1;
        best = parent[best];
    }
    return { heading: heading[best], steps };
}

async function myStrategy(root, { delay = 0 } = {}) {
    let initialCount = 0;
    if (delay && root.isActive()) {
        const delayMs = Math.round((delay === true ? DEFAULT_DELAY_SECONDS : delay) * 1000);
        // Let Enable Spawn add its first egg before counting the opening batch.
        const settleMs = Math.min(300, delayMs);
        await root.wait(settleMs);
        if (!root.isActive()) return;
        const opening = await root.analyzeCanvas(detectFrame);
        initialCount = Math.max(1, opening.eggs.length + opening.chickens.length);
        if (!root.isActive()) return;
        if (delayMs > settleMs) await root.wait(delayMs - settleMs);
    }

    let missing = 0;
    let probes = 0;
    let lastBearing = null;
    let previous = null;
    const blockedHeadings = new Set();
    let lostTarget = false;
    let pendingCatch = null;
    let waitingForHatch = false;
    while (root.isActive()) {
        const { player, chickens, eggs, width, height, terrain, score, health: frameHealth }
            = await root.analyzeCanvas(detectFrame);
        if (!root.isActive()) return;
        if (!player) {
            if (++missing >= 10) throw new Error('Vision: player not detected in 10 consecutive frames');
            await root.wait(40);
            continue;
        }
        missing = 0;
        if (initialCount) {
            if (chickens.length < initialCount) {
                await root.wait(80);
                continue;
            }
            initialCount = 0;
        }
        if (pendingCatch) {
            const { before, health } = pendingCatch;
            const changed = before.filter(pixel => !score.includes(pixel)).length
                + score.filter(pixel => !before.includes(pixel)).length;
            pendingCatch = null;
            if (changed >= 7) {
                lastBearing = null;
            } else {
                // The catch animation temporarily locks turning. Reacquire before trying again.
                await root.wait(frameHealth < health ? 200 : 135);
                if (root.isActive() && !chickens.some(c => Math.hypot(c.x - player.x, c.y - player.y) < 65)) {
                    await root.action(['catch'], 45);
                }
                continue;
            }
        }
        const hatched = chickens.length > 0;
        let nearest = null;
        for (const sprite of hatched ? chickens : eggs) {
            const dx = sprite.x - player.x;
            const dy = sprite.y - (player.y + 4);
            const distance = Math.hypot(dx, dy);
            const aligned = previous && Math.hypot(previous.expectedX - dx, previous.expectedY - dy) < 45;
            const cost = distance - (aligned ? 55 : 0);
            if (!nearest || cost < nearest.cost) nearest = { dx, dy, distance, cost, aligned };
        }
        // One occluded frame should not send us back across the map.
        if (!lostTarget && ((waitingForHatch && (!nearest || nearest.distance > 85))
            || (previous && !nearest?.aligned))) {
            lostTarget = true;
            await root.wait(35);
            continue;
        }
        lostTarget = false;
        if (!nearest) {
            const center = Math.atan2(height / 2 - player.y, width / 2 - player.x) * 180 / Math.PI;
            const heading = scanHeading(lastBearing ?? center, probes++);
            await root.action(HEADINGS[heading].actions, lastBearing !== null && probes === 1 ? 60 : 180);
            previous = null;
            waitingForHatch = false;
            continue;
        }
        probes = 0;
        const { dx, dy, distance } = nearest;
        lastBearing = Math.atan2(dy, dx) * 180 / Math.PI;
        waitingForHatch = !hatched && distance < 78;
        if (waitingForHatch) {
            previous = null;
            await root.wait(30);
            continue;
        }
        if (hatched && distance <= 40) {
            const heading = Math.round(normalizeAngle(lastBearing) / 90) % 4;
            const actions = HEADINGS[heading * 2].actions;
            if (distance > 22) await root.action(actions, Math.max(20, (distance - 28) * 3));
            if (!root.isActive()) return;
            await root.action(distance > 22 ? ['catch'] : [...actions, 'catch'], 45);
            pendingCatch = { before: score, health: frameHealth };
            previous = null;
            continue;
        }
        // Reject failed exits until we move, including the first leg of an A-B-A loop.
        if (previous && Math.hypot(previous.dx - dx, previous.dy - dy) < 7) {
            blockedHeadings.add(previous.heading);
        } else if (previous?.origin && Math.hypot(previous.origin.dx - dx, previous.origin.dy - dy) < 12) {
            blockedHeadings.add(previous.origin.heading);
        } else {
            blockedHeadings.clear();
        }
        const path = route(terrain, player, nearest, blockedHeadings);
        const heading = path?.heading ?? scanHeading(lastBearing, blockedHeadings.size);
        const pixels = Math.max(10, Math.min(90, path ? path.steps * 10 : 30,
            Math.max(Math.abs(dx), Math.abs(dy)) - (hatched ? 29 : 64)));
        const direction = directions[heading];
        previous = {
            dx, dy, heading,
            origin: previous && { dx: previous.dx, dy: previous.dy, heading: previous.heading },
            expectedX: dx - direction.x * pixels,
            expectedY: dy - direction.y * pixels
        };
        await root.action(HEADINGS[heading].actions, Math.max(30, pixels * 3.2));
    }
}

async function intercept(root) {
    let lastBearing = null;
    let probes = 0;
    let previousDistance = Infinity;
    let blocked = 0;
    while (root.isActive()) {
        const state = root.perceive();
        if (state.completed || (state.entities.chicken1?.caught && state.entities.chicken2?.caught)) return;
        const sight = state.line_of_sight;
        const facing = sight && (sight.x || sight.y)
            ? Math.atan2(sight.y, sight.x) * 180 / Math.PI
            : HEADINGS.find(h => h.actions.length === 1 && h.actions[0] === state.facing)?.angle;
        const target = findNearestChicken(state);
        if (!target || !Number.isFinite(facing)) {
            lastBearing ??= (facing ?? 90) + 180;
            await root.action(HEADINGS[scanHeading(lastBearing, probes++)].actions, 90);
            continue;
        }

        probes = 0;
        lastBearing = normalizeAngle(facing + target.direction);
        const nearestAxis = Math.round(lastBearing / 90) * 90;
        // Keep the target inside the forward view while closing the larger gap.
        const bearing = angleDistance(lastBearing, nearestAxis) < 32 ? nearestAxis : lastBearing;
        let heading = Math.round(bearing / 45) % 8;
        blocked = target.distance > 40 && target.distance >= previousDistance - 1 ? blocked + 1 : 0;
        previousDistance = target.distance;
        if (blocked >= STUCK_STEPS) {
            heading = (heading + 2) % 8;
            blocked = 0;
        }
        const actions = [...HEADINGS[heading].actions];
        if (target.distance <= 32) {
            actions.push('catch');
            lastBearing = null;
        }
        await root.action(actions, Math.max(30, Math.min(90, target.distance / 2)));
    }
}

async function baseline(root) {
    let probes = 0;
    let lastBearing = 0;
    let previousHeading = null;
    let previousDetour = null;
    let blockedSteps = 0;
    let recoveryHeading = null;
    let recoverySteps = 0;

    while (root.isActive()) {
        const state = root.perceive();
        if (state.completed) return;

        const chickens = ['chicken1', 'chicken2'].map(name => state.entities[name]);
        if (chickens.every(chicken => chicken?.caught)) {
            console.log('Chicken1 and Chicken2 caught.');
            return;
        }

        const target = findNearestChicken(state);
        const recovering = recoverySteps > 0;
        if (target) {
            lastBearing = target.direction;
            probes = 0;
        }
        const desiredBearing = target ? lastBearing : HEADINGS[scanHeading(lastBearing, probes++)].angle;
        const headingIndex = recovering
            ? recoveryHeading
            : chooseHeading(desiredBearing, state.targets, previousHeading);
        const heading = HEADINGS[headingIndex];
        previousHeading = headingIndex;

        const catchChicken = target
            && target.distance <= CATCH_DISTANCE
            && angleDistance(heading.angle, target.direction) <= 45;
        await root.action(
            catchChicken ? [...heading.actions, 'catch'] : heading.actions,
            STEP_MS
        );

        if (recovering) recoverySteps -= 1;

        if (!root.isActive()) return;
        const after = root.perceive();
        const progress = movementProgress(buildingDistances(state), after);
        if (progress === true || progress === null) {
            blockedSteps = 0;
        } else {
            blockedSteps += 1;
        }

        if (blockedSteps >= STUCK_STEPS) {
            recoveryHeading = chooseDetour(
                headingIndex,
                after.targets,
                previousDetour
            );
            previousDetour = recoveryHeading;
            recoverySteps = RECOVERY_STEPS;
            blockedSteps = 0;
            console.log(
                `[search] No movement detected; detouring ${HEADINGS[recoveryHeading].actions.join('+')}.`
            );
        }
    }
}

function parseRunArgs(args, benchmark = false) {
    const options = { delay: { type: 'string', default: '0' } };
    if (benchmark) options.spawn = { type: 'boolean' };
    const { values, positionals } = parseArgs({
        args: args.map((arg, index) => {
            const next = args[index + 1];
            if (arg === '--delay' && (next === undefined || next.startsWith('--') || (benchmark && next === 'vision'))) {
                return `--delay=${DEFAULT_DELAY_SECONDS}`;
            }
            return arg;
        }),
        options,
        allowPositionals: benchmark
    });
    const delay = Number(values.delay);
    if (!/^(?:\d+\.?\d*|\.\d+)$/.test(values.delay) || delay * 1000 > 2_147_483_647) {
        throw new RangeError('--delay must be a non-negative number of seconds within the timer limit');
    }
    return { delay, spawn: values.spawn, names: positionals };
}

async function main() {
    const { delay } = parseRunArgs(process.argv.slice(2));
    await run(root => myStrategy(root, { delay }), { keepOpen: true });
}

module.exports = { myStrategy, intercept, baseline, main, parseRunArgs };

if (require.main === module) {
    main().catch(error => {
        console.error('[strategy]', error);
        process.exitCode = 1;
    });
}
