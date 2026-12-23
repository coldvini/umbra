// Counts 1 → 100 one step at a time, never running ahead of real startup work.
const n = document.getElementById('n');
const fill = document.getElementById('fill');
const status = document.getElementById('status');
let shown = 1;
let target = 1;
let finished = false;

window.umbra.on('splash:progress', ({ pct, label }) => {
  target = Math.max(target, pct);
  if (label) status.textContent = label;
});

function paint() {
  n.textContent = shown;
  fill.style.width = `${shown}%`;
}

function tick() {
  let delay = 40;
  if (shown < target) {
    // Catch up to real progress quickly.
    shown += 1;
    paint();
    delay = 18;
  } else if (target < 100 && shown < Math.min(target + 9, 96)) {
    // The current startup step is still running (e.g. the account check around
    // 82%). Keep a slow trickle so the bar never dead-stops, but stay below the
    // next milestone so it can't reach 100 before startup actually finishes.
    shown += 1;
    paint();
    delay = 150;
  }
  if (shown >= 100 && !finished) {
    finished = true;
    setTimeout(() => {
      document.getElementById('card').classList.add('out');
      setTimeout(() => window.umbra.splashDone(), 420);
    }, 350);
    return;
  }
  setTimeout(tick, delay);
}
tick();
