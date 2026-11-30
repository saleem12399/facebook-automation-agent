// AutoPilot AI — service worker (Web Push).
// Served at /sw.js (root scope). Shows the notification on a `push`
// event; tapping it opens/focuses the dashboard.
// NOTE: Web Push does NOT work inside the FB AutoPilot APK (Android
// WebView has no Push API) — this worker only receives pushes in a real
// browser such as Android Chrome.

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "AutoPilot AI";
  const options = {
    body: data.body || "",
    data: { url: data.url || "/" },
    tag: data.tag || "autopilot",
    // No icon/badge file exists in public/ yet — Chrome shows a default.
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      const target = new URL(url, self.location.origin);
      for (const c of list) {
        try {
          if (new URL(c.url).pathname === target.pathname) return c.focus();
        } catch (e) { /* ignore one bad client url */ }
      }
      return clients.openWindow(url);
    }),
  );
});

// If the push subscription changes (e.g. browser rotates it), the client
// re-subscribes on the next dashboard open — the Settings page re-checks
// subscription state on load, so nothing fails silently here.
self.addEventListener("pushsubscriptionchange", () => {
  // No-op by design; see comment above.
});
