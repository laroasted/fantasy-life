import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { initAnalytics } from "./utils/analytics";
import * as serviceWorkerRegistration from "./serviceWorkerRegistration";

initAnalytics();

const root = ReactDOM.createRoot(document.getElementById("root"));
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

// A new deployment's service worker installs into the "waiting" state but
// never actually takes over an open tab unless something tells it to —
// without this, every update sits inert until every single tab on this
// origin is fully closed and reopened, which is exactly why a just-shipped
// change can be live on the server yet invisible to someone who's had the
// app open the whole time. onUpdate fires the SKIP_WAITING message
// service-worker.js already listens for; controllerchange (the new worker
// actually taking control) then reloads once so the fresh bundle renders,
// guarded so a stray second event can't bounce the page in a loop.
//
// controllerchange also fires on a visitor's very FIRST install: there is
// no old worker, but service-worker.js calls clientsClaim(), so the brand
// new worker takes control of the already-open page. That page is already
// running the current bundle, so reloading it would just load the whole app
// a second time (doubling every first visit's requests, crawlers included).
// So only reload when the page was already controlled by a worker before
// this change, i.e. an old worker is being replaced by a new one. The
// controller is tracked (seeded at startup, updated on every change) rather
// than only captured once at load, so a tab first opened with no worker
// that stays open until the next deploy still reloads onto that deploy:
// its first change is the install (no reload), the next is a real update.
let refreshingForUpdate = false;
if ("serviceWorker" in navigator) {
  let previousController = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    const wasControlled = Boolean(previousController);
    previousController = navigator.serviceWorker.controller;
    if (!wasControlled) return;
    if (refreshingForUpdate) return;
    refreshingForUpdate = true;
    window.location.reload();
  });
}

serviceWorkerRegistration.register({
  onUpdate: (registration) => {
    if (registration.waiting) {
      registration.waiting.postMessage({ type: "SKIP_WAITING" });
    }
  },
});