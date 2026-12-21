import { el, on, prefs, setPrefs, uid } from "./core.js";

export const TIMER_LIMIT = 24 * 60 * 60 * 1000;

export function formatTime(ms) {
  const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function remainingMs(timer, anchor, now = Date.now()) {
  if (!timer) return 0;
  const left = Number(timer.left);
  if (!timer.running) return Math.max(0, Number.isFinite(left) ? left : 0);
  if (anchor && anchor.id === timer.id && Number.isFinite(anchor.left) && Number.isFinite(anchor.at)) {
    return Math.max(0, anchor.left - (now - anchor.at));
  }
  const endsAt = Number(timer.endsAt);
  if (Number.isFinite(endsAt)) return Math.max(0, endsAt - now);
  return Math.max(0, Number.isFinite(left) ? left : 0);
}

export function startTimer(id, duration, now = Date.now()) {
  const span = Math.min(TIMER_LIMIT, Math.max(1000, Math.round(Number(duration) || 0)));
  return { id, duration: span, endsAt: now + span, left: span, running: true };
}

export function pauseTimer(timer, anchor, now = Date.now()) {
  if (!timer) return null;
  return { ...timer, running: false, left: remainingMs(timer, anchor, now) };
}

export function resumeTimer(timer, now = Date.now()) {
  if (!timer) return null;
  const left = Math.max(0, Number(timer.left) || 0);
  return { ...timer, left, running: left > 0, endsAt: now + left };
}

export function extendTimer(timer, extra = 60000) {
  if (!timer) return null;
  const add = Math.max(0, Math.round(Number(extra) || 0));
  if (timer.running) {
    const endsAt = Number(timer.endsAt);
    return {
      ...timer,
      duration: (Number(timer.duration) || 0) + add,
      endsAt: (Number.isFinite(endsAt) ? endsAt : Date.now()) + add,
    };
  }
  return {
    ...timer,
    duration: (Number(timer.duration) || 0) + add,
    left: Math.max(0, Number(timer.left) || 0) + add,
  };
}

export function mountTimer(ctx, host) {
  let anchor = null;
  let driver = null;
  let chimed = "";
  let lastSend = 0;
  let interval = null;
  let audio = null;

  const presets = el("div", { class: "seg timer-presets", role: "group", "aria-label": "Timer length" }, [1, 3, 5, 10].map((minutes) =>
    el("button", { type: "button", dataset: { minutes: String(minutes) }, text: `${minutes} min` })));
  const minutes = el("input", { class: "text-input timer-minutes", type: "number", min: "1", max: "180", value: "5", "aria-label": "Minutes" });
  const start = el("button", { class: "solid-btn", type: "button", text: "Start timer" });
  const setup = el("div", { class: "timer-setup" }, [presets, el("div", { class: "timer-custom" }, [minutes, start])]);
  const display = el("div", { class: "timer-display", text: "5:00" });
  const state = el("p", { class: "hint timer-status" });
  const pause = el("button", { class: "ghost-btn small", type: "button", text: "Pause" });
  const plus = el("button", { class: "ghost-btn small", type: "button", text: "+1 minute" });
  const stop = el("button", { class: "ghost-btn small danger", type: "button", text: "Stop" });
  const live = el("div", { class: "timer-live", hidden: true }, [display, state, el("div", { class: "timer-actions" }, [pause, plus, stop])]);
  const sound = el("input", { type: "checkbox" });
  sound.checked = prefs("sessionTimerSound", true) !== false;
  const soundLabel = el("label", { class: "timer-sound hint" }, [sound, el("span", { text: "Chime when time is up" })]);
  const readonly = el("p", { class: "hint", hidden: true, text: "View only — only editors can start a timer." });
  const pillText = el("span", { class: "session-pill-text" });
  const pill = el("button", { class: "session-pill", id: "timerPill", type: "button", hidden: true, "aria-label": "Open session tools" }, [
    el("i", { class: "session-dot" }),
    pillText,
  ]);
  host.append(setup, live, soundLabel, readonly);
  ctx.top.append(pill);
  pill.addEventListener("click", () => ctx.open());

  const current = () => ctx.settings().timer ?? null;

  function paint(timer, left) {
    const done = left <= 0;
    const text = formatTime(left);
    if (display.textContent !== text) display.textContent = text;
    display.classList.toggle("done", done);
    const label = done ? "Time's up" : timer.running ? "Running" : "Paused";
    if (state.textContent !== label) state.textContent = label;
    const action = timer.running ? "Pause" : "Resume";
    if (pause.textContent !== action) pause.textContent = action;
    pill.hidden = false;
    pill.classList.toggle("is-paused", !timer.running);
    pill.classList.toggle("is-done", done);
    const caption = done ? "Time's up" : `Timer ${text}`;
    if (pillText.textContent !== caption) pillText.textContent = caption;
  }

  function render() {
    const timer = current();
    const readOnly = ctx.readOnly();
    readonly.hidden = !readOnly;
    if (!timer) {
      setup.hidden = readOnly;
      live.hidden = true;
      pill.hidden = true;
      stopTicker();
      return;
    }
    setup.hidden = true;
    live.hidden = false;
    for (const button of [pause, plus, stop]) button.disabled = readOnly;
    paint(timer, remainingMs(timer, anchor, Date.now()));
    if (timer.running) startTicker();
    else stopTicker();
  }

  function startTicker() {
    if (!interval) interval = setInterval(tick, 250);
  }

  function stopTicker() {
    if (!interval) return;
    clearInterval(interval);
    interval = null;
  }

  function tick() {
    const timer = current();
    if (!timer) {
      stopTicker();
      return;
    }
    const now = Date.now();
    const left = remainingMs(timer, anchor, now);
    if (timer.running && left <= 0) {
      if (driver && driver.id === timer.id) {
        driver = null;
        anchor = { id: timer.id, left: 0, at: now };
        ctx.send("timer-tick", { id: timer.id, left: 0 });
        ctx.patch({ timer: { ...timer, running: false, left: 0 } });
      }
      chime(timer.id);
      render();
      return;
    }
    if (driver && driver.id === timer.id && timer.running && now - lastSend >= 1000) {
      lastSend = now;
      ctx.send("timer-tick", { id: timer.id, left });
    }
    paint(timer, left);
  }

  function chime(id) {
    if (chimed === id) return;
    chimed = id;
    if (prefs("sessionTimerSound", true) === false) return;
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return;
      audio = audio && audio.state !== "closed" ? audio : new Audio();
      if (audio.resume) audio.resume().catch(() => {});
      const now = audio.currentTime;
      [660, 880, 1100].forEach((frequency, index) => {
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        oscillator.type = "sine";
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, now + index * 0.16);
        gain.gain.exponentialRampToValueAtTime(0.08, now + index * 0.16 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + index * 0.16 + 0.34);
        oscillator.connect(gain).connect(audio.destination);
        oscillator.start(now + index * 0.16);
        oscillator.stop(now + index * 0.16 + 0.36);
      });
    } catch {}
  }

  function commit(next, drive) {
    if (ctx.readOnly()) {
      ctx.refuse();
      return;
    }
    if (!ctx.patch({ timer: next })) return;
    if (!next) {
      anchor = null;
      driver = null;
      chimed = "";
      lastSend = 0;
      stopTicker();
      render();
      return;
    }
    const now = Date.now();
    const left = next.running ? remainingMs(next, null, now) : next.left;
    anchor = { id: next.id, left, at: now };
    driver = drive && next.running ? { id: next.id } : null;
    lastSend = 0;
    render();
  }

  function begin(span) {
    if (ctx.readOnly()) return ctx.refuse();
    const duration = Math.min(180, Math.max(1, Math.round(Number(span) || 5))) * 60000;
    const timer = startTimer(uid("tm"), duration);
    if (!ctx.live()) ctx.warn("Timer is local — others won't see it until live sharing reconnects");
    chimed = "";
    commit(timer, true);
  }

  presets.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    begin(Number(button.dataset.minutes));
  });
  start.addEventListener("click", () => {
    const value = Math.min(180, Math.max(1, Math.round(Number(minutes.value) || 5)));
    minutes.value = String(value);
    begin(value);
  });
  pause.addEventListener("click", () => {
    const timer = current();
    if (!timer) return;
    if (timer.running) {
      commit(pauseTimer(timer, anchor), false);
      return;
    }
    const next = resumeTimer(timer);
    if (next?.running) chimed = "";
    commit(next, true);
  });
  plus.addEventListener("click", () => {
    const timer = current();
    if (!timer) return;
    const next = extendTimer(timer);
    if (next.running) chimed = "";
    commit(next, next.running);
  });
  stop.addEventListener("click", () => commit(null, false));
  sound.addEventListener("change", () => setPrefs("sessionTimerSound", sound.checked));

  ctx.onSignal("timer-tick", (signal) => {
    const timer = current();
    const data = signal.data ?? {};
    if (!timer || data.id !== timer.id) return;
    const left = Number(data.left);
    if (!Number.isFinite(left) || left < 0 || left > TIMER_LIMIT) return;
    anchor = { id: timer.id, left, at: Date.now() };
    if (left <= 0) chime(timer.id);
    paint(timer, left);
  });

  on("settings", () => {
    const timer = current();
    if (!timer || anchor?.id !== timer.id) {
      anchor = null;
      driver = null;
      lastSend = 0;
    } else if (!driver && timer.running) {
      anchor = null;
    }
    render();
  });
  on("board:opened", () => {
    anchor = null;
    driver = null;
    chimed = "";
    lastSend = 0;
    render();
  });

  render();
}
