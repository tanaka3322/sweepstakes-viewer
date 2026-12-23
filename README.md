# 懸賞スマホ専用ページ（DB版）sweepstakes-viewer

共通スプレッドシート「懸賞_共通応募リスト」を **データベース** に移し、
iPhone向けカード画面から見る／担当を決めるためのページです。
Googleスプレッドシート＋Apps Script 中継は使いません（v1.0 / 2026-11-19 移行）。

- リポジトリ：https://github.com/tanaka3322/sweepstakes-viewer （public）
- 公開URL：https://sweepstakes-viewer.vercel.app/
- API：https://sweepstakes-viewer.vercel.app/api/items
- 保存先：Vercel Storage の **Upstash Redis**（リソース名 `sweepstakes-kv`／東京 hnd1／Free プラン）

## しくみ

```
iPhone (public/index.html)
    │  fetch  /api/items   （GET=読む / PATCH=担当や状況を変える）
    ▼
Vercel Serverless Function  api/items/*
    │  Redis REST（環境変数 KV_REST_API_URL / KV_REST_API_TOKEN）
    ▼
Upstash Redis
    sweep:items … ハッシュ。フィールド=No、値=1件分のJSON（evidence は入れない）
    sweep:evidence … ハッシュ。フィールド=No、値=evidence（根拠・確認状況の長文）。一覧では読まない
    sweep:dups … 重複判定の索引（フィールド= name+url+deadline の SHA1、値=No）。追加時に全件を読まないため
    sweep:meta  … 最終更新時刻・最終更新者・max_no（採番の上限）など
    sweep:counter … 応募キリ番カウンター（応募した数）のJSON
    sweep:applied_days … 日ごとの応募数（field = JSTの日付 YYYY-MM-DD、値 = その日の応募完了数）
    sweep:push_subs … 通知の購読（Web Push の endpoint と鍵の配列。軽量な専用キー）
    sweep:push_state … バッジの件数と前回通知件数（JSON {count, notified, updated_at, last_push}。軽量な専用キー）
```

- 1件＝1フィールドで持つので、むぎときなこが別々の案件を同時に更新しても消し合わない。
- **締切を過ぎた案件は Redis から完全削除する**（2026-11-22〜・応募済みも含む・下の「締切切れの自動完全削除」）。
  2026-12-09 からは削除の実行は **6時間に1回まで**（前回から6時間たっていなければ、一覧から外すだけで DB は触らない）。
- **全件（約3MB）は毎回読まない**（2026-11-28〜・下の「帯域の節約」）。サーバーのインスタンスが最後に読んだ内容を覚えておき、
  `sweep:meta` の `updated_at`（＋`rev`）が変わっていなければメモリ上の内容をそのまま返す。
  2026-12-09 からは **45秒の猶予**があり、ほかのインスタンスが書き込んでも猶予の間は読み直さない（下の「帯域の節約その2」）。
- 画面は前回の `ETag` を `If-None-Match` で送り、**変わっていなければ 304（本文なし）**を使う（2026-12-09）。
  「最新を読み込む」ボタンは `?fresh=1` で猶予を飛ばしてDBの最新を取りに行く。
- スプレッドシートはもう更新しない。移行時点の内容を `data/seed.json`（72件）に控えてある。
  シートは読み取り専用の控えとして残している。

### 帯域の節約（2026-11-28）

Upstash 無料枠（10GB/月）が 9GB に達したため、読み取りを軽くした。

| 用途 | 以前 | いま |
|---|---|---|
| `GET /api/items`（2回目以降） | 毎回 全件 HGETALL（約3MB） | `sweep:meta` の GET（数百バイト）。版が変わったときだけ全件 |
| `GET /api/items/:no` | 全件 HGETALL（約3MB） | `HGET` 1件（約1KB） |
| `GET /api/items?health=1` | 全件 HGETALL（約3MB） | `HLEN`（件数）＋`sweep:meta` の1往復だけ |
| `GET /api/items` の取り直し | 毎回本文（約3MB） | `If-None-Match` を付ければ、変わっていないときは 304（本文なし） |
| 追加・更新のたび | 全件 HGETALL＋書き込み | 書き込み＋`sweep:meta` の読み書きだけ（全件は読まない） |

- 書き込み（追加・更新・削除・投入・締切切れ削除）はすべて `sweep:meta` の `updated_at` と `rev`（通し番号）を更新する。
  ほかのインスタンスのキャッシュも、次の読み取りでこれを見て自動で作り直される。
- 外部の連携先（きなこ・パッドなど）に仕様変更は要らない。従来どおりの呼び出しのままで軽くなる。
- `If-None-Match` を使う側（例：定期チェック）は、`ETag`（同じ値が `X-Sweep-ETag` にも入る）を次の取得で送る。
  変わっていなければ `304`（本文なし）。

### 帯域の節約その2（2026-12-09）

12/7〜12/8 に帯域が 616〜646MB/日（無料枠10GB/月を超える計算）に増えた原因は、
**書き込みが増えたことで「全件（2.18MB）の読み直し」が誘発されていたこと**（詳細は `handoffs/🔍-懸賞db帯域急増の原因調査と対策案/report.md`）。
書き込み・読み取りの形は変えずに、次の4つを入れた。

| 対策 | 何を変えたか | 見込み |
|---|---|---|
| **キャッシュ猶予 45秒**（`SWEEP_CACHE_GRACE_MS`） | `sweep:meta` の版が変わっても、DBから読んでから45秒以内なら手元の内容を返す。書き込んだ本人のインスタンスは `cachePut` で即反映（自分の書き込みはすぐ見える）。`?fresh=1` で猶予を飛ばせる | 連続書き込み中の読み直しが「1分に1回」まで。646MB → 130〜220MB/日 |
| **`bulkPatch` の一括化** | `POST /api/items/bulk` で1件ずつ `patchItem` を呼ぶのをやめ、読む（`HGET`）は1本の pipeline、書く（`HSET`）も1本、`setMeta`（`rev`）は最後に1回だけにした | 100件の一括で `rev` の更新が100回 → 1回 |
| **画面の ETag / 304** | `?t=<時刻>` と毎回の 2.17MB 受信をやめ、前回の `ETag` を `If-None-Match` で送る。304 のときは手元の一覧をそのまま使う（消さない）。Vercel の圧縮が入ると `ETag` ヘッダーは CDN の値（`W/"100c-…"`）に置き換わり、`X-Sweep-ETag` も届かないことがあるため、一覧の本文に `etag` を入れ、画面はそれを `If-None-Match` と `X-Sweep-If-None-Match` の両方で送る（APIはどちらでも 304 を返す） | 変わっていないときの再読み込みが 2.17MB（圧縮後 414KB）→ 数百バイト |
| **締切切れ削除の頻度抑制**（`SWEEP_PURGE_MIN_INTERVAL_MS`・既定6時間） | 読み取りのたびに `purgeExpired` が `rev` を進めるのをやめ、前回の削除から6時間たつまで待つ。待っている間も期限切れは一覧から外して返す（画面の見え方は変わらない）。追加（POST）の直前だけは間隔を無視して消す（同じ案件を「重複」で追加できない状態を作らないため） | 読み取り起点の `rev` 更新を 1日4回までに |

- 応答ヘッダー `X-Sweep-Cache: HIT / STALE / MISS` で、その取得がキャッシュで済んだか（STALE は猶予で手元の内容）・全件を読み直したか（MISS）が分かる（計測用）。
- 環境変数は Vercel のプロジェクト設定で変えられる。テストでは `SWEEP_CACHE_GRACE_MS=1200`・`SWEEP_PURGE_MIN_INTERVAL_MS=0` にして、従来の検証をそのまま使っている。

### 帯域の節約その3（2026-12-21）― Upstash の月間帯域 9GB/10GB への抜本対策

2026-12-17〜21 にかけて Upstash の月間帯域が 9GB/10GB に達したため、**Upstash から読み出すデータ量そのもの**を減らした。

| 対策 | 内容 | 効果（本番同等 2,106件・2.8MB の擬似Redis実測） |
|---|---|---|
| **`evidence` の分離** | 長文の根拠（`evidence`）を `sweep:evidence` に分け、`sweep:items` には入れない。一覧の `GET /api/items` は evidence を読まない（各件 `evidence:""`）。詳細を開いたときだけ `GET /api/items/{no}`（`HGET` 2回）で読む | 一覧の全件読み出し（コールド）: **3.01MB → 2.01MB（-33%）**。一覧の応答サイズ: **2.80MB → 1.84MB（-34%）** |
| **`GET /api/counter` の軽量化** | 今日の応募数は `sweep:applied_days` の1件だけを読む（キャッシュが無いインスタンスでも全件 HGETALL しない） | コールド時: **3.01MB → 214B（約1/14,000）** |
| **`PATCH /api/items/{no}` の集計 HGETALL 撤廃** | 「応募済」にしたときの今日の応募数の土台を、全件読みではなく `HINCRBY` で記録 | コールド時: **3.01MB → 2.6KB（約1/1,100）** |
| **`POST /api/items`（単体追加）の HGETALL 撤廃** | 重複判定は `sweep:dups`（1件 HGET）、採番は `sweep:meta.max_no` | コールド時: **3.01MB → 1.9KB（約1/1,600）** |
| **`POST /api/items/bulk` の集計 HGETALL 撤廃** | 今日の応募数の土台を全件読みしない（キャッシュがあればメモリ上の一覧から数える） | コールド時: **3.02MB → 10.2KB（約1/300）** |
| **まとめ投入（merge）の全件読み書き撤廃** | 入ってきた No だけを直接 `HSET`（従来は全件 HGETALL＋全件を一時キーへ書き直し＋RENAME）。応答も全件を読み直さない | コールド時: **6.03MB → 10.3KB（約1/580）** |
| **`sweep:meta` の肥大防止** | `last_purge.nos` を先頭20件までに制限（表示には未使用。全件削除のたびにメタ情報へ数千件のNoを書き込んでいた） | 書き込み・読み込みのメタ情報が縮小 |

- 一覧の応答で `evidence` の中身が必要な外部ツールは、`GET /api/items?evidence=1`（または `?include_evidence=1`）を付けると従来どおり全件分が返る（そのときだけ `sweep:evidence` を1回 `HGETALL` する）。
- `GET /api/items?health=1` に `evidenceCount`・`indexed`（重複索引が整備済みか）・`evidence_split` を追加。
- 既存データの移行（バックフィル）は `POST /api/maintenance/evidence`（合言葉必要・HSCANで少しずつ・何度呼んでも安全）。本番では2026-12-21に実施済み。完了すると `sweep:meta` に `max_no`・`dups_ready`・`evidence_split` が立つ。
- 画面の詳細（折りたたみ）の「根拠」は、開いたときに `GET /api/items/{no}` で遅延して読み込む。
- 詳細の実測表と再現方法は `work/sweepstakes-viewer/bench/RESULTS-20261221.md`。

## API仕様（確定版）

### 共通

- ベースURL：`https://sweepstakes-viewer.vercel.app/api/items`
- 認証：ヘッダー **`x-chat-passcode: kinako3150`**（不一致は `{"ok":false,"error":"bad_passcode"}` / HTTP 401）
  - 合言葉は Vercel の環境変数 `SWEEP_PASSCODE` で変更可。変えたら `public/config.js` と きなこ側も同じ値に。
  - 旧ヘッダー `x-sweep-passcode` も受け付ける。本文の `passcode` でも可（互換用）。
- 形式：JSON（UTF-8）。成功 `{"ok":true,…}`／失敗 `{"ok":false,"error":"コード","message":"日本語の説明"}`
- 応答はすべて `Cache-Control: no-store`。
- 書き込み時の `by` に「きなこ」「むぎ」などを入れると、最終更新者として残る。

### 項目（19項目＋updated_at）

| キー | 意味 | 値 |
|---|---|---|
| `no` | No（キー。作成後は変更不可） | "1"〜 |
| `name` | キャンペーン名 | 文字列（必須） |
| `sponsor` | 主催企業 | 文字列 |
| `prize` | 賞品・当選人数 | 文字列 |
| `deadline` | 締切 | `2026/11/30 23:59` 等の文字列 |
| `decision` | やるかどうか | 文字列 |
| `category` | 分類 | `①完全代行` など |
| `agent_can` | きなこ・むぎができること | 文字列 |
| `user_must` | 本人がやること | 文字列 |
| `status` | 応募状況 | `未応募` / `応募済…` など |
| `url` | 公式URL | http(s) |
| `evidence` | 根拠・確認状況 | 文字列 |
| `owner` | 担当 | `""` / `未振り分け` / `本人` / `むぎ` / `きなこ` / `パッド` / `やらない` / `応募しない`（他は `bad_owner`） |
| `mugi` | むぎ可否 | `""` / `"1"`（できる）/ `"2"`（たぶんできる）/ `"3"`（できない） |
| `kinako` | きなこ可否 | 同上 |
| `pad` | パッド可否 | 同上（後から追加した項目。未設定の既存データは `""` として扱う） |
| `daily` | 毎日応募 | `"○"` / `""`（`true`/`false` も受付、返却は `"○"`/`""`） |
| `failed` | できなかった（×） | `"×"`（応募しようとしてできなかった）/ `""`（通常）。`true`/`false` も受付、返却は `"×"`/`""`。**owner は変えない**（誰ができなかったかは owner で判断） |
| `failed_reason` | できなかった理由 | 文字列（500文字までに切詰め）。`failed:""` で解除すると一緒に `""` になる（理由だけ書き換え・消去も可） |
| `updated_at` | 更新時刻 | ISO8601（サーバーが付ける） |

個人情報の項目は作らない。

### エンドポイント

| メソッド | URL | 用途 |
|---|---|---|
| GET | `/api/items` | 全件取得。`?q=` キャンペーン名・主催の部分一致＋No（`272`・`No.272`・`#272`・`no272`）、`?include_hidden=1` で「やらない」「応募しない」も含む（既定は除外）、`?failed=1` で `failed==="×"` のものだけ、`?fresh=1`（または `?t=<時刻>` のキャッシュ避け）でキャッシュの猶予を飛ばしてDBから読み直す（書き込み側・応募前の確認用）、`?evidence=1`（別名 `?include_evidence=1`）で全件の `evidence` も含める（既定は `evidence:""` で中身は返さない）。**×は通常の取得でも返る**（非表示にしない）。この読み取りのときに締切切れを削除（6時間に1回まで・間隔内は一覧から外すだけ）し、消した分を `purged:{count,items}` で返す。`If-None-Match`（または本文の `etag` を入れた `X-Sweep-If-None-Match`）に対応（変わっていなければ 304・本文なし） |
| GET | `/api/items/:no` | 1件取得 → `{ok:true,item}`（`sweep:items` と `sweep:evidence` を1件ずつ HGET。全件は読まない。締切切れはその1件だけ消して 404） |
| POST | `/api/items` | 新規追加。`no` 省略時は自動採番。`name+url+deadline` が同じなら `{ok:false,error:"duplicate",no:"既存No"}`（HTTP 409）。成功は 201 で `{ok:true,item}` |
| PATCH | `/api/items/:no` | 部分更新。送った項目だけ変更し、更新後の1件全体を `{ok:true,item}` で返す |
| POST | `/api/items/bulk` | 一括更新 `{updates:[{no,…},…]}` → `{ok:true,requested,updated,failed:[{no,error}],items:[…]}`。1件の失敗で他は巻き戻さない |
| DELETE | `/api/items/:no` | 削除（誤登録の取り消し用）→ `{ok:true,deleted}` |
| GET | `/api/items?health=1` | DB接続の確認（合言葉不要。`{ok,backend,app,commit,configured,reachable,itemCount,evidenceCount,indexed,evidence_split,version}`。件数は `HLEN`、`version` は `sweep:meta` の版で、変わったかどうかの判定に使える） |
| POST | `/api/items`（`{items:[…],mode:"replace"\|"merge"}`） | まとめて投入（移行・復旧用。`merge` は入ってきた No だけを書く。`evidence` は `sweep:evidence` に分けて保存） |
| POST | `/api/maintenance/evidence` | 旧形式の evidence を `sweep:evidence` へ移すバックフィル（合言葉必要。`{cursor,max_no,count}` で少しずつ進め、`done:true` まで繰り返す） |
| GET | `/api/counter` | 応募キリ番カウンター（応募した数）と今日（JST）の応募数を取得 |
| POST / PATCH | `/api/counter` | カウンターの加算・数値合わせ（下の「応募キリ番カウンター」参照） |
| GET | `/api/push/key` | 通知・バッジ設定の情報（VAPID公開鍵・設定済み・現在の未振り分け件数・購読数・前回通知件数）。合言葉が必要 |
| POST | `/api/push/subscribe` | 通知の購読を登録 `{subscription:{endpoint,keys:{p256dh,auth}}, count?, by?}`（登録直後は現在の件数を基準にして通知しない） |
| DELETE | `/api/push/subscribe` | 通知の購読を解除 `{endpoint}` |
| POST | `/api/push/test` | テスト通知を送る（`notified` は変えない。件数はサーバーが数えた未振り分け件数） |

### エラーコード

`bad_passcode`(401) / `bad_owner`(400) / `bad_value`(400) / `bad_no`(400) / `bad_name`(400) /
`no_changes`(400) / `no_not_found`(404) / `duplicate`(409) / `duplicate_no`(409) /
`bad_counter`(400) / `counter_negative`(400) / `counter_conflict`(409) /
`db_timeout`(504) / `db_not_configured`(500) / `db_error`(502)

`failed` の不正値（`○`・`△`・`2` など）も `bad_value`(400)。`mugi`・`kinako`・`pad` の可否も同じく
`""`／`"1"`／`"2"`／`"3"` 以外は `bad_value`(400)。

### 例（curl）

```bash
# 読む（全件・非表示も含む）
curl -s -H 'x-chat-passcode: kinako3150' \
  'https://sweepstakes-viewer.vercel.app/api/items?include_hidden=1'

# 名前で絞る
curl -s -H 'x-chat-passcode: kinako3150' \
  'https://sweepstakes-viewer.vercel.app/api/items?q=%E3%83%94%E3%83%AB%E3%82%AF%E3%83%AB'

# No で絞る（"272" "No.272" "#272" のどれでも同じ）
curl -s -H 'x-chat-passcode: kinako3150' \
  'https://sweepstakes-viewer.vercel.app/api/items?q=No.272'

# 担当を「むぎ」にする
curl -s -X PATCH 'https://sweepstakes-viewer.vercel.app/api/items/12' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"owner":"むぎ","by":"きなこ"}'

# 応募状況を更新する
curl -s -X PATCH 'https://sweepstakes-viewer.vercel.app/api/items/1' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"status":"応募済（2026/11/20 きなこ代行）","by":"きなこ"}'

# 1件追加（Noは自動）
curl -s -X POST 'https://sweepstakes-viewer.vercel.app/api/items' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"item":{"name":"新キャンペーン","sponsor":"主催社","deadline":"2026/12/31 23:59"},"by":"きなこ"}'

# 一括更新（1件だけ失敗しても他は通る）
curl -s -X POST 'https://sweepstakes-viewer.vercel.app/api/items/bulk' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"updates":[{"no":"2","owner":"きなこ"},{"no":"999","owner":"むぎ"}],"by":"きなこ"}'
# → {"ok":true,"requested":2,"updated":1,"failed":[{"no":"999","error":"no_not_found"}],...}

# 「×（できなかった）」にする／解除する（解除すると理由も消える）
curl -s -X PATCH 'https://sweepstakes-viewer.vercel.app/api/items/7' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"failed":"×","failed_reason":"画像認証が最後まで通らず送信できなかった","by":"きなこ"}'
curl -s -X PATCH 'https://sweepstakes-viewer.vercel.app/api/items/7' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"failed":"","by":"きなこ"}'

# ×の案件だけ取得
curl -s -H 'x-chat-passcode: kinako3150' \
  'https://sweepstakes-viewer.vercel.app/api/items?failed=1'
```

## 締切切れの自動完全削除（2026-11-22〜）

一覧を軽く保ち、重複チェックを単純にするため、**締切を過ぎた案件は応募済み・未応募・×・やらないを問わず
Redis（`sweep:items`）から完全に削除**する。`lib/deadline.js` が判定し、`lib/store.js` の `purgeExpired()` が実行する。

- 基準は **Asia/Tokyo（JST）の現在時刻**。サーバーは UTC で動くので、JST 固定差（+9h）で計算する。
- `2026/11/21`（時刻なし）→ **11/21 23:59:59.999 JST を過ぎたら**削除。
  `2026/11/22 11:59`（時刻あり）→ **11/22 11:59:59.999 JST を過ぎたら**削除。
- **消さないもの（安全ガード）**：締切が空欄・`要確認`・`随時`・`先着`・`なくなり次第終了`・`締切なし…` など、
  日付として読めないもの。年が無い `11/20`、存在しない日付 `2026/02/30` も「読めない」扱いで残す。
  読む形は画面（`public/logic.js` の `parseDeadline`）と同じで、テストで両方の解釈が一致することを確かめている。
- **走るタイミング**：`GET /api/items`（一覧）と `GET /api/items/:no`（1件）、`POST /api/items`（追加の直前）。
  2026-12-09 からは、**実際に消すのは前回の削除から6時間たってから**（`SWEEP_PURGE_MIN_INTERVAL_MS`・既定6時間）。
  間隔内は DB を触らず、期限切れを**一覧から外して返す**だけ（画面の見え方は同じ。`rev` も進めない）。
  追加（POST）の直前だけは間隔を無視して消す（期限切れが残っていて「重複」で追加できないことを防ぐ）。
  **期限切れが1件も無いときは書き込まない**（読み取りのたびに全件保存し直さない）。消したときだけ `HDEL` 1回と
  `sweep:meta.last_purge`（日時・件数・No）を残す。
- **`sweep:counter`（キリ番カウンター）は削除の影響を受けない**。応募済みの案件が消えても累計応募数は減らない。
- 一覧の応答には、その取得で消した分が `purged: { count: 2, items: [{no,name,deadline},…] }` として入る（0件なら `count:0`）。
  間隔内でまだ消していない期限切れも一覧には出ない（`purged` は 0 のまま）。
- 削除は取り消せない。DB全体の控えは `data/seed.json`（移行時点）のほか、必要なら作業前に
  `GET /api/items?include_hidden=1` の応答をファイルに保存しておく。

## 応募キリ番カウンター（`/api/counter`）

「応募した数」を数える独立のカウンター。懸賞リストの件数とは別に持ち、
画面の**いちばん上（`🎯 応募キリ番カウンター`）**に、黒い液晶＋メタリック枠の
**7セグLED風デジタル数字（6桁ゼロ埋め・例 `000060`）** で大きく表示する。

- **画面は表示専用**。＋1・まとめて加算・数値合わせのボタンや入力欄は置いていない。
  数字を動かすのは API（下の「呼び方」）だけで、きなこ・パッド・むぎがそれぞれの道具から加算・設定する。
- 画面は `GET /api/counter` を読むだけで、書き込み（POST/PATCH）は一切しない。
  累計の下に**今日の応募数**（JSTの当日 0:00〜23:59 に応募完了になった件数）、
  その下に最終更新の時刻と更新者（`updated_at` / `updated_by`）を控えめに添える。
  キリ番までの残り（「次のキリ番 ○○ まであと ○○ 件」）は 2026-12-07 に本人指示で外した。

- 保存先は `sweep:counter`（JSON）。`{count, updated_at, updated_by, note, history}` を保持する。
  `history` は直近20件（いつ・誰が・いくつから いくつへ）。
- **今日の応募数**は案件の `status` の変化で数える（`sweep:applied_days` のハッシュ、field = JSTの日付 `YYYY-MM-DD`）。
  `PATCH /api/items/:no` で `status` が「応募済」になった瞬間に +1 するので、
  **担当（むぎ・きなこ・パッド・本人）を問わず、サイトからでもAPIからでも自動で増える**。
  ・同じ「応募済」を書き直しても増やさない／同じ日の文言修正でも増やさない（二重に数えない）
  ・毎日応募を翌日に応募し直すと、その日として +1
  ・「応募済」から別の status に戻したら -1（応募していない状態に戻す）
  ・締切切れで案件がDBから消えても、数えた分は減らない（案件とは別に記録している）
- 日ごとの記録が無い日（移行直後・まだ1件も応募していない日）は、案件から数えた値で表示する。
  応募完了の日は `applied_at`（この機能から記録）→ `status` の日付（`応募済（2026/12/07 むぎ代行）` など）→ `updated_at` の順で決める。
- 合言葉は `/api/items` と同じ `x-chat-passcode`。GET も含めて必須（401 `bad_passcode`）。
- `count` は 0 以上の整数。加算は `delta`、数値合わせは `set` で行い、**どちらか一方だけ**を送る。
- **まだ一度も保存が無いとき**（初回）は、GET がDB内の「応募済」件数（`status` が `応募済` で始まる件数）を
  `count` と `initial_candidate` に入れ、`initialized:false` で返す（**GETでは書き込まない**）。
  最初の `delta` はこの「応募済件数」を起点に加算し、そのときに保存される。
  0から始めたい／別の数にしたいときは `set` で合わせる。

### 呼び方

| 送るもの | 動き |
|---|---|
| `{"delta":3,"by":"パッド","note":"X懸賞3件応募"}` | 3件加算（`delta` は0以外の整数。負も可だが結果が0未満なら400 `counter_negative`） |
| `{"delta":-2,"by":"むぎ"}` | 2件減算（数え間違えの戻し） |
| `{"set":120,"by":"わきさか"}` | 合計を120に合わせる（`set` は0以上の整数） |

- 応答は GET と同じ形＋`previous`（変更前の数）と `initialized_from_items`（初回に応募済件数から始めたか）。
- `delta`・`set` の両方指定、どちらも無し、小数、数字でない値は 400 `bad_counter`。
- 同時更新で上書きされたときは読み直してやり直す（3回でだめなら 409 `counter_conflict`）。
- `by` は `わきさか` / `本人` / `むぎ` / `きなこ` / `パッド` / `サイト`（画面からの操作）などを自由記入。
  省略時はヘッダー `x-chat-by` を見る。

```bash
# 今の数を見る（初回は initialized:false・count は応募済件数）
curl -s -H 'x-chat-passcode: kinako3150' \
  'https://sweepstakes-viewer.vercel.app/api/counter'

# +1（1件だけ加算。画面にボタンは無いので、これがワンタップの代わり）
curl -s -X POST 'https://sweepstakes-viewer.vercel.app/api/counter' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"delta":1,"by":"パッド"}'

# まとめて5件（数さえ合っていればまとめてでOK）
curl -s -X POST 'https://sweepstakes-viewer.vercel.app/api/counter' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"delta":5,"by":"むぎ","note":"X懸賞5件"}'

# 合計を任意の数に合わせる（手動補正）
curl -s -X POST 'https://sweepstakes-viewer.vercel.app/api/counter' \
  -H 'Content-Type: application/json' -H 'x-chat-passcode: kinako3150' \
  -d '{"set":120,"by":"わきさか"}'
```

## アイコンバッジ・Web Push（2026-12-20〜）

iPhone のホーム画面に追加したアプリ（iOS Safari PWA）の**アイコン右上に「未振り分け」タブの件数を赤丸バッジ**で出し、
アプリを閉じている間も件数が変わったら**通知バナー**で知らせる。

- **バッジの数字**：画面の `counts().unassigned`（`public/logic.js` の `tabOf` が `unassigned` の件数）と完全に同じ。
  サーバー側の判定は `lib/badge.js` が同じ規則（やらない ＞ × ＞ 毎日応募 ＞ 未振り分け ＞ 応募済み ＞ 振り分け済み。
  日付は JST 固定差で見る）で数える。締切切れは一覧に出ないので数えない。
- **アプリを開いたとき・操作したとき**：画面が `navigator.setAppBadge(count)`（0件なら `clearAppBadge()`）で同期する。
  画面のリクエストには `x-sweep-app: 1` を付け、サーバーはその操作で自分に通知を送らずに「見た件数」として記録する。
- **閉じている間（Web Push）**：API経由で未振り分け件数が前回（`notified`）から変わったとき、
  `lib/push.js` が購読中の端末へ `{type:"sweep-badge", count, prev, title, body, url:"/", tag:"sweep-unassigned"}` を送る。
- **通知の「by ○○」**：誰が追加・更新したかが分かるときは、通知本文の末尾に「 by きなこ」の形で付ける
  （例: `未振り分けが 200件になりました（+3件） by きなこ`）。
  操作した人として `body.by` / ヘッダー `x-chat-by` を使い、無いときは POST単体の `item.by`・`created_by`・`updated_by`、
  `POST /api/items/bulk` の各更新の `by`・`updated_by`、まとめて投入の項目の `by`・`created_by`・`updated_by` を見る。
  複数名は重複を除いて「きなこ・ゆず」のようにまとめる（最大20文字）。
  「サイト」や空など人名でない値、自動処理（締切切れの削除など）では付けない。
  payload の `by` フィールドと `sweep:push_state` の `last_push.by` にも残る。
  `public/sw.js`（`/sw.js`・スコープ `/`）の `push` イベントが `self.navigator.setAppBadge(count)`（0件なら `clearAppBadge()`）と
  `self.registration.showNotification(...)` を実行する（iOS Safari はサイレント更新不可・`showNotification` 必須）。
  通知をタップするとアプリを開く。
- **端末側の設定**：画面の **「🔔 通知・バッジ設定」** ボタン（一覧をすべてスクロールした最下部のフッターに控えめに配置）→「通知を有効にする」で、
  タップ起点で `Notification.requestPermission()` → `pushManager.subscribe({applicationServerKey})` → `POST /api/push/subscribe` を行う。
  「テスト通知を送る」「通知をオフにする」もある。
- **iPhone で使うときの手順**：
  1. Safari で `https://sweepstakes-viewer.vercel.app/` を開く。
  2. 共有ボタン → **「ホーム画面に追加」**（iOS 16.4 以降。ホーム画面のアプリから開いたときだけ Web Push が使える）。
  3. ホーム画面のアイコンからアプリを開き、「🔔 通知・バッジ設定」→「通知を有効にする」→ 通知を**許可**。
  4. 「テスト通知を送る」で届くことを確認する（届かないときは iPhone の「設定 > 通知 > 懸賞リスト」を確認）。
- **環境変数（Vercel・Production）**：`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY`（必須・`web-push generate-vapid-keys` で生成）／`VAPID_SUBJECT`（任意、未設定なら `mailto:amuzak3150@gmail.com`）。
  秘密鍵はリポジトリに置かず Vercel の環境変数だけに入れる。公開鍵は `GET /api/push/key`（合言葉あり）が返す。
- **帯域の節約**：購読と状態は専用の軽量キー `sweep:push_subs` / `sweep:push_state` だけを使い、`HGETALL` は増やさない。
  件数はキャッシュ上の一覧（`lib/badge.js`）で数え、キャッシュが無いインスタンスの書き込みは変えた1件の増減（delta）だけを足す。
  期限切れで一覧から外れる分は `purgeExpired` が同じく件数をそろえる。変更が無いときは書き込みもしない。
  購読登録・解除・テスト送信は `sweep:meta`（キャッシュの版）を動かさない。
- **PWA 資産**：`public/manifest.json`（`display:"standalone"`・`start_url:"/"`・アイコン192/512 PNG・maskable）、
  `public/icons/*.png`、`public/apple-touch-icon.png`（180x180）、`public/sw.js`。
  `vercel.json` で `/sw.js` に `Service-Worker-Allowed: /` と `Cache-Control: no-cache`、`/manifest.json` に `application/manifest+json` を付けている。

## 画面

- タブは6つ：**未振り分け / 振り分け済み / 応募済み / 毎日応募 / × できなかった / やらない**。
  どのタブにも件数を表示し、0件のときは「未振り分けは0件です（全件どれかの担当に振り分け済み）」と
  件数のあるタブへのボタンを出す。
- 振り分けの決まり（優先順位）：非表示（`owner` が「やらない」「応募しない」）→「やらない」タブ／
  `failed==="×"` →「×」タブ／毎日応募（`daily=="○"` かつ締切当日まで）→「毎日応募」／
  担当なし（`owner`が空・未振り分け・未定・保留）→「未振り分け」／
  担当あり＋`status`が「応募済」で始まる→「応募済み」／それ以外→「振り分け済み」。
  ×にした時点で、毎日応募の案件もいったん×タブへ移る。
- カード：左上 `No.○`、名前、主催／賞品、締切（今日締切は赤、あと3日以内はオレンジ、締切が読めないものは「締切未確認」）、
  応募状況、担当、分類、本人がやること、公式URLボタン。右上に登録者「登録：パッド」（`created_by`。空の旧データは出さない）。
- カード下の「▽ 詳細（判定・代行・可否・根拠・履歴）」を押すと、カード上に出していない項目を折りたたみで表示する
  （初期は閉じている）：`decision`（判定）／`agent_can`（代行できること）／`mugi`・`kinako`・`pad`（可否を「できる・たぶんできる・できない」で）／
  `evidence`（根拠・確認日）／`created_by`・`created_at`（登録）／`updated_by`・`updated_at`（更新）。
  日時は JST の `YYYY/MM/DD HH:MM` に直し、値が無い行は出さない（旧データでも空欄が並ばない）。
  カード上と詳細の両方で `esc()` を通して描画する（HTMLは出さない）。
- 担当ボタン：`本人` / `むぎ` / `きなこ` / `パッド` ＋ `やらない` ＋ `× できなかった`。
  色はその人の可否（`mugi`・`kinako`・`pad` の 1=青 / 2=黄 / 3=赤、未入力=色なし）。
  **いまの担当は太い黒枠**で示す（色は可否の意味なので枠で区別）。
- `× できなかった`：確認ダイアログのうえ `failed="×"` にして×タブへ移す（担当はそのまま）。
  ×タブ内では「×を解除」で `failed=""` に戻せる。
- 人別フィルター：**振り分け済み**タブと**×**タブに `全員／本人／むぎ／きなこ／パッド` のボタン。
  押した人の案件だけを表示し、件数バッジも人別に切り替わる（並びは締切が近い順・期限切れ末尾のまま）。
- **毎日応募**タブにも同じフィルター行を出す（2026-12-09）。毎日応募は担当が決まっていない案件も混ざるので、
  `未振り分け` を足した `全員／未振り分け／本人／むぎ／きなこ／パッド` を選べる。見出しは「担当：」。
  バッジは**毎日応募の案件のうちの人数**（「未振り分け」は担当が空・未振り分け・未定・保留をまとめた数）。
  6つを横スクロールで隠さず選べるように、この行だけ2段に折り返す。
- 押した瞬間に画面へ反映し、書き込みが10秒でタイムアウトしたとき・失敗したときは
  **元の担当に戻して**「更新できませんでした：理由」と「最新を読み込み直す」ボタンを出す。
  書き込み中はそのカードの4ボタンを押せなくする（連打の二重書き込み防止）。
- **一覧の取り直しは ETag / 304**（2026-12-09）：画面は前回の一覧の本文に入っている `etag`（無ければ `X-Sweep-ETag`／`ETag`）を `If-None-Match` と `X-Sweep-If-None-Match` の両方で送り、
  変わっていなければ 304（本文なし・受信は数百バイト）で手元の一覧をそのまま使う。毎回 2.17MB を取り直さない。
  本文の `etag` と自前のヘッダーを使うのは、Vercel の圧縮が入ると `ETag` が CDN の値に置き換わって 304 が返せなくなるため。
  「最新を読み込む」「最新を読み込み直す」「キャッシュのリロード」は `?fresh=1` を付けてキャッシュの猶予（45秒）を飛ばす。
  自身の更新（担当・×の変更）は返ってきた1件で画面を置き換えるので、取り直しを待たずに反映される。
- 「やらない」は**押した瞬間にそのまま移動**（確認ダイアログなし・2026-12-07変更）。押した案件は「やらない」タブに残り、
  そこで `本人`／`むぎ`／`きなこ`／`パッド` を押せば戻せる。
- **担当ボタンは固定グリッド**：どのカードでも上段4列（`本人`・`むぎ`・`きなこ`・`パッド`）・下段2列（`やらない`・`× できなかった`）が同じ位置・同じ大きさで並ぶ。
  ボタンの中は「名前／可否（できる・たぶん・できない・—）」の2行固定で、可否の文字が長くても幅・高さが変わらない（スマホ幅375pxでも折り返さない）。
- **× できなかった理由**：`×` を押したとき確認のあと理由を入力でき（空欄でも可）、`failed_reason` に保存する。
  理由がある案件は折りたたみを開かなくても、×チップの下に「できなかった理由：○○」を赤い枠で出す（詳細欄にも出る）。
  `×を解除` すると理由も消える。
- 締切を過ぎた案件は読み取り時にDBから消えるので、ふつうは画面に出てこない（JST基準・上の「締切切れの自動完全削除」）。
  締切が読めない案件（`要確認` など）は消さずに残し、「締切未確認」として表示する。
- **未振り分けタブは締切が近い順**（昇順。同じ締切は No の小さい順、`随時`・`要確認`・空欄など読めない締切は末尾）。
- 検索はキャンペーン名・主催に加えて **No** でも当たる（`272`・`No.272`・`#272`・`no272`・全角`ＮＯ．２７２`）。数字だけの入力は No の部分一致も拾う。
- **応募キリ番カウンター（表示専用）**：ページの1番上（ヘッダーより上）に、
  銀〜水色のメタリック枠＋黒い液晶の中に**蛍光緑の7セグLED風デジタル数字**で累計応募数を6桁ゼロ埋め表示（例 `000197`）。
  先行ゼロは暗い緑にして、実際の数値（`197`）が一目で飛び込むようにしている。
  下に「累計応募数は 197 件です！」（先行ゼロなし・大きめ）、その下に**「今日の応募数：12件」**（JSTの当日・緑のチップ）、
  さらに下に最終更新の日時と更新者を小さく添える。「次のキリ番 ○○ まであと ○○ 件」の行は 2026-12-07 に外した。
  **画面には加算・数値合わせのボタンや入力欄が無い**（数字は `/api/counter` から読むだけ）。
  ヘッダーには同じ色味のチップ（`🎯 197件`）を常時出し、スクロールしても数が見えるようにしている。
  未設定のときは「未設定（DBの応募済 ○件を表示中）」と添える。リロード・タブ切替・絞り込みでも最新の数を描き直す。
- **「X案件をパッドへ」ボタン（2026-12-23・v1.7.0）**：応募キリ番カウンターの7セグの直下、「累計応募数」「今日の応募数」「最終更新」の左側に置く。
  未振り分けタブにあるX案件だけを、確認ダイアログ（件数と代表例）のうえ既存の `POST /api/items/bulk` で1回にまとめて `owner: "パッド"` にする。
  ボタン下のバッジは対象件数。0件なら案内（「振り分けられる未振り分けX案件はありません」）を出すだけで何も更新しない。実行中は二重押しを止める。
  X案件の判定は `public/logic.js` の `isXItem`（①`category` にXの区分、②`url` が x.com / twitter.com、③`user_must` 等にXでのフォロー・リポスト・投稿の操作）。
  Instagram の「リポスト」、Xアカウントを連絡先として聞くだけのフォーム、英単語・型番のX（FAX・X1D など）は拾わない。
  対象は `xpadTargets`（未振り分けタブと同じ `tabOf === "unassigned"` かつ期限切れでないX案件）。

## データの移行・復旧

```bash
# シート最終状態（72件）をDBへ投入（置き換え）
BASE=https://sweepstakes-viewer.vercel.app PASS=kinako3150 ./tools/import_seed.sh

# 件数・全項目が seed と一致するか検証
BASE=https://sweepstakes-viewer.vercel.app python3 tools/verify_seed.py
```

`data/seed.json` は2026-11-19時点のシート内容（72件・17項目、`failed` は全て空欄）そのもの。
`MODE=merge` を付けると、seed に無いNoは残したまま投入する。

※ `pad`（パッド可否）は2026-11-21に追加した項目なので seed には無い。既存データと同じく
未設定（`""`）として扱われ、`pad` を指定しない投入でも消えたり壊れたりしない。

※ seed.json は「移行時点の控え」なので、移行後にDB側で担当（owner）などを変えた分は差分として出ます。
（2026-11-19深夜の時点では、DBの70件が「本人」から「未振り分け」に変わっているため、
`verify_seed.py` は owner の差異を70件と報告します。データの欠けではない）

## ローカル確認

```bash
KV_REST_API_URL=... KV_REST_API_TOKEN=... npm start   # → http://localhost:3211
npm test                                                # 擬似RedisでAPIと画面ロジックを検証
node tools/preview.js                                   # 擬似Redis＋server.js（http://localhost:3211・本番DBに触らない）
```

`tests/run.js` は擬似Redis（`tests/fake-redis.js`）を立てて本物の `server.js` / `api/` / `lib/` を
そのまま動かすので、Upstash の実データを汚さずに failed・pad の設定・解除・バリデーション・
通知・バッジ（`lib/badge.js` の判定が画面の `logic.tabOf` と一致・`/api/push/*` の購読登録/解除/テスト送信・
未振り分け件数の増減で通知が1回だけ飛ぶこと・`x-sweep-app:1` では通知しないこと・410 の購読自動削除・
キャッシュの無いインスタンスの delta・HGETALL を増やさないこと・PWA の manifest/アイコン/sw.js/画面UI）も確認する。
通知の送信は `tests/push-server.js` が本物の代わりにファイルへ記録する。
`?failed=1`・bulk・振り分け優先順位・人別フィルター（パッド含む）・応募キリ番カウンター
（初期値・加算・まとめて加算・set・0未満防止・不正値400・認証・GETで書き込まないこと）を確認できる。
締切切れの自動完全削除は、JSTの日付境界・時刻指定の1秒手前/後・応募済みも消えること・読めない締切は残ること・
期限切れ0件のときは書き込まないこと（擬似Redisに届いたコマンドを検査）・カウンターが変わらないこと・
締切切れを消したあとでも同じ案件を追加できることまで見ている。
画面側は、7セグ表示のゼロ埋め（59→`000059`）と各数字の点灯セグメント、
カウンターがヘッダーより上（ページの1番上）にあること、**手動の加算・数値合わせが残っていないこと**、
画面が `GET /api/counter` しか呼ばないこと、**今日の応募数が累計の下・最終更新の上にあること**まで見ている。
2026-12-09 の帯域対策は、キャッシュ猶予（猶予の間は古い内容・`?fresh=1` で最新・猶予切れで自動読み直し）、
`bulkPatch` のまとめ書き込み（`sweep:meta` の更新は1回・`HSET` も1回・全件を読まない）、
締切切れ削除の間隔（間隔内は消さず `rev` も進めない・追加の直前だけは消す）、
画面の `load()` をそのまま動かした ETag/304（`?t=` を付けない・`If-None-Match` と `X-Sweep-If-None-Match` を送る・304 で一覧を消さない・fresh=1）まで見ている。
毎日応募タブの担当フィルター（未振り分け・むぎ・きなこ・パッド）は、画面の `renderFilter` / `filtered` を
そのまま取り出して動かし、出るボタン・件数バッジ・絞り込み結果・タブを移ったときに元に戻ることを確かめている。

## 旧構成からの変更点（v0.5.2 → v1.0）

| 旧 | 新 |
|---|---|
| 画面が Google シートの gviz を直読み＋スナップショット `data.js` | 自サイトの `/api/items` から取得（キャッシュ無効） |
| 担当の書き込みは Apps Script 中継 | Serverless Function が Upstash Redis へ直接書き込み |
| スナップショット生成 `tools/build_data.py` | 不要（DBが正）。`data/seed.json` は移行・復旧用 |

`apps-script/`（中継）は役目を終えたので削除した。

## 注意

- ページは「見る・担当を決める・公式URLへ飛ぶ」まで。応募の自動送信・個人情報の入力は行わない。
- 保存しているのは懸賞リストの17項目だけで、氏名・住所・電話などの個人情報は含まない。
- 書き込みの合言葉は画面の `public/config.js` に入っている（身内だけが使う前提の簡易な門）。
  外部に広げたくなったら Vercel の `SWEEP_PASSCODE` を変え、`config.js` ときなこ側の設定も同じ値にそろえる。
- 作品系（分類④）は生成AI禁止のため、作句・執筆支援機能は入れない。
