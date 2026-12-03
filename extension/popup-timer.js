/** Drive a popup countdown from an absolute deadline so a hidden window keeps the same expiry. */
export function popupTimer(duration, showRemaining, expire) {
  let deadline, countdown, timeout;
  function stop() {
    clearInterval(countdown);
    clearTimeout(timeout);
  }
  function start(endsAt = Date.now() + duration) {
    stop();
    deadline = endsAt;
    const tick = () => showRemaining(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    tick();
    countdown = setInterval(tick, 1000);
    timeout = setTimeout(() => { stop(); tick(); expire(); }, Math.max(0, deadline - Date.now()));
  }
  return {
    start,
    stop,
    renew: () => start(Math.max(deadline, Date.now() + duration)),
    extend: () => { if (Date.now() < deadline) start(deadline + duration); }
  };
}
