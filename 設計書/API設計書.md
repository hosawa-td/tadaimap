# ただいマップ API設計書

APIサーバーが提供するエンドポイント一覧。すべてスプレッドシート（`Groups`・`Members`）への読み書きを前提とする。

## 認証方式について

ログイン画面を持たない方針のため、パスワード等による認証は行わない。代わりに、アプリの初回起動時に生成する**端末ID（`device_id`）**を、各リクエストのヘッダー（`X-Device-Id`）に付与して送信し、サーバー側は`device_id`と`member_id`の組み合わせが一致するリクエストのみを許可する。

> 本格的なセキュリティ（なりすまし防止）が必要になった場合は、`migration`フェーズでの本番DB移行時にトークン方式へ強化することを検討する。

## エンドポイント一覧

### 1. `POST /groups` — 家族グループの作成（F1）

- リクエスト：`{ "device_id": string, "name": string }`
- レスポンス：`{ "group_id": string, "member_id": string, "invite_code": string, "invite_code_expires_at": string }`
- 処理：`Groups`に新規行を追加（招待コード発行、有効期限=現在時刻+7日）。`Members`に自分を1件追加。

### 2. `POST /groups/join` — 招待コードでの参加（F2・F18）

- リクエスト：`{ "device_id": string, "invite_code": string, "name": string }`
- レスポンス：`{ "group_id": string, "member_id": string, "home": { "lat", "lng", "homeRadiusM", "buildingRadiusM" } | null }`
- エラー：招待コードが存在しない／期限切れ → `404 CODE_NOT_FOUND` または `410 CODE_EXPIRED`。**同じグループ**に既に参加済みの`device_id` → `409 ALREADY_JOINED`（別のグループへの参加は妨げない。1台の端末が複数グループに参加できるため）
- 処理：`Groups`から該当コードを検索し、有効期限内であれば以下のいずれかを行う。
  1. 同じグループ内に`name`（前後の空白を除いたもの）が完全一致する既存メンバーがいる場合：その行の`device_id`のみを今回の値に更新し、同じ`member_id`を返す（＝端末の再インストール等で復帰）。
  2. 一致するメンバーが居ない場合：`Members`に新規行を追加する。
- `home`は、上記1（復帰）でかつ自宅位置・判定範囲が登録済みの場合のみ値を持つ。アプリ版はこれを使って自宅の登録画面を省略する（F2・F3を参照）。

### 3. `GET /groups/:groupId/members` — メンバー一覧取得（F5）

- リクエスト：ヘッダーに`device_id`
- レスポンス：`{ "inviteCode": string, "nearbyLabel": string, "members": [{ "memberId", "nameOrAnonymous", "isMe", "status": "home"|"nearby"|"away", "statusUpdatedAt", "nearbyLabel", "homeDetail", "isAdmin", "home": { "lat", "lng", "homeRadiusM", "buildingRadiusM" } | null }] }`
- 処理：`Members`から該当`group_id`の行を取得。`show_name=FALSE`のメンバーは`name_or_anonymous`を`"メンバー"`とする（本人の行のみ常に本名）。各メンバーの`nearbyLabel`は個人設定ではなく、トップレベルの`nearbyLabel`（グループ共通、F13）と同じ値を複製して返す。`isAdmin`はグループ作成者かどうか（既存データとの互換性のため、`is_admin`列が無い古いグループでは作成日時が最も古いメンバーを管理者とみなす）。`home`は自宅位置・判定範囲が登録済みの場合のみ値を持ち、**他メンバーの位置情報を見せないため`isMe`の行にしか入らない**（Web版の画面を開いた瞬間の簡易自動判定、F22で使用）。
- **テスト用メンバーの非表示**：名前が「Test」（大文字・小文字は区別しない）、または「Test_」「テスト_」で始まるメンバーは、リクエストした端末がテスト用のメンバー本人、または管理者でない限り、`members`に含めない。テスト用のメンバー本人と管理者には、全員を返す。`PATCH /members/:memberId/status`による通知は、テスト用のメンバーの変更では、管理者にだけ送る（他のメンバーには送らない）。

### 4. `PATCH /members/:memberId/home` — 自宅位置・判定範囲の登録/変更（F3・F8・F22）

- リクエスト：`{ "device_id": string, "homeLat": number, "homeLng": number, "homeRadiusM": number, "buildingRadiusM": number }`
- レスポンス：`{ "ok": true }`
- エラー：`buildingRadiusM`が100〜2000mの範囲外、または`homeRadiusM`未満の場合は`400 VALIDATION_ERROR`
- 処理：該当`Members`行の`home_lat`/`home_lng`/`home_radius_m`/`building_radius_m`を更新。Web版（F22）も、地図やスライダーを持たない簡易UIから同じエンドポイントを呼び出す（判定範囲は初期値の100m・300mで固定）。

### 5. `PATCH /members/:memberId/status` — ステータスの更新（F4・F6・F12）

- リクエスト：`{ "device_id": string, "status": "home" | "nearby" | "away", "source": "auto" | "manual" }`
- レスポンス：`{ "ok": true }`
- 権限：`device_id`が対象メンバー本人のものでなくても、同じグループの管理者（F12）であれば実行できる（それ以外は`403 FORBIDDEN`）
- 処理：`status`を更新し、`home_detail`（F16）を空にリセットする。あわせて、変更前後の状態・`source`・User-Agent・管理者による代理変更かどうかを`Logs`シートへ`origin="server"`、`event="status_change"`で記録する（F26。記録に失敗しても状態更新は成功として返す）。任意の`trigger`（例：`wifi_connect`／`wifi_disconnect`。最大30文字）を送ると、どの自動化が送ったかをログの`detail`に記録する。
- 自動更新（`source="auto"`）のガード：次の場合は状態を更新・通知せず、`200 {ok:true, ignored:<理由>}`を返し、`event="status_ignored"`で記録する。①`same_status`＝すでに同じ状態 ②`duplicate`＝同じ自動更新を5秒以内に受け付け済み ③`nearby_recheck`＝現在の状態が「施設内(nearby)」のとき（管理者の強制変更中を除く）に、`trigger`が`wifi_recheck`で始まる自動「外出(away)」（別の部屋・別の階のWi-Fiへ移っただけで、再確認が「施設内」を「外出中」に上書きするのを防ぐ。再確認の「帰宅」は無視しない）。手動（`source`が`auto`以外）は常に反映する。（以前あった`flip_flop`＝直前の状態変更から90秒以内の自動「外出」を無視する仕組みは、2026-12-10に廃止した。過去のログには`reason="flip_flop"`が残っている）
  - `device_id`が本人のものである場合（通常の変更）：`status_updated_at`を現在時刻に更新し、`status_set_by_admin`を`FALSE`にする。更新後、同グループの他メンバーのうち`notify_enabled=TRUE`の端末へ、ネイティブアプリには`push_token`を用いてExpo Push Notification Service経由、Web版には`web_push_subscription`を用いてWeb Push（VAPID）経由で、それぞれ独立に通知を送信する。通知の送信に失敗しても、本エンドポイントのレスポンスは`200 OK`のまま返す（状態更新自体は成立しているため）。
  - `device_id`が管理者自身のもので、対象が別メンバーである場合（代理変更）：`status_updated_at`は更新せず（本人が実際に帰宅・外出した時刻ではないため）、`status_set_by_admin`を`TRUE`にする。この場合、通知は一切送信しない（本人の意思によらない変更のため）。
- `GET /groups/:groupId/members`のレスポンスに含まれる`statusSetByAdmin`が`true`の間は、アプリ・Web版とも一覧上で帰宅・外出時刻を表示しない（F12を参照）。本人が改めて自分で状態を変更すると`status_set_by_admin`は`FALSE`に戻り、通常どおり時刻が表示されるようになる。

### 6. `PATCH /members/:memberId/profile` — 名前・表示設定・プロフィール画像の変更（F7）

- リクエスト：`{ "device_id": string, "name"?: string, "show_name"?: boolean, "avatar"?: string }`
  - `avatar`：プロフィール画像。`"data:image/jpeg;base64,…"`形式のJPEG（48,000文字以内。アプリ・Web版が、中央を正方形に切り出して最大480×480ピクセルに縮めてから送る）。空文字`""`で削除。それ以外の形式・長さは`400 VALIDATION_ERROR`
- レスポンス：`{ "ok": true }`
- 備考：メンバー一覧（`GET /groups/:groupId/members`）の各メンバーに`avatar`（未設定は空文字）を含める。名前を隠している（`show_name=false`）他のメンバーの`avatar`は、本人と分からないよう空文字にする（本人には自分の画像を返す）。
- 備考：「呼び方」（旧`nearby_label`）はグループ共通設定（F13）に分離されたため、本エンドポイントでは扱わない。

### 6-2. `PATCH /members/:memberId/avatar` — プロフィール画像の変更（本人、または管理者による代理設定）

- リクエスト：`{ "device_id": string, "avatar": string }`（`avatar`の形式は6.と同じ。空文字で削除）
- レスポンス：`{ "ok": true }`
- 権限：本人、または対象メンバーと同じグループの管理者。それ以外は`403 FORBIDDEN`。対象が存在しなければ`404 NOT_FOUND`。
- 備考：管理者が家族の代わりに設定するために用意した。名前を隠している（`show_name=false`）メンバーの画像は、他のメンバー（管理者を含む）の一覧には返さないため、管理者の画面には、設定後も表示されない。

### 7. `PATCH /groups/:groupId/nearby-label` — 呼び方の変更（F13）

- リクエスト：`{ "device_id": string, "nearbyLabel": string }`（1〜12文字）
- レスポンス：`{ "ok": true, "nearbyLabel": string }`
- 権限：グループの管理者のみ（それ以外は`403 FORBIDDEN`）
- 処理：`Groups`行の`nearby_label`を更新。以後、全メンバーの一覧・通知文言に反映される。

### 8. `PATCH /members/:memberId/home-detail` — 在宅中の詳細な状態の変更（F16）

- リクエスト：`{ "device_id": string, "homeDetail": string }`（0〜12文字、空文字で未設定に戻す）
- レスポンス：`{ "ok": true, "homeDetail": string }`
- 権限：本人のみ（管理者による代理変更は不可）
- 処理：`Members`行の`home_detail`を更新。ステータス変更時（エンドポイント5）に自動的に空へリセットされる。

### 9. `PATCH /members/:memberId/notify` — 通知設定の変更（F9）

- リクエスト：`{ "device_id": string, "notify_enabled": boolean }`
- レスポンス：`{ "ok": true }`

### 9-2. `PATCH /members/:memberId/show-test-members` — テスト用メンバーの表示・通知の設定（管理者向け）

- リクエスト：ヘッダー`x-device-id`（本人の端末）、ボディ`{ "showTestMembers": boolean }`
- レスポンス：`{ "ok": true }`
- 処理：Membersシートの`hide_test_members`（`showTestMembers`の反対）を更新する。値は管理者でない人も保存できるが、効果があるのは管理者だけ（初期値は`showTestMembers=true`＝今までどおり）。
- `showTestMembers=false`の管理者には、`GET /groups/:groupId/members`でテスト用メンバー（名前が「Test」「Test_」「テスト_」で始まる）を含めず、テスト用メンバーの状態変更の通知も送らない。テスト用メンバー本人には影響しない。
- `GET /groups/:groupId/members`の各メンバーの`showTestMembers`は、リクエストした本人の行にだけ設定値を返す（他の行は常に`true`）。

### 10. `PATCH /members/:memberId/push-token` — ネイティブアプリのプッシュ通知トークンの登録

- リクエスト：`{ "device_id": string, "push_token": string }`
- レスポンス：`{ "ok": true }`
- 処理：アプリ起動時・通知許可取得時に呼び出し、`push_token`（Expo Push Token）を保存する。

### 11. `GET /push/vapid-public-key` — Web Push用の公開鍵取得（F15）

- リクエスト：なし
- レスポンス：`{ "publicKey": string | null }`（サーバー側にVAPID鍵が未設定の場合は`null`）
- 処理：Web版がブラウザのPush APIで購読を作成する際に使用する公開鍵を返す。認証不要（公開情報のため）。

### 12. `PATCH /members/:memberId/web-push-subscription` — Web Push購読情報の登録・解除（F15）

- リクエスト：`{ "device_id": string, "subscription": { "endpoint": string, "keys": { "p256dh": string, "auth": string } } | null }`
- レスポンス：`{ "ok": true }`
- 処理：`subscription`をJSON文字列化して`Members`行の`web_push_subscription`に保存する（`null`で解除）。形式が不正な場合は`400 VALIDATION_ERROR`。

### 13. `POST /groups/:groupId/invite-code/refresh` — 招待コードの再発行（F10）

- リクエスト：`{ "device_id": string }`
- レスポンス：`{ "invite_code": string, "invite_code_expires_at": string }`
- 処理：新しい6桁コードを発行し、有効期限を現在時刻+7日に更新（古いコードは無効化）。

### 14. `DELETE /members/:memberId` — グループからの退出／管理者によるメンバー削除（F11・F19）

- リクエスト：ヘッダーに`device_id`
- レスポンス：`{ "ok": true }`
- 権限：`device_id`が対象メンバー本人のものであれば無条件に許可（退出）。本人以外の場合は、同じグループの管理者であることを確認し、許可する（管理者によるメンバー削除。それ以外は`403 FORBIDDEN`）
- 処理：該当`Members`行を削除。削除の結果、そのグループの`Members`が0件になった場合は`Groups`の該当行も削除する。

### 15. `DELETE /groups/:groupId` — グループの削除（F20）

- リクエスト：ヘッダーに`device_id`
- レスポンス：`{ "ok": true }`
- 権限：グループの管理者のみ（それ以外は`403 FORBIDDEN`）
- 処理：該当グループに属する`Members`行をすべて削除したうえで、`Groups`の該当行も削除する。

### 16. `GET /memberships` — この端末が参加しているグループの一覧取得（F18）

- リクエスト：ヘッダーに`device_id`
- レスポンス：`{ "memberships": [{ "groupId": string, "memberId": string, "myName": string, "inviteCode": string | null }] }`
- 処理：`Members`シートを`device_id`で検索し、該当する全行（複数グループに参加している場合は複数件）について、それぞれの`group_id`から招待コードを引いて返す。端末内の保存内容（キャッシュ）をこの結果で置き換えるために使う（端末の保存領域が失われた場合の復元用。詳細はF18を参照）。

### 17. `POST /members/:memberId/logs` — 接続状況ログのアップロード（F26）

- リクエスト：`{ "deviceId": string, "entries": [{ "at": ISO8601, "event": string, "detail"?: string }] }`（1〜200件）
- レスポンス：`{ "ok": true, "saved": number }`（`event`が空の要素は無視される）
- 権限：`deviceId`が対象メンバー本人のものであること（それ以外は`403 FORBIDDEN`、メンバー不在は`404 NOT_FOUND`）
- 処理：`Logs`シートへ`origin="client"`で追記する。`event`は40文字、`detail`は500文字まで。`at`が不正な場合はサーバー受信時刻で代用する。
- 送信元：Web版（接続状況）と、v1.4.7以降のAndroidアプリ（自動判定の動作ログ。`event`は`auto_check`・`task_error`・`mode_change`）。詳細は`機能設計書.md`のF26を参照。

### 18. `GET /diag/logs` — 接続状況ログの閲覧（解析用・F26）

- リクエスト：クエリ`token`（またはヘッダー`x-diag-token`）に環境変数`DIAG_TOKEN`と同じ値。任意で`memberId`（絞り込み）・`limit`（既定500、最大5000）
- レスポンス：`{ "count": number, "logs": [{ at, receivedAt, memberId, deviceId, origin, event, detail }] }`（新しい順）
- 権限：`DIAG_TOKEN`が未設定、または値が一致しない場合は`403 FORBIDDEN`（未設定なら機能は無効）

### 19. `GET /cron/rotate-logs` — 接続状況ログのローテート保存（F26）

- 呼び出し元：Vercelの定期実行（Cron。`server/vercel.json`の`0 15 * * *`＝日本時間の毎日0:00。無料プランでは0:00〜0:59にずれる）。手動でも呼べる。
- リクエスト：認証は次のどちらか。①`Authorization: Bearer <環境変数CRON_SECRET>`（Vercel Cronが自動で付ける） ②`DIAG_TOKEN`と同じ値（クエリ`token`またはヘッダー`x-diag-token`。手動実行用）。任意で`dryRun=1`（何も変えず、結果の見込みだけを返す）
- レスポンス：`{ "ok": true, "tab": "log_YYYYMMDD", "saved": number, "clearedRows": number, "deletedTabs": string[], "dryRun": boolean }`（`saved`＝保存した件数、`clearedRows`＝`Logs`から消した行数、`deletedTabs`＝削除した古い保存シート名）
- 権限：`CRON_SECRET`・`DIAG_TOKEN`のどちらも未設定、または値が一致しない場合は`403 FORBIDDEN`（未設定なら機能は無効）
- 処理：`Logs`のログを`log_YYYYMMDD`（実行日・日本時間）シートへ移し、書き込みを確認できてから`Logs`の読み取った行を消す。記録時刻が7日より前（日本時間で、実行日を含む7日の外）のログは、保存せずに捨てる（結果の`droppedOld`に件数を返す）。実行日を含む7日より前の`log_YYYYMMDD`シートを削除する（それ以外のシートには触れない）。同じ日の再実行は、同じシートに追記する。

### 20. `GET /members/:memberId/logs` — メンバーのログの閲覧（管理者のみ・F28）

- リクエスト：ヘッダー`x-device-id`に、閲覧する管理者本人の端末ID。任意で`limit`（既定1000、最大3000）
- レスポンス：`{ "logs": [{ "at": ISO8601, "origin": "client" | "server", "event": string, "detail": string }] }`（新しい順）。**`deviceId`は含めない**（本人確認に使う値のため）
- 権限：リクエストした端末が、対象メンバーと**同じグループの管理者**であること（それ以外は`403 FORBIDDEN`、端末IDが無い場合は`400 VALIDATION_ERROR`、対象メンバーが存在しない場合は`404 NOT_FOUND`）。管理者は自分のログも見られる
- 処理：現在の`Logs`シートと、ローテート保存済みの`log_YYYYMMDD`シート（直近7日分。F26）から、対象メンバーのログを集めて返す。記録時刻が7日より前（日本時間で、今日を含む7日の外）のログは、シートに残っていても返さない。なお、同じパスの`POST /members/:memberId/logs`（17番）は、端末のログをアップロードするもの

## Web版の配信について

上記に加え、APIサーバーは`express.static`により`server/public/`配下（`index.html`・`sw.js`・`manifest.json`・アイコン画像）を静的配信する。これらはJSON APIではなく、Web版（F14）のブラウザ画面・Service Worker本体・PWAメタデータである。

## 共通エラーレスポンス形式

```json
{ "error": { "code": "CODE_EXPIRED", "message": "招待コードの有効期限が切れています" } }
```
