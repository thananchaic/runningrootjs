const { run } = require('./runningroot');
const { baseline, intercept, myStrategy, parseRunArgs } = require('./my-strategy');

const LIMIT = 10_000;
const variants = { baseline, intercept, vision: myStrategy };

function measure(root, strategy, result, now = () => performance.now()) {
    const start = now();
    function observe(state) {
        if (result.outcome) return;
        const elapsed = now() - start;
        if (elapsed >= LIMIT) {
            result.outcome = 'timeout';
            return;
        }
        const { chicken1, chicken2 } = state.entities;
        if (chicken1?.caught || chicken2?.caught) result.firstMs ??= elapsed;
        if (state.completed || (chicken1?.caught && chicken2?.caught)) {
            result.bothMs = elapsed;
            result.outcome = 'caught';
        }
    }

    // run() can close the browser immediately on the terminal console event.
    const unsubscribe = root.perceive(observe);
    observe(root.perceive());
    const capped = duration => Math.max(0, Math.min(duration, LIMIT - (now() - start)));
    return strategy({
        ...root,
        isActive: () => !result.outcome && now() - start < LIMIT && root.isActive(),
        wait: duration => root.wait(capped(duration)),
        action: (actions, duration) => root.action(actions, capped(duration))
    }).finally(() => {
        unsubscribe();
        observe(root.perceive());
        result.outcome ??= 'incomplete';
    });
}

function summarize(results) {
    const times = results.filter(r => r.outcome === 'caught')
        .map(r => r.bothMs).sort((a, b) => a - b);
    const mid = Math.floor(times.length / 2);
    const medianMs = !times.length ? null : times.length % 2
        ? times[mid] : (times[mid - 1] + times[mid]) / 2;
    return { successes: times.length, attempts: results.length, medianMs };
}

async function main(args) {
    const { spawn, delay, names } = parseRunArgs(args, true);
    if (!names.length || names.length > 25 || names.some(n => !Object.hasOwn(variants, n))) {
        throw new Error(`Specify 1–25 runs using: ${Object.keys(variants).join(', ')}`);
    }
    if (delay && names.some(name => name !== 'vision')) {
        throw new Error('--delay requires the vision strategy');
    }
    const results = [];
    for (const variant of names) {
        const result = { variant, firstMs: null, bothMs: null };
        const strategy = delay ? controls => myStrategy(controls, { delay }) : variants[variant];
        await run(root => measure(root, strategy, result), { spawn });
        if (!result.outcome) throw new Error('Session ended without a measurement');
        results.push(result);
        console.log('[trial]', JSON.stringify(result));
    }
    for (const variant of new Set(names)) {
        console.log('[summary]', variant, summarize(results.filter(r => r.variant === variant)));
    }
}

module.exports = { measure, summarize };

if (require.main === module) {
    main(process.argv.slice(2)).catch(error => {
        console.error('[benchmark]', error);
        process.exitCode = 1;
    });
}
