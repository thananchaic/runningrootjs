// Playwright evaluates this function in the browser. Only sprite positions
// cross the process boundary, not the whole encoded frame.
async function detectFrame(canvas) {
    const { width, height } = canvas;
    let data = canvas.data;
    if (!data) {
        const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
        await new Promise(requestAnimationFrame);
        context.drawImage(canvas, 0, 0);
        data = context.getImageData(0, 0, width, height).data;
    }
    const prototypes = [
        { label: 'player', rgb: [156, 114, 72], minimum: 80 },
        { label: 'egg', rgb: [239, 228, 176], minimum: 24 },
        { label: 'chicken', rgb: [223, 112, 38], minimum: 8 },
        { label: 'chicken', rgb: [219, 104, 23], minimum: 8 },
        { label: 'chicken', rgb: [234, 102, 1], minimum: 8 }
    ];

    // Labeled 49x29 windows: tail, body, comb and highlight pixel counts.
    const examples = [
        { chicken: false, features: [0, 0, 0, 0] },
        { chicken: true, features: [93, 88, 24, 0] },
        { chicken: true, features: [18, 35, 2, 0] },
        { chicken: true, features: [5, 30, 7, 0] },
        { chicken: true, features: [30, 1, 7, 49] }
    ];

    function chickenPosition(center) {
        const colors = [[33, 31, 52], [216, 160, 102], [172, 49, 49], [255, 165, 112]];
        const counts = colors.map(() => 0);
        let bodyX = 0;
        let bodyY = 0;
        const cx = Math.round(center.x);
        const cy = Math.round(center.y);
        for (let y = Math.max(0, cy - 14); y <= Math.min(height - 1, cy + 14); y++) {
            for (let x = Math.max(0, cx - 24); x <= Math.min(width - 1, cx + 24); x++) {
                const i = (y * width + x) * 4;
                colors.forEach(([r, g, b], j) => {
                    if ((data[i] - r) ** 2 + (data[i + 1] - g) ** 2 + (data[i + 2] - b) ** 2 < 225) {
                        counts[j]++;
                        if (j === 1 || j === 3) {
                            bodyX += x;
                            bodyY += y;
                        }
                    }
                });
            }
        }
        const score = sample => sample.features.reduce((sum, n, i) => sum + (counts[i] - n) ** 2, 0);
        const match = examples.reduce((best, sample) => score(sample) < score(best) ? sample : best);
        const count = counts[1] + counts[3];
        if (!match.chicken || !count) return null;
        return { x: bodyX / count, y: bodyY / count };
    }

    const clusters = [];
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        if (r < 146 || (r > 166 && r < 213)) continue;
        let best = null;
        let distance = 101;
        for (const sample of prototypes) {
            const [red, green, blue] = sample.rgb;
            const score = (r - red) ** 2 + (data[i + 1] - green) ** 2 + (data[i + 2] - blue) ** 2;
            if (score < distance) {
                distance = score;
                best = sample;
            }
        }
        if (!best) continue;
        const x = (i / 4) % width;
        const y = Math.floor(i / 4 / width);
        if (y > height * 0.91 && x > width * 0.4 && x < width * 0.6) continue;
        const radius = best.label === 'player' ? 32 : 14;
        let group = clusters.find(c => c.sample.label === best.label
            && Math.abs(c.x - x) <= radius && Math.abs(c.y - y) <= radius);
        if (!group) {
            group = { sample: best, x, y, count: 0 };
            clusters.push(group);
        }
        group.count += 1;
        group.x += (x - group.x) / group.count;
        group.y += (y - group.y) / group.count;
    }
    const sprites = clusters.filter(c => c.count >= c.sample.minimum)
        .sort((a, b) => b.count - a.count);
    const position = ({ x, y }) => ({ x, y });
    const player = sprites.find(c => c.sample.label === 'player');
    const chickens = sprites.filter(c => c.sample.label === 'chicken').map(chickenPosition).filter(Boolean);
    const eggs = sprites.filter(c => c.sample.label === 'egg').map(position);

    // A coarse grass mask keeps buildings and water out of the route. Mask
    // moving sprites so the player and the destination don't become walls.
    const terrain = [];
    for (let y = 5; y < height; y += 10) {
        let row = '';
        for (let x = 5; x < width; x += 10) {
            if (player && Math.abs(x - player.x) < 20 && Math.abs(y - player.y) < 26) {
                row += '.';
                continue;
            }
            let grass = 0;
            for (let sy = y - 3; sy <= y + 3; sy += 3) {
                for (let sx = x - 3; sx <= x + 3; sx += 3) {
                    const i = (sy * width + sx) * 4;
                    if (data[i + 1] > 85 && data[i + 1] > data[i] * 1.2
                        && data[i + 1] > data[i + 2] * 1.25) grass++;
                }
            }
            row += grass >= 4 || chickens.some(c => Math.abs(c.x - x) < 16 && Math.abs(c.y - y) < 16)
                ? '.' : '#';
        }
        terrain.push(row);
    }
    // Compare just the white strokes of the score digit, not its translucent background.
    const score = [];
    const left = Math.floor(width / 2) + 34;
    for (let y = height - 44; y < height - 32; y++) {
        for (let x = left; x < left + 10; x++) {
            const i = (y * width + x) * 4;
            if (Math.min(data[i], data[i + 1], data[i + 2]) > 242) score.push(i);
        }
    }
    let health = 0;
    for (let center = 32; center <= 192; center += 40) {
        let red = 0;
        for (let y = 20; y < 46; y++) {
            for (let x = center - 14; x < center + 14; x++) {
                const i = (y * width + x) * 4;
                if (data[i] > 195 && data[i + 1] < 140 && data[i] > data[i + 1] * 1.6) red++;
            }
        }
        health += red > 220 ? 2 : red > 75 ? 1 : 0;
    }
    return { player: player && position(player), chickens, eggs, width, height, terrain, score, health };
}

module.exports = { detectFrame };
