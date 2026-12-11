// タダイマップ Web版 のプッシュ通知用Service Worker。
// このファイルはオリジン直下(/sw.js)に置くことで、サイト全体に対する
// プッシュ通知を受け取れるようにする。

self.addEventListener("install", function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", function (event) {
  // 登録直後から、既に開いている画面もこのService Workerの制御下に置く
  // (そうしないと、開いたままの画面にpush時のメッセージが届かないことがある)
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    // 本文が無い/JSONでない場合は空のまま扱う
  }
  var title = data.title || "タダイマップ";
  var body = data.body || "";
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, {
        body: body,
        icon: "/icon.png",
        // 上部の通知マーク。Androidは形(透明部分)だけを使うため、白一色の専用画像にする
        badge: "/badge.png",
      }),
      // 画面を開いたままの場合は、通知と同時にその場で一覧を最新化させる
      self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (clientList) {
        clientList.forEach(function (client) {
          client.postMessage({ type: "tadaimap-refresh" });
        });
      }),
    ])
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var scopeUrl = self.registration.scope; // 相対URLよりも、こちらの方がiPhoneで確実に開ける
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(function (windowClients) {
        for (var i = 0; i < windowClients.length; i++) {
          var client = windowClients[i];
          if ("focus" in client) return client.focus();
        }
        return self.clients.openWindow(scopeUrl);
      })
      .catch(function () {
        // focus/openWindowが失敗しても、通知自体は消せているので何もしない
        return self.clients.openWindow(scopeUrl);
      })
  );
});
